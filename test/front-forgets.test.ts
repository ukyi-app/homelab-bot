import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import type { Scope } from '../src/contracts.js';
import { MIGRATIONS, Postgres, migrate, migrationVersion } from '../src/database.js';
import type { Database } from '../src/database.js';
import { forgetBody, forgetTarget, inheritForget, openForgets, recordForget } from '../src/front-forgets.js';
import type { ForgetJob } from '../src/front-forgets.js';
import { INPUT_RETENTION_MS, inputByMessage, inputWithdrawn, insertCancel, insertInput, openCancels, settleJob } from '../src/front-input-jobs.js';
import type { InputJob, InputOutcome } from '../src/front-input-jobs.js';
import { digestOf } from '../src/olive-control-canonical.js';
import { parseSourceForgotten } from '../src/olive-control-inputs.js';
import { InputFollower } from '../src/olive-link-input.js';
import { Store } from '../src/store.js';
import { dropDatabase } from './drop-database.js';
import { localDatabase } from './helpers.js';

const OWNER = 'fixture-owner';
const NOW = 1_800_000_000_000;
const chat: Scope = { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-chat', parent: null };
const opened: PGlite[] = [];
afterEach(async () => { for (const pglite of opened.splice(0)) await pglite.close(); });
async function open(): Promise<Database> {
  const { db, pg: pglite } = await localDatabase();
  opened.push(pglite);
  return db;
}
let ids = 9_000_000;
const nextId = () => String(++ids);
type Copy = readonly [InputJob, boolean];
// 입력 하나. copies는 원문에 붙인 앞말과, 그 답도 붙였는가다.
async function say(db: Database, options: { outcome?: InputOutcome | null; copies?: readonly Copy[]; at?: number; messageId?: string } = {}): Promise<InputJob> {
  const messageId = options.messageId ?? nextId();
  const at = options.at ?? NOW;
  await insertInput(db, { messageId, scope: chat, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'c'.repeat(64), receivedAt: at, stopGeneration: 0,
    context: (options.copies ?? []).map(([input, withReply]) => ({ inputJobId: input.jobId, withReply })) }, at);
  const outcome = options.outcome === undefined ? 'queued' : options.outcome;
  if (outcome) await settleJob(db, 'front_input_jobs', (await inputByMessage(db, messageId))!.jobId, outcome, at);
  return (await inputByMessage(db, messageId))!;
}
const forget = (db: Database, input: InputJob, now = NOW, requestMessageId = nextId()) => recordForget(db, { inputJobId: input.jobId, requestMessageId }, now);
interface ForgetRow { input: string; cause: string; request: string; state: string; outcome: string | null }
const rows = async (db: Database) => (await db.query<ForgetRow>('SELECT input_job_id AS input, cause, request_message_id AS request, state, outcome FROM front_input_forgets')).rows;
const causes = async (db: Database) => Object.fromEntries((await rows(db)).map(row => [row.input, row.cause]));
const forgetOf = async (db: Database, input: InputJob) => (await rows(db)).find(row => row.input === input.jobId);

// ---- 이관 041

test('이관 041: 040까지 있는 DB에 표 하나와 그 트리거만 더하고 다른 표의 칸과 트리거와 행은 그대로이며, 두 번 돌려도 같다', async () => {
  const pglite = new PGlite();
  opened.push(pglite);
  const db: Database = { query: async <T>(sql: string, params: unknown[] = []) => params.length ? pglite.query<T>(sql, params) : { rows: ((await pglite.exec(sql)).at(-1)?.rows ?? []) as T[] },
    transaction: fn => pglite.transaction(tx => fn({ query: (sql, params = []) => tx.query(sql, params), transaction: () => { throw new Error('nested'); } })) };
  for (const file of MIGRATIONS.filter(name => migrationVersion(name) < 41)) await pglite.exec(await readFile(`migrations/${file}`, 'utf8'));
  const first = await say(db);
  await say(db, { copies: [[first, true]], outcome: null });
  const shape = async () => JSON.stringify([
    (await db.query("SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema='public' AND table_name <> 'front_input_forgets' ORDER BY 1, 2")).rows,
    (await db.query("SELECT tgrelid::regclass::text AS t, tgname FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text <> 'front_input_forgets' ORDER BY 1, 2")).rows,
    (await db.query('SELECT * FROM front_input_jobs ORDER BY created_at, job_id')).rows, (await db.query('SELECT * FROM front_input_context')).rows]);
  const before = await shape();
  assert.deepEqual((await migrate(db)).slice(0, 1), [41]);
  assert.equal(await shape(), before);
  assert.deepEqual(await rows(db), []);
  await forget(db, first);
  const recorded = await rows(db);
  await pglite.exec(await readFile('migrations/041_front_input_forgets.sql', 'utf8'));
  assert.deepEqual(await rows(db), recorded);
  assert.equal((await db.query("SELECT 1 FROM pg_trigger WHERE tgrelid='front_input_forgets'::regclass AND NOT tgisinternal")).rows.length, 2);
});

test('이관 041의 규칙: 지우기와 비우기와 식별 칸 고치기를 거절하고 확정은 한 번이며, 지운 때와 원장에 적은 때는 확정 앞뒤 어느 때든 한 번만 채운다', async () => {
  const db = await open();
  const input = await say(db);
  await forget(db, input);
  const set = (sql: string) => db.query(`UPDATE front_input_forgets SET ${sql}`);
  await assert.rejects(db.query('DELETE FROM front_input_forgets'), /front_input_forgets_append_only/);
  await assert.rejects(db.query('TRUNCATE front_input_forgets'), /front_input_forgets_append_only/);
  for (const sql of ["job_id = '00000000-0000-4000-8000-000000000001'", "request_message_id = 'x'", "cause = 'copy'", "request_digest = repeat('b',64)", 'created_at = 1']) {
    await assert.rejects(set(sql), /front_input_forgets_fixed/, sql);
  }
  await set('last_expires_at = 50');
  await assert.rejects(set('last_expires_at = 40'), /front_input_forgets_expiry/);
  await assert.rejects(set("state = 'confirmed', outcome = 'cancelled', settled_at = 1"), /check constraint/);
  await assert.rejects(set("state = 'confirmed', settled_at = 1"), /check constraint/);
  await set('raw_removed_at = 60');
  await assert.rejects(set('raw_removed_at = 61'), /front_input_forgets_done/);
  await set("state = 'confirmed', outcome = 'recorded', settled_at = 70");
  for (const sql of ["state = 'open', outcome = NULL, settled_at = NULL", "outcome = 'not_queued'", 'last_expires_at = 90', 'settled_at = 71']) await assert.rejects(set(sql), /front_input_forgets_settled/, sql);
  await set('ledger_recorded_at = 80');
  await assert.rejects(set('ledger_recorded_at = NULL'), /front_input_forgets_done/);
});

// ---- 찾기와 적기

test('찾기: 관리자의 말이나 그 답 글로 말을 찾고, 다른 대화와 다른 사람의 것은 없다고 하며, 이미 적은 것과 기한이 지난 것을 가른다', async () => {
  const db = await open();
  const input = await say(db);
  const output = randomUUID();
  await db.query("INSERT INTO front_output_jobs(job_id,action,request_digest,input_job_id,candidate_digest,purpose,stop_generation,execution_generation,received_at,deadline_at,next_attempt_at,state,page_count)"
    + " VALUES ($1,'reply_candidate',repeat('a',64),$2,repeat('b',64),'answer',0,1,1,$3,1,'open',1)", [output, input.jobId, input.expiresAt]);
  await db.query("INSERT INTO front_reply_pages(job_id,page_index,delivery_key,page_digest,state,available_at,created_at) VALUES ($1,0,$2,repeat('c',64),'pending',1,1)", [output, `olive-reply:${output}:0`]);
  await db.query("UPDATE front_reply_pages SET state = 'sending', dispatch_started = true");
  await db.query("UPDATE front_reply_pages SET state = 'sent', external_id = '777'");
  const who = { channelId: chat.channel, actorId: OWNER, messageId: input.messageId };
  for (const messageId of [input.messageId, '777']) assert.deepEqual(await forgetTarget(db, { ...who, messageId }, NOW), { kind: 'input', input }, messageId);
  for (const other of [{ channelId: 'fixture-notifications' }, { actorId: 'someone-else' }, { messageId: '778' }]) {
    assert.deepEqual(await forgetTarget(db, { ...who, ...other }, NOW), { kind: 'none' }, JSON.stringify(other));
  }
  assert.deepEqual(await forgetTarget(db, who, input.expiresAt - 1), { kind: 'input', input });
  assert.deepEqual(await forgetTarget(db, who, input.expiresAt), { kind: 'expired' });
  await forget(db, input);
  assert.deepEqual(await forgetTarget(db, who, NOW), { kind: 'already' });
});

test('적기: 고른 말을 붙인 입력은 모두, 그 다음부터는 답까지 붙인 입력만 따라가 한 번에 적고, 두 번 해도 한 벌이다', async () => {
  const db = await open();
  const asked = await say(db, { at: NOW });
  const bare = await say(db, { at: NOW + 1, copies: [[asked, false]] });
  const replied = await say(db, { at: NOW + 2, copies: [[asked, true]] });
  // bare에는 고른 말이 들었지만, 말만 붙인 이 입력에는 bare가 새로 쓴 말만 있다.
  const clean = await say(db, { at: NOW + 3, copies: [[bare, false]] });
  const second = await say(db, { at: NOW + 4, copies: [[bare, true]], outcome: null });
  const third = await say(db, { at: NOW + 5, copies: [[second, true], [clean, true]] });
  const unrelated = await say(db, { at: NOW + 6 });
  assert.deepEqual(await forget(db, asked, NOW + 10, '1234'), { recorded: 5, already: 0 });
  assert.deepEqual(await causes(db), { [asked.jobId]: 'asked', [bare.jobId]: 'copy', [replied.jobId]: 'copy', [second.jobId]: 'copy', [third.jobId]: 'copy' });
  assert.deepEqual([...new Set((await rows(db)).map(row => row.request))], ['1234']);
  for (const input of [clean, unrelated]) assert.equal(await inputWithdrawn(db, input.jobId), false);
  assert.deepEqual(await forget(db, asked, NOW + 11, '1234'), { recorded: 0, already: 5 });
  // 다른 글로 이미 사본으로 적힌 말을 골라도, 거기서 닿는 새 말만 더한다.
  assert.deepEqual(await forget(db, bare, NOW + 12, '1235'), { recorded: 1, already: 3 });
  assert.deepEqual((await forgetOf(db, clean))!.request, '1235');
  // 적지 못하면 고른 말도 사본도 남지 않는다.
  const other = await say(db, { at: NOW + 20 });
  await say(db, { at: NOW + 21, copies: [[other, true]] });
  await assert.rejects(forget(db, other, NOW + 22, '글자가 아닌 ID'), /check constraint/);
  assert.equal(await forgetOf(db, other), undefined);
  await assert.rejects(recordForget(db, { inputJobId: randomUUID(), requestMessageId: '1' }, NOW), /forget_input_missing/);
});

// ---- 링크의 차례

type Sent = { action: string; body: Record<string, unknown>; digest: string };
type Answer = 'unknown' | 'pending' | string | null;
// 감독을 흉내 낸다. answer가 주는 것은 확정 결과의 낱말, unknown·pending, null(답이 오지 않음)이다.
function link(db: Pick<Database, 'query'> & Pick<Database, 'transaction'>, answer: (sent: Sent) => Answer, clock = { t: NOW + 1_000 }, resendMs = 0) {
  const sent: Sent[] = [];
  const erased: string[] = [];
  const logs: { event: string; fields?: Record<string, unknown> }[] = [];
  const follower = new InputFollower({ db, store: new Store(db, () => clock.t), log: (event, fields) => { logs.push({ event, fields }); }, now: () => clock.t, resendMinMs: resendMs, resendMaxMs: resendMs,
    forget: async ref => { erased.push(ref); } }, { closed: () => false, agreed: () => true, request: async (action, body, job) => {
    const item: Sent = { action: action === 'job_lookup' ? `lookup:${String(body.action)}` : action, body, digest: (job as { request_digest: string }).request_digest };
    sent.push(item);
    const said = answer(item);
    return said === null ? null : { status: said === 'unknown' || said === 'pending' ? { state: said } : { state: 'confirmed', result: { outcome: said } } };
  } });
  return { sent, erased, logs, clock, actions: () => sent.map(item => item.action), drive: async () => { follower.kick(); await follower.settled(); }, poll: async () => { follower.poll(); await follower.settled(); } };
}
const normal = (sent: Sent): Answer => sent.action.endsWith('input_submit') ? 'queued' : sent.action.endsWith('input_cancel') ? 'cancelled' : 'recorded';

test('링크: 감독이 받은 말의 잊기는 원문 참조 하나로 싣고 recorded로 끝난다. 접수가 닫힌 동안에도 싣는다', async () => {
  const db = await open();
  const input = await say(db);
  await forget(db, input);
  await db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,'stop_prepared','cli',1)");
  const [job] = (await openForgets(db))!;
  const l = link(db, normal);
  await l.drive();
  assert.deepEqual(l.sent, [{ action: 'source_forgotten', body: { job_id: job!.jobId, source_ref: input.sourceRef }, digest: digestOf(forgetBody(job!)) }]);
  assert.doesNotThrow(() => parseSourceForgotten(l.sent[0]!.body));
  assert.deepEqual([(await forgetOf(db, input))!.outcome, await openForgets(db)], ['recorded', []]);
  // 원문을 지우는 것은 이 길의 일이 아니다.
  assert.deepEqual(l.erased, []);
  await l.poll();
  assert.equal(l.sent.length, 1);
});

