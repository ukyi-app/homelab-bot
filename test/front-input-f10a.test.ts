import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import * as tls from 'node:tls';
import { PGlite } from '@electric-sql/pglite';
import type { Database } from '../src/database.js';
import { migrate } from '../src/database.js';
import { ConfigError, loadPublisherConfig } from '../src/config.js';
import type { PublisherConfig } from '../src/config.js';
import { ScopeSchema } from '../src/contracts.js';
import type { EventInput, Scope } from '../src/contracts.js';
import { FRONT_TEXT, FrontIntake, cancelRequest } from '../src/front-intake.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import type { DeskTimers, FrontRawPort } from '../src/front-olive-desk.js';
import { ALERT_INPUT_SEND_MS, INPUT_RETENTION_MS, cancelBody, inputBody, inputByMessage, inputScope, insertCancel, insertInput, knownExecutionGeneration, openCancels, openInputs, settleJob } from '../src/front-input-jobs.js';
import { LINK_ENVELOPE_TTL_MS } from '../src/front-link-jobs.js';
import { CLOCK_SKEW_MS } from '../src/olive-control-limits.js';
import { PolicyGate } from '../src/policy.js';
import type { InputJob } from '../src/front-input-jobs.js';
import { frontRawBytes } from '../src/front-raw-bytes.js';
import { ALIVE_TEXT } from '../src/plain-lookup.js';
import { FRONT_RAW_RETENTION_MS, FRONT_RAW_SEND_MARGIN_MS } from '../src/front-raw-store.js';
import type { FrontRawPurge } from '../src/front-raw-store.js';
import { digestOf } from '../src/olive-control-canonical.js';
import { freshIds, seal } from '../src/olive-control.js';
import { encodeFrame, FrameDecoder } from '../src/olive-framing.js';
import { INPUT_SEND_MARGIN_MS, InputFollower, syncExecutionGeneration } from '../src/olive-link-input.js';
import type { InputChannel } from '../src/olive-link-input.js';
import { startPublisher } from '../src/main.js';
import type { LinkTimers } from '../src/olive-link.js';
import { receivedMark } from '../src/front-reactions.js';
import { Store } from '../src/store.js';
import { fixture, localDatabase, thread } from './helpers.js';
import { Trace, boot as bootLive } from './t20-harness.js';
import { publisherConfig } from './t20-harness.js';
import { dropDatabase } from './drop-database.js';

// O08 F10a 현관 말 → 감독 접수: 이관 033의 제약, B-F05 바이트·digest, 말 입구의 입력·취소 갈래와 조건, 링크의 싣기·조회·확정(수신 루프 밖),
// 실행 세대 영속, 꺼짐(env 없음·명시적 off)과 켜짐 대조군.

