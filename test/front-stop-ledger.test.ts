import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { ADMIN_ACTOR, AdminUsage, parseAdminArgs, runAdmin } from '../src/admin.js';
import { executeAdmin } from '../src/admin-main.js';
import type { Database } from '../src/database.js';
import { MIGRATIONS, migrate } from '../src/database.js';
import type { EventInput } from '../src/contracts.js';
import { FRONT_TEXT, FrontIntake } from '../src/front-intake.js';
import { Store } from '../src/store.js';
import { LINK_LOCK_HOLD_MS } from '../src/olive-link-stop.js';
import { STOP_LOCK_WAIT_MS, authorityRead, intakeOpen, readStopLedger, stopRecordAnswer } from '../src/stop-ledger.js';
import type { StopLedgerState } from '../src/stop-ledger.js';
import { fixture, localDatabase } from './helpers.js';

// O08 F2 현관 정지 원장: migration 031, 원장 읽기의 세 갈래, stop_record 답, 관리 진입점의 olive-stop, 정지 중 접수 닫힘.
let database: Awaited<ReturnType<typeof localDatabase>>;
let f: Awaited<ReturnType<typeof fixture>>;
// 원장은 TRUNCATE·DELETE를 거절하므로(031 트리거) 시험마다 새 DB에서 시작한다. 트리거를 끄는 시험 전용 길은 두지 않는다.
beforeEach(async () => {
  await database?.pg.close();
  database = await localDatabase();
  f = await fixture(database.db);
});
after(async () => { await database.pg.close(); });

const REPLY_TO = '00000000-0000-4000-8000-000000000001';
const admin = (...argv: string[]) => runAdmin(f.store, parseAdminArgs(argv));
const rows = async () => (await database.db.query<{ generation: number; phase: string; actor: string }>(
  'SELECT generation::int AS generation, phase, actor FROM front_stop_ledger ORDER BY seq')).rows.map(r => [r.generation, r.phase, r.actor]);
const insert = (generation: number, phase: string) => database.db.query(
  "INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES ($1,$2,'cli',1)", [generation, phase]);
// 원장 마지막 행 읽기(readStopLedger)마다 n번째 읽기 직전에 hook을 부르는 Store. 트랜잭션 안의 읽기도 같은 길로 지나므로
// 단계 사이의 읽기 실패나 다른 관리 명령의 끼어들기(같은 트랜잭션에서 먼저 넣은 행)를 흉내 낸다.
type Query = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
function ledgerHook(hook: (n: number, query: Query) => Promise<void>): Store {
  let reads = 0;
  const wrap = (query: Query): Query => async (sql, params) => {
    if (sql.includes('FROM front_stop_ledger ORDER BY seq DESC')) await hook(++reads, query);
    return query(sql, params);
  };
  return new Store({ query: wrap((sql, params) => database.db.query(sql, params)) as Database['query'],
    transaction: (fn, deadline) => database.db.transaction(tx => fn({ query: wrap((sql, params) => tx.query(sql, params)) as Database['query'], transaction: tx.transaction }), deadline) }, f.now);
}
const failAt = (at: number) => ledgerHook(async n => { if (n === at) throw new Error('statement timeout'); });
const failing = (error: unknown): Pick<Database, 'query'> => ({ query: async () => { throw error; } });
const rowsDb = (value: unknown[]): Pick<Database, 'query'> => ({ query: async <T>() => ({ rows: value as T[] }) });

// migrate()는 여러 문장을 매개변수 없이 보낸다. PGlite에서는 그때만 exec()다(publisher-migrate 시험과 같은 꼴).
function migrationDatabase(pg: PGlite): Database {
  return {
    query: async <T>(sql: string, params: unknown[] = []) => params.length ? pg.query<T>(sql, params) : { rows: ((await pg.exec(sql)).at(-1)?.rows ?? []) as T[] },
    transaction: fn => pg.transaction(tx => fn({ query: (sql, params = []) => tx.query(sql, params), transaction: () => { throw new Error('nested'); } })),
  };
}

test('migration 031 빈 DB: migrate()가 031까지 적용하고 원장은 비어 absent로 읽힌다', async () => {
  const pg = new PGlite();
  try {
    const db = migrationDatabase(pg);
    const ran = await migrate(db);
    assert.ok(ran.includes(31));
    assert.ok(MIGRATIONS.includes('031_front_stop_ledger.sql'));
    assert.deepEqual(await readStopLedger(db), { state: 'absent' });
    assert.deepEqual(await migrate(db), []);
  } finally { await pg.close(); }
});

