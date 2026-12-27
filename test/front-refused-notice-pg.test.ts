import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import pg from 'pg';
import { DiscordRejected } from '../src/contracts.js';
import { databasePoolConfig } from '../src/config.js';
import { Postgres, migrate } from '../src/database.js';
import type { Database } from '../src/database.js';
import { inputByMessage, insertCancel, insertInput, raiseSent } from '../src/front-input-jobs.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import { FrontReactions, receivedMark } from '../src/front-reactions.js';
import { REFUSED_TEXT, settleUnqueued } from '../src/front-refused-notice.js';
import { Store } from '../src/store.js';
import { dropDatabase } from './drop-database.js';
import { fixture, thread } from './helpers.js';

// 감독이 받지 않은 부탁의 끝과 같은 입력 행을 잠그는 다른 길의 두 연결 경합. 잠금을 기다린 문장이 무엇을 보는지는 연결이 하나인 PGlite로 볼 수 없다.
// HOMELAB_TEST_PG_SOCKET(유닉스 소켓 디렉터리)이 없으면 건너뛴다.
const socket = process.env.HOMELAB_TEST_PG_SOCKET;
const skip = socket ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// 교착인지 시한 초과인지는 PostgreSQL이 준 코드와 상세가 있어야 가른다. 시험 보고기는 처리되지 않은 오류의 글과 스택만 내고,
// finally의 정리가 실패하면 시험의 오류가 덮이므로 던지기 전에 적는다.
const report = (error: unknown): never => { console.error(inspect(error)); throw error; };

