import { after, before, beforeEach, test } from 'node:test';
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
import { authorityRead, intakeOpen, readStopLedger, stopRecordAnswer } from '../src/stop-ledger.js';
import type { StopLedgerState } from '../src/stop-ledger.js';
import { fixture, localDatabase } from './helpers.js';

// O08 F2 현관 정지 원장: migration 031, 원장 읽기의 세 갈래, stop_record 답, 관리 진입점의 olive-stop, 정지 중 접수 닫힘.
let database: Awaited<ReturnType<typeof localDatabase>>;
let f: Awaited<ReturnType<typeof fixture>>;
before(async () => { database = await localDatabase(); });
beforeEach(async () => {
  await database.pg.exec('TRUNCATE events,conversations,jobs,results,outbox,schedules,denied_actors,controls,audit,incidents,front_stop_ledger RESTART IDENTITY CASCADE');
  f = await fixture(database.db);
});
after(async () => { await database.pg.close(); });

const REPLY_TO = '00000000-0000-4000-8000-000000000001';
const admin = (...argv: string[]) => runAdmin(f.store, parseAdminArgs(argv));
const rows = async () => (await database.db.query<{ generation: number; phase: string; actor: string }>(
  'SELECT generation::int AS generation, phase, actor FROM front_stop_ledger ORDER BY seq')).rows.map(r => [r.generation, r.phase, r.actor]);
const insert = (generation: number, phase: string) => database.db.query(
  "INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES ($1,$2,'cli',1)", [generation, phase]);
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
    assert.equal(ran.at(-1), 31);
    assert.equal(MIGRATIONS.at(-1), '031_front_stop_ledger.sql');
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
    assert.deepEqual(await migrate(db), [31]);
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
  assert.deepEqual(await intake.receive(say('adguard 메모리 좀 봐 줘')), { outcome: 'intake_closed', request: 'adguard 메모리 좀 봐 줘', quoted: [] });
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

test('접수 닫힘 원장을 읽지 못함: 닫힌 쪽으로 고정 안내다(기록 없음으로 보지 않는다)', async () => {
  const store = new Store({ query: async (sql: string, params?: unknown[]) => {
    if (sql.includes('front_stop_ledger')) throw new Error('statement timeout');
    return database.db.query(sql, params);
  }, transaction: database.db.transaction }, f.now);
  const intake = new FrontIntake(store, f.gate, f.reader);
  assert.equal((await intake.receive(say('살아 있어?'))).outcome, 'intake_closed');
  assert.deepEqual(await contents(), [FRONT_TEXT.stopped]);
});

test('걸기·풀기 길은 관리 진입점뿐이다: 원장에 쓰는 SQL은 stop-ledger.ts에만, 단계 쓰기 함수는 admin.ts만 부른다', async () => {
  const files = (await readdir('src')).filter(name => name.endsWith('.ts'));
  const writers: string[] = [];
  const callers: string[] = [];
  for (const name of files) {
    const text = await readFile(`src/${name}`, 'utf8');
    if (/(INSERT INTO|UPDATE|DELETE FROM)\s+front_stop_ledger/.test(text)) writers.push(name);
    if (name !== 'stop-ledger.ts' && /\b(prepareStop|commitStop|prepareRelease|commitRelease)\b/.test(text)) callers.push(name);
  }
  assert.deepEqual(writers, ['stop-ledger.ts']);
  assert.deepEqual(callers, ['admin.ts']);
});