test('migration 031 030까지 있는 DB: 031만 더하고 기존 표의 행은 그대로다', async () => {
  const pg = new PGlite();
  try {
    const files = (await readdir('migrations')).filter(name => name.endsWith('.sql')).sort();
    for (const file of files.filter(name => Number.parseInt(name.slice(0, 3), 10) <= 30)) await pg.exec(await readFile(`migrations/${file}`, 'utf8'));
    const db = migrationDatabase(pg);
    await db.query("INSERT INTO controls(key,value) VALUES ('scheduler_emergency', 'true')", []);
    const before = (await db.query('SELECT key,value FROM controls ORDER BY key', [])).rows;
    assert.deepEqual(await migrate(db), [31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42]);
    assert.deepEqual((await db.query('SELECT key,value FROM controls ORDER BY key', [])).rows, before);
    assert.deepEqual(await readStopLedger(db), { state: 'absent' });
    assert.equal((await db.query<{ n: number }>('SELECT count(*)::int AS n FROM schema_migrations WHERE version=31', [])).rows[0]!.n, 1);
  } finally { await pg.close(); }
});

test('원장 DB 제약: 같은 세대 다시 쓰기·세대 내리기·단계 건너뛰기·고치기·지우기를 거절한다', async () => {
  await assert.rejects(insert(1, 'stopped'), /front_stop_ledger_transition/);
  // 0은 트리거(세대는 오르기만)나 CHECK(1 이상) 어느 쪽에서든 막힌다.
  await assert.rejects(insert(0, 'stop_prepared'), /front_stop_ledger_generation|check/i);
  await insert(1, 'stop_prepared');
  await assert.rejects(insert(1, 'stop_prepared'), /front_stop_ledger_generation|unique/i);
  await assert.rejects(insert(2, 'stop_prepared'), /front_stop_ledger_generation/);
  await assert.rejects(insert(1, 'released'), /front_stop_ledger_transition/);
  await insert(1, 'stopped');
  await assert.rejects(insert(1, 'stopped'), /front_stop_ledger_transition|unique/i);
  await insert(1, 'release_prepared');
  await insert(1, 'released');
  await assert.rejects(insert(1, 'stop_prepared'), /front_stop_ledger_generation|unique/i);
  await assert.rejects(database.db.query("UPDATE front_stop_ledger SET generation=generation+5"), /front_stop_ledger_append_only/);
  await assert.rejects(database.db.query('DELETE FROM front_stop_ledger'), /front_stop_ledger_append_only/);
  await insert(5, 'stop_prepared');
  await assert.rejects(insert(3, 'stop_prepared'), /front_stop_ledger_generation/);
  assert.deepEqual((await rows()).map(r => r.slice(0, 2)), [[1, 'stop_prepared'], [1, 'stopped'], [1, 'release_prepared'], [1, 'released'], [5, 'stop_prepared']]);
});

test('원장 읽기: 읽기 실패·시간 초과·꼴이 틀린 행은 unreadable이고 absent는 행 0개일 때뿐이다', async () => {
  assert.deepEqual(await readStopLedger(database.db), { state: 'absent' });
  assert.deepEqual(await readStopLedger(failing(new Error('connection lost'))), { state: 'unreadable' });
  assert.deepEqual(await readStopLedger({ query: () => new Promise(() => {}) }, 20), { state: 'unreadable' });
  const bad: unknown[][] = [[{ generation: '0', phase: 'stopped' }], [{ generation: '-1', phase: 'stopped' }], [{ generation: 3, phase: 'stopped' }],
    [{ generation: '3', phase: 'paused' }], [{ generation: '9007199254740993', phase: 'stopped' }], [{ generation: '1.5', phase: 'stopped' }],
    [{ phase: 'stopped' }], [null], [{ generation: '1', phase: 'stopped' }, { generation: '2', phase: 'stopped' }]];
  for (const value of bad) assert.deepEqual(await readStopLedger(rowsDb(value)), { state: 'unreadable' }, JSON.stringify(value));
  assert.deepEqual(await readStopLedger(rowsDb([{ generation: '7', phase: 'released' }])), { state: 'recorded', generation: 7, phase: 'released' });
  assert.deepEqual(await readStopLedger({ query: async () => ({ rows: undefined as never }) }), { state: 'unreadable' });
});