test('링크: 입력이 열려 있으면 잊기를 싣지 않고, 감독이 받았다고 확정한 뒤에 싣는다', async () => {
  const db = await open();
  const input = await say(db, { outcome: null });
  let said: Answer = null;
  const l = link(db, sent => sent.action.endsWith('input_submit') ? said : normal(sent));
  await l.drive();
  await forget(db, input);
  said = 'pending';
  await l.drive();
  assert.deepEqual(l.actions(), ['input_submit', 'lookup:input_submit']);
  assert.equal((await forgetOf(db, input))!.state, 'open');
  said = 'queued';
  await l.drive();
  assert.deepEqual(l.actions().slice(2), ['lookup:input_submit', 'source_forgotten']);
  assert.equal((await forgetOf(db, input))!.outcome, 'recorded');
});

test('링크: 감독에 간 적 없는 말은 입력도 잊기도 싣지 않고 not_queued로 끝낸다. 거절된 말도 그렇다', async () => {
  const db = await open();
  const unsent = await say(db, { outcome: null });
  const refused = await say(db, { outcome: 'refused' });
  await forget(db, unsent);
  await forget(db, refused);
  const l = link(db, normal);
  await l.drive();
  assert.deepEqual(l.sent, []);
  assert.deepEqual([(await inputByMessage(db, unsent.messageId))!.outcome, (await forgetOf(db, unsent))!.outcome, (await forgetOf(db, refused))!.outcome], ['lapsed', 'not_queued', 'not_queued']);
  assert.deepEqual(l.erased, [unsent.sourceRef]);
});

