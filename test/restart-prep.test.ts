import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Database } from '../src/database.js';
import { RAW_TEXT_PURGE_ROUND_LIMIT, purgeExpiredRawText } from '../src/raw-text-retention.js';
import {
  RESTART_OVERDUE_KEY, RESTART_SETTLED_KEY, countOverdueRawText, overdueText, reportOverdueOnce, settleBeforeFirstStart, settleStaleWork,
} from '../src/restart-prep.js';
import { CONVERSATION, OWNER, seedConversation } from './change-store-fixture.js';
import { fixture, localDatabase } from './helpers.js';

// O08 할 일 12(AC-02): 다시 켜기 전 옛 대기 종결과 첫 정리 뒤 7일 지난 원문 집계.
const DAY = 86_400_000;
const T = 1_800_000_000_000;
const OPEN = ['queued', 'running', 'waiting_user', 'verifying', 'cancel_requested', 'unknown'];
const FINAL = ['succeeded', 'failed', 'cancelled', 'superseded'];

async function setup() {
  const { db, pg } = await localDatabase();
  await seedConversation(db);
  return { db, close: () => pg.close() };
}
async function event(db: Database, id: string, opts: { at?: number; buffered?: boolean } = {}) {
  await db.query(`INSERT INTO events(id,provider,delivery_id,semantic_key,actor_id,scope,received_at,payload,accepted,buffered)
    VALUES ($1,'fixture',$1,$1,$2,'{}'::jsonb,$3,$4,$5,$6)`, [id, OWNER, opts.at ?? T, JSON.stringify({ text: `요청 원문 ${id}`, kind: 'message' }),
    !opts.buffered, opts.buffered ?? false]);
  return id;
}
async function job(db: Database, id: string, state: string, opts: { at?: number; finishedAt?: number | null } = {}) {
  await event(db, `event-${id}`, { at: opts.at });
  await db.query(`INSERT INTO jobs(id,event_id,conversation_id,type,owner_id,target,revision,budget,state,priority,available_at,created_at,finished_at,lease_token,lease_until)
    VALUES ($1,$2,$3,'chat',$4,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,$5,1,1,1,$6,$7,$8)`, [id, `event-${id}`, CONVERSATION, OWNER, state,
    opts.finishedAt === undefined ? (FINAL.includes(state) ? T - 1 : null) : opts.finishedAt,
    state === 'running' ? 'fixture-lease' : null, state === 'running' ? T + 60_000 : null]);
}
async function outbox(db: Database, id: string, state: string, opts: { kind?: 'thread' | 'message'; at?: number; content?: string } = {}) {
  await db.query(`INSERT INTO outbox(id,owner_id,scope,policy_revision,idempotency_key,payload,state,available_at,created_at,message_key,page_index,external_id)
    VALUES ($1,$2,'{}'::jsonb,'fixture-v1',$1,$3,$4,$5,1,$1,0,$6)`, [id, OWNER,
    JSON.stringify({ kind: opts.kind ?? 'thread', channel: 'fixture-thread', content: opts.content ?? `게시 본문 ${id}`, classification: 'safe_summary' }),
    state, opts.at ?? T, state === 'sent' ? '1234' : null]);
}
const states = async (db: Database, table: 'jobs' | 'outbox') =>
  Object.fromEntries((await db.query<{ id: string; state: string }>(`SELECT id,state FROM ${table} ORDER BY id`)).rows.map(r => [r.id, r.state]));