const BOT = '900000000000000001';
const OWNER = 'fixture-owner';
const chat: Scope = { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-chat', parent: null };
const other: Scope = { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-notifications', parent: null };
let ids = 7000;
const say = (text: string, options: Partial<EventInput> = {}): EventInput =>
  ({ id: String(ids++), actor: OWNER, scope: chat, kind: 'message', text: `<@${BOT}> ${text}`, mention: true, botUser: BOT, ...options });
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(cond: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!await cond()) {
    if (Date.now() > until) throw new Error('waitFor timed out');
    await settle(5);
  }
}
const opened: { pg: PGlite }[] = [];
// PGlite 하나가 수백 MB를 잡는다. 파일 끝까지 모아 두면 시험 수만큼 쌓이므로 시험마다 닫고, 반복문에서 여럿을 차례로 쓰면 한 바퀴 끝에서 close()로 먼저 닫는다.
afterEach(async () => { for (const d of opened.splice(0)) await d.pg.close(); });
async function db() {
  const d = await localDatabase();
  opened.push(d);
  return { ...d, close: async () => { opened.splice(opened.indexOf(d), 1); await d.pg.close(); } };
}

const COMPLETE: FrontRawPurge = { purged: 0, overdue: 0, unreadable: 0, complete: true };
function fakeStore() {
  const state = { puts: [] as Buffer[], forgets: [] as string[], purges: 0, purge: COMPLETE as FrontRawPurge | Error, closed: 0 };
  const port: FrontRawPort = {
    put: async (bytes, receivedAt) => {
      state.puts.push(Buffer.from(bytes));
      return { ref: `front-raw/${randomUUID()}`, digest: sha(bytes), expiresAt: receivedAt + FRONT_RAW_RETENTION_MS };
    },
    forget: async ref => { state.forgets.push(ref); return true; },
    read: async () => null,
    held: async () => false,
    purgeExpired: async () => { state.purges++; if (state.purge instanceof Error) throw state.purge; return state.purge; },
    metrics: () => '',
    close: async () => { state.closed++; },
  };
  return { port, state };
}
function manualTimers() {
  const calls = { set: 0 };
  const timers: DeskTimers = { setInterval: () => { calls.set++; return calls.set; }, clearInterval: () => {} };
  return { calls, timers };
}
// 말 입구와 접수대를 띄운다. agreed: 링크가 인사를 마쳤는가. store: null이면 보관소 설정 없음.
async function intake(options: { agreed?: boolean; store?: ReturnType<typeof fakeStore> | null; ready?: boolean } = {}) {
  const d = await db();
  const f = await fixture(d.db);
  const store = options.store === undefined ? fakeStore() : options.store;
  if (store && options.ready === false) store.state.purge = { ...COMPLETE, complete: false };
  const logs: { event: string; fields: unknown }[] = [];
  const log = (event: string, fields?: Record<string, unknown>) => { logs.push({ event, fields }); };
  const desk = new FrontOliveDesk(d.db, store?.port ?? null, f.now, log, manualTimers().timers);
  const link = { agreed: options.agreed ?? true, kicks: 0 };
  desk.attach({ agreed: () => link.agreed, kickInputs: () => { link.kicks++; } });
  desk.start();
  if (store) await waitFor(() => store.state.purges > 0);
  await settle();
  const front = new FrontIntake(f.store, f.gate, f.reader, undefined, log, desk);
  const outbox = async () => (await d.db.query<{ payload: { content: string } }>('SELECT payload FROM outbox ORDER BY created_at, idempotency_key')).rows.map(r => r.payload.content);
  const rows = async () => (await d.db.query<Record<string, unknown>>('SELECT * FROM front_input_jobs ORDER BY created_at')).rows;
  const cancels = async () => (await d.db.query<Record<string, unknown>>('SELECT * FROM front_input_cancels ORDER BY created_at')).rows;
  const stop = async (phase: 'stop_prepared' | 'stopped' | 'release_prepared' | 'released', generation = 1) =>
    d.db.query('INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES ($1,$2,$3,$4)', [generation, phase, 'cli', f.now()]);
  return { d, f, desk, front, store, link, logs, outbox, rows, cancels, stop };
}

// ---- 이관 033

test('이관 033: 032까지 있는 DB에 033만 더하고 세 표는 비어 있으며, 다시 돌리면 아무것도 하지 않는다', async () => {
  const pg = new PGlite();
  try {
    const migrations = (await readdir('migrations')).filter(n => n.endsWith('.sql')).sort();
    for (const file of migrations.filter(n => Number.parseInt(n.slice(0, 3), 10) <= 32)) await pg.exec(await readFile(`migrations/${file}`, 'utf8'));
    const d: Database = { query: async <T>(sql: string, params: unknown[] = []) => params.length ? pg.query<T>(sql, params) : { rows: ((await pg.exec(sql)).at(-1)?.rows ?? []) as T[] },
      transaction: fn => pg.transaction(tx => fn({ query: (sql, params = []) => tx.query(sql, params), transaction: () => { throw new Error('nested'); } })) };
    assert.deepEqual(await migrate(d), [33, 34, 35, 36, 37, 38, 39, 40, 41]);
    for (const table of ['front_input_jobs', 'front_input_cancels', 'front_execution_generation']) {
      assert.equal((await d.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n, 0, table);
    }
    assert.deepEqual(await migrate(d), []);
    // 다시 적용해도 트리거가 겹치지 않는다.
    await pg.exec(await readFile('migrations/033_front_input_jobs.sql', 'utf8'));
    assert.equal((await d.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid='front_input_jobs'::regclass AND NOT tgisinternal")).rows[0]!.n, 2);
  } finally { await pg.close(); }
});

test('이관 033 제약: 같은 메시지는 한 행, 지우기·비우기·식별 칸 고치기·확정 행 고치기·시한 내리기를 거절하고, 취소는 입력마다 하나다', async () => {
  const { db: d, pg } = await db();
  const spec = { messageId: '5001', scope: chat, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: 1000, stopGeneration: 0 };
  assert.equal(await insertInput(d, spec, 1), true);
  assert.equal(await insertInput(d, { ...spec, sourceRef: `front-raw/${randomUUID()}` }, 2), false);
  const row = (await inputByMessage(d, '5001'))!;
  assert.equal(row.expiresAt, 1000 + INPUT_RETENTION_MS);
  assert.equal(row.requestDigest, digestOf(inputBody(row)));
  await assert.rejects(d.query('DELETE FROM front_input_jobs'), /front_input_jobs_append_only/);
  await assert.rejects(pg.exec('TRUNCATE front_input_jobs CASCADE'), /front_input_jobs_append_only/);
  for (const set of ["stop_generation=1", "source_ref='front-raw/00000000-0000-4000-8000-000000000001'", "message_id='5002'", "request_digest=repeat('b',64)", "channel_id='x'",
    "guild_id='other-guild'", "parent_id='fixture-chat'", "scope_kind='dm'"]) {
    await assert.rejects(d.query(`UPDATE front_input_jobs SET ${set}`), /front_input_jobs_fixed/, set);
  }
  // 원문 칸은 없다. 만료는 받은 때 + 168시간이 아니면 행이 들어가지 않는다.
  const raw = (id: string, scope: { guild: string | null; parent: string | null; kind: string }, expiresAt = 1 + INPUT_RETENTION_MS) =>
    d.query("INSERT INTO front_input_jobs(job_id,message_id,guild_id,channel_id,parent_id,scope_kind,actor_id,source,source_ref,source_digest,received_at,expires_at,"
      + "stop_generation,request_digest,state,created_at) VALUES ($1,$2,$3,'c',$4,$5,'a','admin',$6,repeat('a',64),1,$7,0,repeat('a',64),'open',1)",
    [randomUUID(), id, scope.guild, scope.parent, scope.kind, `front-raw/${randomUUID()}`, expiresAt]);
  await assert.rejects(raw('5003', { guild: 'g', parent: null, kind: 'channel' }, 2), /check constraint/);
  // 대화 범위의 종류와 빈 칸의 짝: DM만 서버가 없고, 스레드만 부모가 있다. 종류는 Scope의 셋뿐이다.
  for (const [id, scope] of [['5004', { guild: 'g', parent: null, kind: 'dm' }], ['5005', { guild: null, parent: null, kind: 'channel' }],
    ['5006', { guild: 'g', parent: null, kind: 'thread' }], ['5007', { guild: 'g', parent: 'p', kind: 'channel' }], ['5008', { guild: null, parent: 'p', kind: 'dm' }],
    ['5009', { guild: 'g', parent: null, kind: 'group' }]] as const) {
    await assert.rejects(raw(id, scope), /check constraint/, id);
  }  await d.query('UPDATE front_input_jobs SET last_expires_at = 50');
  await assert.rejects(d.query('UPDATE front_input_jobs SET last_expires_at = 40'), /front_input_jobs_expiry/);
  assert.equal(await insertCancel(d, { inputJobId: row.jobId, messageId: '5010' }, 3), true);
  assert.equal(await insertCancel(d, { inputJobId: row.jobId, messageId: '5011' }, 4), false);
  await assert.rejects(insertCancel(d, { inputJobId: randomUUID(), messageId: '5012' }, 5));
  await d.query("UPDATE front_input_jobs SET state='confirmed', outcome='queued', settled_at=9");
  await assert.rejects(d.query("UPDATE front_input_jobs SET outcome='refused'"), /front_input_jobs_settled/);
  await assert.rejects(d.query('DELETE FROM front_input_cancels'), /front_input_cancels_append_only/);
  // 실행 세대는 오르기만 한다.
  await d.query('INSERT INTO front_execution_generation(singleton,generation,observed_at) VALUES (true,3,1)');
  await assert.rejects(d.query('UPDATE front_execution_generation SET generation=2'), /front_execution_generation_raise_only/);
  await assert.rejects(d.query('INSERT INTO front_execution_generation(singleton,generation,observed_at) VALUES (false,9,1)'));
  await assert.rejects(d.query('DELETE FROM front_execution_generation'), /front_execution_generation_append_only/);
});

// ---- B-F05

test('B-F05: 접수대가 보관소에 넣는 바이트와 봉투의 digest가 공용 벡터와 같다(53바이트, 7b682c2a…)', async () => {
  const vector = JSON.parse(readFileSync(new URL('../../test/fixtures/olive-control-v2/content/b-f05-input-v1.json', import.meta.url), 'utf8')) as
    { value: { request: string; quoted: string[] }; bytes_b64url: string; byte_length: number; sha256: string };
  const expected = Buffer.from(vector.bytes_b64url, 'base64url');
  assert.deepEqual(frontRawBytes({ request: vector.value.request, quoted: vector.value.quoted }), expected);
  const h = await intake();
  // 말 입구는 멘션을 덜고 요청과 인용을 나눈다. 벡터의 request·quoted가 되는 글을 보낸다.
  const outcome = await h.front.receive(say(`${vector.value.request}\n> ${vector.value.quoted[0]}\n> ${vector.value.quoted[1]}`, { text: `<@${BOT}>${vector.value.request}\n> A\n> 가` }));
  assert.equal(outcome.outcome, 'submitted');
  assert.equal(h.store!.state.puts.length, 1);
  assert.deepEqual(h.store!.state.puts[0], expected);
  assert.equal(expected.length, vector.byte_length);
  const row = (await openInputs(h.d.db))![0]!;
  assert.equal(row.sourceDigest, vector.sha256);
  const body = inputBody(row) as { source_ref: { digest: string; ref: string; expires_at: number } };
  assert.equal(body.source_ref.digest, vector.sha256);
  assert.equal(body.source_ref.expires_at, row.receivedAt + 168 * 3_600_000);
  assert.doesNotMatch(JSON.stringify(body), /셋|"A"|가/);
  // 같은 값의 상수: 보관소 기한·전송 여유를 링크 쪽에 다시 둔 값.
  assert.equal(INPUT_RETENTION_MS, FRONT_RAW_RETENTION_MS);
  assert.equal(INPUT_SEND_MARGIN_MS, FRONT_RAW_SEND_MARGIN_MS);
});

// ---- 말 입구의 입력 갈래

test('입력 조건: 링크 인사·보관소 준비·보관소 설정·원장 열림 중 하나라도 아니면 지금의 고정 안내이고 원문 쓰기·행이 0이다', async () => {
  const cases: [string, Parameters<typeof intake>[0], ((h: Awaited<ReturnType<typeof intake>>) => Promise<unknown>) | undefined, string][] = [
    ['인사 전', { agreed: false }, undefined, FRONT_TEXT.unavailable],
    ['보관소 준비 안 됨', { ready: false }, undefined, FRONT_TEXT.unavailable],
    ['보관소 설정 없음', { store: null }, undefined, FRONT_TEXT.unavailable],
    ['정지 중', {}, h => h.stop('stop_prepared'), FRONT_TEXT.stopped],
  ];
  for (const [name, options, before, text] of cases) {
    const h = await intake(options);
    await before?.(h);
    const outcome = await h.front.receive(say('배포 하나 봐 줘'));
    assert.notEqual(outcome.outcome, 'submitted', name);
    assert.deepEqual(await h.outbox(), [text], name);
    assert.equal(h.store?.state.puts.length ?? 0, 0, name);
    assert.deepEqual(await h.rows(), [], name);
    await h.d.close();
  }
  // 넷이 맞으면 배정하고 글 없이 반응할 말로만 적는다. 원문은 어디에도 적지 않는다.
  const h = await intake();
  assert.equal((await h.front.receive(say('배포 하나 봐 줘'))).outcome, 'submitted');
  assert.deepEqual(await h.outbox(), []);
  assert.equal(h.store!.state.puts.length, 1);
  assert.equal((await h.rows()).length, 1);
  assert.equal(h.link.kicks, 1);
  const marks = (await h.d.db.query("SELECT key, value FROM controls WHERE key LIKE 'front-reaction:%'")).rows;
  assert.equal(marks.length, 1);
  assert.doesNotMatch(JSON.stringify(marks), /배포 하나/);
  // 정지가 풀린 세대면 본문의 정지 세대는 그 세대다.
  const r = await intake();
  await r.stop('stop_prepared', 2); await r.stop('stopped', 2); await r.stop('release_prepared', 2); await r.stop('released', 2);
  await r.front.receive(say('다른 부탁'));
  assert.equal((await openInputs(r.d.db))![0]!.stopGeneration, 2);
});

test('살아 있어?: 상태마다 그때 아는 사실로 답하고, 받을 수 있다고 한 상태에서만 바로 뒤의 보통 부탁이 접수된다', async () => {
  const release = async (h: Awaited<ReturnType<typeof intake>>) => { for (const phase of ['stop_prepared', 'stopped', 'release_prepared', 'released'] as const) await h.stop(phase); };
  const cases: [string, Parameters<typeof intake>[0], ((h: Awaited<ReturnType<typeof intake>>) => Promise<unknown>) | undefined, string][] = [
    ['연결됨', {}, undefined, '올리브와 연결돼 있어요. 지금 부탁을 받을 수 있어요.'],
    ['정지가 풀림', {}, release, '올리브와 연결돼 있어요. 지금 부탁을 받을 수 있어요.'],
    ['연결 안 됨', { agreed: false }, undefined, '글은 읽고 있지만 올리브와 연결이 준비되지 않아 지금은 부탁을 받을 수 없어요.'],
    ['연결도 보관소도 안 됨', { agreed: false, ready: false }, undefined, '글은 읽고 있지만 올리브와 연결이 준비되지 않아 지금은 부탁을 받을 수 없어요.'],
    ['보관소 준비 안 됨', { ready: false }, undefined, '올리브와 연결돼 있지만 부탁을 보관할 곳이 준비되지 않아 지금은 부탁을 받을 수 없어요.'],
    ['보관소 설정 없음', { store: null }, undefined, '올리브와 연결돼 있지만 부탁을 보관할 곳이 준비되지 않아 지금은 부탁을 받을 수 없어요.'],
    ['정지 중', {}, h => h.stop('stop_prepared'), '올리브가 정지 중이라 지금은 부탁을 받을 수 없어요.'],
    ['정지 중이고 연결 안 됨', { agreed: false }, h => h.stop('stop_prepared'), '올리브가 정지 중이라 지금은 부탁을 받을 수 없어요.'],
  ];
  for (const [name, options, before, text] of cases) {
    const h = await intake(options);
    await before?.(h);
    await h.front.receive(say('올리브 살아 있어?'));
    assert.deepEqual(await h.outbox(), [text], name);
    assert.deepEqual(await h.rows(), [], name);
    assert.equal(h.store?.state.puts.length ?? 0, 0, name);
    const { outcome } = await h.front.receive(say('배포 하나 봐 줘'));
    assert.equal(outcome === 'submitted', text.endsWith('받을 수 있어요.'), name);
    await h.d.close();
  }
  // 연결 기능이 꺼진 배치는 접수대 없이 조립한다.
  const h = await intake();
  const off = new FrontIntake(h.f.store, h.f.gate, h.f.reader, undefined, () => {});
  await off.receive(say('올리브 살아 있어?'));
  assert.deepEqual(await h.outbox(), ['글은 읽고 있지만 올리브와 연결하는 기능이 꺼져 있어 부탁을 받을 수 없어요.']);
  assert.equal((await off.receive(say('배포 하나 봐 줘'))).outcome, 'unavailable');
});

test('살아 있어?: 같은 현관에서 연결이 끊기거나 원문 쓰기가 실패하면 다음 물음의 답이 따라 바뀐다', async () => {
  const store = fakeStore();
  const h = await intake({ store });
  const ask = async () => {
    const message = say('살아 있어?');
    await h.front.receive(message);
    return (await h.d.db.query<{ content: string }>("SELECT payload->>'content' AS content FROM outbox WHERE idempotency_key=$1", [`front:${message.id}`])).rows[0]!.content;
  };
  assert.equal(await ask(), ALIVE_TEXT.open);
  h.link.agreed = false;
  assert.equal(await ask(), ALIVE_TEXT.disconnected);
  h.link.agreed = true;
  assert.equal(await ask(), ALIVE_TEXT.open);
  const { FrontRawError } = await import('../src/front-raw-store.js');
  store.port.put = async () => { throw new FrontRawError('no_space', 'write', 'copy', 'ENOSPC'); };
  assert.equal((await h.front.receive(say('부탁 하나'))).outcome, 'unavailable');
  assert.equal(await ask(), ALIVE_TEXT.unprepared);
});

test('같은 메시지: 다시 오면 같은 job_id·참조·digest·만료를 쓰고 원문을 다시 쓰지 않는다(링크가 끊긴 뒤라도)', async () => {
  const h = await intake();
  const message = say('로그 좀 봐 줘');
  await h.front.receive(message);
  const first = (await openInputs(h.d.db))!;
  h.f.advance(60_000);
  // 조건이 그대로 맞는 재전달과 링크가 끊긴 뒤의 재전달 둘 다.
  assert.equal((await h.front.receive(message)).outcome, 'submitted');
  h.link.agreed = false;
  await h.front.receive(message);
  assert.deepEqual(await openInputs(h.d.db), first);
  assert.equal(h.store!.state.puts.length, 1);
  assert.deepEqual(h.store!.state.forgets, []);
  assert.deepEqual(await h.outbox(), []);
});

test('보관소 실패: put이 실패하면 받을 수 없음 안내, 행 0, 경보 기록이고 다음 확인 전까지 입력 갈래가 닫힌다', async () => {
  const store = fakeStore();
  const h = await intake({ store });
  const { FrontRawError } = await import('../src/front-raw-store.js');
  store.port.put = async () => { throw new FrontRawError('no_space', 'write', 'copy', 'ENOSPC'); };
  await h.front.receive(say('부탁 하나'));
  assert.deepEqual(await h.outbox(), [FRONT_TEXT.unavailable]);
  assert.deepEqual(await h.rows(), []);
  assert.deepEqual(h.logs.find(l => l.event === 'front_raw_alert')?.fields, { op: 'put', reason: 'no_space', stage: 'write', dir: 'copy', code: 'ENOSPC' });
  assert.equal(h.desk.ready(), false);
  assert.match(h.desk.metrics(), /homelab_bot_front_input_ready 0/);
});

test('033 대화 범위: 스레드·채널·DM에서 받은 입력 행만으로 Scope를 다시 만들면 ScopeSchema를 지나고 같은 권한 검사를 통과한다', async () => {
  const h = await intake();
  const policy = await h.f.gate.current();
  const gate = PolicyGate.fixed({ ...policy, dmEnabled: true }, h.d.db, h.f.now);
  const front = new FrontIntake(h.f.store, gate, h.f.reader, undefined, () => {}, h.desk);
  const dm: Scope = { kind: 'dm', guild: null, channel: 'fixture-dm', parent: null };
  for (const scope of [thread, chat, dm]) {
    const message = say('부탁 하나', { scope });
    assert.equal((await front.receive(message)).outcome, 'submitted', scope.kind);
    const row = (await inputByMessage(h.d.db, message.id))!;
    const rebuilt = ScopeSchema.parse(inputScope(row));
    assert.deepEqual(rebuilt, scope);
    await gate.authorize(row.actorId, rebuilt);
  }
  // 다시 만든 범위로도 지금 입구처럼 거절된다: DM이 꺼진 정책에서는 DM 행의 범위가 통과하지 않는다.
  const dmRow = (await openInputs(h.d.db))!.find(r => r.scopeKind === 'dm')!;
  await assert.rejects(h.f.gate.authorize(dmRow.actorId, inputScope(dmRow)), /denied/);
});

test('행 넣기 예외: 다른 행이 배정된 것을 본 때만 원문을 잊고, 커밋됐거나 늦게 커밋된 행은 감독에 싣는다', async () => {
  // sent는 감독에 실리는 때다. now는 접수가 끝나자마자, beat는 다음 박자다. other는 다른 처리가 같은 메시지를 먼저 배정한 것이다.
  for (const [mode, kept, sent] of [['after', true, 'now'], ['late', true, 'beat'], ['before', true, null], ['reread', true, 'now'], ['other', false, 'now']] as const) {
    const { db: real } = await db();
    const supervisor = await follower(real, confirmed('queued'));
    await supervisor.drive();
    let late: (() => Promise<unknown>) | undefined;
    let thrown = false;
    const faulty = { query: (async (sql: string, params?: unknown[]) => {
      if (sql.includes('INSERT INTO front_input_jobs')) {
        // 커밋 응답 전에 연결이 끊긴 것처럼: 서버에서는 들어갔을 수도(after·reread), 아닐 수도(before), 나중에 들어갈 수도(late) 있다.
        if (mode === 'other') await seed(real, '6201');
        else if (mode === 'late') late = () => real.query(sql, params);
        else if (mode !== 'before') await real.query(sql, params);
        thrown = true;
        throw new Error('connection_lost');
      }
      if (mode === 'reread' && thrown) throw new Error('connection_lost');
      return real.query(sql, params);
    }) as Database['query'], transaction: real.transaction };
    const store = fakeStore();
    const desk = new FrontOliveDesk(faulty, store.port, () => 1_800_000_000_000, () => {}, manualTimers().timers);
    desk.attach({ agreed: () => true, kickInputs: again => { supervisor.f.kick(again); } });
    desk.start();
    await waitFor(() => desk.ready());
    await assert.rejects(desk.submit({ messageId: '6201', actorId: OWNER, scope: chat, request: '부탁 하나', quoted: [], stopGeneration: 0 }), /connection_lost/, mode);
    await supervisor.f.settled();
    assert.equal(supervisor.sent.length, sent === 'now' ? 1 : 0, mode);
    await late?.();
    supervisor.f.poll();
    await supervisor.f.settled();
    assert.deepEqual(supervisor.sent.map(s => s.action), sent === null ? [] : ['input_submit'], mode);
    const rows = (await real.query<{ source_ref: string }>('SELECT source_ref FROM front_input_jobs')).rows;
    assert.equal(rows.length, mode === 'before' ? 0 : 1, mode);
    assert.equal(store.state.forgets.length, kept ? 0 : 1, mode);
  }
});

// ---- 취소 갈래

test('취소: 인용 밖 "아니"만 같은 대화·같은 사람의 마지막 부탁을 가리키고, 정지 안내보다 먼저이며, 두 번째는 새 행이 없다', async () => {
  assert.equal(cancelRequest('아니'), true);
  assert.equal(cancelRequest('멈춰!'), true);
  assert.equal(cancelRequest('취소해 줘'), true);
  assert.equal(cancelRequest('아니 그게 아니라 배포 상태 알려줘'), false);
  const h = await intake();
  await h.front.receive(say('첫 부탁'));
  await h.front.receive(say('둘째 부탁'));
  const inputs = (await openInputs(h.d.db))!;
  // 인용 안의 "아니"는 요청이 아니다: 새 부탁으로 배정된다.
  assert.equal((await h.front.receive(say('셋째 부탁', { text: `<@${BOT}> 셋째 부탁\n> 아니` }))).outcome, 'submitted');
  const latest = (await openInputs(h.d.db))!.at(-1)!;
  assert.equal(inputs.length + 1, 3);
  // 정지가 적혀도 취소는 받는다(정지 안내 앞).
  await h.stop('stop_prepared');
  const cancel = await h.front.receive(say('아니'));
  assert.deepEqual(cancel.outcome === 'cancel' && cancel.result, 'marked');
  const [row] = (await openCancels(h.d.db))!;
  assert.equal(row!.inputJobId, latest.jobId);
  assert.equal(row!.requestDigest, digestOf(cancelBody(row!)));
  // 두 번째 "아니"는 같은 부탁의 취소가 이미 있어 새 행이 없다(더 오래된 부탁으로 넘어가지 않는다).
  const again = await h.front.receive(say('취소'));
  assert.deepEqual(again.outcome === 'cancel' && again.result, 'already');
  assert.equal((await openCancels(h.d.db))!.length, 1);
  // 다른 대화에는 취소할 부탁이 없다.
  const elsewhere = await h.front.receive(say('아니', { scope: other }));
  assert.deepEqual(elsewhere.outcome === 'cancel' && elsewhere.result, 'none');
  // 정지 중의 새 부탁은 지금의 정지 안내다.
  await h.front.receive(say('넷째 부탁'));
  // 첫 취소는 반응으로 알리므로 글이 없다.
  assert.deepEqual(await h.outbox(), [FRONT_TEXT.cancelled, FRONT_TEXT.nothingToCancel, FRONT_TEXT.stopped]);
  // 관리 요청 거절이 취소보다 먼저다.
  assert.equal((await h.front.receive(say('비상 정지 걸어'))).outcome, 'admin_refused');
});

// ---- 링크의 입력 따라잡기(연결 없이 채널만 흉내 낸다)

type Sent = { action: string; body: Record<string, unknown>; job: unknown };
function channel(reply: (sent: Sent) => Record<string, unknown> | null) {
  const sent: Sent[] = [];
  const ch: InputChannel = {
    closed: () => false, agreed: () => true,
    request: (action, body, job) => { const s = { action, body, job }; sent.push(s); return Promise.resolve(reply(s)); },
  };
  return { sent, ch };
}
const status = (s: Sent, state: Record<string, unknown>) => ({ in_reply_to: 'x', job_id: s.body.job_id, action: s.action === 'job_lookup' ? s.body.action : s.action,
  request_digest: (s.job as { request_digest: string }).request_digest, status: state });
const confirmed = (outcome: string) => (s: Sent) => status(s, { state: 'confirmed', result: { outcome } });
async function follower(d: Database, reply: (sent: Sent) => Record<string, unknown> | null, now = { t: 1_800_000_000_000 }) {
  const { sent, ch } = channel(reply);
  const forgets: string[] = [];
  const logs: string[] = [];
  const f = new InputFollower({ db: d, store: new Store(d, () => now.t), log: event => { logs.push(event); }, now: () => now.t, resendMinMs: 0, resendMaxMs: 0,
    forget: async ref => { forgets.push(ref); } }, ch);
  const drive = async () => { f.kick(); await f.settled(); };
  return { sent, forgets, logs, drive, now, f };
}
async function seed(d: Database, messageId = '6001', receivedAt = 1_800_000_000_000, stopGeneration = 0): Promise<InputJob> {
  await insertInput(d, { messageId, scope: chat, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'c'.repeat(64), receivedAt, stopGeneration }, receivedAt);
  return (await inputByMessage(d, messageId))!;
}
const stateOf = async (d: Database, table: string, jobId: string) =>
  (await d.query<{ state: string; outcome: string | null }>(`SELECT state, outcome FROM ${table} WHERE job_id = $1`, [jobId])).rows[0];

test('따라잡기: 열린 입력을 저장된 본문 그대로 input_submit으로 싣고 queued·refused를 적는다. refused는 원문을 잊는다', async () => {
  const { db: d } = await db();
  const job = await seed(d);
  const queued = await follower(d, confirmed('queued'));
  await queued.drive();
  assert.deepEqual(queued.sent.map(s => s.action), ['input_submit']);
  assert.deepEqual(queued.sent[0]!.body, inputBody(job));
  assert.deepEqual(queued.sent[0]!.job, { job_id: job.jobId, action: 'input_submit', request_digest: job.requestDigest });
  assert.deepEqual(await stateOf(d, 'front_input_jobs', job.jobId), { state: 'confirmed', outcome: 'queued' });
  assert.deepEqual(queued.forgets, []);
  const other = await seed(d, '6002');
  const refused = await follower(d, confirmed('refused'));
  await refused.drive();
  assert.deepEqual(await stateOf(d, 'front_input_jobs', other.jobId), { state: 'confirmed', outcome: 'refused' });
  assert.deepEqual(refused.forgets, [other.sourceRef]);
});

test('따라잡기: 접수가 닫혔으면 싣지 않고, 실은 적 없이 세대가 바뀌면 묻지 않고 lapsed, 실은 뒤 세대가 바뀌면 같은 job_id의 job_lookup으로 묻는다', async () => {
  const { db: d } = await db();
  const ledger = (generation: number, phase: string) => d.query('INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES ($1,$2,$3,1)', [generation, phase, 'cli']);
  const job = await seed(d);
  const silent = await follower(d, () => null);
  await ledger(1, 'stop_prepared');
  await silent.drive();
  assert.deepEqual(silent.sent, []);
  // 풀린 뒤 세대가 1이 되었다. 본문은 세대 0이라 다시 실을 수 없고, 실은 적이 없어 감독은 이 작업을 모른다.
  await ledger(1, 'stopped'); await ledger(1, 'release_prepared'); await ledger(1, 'released');
  await silent.drive();
  assert.deepEqual(silent.sent, []);
  assert.deepEqual(await stateOf(d, 'front_input_jobs', job.jobId), { state: 'confirmed', outcome: 'lapsed' });
  assert.deepEqual(silent.forgets, [job.sourceRef]);
  // 세대 1에서 실었는데 답이 없었다(감독 거절일 수 있다). 그 뒤 세대 2가 되면 같은 job_id·digest로 묻는다.
  const sentJob = await seed(d, '6003', 1_800_000_000_000, 1);
  const now = { t: 1_800_000_000_000 };
  const timeouts = await follower(d, s => s.action === 'job_lookup' ? status(s, { state: 'unknown' }) : null, now);
  await timeouts.drive();
  assert.deepEqual(timeouts.sent.map(s => s.action), ['input_submit']);
  await ledger(2, 'stop_prepared'); await ledger(2, 'stopped'); await ledger(2, 'release_prepared'); await ledger(2, 'released');
  await timeouts.drive();
  assert.deepEqual(timeouts.sent.map(s => s.action), ['input_submit', 'job_lookup']);
  assert.deepEqual(timeouts.sent[1]!.body, { job_id: sentJob.jobId, action: 'input_submit', request_digest: sentJob.requestDigest });
  // 실은 봉투의 시한(+허용폭)이 지나기 전에는 모른다는 답만으로 끝내지 않는다.
  assert.deepEqual(await stateOf(d, 'front_input_jobs', sentJob.jobId), { state: 'open', outcome: null });
  now.t += 31_001;
  await timeouts.drive();
  assert.deepEqual(await stateOf(d, 'front_input_jobs', sentJob.jobId), { state: 'confirmed', outcome: 'lapsed' });
});

test('따라잡기: 취소는 감독이 입력을 queued로 확정한 뒤에만 input_cancel로 싣고(정지 중에도) cancelled를 적는다', async () => {
  const { db: d } = await db();
  const job = await seed(d);
  // 감독은 입력을 받았지만 답이 없었다(시한). 그 뒤 취소가 적히고 접수가 닫혔다.
  const sup = { lookup: 'pending' as 'pending' | 'queued' };
  const f = await follower(d, s => s.action === 'input_cancel' ? confirmed('cancelled')(s)
    : s.action === 'job_lookup' ? (sup.lookup === 'queued' ? confirmed('queued')(s) : status(s, { state: 'pending' })) : null);
  await f.drive();
  assert.deepEqual(f.sent.map(s => s.action), ['input_submit']);
  await insertCancel(d, { inputJobId: job.jobId, messageId: '6100' }, 1_800_000_000_001);
  const [cancel] = (await openCancels(d))!;
  await d.query('INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,$1,$2,1)', ['stop_prepared', 'cli']);
  // 입력이 아직 열렸으면(감독이 pending) 취소를 싣지 않는다. 입력도 다시 싣지 않고 묻기만 한다.
  await f.drive();
  assert.deepEqual(f.sent.map(s => s.action), ['input_submit', 'job_lookup']);
  assert.deepEqual(await stateOf(d, 'front_input_cancels', cancel!.jobId), { state: 'open', outcome: null });
  // 감독이 queued라 답하면 그 뒤에 취소를 싣는다. 취소는 세대가 없어 정지 중에도 싣는다.
  sup.lookup = 'queued';
  await f.drive();
  assert.deepEqual(f.sent.map(s => s.action), ['input_submit', 'job_lookup', 'job_lookup', 'input_cancel']);
  assert.deepEqual(f.sent[3]!.body, { job_id: cancel!.jobId, input_job_id: job.jobId });
  assert.deepEqual(await stateOf(d, 'front_input_jobs', job.jobId), { state: 'confirmed', outcome: 'queued' });
  assert.deepEqual(await stateOf(d, 'front_input_cancels', cancel!.jobId), { state: 'confirmed', outcome: 'cancelled' });
  assert.deepEqual(f.forgets, []);
});

test('따라잡기: 자동 진단(alert)의 입력은 받은 뒤 5분이 지나면 싣지 않고 lapsed로 끝내 원문을 잊고, 관리자의 입력은 그대로 싣는다. 실은 적이 있으면 묻고 큐에 든 답을 따른다', async () => {
  const { db: d } = await db();
  const at = 1_800_000_000_000;
  const alertInput = async (messageId: string) => {
    await insertInput(d, { messageId, scope: chat, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'c'.repeat(64), receivedAt: at, stopGeneration: 0, source: 'alert' }, at);
    return (await inputByMessage(d, messageId))!;
  };
  const fresh = await alertInput('6201');
  const just = await follower(d, confirmed('queued'), { t: at + ALERT_INPUT_SEND_MS - 1 });
  await just.drive();
  assert.deepEqual(just.sent.map(s => s.action), ['input_submit']);
  assert.equal((await stateOf(d, 'front_input_jobs', fresh.jobId))!.outcome, 'queued');
  // 답을 잃은 채 끊겼다. 시한 뒤에 다시 이어지면 같은 본문을 싣지 않고 묻는다.
  const asked = await alertInput('6202');
  await (await follower(d, () => null, { t: at })).drive();
  const old = await alertInput('6203');
  const mine = await seed(d, '6204', at);
  const late = await follower(d, confirmed('queued'), { t: at + ALERT_INPUT_SEND_MS });
  await late.drive();
  assert.deepEqual(late.sent.map(s => [s.action, s.body.job_id]).sort(), [['input_submit', mine.jobId], ['job_lookup', asked.jobId]]);
  assert.deepEqual([(await stateOf(d, 'front_input_jobs', asked.jobId))!.outcome, (await stateOf(d, 'front_input_jobs', old.jobId))!.outcome, (await stateOf(d, 'front_input_jobs', mine.jobId))!.outcome],
    ['queued', 'lapsed', 'queued']);
  assert.deepEqual(late.forgets, [old.sourceRef]);
});

test('따라잡기: 한 번도 싣지 않은 입력에 취소가 적히면 싣지 않고 lapsed로 끝내고 원문을 잊으며, 취소도 싣지 않고 not_found다', async () => {
  const { db: d } = await db();
  const job = await seed(d);
  await insertCancel(d, { inputJobId: job.jobId, messageId: '6101' }, 1_800_000_000_001);
  const [cancel] = (await openCancels(d))!;
  const f = await follower(d, confirmed('queued'));
  await f.drive();
  assert.deepEqual(f.sent, []);
  assert.deepEqual(await stateOf(d, 'front_input_jobs', job.jobId), { state: 'confirmed', outcome: 'lapsed' });
  assert.deepEqual(await stateOf(d, 'front_input_cancels', cancel!.jobId), { state: 'confirmed', outcome: 'not_found' });
  assert.deepEqual(f.forgets, [job.sourceRef]);
});

test('따라잡기: 입력이 답 없이 거절된 뒤 취소가 적히고 감독이 회복해 그 입력을 모르면, 입력을 다시 싣지 않고 봉투 시한 뒤 lapsed이며 취소는 싣지 않는다', async () => {
  const { db: d } = await db();
  const job = await seed(d);
  // 가짜 감독: 복원 중에는 input_submit을 답 없이 거절하고, input_cancel은 세대가 없어 받는다(모르는 입력이면 not_found).
  const sup = { restoring: true, inputs: new Set<unknown>() };
  const now = { t: 1_800_000_000_000 };
  const f = await follower(d, s => {
    if (s.action === 'input_submit') {
      if (sup.restoring) return null;
      sup.inputs.add(s.body.job_id);
      return confirmed('queued')(s);
    }
    if (s.action === 'input_cancel') return confirmed(sup.inputs.has(s.body.input_job_id) ? 'cancelled' : 'not_found')(s);
    return sup.inputs.has(s.body.job_id) ? confirmed('queued')(s) : status(s, { state: 'unknown' });
  }, now);
  await f.drive();
  await insertCancel(d, { inputJobId: job.jobId, messageId: '6102' }, now.t + 1);
  const [cancel] = (await openCancels(d))!;
  sup.restoring = false;
  // 감독이 모른다고 답해도 봉투 시한(+허용폭) 전에는 끝내지 않는다(옛 봉투가 아직 받아들여질 수 있다).
  await f.drive(); await f.drive();
  assert.deepEqual(await stateOf(d, 'front_input_jobs', job.jobId), { state: 'open', outcome: null });
  now.t += LINK_ENVELOPE_TTL_MS + CLOCK_SKEW_MS;
  await f.drive();
  assert.deepEqual(f.sent.map(s => s.action), ['input_submit', 'job_lookup', 'job_lookup', 'job_lookup']);
  assert.equal(sup.inputs.size, 0);
  assert.deepEqual(await stateOf(d, 'front_input_jobs', job.jobId), { state: 'confirmed', outcome: 'lapsed' });
  assert.deepEqual(await stateOf(d, 'front_input_cancels', cancel!.jobId), { state: 'confirmed', outcome: 'not_found' });
  assert.deepEqual(f.forgets, [job.sourceRef]);
});

test('따라잡기: lapsed 판정은 job_lookup을 묻기 직전 시각으로 한다(답이 늦게 와 그 사이 시한이 지나도 끝내지 않는다)', async () => {
  const { db: d } = await db();
  const job = await seed(d);
  const now = { t: 1_800_000_000_000 };
  const late = { ms: 0 };
  const f = await follower(d, s => {
    if (s.action !== 'job_lookup') return null;
    now.t += late.ms;
    return status(s, { state: 'unknown' });
  }, now);
  await f.drive();
  const deadline = (await inputByMessage(d, job.messageId))!.lastExpiresAt! + CLOCK_SKEW_MS;
  // 세대가 바뀌어 다시 실을 수 없다.
  for (const phase of ['stop_prepared', 'stopped', 'release_prepared', 'released']) {
    await d.query('INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,$1,$2,1)', [phase, 'cli']);
  }
  now.t = deadline - 1;
  late.ms = 5_000;
  await f.drive();
  assert.deepEqual(f.sent.map(s => s.action), ['input_submit', 'job_lookup']);
  assert.deepEqual(await stateOf(d, 'front_input_jobs', job.jobId), { state: 'open', outcome: null });
  late.ms = 0;
  await f.drive();
  assert.deepEqual(await stateOf(d, 'front_input_jobs', job.jobId), { state: 'confirmed', outcome: 'lapsed' });
});

test('따라잡기 박자: 열린 행이 없으면 박자(poll)는 표를 읽지 않고, 열린 행이 남은 동안만 다시 돈다. kick은 늘 돈다', async () => {
  const { db: d } = await db();
  let reads = 0;
  const counted = { query: (async (sql: string, params?: unknown[]) => {
    if (sql.includes('front_input_jobs') || sql.includes('front_input_cancels')) reads++;
    return d.query(sql, params);
  }) as Database['query'], transaction: d.transaction.bind(d) };
  const h = await follower(counted, () => null);
  const tick = async () => { h.f.poll(); await h.f.settled(); };
  await tick();
  const idle = reads;
  assert.ok(idle > 0);
  await tick(); await tick();
  assert.equal(reads, idle);
  // 새 행은 접수대의 kick으로 실린다. 답이 없어 열린 채 남으면 박자가 다시 돈다(job_lookup으로 잇는다).
  await seed(d);
  await h.drive();
  assert.deepEqual(h.sent.map(s => s.action), ['input_submit']);
  const before = reads;
  await tick();
  assert.ok(reads > before);
  assert.deepEqual(h.sent.map(s => s.action), ['input_submit', 'job_lookup']);
});

// ---- 실행 세대 영속

test('실행 세대: 본 값을 033에 더 높은 값만 적고, 작은 답은 낮추지 않고 regressed로 남기며, 032 released 행도 아는 값이다', async () => {
  const { db: d } = await db();
  const logs: { event: string; fields: unknown }[] = [];
  const deps = { db: d, log: (event: string, fields?: Record<string, unknown>) => { logs.push({ event, fields }); }, now: () => 5 };
  assert.deepEqual(await knownExecutionGeneration(d), { known: false });
  assert.deepEqual(await syncExecutionGeneration(deps, async () => 3), { known: true, current: 3, prepared: null });
  assert.deepEqual(await knownExecutionGeneration(d), { known: true, current: 3, prepared: null });
  assert.deepEqual(await syncExecutionGeneration(deps, async () => 2), { known: true, current: 3, prepared: null });
  assert.deepEqual(logs.find(l => l.event === 'olive_link_execution_regressed')?.fields, { known: 3, answered: 2 });
  assert.deepEqual(await syncExecutionGeneration(deps, async () => null), { known: true, current: 3, prepared: null });
  // 풀기 확정으로 받은 값(032)이 더 크면 그 값이 아는 값이다.
  await d.query("INSERT INTO front_link_jobs(job_id,action,stop_generation,attempt,execution_generation,request_digest,state,outcome,created_by,created_at,settled_at)"
    + " VALUES ($1,'release_commit',1,1,7,repeat('a',64),'confirmed','released','olive_link',1,2)", [randomUUID()]);
  assert.deepEqual(await syncExecutionGeneration(deps, async () => 6), { known: true, current: 7, prepared: null });
  assert.equal((await d.query<{ generation: string }>('SELECT generation::text AS generation FROM front_execution_generation')).rows[0]!.generation, '3');
  assert.deepEqual(await syncExecutionGeneration(deps, async () => 9), { known: true, current: 9, prepared: null });
  assert.equal((await d.query<{ generation: string }>('SELECT generation::text AS generation FROM front_execution_generation')).rows[0]!.generation, '9');
});

test('실행 세대: 아는 값을 읽지 못한 바퀴에서는 감독 답으로 권위 값을 정하지 않고(모름) 적지도 않으며, 다음 바퀴에 다시 정한다', async () => {
  const { db: d } = await db();
  await d.query('INSERT INTO front_execution_generation(singleton,generation,observed_at) VALUES (true,9,1)');
  const logs: string[] = [];
  let down = true;
  const flaky = { query: (async (sql: string, params?: unknown[]) => {
    if (down) throw new Error('connection_lost');
    return d.query(sql, params);
  }) as Database['query'] };
  const deps = { db: flaky, log: (event: string) => { logs.push(event); }, now: () => 5 };
  // 되돌린 감독 장부의 작은 답(4)을 받아도 이 연결의 권위 값이 되지 않는다.
  assert.deepEqual(await syncExecutionGeneration(deps, async () => 4), { known: false });
  assert.deepEqual(logs, ['olive_link_execution_unreadable']);
  down = false;
  assert.deepEqual(await syncExecutionGeneration(deps, async () => 4), { known: true, current: 9, prepared: null });
  assert.equal((await d.query<{ generation: string }>('SELECT generation::text AS generation FROM front_execution_generation')).rows[0]!.generation, '9');
});

// ---- 꺼짐과 켜짐 대조군(3.3)

const BASE_ENV = { DATABASE_URL: 'postgresql://u:p@db/x', DISCORD_BOT_TOKEN: 't', GRAFANA_READER_TOKEN: 't', HEALTHCHECKS_PING_URL: 'https://hc.example/x',
  GITHUB_REVIEW_WEBHOOK_SECRET: 'fixture-webhook-secret', WORKER_URL: 'http://worker:8080/', GRAFANA_URL: 'http://grafana/', KUBERNETES_API_URL: 'https://k8s/',
  WORKER_CONTROL_PRIVATE_KEY: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  RUNTIME_POLICIES: JSON.stringify({ revision: 'r1', owner: '100000000000000001', guild: '100000000000000002', conversationChannel: '100000000000000003',
    notificationChannel: '100000000000000004', dmEnabled: false, services: ['homelab-bot'] }) };
const ON_ENV = { OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm', OLIVE_LINK_SUPERVISOR_HOST: 'supervisor.olive-system.svc', OLIVE_LINK_SUPERVISOR_PORT: '8443',
  OLIVE_LINK_SUPERVISOR_NAMESPACE: 'olive-system', OLIVE_LINK_SUPERVISOR_DNS_NAME: 'supervisor.olive-system.svc', OLIVE_LINK_FRONT_DOOR_NAMESPACE: 'homelab-bot',
  OLIVE_LINK_POLICY_REVISION: 'policy-7', OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt', OLIVE_LINK_TLS_KEY_FILE: '/t/key',
  OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' };
const RAW_ENV = { FRONT_RAW_DIR: '/var/lib/front-raw', FRONT_RAW_COPY_DIR: '/mnt/ssd/front-raw' };
// 읽힌 키를 센다. 보관소 키가 env에 있어도 꺼짐이면 읽히지 않아야 한다.
function counted(env: Record<string, string>) {
  const reads: string[] = [];
  const proxy = new Proxy(env, { get(target, key) { if (typeof key === 'string') reads.push(key); return Reflect.get(target, key); } });
  return { proxy, reads: () => reads.filter(key => key.startsWith('FRONT_RAW_')) };
}

test('꺼짐(env 없음·명시적 off): 보관소 키 읽기 0, 설정에 보관소·링크 칸 없음. 켜짐 대조군은 두 키를 읽고, 하나만 있으면 기동을 거절한다', () => {
  for (const off of [{}, { OLIVE_LINK: 'off' }] as Record<string, string>[]) {
    const env = counted({ ...BASE_ENV, ...RAW_ENV, ...off });
    const config = loadPublisherConfig(env.proxy, Date.now());
    assert.deepEqual(env.reads(), [], JSON.stringify(off));
    assert.equal('frontRaw' in config, false);
    assert.equal('oliveLink' in config, false);
  }
  const on = counted({ ...BASE_ENV, ...ON_ENV, ...RAW_ENV });
  assert.deepEqual(loadPublisherConfig(on.proxy, Date.now()).frontRaw, { dir: RAW_ENV.FRONT_RAW_DIR, copyDir: RAW_ENV.FRONT_RAW_COPY_DIR });
  assert.deepEqual([...new Set(on.reads())].sort(), ['FRONT_RAW_COPY_DIR', 'FRONT_RAW_DIR']);
  // 켰는데 둘 다 없으면 보관소 없이 뜬다(입력 갈래만 닫힘).
  assert.equal('frontRaw' in loadPublisherConfig({ ...BASE_ENV, ...ON_ENV }, Date.now()), false);
  assert.throws(() => loadPublisherConfig({ ...BASE_ENV, ...ON_ENV, FRONT_RAW_DIR: RAW_ENV.FRONT_RAW_DIR }, Date.now()),
    (error: unknown) => error instanceof ConfigError && error.problems.includes('FRONT_RAW_COPY_DIR(missing)'));
});

function spies() {
  const calls = { open: 0, timers: 0, connect: 0, readFile: 0 };
  const timers: LinkTimers = {
    setTimeout: (fn, ms) => { calls.timers++; return setTimeout(fn, ms); },
    clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    setInterval: (fn, ms) => { calls.timers++; return setInterval(fn, ms); },
    clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
  };
  return { calls, timers };
}
async function boot(config: PublisherConfig, s: ReturnType<typeof spies>, files: Record<string, string> = {}) {
  const d = await db();
  const store = fakeStore();
  const logs: { event: string; fields: unknown }[] = [];
  const publisher = await startPublisher(config, { db: d.db, gatewayUrl: () => new Promise(() => {}), ports: { app: 0, alerts: 0 },
    serviceAccount: { tokenFile: '/nonexistent', caFile: null }, idleMs: 20, stopTimeoutMs: 3000, log: (event, fields) => { logs.push({ event, fields }); },
    oliveLink: { timers: s.timers, periods: { reconnectMinMs: 60_000, materialReloadMs: 60_000 },
      connect: () => { s.calls.connect++; throw new Error('no supervisor in this test'); },
      readFile: path => { s.calls.readFile++; return files[path]!; } },
    frontRaw: { open: () => { s.calls.open++; return store.port; } } });
  return { publisher, logs, store };
}

test('꺼짐(env 없음·명시적 off) 게시 서버: 보관소 열기·보관소 I/O·접수대 타이머·입력 봉투 0, front_raw 기록과 지표 0. 켜짐 대조군은 열고 정리하고 타이머를 건다', async () => {
  for (const off of [{}, { OLIVE_LINK: 'off' }] as Record<string, string>[]) {
    const config = loadPublisherConfig({ ...BASE_ENV, ...RAW_ENV, ...off }, Date.now());
    const s = spies();
    const { publisher, logs, store } = await boot(publisherConfig({ frontRaw: config.frontRaw, oliveLink: config.oliveLink }), s);
    await settle(150);
    const metrics = await (await fetch(`http://127.0.0.1:${publisher.ports.app}/metrics`)).text();
    await publisher.stop();
    assert.deepEqual(s.calls, { open: 0, timers: 0, connect: 0, readFile: 0 }, JSON.stringify(off));
    assert.deepEqual([store.state.puts.length, store.state.purges, store.state.forgets.length, store.state.closed], [0, 0, 0, 0]);
    assert.equal(logs.filter(l => l.event.startsWith('front_raw') || l.event.startsWith('front_input')).length, 0);
    assert.doesNotMatch(metrics, /front_input|front_raw|front_ack|front_reaction|source_fetch|source_unanswered/);
  }
  // 켜짐 대조군: 같은 주입 자리로 보관소를 한 번 열고, 첫 정리를 돌고, 접수대 타이머를 건다.
  const { makePki, FRONT_DOOR_NS } = await import('./olive-link-certs.js');
  const pki = makePki();
  const leaf = pki.frontDoor();
  const files = { '/t/ca': pki.ca.pem, '/t/crt': leaf.pem, '/t/key': leaf.keyPem,
    '/v/sign': generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    '/v/sup': generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString() };
  const config = loadPublisherConfig({ ...BASE_ENV, ...ON_ENV, ...RAW_ENV, OLIVE_LINK_FRONT_DOOR_NAMESPACE: FRONT_DOOR_NS }, Date.now());
  const s = spies();
  const { publisher, logs, store } = await boot(publisherConfig({ frontRaw: config.frontRaw, oliveLink: config.oliveLink }), s, files);
  await waitFor(() => store.state.purges > 0);
  const metrics = await (await fetch(`http://127.0.0.1:${publisher.ports.app}/metrics`)).text();
  await publisher.stop();
  assert.equal(s.calls.open, 1);
  assert.ok(s.calls.timers >= 3, String(s.calls.timers));
  assert.equal(store.state.closed, 1);
  assert.deepEqual(logs.find(l => l.event === 'front_raw')?.fields, { mode: 'configured' });
  assert.match(metrics, /homelab_bot_front_input_ready 1/);
  assert.match(metrics, /homelab_bot_front_ack_fallback_total\{reason="forbidden"\} 0\n/);
  // 원문 조회 응답기도 켜짐에서만 조립된다(지표가 그 근거).
  assert.match(metrics, /homelab_bot_olive_link_source_fetch_total\{result="chunk"\} 0\n/);
});

test('켜짐 진입점: 반응 요청이 401을 받아도 답 발송과 수신의 전송은 멈추지 않아 접수 글이 나간다', async () => {
  const { makePki, FRONT_DOOR_NS } = await import('./olive-link-certs.js');
  const pki = makePki();
  const leaf = pki.frontDoor();
  const files: Record<string, string> = { '/t/ca': pki.ca.pem, '/t/crt': leaf.pem, '/t/key': leaf.keyPem,
    '/v/sign': generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    '/v/sup': generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString() };
  const { oliveLink } = loadPublisherConfig({ ...BASE_ENV, ...ON_ENV, OLIVE_LINK_FRONT_DOOR_NAMESPACE: FRONT_DOOR_NS }, Date.now());
  const d = await db();
  for (const messageId of ['8201', '8202']) {
    await insertInput(d.db, { messageId, scope: chat, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: Date.now(),
      stopGeneration: 0, mark: receivedMark({ id: messageId, channel: chat.channel }, Date.now()) }, Date.now());
  }
  const reactions: string[] = [];
  const posts: string[] = [];
  const send: typeof fetch = async (url, init) => {
    const path = String(url).replace('https://discord.com/api/v10', '');
    if (path.startsWith('http')) throw new Error('fixture_offline');
    if (path.includes('/reactions/')) { reactions.push(`${init!.method} ${path}`); return new Response(null, { status: 401 }); }
    if (init!.method === 'POST') {
      const { content, message_reference } = JSON.parse(init!.body as string) as { content: string; message_reference?: { message_id: string } };
      posts.push(`${content.split('\n')[0]} -> ${message_reference?.message_id}`);
      return Response.json({ id: `90000000000000000${posts.length}` });
    }
    return Response.json([]);
  };
  const live = await bootLive(d.db, publisherConfig({ oliveLink }), new Trace(), { discord: undefined, send,
    oliveLink: { periods: { reconnectMinMs: 60_000, materialReloadMs: 60_000 }, connect: () => { throw new Error('no supervisor in this test'); }, readFile: path => files[path]! } });
  try { await waitFor(() => posts.length === 2); } finally { await live.close(); }
  assert.deepEqual(posts.sort(), ['8201', '8202'].map(id => `${FRONT_TEXT.accepted} -> ${id}`));
  assert.equal(reactions.length, 1);
});

// 켜짐 진입점에 붙는 감독. 인사와 실행 세대에 답하고, 그 밖의 봉투는 answer가 답한다. 받은 봉투는 seen에 쌓는다.
type Asked = { header: { action: string; request_id: string }; body: Record<string, unknown> };
async function liveSupervisor(env: Record<string, string> = {}, answer: (asked: Asked) => [string, object] | undefined = () => undefined) {
  const { makePki, FRONT_DOOR_NS, SUPERVISOR_DNS, SUPERVISOR_NS } = await import('./olive-link-certs.js');
  const pki = makePki();
  const [leaf, cert] = [pki.frontDoor(), pki.supervisor()];
  const supervisorKeys = generateKeyPairSync('ed25519');
  const files: Record<string, string> = { '/t/ca': pki.ca.pem, '/t/crt': leaf.pem, '/t/key': leaf.keyPem,
    '/v/sign': generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    '/v/sup': supervisorKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString() };
  const sockets: tls.TLSSocket[] = [];
  const seen: Asked[] = [];
  const send = (action: string, body: object) => {
    const frame = encodeFrame(Buffer.from(JSON.stringify(seal({ sender: 'supervisor', recipient: 'front-door', action, ...freshIds(), issuedAt: Date.now(), body }, supervisorKeys.privateKey))));
    assert.ok(frame.ok);
    sockets.at(-1)!.write(frame.frame);
  };
  const server = tls.createServer({ cert: cert.pem, key: cert.keyPem, ca: pki.ca.pem, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3' }, socket => {
    sockets.push(socket);
    const decoder = new FrameDecoder();
    socket.on('error', () => {});
    socket.on('data', chunk => {
      for (const envelope of decoder.push(chunk).envelopes) {
        const asked = envelope.value as Asked;
        seen.push(asked);
        const reply = asked.header.action === 'handshake' ? ['handshake_reply', { policy_revision: 'policy-7' }] as const
          : asked.header.action === 'execution_generation_lookup' ? ['execution_generation_reply', { generation: 1 }] as const : answer(asked);
        if (reply) send(reply[0], { in_reply_to: asked.header.request_id, ...reply[1] });
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const loaded = loadPublisherConfig({ ...BASE_ENV, ...ON_ENV, ...RAW_ENV, ...env, OLIVE_LINK_FRONT_DOOR_NAMESPACE: FRONT_DOOR_NS }, Date.now());
  const oliveLink = { ...loaded.oliveLink!, supervisorHost: '127.0.0.1', supervisorPort: (server.address() as AddressInfo).port, supervisorNamespace: SUPERVISOR_NS, supervisorDnsName: SUPERVISOR_DNS };
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
  return { files, loaded, oliveLink, seen, send, close };
}

test('켜짐 진입점: 앞말 조회가 401을 받아도 그 말과 다음 말이 접수되고 감독의 답이 나간다', async () => {
  // 답 글의 조각에 답하는 감독. 접수대는 인사를 마친 연결이 있을 때만 새 말을 받는다.
  const ANSWER = '401 뒤에 나가는 답이에요.';
  const answer = Buffer.from(JSON.stringify({ v: 1, text: ANSWER }));
  const { files, loaded, oliveLink, close } = await liveSupervisor({ FRONT_HISTORY: 'on' }, ({ header, body }) => header.action === 'candidate_fetch'
    ? ['candidate_chunk', { ...body, piece: { state: 'chunk', total: answer.length, chunk_b64url: answer.toString('base64url') } }] : undefined);
  const d = await db();
  const before = Date.now() - 2 * 3_600_000;
  await insertInput(d.db, { messageId: '8301', scope: chat, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: before, stopGeneration: 0 }, before);
  await settleJob(d.db, 'front_input_jobs', (await inputByMessage(d.db, '8301'))!.jobId, 'queued', before);
  let histories = 0;
  const posts: string[] = [];
  const send: typeof fetch = async (url, init) => {
    const path = String(url).replace('https://discord.com/api/v10', '');
    if (path.startsWith('http')) throw new Error('fixture_offline');
    if (path.includes('/messages?')) { histories++; return new Response(null, { status: 401 }); }
    if (init!.method === 'GET') return Response.json({ id: path.split('/').at(-1), type: 0, guild_id: 'fixture-guild' });
    if (init!.method !== 'POST') return new Response(null, { status: 204 });
    posts.push((JSON.parse(init!.body as string) as { content: string }).content.split('\n')[0]!);
    return Response.json({ id: `90000000000000001${posts.length}` });
  };
  const store = fakeStore();
  const trace = new Trace();
  const live = await bootLive(d.db, publisherConfig({ oliveLink, frontRaw: loaded.frontRaw, frontHistory: loaded.frontHistory }), trace, { discord: undefined, send,
    frontRaw: { open: () => ({ ...store.port, held: async () => true }) }, oliveLink: { readFile: path => files[path]! } });
  // 봇 ID가 snowflake여야 멘션으로 부른 말로 알아본다. READY 전에 정한다.
  live.gw.options.userId = BOT;
  try {
    await waitFor(async () => /homelab_bot_front_input_ready 1\n[\s\S]*homelab_bot_olive_link_agreed 1\n|homelab_bot_olive_link_agreed 1\n[\s\S]*homelab_bot_front_input_ready 1\n/
      .test(await (await fetch(`http://127.0.0.1:${live.publisher.ports.app}/metrics`)).text()) && live.gw.identifies.length > 0, 10_000);
    for (const [index, id] of ['8302', '8303'].entries()) {
      live.gw.dispatch(live.gw.latest, index + 2, 'MESSAGE_CREATE', { id, type: 0, guild_id: 'fixture-guild', channel_id: chat.channel, author: { id: OWNER }, content: `<@${BOT}> 부탁 ${id}`, mentions: [{ id: BOT }] });
      await waitFor(async () => await inputByMessage(d.db, id) !== undefined);
    }
    // 답 후보는 앞말 조회가 401을 받은 뒤에야 생긴다. 발송기가 감독에게서 글을 받아 보낸다.
    assert.equal(histories, 1);
    assert.equal(posts.includes(ANSWER), false);
    await d.db.query("INSERT INTO front_output_jobs(job_id,action,request_digest,input_job_id,candidate_digest,purpose,stop_generation,execution_generation,received_at,"
      + "deadline_at,next_attempt_at,state) VALUES ($1,'reply_candidate',repeat('a',64),$2,$3,'answer',0,1,$4,$5,$4,'open')",
    [randomUUID(), (await inputByMessage(d.db, '8301'))!.jobId, sha(answer), Date.now(), Date.now() + 3_600_000]);
    await waitFor(() => posts.includes(ANSWER), 10_000);
  } finally {
    await live.close();
    await close();
  }
  assert.equal(histories, 1);
  assert.deepEqual(store.state.puts.map(bytes => (JSON.parse(bytes.toString('utf8')) as { quoted: string[] }).quoted.length), [1, 1]);
});

test('켜짐 진입점: 같은 채널에 보낼 감독의 답이 있으면 경보 스레드는 그 답이 나간 뒤에 열린다', { timeout: 60_000 }, async () => {
  const ANSWER = '스레드보다 먼저 나가는 답이에요.';
  const bytes = Buffer.from(JSON.stringify({ v: 1, text: ANSWER }));
  const { files, loaded, oliveLink, seen, send: reply, close } = await liveSupervisor({ ALERT_THREADS: 'post' });
  const d = await db();
  const now = Date.now();
  await insertInput(d.db, { messageId: '8501', scope: other, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: now, stopGeneration: 0 }, now);
  const { jobId } = (await inputByMessage(d.db, '8501'))!;
  await settleJob(d.db, 'front_input_jobs', jobId, 'queued', now);
  const posts: string[] = [];
  const send: typeof fetch = async (url, init) => {
    const path = String(url).replace('https://discord.com/api/v10', '');
    if (path.startsWith('http')) throw new Error('fixture_offline');
    if (init!.method === 'GET') return Response.json(path.includes('/messages') ? [] : { id: path.split('/').at(-1), type: 0, guild_id: 'fixture-guild' });
    if (init!.method !== 'POST') return new Response(null, { status: 204 });
    posts.push(path.endsWith('/threads') ? 'thread' : (JSON.parse(init!.body as string) as { content: string }).content.split('\n')[0]!);
    return Response.json({ id: `90000000000000002${posts.length}` });
  };
  const live = await bootLive(d.db, publisherConfig({ oliveLink, frontRaw: loaded.frontRaw, alertThreads: loaded.alertThreads }), new Trace(), { discord: undefined, send,
    frontRaw: { open: () => fakeStore().port }, oliveLink: { readFile: path => files[path]! } });
  const fetches = () => seen.filter(({ header }) => header.action === 'candidate_fetch');
  try {
    await waitFor(async () => /homelab_bot_olive_link_agreed 1\n/.test(await (await fetch(`http://127.0.0.1:${live.publisher.ports.app}/metrics`)).text()), 10_000);
    await d.db.query("INSERT INTO front_output_jobs(job_id,action,request_digest,input_job_id,candidate_digest,purpose,stop_generation,execution_generation,received_at,"
      + "deadline_at,next_attempt_at,state) VALUES ($1,'reply_candidate',repeat('a',64),$2,$3,'answer',0,1,$4,$5,$4,'open')", [randomUUID(), jobId, sha(bytes), now, now + 3_600_000]);
    await waitFor(() => fetches().length === 1, 10_000);
    // 감독이 본문을 주기 전에 경보가 온다. 스레드가 비켰거나 먼저 열린 것을 본 뒤에 본문을 준다.
    const alert = JSON.stringify({ groupKey: 'g', status: 'firing', alerts: [{ fingerprint: 'f', labels: { alertname: 'AdGuardDown', severity: 'critical' } }] });
    assert.equal((await fetch(`http://127.0.0.1:${live.publisher.ports.alerts}/alerts`, { method: 'POST', body: alert })).status, 202);
    await waitFor(async () => posts.includes('thread') || (await d.db.query("SELECT 1 FROM outbox WHERE payload->>'kind'='thread' AND pause_count>0")).rows.length > 0, 10_000);
    const [asked] = fetches();
    reply('candidate_chunk', { in_reply_to: asked!.header.request_id, ...asked!.body, piece: { state: 'chunk', total: bytes.length, chunk_b64url: bytes.toString('base64url') } });
    await waitFor(() => posts.includes('thread') && posts.includes(ANSWER), 10_000);
  } finally { await live.close(); await close(); }
  assert.deepEqual(posts.slice(0, 3), ['AdGuardDown 경보가 울렸어요. (심각)', ANSWER, 'thread']);
});

test('켜짐 진입점의 경보 스위치: 6시간 넘게 기다린 경보 입력의 원문을 off와 post는 경보 표를 읽지 않고 내주고, diagnose만 거절하고 감독에 취소를 싣는다', { timeout: 60_000 }, async () => {
  const bytes = Buffer.from(JSON.stringify({ v: 1, request: '진단해 주세요.', quoted: [] }));
  const HOUR = 3_600_000;
  for (const mode of ['off', 'post', 'diagnose']) {
    const { files, loaded, oliveLink, seen, send, close } = await liveSupervisor({ ALERT_THREADS: mode });
    const d = await db();
    const startedAt = Date.now() - 7 * HOUR;
    await insertInput(d.db, { messageId: '8401', scope: chat, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: sha(bytes), receivedAt: startedAt, stopGeneration: 0, source: 'alert' }, startedAt);
    const job = (await inputByMessage(d.db, '8401'))!;
    await settleJob(d.db, 'front_input_jobs', job.jobId, 'queued', startedAt);
    await d.db.query("INSERT INTO alert_diagnoses(korea_day, seq, post_key, alerts, started_at, state, message_id, conversation_id, sending, settled_at)"
      + " VALUES ($1, 1, 'incident:g:1', '[]', $2, 'submitted', '8401', 'c', true, $2)", [Math.floor((startedAt + 9 * HOUR) / (24 * HOUR)), startedAt]);
    const queries: string[] = [];
    const spy: Database = { query: (sql, params) => { queries.push(sql); return d.db.query(sql, params); },
      transaction: (fn, deadline) => d.db.transaction(tx => fn({ query: (sql, params) => { queries.push(sql); return tx.query(sql, params); }, transaction: tx.transaction }), deadline) };
    const store = fakeStore();
    const live = await bootLive(spy, publisherConfig({ oliveLink, frontRaw: loaded.frontRaw, alertThreads: loaded.alertThreads, alertDiagnose: loaded.alertDiagnose }), new Trace(), {
      frontRaw: { open: () => ({ ...store.port, read: async () => ({ bytes: Buffer.from(bytes), digest: sha(bytes), receivedAt: startedAt, expiresAt: job.expiresAt }) }) }, oliveLink: { readFile: path => files[path]! } });
    const got = (action: string) => seen.filter(({ header }) => header.action === action).map(({ body }) => body);
    try {
      await waitFor(async () => /homelab_bot_front_input_ready 1\n[\s\S]*homelab_bot_olive_link_agreed 1\n|homelab_bot_olive_link_agreed 1\n[\s\S]*homelab_bot_front_input_ready 1\n/
        .test(await (await fetch(`http://127.0.0.1:${live.publisher.ports.app}/metrics`)).text()), 10_000);
      send('source_fetch', { input_job_id: job.jobId, source_ref: job.sourceRef, source_digest: job.sourceDigest, offset: 0 });
      await waitFor(() => got('source_chunk').length === 1, 10_000);
      if (mode === 'diagnose') await waitFor(() => got('input_cancel').length === 1, 10_000);
    } finally { await live.close(); await close(); }
    const { state } = got('source_chunk')[0]!.piece as { state: string };
    assert.deepEqual([state, got('input_cancel').map(body => body.input_job_id)], mode === 'diagnose' ? ['unavailable', [job.jobId]] : ['chunk', []], mode);
    assert.equal(queries.some(sql => /alert_diagnos|alert_firing|alert_admission/.test(sql)), mode === 'diagnose', mode);
    await d.close();
  }
});

test('꺼짐 말 입구: 접수대가 없으면 "아니"와 새 부탁 모두 지금의 고정 안내이고 outbox 행이 바이트까지 같다(시각·ID 고정)', async () => {
  const d = await db();
  const f = await fixture(d.db);
  const front = new FrontIntake(f.store, f.gate, f.reader, undefined, () => {});
  for (const [id, text] of [['8101', '아니'], ['8102', '배포 하나 봐 줘'], ['8103', '취소']] as const) {
    const outcome = await front.receive({ id, actor: OWNER, scope: chat, kind: 'message', text: `<@${BOT}> ${text}`, mention: true, botUser: BOT });
    assert.equal(outcome.outcome, 'unavailable');
  }
  const rows = (await d.db.query<{ row: string }>("SELECT concat_ws('|', job_id, conversation_id, owner_id, scope::text, policy_revision, idempotency_key, payload::text,"
    + " available_at, created_at, service_ids::text, message_key, page_index, state) AS row FROM outbox ORDER BY idempotency_key")).rows.map(r => r.row);
  const expected = (id: string) => `${OWNER}|{"kind": "channel", "guild": "fixture-guild", "parent": null, "channel": "fixture-chat"}|fixture-v1|front:${id}`
    + `|{"kind": "message", "channel": "fixture-chat", "content": "지금은 부탁을 받을 수 없어요.", "replyTo": "${id}", "classification": "safe_summary"}`
    + `|1800000000000|1800000000000|[]|front:${id}|0|pending`;
  assert.deepEqual(rows, ['8101', '8102', '8103'].map(expected));
  assert.deepEqual((await d.db.query('SELECT * FROM front_input_jobs')).rows, []);
  assert.deepEqual((await d.db.query('SELECT * FROM front_input_cancels')).rows, []);
  assert.deepEqual((await d.db.query("SELECT key FROM controls WHERE key LIKE 'front-reaction:%'")).rows, []);
});

// ---- 실제 PostgreSQL(HOMELAB_TEST_PG_SOCKET, 유닉스 소켓). 없으면 건너뛴다.
const PG_SOCKET = process.env.HOMELAB_TEST_PG_SOCKET;
test('실제 PostgreSQL: 033 이관, 두 연결이 같은 메시지를 동시에 배정해도 한 행, 트리거의 거절과 실행 세대 올리기만', { skip: PG_SOCKET ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)' }, async () => {
  const pg = (await import('pg')).default;
  const { Postgres } = await import('../src/database.js');
  const admin = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: 'postgres', max: 1 });
  const name = `f10a_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const pools: InstanceType<typeof pg.Pool>[] = [];
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    const pool = () => { const p = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: name, max: 4 }); p.on('error', () => {}); pools.push(p); return p; };
    const a = new Postgres(pool());
    const b = new Postgres(pool());
    const ran = await migrate(a);
    assert.equal(ran.at(-1), 41);
    const version = (await a.query<{ v: string }>("SELECT current_setting('server_version') AS v")).rows[0]!.v;
    assert.match(version, /^18\./);
    const spec = (ref: string) => ({ messageId: '9001', scope: chat, actorId: OWNER, sourceRef: ref, sourceDigest: 'f'.repeat(64), receivedAt: 1000, stopGeneration: 0 });
    // 두 연결이 같은 메시지를 동시에 넣는다(각자 다른 원문 참조·job_id). 하나만 들어가고 다른 쪽은 false다.
    for (let round = 0; round < 20; round++) {
      const message = String(9100 + round);
      const results = await Promise.all([a, b].map(d => insertInput(d, { ...spec(`front-raw/${randomUUID()}`), messageId: message }, 2)));
      assert.deepEqual(results.sort(), [false, true], message);
      assert.equal((await a.query<{ n: number }>('SELECT count(*)::int AS n FROM front_input_jobs WHERE message_id = $1', [message])).rows[0]!.n, 1);
    }
    assert.equal(await insertInput(a, spec(`front-raw/${randomUUID()}`), 3), true);
    await assert.rejects(a.query('DELETE FROM front_input_jobs'), /front_input_jobs_append_only/);
    await assert.rejects(a.query('TRUNCATE front_input_jobs CASCADE'), /front_input_jobs_append_only/);
    await assert.rejects(a.query("UPDATE front_input_jobs SET source_digest = repeat('0',64)"), /front_input_jobs_fixed/);
    // 실행 세대: 두 연결이 다른 값을 동시에 올려도 큰 값이 남고 낮추지 않는다.
    const { raiseExecutionGeneration } = await import('../src/front-input-jobs.js');
    await Promise.all([raiseExecutionGeneration(a, 5, 1), raiseExecutionGeneration(b, 8, 1), raiseExecutionGeneration(a, 6, 1)]);
    assert.deepEqual(await knownExecutionGeneration(b), { known: true, current: 8, prepared: null });
    assert.equal(await raiseExecutionGeneration(a, 7, 2), false);
    await assert.rejects(a.query('UPDATE front_execution_generation SET generation = 2'), /front_execution_generation_raise_only/);
  } finally {
    await Promise.all(pools.map(p => p.end().catch(() => {})));
    await dropDatabase(admin, name);
    await admin.end();
  }
});