test('링크: 답을 잃으면 같은 작업으로 묻고, 봇이 그사이 죽었으면 같은 본문을 다시 싣고, 감독이 모른다면 다시 싣는다', async () => {
  const db = await open();
  const input = await say(db);
  await forget(db, input);
  const job = async (): Promise<ForgetJob> => (await openForgets(db))![0]!;
  const { jobId, requestDigest } = await job();
  const before = link(db, () => null);
  await before.drive();
  await before.drive();
  assert.deepEqual(before.actions(), ['source_forgotten', 'lookup:source_forgotten']);
  assert.deepEqual(before.sent[1]!.body, { job_id: jobId, action: 'source_forgotten', request_digest: requestDigest });
  assert.ok((await job()).lastExpiresAt! > NOW);
  // 새로 뜬 봇은 실은 것을 기억하지 못한다. 같은 본문이라 감독에서는 한 작업이다.
  let known = false;
  const after = link(db, sent => sent.action === 'source_forgotten' ? (known ? 'recorded' : null) : 'unknown');
  await after.drive();
  assert.deepEqual(after.sent[0], before.sent[0]);
  await after.drive();
  known = true;
  await after.drive();
  assert.deepEqual(after.actions(), ['source_forgotten', 'lookup:source_forgotten', 'source_forgotten']);
  assert.equal((await forgetOf(db, input))!.outcome, 'recorded');
});