test('F12 종결 셋: 끝나지 않은 작업은 취소, 누락 복구 대기는 버림 표시, 확정 전 스레드 게시는 blocked. 두 번째 부름은 0, 끝난 것은 그대로', async () => {
  const { db, close } = await setup();
  try {
    for (const state of [...OPEN, ...FINAL]) await job(db, `job-${state}`, state);
    await event(db, 'buffered-1', { buffered: true }); await event(db, 'buffered-2', { buffered: true }); await event(db, 'live-1');
    for (const state of ['pending', 'sending', 'unknown', 'sent', 'blocked']) await outbox(db, `thread-${state}`, state);
    await outbox(db, 'message-pending', 'pending', { kind: 'message' });
    const finishedBefore = (await db.query<{ id: string; finished_at: string }>('SELECT id,finished_at FROM jobs WHERE state=ANY($1::text[]) ORDER BY id', [FINAL])).rows;

    assert.deepEqual(await settleStaleWork(db, T + 5), { jobs: 6, buffered: 2, threads: 3 });
    const jobs = await states(db, 'jobs');
    for (const state of OPEN) assert.equal(jobs[`job-${state}`], 'cancelled', state);
    for (const state of FINAL) assert.equal(jobs[`job-${state}`], state, state);
    const settled = (await db.query<{ finished_at: string; wait_reason: string; lease_token: string | null }>(
      'SELECT finished_at,wait_reason,lease_token FROM jobs WHERE id=ANY($1::text[])', [OPEN.map(s => `job-${s}`)])).rows;
    assert.ok(settled.every(r => Number(r.finished_at) === T + 5 && r.wait_reason === 'restart_settled' && r.lease_token === null));
    assert.deepEqual((await db.query('SELECT id,finished_at FROM jobs WHERE state=ANY($1::text[]) AND id<>ALL($2::text[]) ORDER BY id',
      [FINAL, OPEN.map(s => `job-${s}`)])).rows, finishedBefore);
    const events = (await db.query<{ id: string; buffered: boolean; ignored: string | null }>(
      "SELECT id,buffered,payload->>'ignored' AS ignored FROM events WHERE id LIKE 'buffered-%' OR id='live-1' ORDER BY id")).rows;
    assert.deepEqual(events, [{ id: 'buffered-1', buffered: false, ignored: 'restart_settled' }, { id: 'buffered-2', buffered: false, ignored: 'restart_settled' },
      { id: 'live-1', buffered: false, ignored: null }]);
    assert.deepEqual(await states(db, 'outbox'), { 'message-pending': 'pending', 'thread-blocked': 'blocked', 'thread-pending': 'blocked',
      'thread-sending': 'blocked', 'thread-sent': 'sent', 'thread-unknown': 'blocked' });

    const before = JSON.stringify([await states(db, 'jobs'), await states(db, 'outbox'), (await db.query('SELECT * FROM events ORDER BY id')).rows]);
    assert.deepEqual(await settleStaleWork(db, T + 10), { jobs: 0, buffered: 0, threads: 0 });
    assert.equal(JSON.stringify([await states(db, 'jobs'), await states(db, 'outbox'), (await db.query('SELECT * FROM events ORDER BY id')).rows]), before);
  } finally { await close(); }
});

test('F12 첫 기동 한 번만: 표식이 있으면 null이고 그 뒤에 생긴 대기는 건드리지 않음, 감사에는 수만 남김', async () => {
  const { db, close } = await setup();
  try {
    await job(db, 'old-queued', 'queued');
    await event(db, 'old-buffered', { buffered: true });
    await outbox(db, 'old-thread', 'pending');
    assert.deepEqual(await settleBeforeFirstStart(db, T), { jobs: 1, buffered: 1, threads: 1 });
    await job(db, 'new-queued', 'queued');
    await event(db, 'new-buffered', { buffered: true });
    await outbox(db, 'new-thread', 'pending');
    assert.equal(await settleBeforeFirstStart(db, T + 1), null);
    assert.equal((await states(db, 'jobs'))['new-queued'], 'queued');
    assert.equal((await states(db, 'outbox'))['new-thread'], 'pending');
    assert.equal((await db.query<{ buffered: boolean }>("SELECT buffered FROM events WHERE id='new-buffered'")).rows[0]!.buffered, true);
    assert.deepEqual((await db.query('SELECT kind,subject,detail FROM audit')).rows,
      [{ kind: 'restart_settled', subject: RESTART_SETTLED_KEY, detail: { jobs: 1, buffered: 1, threads: 1 } }]);
    assert.equal(Number((await db.query<{ count: string }>('SELECT count(*) FROM controls WHERE key=$1', [RESTART_SETTLED_KEY])).rows[0]!.count), 1);
  } finally { await close(); }
});

