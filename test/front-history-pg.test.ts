import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { databasePoolConfig } from '../src/config.js';
import { Postgres, migrate } from '../src/database.js';
import { gatherContext } from '../src/front-context.js';
import { FrontHistory } from '../src/front-history.js';
import { dropDatabase } from './drop-database.js';
import { fixture, thread } from './helpers.js';

// 버린 앞말의 표 조회가 풀의 연결을 쥐는 시간. 서버의 문장 시한은 PGlite의 대역 트랜잭션으로 볼 수 없다.
// HOMELAB_TEST_PG_SOCKET(유닉스 소켓 디렉터리)이 없으면 건너뛴다.
const socket = process.env.HOMELAB_TEST_PG_SOCKET;
const skip = socket ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)';

test('앞말의 표 조회에서 BEGIN의 응답이 오지 않아도 접수가 포기할 즈음 그 연결을 버린다', async () => {
  const released: unknown[] = [];
  const client = { on: () => {}, removeListener: () => {}, query: () => new Promise(() => {}), release: (error?: Error) => { released.push(error?.message); } };
  const db = new Postgres({ connect: async () => client } as unknown as pg.Pool);
  const history = new FrontHistory({ db, gate: {} as never, reader: {} as never, raw: () => null, limits: {} as never, replies: false, now: Date.now, log: () => {} });
  const pieces = await gatherContext([history.source({ id: '1000', actor: 'owner', scope: thread })], () => {});
  assert.match(pieces[0]!.text, /앞 대화를 읽지 못함/);
  await new Promise(resolve => { setTimeout(resolve, 100); });
  assert.deepEqual(released, ['transaction_deadline']);
});

test('앞말의 표 조회가 느리면 접수가 포기할 즈음 서버도 질의를 끊어 풀의 연결이 돌아온다', { skip }, async () => {
  const admin = new pg.Pool({ host: socket, user: 'postgres', database: 'postgres', max: 1 });
  const name = `history_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const pool = new pg.Pool({ host: socket, user: 'postgres', database: name, max: 1, statement_timeout: databasePoolConfig('postgres://unused').statement_timeout });
  try {
    const db = new Postgres(pool);
    await migrate(db);
    const f = await fixture(db);
    // 이 표를 읽는 질의마다 서버가 8초를 쓴다.
    await db.query('ALTER TABLE front_input_jobs RENAME TO slow_jobs');
    await db.query('CREATE VIEW front_input_jobs AS SELECT s.* FROM (SELECT pg_sleep(8) AS waited OFFSET 0) wait LEFT JOIN slow_jobs s ON wait.waited IS NOT NULL');
    const history = new FrontHistory({ db, gate: f.gate, reader: { pickMessages: async () => { throw new Error('unused'); } }, raw: () => null, limits: f.store, replies: false, now: f.now, log: () => {} });
    const started = performance.now();
    const pieces = await gatherContext([history.source({ id: '1000', actor: f.policy.owner, scope: thread })], () => {});
    assert.match(pieces[0]!.text, /앞 대화를 읽지 못함/);
    // 연결이 하나뿐인 풀이라, 버린 질의가 끝나야 이 질의가 돈다.
    await db.query('SELECT 1');
    const took = performance.now() - started;
    assert.ok(took > 500 && took < 2500, String(took));
  } finally {
    await pool.end();
    await dropDatabase(admin, name);
    await admin.end();
  }
});