test('링크: 잊기의 답이 오지 않아도 같은 바퀴에서 뒤의 입력과 취소가 나가고, 물러선 동안 잊기만 쉰다', async () => {
  const db = await open();
  const gone = await say(db);
  const mine = await say(db);
  await forget(db, gone, NOW + 1);
  const later = await say(db, { at: NOW + 2, outcome: null });
  await insertCancel(db, { inputJobId: mine.jobId, messageId: nextId() }, NOW + 3);
  const l = link(db, sent => sent.action.endsWith('source_forgotten') ? null : normal(sent), undefined, 5_000);
  await l.drive();
  assert.deepEqual(l.actions(), ['source_forgotten', 'input_submit', 'input_cancel']);
  assert.deepEqual([(await inputByMessage(db, later.messageId))!.outcome, await openCancels(db)], ['queued', []]);
  await say(db, { at: NOW + 4, outcome: null });
  await l.drive();
  assert.deepEqual(l.actions().slice(3), ['input_submit']);
  l.clock.t += 5_000;
  await l.drive();
  assert.deepEqual(l.actions().slice(4), ['lookup:source_forgotten']);
});

test('링크: 앞말을 읽어 간 뒤에 그 말이 잊히면, 늦게 들어온 사본은 감독에 싣지 않고 함께 잊는다. 이미 실은 입력에는 묻지 않는다', async () => {
  const db = await open();
  const asked = await say(db);
  const bare = await say(db, { at: NOW + 1, copies: [[asked, false]] });
  await forget(db, asked, NOW + 2, '4321');
  const late = await say(db, { at: NOW + 3, copies: [[asked, false]], outcome: null });
  const lateReply = await say(db, { at: NOW + 4, copies: [[bare, true]], outcome: null });
  const clean = await say(db, { at: NOW + 5, copies: [[bare, false]], outcome: null });
  const l = link(db, normal);
  await l.drive();
  await l.drive();
  assert.deepEqual(l.sent.filter(item => item.action === 'input_submit').map(item => item.body.job_id), [clean.jobId]);
  for (const input of [late, lateReply]) assert.deepEqual(await forgetOf(db, input), { input: input.jobId, cause: 'copy', request: '4321', state: 'confirmed', outcome: 'not_queued' });
  assert.equal(await forgetOf(db, clean), undefined);
  assert.equal(await inheritForget(db, clean, NOW), false);
});