test('stop_record 답: 원장 단계마다 권위 기록을 내고, 정지 준비 중·읽기 실패에는 답하지 않는다(absent로 바꾸지 않는다)', async () => {
  assert.deepEqual(await stopRecordAnswer(REPLY_TO, database.db), { in_reply_to: REPLY_TO, record: { state: 'absent' } });
  assert.equal(await stopRecordAnswer(REPLY_TO, failing(new Error('timeout'))), null);
  await insert(1, 'stop_prepared');
  assert.equal(await stopRecordAnswer(REPLY_TO, database.db), null);
  await insert(1, 'stopped');
  assert.deepEqual(await stopRecordAnswer(REPLY_TO, database.db), { in_reply_to: REPLY_TO, record: { state: 'recorded', generation: 1, stopped: true } });
  await insert(1, 'release_prepared');
  assert.deepEqual(await stopRecordAnswer(REPLY_TO, database.db), { in_reply_to: REPLY_TO, record: { state: 'recorded', generation: 1, stopped: true } });
  await insert(1, 'released');
  assert.deepEqual(await stopRecordAnswer(REPLY_TO, database.db), { in_reply_to: REPLY_TO, record: { state: 'recorded', generation: 1, stopped: false } });
  assert.equal(await stopRecordAnswer('not-a-uuid', database.db), null);
  const open: [StopLedgerState, boolean][] = [[{ state: 'absent' }, true], [{ state: 'unreadable' }, false],
    [{ state: 'recorded', generation: 2, phase: 'stop_prepared' }, false], [{ state: 'recorded', generation: 2, phase: 'stopped' }, false],
    [{ state: 'recorded', generation: 2, phase: 'release_prepared' }, false], [{ state: 'recorded', generation: 2, phase: 'released' }, true]];
  for (const [state, expected] of open) assert.equal(intakeOpen(state), expected, JSON.stringify(state));
  assert.deepEqual(authorityRead({ state: 'unreadable' }), { state: 'unreadable' });
});

test('관리 olive-stop: 걸기는 세대를 하나 올려 확정하고, 다시 걸기·풀기는 재실행 안전이며, 풀기는 세대를 올리지 않는다', async () => {
  const on = await admin('olive-stop', 'on');
  assert.deepEqual(on, { code: 0, report: { schema: 'homelab-bot-admin/v1', command: 'olive-stop on', result: 'stopped',
    stop: { state: 'recorded', generation: 1, phase: 'stopped', stopped: true } } });
  assert.equal((await admin('olive-stop', 'on')).report.result, 'already_stopped');
  const off = await admin('olive-stop', 'off');
  assert.deepEqual([off.code, off.report.result, off.report.stop], [0, 'released', { state: 'recorded', generation: 1, phase: 'released', stopped: false }]);
  assert.deepEqual([(await admin('olive-stop', 'off')).report.result], ['not_stopped']);
  const again = await admin('olive-stop', 'on');
  assert.deepEqual([again.report.result, again.report.stop], ['stopped', { state: 'recorded', generation: 2, phase: 'stopped', stopped: true }]);
  assert.deepEqual(await rows(), [[1, 'stop_prepared', 'cli'], [1, 'stopped', 'cli'], [1, 'release_prepared', 'cli'], [1, 'released', 'cli'],
    [2, 'stop_prepared', 'cli'], [2, 'stopped', 'cli']]);
  const audits = (await database.db.query<{ subject: string; detail: { actor: string; result: string; generation?: number } }>(
    "SELECT subject,detail FROM audit WHERE kind='admin_command' ORDER BY id")).rows;
  assert.deepEqual(audits.map(a => [a.subject, a.detail.result, a.detail.generation, a.detail.actor]), [['olive-stop on', 'stopped', 1, ADMIN_ACTOR],
    ['olive-stop on', 'already_stopped', 1, ADMIN_ACTOR], ['olive-stop off', 'released', 1, ADMIN_ACTOR], ['olive-stop off', 'not_stopped', 1, ADMIN_ACTOR],
    ['olive-stop on', 'stopped', 2, ADMIN_ACTOR]]);
  // 보기는 바꾸지 않고 감사도 남기지 않는다.
  const status = await admin('olive-stop', 'status');
  assert.deepEqual([status.code, status.report.result, status.report.stop?.state], [0, 'stop_status', 'recorded']);
  assert.equal((await database.db.query("SELECT 1 FROM audit WHERE subject='olive-stop status'")).rows.length, 0);
  // 기존 비상 정지(controls)와 섞이지 않는다.
  assert.equal((await database.db.query("SELECT 1 FROM controls WHERE key='scheduler_emergency'")).rows.length, 0);
});

