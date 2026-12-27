import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { Postgres, migrate } from '../src/database.js';
import { inputByMessage, insertInput } from '../src/front-input-jobs.js';
import { FrontIntake } from '../src/front-intake.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import { CANCEL_FAILED_TEXT, receivedMark } from '../src/front-reactions.js';
import { Store } from '../src/store.js';
import { dropDatabase } from './drop-database.js';
import { event, fixture, thread } from './helpers.js';

// 취소를 적는 연결이 실제로 끊기거나 시한을 넘길 때 드라이버와 서버가 남기는 것. 봇의 연결만 끊을 수 있는 중계를 지난다.
// HOMELAB_TEST_PG_SOCKET(유닉스 소켓 디렉터리)이 없으면 건너뛴다.
const socket = process.env.HOMELAB_TEST_PG_SOCKET;
const skip = socket ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)';
const STATEMENT_MS = 300;

// commit: 다음 COMMIT 하나를 lost면 서버의 답이 온 뒤에, unsent면 서버에 넘기지 않고 끊는다. refuse: 그 뒤 새 연결을 이만큼 끊는다.
async function relay(upstream: string) {
  const dir = await mkdtemp(join(tmpdir(), 'cancel-relay-'));
  const state: { commit?: 'lost' | 'unsent'; refuse: number } = { refuse: 0 };
  const open = new Set<Socket>();
  const server = createServer(client => {
    if (state.commit === undefined && state.refuse > 0) { state.refuse--; client.destroy(); return; }
    const up = connect(upstream);
    let swallow = false;
    for (const [one, other] of [[client, up], [up, client]] as const) {
      open.add(one);
      one.on('error', () => {});
      one.on('close', () => { open.delete(one); other.destroy(); });
    }
    client.on('data', data => {
      if (state.commit && data.includes('COMMIT\0')) {
        swallow = state.commit === 'lost';
        delete state.commit;
        if (!swallow) { client.destroy(); return; }
      }
      up.write(data);
    });
    up.on('data', data => { if (swallow) client.destroy(); else client.write(data); });
  });
  await new Promise<void>(resolve => server.listen(join(dir, '.s.PGSQL.5432'), resolve));
  return { dir, state, close: async () => {
    for (const one of open) one.destroy();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true });
  } };
}

async function setup() {
  const admin = new pg.Pool({ host: socket, user: 'postgres', database: 'postgres', max: 1 });
  const name = `cancel_failed_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const direct = new pg.Pool({ host: socket, user: 'postgres', database: name, max: 3 });
  const db = new Postgres(direct);
  await migrate(db);
  const f = await fixture(db);
  const wire = await relay(join(socket!, '.s.PGSQL.5432'));
  const pool = new pg.Pool({ host: wire.dir, port: 5432, user: 'postgres', database: name, max: 2, statement_timeout: STATEMENT_MS });
  pool.on('error', () => {});
  const bot = new Postgres(pool);
  const logs: Record<string, unknown>[] = [];
  const log = (name: string, fields?: Record<string, unknown>) => { if (name === 'front_cancel_failed') logs.push(fields!); };
  const front = new FrontIntake(new Store(bot, f.now), f.gate, f.reader, undefined, log,
    new FrontOliveDesk(bot, null, f.now, log, { setInterval: () => 0, clearInterval: () => {} }));
  let ids = 1000;
  return { db, wire, logs,
    ask: async () => {
      f.advance(1);
      const messageId = String(++ids);
      await insertInput(db, { messageId, scope: thread, actorId: f.policy.owner, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: f.now(), stopGeneration: 0,
        mark: receivedMark({ id: messageId, channel: thread.channel }, f.now()) }, f.now());
      return (await inputByMessage(db, messageId))!.jobId;
    },
    say: () => event(String(++ids), { actor: f.policy.owner, text: '취소', botUser: '900000000000000001' }),
    cancel: async (message: ReturnType<typeof event>) => {
      const outcome = await front.receive(message);
      return outcome.outcome === 'cancel' ? outcome.result : outcome.outcome;
    },
    // 그 말이 남긴 것: 취소 행, 표시할 행, 글.
    left: async (message: string) => [
      (await db.query('SELECT 1 FROM front_input_cancels WHERE message_id = $1', [message])).rows.length,
      (await db.query('SELECT 1 FROM controls WHERE key = $1', [`front-cancel-mark:${message}`])).rows.length,
      (await db.query<{ content: string }>("SELECT payload->>'content' AS content FROM outbox WHERE payload->>'replyTo' = $1", [message])).rows.map(row => row.content)],
    close: async () => {
      await pool.end();
      await wire.close();
      await direct.end();
      await dropDatabase(admin, name);
      await admin.end();
    } };
}

test('취소의 COMMIT 앞뒤에서 연결이 끊겨도 취소는 하나이고, 적힌 취소를 적지 못했다고 하지 않는다', { skip }, async () => {
  const h = await setup();
  try {
    for (const [commit, refuse, result, left] of [
      ['lost', 0, 'marked', [1, 1, []]],
      ['unsent', 0, 'marked', [1, 1, []]],
      ['lost', 1, 'unsure', [1, 1, []]],
      ['unsent', 1, 'unsure', [0, 0, [CANCEL_FAILED_TEXT.unsure]]],
    ] as const) {
      const name = `${commit} ${refuse}`;
      await h.ask();
      const message = h.say();
      Object.assign(h.wire.state, { commit, refuse });
      assert.equal(await h.cancel(message), result, name);
      assert.deepEqual([h.wire.state.commit, h.wire.state.refuse], [undefined, 0], name);
      assert.deepEqual(h.logs.splice(0).map(row => row.step), refuse ? ['commit', 'look'] : ['commit'], name);
      assert.deepEqual(await h.left(message.id), left, name);
    }
  } finally { await h.close(); }
});

test('입력 행의 잠금을 두 번 다 시한까지 기다렸으면 적지 못했다고 한 번 알리고, 풀린 뒤 다시 보낸 취소는 적는다', { skip }, async () => {
  const h = await setup();
  try {
    const job = await h.ask();
    const message = h.say();
    await h.db.transaction(async tx => {
      await tx.query('SELECT 1 FROM front_input_jobs WHERE job_id = $1 FOR UPDATE', [job]);
      await tx.query("SET LOCAL statement_timeout = '10s'");
      assert.equal(await h.cancel(message), 'unwritten');
    });
    assert.deepEqual(h.logs, [1, 2].map(attempt => ({ attempt, step: 'write', error: 'error', code: '57014' })));
    const told = [0, 0, [CANCEL_FAILED_TEXT.unwritten]];
    assert.deepEqual(await h.left(message.id), told);
    assert.equal(await h.cancel(message), 'unwritten');
    assert.deepEqual(await h.left(message.id), told);
    const again = h.say();
    assert.equal(await h.cancel(again), 'marked');
    assert.deepEqual(await h.left(again.id), [1, 1, []]);
  } finally { await h.close(); }
});