test('표가 비어 있으면 링크가 싣는 것은 그대로이고 이 표에 쓰지 않으며, 할 일이 없는 박자에는 읽지도 않는다', async () => {
  const db = await open();
  const touched: string[] = [];
  const watched: Database = { query: (sql, params) => { if (sql.includes('front_input_forgets')) touched.push(sql.split(' ')[0]!); return db.query(sql, params); }, transaction: db.transaction };
  const input = await say(db, { outcome: null });
  const l = link(watched, normal);
  await l.drive();
  await insertCancel(db, { inputJobId: input.jobId, messageId: nextId() }, NOW + 1);
  await l.drive();
  assert.deepEqual(l.actions(), ['input_submit', 'input_cancel']);
  assert.deepEqual([...new Set(touched)], ['SELECT']);
  await l.drive();
  touched.length = 0;
  await l.poll();
  assert.deepEqual(touched, []);
});

// ---- 출구와 부르는 곳

const SRC = new URL('../../src/', import.meta.url).pathname;
const sources = readdirSync(SRC).filter(name => name.endsWith('.ts')).map(name => ({ name, text: readFileSync(SRC + name, 'utf8') }));

test('거뒀는지를 입력으로 묻는 SQL은 withdrawnSql 하나다. 취소 표만 보는 출구가 생기면 잊은 말이 그리로 나간다', () => {
  const direct = sources.filter(({ text }) => /EXISTS \(SELECT 1 FROM front_input_cancels \w* ?WHERE (?:\w+\.)?input_job_id/.test(text)).map(({ name }) => name);
  assert.deepEqual(direct, ['front-input-jobs.ts']);
});

test('recordForget을 부르는 운영 코드는 없다', () => {
  assert.deepEqual(sources.filter(({ text }) => /\brecordForget\(/.test(text.replace('export async function recordForget(', ''))).map(({ name }) => name), []);
});

// ---- 실제 PostgreSQL: 두 연결의 차례. 잠금을 기다린 문장이 무엇을 보는지는 연결이 하나인 PGlite로 볼 수 없다.

const socket = process.env.HOMELAB_TEST_PG_SOCKET;
const skip = socket ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)';
test('실제 PostgreSQL: 겹친 두 잊기는 한 벌만 남고, 잊기가 커밋되기 전에 넣기 시작한 사본도 싣기 전에 찾고, 커밋 직전에 실린 사본도 적으며, 입력을 잠근 허가가 끝난 뒤에 적힌다', { skip }, async () => {
  const admin = new pg.Pool({ host: socket, user: 'postgres', database: 'postgres', max: 1 });
  const name = `forgets_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const pool = new pg.Pool({ host: socket, user: 'postgres', database: name, max: 6 });
  const db = new Postgres(pool);
  // hold의 트랜잭션이 할 일을 마치고 커밋하지 않은 동안 other를 시작하고, other가 잠금을 기다리는 것을 본 뒤 커밋한다.
  const during = async <T>(hold: (tx: Database) => Promise<unknown>, other: () => Promise<T>): Promise<T> => {
    let waiting!: Promise<T>;
    await db.transaction(async tx => {
      await hold(tx);
      waiting = other();
      waiting.catch(() => {});
      for (let i = 0; !(await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", [name])).rows.length; i++) {
        assert.ok(i < 200, '아무도 기다리지 않는다');
        await new Promise(resolve => setTimeout(resolve, 2));
      }
    });
    return waiting;
  };
  const inside = (tx: Database): Pick<Database, 'transaction'> => ({ transaction: fn => fn(tx) });
  try {
    await migrate(db);
    assert.deepEqual(await migrate(db), []);
    const asked = await say(db);
    const copy = await say(db, { at: NOW + 1, copies: [[asked, true]] });
    const spec = { inputJobId: asked.jobId, requestMessageId: '1' };
    assert.deepEqual(await during(tx => recordForget(inside(tx), spec, NOW), () => recordForget(db, { ...spec, requestMessageId: '2' }, NOW)), { recorded: 0, already: 2 });
    assert.deepEqual([(await rows(db)).length, (await forgetOf(db, copy))!.request], [2, '1']);

    const next = await say(db, { at: NOW + 2 });
    // 사본을 넣는 문장이 아직 커밋되지 않아 잊기가 그 줄을 보지 못한다.
    let late = '';
    await db.transaction(async tx => {
      late = nextId();
      await insertInput(tx, { messageId: late, scope: chat, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'c'.repeat(64), receivedAt: NOW + 3, stopGeneration: 0,
        context: [{ inputJobId: next.jobId, withReply: false }] }, NOW + 3);
      assert.deepEqual(await forget(db, next), { recorded: 1, already: 0 });
    });
    const l = link(db, normal);
    await l.drive();
    assert.equal(l.actions().includes('input_submit'), false);
    assert.equal((await forgetOf(db, (await inputByMessage(db, late))!))!.cause, 'copy');

    // 잊기가 훑고 커밋하기 전에 사본이 저장되고 감독에 실린다. 커밋 뒤에 다시 훑어 찾고, 감독에는 잊기로 알린다.
    const raced = await say(db, { at: NOW + 4 });
    let sentCopy: InputJob | undefined;
    const racing = link(db, normal);
    const between: Pick<Database, 'transaction'> = { transaction: fn => db.transaction(async tx => {
      const result = await fn(tx);
      if (!sentCopy) {
        sentCopy = await say(db, { at: NOW + 4, copies: [[raced, false]], outcome: null });
        await racing.drive();
      }
      return result;
    }) };
    assert.deepEqual(await recordForget(between, { inputJobId: raced.jobId, requestMessageId: '3' }, NOW), { recorded: 2, already: 0 });
    assert.deepEqual(racing.sent.filter(item => item.action === 'input_submit').map(item => item.body.job_id), [sentCopy!.jobId]);
    await racing.drive();
    assert.deepEqual(await forgetOf(db, sentCopy!), { input: sentCopy!.jobId, cause: 'copy', request: '3', state: 'confirmed', outcome: 'recorded' });

    // 쓰기 직전의 허가(front-candidate.ts)가 입력을 잠그고 거둠을 확인한 동안에는 잊기가 끼어들지 못한다.
    const permitted = await say(db, { at: NOW + 5 });
    let seen = true;
    await during(async tx => {
      await tx.query('SELECT 1 FROM front_input_jobs WHERE job_id = $1 FOR UPDATE', [permitted.jobId]);
      seen = await inputWithdrawn(tx, permitted.jobId);
    }, () => forget(db, permitted));
    assert.deepEqual([seen, await inputWithdrawn(db, permitted.jobId)], [false, true]);
  } finally {
    await pool.end();
    await dropDatabase(admin, name);
    await admin.end();
  }
});