test('F12 집계: 종결 뒤 첫 정리가 7일 지난 원문을 모두 비우면 0건이라 알리지 않고 표식만 남김', async () => {
  const { db, close } = await setup();
  const f = await fixture(db);
  try {
    const old = f.now() - 8 * DAY;
    await event(db, 'old-buffered', { at: old, buffered: true });
    await job(db, 'old-open', 'running', { at: old });
    await event(db, 'old-thread-event', { at: old });
    await outbox(db, 'old-thread', 'unknown', { content: 'old-thread-event' });
    await event(db, 'fresh', { at: f.now() - DAY });
    // 종결 전에는 세 예외가 원문을 붙든다.
    await purgeExpiredRawText(db, f.now());
    assert.deepEqual(await countOverdueRawText(db, f.now()), [
      { column: 'events', reason: 'buffered', count: 1 }, { column: 'events', reason: 'job_open', count: 1 },
      { column: 'events', reason: 'post_pending', count: 1 }]);
    await settleBeforeFirstStart(db, f.now());
    const purged = await purgeExpiredRawText(db, f.now());
    assert.deepEqual(await reportOverdueOnce(f.store, f.gate, { now: f.now(), purged }), []);
    assert.equal(Number((await db.query<{ count: string }>("SELECT count(*) FROM outbox WHERE idempotency_key LIKE 'restart_overdue%'")).rows[0]!.count), 0);
    assert.equal(Number((await db.query<{ count: string }>('SELECT count(*) FROM controls WHERE key=$1', [RESTART_OVERDUE_KEY])).rows[0]!.count), 1);
    assert.equal(await reportOverdueOnce(f.store, f.gate, { now: f.now(), purged }), null);
  } finally { await close(); }
});

test('F12 집계: 남은 원문은 칸·이유별 건수만 알림 채널 글 하나로 내고, 원문 값은 싣지 않으며 다시 세지 않음', async () => {
  const { db, close } = await setup();
  const f = await fixture(db);
  try {
    const old = f.now() - 8 * DAY;
    await outbox(db, 'old-message-1', 'pending', { kind: 'message', at: old, content: 'fixture-secret-reply-1' });
    await outbox(db, 'old-message-2', 'unknown', { kind: 'message', at: old, content: 'fixture-secret-reply-2' });
    // 끝난 작업이지만 세션이 아직 정리 전이라 질문·결과 원문을 붙든다.
    await job(db, 'held', 'succeeded', { at: old, finishedAt: old });
    await db.query(`INSERT INTO codex_sessions(job_id,thread_id,turn,tool_calls,host,capabilities,state,created_at,updated_at,cleanup_state)
      VALUES ('held','thread',1,0,'worker','{}','completed',1,1,'pending')`);
    await db.query(`INSERT INTO codex_questions(id,job_id,conversation_id,thread_id,turn,kind,responder_id,prompt,state,created_at,expires_at)
      VALUES ('held:thread:1','held',$1,'thread',1,'clarification',$2,'fixture-secret-prompt','expired',1,2)`, [CONVERSATION, OWNER]);
    await db.query(`INSERT INTO results VALUES ('held',$1,'{}','internal',1)`, [JSON.stringify({ summary: 'fixture-secret-result' })]);
    await settleBeforeFirstStart(db, f.now());
    const purged = await purgeExpiredRawText(db, f.now());
    const reported = await reportOverdueOnce(f.store, f.gate, { now: f.now(), purged });
    assert.deepEqual(reported, [{ column: 'prompts', reason: 'session_held', count: 1 },
      { column: 'results', reason: 'session_held', count: 1 }, { column: 'outbox', reason: 'post_pending', count: 2 }]);
    const rows = (await db.query<{ scope: unknown; owner_id: string; state: string; payload: { kind: string; channel: string; content: string; classification: string } }>(
      "SELECT scope,owner_id,state,payload FROM outbox WHERE idempotency_key LIKE 'restart_overdue%'")).rows;
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0]!.scope, { guild: 'fixture-guild', channel: 'fixture-notifications', parent: null, kind: 'channel' });
    assert.equal(rows[0]!.owner_id, 'fixture-owner');
    assert.equal(rows[0]!.state, 'pending');
    assert.equal(rows[0]!.payload.channel, 'fixture-notifications');
    assert.equal(rows[0]!.payload.classification, 'safe_summary');
    assert.equal(rows[0]!.payload.content, overdueText(reported!));
    assert.equal(rows[0]!.payload.content, ['다시 켠 뒤 첫 정리를 마쳤는데 7일이 지난 원문이 남았어요. 원문은 싣지 않았어요.',
      '- 모델 질문 1건: 세션 정리 전 1', '- 작업 결과 1건: 세션 정리 전 1', '- 게시 본문 2건: 확정 전 게시 2'].join('\n'));
    assert.doesNotMatch(rows[0]!.payload.content, /fixture-secret|held|old-message/);
    assert.equal(await reportOverdueOnce(f.store, f.gate, { now: f.now(), purged }), null);
    assert.equal(Number((await db.query<{ count: string }>("SELECT count(*) FROM outbox WHERE idempotency_key LIKE 'restart_overdue%'")).rows[0]!.count), 1);
  } finally { await close(); }
});

