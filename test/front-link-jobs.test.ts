import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import type { Database } from '../src/database.js';
import { MIGRATIONS, migrate } from '../src/database.js';
import { insertLinkJob, linkView, readLinkJobs } from '../src/front-link-jobs.js';
import type { LinkJob } from '../src/front-link-jobs.js';
import { readStopLedger } from '../src/stop-ledger.js';
import { localDatabase } from './helpers.js';

// O08 F3b migration 032(front_link_jobs): 빈 DB와 031까지 있는 DB에 적용, 기존 표 무변경, 트리거의 거절, 보고 link 칸의 값.

function migrationDatabase(pg: PGlite): Database {
  return {
    query: async <T>(sql: string, params: unknown[] = []) => params.length ? pg.query<T>(sql, params) : { rows: ((await pg.exec(sql)).at(-1)?.rows ?? []) as T[] },
    transaction: fn => pg.transaction(tx => fn({ query: (sql, params = []) => tx.query(sql, params), transaction: () => { throw new Error('nested'); } })),
  };
}
const tableCount = async (db: Database) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'", [])).rows[0]!.n;

test('migration 032 빈 DB: migrate()가 032까지 적용하고 작업 표는 비어 있으며 다시 돌리면 아무것도 하지 않는다', async () => {
  const pg = new PGlite();
  try {
    const db = migrationDatabase(pg);
    const ran = await migrate(db);
    assert.deepEqual(ran.slice(-12), [31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42]);
    assert.equal(MIGRATIONS[MIGRATIONS.indexOf('032_front_link_jobs.sql') + 1], '033_front_input_jobs.sql');
    assert.equal((await db.query<{ n: number }>('SELECT count(*)::int AS n FROM front_link_jobs', [])).rows[0]!.n, 0);
    assert.deepEqual(await migrate(db), []);
    // 032를 다시 돌려도(이미 적용된 DB) 트리거를 겹쳐 만들지 않는다.
    await pg.exec(await readFile('migrations/032_front_link_jobs.sql', 'utf8'));
    assert.equal((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid='front_link_jobs'::regclass AND NOT tgisinternal", [])).rows[0]!.n, 2);
  } finally { await pg.close(); }
});

test('migration 032 031까지 있는 DB: 032만 더하고 표 하나만 늘며 원장·기존 표의 행과 원장 트리거는 그대로다', async () => {
  const pg = new PGlite();
  try {
    const files = (await readdir('migrations')).filter(name => name.endsWith('.sql')).sort();
    for (const file of files.filter(name => Number.parseInt(name.slice(0, 3), 10) <= 31)) await pg.exec(await readFile(`migrations/${file}`, 'utf8'));
    const db = migrationDatabase(pg);
    await db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,'stop_prepared','cli',1)", []);
    await db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,'stopped','cli',2)", []);
    await db.query("INSERT INTO controls(key,value) VALUES ('scheduler_emergency', 'true')", []);
    const snapshot = async () => [(await db.query('SELECT * FROM front_stop_ledger ORDER BY seq', [])).rows, (await db.query('SELECT key,value FROM controls ORDER BY key', [])).rows,
      (await db.query("SELECT tgname FROM pg_trigger WHERE tgrelid='front_stop_ledger'::regclass AND NOT tgisinternal ORDER BY tgname", [])).rows];
    const before = await snapshot();
    const tables = await tableCount(db);
    assert.deepEqual(await migrate(db), [32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42]);
    assert.deepEqual(await snapshot(), before);
    // 032의 작업 표 하나, 033의 표 셋, 034의 표 둘, 035의 표 하나, 036의 표 여섯, 038의 표 둘, 039의 표 하나, 041의 표 하나, 042의 표 둘.
    assert.equal(await tableCount(db), tables + 19);
    assert.deepEqual(await readStopLedger(db), { state: 'recorded', generation: 1, phase: 'stopped' });
    // 외래 키가 없다.
    assert.equal((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid='front_link_jobs'::regclass AND contype='f'", [])).rows[0]!.n, 0);
  } finally { await pg.close(); }
});

test('작업 표 제약: 지우기·비우기·식별 칸 고치기·확정 행 고치기·시한 내리기를 거절하고, 시한 올리기와 open → confirmed 한 번은 받는다', async () => {
  const { db, pg } = await localDatabase();
  try {
    await insertLinkJob(db, { action: 'stop_prepare', stopGeneration: 1, attempt: 1, executionGeneration: null, createdBy: 'olive_link' }, 10);
    const [row] = (await readLinkJobs(db, 1))!;
    const id = row!.jobId;
    // 같은 단계는 하나다(ON CONFLICT DO NOTHING).
    await insertLinkJob(db, { action: 'stop_prepare', stopGeneration: 1, attempt: 1, executionGeneration: null, createdBy: 'cli' }, 11);
    assert.equal((await readLinkJobs(db, 1))!.length, 1);
    await assert.rejects(db.query('DELETE FROM front_link_jobs'), /front_link_jobs_append_only/);
    await assert.rejects(pg.exec('TRUNCATE front_link_jobs'), /front_link_jobs_append_only/);
    for (const set of ["stop_generation=2", "request_digest=repeat('b',64)", "created_by='cli'", "created_at=99", "attempt=2"]) {
      await assert.rejects(db.query(`UPDATE front_link_jobs SET ${set} WHERE job_id=$1`, [id]), /front_link_jobs_fixed|check/i, set);
    }
    await db.query('UPDATE front_link_jobs SET last_expires_at=100 WHERE job_id=$1', [id]);
    await assert.rejects(db.query('UPDATE front_link_jobs SET last_expires_at=50 WHERE job_id=$1', [id]), /front_link_jobs_expiry/);
    await assert.rejects(db.query('UPDATE front_link_jobs SET last_expires_at=NULL WHERE job_id=$1', [id]), /front_link_jobs_expiry/);
    // 결과 이름은 동작마다 닫힌 목록이다.
    await assert.rejects(db.query("UPDATE front_link_jobs SET state='confirmed', outcome='stopped', settled_at=1 WHERE job_id=$1", [id]), /check/i);
    await assert.rejects(db.query("UPDATE front_link_jobs SET state='confirmed', settled_at=1 WHERE job_id=$1", [id]), /check/i);
    await db.query("UPDATE front_link_jobs SET state='confirmed', outcome='prepared', settled_at=200 WHERE job_id=$1", [id]);
    await assert.rejects(db.query("UPDATE front_link_jobs SET settled_at=201 WHERE job_id=$1", [id]), /front_link_jobs_settled/);
    await assert.rejects(db.query("UPDATE front_link_jobs SET state='open', outcome=NULL, settled_at=NULL WHERE job_id=$1", [id]), /front_link_jobs_settled/);
    // 칸 묶음: 정지 둘은 시도 1, release_commit만 실행 세대를 싣는다.
    const insert = (action: string, attempt: number, execution: number | null) => db.query(
      "INSERT INTO front_link_jobs(job_id,action,stop_generation,attempt,execution_generation,request_digest,state,created_by,created_at) VALUES (gen_random_uuid()::text,$1,1,$2,$3,repeat('c',64),'open','cli',1)",
      [action, attempt, execution]);
    await assert.rejects(insert('stop_commit', 2, null), /check/i);
    await assert.rejects(insert('release_prepare', 1, 3), /check/i);
    await assert.rejects(insert('release_commit', 1, null), /check/i);
    await assert.rejects(insert('release_commit', 1, 1), /check/i);
    assert.deepEqual((await readLinkJobs(db, 1))!.map(j => [j.action, j.state, j.outcome, j.lastExpiresAt]), [['stop_prepare', 'confirmed', 'prepared', 100]]);
  } finally { await pg.close(); }
});

const j = (action: LinkJob['action'], state: 'open' | 'confirmed', outcome: string | null = null, attempt = 1): LinkJob => ({ jobId: '00000000-0000-4000-8000-000000000001',
  action, stopGeneration: 2, attempt, executionGeneration: action === 'release_commit' ? 3 : null, requestDigest: 'a'.repeat(64), state, outcome,
  preparedExecutionGeneration: null, lastExpiresAt: null, createdBy: 'olive_link' });

test('보고 link 칸: 원장 마지막 행과 작업 행만으로 step·status가 정해지고 둘 다 null이거나 둘 다 값이다', () => {
  const at = (phase: 'stop_prepared' | 'stopped' | 'release_prepared' | 'released') => ({ state: 'recorded' as const, generation: 2, phase });
  assert.deepEqual(linkView({ state: 'absent' }, []), { step: null, status: null });
  assert.deepEqual(linkView(at('stop_prepared'), []), { step: 'stop_prepare', status: 'pending' });
  assert.deepEqual(linkView(at('stop_prepared'), [j('stop_prepare', 'confirmed', 'prepared')]), { step: 'stop_prepare', status: 'confirmed' });
  assert.deepEqual(linkView(at('stopped'), [j('stop_prepare', 'confirmed', 'prepared')]), { step: 'stop_commit', status: 'pending' });
  assert.deepEqual(linkView(at('release_prepared'), [j('release_prepare', 'open')]), { step: 'release_prepare', status: 'pending' });
  assert.deepEqual(linkView(at('release_prepared'), [j('release_prepare', 'confirmed', 'refused')]), { step: 'release_prepare', status: 'refused' });
  assert.deepEqual(linkView(at('release_prepared'), [j('release_prepare', 'confirmed', 'prepared'), j('release_commit', 'open')]), { step: 'release_commit', status: 'pending' });
  assert.deepEqual(linkView(at('release_prepared'), [j('release_prepare', 'confirmed', 'prepared'), j('release_commit', 'confirmed', 'refused')]), { step: 'release_commit', status: 'refused' });
  assert.deepEqual(linkView(at('released'), [j('release_commit', 'confirmed', 'released')]), { step: 'release_commit', status: 'confirmed' });
  // 꺼진 동안 관리 진입점이 푼 세대: 감독 확인이 없으므로 pending이다.
  assert.deepEqual(linkView(at('released'), []), { step: 'release_commit', status: 'pending' });
});

test('작업 표 읽기: 질의 실패나 꼴이 틀린 행이 하나라도 있으면 읽지 못함(null)이다', async () => {
  assert.equal(await readLinkJobs({ query: async () => { throw new Error('timeout'); } }, 1), null);
  assert.equal(await readLinkJobs({ query: async <T>() => ({ rows: [{ generation: '1', phase: 'stopped' }] as T[] }) }, 1), null);
  assert.deepEqual(await readLinkJobs({ query: async <T>() => ({ rows: [] as T[] }) }, 1), []);
});
