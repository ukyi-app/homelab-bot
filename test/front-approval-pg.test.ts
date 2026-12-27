import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Postgres, migrate } from '../src/database.js';
import { FrontApprovals, spendApproval } from '../src/front-approval.js';
import { insertCancel, insertInput, inputByMessage, settleJob } from '../src/front-input-jobs.js';
import { fixture, thread } from './helpers.js';
import { dropDatabase } from './drop-database.js';

// 확인 카드의 두 연결 경합. 잠금을 기다린 문장이 무엇을 보는지는 연결이 하나인 PGlite로 볼 수 없다.
// HOMELAB_TEST_PG_SOCKET(유닉스 소켓 디렉터리)이 없으면 건너뛴다.
const socket = process.env.HOMELAB_TEST_PG_SOCKET;
const skip = socket ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function setup() {
  const admin = new pg.Pool({ host: socket, user: 'postgres', database: 'postgres', max: 1 });
  const name = `approval_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const pool = new pg.Pool({ host: socket, user: 'postgres', database: name, max: 6 });
  const db = new Postgres(pool);
  await migrate(db);
  const f = await fixture(db);
  let ids = 1000;
  const approvals = new FrontApprovals({ db, store: f.store, discord: { messageStands: async () => true }, now: f.now, log: () => {} });
  const ask = async () => {
    const messageId = String(++ids);
    await insertInput(db, { messageId, scope: thread, actorId: f.policy.owner, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: f.now(), stopGeneration: 0 }, f.now());
    const { jobId } = (await inputByMessage(db, messageId))!;
    await settleJob(db, 'front_input_jobs', jobId, 'queued', f.now());
    return jobId;
  };
  const request = (inputJobId: string) => ({ cardJobId: randomUUID(), inputJobId, candidateDigest: 'b'.repeat(64), repository: 'ukyi-app/homelab', base: 'main', files: ['infra/a.tf'] });
  // 카드 글이 나간 것으로 적는다.
  const shown = async () => { const id = String(++ids); await db.query("UPDATE outbox SET state='sent', external_id=$1 WHERE starts_with(idempotency_key, 'approval-card:') AND state='pending'", [id]); return id; };
  const say = (text: string) => approvals.receive({ id: String(++ids), actor: f.policy.owner, scope: thread, kind: 'message', text }, f.policy);
  const states = async () => (await db.query<{ state: string }>('SELECT state FROM front_approval_cards ORDER BY state')).rows.map(row => row.state);
  // 다른 연결이 카드 행을 쥔 채 write를 하고, 기다리는 연결이 생긴 뒤에 커밋한다. before는 카드 행 대신 쥐는 쓰기다.
  const whileLocked = async (write: (client: pg.PoolClient) => Promise<unknown>, before = (client: pg.PoolClient): Promise<unknown> => client.query('SELECT 1 FROM front_approval_cards FOR UPDATE')) => {
    const client = await pool.connect();
    await client.query('BEGIN');
    await before(client);
    const done = (async () => {
      try {
        for (let tries = 0; ; tries++) {
          const waiting = (await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", [name])).rows.length;
          if (waiting) break;
          if (tries > 400) throw new Error('nobody_waited');
          await sleep(2);
        }
        await write(client);
        await client.query('COMMIT');
      } finally { client.release(); }
    })();
    return { done };
  };
  return { db, f, approvals, ask, request, shown, say, states, whileLocked, close: async () => {
    await pool.end();
    await dropDatabase(admin, name);
    await admin.end();
  } };
}

test('같은 일의 카드 둘을 두 연결이 함께 열어도 열린 카드는 하나다', { skip }, async () => {
  const h = await setup();
  try {
    for (let round = 0; round < 5; round++) {
      const input = await h.ask();
      const opened = await Promise.all([h.approvals.open(h.request(input), h.f.policy), h.approvals.open(h.request(input), h.f.policy)]);
      assert.deepEqual(opened, [{ opened: true }, { opened: true }]);
    }
    assert.deepEqual(await h.states(), [...Array(5).fill('closed'), ...Array(5).fill('waiting')]);
  } finally { await h.close(); }
});

test('잠금을 기다리는 사이 커밋된 취소와 정지, 지나간 시한이 승인과 소비를 막는다', { skip }, async () => {
  const stop = (client: pg.PoolClient) => client.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,'stop_prepared','cli',1)");
  for (const reason of ['withdrawn', 'stopped', 'late'] as const) for (const step of ['approve', 'spend'] as const) {
    const h = await setup();
    try {
      const request = h.request(await h.ask());
      assert.deepEqual(await h.approvals.open(request, h.f.policy), { opened: true });
      await h.shown();
      if (step === 'spend') assert.equal(await h.say('올려'), 'approved');
      const seen = await h.approvals.look(request);
      h.f.advance(step === 'spend' ? 10 * 60_000 - 1 : 24 * 3_600_000 - 1);
      const cancel = (client: pg.PoolClient) => insertCancel({ query: (sql, params) => client.query(sql, params) as never }, { inputJobId: request.inputJobId, messageId: '1' }, h.f.now());
      // 소비는 입력 행부터 잠가, 카드 행을 기다리는 동안에는 취소가 끼어들지 못한다. 먼저 적기 시작한 취소는 입력 행에서 기다린다.
      const held = reason === 'withdrawn' && step === 'spend' ? await h.whileLocked(async () => {}, cancel) : await h.whileLocked(async client => {
        if (reason === 'withdrawn') await cancel(client);
        else if (reason === 'stopped') await stop(client);
        else h.f.advance(80);
      });
      // 확인은 방금 한 것으로 둔다. 여기서는 잠금 뒤의 조건만 본다.
      const outcome = step === 'approve' ? await h.say('올려')
        : await h.db.transaction(tx => spendApproval(tx, request, seen && { ...seen, at: h.f.now() }, h.f.now)).then(result => result.spent ? 'spent' : result.reason);
      await held.done;
      assert.equal(outcome, reason === 'late' ? step === 'spend' ? 'lapsed' : 'expired' : reason, `${step} ${reason}`);
      assert.deepEqual(await h.states(), ['closed']);
    } finally { await h.close(); }
  }
});