const overdueMarks = async (db: Database) => Number((await db.query<{ count: string }>('SELECT count(*) FROM controls WHERE key=$1', [RESTART_OVERDUE_KEY])).rows[0]!.count);
const overdueNotices = async (db: Database) => Number((await db.query<{ count: string }>("SELECT count(*) FROM outbox WHERE idempotency_key LIKE 'restart_overdue%'")).rows[0]!.count);

test('F12 집계 기준 시각: 정리와 같은 시각으로 세므로, 정리 뒤 시계가 흘러 7일 선을 막 넘은 행을 남은 것으로 잡지 않음', async () => {
  const { db, close } = await setup();
  const f = await fixture(db);
  try {
    const at = f.now();
    await event(db, 'past-line', { at: at - 8 * DAY });
    // 정리 시각에는 7일이 안 됐고 몇 초 뒤면 넘는 행.
    await event(db, 'near-line', { at: at - 7 * DAY + 1000 });
    await settleBeforeFirstStart(db, at);
    const purged = await purgeExpiredRawText(db, at);
    assert.equal(purged.events, 1);
    f.advance(5000);
    assert.deepEqual(await reportOverdueOnce(f.store, f.gate, { now: at, purged }), []);
    assert.equal(await overdueNotices(db), 0);
    assert.equal(await overdueMarks(db), 1);
  } finally { await close(); }
});

test('F12 집계 한도: 정리 바퀴가 한 칸이라도 한 바퀴 최대치만큼 지웠으면 그 바퀴에는 세지 않고 표식도 남기지 않으며, 다음 바퀴 정리 뒤에 셈', async () => {
  const { db, close } = await setup();
  const f = await fixture(db);
  try {
    const at = f.now();
    await outbox(db, 'old-sent', 'sent', { kind: 'message', at: at - 8 * DAY });
    await settleBeforeFirstStart(db, at);
    // 한 바퀴 최대치만큼 지운 바퀴. 행 4000개를 실제로 지우면 시험이 오래 걸려 정리 결과만 그 값으로 넘긴다.
    const first = { events: 0, prompts: 0, results: 0, outbox: RAW_TEXT_PURGE_ROUND_LIMIT };
    assert.equal(await reportOverdueOnce(f.store, f.gate, { now: at, purged: first }), 'deferred');
    assert.equal(await overdueMarks(db), 0);
    assert.equal(await overdueNotices(db), 0);

    f.advance(3_600_000);
    const second = await purgeExpiredRawText(db, f.now());
    assert.equal(second.outbox, 1);
    assert.deepEqual(await reportOverdueOnce(f.store, f.gate, { now: f.now(), purged: second }), []);
    assert.equal(await overdueMarks(db), 1);
    assert.equal(await overdueNotices(db), 0);
  } finally { await close(); }
});
