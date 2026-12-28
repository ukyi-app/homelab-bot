import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { executeAdmin } from '../src/admin-main.js';
import { databasePoolConfig } from '../src/config.js';
import { LOCK_WAIT_MS, Postgres, migrate } from '../src/database.js';
import type { Database } from '../src/database.js';
import { STOP_LOCK_WAIT_MS, commitStop, prepareRelease, prepareStop, readStopLedger } from '../src/stop-ledger.js';
import { Store } from '../src/store.js';
import { dropDatabase } from './drop-database.js';

// 정지 명령이 원장 표의 잠금을 기다리는 일. 잠금을 기다리는 줄은 연결이 하나인 PGlite로 볼 수 없다.
// HOMELAB_TEST_PG_SOCKET(유닉스 소켓 디렉터리)이 없으면 건너뛴다.
const socket = process.env.HOMELAB_TEST_PG_SOCKET;
const skip = socket ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const LOCKED = '55P03';
const codeOf = (error: { code?: string }) => error.code ?? String(error);

let server: pg.Pool;
let name: string;
let pool: pg.Pool;
let db: Postgres;
let store: Store;
before(() => { if (socket) server = new pg.Pool({ host: socket, user: 'postgres', database: 'postgres', max: 1 }); });
beforeEach(async t => {
  if (!socket) return;
  name = `stop_lock_wait_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  await server.query(`CREATE DATABASE ${name}`);
  const { statement_timeout } = databasePoolConfig('postgres://unused');
  pool = new pg.Pool({ host: socket, user: 'postgres', database: name, max: 6, statement_timeout });
  pool.on('error', () => {});
  db = new Postgres(pool);
  await migrate(db);
  store = new Store(db);
  (t as { after?: (fn: () => Promise<void>) => void }).after?.(async () => { await pool.end(); await dropDatabase(server, name); });
});
after(async () => { await server?.end(); });

// 다른 연결이 원장의 잠금을 ms 동안 쥔다. 쥔 뒤에 돌아온다.
async function hold(mode: 'SHARE' | 'SHARE ROW EXCLUSIVE', ms: number): Promise<{ released: Promise<void> }> {
  const client = await pool.connect();
  await client.query('BEGIN');
  await client.query(`LOCK TABLE front_stop_ledger IN ${mode} MODE`);
  return { released: sleep(ms).then(async () => { await client.query('COMMIT'); client.release(); }) };
}
// 정지가 쓰는 모드의 잠금. granted가 거짓이면 기다리는 중이다. 표의 oid는 데이터베이스마다 따로라 지금 데이터베이스의 것만 본다.
const STOP_LOCK = `SELECT 1 FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND relation = 'front_stop_ledger'::regclass AND mode = 'ShareRowExclusiveLock'`;
const waiting = async () => (await db.query(`${STOP_LOCK} AND NOT granted`)).rows.length;
async function untilWaiting(): Promise<void> {
  for (let i = 0; i < 100; i++) { if (await waiting()) return; await sleep(10); }
  assert.fail('정지가 잠금을 기다리지 않는다');
}
const phases = async () => (await db.query<{ phase: string }>('SELECT phase FROM front_stop_ledger ORDER BY seq')).rows.map(row => row.phase);
const share = (tx: Database) => tx.query('LOCK TABLE front_stop_ledger IN SHARE MODE');

test('다른 트랜잭션이 원장의 잠금을 2.5초 쥐어도 정지 준비와 확정이 자기 차례를 기다려 적힌다', { skip }, async () => {
  const permit = await hold('SHARE', 2_500);
  assert.equal((await prepareStop(store, 'fixture_admin')).outcome, 'changed');
  await permit.released;
  const link = await hold('SHARE ROW EXCLUSIVE', 2_500);
  assert.equal((await commitStop(store, 1, 'fixture_admin')).outcome, 'changed');
  await link.released;
  assert.deepEqual(await phases(), ['stop_prepared', 'stopped']);
});

test('정지가 기다리는 동안 뒤에 온 공유 잠금은 그 뒤에 줄 서고, 원장 읽기는 막히지 않는다', { skip }, async () => {
  const permit = await hold('SHARE', 2_500);
  const stop = prepareStop(store, 'fixture_admin');
  await untilWaiting();
  const asked = Date.now();
  assert.deepEqual(await readStopLedger(db), { state: 'absent' });
  assert.ok(Date.now() - asked < 500, '접수와 답 발송이 보는 읽기는 바로 돌아온다');
  // 쥔 잠금과는 어울리는 모드라, 정지가 기다리지 않으면 바로 잡힌다.
  assert.equal(await db.transaction(share).then(() => 'granted', codeOf), LOCKED);
  assert.equal((await stop).outcome, 'changed');
  await permit.released;
});

test('쥔 쪽이 끝내 놓지 않으면 정지 명령은 failed(exit 1)이고 원장에 아무것도 적지 않는다', { skip, timeout: 30_000 }, async () => {
  const stuck = await pool.connect();
  await stuck.query('BEGIN');
  await share({ query: (sql: string) => stuck.query(sql) } as unknown as Database);
  try {
    const lines: string[] = [];
    const asked = Date.now();
    assert.equal(await executeAdmin(['olive-stop', 'on'], async () => ({ store, close: async () => {} }), line => lines.push(line)), 1);
    assert.equal(JSON.parse(lines[0]!).result, 'failed');
    const waited = Date.now() - asked;
    assert.ok(waited >= STOP_LOCK_WAIT_MS && waited < STOP_LOCK_WAIT_MS + 1_500, `${waited}ms`);
  } finally { await stuck.query('ROLLBACK'); stuck.release(); }
  assert.deepEqual(await phases(), []);
});

test('잠금을 기다리는 문장만 시한이 길고, 잡은 뒤에는 바로 다음 문장부터 다른 트랜잭션과 같은 시한으로 시작한다', { skip }, async () => {
  type Limits = { held: boolean; lock: string; statement: string };
  const seen: Limits[] = [];
  const watched: Database = { query: (sql, params) => db.query(sql, params), transaction: (fn, deadline) => db.transaction(tx => fn({ transaction: tx.transaction, query: async (sql, params) => {
    // 서버는 문장을 시작할 때의 값으로 문장 시한을 건다. 그래서 문장마다 그 앞에서 잠금을 쥐었는지와 시한을 함께 본다.
    seen.push((await tx.query<Limits>(`SELECT EXISTS (${STOP_LOCK} AND granted AND pid = pg_backend_pid()) AS held,
      current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement`)).rows[0]!);
    return tx.query(sql, params);
  } }), deadline) };
  await prepareStop(new Store(watched), 'fixture_admin');
  const first = seen.findIndex(limits => limits.held);
  assert.ok(first > 0, '잠금을 잡은 뒤에 시작한 문장이 있다');
  assert.deepEqual(seen[first - 1], { held: false, lock: '6s', statement: '7500ms' });
  assert.deepEqual(seen.slice(first).filter(limits => limits.lock !== '1s' || limits.statement !== '1500ms'), []);
});

test('풀기는 다른 트랜잭션과 같은 시한만 기다린다', { skip }, async () => {
  await prepareStop(store, 'fixture_admin');
  await commitStop(store, 1, 'fixture_admin');
  const permit = await hold('SHARE', LOCK_WAIT_MS * 2);
  assert.equal(await prepareRelease(store, 1, 'fixture_admin').then(() => 'changed', codeOf), LOCKED);
  await permit.released;
  assert.deepEqual(await phases(), ['stop_prepared', 'stopped']);
});