async function setup() {
  const admin = new pg.Pool({ host: socket, user: 'postgres', database: 'postgres', max: 1 });
  const name = `refused_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const pool = new pg.Pool({ host: socket, user: 'postgres', database: name, max: 6, statement_timeout: databasePoolConfig('postgres://unused').statement_timeout });
  pool.on('error', report);
  const db = new Postgres(pool);
  await migrate(db);
  const f = await fixture(db);
  let ids = 1000;
  const open = async () => {
    f.advance(1);
    const messageId = String(++ids);
    await insertInput(db, { messageId, scope: thread, actorId: f.policy.owner, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: f.now(), stopGeneration: 0,
      mark: receivedMark({ id: messageId, channel: thread.channel }, f.now()) }, f.now());
    return (await inputByMessage(db, messageId))!;
  };
  // first의 트랜잭션은 할 일을 마친 뒤 다른 연결이 잠금을 기다릴 때까지, 그리고 holdMs만큼 더 커밋하지 않는다. second는 그동안 시작한다.
  // first가 할 일에서 실패하면 기다리지 않는다. 서버가 잠금을 이미 놓아 아무도 기다리지 않으므로 nobody_waited가 그 오류를 가린다.
  const overlap = async <A, B>(first: (held: Database) => Promise<A>, second: () => Promise<B>, holdMs = 0): Promise<[A, B]> => {
    let entered!: () => void;
    const holding = new Promise<void>(resolve => { entered = resolve; });
    const waited = async () => {
      for (let tries = 0; tries <= 400; tries++) {
        if ((await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", [name])).rows.length) return;
        await sleep(2);
      }
      throw new Error('nobody_waited');
    };
    const held: Database = { query: (sql, params) => db.query(sql, params), transaction: fn => db.transaction(async tx => {
      const result = await fn(tx).finally(entered);
      await waited();
      await sleep(holdMs);
      return result;
    }) };
    const one = first(held);
    await holding;
    return Promise.all([one, second()]);
  };
  const settle = (input: Awaited<ReturnType<typeof open>>, outcome: 'refused' | 'lapsed', over: Database = db) => settleUnqueued(new Store(over, f.now), input, outcome, f.now());
  const cancel = (over: Database = db) => new FrontOliveDesk(over, null, f.now, () => {}, { setInterval: () => 0, clearInterval: () => {} })
    .cancel({ messageId: String(++ids), channelId: thread.channel, actorId: f.policy.owner });
  // 👀가 거절돼 접수 글로 대신한다.
  const acknowledge = (over: Database = db) => new FrontReactions({ db: over, store: f.store, now: f.now, log: () => {}, kickInputs: () => {},
    discord: () => ({ addReaction: async () => { throw new DiscordRejected(403); }, removeOwnReaction: async () => {} }) }).step();
  // 감독의 답이 게시로 확정됐다.
  const answered = async (inputJobId: string, over: Pick<Database, 'query'> = db) => {
    await over.query('INSERT INTO front_output_jobs(job_id,action,request_digest,input_job_id,candidate_digest,purpose,stop_generation,execution_generation,received_at,'
      + "deadline_at,next_attempt_at,state,outcome,settled_at) VALUES ($1,'reply_candidate',$2,$3,$2,'answer',0,1,$4,$5,$4,'confirmed','posted',$4)", [randomUUID(), 'b'.repeat(64), inputJobId, f.now(), f.now() + 3_600_000]);
  };
  const outbox = async () => (await db.query<{ content: string }>("SELECT payload->>'content' AS content FROM outbox")).rows.map(row => row.content);
  const outcome = async (messageId: string) => (await inputByMessage(db, messageId))!.outcome;
  return { db, f, open, overlap, settle, cancel, acknowledge, answered, outbox, outcome, close: async () => {
    try {
      await pool.end();
      await dropDatabase(admin, name);
      await admin.end();
    } catch (error) { report(error); }
  } };
}

test('취소와 거절이 겹치면 먼저 잠근 쪽만 남는다', { skip }, async () => {
  const h = await setup();
  try {
    const cancelled = await h.open();
    assert.deepEqual(await h.overlap(held => h.cancel(held), () => h.settle(cancelled, 'refused')), ['marked', 'settled']);
    assert.deepEqual([await h.outcome(cancelled.messageId), await h.outbox()], ['refused', []]);
    const refused = await h.open();
    assert.deepEqual(await h.overlap(held => h.settle(refused, 'refused', held), () => h.cancel()), ['settled', 'none']);
    assert.deepEqual([await h.outcome(refused.messageId), await h.outbox()], ['refused', [REFUSED_TEXT]]);
    assert.equal((await h.db.query('SELECT 1 FROM front_input_cancels')).rows.length, 1);
  } catch (error) { report(error); } finally { await h.close(); }
});

test('취소와 답의 확정이 겹쳐도 한 부탁에 ✅와 🚫가 함께 달리지 않는다', { skip }, async () => {
  const h = await setup();
  try {
    const marks: string[] = [];
    const loop = new FrontReactions({ db: h.db, store: h.f.store, now: h.f.now, log: () => {}, kickInputs: () => {},
      discord: () => ({ addReaction: async (_, message, emoji) => { marks.push(`${emoji} ${message}`); }, removeOwnReaction: async () => {} }) });
    // 취소가 답을 보지 못한 채 커밋을 기다리는 사이 답이 확정되고, 반응 루프가 그 답을 보고 행을 쥐려 한다.
    const first = await h.open();
    const [result] = await h.overlap(held => h.cancel(held), async () => { await h.answered(first.jobId); await loop.step(); });
    while (await loop.step()) { /* 한 바퀴씩 */ }
    assert.equal(result, 'marked');
    assert.deepEqual(marks.filter(mark => mark.endsWith(first.messageId)), [`🚫 ${first.messageId}`]);
    // 반응 행을 먼저 쥔 쪽이 답을 확정했으면, 기다린 취소는 그 답을 본다.
    const second = await h.open();
    const answering = (held: Database) => held.transaction(async tx => {
      await tx.query('SELECT 1 FROM controls WHERE key = $1 FOR UPDATE', [`front-reaction:${second.messageId}`]);
      await h.answered(second.jobId, tx);
    });
    assert.deepEqual(await h.overlap(answering, () => h.cancel()), [undefined, 'recorded']);
  } catch (error) { report(error); } finally { await h.close(); }
});

test('다른 연결이 입력 행을 1.2초 쥐어도 취소는 기다렸다가 적힌다', { skip }, async () => {
  const h = await setup();
  try {
    const input = await h.open();
    const lock = (held: Database) => held.transaction(async tx => (await tx.query('SELECT 1 FROM front_input_jobs WHERE job_id = $1 FOR UPDATE', [input.jobId])).rows.length);
    assert.deepEqual(await h.overlap(lock, () => h.cancel(), 1200), [1, 'marked']);
    assert.deepEqual((await h.db.query('SELECT input_job_id FROM front_input_cancels')).rows, [{ input_job_id: input.jobId }]);
  } catch (error) { report(error); } finally { await h.close(); }
});

test('취소가 입력을 잠근 사이 입력을 잠그지 않는 봇이 같은 취소를 넣어도 서로 기다리지 않는다', { skip }, async () => {
  const h = await setup();
  try {
    const input = await h.open();
    let other: boolean | undefined;
    const db: Database = { query: (sql, params) => h.db.query(sql, params), transaction: fn => h.db.transaction(tx => fn({ transaction: tx.transaction, query: async (sql, params) => {
      const result = await tx.query(sql, params);
      if (other === undefined && sql.includes('ORDER BY created_at DESC')) other = await insertCancel(h.db, { inputJobId: input.jobId, messageId: '1' }, h.f.now());
      return result as never;
    } })) };
    assert.equal(await h.cancel(db), 'already');
    assert.equal(other, true);
    assert.deepEqual((await h.db.query('SELECT message_id FROM front_input_cancels')).rows, [{ message_id: '1' }]);
  } catch (error) { report(error); } finally { await h.close(); }
});

test('보내지 못했다는 판정과 다른 연결의 싣기가 겹치면, 실었으면 닫지 않고 닫았으면 싣지 않는다', { skip }, async () => {
  const h = await setup();
  try {
    const sent = await h.open();
    const raise = (over: Pick<Database, 'query'>, jobId: string) => raiseSent(over, 'front_input_jobs', jobId, h.f.now() + 30_000);
    assert.deepEqual(await h.overlap(held => held.transaction(tx => raise(tx, sent.jobId)), () => h.settle(sent, 'lapsed')), [true, 'resent']);
    assert.deepEqual([await h.outcome(sent.messageId), await h.outbox()], [null, []]);
    const lapsed = await h.open();
    assert.deepEqual(await h.overlap(held => h.settle(lapsed, 'lapsed', held), () => raise(h.db, lapsed.jobId)), ['settled', false]);
    assert.deepEqual([await h.outcome(lapsed.messageId), await h.outbox()], ['lapsed', [REFUSED_TEXT]]);
  } catch (error) { report(error); } finally { await h.close(); }
});

test('접수 글과 거절이 겹쳐도 거절 안내 하나만 남는다', { skip }, async () => {
  for (const first of ['접수 글', '거절'] as const) {
    const h = await setup();
    try {
      const input = await h.open();
      if (first === '접수 글') assert.deepEqual(await h.overlap(held => h.acknowledge(held), () => h.settle(input, 'refused')), [true, 'settled'], first);
      else assert.deepEqual(await h.overlap(held => h.settle(input, 'refused', held), () => h.acknowledge()), ['settled', true], first);
      assert.deepEqual(await h.outbox(), [REFUSED_TEXT], first);
    } catch (error) { report(error); } finally { await h.close(); }
  }
});