test('관리 olive-stop: 빈 원장의 보기·풀기, 남은 정지 준비의 풀기 거절과 걸기로 잇기', async () => {
  assert.deepEqual((await admin('olive-stop', 'status')).report.stop, { state: 'absent' });
  assert.deepEqual([(await admin('olive-stop', 'off')).report.result, await rows()], ['not_stopped', []]);
  // 걸기가 준비 뒤에 끊긴 자리.
  await insert(1, 'stop_prepared');
  const refused = await admin('olive-stop', 'off');
  assert.deepEqual([refused.code, refused.report.result], [3, 'stop_pending']);
  const on = await admin('olive-stop', 'on');
  assert.deepEqual([on.code, on.report.result, on.report.stop], [0, 'stopped', { state: 'recorded', generation: 1, phase: 'stopped', stopped: true }]);
  // 풀기가 준비 뒤에 끊긴 자리: 다시 풀면 확정만 하고, 대신 걸면 새 세대가 이긴다.
  await insert(1, 'release_prepared');
  assert.deepEqual((await admin('olive-stop', 'status')).report.stop, { state: 'recorded', generation: 1, phase: 'release_prepared', stopped: true });
  const winner = await admin('olive-stop', 'on');
  assert.deepEqual([winner.report.result, winner.report.stop], ['stopped', { state: 'recorded', generation: 2, phase: 'stopped', stopped: true }]);
});

test('관리 olive-stop: 원장을 읽지 못하면 unreadable(exit 1)이고 아무것도 쓰지 않는다. 형식이 틀린 명령은 사용법 오류다', async () => {
  const broken = new Store({ query: async (sql: string, params?: unknown[]) => {
    if (sql.includes('front_stop_ledger')) throw new Error('relation missing');
    return database.db.query(sql, params);
  }, transaction: database.db.transaction }, f.now);
  for (const action of ['on', 'off', 'status'] as const) {
    assert.deepEqual(await runAdmin(broken, { name: 'olive-stop', action }), { code: 1, report: { schema: 'homelab-bot-admin/v1', command: `olive-stop ${action}`, result: 'unreadable' } });
  }
  assert.deepEqual(await rows(), []);
  assert.equal((await database.db.query("SELECT 1 FROM audit")).rows.length, 0);
  for (const argv of [['olive-stop'], ['olive-stop', 'on', 'now'], ['olive-stop', 'start'], ['olive-stop', 'ON']]) assert.throws(() => parseAdminArgs(argv), AdminUsage);
  const lines: string[] = [];
  const code = await executeAdmin(['olive-stop', 'on'], async () => ({ store: f.store, close: async () => {} }), line => lines.push(line));
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(lines[0]!), { schema: 'homelab-bot-admin/v1', command: 'olive-stop on', result: 'stopped',
    stop: { state: 'recorded', generation: 1, phase: 'stopped', stopped: true } });
});

const BOT = '900000000000000001';
let ids = 9100;
const say = (text: string): EventInput => ({ id: String(ids++), actor: 'fixture-owner', scope: { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-chat', parent: null },
  kind: 'message', text: `<@${BOT}> ${text}`, mention: true, botUser: BOT });
const contents = async () => (await database.db.query<{ payload: { content: string } }>('SELECT payload FROM outbox ORDER BY created_at,id')).rows.map(r => r.payload.content);

test('접수 닫힘 빈 원장: 원장이 없던 때와 같은 결과와 문구다(부탁·조회·관리 요청)', async () => {
  const intake = new FrontIntake(f.store, f.gate, f.reader);
  assert.equal((await intake.receive(say('adguard 메모리 좀 봐 줘'))).outcome, 'unavailable');
  assert.equal((await intake.receive(say('살아 있어?'))).outcome, 'lookup');
  assert.equal((await intake.receive(say('비상 정지 걸어'))).outcome, 'admin_refused');
  // outbox 행은 같은 시각이라 순서 대신 문구 집합을 본다.
  const out = await contents();
  assert.equal(out.length, 3);
  assert.equal(out.filter(text => text === FRONT_TEXT.unavailable).length, 1);
  assert.equal(out.filter(text => text === FRONT_TEXT.adminOnly).length, 1);
  assert.equal(out.filter(text => text === FRONT_TEXT.stopped).length, 0);
});

test('접수 닫힘 정지 중: 새 부탁·조회는 고정 안내 한 줄, 관리 요청은 그대로 CLI 안내, 풀린 뒤에는 원래대로다', async () => {
  const intake = new FrontIntake(f.store, f.gate, f.reader);
  await admin('olive-stop', 'on');
  assert.deepEqual(await intake.receive(say('adguard 메모리 좀 봐 줘')), { outcome: 'intake_closed', reason: 'stopped', request: 'adguard 메모리 좀 봐 줘', quoted: [] });
  assert.equal((await intake.receive(say('살아 있어?'))).outcome, 'intake_closed');
  assert.equal((await intake.receive(say('비상 정지 풀어'))).outcome, 'admin_refused');
  assert.equal(FRONT_TEXT.stopped, '올리브가 정지 중이라 지금은 부탁을 받을 수 없어요.');
  assert.deepEqual((await contents()).sort(), [FRONT_TEXT.stopped, FRONT_TEXT.stopped, FRONT_TEXT.adminOnly].sort());
  // 고정 안내도 발송 한 길(공개 검사)을 지나 실제로 나간다.
  assert.equal(await f.publisher.deliver(), true);
  assert.ok(f.rest.messages.some(m => m.body.content.startsWith(FRONT_TEXT.stopped)));
  await admin('olive-stop', 'off');
  assert.equal((await intake.receive(say('adguard 메모리 좀 봐 줘'))).outcome, 'unavailable');
  assert.equal((await intake.receive(say('살아 있어?'))).outcome, 'lookup');
  assert.equal((await database.db.query('SELECT 1 FROM jobs')).rows.length, 0);
});

test('접수 닫힘 원장을 읽지 못함: 닫힌 쪽이지만 정지 문구가 아니라 일반 안내이고, 값 없는 로그 한 줄을 남긴다', async () => {
  const store = new Store({ query: async (sql: string, params?: unknown[]) => {
    if (sql.includes('front_stop_ledger')) throw new Error('statement timeout');
    return database.db.query(sql, params);
  }, transaction: database.db.transaction }, f.now);
  const logs: unknown[][] = [];
  // assert.deepEqual이 logs의 타입을 좁히므로 기록 함수는 단언 전에 한 번만 만든다.
  const capture = (event: string, detail?: Record<string, unknown>) => { logs.push([event, detail]); };
  const intake = new FrontIntake(store, f.gate, f.reader, undefined, capture);
  assert.deepEqual(await intake.receive(say('살아 있어?')), { outcome: 'intake_closed', reason: 'unreadable', request: '살아 있어?', quoted: [] });
  assert.deepEqual(await contents(), [FRONT_TEXT.unavailable]);
  assert.deepEqual(logs, [['stop_ledger_unreadable', undefined]]);
  // 관리 요청은 원장을 읽지 않으므로 로그도 없다.
  assert.equal((await intake.receive(say('비상 정지 걸어'))).outcome, 'admin_refused');
  assert.equal(logs.length, 1);
  // 실제 정지가 적힌 때만 정지 문구다. 원장을 읽을 수 있는 입구로 같은 글을 보내 가른다.
  await admin('olive-stop', 'on');
  const readable = new FrontIntake(f.store, f.gate, f.reader, undefined, capture);
  assert.equal((await readable.receive(say('살아 있어?'))).outcome, 'intake_closed');
  assert.equal((await contents()).filter(text => text === FRONT_TEXT.stopped).length, 1);
  assert.equal(logs.length, 1);
});

test('원장 DB 제약: TRUNCATE와 READ COMMITTED보다 높은 격리의 쓰기를 거절하고, 쓰기는 advisory lock을 잡는다', async () => {
  await insert(1, 'stop_prepared');
  await assert.rejects(database.pg.exec('TRUNCATE front_stop_ledger'), /front_stop_ledger_append_only/);
  await assert.rejects(database.pg.exec('TRUNCATE front_stop_ledger RESTART IDENTITY CASCADE'), /front_stop_ledger_append_only/);
  await assert.rejects(database.pg.transaction(async tx => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await tx.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,'stopped','cli',1)");
  }), /front_stop_ledger_isolation/);
  const held = await database.pg.transaction(async tx => {
    await tx.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,'stopped','cli',1)");
    return (await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid()")).rows[0]!.n;
  });
  assert.equal(held, 1);
  assert.deepEqual((await rows()).map(r => r.slice(0, 2)), [[1, 'stop_prepared'], [1, 'stopped']]);
  // 031은 다시 돌려도(이미 적용된 DB) 트리거를 겹쳐 만들지 않는다.
  await database.pg.exec(await readFile('migrations/031_front_stop_ledger.sql', 'utf8'));
  await assert.rejects(database.pg.exec('TRUNCATE front_stop_ledger'), /front_stop_ledger_append_only/);
});

test('관리 olive-stop 단계 사이 실패: 첫 단계를 적은 뒤 읽기가 실패하면 failed(exit 1)이고 앞 단계 행이 남으며, 다시 내면 잇는다', async () => {
  // on: 1 첫 읽기, 2 정지 준비의 잠금 뒤 읽기, 3 정지 확정의 잠금 뒤 읽기.
  const lines: string[] = [];
  const code = await executeAdmin(['olive-stop', 'on'], async () => ({ store: failAt(3), close: async () => {} }), line => lines.push(line));
  assert.equal(code, 1);
  assert.deepEqual(JSON.parse(lines[0]!), { schema: 'homelab-bot-admin/v1', command: 'olive-stop on', result: 'failed' });
  assert.deepEqual(await rows(), [[1, 'stop_prepared', 'cli']]);
  assert.equal(await stopRecordAnswer(REPLY_TO, database.db), null);
  assert.equal((await database.db.query("SELECT 1 FROM audit")).rows.length, 0);
  assert.deepEqual([(await admin('olive-stop', 'off')).report.result], ['stop_pending']);
  const resumed = await admin('olive-stop', 'on');
  assert.deepEqual([resumed.report.result, resumed.report.stop], ['stopped', { state: 'recorded', generation: 1, phase: 'stopped', stopped: true }]);
  // off: 1 첫 읽기, 2 풀기 준비, 3 풀기 확정.
  assert.deepEqual(await runAdmin(failAt(3), { name: 'olive-stop', action: 'off' }),
    { code: 1, report: { schema: 'homelab-bot-admin/v1', command: 'olive-stop off', result: 'failed' } });
  assert.deepEqual((await rows()).map(r => r.slice(0, 2)), [[1, 'stop_prepared'], [1, 'stopped'], [1, 'release_prepared']]);
  assert.deepEqual((await admin('olive-stop', 'off')).report.stop, { state: 'recorded', generation: 1, phase: 'released', stopped: false });
  // 첫 단계의 잠금 뒤 읽기에서 실패하면 아무것도 적지 않았으니 unreadable이다.
  assert.deepEqual(await runAdmin(failAt(2), { name: 'olive-stop', action: 'on' }),
    { code: 1, report: { schema: 'homelab-bot-admin/v1', command: 'olive-stop on', result: 'unreadable' } });
  assert.equal((await rows()).length, 4);
  // 원장 밖의 실패(감사 쓰기)는 executeAdmin이 failed로 답한다. 원장 행은 이미 적혔다.
  const noAudit = new Store({ query: async (sql: string, params?: unknown[]) => {
    if (sql.includes('INSERT INTO audit')) throw new Error('connection lost');
    return database.db.query(sql, params);
  }, transaction: database.db.transaction }, f.now);
  const failed: string[] = [];
  assert.equal(await executeAdmin(['olive-stop', 'on'], async () => ({ store: noAudit, close: async () => {} }), line => failed.push(line)), 1);
  assert.equal(JSON.parse(failed[0]!).result, 'failed');
  assert.deepEqual((await rows()).slice(4).map(r => r.slice(0, 2)), [[2, 'stop_prepared'], [2, 'stopped']]);
});

test('관리 olive-stop 겹침: 확정 단계에서 원장이 이미 바뀌었으면(stale) 지금 상태로 결과를 고른다', async () => {
  const append = (query: Query, generation: number, phase: string) =>
    query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES ($1,$2,'cli',1)", [generation, phase]);
  // on: 정지 준비 뒤 다른 명령이 같은 세대를 확정했다 → already_stopped(0), 확정 행은 하나.
  const on = await runAdmin(ledgerHook(async (n, q) => { if (n === 3) await append(q, 1, 'stopped'); }), { name: 'olive-stop', action: 'on' });
  assert.deepEqual([on.code, on.report.result, on.report.stop], [0, 'already_stopped', { state: 'recorded', generation: 1, phase: 'stopped', stopped: true }]);
  assert.deepEqual((await rows()).map(r => r.slice(0, 2)), [[1, 'stop_prepared'], [1, 'stopped']]);
  // off: 풀기 준비 뒤 새 정지 준비가 왔다 → stop_pending(3), 풀지 않는다.
  const pending = await runAdmin(ledgerHook(async (n, q) => { if (n === 3) await append(q, 2, 'stop_prepared'); }), { name: 'olive-stop', action: 'off' });
  assert.deepEqual([pending.code, pending.report.result, pending.report.stop?.state], [3, 'stop_pending', 'recorded']);
  await admin('olive-stop', 'on');
  // off: 풀기 준비 뒤 새 정지가 확정까지 됐다 → already_stopped(0).
  const stopped = await runAdmin(ledgerHook(async (n, q) => { if (n === 3) { await append(q, 3, 'stop_prepared'); await append(q, 3, 'stopped'); } }),
    { name: 'olive-stop', action: 'off' });
  assert.deepEqual([stopped.code, stopped.report.result, stopped.report.stop], [0, 'already_stopped', { state: 'recorded', generation: 3, phase: 'stopped', stopped: true }]);
  // off: 풀기 준비 뒤 다른 명령이 먼저 풀었다 → not_stopped(0), 풀림 행은 하나.
  const released = await runAdmin(ledgerHook(async (n, q) => { if (n === 3) await append(q, 3, 'released'); }), { name: 'olive-stop', action: 'off' });
  assert.deepEqual([released.code, released.report.result], [0, 'not_stopped']);
  assert.deepEqual((await rows()).map(r => r.slice(0, 2)), [[1, 'stop_prepared'], [1, 'stopped'], [1, 'release_prepared'], [2, 'stop_prepared'],
    [2, 'stopped'], [2, 'release_prepared'], [3, 'stop_prepared'], [3, 'stopped'], [3, 'release_prepared'], [3, 'released']]);
  const results = (await database.db.query<{ result: string }>("SELECT detail->>'result' AS result FROM audit WHERE kind='admin_command' ORDER BY id")).rows.map(r => r.result);
  assert.deepEqual(results, ['already_stopped', 'stop_pending', 'stopped', 'already_stopped', 'not_stopped']);
});

test('정지가 원장 잠금을 기다리는 시간은 가장 오래 쥐는 자리보다 길고, 두 번 기다려도 homelab CLI의 kubectl 요청 시한 안이다', () => {
  assert.ok(LINK_LOCK_HOLD_MS < STOP_LOCK_WAIT_MS);
  assert.ok(STOP_LOCK_WAIT_MS * 2 < 20_000);
});

test('걸기·풀기 길은 관리 진입점뿐이다: 원장에 쓰는 SQL은 stop-ledger.ts에만, 단계 쓰기 함수는 admin.ts만 부르고 링크 정지 모듈은 풀기 확정(commitRelease)만 부른다', async () => {
  const files = (await readdir('src')).filter(name => name.endsWith('.ts'));
  const writers: string[] = [];
  const callers: string[] = [];
  const releasers: string[] = [];
  for (const name of files) {
    const text = await readFile(`src/${name}`, 'utf8');
    if (/(INSERT INTO|UPDATE|DELETE FROM)\s+front_stop_ledger/.test(text)) writers.push(name);
    if (name !== 'stop-ledger.ts' && /\b(prepareStop|commitStop|prepareRelease)\b/.test(text)) callers.push(name);
    if (name !== 'stop-ledger.ts' && /\bcommitRelease\b/.test(text)) releasers.push(name);
  }
  assert.deepEqual(writers, ['stop-ledger.ts']);
  assert.deepEqual(callers, ['admin.ts']);
  assert.deepEqual(releasers, ['admin.ts', 'olive-link-stop.ts']);
});
