import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import * as tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import type { Scope } from '../src/contracts.js';
import type { Database } from '../src/database.js';
import { migrate } from '../src/database.js';
import { loadPublisherConfig } from '../src/config.js';
import type { PublisherConfig } from '../src/config.js';
import { recordForget } from '../src/front-forgets.js';
import { inputByMessage, insertCancel, insertInput, raiseExecutionGeneration, settleJob } from '../src/front-input-jobs.js';
import type { InputJob, InputOutcome } from '../src/front-input-jobs.js';
import { FrontReplies, MAX_OPEN_NOTICES, MAX_OPEN_REPLIES, MAX_REPLY_PAGES, NOTICE_DIGESTS } from '../src/front-replies.js';
import { startPublisher } from '../src/main.js';
import type { Publisher } from '../src/main.js';
import { digestOf } from '../src/olive-control-canonical.js';
import { freshIds, seal } from '../src/olive-control.js';
import { encodeFrame, FrameDecoder } from '../src/olive-framing.js';
import { OliveLink } from '../src/olive-link.js';
import type { LinkTimers } from '../src/olive-link.js';
import { loadOliveLinkMaterial } from '../src/olive-link-config.js';
import type { OliveLinkSettings } from '../src/olive-link-config.js';
import { Store } from '../src/store.js';
import { localDatabase } from './helpers.js';
import { FRONT_DOOR_NS, makePki, SUPERVISOR_DNS, SUPERVISOR_NS } from './olive-link-certs.js';
import { publisherConfig } from './t20-harness.js';
import { dropDatabase } from './drop-database.js';

// O08 F10b-2a 감독 출력 효과의 장부: 이관 034(두 표, 트리거·CHECK, 평문 칸 0), 받기(기록 뒤 답, 재전달·충돌, 바로 거절과 축소 밖 셋, 접수 확정 모름은 열어 둠),
// job_lookup 대조, 링크 배선(받기 줄 안 기록, DB에 남은 실행 세대로 검증), 꺼짐 무변화와 켜짐 대조군, 정적 간선.
// 내용 조회·발송은 발송기(front-reply-sender.ts)의 일이고 시험은 test/front-reply-sender.test.ts에 있다. 장부 자체는 묻지도 보내지도 않는다.

const OWNER = 'fixture-owner';
const chat: Scope = { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-chat', parent: null };
const NOW = 1_800_000_000_000;
const opened: { pg: PGlite }[] = [];
const running: (() => Promise<void>)[] = [];
// PGlite 하나가 수백 MB를 잡는다. 파일 끝까지 모아 두면 시험 수만큼 쌓이므로 시험마다 닫는다.
// 링크가 DB를 쓰므로 링크를 먼저 멈춘다.
afterEach(async () => {
  for (const stop of running.splice(0)) await stop();
  for (const d of opened.splice(0)) await d.pg.close();
});
const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(cond: () => boolean | Promise<boolean>, ms = 4000): Promise<void> {
  const until = Date.now() + ms;
  while (!await cond()) {
    if (Date.now() > until) throw new Error('waitFor timed out');
    await settle(5);
  }
}
async function db() { const d = await localDatabase(); opened.push(d); return d; }
const count = async (d: Pick<Database, 'query'>, table: string) => (await d.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;

type Body = Record<string, unknown>;
type Job = { job_id: string; action: string; request_digest: string };
const effect = (action: string, body: Body): { body: Body; job: Job } => ({ body, job: { job_id: body.job_id as string, action, request_digest: digestOf(body) } });
const gens = (execution = 3, stop = 0) => ({ stop_generation: stop, execution_generation: execution });
const reply = (inputJobId: string, over: Body = {}) => effect('reply_candidate',
  { job_id: randomUUID(), input_job_id: inputJobId, purpose: 'answer', candidate_digest: 'c'.repeat(64), ...gens(), ...over });
const card = (inputJobId: string, over: Body = {}) => effect('approval_card_request',
  { job_id: randomUUID(), input_job_id: inputJobId, candidate_digest: 'd'.repeat(64), ...gens(), ...over });
const publication = (over: Body = {}) => effect('publication_candidate',
  { job_id: randomUUID(), kind: 'pull_request', candidate_digest: 'e'.repeat(64), run_id: null, input_job_id: null, ...gens(), ...over });
const progress = (inputJobId: string, over: Body = {}) => effect('progress_update',
  { job_id: randomUUID(), input_job_id: inputJobId, stage: 'cause', seq: 0, ...gens(), ...over });

let messages = 6000;
// 033 입력 하나를 배정한다. outcome이 있으면 감독 접수 확정까지 적는다(null이면 확정 전, 모름).
async function input(d: Database, outcome: InputOutcome | null = 'queued', receivedAt = NOW): Promise<InputJob> {
  const messageId = String(messages++);
  await insertInput(d, { messageId, scope: chat, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt, stopGeneration: 0 },
    receivedAt);
  const job = (await inputByMessage(d, messageId))!;
  if (outcome) await settleJob(d, 'front_input_jobs', job.jobId, outcome, receivedAt);
  return (await inputByMessage(d, messageId))!;
}
function replies(d: Database, now: () => number = () => NOW + 1_000) {
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  return { logs, replies: new FrontReplies({ db: d, now, log: (event, fields = {}) => { logs.push({ event, fields }); } }) };
}
const row = async (d: Database, jobId: string) => (await d.query<Record<string, unknown>>('SELECT * FROM front_output_jobs WHERE job_id = $1', [jobId])).rows[0];

// ---- 이관 034

test('이관 034: 033까지 있는 DB에 034만 더하고 두 표는 비어 있으며, 다시 돌리면 아무것도 하지 않고 트리거가 겹치지 않는다', async () => {
  const pg = new PGlite();
  try {
    const files = (await readdir('migrations')).filter(n => n.endsWith('.sql')).sort();
    assert.ok(files.includes('034_front_output_jobs.sql'));
    for (const file of files.filter(n => Number.parseInt(n.slice(0, 3), 10) <= 33)) await pg.exec(await readFile(`migrations/${file}`, 'utf8'));
    const d: Database = { query: async <T>(sql: string, params: unknown[] = []) => params.length ? pg.query<T>(sql, params) : { rows: ((await pg.exec(sql)).at(-1)?.rows ?? []) as T[] },
      transaction: fn => pg.transaction(tx => fn({ query: (sql, params = []) => tx.query(sql, params), transaction: () => { throw new Error('nested'); } })) };
    const before = (await d.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.length;
    assert.deepEqual(await migrate(d), [34, 35, 36, 37, 38, 39, 40, 41]);
    assert.equal((await d.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname='public'")).rows.length, before + 13);
    for (const table of ['front_output_jobs', 'front_reply_pages']) assert.equal(await count(d, table), 0, table);
    assert.deepEqual(await migrate(d), []);
    await pg.exec(await readFile('migrations/034_front_output_jobs.sql', 'utf8'));
    for (const [table, n] of [['front_output_jobs', 2], ['front_reply_pages', 2]] as const) {
      assert.equal((await d.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid='${table}'::regclass AND NOT tgisinternal`)).rows[0]!.n, n, table);
    }
    // 033과 외래 키가 없다(모르는 입력을 가리키는 후보도 적는다). 쪽 행만 작업 행을 가리킨다.
    assert.deepEqual((await d.query<{ t: string }>("SELECT conrelid::regclass::text AS t FROM pg_constraint WHERE contype='f' AND conrelid IN ('front_output_jobs'::regclass,'front_reply_pages'::regclass)")).rows,
      [{ t: 'front_reply_pages' }]);
  } finally { await pg.close(); }
});

test('이관 034 칸 목록: 두 표의 칸이 정확히 이것뿐이다(답 글·조각·원문을 담을 평문 칸 0)', async () => {
  const { db: d } = await db();
  const columns = async (table: string) => (await d.query<{ c: string }>(`SELECT column_name AS c FROM information_schema.columns WHERE table_name='${table}' ORDER BY ordinal_position`)).rows.map(r => r.c);
  assert.deepEqual(await columns('front_output_jobs'), ['job_id', 'action', 'request_digest', 'input_job_id', 'candidate_digest', 'purpose', 'stop_generation',
    'execution_generation', 'received_at', 'deadline_at', 'page_count', 'next_attempt_at', 'attempts', 'retry_reason', 'retry_count', 'state', 'outcome', 'refusal',
    'settled_at', 'publish_repo', 'pr_number', 'run_id', 'lease_until', 'pull_started_at', 'head_sha']);
  assert.deepEqual(await columns('front_reply_pages'), ['job_id', 'page_index', 'delivery_key', 'page_digest', 'state', 'attempt', 'lease_token', 'lease_until',
    'dispatch_started', 'sent_digest', 'external_id', 'available_at', 'reconcile_after', 'pause_reason', 'pause_count', 'created_at', 'shown_digest']);
  // 글자를 담을 수 있는 칸은 모두 꼴 CHECK(낱말·16진·숫자·UUID)가 있다: 자유 글이 들어갈 칸이 없다.
  const free = (await d.query<{ t: string; c: string }>("SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_name IN ('front_output_jobs','front_reply_pages')"
    + " AND data_type IN ('text','character varying','jsonb','json','bytea')")).rows.map(r => `${r.t}.${r.c}`).sort();
  const checked = (await d.query<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype='c' AND conrelid IN ('front_output_jobs'::regclass,'front_reply_pages'::regclass)"))
    .rows.map(r => r.def).join('\n');
  for (const name of free) {
    const column = name.split('.')[1]!;
    if (column === 'delivery_key') { assert.match(checked, /delivery_key = \(\(\('olive-reply:'/); continue; }
    assert.match(checked, new RegExp(`\\(${column} ~ '\\^|${column} = ANY|\\(${column} = '`), name);
  }
});

const insertJob = (d: Database, values: Body) => {
  const base: Body = { job_id: randomUUID(), action: 'reply_candidate', request_digest: 'b'.repeat(64), input_job_id: randomUUID(), candidate_digest: 'c'.repeat(64),
    purpose: 'answer', stop_generation: 0, execution_generation: 1, received_at: NOW, deadline_at: NOW + 1000, next_attempt_at: NOW, state: 'open', ...values };
  const keys = Object.keys(base);
  return d.query(`INSERT INTO front_output_jobs(${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING job_id`, keys.map(k => base[k]))
    .then(r => (r.rows[0] as { job_id: string }).job_id);
};
const insertPage = (d: Database, jobId: string, index: number, values: Body = {}) => {
  const base: Body = { job_id: jobId, page_index: index, delivery_key: `olive-reply:${jobId}:${index}`, page_digest: 'f'.repeat(64), state: 'pending',
    available_at: NOW, created_at: NOW, ...values };
  const keys = Object.keys(base);
  return d.query(`INSERT INTO front_reply_pages(${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')})`, keys.map(k => base[k]));
};
// 열린 행에는 거절 낱말이 없다: 그대로 두면 열린 행이 posted로 확정되지 못하고 막힌다.
async function openRefusalRejected(d: Database): Promise<void> {
  await assert.rejects(insertJob(d, { refusal: 'open_limit' }), /check/i);
  const open = await insertJob(d, {});
  await assert.rejects(d.query("UPDATE front_output_jobs SET refusal = 'open_limit' WHERE job_id = $1", [open]), /check/i);
  await d.query("UPDATE front_output_jobs SET state = 'confirmed', outcome = 'posted', settled_at = $2 WHERE job_id = $1", [open, NOW]);
}
// 쪽 행 상태 기계: 첫 상태(pending, 발송 기록·lease 없음)로만 생기고, 결과 모름은 sent·blocked로만 끝나며, 발송을 시작한 쪽은 pending으로 돌아가지 않는다.
async function pageMachine(d: Database): Promise<void> {
  const job = await insertJob(d, { page_count: 5 });
  for (const [name, values] of [['sent', { state: 'sent', dispatch_started: true, sent_digest: '1'.repeat(64), external_id: '123' }], ['sending', { state: 'sending' }],
    ['unknown', { state: 'unknown', dispatch_started: true }], ['dispatch_started', { dispatch_started: true }], ['sent_digest', { sent_digest: '1'.repeat(64) }],
    ['external_id', { external_id: '123' }], ['lease', { lease_token: 'tok', lease_until: NOW + 30_000 }]] as const) {
    await assert.rejects(insertPage(d, job, 0, values), /front_reply_pages_initial/, name);
  }
  for (let i = 0; i < 5; i++) await insertPage(d, job, i);
  const page = (i: number, set: string, params: unknown[] = []) => d.query(`UPDATE front_reply_pages SET ${set} WHERE job_id = $1 AND page_index = ${i}`, [job, ...params]);
  const lease = (i: number, started: boolean) => page(i, "state = 'sending', lease_token = 'tok', lease_until = $2, dispatch_started = $3, sent_digest = $4",
    [NOW + 30_000, started, started ? String(i).repeat(64) : null]);
  const expire = (i: number, state: string) => page(i, 'state = $2, lease_token = NULL, lease_until = NULL', [state]);
  // 0: pending → sending → sent.
  await lease(0, true);
  await page(0, "state = 'sent', external_id = '111', lease_token = NULL, lease_until = NULL");
  // 1: 보낸 뒤 결과 모름 → 대조 칸만 고치며 머묾 → 다시 보내는 쪽으로는 못 감 → 표식으로 찾아 sent.
  await lease(1, true);
  await expire(1, 'unknown');
  await page(1, "reconcile_after = $2, pause_reason = 'marker_not_found', pause_count = 1", [NOW + 1_000]);
  for (const state of ['pending', 'sending']) await assert.rejects(page(1, 'state = $2', [state]), /front_reply_pages_unknown/, state);
  await page(1, "state = 'sent', external_id = '222'");
  // 2: 결과 모름 → 기한까지 못 찾아 blocked.
  await lease(2, true);
  await expire(2, 'unknown');
  await page(2, "state = 'blocked'");
  // 3: 발송을 시작하지 않은 lease가 지나면 pending으로 돌아가 다시 잡는다. 발송을 시작한 뒤에는 pending으로 못 가고 unknown이다.
  await lease(3, false);
  await expire(3, 'pending');
  await lease(3, true);
  await assert.rejects(expire(3, 'pending'), /front_reply_pages_redispatch/);
  await expire(3, 'unknown');
  // 4: 발송을 시작하지 않은 채 unknown이 된 쪽도 pending으로 돌아가지 않는다(결과 모름 규칙만으로 막힘).
  await lease(4, false);
  await expire(4, 'unknown');
  await assert.rejects(page(4, "state = 'pending'"), /front_reply_pages_unknown/);
  assert.deepEqual((await d.query<{ state: string }>('SELECT state FROM front_reply_pages WHERE job_id = $1 ORDER BY page_index', [job])).rows.map(r => r.state),
    ['sent', 'sent', 'blocked', 'unknown', 'unknown']);
}

// 429로 미룬 쪽만 발송 시작을 지우고 pending으로 돌아간다(Discord가 메시지를 만들지 않았다는 확정 답). 트리거는 429를 볼 수 없어
// 같은 UPDATE의 표시(사유 낱말, pause_count 1 증가, available_at 뒤로)를 요구하고, 표시 없는 되돌림·결과 모름·메시지 ID가 있는 쪽은 거절한다.
async function rateLimitedRetry(d: Database): Promise<void> {
  const job = await insertJob(d, { page_count: 3 });
  for (let i = 0; i < 3; i++) await insertPage(d, job, i);
  const page = (i: number, set: string, params: unknown[] = []) => d.query(`UPDATE front_reply_pages SET ${set} WHERE job_id = $1 AND page_index = ${i}`, [job, ...params]);
  const lease = (i: number, digest = String(i).repeat(64)) => page(i, "state = 'sending', lease_token = 'tok', lease_until = $2, dispatch_started = true, sent_digest = $3",
    [NOW + 30_000, digest]);
  const pause = (i: number, reason: string | null, count: number, at: number) =>
    page(i, "state = 'pending', dispatch_started = false, pause_reason = $2, pause_count = $3, available_at = $4", [reason, count, at]);
  const row = async (i: number) => (await d.query<{ state: string; dispatch_started: boolean; sent_digest: string | null; pause_count: number }>(
    'SELECT state, dispatch_started, sent_digest, pause_count FROM front_reply_pages WHERE job_id = $1 AND page_index = $2', [job, i])).rows[0]!;
  // 0: 표시가 모자란 되돌림은 모두 거절, 429 꼴은 통과 → 같은 바이트로 다시 발송 시작 → 한 번 더 429 → 다시 보내 sent.
  await lease(0);
  await assert.rejects(page(0, "state = 'pending', dispatch_started = false"), /front_reply_pages_dispatch/, '표시 없음');
  await assert.rejects(pause(0, 'discord_rate_limit', 0, NOW + 2_000), /front_reply_pages_dispatch/, 'pause_count 그대로');
  await assert.rejects(pause(0, 'discord_rate_limit', 2, NOW + 2_000), /front_reply_pages_dispatch/, 'pause_count 2 증가');
  await assert.rejects(pause(0, 'before_dispatch', 1, NOW + 2_000), /front_reply_pages_dispatch/, '429 아닌 사유');
  await assert.rejects(pause(0, null, 1, NOW + 2_000), /front_reply_pages_dispatch/, '사유 없음');
  await assert.rejects(pause(0, 'discord_rate_limit', 1, NOW), /front_reply_pages_dispatch/, 'available_at 그대로');
  await assert.rejects(page(0, "state = 'pending', pause_reason = 'discord_rate_limit', pause_count = 1, available_at = $2", [NOW + 2_000]),
    /front_reply_pages_redispatch/, '발송 시작 유지');
  assert.deepEqual(await row(0), { state: 'sending', dispatch_started: true, sent_digest: '0'.repeat(64), pause_count: 0 });
  await pause(0, 'discord_rate_limit', 1, NOW + 2_000);
  assert.deepEqual(await row(0), { state: 'pending', dispatch_started: false, sent_digest: '0'.repeat(64), pause_count: 1 });
  await assert.rejects(lease(0, '9'.repeat(64)), /front_reply_pages_dispatch/, '다른 바이트로 다시 보냄');
  await lease(0);
  await pause(0, 'discord_rate_limit', 2, NOW + 5_000);
  await lease(0);
  await page(0, "state = 'sent', external_id = '111', lease_token = NULL, lease_until = NULL");
  // 1: 메시지 ID가 있는 쪽은 429 꼴로도 되돌리지 못한다.
  await lease(1);
  await page(1, "external_id = '333'");
  await assert.rejects(pause(1, 'discord_rate_limit', 1, NOW + 2_000), /front_reply_pages_dispatch/);
  await assert.rejects(page(1, "state = 'pending', dispatch_started = false, external_id = NULL, pause_reason = 'discord_rate_limit', pause_count = 1, available_at = $2",
    [NOW + 2_000]), /front_reply_pages_dispatch/);
  // 2: 결과 모름(unknown)은 429 꼴로도 pending으로 못 간다.
  await lease(2);
  await page(2, "state = 'unknown', lease_token = NULL, lease_until = NULL");
  await assert.rejects(pause(2, 'discord_rate_limit', 1, NOW + 2_000), /front_reply_pages_dispatch/);
  await assert.rejects(page(2, "state = 'pending', pause_reason = 'discord_rate_limit', pause_count = 1, available_at = $2", [NOW + 2_000]), /front_reply_pages_unknown/);
  assert.deepEqual((await d.query<{ state: string }>('SELECT state FROM front_reply_pages WHERE job_id = $1 ORDER BY page_index', [job])).rows.map(r => r.state),
    ['sent', 'sending', 'unknown']);
}

test('이관 034 작업 행 제약: 지우기·비우기 거절, 식별 칸 고정, 확정 한 번, page_count 한 번, attempts 1씩, next_attempt_at 커지기만, 확정 뒤 재시도 칸도 고정', async () => {
  const { db: d } = await db();
  const job = await insertJob(d, {});
  await assert.rejects(d.query('DELETE FROM front_output_jobs'), /front_output_jobs_append_only/);
  await assert.rejects(d.query('TRUNCATE front_output_jobs CASCADE'), /front_output_jobs_append_only/);
  for (const [column, value] of [['action', 'progress_update'], ['request_digest', '0'.repeat(64)], ['input_job_id', randomUUID()], ['candidate_digest', '0'.repeat(64)],
    ['purpose', 'start'], ['stop_generation', 5], ['execution_generation', 9], ['received_at', 1], ['deadline_at', NOW + 5000]] as const) {
    await assert.rejects(d.query(`UPDATE front_output_jobs SET ${column} = $2 WHERE job_id = $1`, [job, value]), /front_output_jobs_fixed/, column);
  }
  await d.query('UPDATE front_output_jobs SET page_count = 3 WHERE job_id = $1', [job]);
  await assert.rejects(d.query('UPDATE front_output_jobs SET page_count = 4 WHERE job_id = $1', [job]), /front_output_jobs_pages/);
  await assert.rejects(d.query('UPDATE front_output_jobs SET page_count = NULL WHERE job_id = $1', [job]), /front_output_jobs_pages/);
  await d.query('UPDATE front_output_jobs SET attempts = 1 WHERE job_id = $1', [job]);
  await assert.rejects(d.query('UPDATE front_output_jobs SET attempts = 3 WHERE job_id = $1', [job]), /front_output_jobs_attempts/);
  await assert.rejects(d.query('UPDATE front_output_jobs SET attempts = 0 WHERE job_id = $1', [job]), /front_output_jobs_attempts/);
  await d.query("UPDATE front_output_jobs SET next_attempt_at = next_attempt_at + 10, retry_reason = 'fetch_unknown', retry_count = 1 WHERE job_id = $1", [job]);
  await assert.rejects(d.query('UPDATE front_output_jobs SET next_attempt_at = next_attempt_at - 1 WHERE job_id = $1', [job]), /front_output_jobs_retry/);
  await assert.rejects(d.query('UPDATE front_output_jobs SET next_attempt_at = NULL WHERE job_id = $1', [job]), /check/i);
  await assert.rejects(d.query('UPDATE front_output_jobs SET retry_count = 8 WHERE job_id = $1', [job]), /check/i);
  // 결과 없는 확정·확정 없는 결과는 CHECK가 막는다.
  await assert.rejects(d.query("UPDATE front_output_jobs SET state = 'confirmed' WHERE job_id = $1", [job]), /check/i);
  await assert.rejects(d.query("UPDATE front_output_jobs SET outcome = 'posted' WHERE job_id = $1", [job]), /check/i);
  await d.query("UPDATE front_output_jobs SET state = 'confirmed', outcome = 'posted', settled_at = $2 WHERE job_id = $1", [job, NOW + 50]);
  for (const sql of ["UPDATE front_output_jobs SET outcome = 'refused' WHERE job_id = $1", "UPDATE front_output_jobs SET state = 'open', outcome = NULL, settled_at = NULL WHERE job_id = $1",
    'UPDATE front_output_jobs SET attempts = attempts + 1 WHERE job_id = $1', 'UPDATE front_output_jobs SET next_attempt_at = next_attempt_at + 1 WHERE job_id = $1',
    "UPDATE front_output_jobs SET retry_reason = 'x' WHERE job_id = $1", 'UPDATE front_output_jobs SET retry_count = 0 WHERE job_id = $1']) {
    await assert.rejects(d.query(sql, [job]), /front_output_jobs_settled/, sql);
  }
});

test('이관 034 작업 행 CHECK: 동작별 결과, 답 글만의 칸, refusal은 refused·not_posted에만, 쪽 수 1~32, UUID·digest 꼴', async () => {
  const { db: d } = await db();
  const confirmed = (action: string, outcome: string, extra: Body = {}) => ({ action, state: 'confirmed', outcome, settled_at: NOW, input_job_id: null, candidate_digest: null,
    purpose: null, next_attempt_at: null, deadline_at: null, ...extra });
  for (const [action, outcome] of [['reply_candidate', 'posted'], ['reply_candidate', 'refused'], ['approval_card_request', 'refused'], ['progress_update', 'refused'],
    ['publication_candidate', 'not_posted']] as const) {
    const extra = action === 'reply_candidate' ? { input_job_id: randomUUID(), candidate_digest: 'c'.repeat(64), purpose: 'answer', next_attempt_at: NOW } : {};
    await insertJob(d, confirmed(action, outcome, extra));
  }
  for (const [action, outcome] of [['reply_candidate', 'shown'], ['approval_card_request', 'shown'], ['progress_update', 'superseded'], ['publication_candidate', 'posted'],
    ['publication_candidate', 'refused']] as const) {
    const extra = action === 'reply_candidate' ? { input_job_id: randomUUID(), candidate_digest: 'c'.repeat(64), purpose: 'answer', next_attempt_at: NOW } : {};
    await assert.rejects(insertJob(d, confirmed(action, outcome, extra)), /check/i, `${action}/${outcome}`);
  }
  // 답 글이 아닌 셋은 열린 채로 둘 수 없다.
  await assert.rejects(insertJob(d, { action: 'approval_card_request', input_job_id: null, candidate_digest: null, purpose: null, next_attempt_at: null, deadline_at: null }), /check/i);
  // 답 글은 input_job_id·candidate_digest·purpose·next_attempt_at이 다 있고, 열려 있으면 기한을 안다.
  for (const missing of ['input_job_id', 'candidate_digest', 'purpose', 'next_attempt_at', 'deadline_at']) {
    await assert.rejects(insertJob(d, { [missing]: null }), /check/i, missing);
  }
  await assert.rejects(insertJob(d, confirmed('approval_card_request', 'refused', { input_job_id: randomUUID() })), /check/i);
  await assert.rejects(insertJob(d, confirmed('reply_candidate', 'posted', { input_job_id: randomUUID(), candidate_digest: 'c'.repeat(64), purpose: 'answer', next_attempt_at: NOW,
    refusal: 'out_of_scope' })), /check/i);
  await insertJob(d, confirmed('publication_candidate', 'not_posted', { refusal: 'out_of_scope' }));
  await assert.rejects(insertJob(d, { refusal: 'Out Of Scope' }), /check/i);
  await openRefusalRejected(d);
  await assert.rejects(insertJob(d, { page_count: 33 }), /check/i);
  await assert.rejects(insertJob(d, { page_count: 0 }), /check/i);
  await insertJob(d, { page_count: MAX_REPLY_PAGES });
  await assert.rejects(insertJob(d, { job_id: randomUUID().toUpperCase() }), /check/i);
  await assert.rejects(insertJob(d, { execution_generation: 0 }), /check/i);
  // 감독이 만든 UUID는 판(v4)을 가리지 않는다.
  await insertJob(d, { job_id: '018f0000-0000-7000-8000-000000000001' });
});

test('이관 034 쪽 행 제약: 쪽 수를 적은 열린 답 글에만·그 안의 번호로, 발송 키 꼴, sent는 메시지 ID 필수, sent·blocked는 끝, 발송 기록은 한 번, 지우기·비우기 거절', async () => {
  const { db: d } = await db();
  const job = await insertJob(d, {});
  await assert.rejects(insertPage(d, job, 0), /front_reply_pages_parent/);
  await d.query('UPDATE front_output_jobs SET page_count = 2 WHERE job_id = $1', [job]);
  await insertPage(d, job, 0);
  await insertPage(d, job, 1);
  await assert.rejects(insertPage(d, job, 2), /front_reply_pages_parent/);
  await assert.rejects(insertPage(d, job, 32, { delivery_key: `olive-reply:${job}:32` }), /check|front_reply_pages_parent/i);
  const other = await insertJob(d, { page_count: 1 });
  await assert.rejects(insertPage(d, other, 0, { delivery_key: `olive-reply:${job}:0` }), /check|unique/i);
  await assert.rejects(insertPage(d, randomUUID(), 0), /front_reply_pages_parent|foreign/i);
  const card = await insertJob(d, { action: 'approval_card_request', state: 'confirmed', outcome: 'refused', settled_at: NOW, input_job_id: null, candidate_digest: null, purpose: null,
    next_attempt_at: null, deadline_at: null });
  await assert.rejects(insertPage(d, card, 0), /front_reply_pages_parent/);
  await assert.rejects(d.query("UPDATE front_reply_pages SET state = 'sent' WHERE job_id = $1 AND page_index = 0", [job]), /check/i);
  await assert.rejects(d.query("UPDATE front_reply_pages SET page_digest = repeat('0', 64) WHERE job_id = $1", [job]), /front_reply_pages_fixed/);
  await assert.rejects(d.query("UPDATE front_reply_pages SET lease_token = 'abc' WHERE job_id = $1", [job]), /check/i);
  await d.query("UPDATE front_reply_pages SET state = 'sending', lease_token = 'tok', lease_until = $2, dispatch_started = true, sent_digest = repeat('1', 64) WHERE job_id = $1 AND page_index = 0",
    [job, NOW + 30_000]);
  await assert.rejects(d.query('UPDATE front_reply_pages SET dispatch_started = false WHERE job_id = $1 AND page_index = 0', [job]), /front_reply_pages_dispatch/);
  await assert.rejects(d.query("UPDATE front_reply_pages SET sent_digest = repeat('2', 64) WHERE job_id = $1 AND page_index = 0", [job]), /front_reply_pages_dispatch/);
  await d.query("UPDATE front_reply_pages SET state = 'sent', external_id = '123456789012345678', lease_token = NULL, lease_until = NULL WHERE job_id = $1 AND page_index = 0", [job]);
  await assert.rejects(d.query("UPDATE front_reply_pages SET state = 'unknown' WHERE job_id = $1 AND page_index = 0", [job]), /front_reply_pages_settled/);
  await d.query("UPDATE front_reply_pages SET state = 'blocked' WHERE job_id = $1 AND page_index = 1", [job]);
  await assert.rejects(d.query("UPDATE front_reply_pages SET state = 'pending' WHERE job_id = $1 AND page_index = 1", [job]), /front_reply_pages_settled/);
  await assert.rejects(d.query('DELETE FROM front_reply_pages'), /front_reply_pages_append_only|front_reply_pages_settled/);
  await assert.rejects(d.query('TRUNCATE front_reply_pages'), /front_output_jobs_append_only/);
  assert.equal(MAX_REPLY_PAGES, 32);
});

test('이관 034 쪽 행 상태 기계: 첫 상태로만 생기고, 결과 모름은 sent·blocked로만, 발송을 시작한 쪽은 429로 미룬 꼴(표시 필수)만 pending으로 간다', async () => {
  const { db: d } = await db();
  await pageMachine(d);
  await rateLimitedRetry(d);
});

// ---- 받기·조회(장부)

test('받기: 답 글은 행을 적은 뒤 pending, 같은 본문 재전달은 같은 상태·행 그대로, 같은 job_id 다른 본문은 unknown이고 적지 않는다', async () => {
  const { db: d } = await db();
  const { replies: r, logs } = replies(d);
  const queued = await input(d);
  const x = reply(queued.jobId);
  assert.deepEqual(await r.receive(x.job, x.body), { state: 'pending' });
  const stored = await row(d, x.job.job_id);
  assert.deepEqual({ state: stored!.state, outcome: stored!.outcome, refusal: stored!.refusal, deadline: String(stored!.deadline_at), next: String(stored!.next_attempt_at),
    attempts: stored!.attempts, input: stored!.input_job_id, purpose: stored!.purpose }, { state: 'open', outcome: null, refusal: null, deadline: String(queued.expiresAt),
    next: String(NOW + 1_000), attempts: 0, input: queued.jobId, purpose: 'answer' });
  assert.deepEqual(await r.receive(x.job, x.body), { state: 'pending' });
  assert.deepEqual(await row(d, x.job.job_id), stored);
  const changed = { ...x.body, candidate_digest: '9'.repeat(64) };
  assert.deepEqual(await r.receive({ ...x.job, request_digest: digestOf(changed) }, changed), { state: 'unknown' });
  assert.deepEqual(await row(d, x.job.job_id), stored);
  assert.equal(await count(d, 'front_output_jobs'), 1);
  assert.equal(await count(d, 'front_reply_pages'), 0);
  assert.deepEqual(logs.map(l => l.fields.result), ['open', 'repeat', 'conflict']);
  assert.match(r.metrics(), /homelab_bot_olive_link_output_total\{action="reply_candidate",result="open"\} 1\n/);
});

test('받기: 감독 접수 확정을 아직 모르는 입력(033 open)의 답 글은 거절하지 않고 열어 둔다', async () => {
  const { db: d } = await db();
  const { replies: r } = replies(d);
  const unknownYet = await input(d, null);
  const x = reply(unknownYet.jobId);
  assert.deepEqual(await r.receive(x.job, x.body), { state: 'pending' });
  assert.equal((await row(d, x.job.job_id))!.state, 'open');
});

test('받기: 바로 거절(모르는 입력·접수 거절·lapsed·취소·만료·열린 답 글 상한)은 목적 칸과 상관없이 refused로 확정하고, 축소 밖 셋은 카드 refused·게시 not_posted·진행 refused다', async () => {
  const { db: d } = await db();
  const clock = { t: NOW + 1_000 };
  const { replies: r, logs } = replies(d, () => clock.t);
  const refused = await input(d, 'refused');
  const lapsed = await input(d, 'lapsed');
  const withdrawn = await input(d);
  await insertCancel(d, { inputJobId: withdrawn.jobId, messageId: '7777' }, NOW);
  const forgotten = await input(d);
  await recordForget(d, { inputJobId: forgotten.jobId, requestMessageId: '7778' }, NOW);
  const old = await input(d, 'queued', NOW - 168 * 3_600_000);
  const queued = await input(d);
  const cases = ['answer', 'start'].flatMap((purpose): [ReturnType<typeof reply>, string][] => [[reply(randomUUID(), { purpose }), 'unknown_input'],
    [reply(refused.jobId, { purpose }), 'input_refused'], [reply(lapsed.jobId, { purpose }), 'input_refused'], [reply(withdrawn.jobId, { purpose }), 'input_withdrawn'],
    [reply(forgotten.jobId, { purpose }), 'input_withdrawn'], [reply(old.jobId, { purpose }), 'input_expired']]);
  for (const [x, reason] of cases) {
    assert.deepEqual(await r.receive(x.job, x.body), { state: 'confirmed', result: { outcome: 'refused' } }, reason);
    assert.equal((await row(d, x.job.job_id))!.refusal, reason);
  }
  // 만료 정각부터 지난 것이다.
  const edge = await input(d, 'queued', NOW + 1_000 - 168 * 3_600_000);
  const atEdge = reply(edge.jobId);
  assert.deepEqual(await r.receive(atEdge.job, atEdge.body), { state: 'confirmed', result: { outcome: 'refused' } });
  const others: [ReturnType<typeof card>, string][] = [[card(queued.jobId), 'refused'], [publication(), 'not_posted'], [progress(queued.jobId), 'refused']];
  for (const [x, outcome] of others) {
    assert.deepEqual(await r.receive(x.job, x.body), { state: 'confirmed', result: { outcome } }, x.job.action);
    assert.equal((await row(d, x.job.job_id))!.refusal, 'out_of_scope');
  }
  // 재시작(새 장부 인스턴스) 뒤 job_lookup도 같은 답이다.
  const restarted = replies(d).replies;
  for (const [x, outcome] of [...cases.map(([y]) => [y, 'refused'] as const), ...others]) {
    assert.deepEqual(await restarted.lookup(x.job), { state: 'confirmed', result: { outcome } });
  }
  // 열린 답 글 상한. 시작 글도 보내는 줄의 한 자리를 쓴다.
  for (let i = 0; i < MAX_OPEN_REPLIES; i++) {
    const x = reply(queued.jobId, { purpose: i % 2 ? 'answer' : 'start' });
    assert.deepEqual(await r.receive(x.job, x.body), { state: 'pending' });
    assert.deepEqual(await r.lookup(x.job), { state: 'pending' });
  }
  for (const purpose of ['answer', 'start']) {
    const over = reply(queued.jobId, { purpose });
    assert.deepEqual(await r.receive(over.job, over.body), { state: 'confirmed', result: { outcome: 'refused' } });
    assert.equal((await row(d, over.job.job_id))!.refusal, 'open_limit');
  }
  // 기록에는 고정 낱말만 남는다.
  assert.ok(logs.every(l => l.event === 'olive_link_output_recorded' && Object.keys(l.fields).every(k => ['action', 'result', 'reason'].includes(k))));
});

test('받기: 열린 답 글 상한은 기한 안의 열린 행만 센다(기한 지난 열린 행이 상한만큼 있어도 새 답 글은 pending, 기한 안이 상한이면 open_limit)', async () => {
  const { db: d } = await db();
  const now = NOW + 1_000;
  const { replies: r } = replies(d, () => now);
  const queued = await input(d);
  // 기한 정각도 지난 것이다.
  for (let i = 0; i < MAX_OPEN_REPLIES; i++) await insertJob(d, { deadline_at: i === 0 ? now : NOW });
  const fresh = reply(queued.jobId);
  assert.deepEqual(await r.receive(fresh.job, fresh.body), { state: 'pending' });
  for (let i = 1; i < MAX_OPEN_REPLIES; i++) await insertJob(d, { deadline_at: now + 1 });
  const over = reply(queued.jobId);
  assert.deepEqual(await r.receive(over.job, over.body), { state: 'confirmed', result: { outcome: 'refused' } });
  assert.equal((await row(d, over.job.job_id))!.refusal, 'open_limit');
});

// 올리브의 함수를 실행해 얻은 글과 지문. 고치는 차례는 같은 폴더의 SOURCE.md에 있다.
const NOTICES = new URL('../../test/fixtures/olive-fixed-notices/', import.meta.url);
const noticeSamples = JSON.parse(readFileSync(new URL('samples.json', NOTICES), 'utf8')) as { name: string; text: string; digest: string }[];
const timed = noticeSamples.filter(s => s.name.endsWith(' opensAt'));
const fixed = noticeSamples.filter(s => !timed.includes(s));

test('고정 안내의 지문은 올리브의 표본과 같고, 풀리는 시각이 든 안내는 들어 있지 않다', () => {
  const listed = [...readFileSync(new URL('SOURCE.md', NOTICES), 'utf8').matchAll(/^([0-9a-f]{64}) {2}(\S+)$/gm)].map(m => [m[2], m[1]]);
  assert.deepEqual(listed, [['samples.json', createHash('sha256').update(readFileSync(new URL('samples.json', NOTICES))).digest('hex')]]);
  assert.deepEqual([...NOTICE_DIGESTS].sort(), [...new Set(fixed.map(s => s.digest))].sort());
  assert.equal(timed.length, 2);
  for (const { name, digest } of timed) assert.ok(!NOTICE_DIGESTS.includes(digest), name);
});

// 안내와 일반 답이 서로의 자리를 쓰지 않는다. PGlite와 실제 PostgreSQL에서 같은 시나리오를 돈다.
async function noticeSlots(d: Database): Promise<void> {
  const now = NOW + 1_000;
  const { replies: r } = replies(d, () => now);
  const { jobId } = await input(d);
  const notice = (i = 0) => reply(jobId, { candidate_digest: fixed[i % fixed.length]!.digest });
  const pending = async (x: ReturnType<typeof reply>, name: string) => assert.deepEqual(await r.receive(x.job, x.body), { state: 'pending' }, name);
  const refused = async (x: ReturnType<typeof reply>, name: string) => {
    assert.deepEqual(await r.receive(x.job, x.body), { state: 'confirmed', result: { outcome: 'refused' } }, name);
    assert.equal((await row(d, x.job.job_id))!.refusal, 'open_limit', name);
  };
  // 기한이 지난 안내는 세지 않는다. 기한 정각도 지난 것이다.
  for (let i = 0; i < MAX_OPEN_NOTICES; i++) await insertJob(d, { candidate_digest: fixed[0]!.digest, deadline_at: i === 0 ? now : NOW });
  for (let i = 1; i < MAX_OPEN_REPLIES; i++) await pending(reply(jobId), `일반 답 ${i}`);
  const first = notice();
  await pending(first, '일반 답 63개 뒤의 안내');
  await pending(reply(jobId), '그 안내 뒤의 일반 답');
  await refused(reply(jobId), '일반 답 64개 뒤의 일반 답');
  await refused(reply(jobId, { candidate_digest: timed[0]!.digest }), '시각이 든 안내는 일반 답으로 센다');
  // 모델이 같은 문장을 답으로 써도 지문이 같아 안내로 센다. 받아들인 한계다.
  for (let i = 1; i < MAX_OPEN_NOTICES; i++) await pending(notice(i), `안내 ${i + 1}`);
  const over = notice();
  await refused(over, '상한을 넘은 안내');
  const before = await count(d, 'front_output_jobs');
  await pending(first, '열린 안내의 재전달');
  await refused(over, '거절한 안내의 재전달');
  assert.equal(await count(d, 'front_output_jobs'), before);
}
test('받기: 고정 안내는 일반 답의 상한과 따로 세고, 안내의 상한을 넘으면 거절한다', async () => { await noticeSlots((await db()).db); });

test('job_lookup: job_id·action·request_digest가 모두 같을 때만 적힌 상태, 하나라도 다르거나 행이 없으면 unknown', async () => {
  const { db: d } = await db();
  const { replies: r } = replies(d);
  const x = reply((await input(d)).jobId);
  await r.receive(x.job, x.body);
  assert.deepEqual(await r.lookup(x.job), { state: 'pending' });
  assert.deepEqual(await r.lookup({ ...x.job, action: 'approval_card_request' }), { state: 'unknown' });
  assert.deepEqual(await r.lookup({ ...x.job, action: 'progress_update' }), { state: 'unknown' });
  assert.deepEqual(await r.lookup({ ...x.job, request_digest: '0'.repeat(64) }), { state: 'unknown' });
  assert.deepEqual(await r.lookup({ ...x.job, job_id: randomUUID() }), { state: 'unknown' });
  assert.match(r.metrics(), /output_lookup_total\{result="found"\} 1\n.*output_lookup_total\{result="unknown"\} 4\n/s);
});

test('받기·조회 실패: DB를 읽지 못하면 던지고(링크는 답하지 않는다) 행을 반쯤 남기지 않는다', async () => {
  const { db: d } = await db();
  const x = reply((await input(d)).jobId);
  const broken: Database = { query: async (sql, params) => { if (sql.includes('front_input_jobs')) throw new Error('statement timeout'); return d.query(sql, params); },
    transaction: (fn, deadline) => d.transaction(tx => fn({ query: async (sql, params) => { if (sql.includes('front_input_jobs')) throw new Error('statement timeout'); return tx.query(sql, params); },
      transaction: tx.transaction }), deadline) };
  const r = new FrontReplies({ db: broken, now: () => NOW, log: () => {} });
  await assert.rejects(r.receive(x.job, x.body), /statement timeout/);
  assert.equal(await count(d, 'front_output_jobs'), 0);
  const failing: Database = { query: async () => { throw new Error('statement timeout'); }, transaction: async () => { throw new Error('statement timeout'); } };
  await assert.rejects(new FrontReplies({ db: failing, now: () => NOW, log: () => {} }).lookup(x.job), /statement timeout/);
});

// ---- 링크(실제 TLS 루프백)

const POLICY = 'policy-7';
const frontKeys = generateKeyPairSync('ed25519');
const supervisorKeys = generateKeyPairSync('ed25519');
const pem = (key: import('node:crypto').KeyObject, type: 'pkcs8' | 'spki') => key.export({ type, format: 'pem' }).toString();
type Frame = { header: { action: string; request_id: string }; body: Record<string, unknown> };

// 가짜 감독 한 연결. 받은 봉투를 그대로 쌓고, 인사에 답하며, 실행 세대 조회에는 answer가 있을 때만 답한다.
class Supervisor {
  readonly frames: Frame[] = [];
  socket: tls.TLSSocket | null = null;
  server!: tls.Server;
  port = 0;
  constructor(private readonly answer: number | null) {}
  async start(pki: ReturnType<typeof makePki>): Promise<void> {
    const cert = pki.supervisor();
    this.server = tls.createServer({ cert: cert.pem, key: cert.keyPem, ca: pki.ca.pem, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3' }, socket => {
      this.socket = socket;
      const decoder = new FrameDecoder();
      socket.on('data', chunk => {
        for (const e of decoder.push(chunk).envelopes) {
          const frame = e.value as Frame;
          this.frames.push(frame);
          if (frame.header.action === 'handshake') this.send('handshake_reply', { in_reply_to: frame.header.request_id, policy_revision: POLICY });
          if (frame.header.action === 'execution_generation_lookup' && this.answer !== null) {
            this.send('execution_generation_reply', { in_reply_to: frame.header.request_id, generation: this.answer });
          }
        }
      });
      socket.on('error', () => {});
    });
    this.server.on('tlsClientError', () => {});
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }
  send(action: string, body: unknown): string {
    const { requestId, nonce } = freshIds();
    const envelope = seal({ sender: 'supervisor', recipient: 'front-door', action, requestId, nonce, issuedAt: Date.now(), body }, supervisorKeys.privateKey);
    const r = encodeFrame(Buffer.from(JSON.stringify(envelope)));
    if (r.ok) this.socket!.write(r.frame);
    return requestId;
  }
  statusFor(requestId: string): Frame | undefined {
    return this.frames.find(f => f.header.action === 'job_status' && f.body.in_reply_to === requestId);
  }
  async close(): Promise<void> { this.socket?.destroy(); await new Promise<void>(resolve => this.server.close(() => resolve())); }
}

async function linked(d: Database, options: { answer?: number | null; outputs?: Database; persisted?: number } = {}) {
  if (options.persisted !== undefined) await raiseExecutionGeneration(d, options.persisted, NOW);
  const pki = makePki('olive-test-ca');
  const sup = new Supervisor(options.answer ?? null);
  await sup.start(pki);
  const leaf = pki.frontDoor();
  const settings: OliveLinkSettings = { supervisorHost: '127.0.0.1', supervisorPort: sup.port, supervisorNamespace: SUPERVISOR_NS, supervisorDnsName: SUPERVISOR_DNS,
    frontDoorNamespace: FRONT_DOOR_NS, policyRevision: POLICY, files: { OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt',
      OLIVE_LINK_TLS_KEY_FILE: '/t/key', OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' } };
  const files: Record<string, string> = { '/t/ca': pki.ca.pem, '/t/crt': leaf.pem, '/t/key': leaf.keyPem, '/v/sign': pem(frontKeys.privateKey, 'pkcs8'),
    '/v/sup': pem(supervisorKeys.publicKey, 'spki') };
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const log = (event: string, fields: Record<string, unknown> = {}) => { logs.push({ event, fields }); };
  const outputs = new FrontReplies({ db: options.outputs ?? d, now: Date.now, log });
  // 기다림 시한을 길게 둔다: 실행 세대 조회에 답하지 않는 감독에서도 이 시험 동안 F10a의 시한 뒤 대체(아는 값)가 끼지 않는다.
  const link = new OliveLink(settings, loadOliveLinkMaterial(settings, path => files[path]!, Date.now()), { db: d, store: new Store(d, Date.now), log, now: Date.now,
    periods: { reconnectMinMs: 20, reconnectMaxMs: 40, requestTimeoutMs: 20_000, tickMs: 20 }, outputs });
  link.start();
  running.push(async () => { await link.stop(500); await sup.close(); });
  await waitFor(() => link.agreed());
  return { sup, link, logs };
}
const rejected = (logs: { event: string; fields: Record<string, unknown> }[]) => logs.filter(l => l.event === 'olive_link_rejected').map(l => l.fields.reason);

test('링크 실행 세대: 영속 값도 답도 없으면 답 글은 generation_unknown으로 거절되고 행 0, 답도 job_status도 없다', async () => {
  const { db: d } = await db();
  const { sup, logs } = await linked(d);
  const x = reply((await input(d)).jobId, gens(3));
  sup.send('reply_candidate', x.body);
  await waitFor(() => rejected(logs).length === 1);
  assert.deepEqual(rejected(logs), ['generation_unknown']);
  await settle(50);
  assert.equal(await count(d, 'front_output_jobs'), 0);
  assert.equal(sup.frames.filter(f => f.header.action === 'job_status').length, 0);
});

test('링크 실행 세대: 감독이 조회에 답하지 않아도(재시작 뒤) DB에 남은 값으로 바로 검증해 같은 세대의 답 글은 pending, 낮은 세대는 generation_mismatch', async () => {
  const { db: d } = await db();
  const { sup, logs } = await linked(d, { persisted: 5 });
  const queued = await input(d);
  const ok = reply(queued.jobId, gens(5));
  const stale = reply(queued.jobId, gens(4));
  const asked = sup.send('reply_candidate', ok.body);
  sup.send('reply_candidate', stale.body);
  await waitFor(() => sup.statusFor(asked) !== undefined && rejected(logs).length === 1);
  assert.deepEqual(sup.statusFor(asked)!.body, { in_reply_to: asked, ...ok.job, status: { state: 'pending' } });
  assert.deepEqual(rejected(logs), ['generation_mismatch']);
  assert.equal(await count(d, 'front_output_jobs'), 1);
  // 감독에 내용을 묻지 않는다(조회·발송은 이 조각에 없다).
  assert.deepEqual([...new Set(sup.frames.map(f => f.header.action))].sort(), ['execution_generation_lookup', 'handshake', 'job_status']);
});

test('링크 실행 세대: 연결 중 DB의 값이 오르면(풀기 확정·재대조가 적음) 다음 답 글부터 그 값으로 검증한다', async () => {
  const { db: d } = await db();
  const { sup, logs } = await linked(d, { answer: 5 });
  await waitFor(async () => (await d.query<{ g: string }>('SELECT generation::text AS g FROM front_execution_generation')).rows[0]?.g === '5');
  await settle(30);
  const queued = await input(d);
  const before = reply(queued.jobId, gens(5));
  const a = sup.send('reply_candidate', before.body);
  await waitFor(() => sup.statusFor(a) !== undefined);
  await raiseExecutionGeneration(d, 6, NOW);
  const after6 = reply(queued.jobId, gens(6));
  const late5 = reply(queued.jobId, gens(5));
  const b = sup.send('reply_candidate', after6.body);
  sup.send('reply_candidate', late5.body);
  await waitFor(() => sup.statusFor(b) !== undefined && rejected(logs).length === 1);
  assert.deepEqual(sup.statusFor(b)!.body.status, { state: 'pending' });
  assert.deepEqual(rejected(logs), ['generation_mismatch']);
});

test('링크 실행 세대: 이 연결이 감독 답으로 정한 값보다 DB 값이 낮아도(적기 실패) 낮추지 않는다', async () => {
  const { db: d } = await db();
  // 033의 실행 세대 쓰기만 실패하는 DB. 감독 답 8은 이 연결의 값이 되고 DB에는 5가 남는다.
  const noRaise: Database = { query: async (sql, params) => { if (sql.startsWith('INSERT INTO front_execution_generation')) throw new Error('statement timeout'); return d.query(sql, params); },
    transaction: (fn, deadline) => d.transaction(fn, deadline) };
  await raiseExecutionGeneration(d, 5, NOW);
  const { sup, logs } = await linked(noRaise, { answer: 8, outputs: d });
  await waitFor(() => logs.some(l => l.event === 'olive_link_execution_write_failed'));
  await settle(30);
  const queued = await input(d);
  const eight = reply(queued.jobId, gens(8));
  const five = reply(queued.jobId, gens(5));
  const a = sup.send('reply_candidate', eight.body);
  sup.send('reply_candidate', five.body);
  await waitFor(() => sup.statusFor(a) !== undefined && rejected(logs).length === 1);
  assert.deepEqual(sup.statusFor(a)!.body.status, { state: 'pending' });
  assert.deepEqual(rejected(logs), ['generation_mismatch']);
});

test('링크 받기: 기록은 받기 줄 안이라 행이 커밋된 뒤에 pending이 나가고, 바로 뒤의 job_lookup은 그 기록을 본다(느린 DB)', async () => {
  const { db: d } = await db();
  // 출력 장부의 기록 트랜잭션을 시작 전에 늦춘다(PGlite는 열린 트랜잭션 동안 다른 질의를 세우므로 지연은 트랜잭션 밖이어야 한다).
  // 기록이 받기 줄 밖이면 뒤 job_lookup이 그 사이에 읽혀 unknown이 되고, 답이 기록보다 먼저 나가면 답을 본 순간 행이 0이다.
  const slow: Database = { query: (sql, params) => d.query(sql, params), transaction: async (fn, deadline) => { await settle(150); return d.transaction(fn, deadline); } };
  const { sup } = await linked(d, { persisted: 3, outputs: slow });
  const x = reply((await input(d)).jobId);
  const a = sup.send('reply_candidate', x.body);
  const b = sup.send('job_lookup', x.job);
  let rowsAtAnswer = -1;
  await waitFor(async () => {
    if (rowsAtAnswer < 0 && sup.statusFor(a)) rowsAtAnswer = await count(d, 'front_output_jobs');
    return sup.statusFor(b) !== undefined;
  });
  assert.equal(rowsAtAnswer, 1);
  assert.deepEqual(sup.statusFor(b)!.body, { in_reply_to: b, ...x.job, status: { state: 'pending' } });
  const order = sup.frames.filter(f => f.header.action === 'job_status').map(f => f.body.in_reply_to);
  assert.deepEqual(order, [a, b]);
});

test('링크 받기: 재전달은 같은 pending, 다른 본문은 unknown, 축소 밖 셋은 확정 답, job_lookup은 action까지 대조한다', async () => {
  const { db: d } = await db();
  const { sup } = await linked(d, { persisted: 3 });
  const queued = await input(d);
  const x = reply(queued.jobId);
  const ask = async (action: string, body: unknown) => { const id = sup.send(action, body); await waitFor(() => sup.statusFor(id) !== undefined); return sup.statusFor(id)!.body.status; };
  assert.deepEqual(await ask('reply_candidate', x.body), { state: 'pending' });
  assert.deepEqual(await ask('reply_candidate', x.body), { state: 'pending' });
  const changed = { ...x.body, purpose: 'start' };
  assert.deepEqual(await ask('reply_candidate', changed), { state: 'unknown' });
  assert.deepEqual(await ask('approval_card_request', card(queued.jobId).body), { state: 'confirmed', result: { outcome: 'refused' } });
  assert.deepEqual(await ask('publication_candidate', publication().body), { state: 'confirmed', result: { outcome: 'not_posted' } });
  assert.deepEqual(await ask('progress_update', progress(queued.jobId).body), { state: 'confirmed', result: { outcome: 'refused' } });
  assert.deepEqual(await ask('reply_candidate', reply(randomUUID()).body), { state: 'confirmed', result: { outcome: 'refused' } });
  assert.deepEqual(await ask('job_lookup', x.job), { state: 'pending' });
  assert.deepEqual(await ask('job_lookup', { ...x.job, action: 'approval_card_request' }), { state: 'unknown' });
  assert.deepEqual(await ask('job_lookup', { ...x.job, request_digest: '0'.repeat(64) }), { state: 'unknown' });
  assert.deepEqual(await ask('job_lookup', { ...x.job, job_id: randomUUID() }), { state: 'unknown' });
  assert.equal(await count(d, 'front_output_jobs'), 5);
});

test('링크 받기: 장부에 쓰거나 읽지 못하면 답하지 않고(감독은 같은 본문으로 다시 보낸다) 다시 보낸 본문은 적힌 뒤 pending이다', async () => {
  const { db: d } = await db();
  const gate = { fail: true };
  const flaky: Database = { query: (sql, params) => gate.fail ? Promise.reject(new Error('statement timeout')) : d.query(sql, params),
    transaction: (fn, deadline) => gate.fail ? Promise.reject(new Error('statement timeout')) : d.transaction(fn, deadline) };
  const { sup, logs } = await linked(d, { persisted: 3, outputs: flaky });
  const x = reply((await input(d)).jobId);
  const first = sup.send('reply_candidate', x.body);
  const lookup = sup.send('job_lookup', x.job);
  await waitFor(() => logs.filter(l => l.event === 'olive_link_output_failed').length === 2);
  await settle(50);
  assert.equal(sup.statusFor(first), undefined);
  assert.equal(sup.statusFor(lookup), undefined);
  assert.equal(await count(d, 'front_output_jobs'), 0);
  gate.fail = false;
  const again = sup.send('reply_candidate', x.body);
  await waitFor(() => sup.statusFor(again) !== undefined);
  assert.deepEqual(sup.statusFor(again)!.body.status, { state: 'pending' });
  // 기록에는 고정 코드와 동작 이름만 남는다.
  assert.deepEqual(logs.filter(l => l.event === 'olive_link_output_failed').map(l => l.fields), [{ connection: 1, action: 'reply_candidate', error: 'Error' },
    { connection: 1, action: 'job_lookup', error: 'Error' }]);
});

// ---- 꺼짐 무변화와 켜짐 대조군

const BASE_ENV = { DATABASE_URL: 'postgresql://u:p@db/x', DISCORD_BOT_TOKEN: 't', GRAFANA_READER_TOKEN: 't', HEALTHCHECKS_PING_URL: 'https://hc.example/x',
  GITHUB_REVIEW_WEBHOOK_SECRET: 'fixture-webhook-secret', WORKER_URL: 'http://worker:8080/', GRAFANA_URL: 'http://grafana/', KUBERNETES_API_URL: 'https://k8s/',
  WORKER_CONTROL_PRIVATE_KEY: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  RUNTIME_POLICIES: JSON.stringify({ revision: 'r1', owner: '100000000000000001', guild: '100000000000000002', conversationChannel: '100000000000000003',
    notificationChannel: '100000000000000004', dmEnabled: false, services: ['homelab-bot'] }) };
const ON_ENV = { OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm', OLIVE_LINK_SUPERVISOR_HOST: 'supervisor.olive-system.svc', OLIVE_LINK_SUPERVISOR_PORT: '8443',
  OLIVE_LINK_SUPERVISOR_NAMESPACE: 'olive-system', OLIVE_LINK_SUPERVISOR_DNS_NAME: 'supervisor.olive-system.svc', OLIVE_LINK_FRONT_DOOR_NAMESPACE: FRONT_DOOR_NS,
  OLIVE_LINK_POLICY_REVISION: POLICY, OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt', OLIVE_LINK_TLS_KEY_FILE: '/t/key',
  OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' };

async function boot(config: PublisherConfig, files: Record<string, string> = {}, during?: (publisher: Publisher) => Promise<void>) {
  const d = await db();
  const seen: string[] = [];
  const spy: Database = { query: (sql, params) => { seen.push(sql); return d.db.query(sql, params); },
    transaction: (fn, deadline) => d.db.transaction(tx => fn({ query: (sql, params) => { seen.push(sql); return tx.query(sql, params); }, transaction: tx.transaction }), deadline) };
  const calls = { connect: 0, timers: 0 };
  const timers: LinkTimers = {
    setTimeout: (fn, ms) => { calls.timers++; return setTimeout(fn, ms); },
    clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    setInterval: (fn, ms) => { calls.timers++; return setInterval(fn, ms); },
    clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
  };
  const logs: { event: string }[] = [];
  const publisher = await startPublisher(config, { db: spy, gatewayUrl: () => new Promise(() => {}), ports: { app: 0, alerts: 0 },
    serviceAccount: { tokenFile: '/nonexistent', caFile: null }, idleMs: 20, stopTimeoutMs: 3000, log: event => { logs.push({ event }); },
    oliveLink: { timers, periods: { reconnectMinMs: 60_000, materialReloadMs: 60_000 }, connect: () => { calls.connect++; throw new Error('no supervisor in this test'); },
      readFile: path => files[path]! } });
  await during?.(publisher);
  await settle(150);
  const metrics = await (await fetch(`http://127.0.0.1:${publisher.ports.app}/metrics`)).text();
  await publisher.stop();
  return { d, seen, calls, metrics, logs };
}

test('꺼짐(env 없음·명시적 off): 출력 장부를 만들지 않아 034 두 표의 질의 0·행 0·출력 지표 0이다. 켜짐 대조군은 장부를 조립해 지표를 낸다', async () => {
  for (const off of [{}, { OLIVE_LINK: 'off' }] as Record<string, string>[]) {
    const config = loadPublisherConfig({ ...BASE_ENV, ...off }, Date.now());
    assert.equal('oliveLink' in config, false);
    const { d, seen, calls, metrics, logs } = await boot(publisherConfig({ oliveLink: config.oliveLink }));
    assert.ok(seen.length > 0, 'spy saw boot queries');
    assert.deepEqual(seen.filter(sql => /front_output_jobs|front_reply_pages/.test(sql)), [], JSON.stringify(off));
    for (const table of ['front_output_jobs', 'front_reply_pages']) assert.equal(await count(d.db, table), 0);
    assert.deepEqual(calls, { connect: 0, timers: 0 });
    assert.doesNotMatch(metrics, /olive_link_output|homelab_bot_front_repl/);
    assert.equal(logs.filter(l => l.event.startsWith('olive_link_output')).length, 0);
  }
  const pki = makePki();
  const leaf = pki.frontDoor();
  const files = { '/t/ca': pki.ca.pem, '/t/crt': leaf.pem, '/t/key': leaf.keyPem, '/v/sign': pem(generateKeyPairSync('ed25519').privateKey, 'pkcs8'),
    '/v/sup': pem(generateKeyPairSync('ed25519').publicKey, 'spki') };
  const config = loadPublisherConfig({ ...BASE_ENV, ...ON_ENV }, Date.now());
  const { calls, metrics, seen } = await boot(publisherConfig({ oliveLink: config.oliveLink }), files);
  assert.equal(calls.connect, 1);
  assert.match(metrics, /homelab_bot_olive_link_output_total\{action="reply_candidate",result="open"\} 0\n/);
  // 켜짐에서는 답 글 발송기의 정리 박자가 쪽 표를 읽고 발송 지표가 보인다(꺼짐에서 0인 것의 대조군).
  assert.ok(seen.some(sql => /front_reply_pages/.test(sql)));
  assert.match(metrics, /homelab_bot_olive_reply_posted_total 0\n/);
  assert.match(metrics, /homelab_bot_olive_link_output_lookup_total\{result="unknown"\} 0\n/);
  assert.match(metrics, /homelab_bot_front_replies\{state="pending"\} 0\n/);
  assert.match(metrics, /homelab_bot_front_reply_results_total\{result="refused",reason="candidate_unavailable"\} 0\n/);
});

test('경보 스위치의 조립: diagnose에서만 심각 경보가 자동 진단의 자리를 쓰고 보내기 박자가 036 표를 읽는다. post는 그 표를 읽지도 쓰지도 않는다', async () => {
  const pki = makePki();
  const leaf = pki.frontDoor();
  const files = { '/t/ca': pki.ca.pem, '/t/crt': leaf.pem, '/t/key': leaf.keyPem, '/v/sign': pem(generateKeyPairSync('ed25519').privateKey, 'pkcs8'),
    '/v/sup': pem(generateKeyPairSync('ed25519').publicKey, 'spki') };
  const { oliveLink } = loadPublisherConfig({ ...BASE_ENV, ...ON_ENV }, Date.now());
  const alert = JSON.stringify({ groupKey: 'g', status: 'firing', alerts: [{ fingerprint: 'f', status: 'firing', labels: { alertname: 'AdGuardDown', severity: 'critical' } }] });
  for (const alertDiagnose of [false, true]) {
    const { d, seen } = await boot(publisherConfig({ oliveLink, alertThreads: true, alertDiagnose }), files, async publisher => {
      assert.equal((await fetch(`http://127.0.0.1:${publisher.ports.alerts}/alerts`, { method: 'POST', body: alert })).status, 202);
    });
    assert.equal(await count(d.db, 'outbox'), 1);
    assert.equal(await count(d.db, 'alert_diagnoses'), alertDiagnose ? 1 : 0);
    assert.equal(seen.some(sql => /alert_diagnos/.test(sql)), alertDiagnose);
    // 자리를 쓰는 쪽은 'reserved' 행을 고르지 않는다. 이 질의는 보내기 박자의 것이다.
    assert.equal(seen.some(sql => /FROM alert_diagnoses WHERE state = 'reserved'/.test(sql)), alertDiagnose);
  }
});

// ---- 정적

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const sources = readdirSync(SRC).filter(name => name.endsWith('.ts')).map(name => ({ name, text: readFileSync(SRC + name, 'utf8') }));
const code = (text: string) => text.replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');

test('정적: 출력 장부를 가져오는 비시험 모듈은 답 글 발송기·main.ts·olive-link.ts뿐이고, 장부는 outbox·enqueue·게시자·발송 한 길·Discord를 쓰지 않으며 링크는 내용 조회만 싣는다', () => {
  assert.deepEqual(sources.filter(s => /from '\.\/front-replies\.js'/.test(s.text)).map(s => s.name).sort(), ['front-reply-sender.ts', 'main.ts', 'olive-link.ts']);
  const replies = code(sources.find(s => s.name === 'front-replies.ts')!.text);
  assert.deepEqual([...replies.matchAll(/from '\.\/([a-z-]+)\.js'/g)].map(m => m[1]).sort(), ['database', 'front-input-jobs', 'log', 'olive-control', 'olive-control-common']);
  for (const needle of [/enqueue/, /outbox/, /DiscordPublisher/, /sendOutbound/, /discord/i, /candidate_fetch/, /\.wire\(/, /front_raw|rawStore/]) {
    assert.doesNotMatch(replies, needle, String(needle));
  }
  // 링크는 candidate_fetch를 발송기의 물음으로만 싣는다(한 자리). 장부 받기 갈래는 묻지 않는다.
  assert.equal(code(sources.find(s => s.name === 'olive-link.ts')!.text).match(/'candidate_fetch'/g)?.length, 1);
  const main = sources.find(s => s.name === 'main.ts')!.text;
  assert.equal(main.match(/new FrontReplies\(/g)?.length, 1);
  assert.match(main, /const outputs = config\.oliveLink \? new FrontReplies\(/);
  // 034의 쪽 수 상한이 코드 상수와 같다.
  const migration = readFileSync(fileURLToPath(new URL('../../migrations/034_front_output_jobs.sql', import.meta.url)), 'utf8');
  assert.match(migration, new RegExp(`page_count BETWEEN 1 AND ${MAX_REPLY_PAGES}\\)`));
  assert.match(migration, new RegExp(`page_index < ${MAX_REPLY_PAGES}\\)`));
});

// ---- 실제 PostgreSQL(HOMELAB_TEST_PG_SOCKET, 유닉스 소켓). 없으면 건너뛴다.
const PG_SOCKET = process.env.HOMELAB_TEST_PG_SOCKET;
const realPg = { skip: PG_SOCKET ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)' };
// 시험마다 새 데이터베이스를 만들어 넘기고 끝나면 지운다.
async function withRealPg(run: (pool: () => import('pg').Pool) => Promise<void>): Promise<void> {
  const pg = (await import('pg')).default;
  const admin = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: 'postgres', max: 1 });
  const name = `f10b2a_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const pools: import('pg').Pool[] = [];
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    await run(() => { const p = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: name, max: 4 }); p.on('error', () => {}); pools.push(p); return p; });
  } finally {
    await Promise.all(pools.map(p => p.end().catch(() => {})));
    await dropDatabase(admin, name);
    await admin.end();
  }
}
test('실제 PostgreSQL: 034 이관, 두 연결이 같은 답 글을 동시에 받아도 한 행·같은 답, 다른 본문은 unknown, 트리거의 거절', realPg, async () => {
  const { Postgres } = await import('../src/database.js');
  await withRealPg(async pool => {
    const a = new Postgres(pool());
    const b = new Postgres(pool());
    assert.equal((await migrate(a)).at(-1), 41);
    assert.match((await a.query<{ v: string }>("SELECT current_setting('server_version') AS v")).rows[0]!.v, /^18\./);
    const queued = await input(a);
    const ra = new FrontReplies({ db: a, now: () => NOW + 1_000, log: () => {} });
    const rb = new FrontReplies({ db: b, now: () => NOW + 1_000, log: () => {} });
    for (let round = 0; round < 20; round++) {
      const x = reply(queued.jobId);
      const results = await Promise.all([ra.receive(x.job, x.body), rb.receive(x.job, x.body)]);
      assert.deepEqual(results, [{ state: 'pending' }, { state: 'pending' }], String(round));
      assert.equal((await a.query<{ n: number }>('SELECT count(*)::int AS n FROM front_output_jobs WHERE job_id = $1', [x.job.job_id])).rows[0]!.n, 1);
      const other = { ...x.body, candidate_digest: '9'.repeat(64) };
      assert.deepEqual(await rb.receive({ ...x.job, request_digest: digestOf(other) }, other), { state: 'unknown' });
    }
    await assert.rejects(a.query('DELETE FROM front_output_jobs'), /front_output_jobs_append_only/);
    await assert.rejects(a.query('TRUNCATE front_output_jobs CASCADE'), /front_output_jobs_append_only/);
    await assert.rejects(a.query("UPDATE front_output_jobs SET request_digest = repeat('0',64)"), /front_output_jobs_fixed/);
    await assert.rejects(a.query('UPDATE front_output_jobs SET page_count = 33'), /check/i);
  });
});

test('실제 PostgreSQL: 고정 안내는 일반 답의 상한과 따로 센다', realPg, async () => {
  const { Postgres } = await import('../src/database.js');
  await withRealPg(async pool => {
    const d = new Postgres(pool());
    await migrate(d);
    await noticeSlots(d);
  });
});

test('실제 PostgreSQL: 034 쪽 행 상태 기계(429 꼴 되돌림 포함)·열린 행의 refusal 거절, 쪽 쓰기와 부모 확정은 엇갈리지 않는다(FOR SHARE)', realPg, async () => {
  const { Postgres } = await import('../src/database.js');
  await withRealPg(async pool => {
    const a = new Postgres(pool());
    assert.equal((await migrate(a)).at(-1), 41);
    await openRefusalRejected(a);
    await pageMachine(a);
    await rateLimitedRetry(a);
    const job = await insertJob(a, { page_count: 1 });
    const insertSql = "INSERT INTO front_reply_pages(job_id,page_index,delivery_key,page_digest,state,available_at,created_at) VALUES ($1,0,$2,repeat('f',64),'pending',$3,$3)";
    const confirmSql = "UPDATE front_output_jobs SET state = 'confirmed', outcome = 'refused', refusal = 'front_reply_unresolved', settled_at = $2 WHERE job_id = $1";
    const raw = pool();
    const writer = await raw.connect();
    const confirmer = await raw.connect();
    try {
      // 쪽을 쓰는 트랜잭션이 열려 있는 동안 부모 확정은 기다린다(외래 키 잠금만으로는 기다리지 않는다).
      await writer.query('BEGIN');
      await writer.query(insertSql, [job, `olive-reply:${job}:0`, NOW]);
      await confirmer.query("SET lock_timeout = '300ms'");
      await assert.rejects(confirmer.query(confirmSql, [job, NOW]), /lock timeout/);
      await writer.query('ROLLBACK');
      // 확정이 먼저 열려 있으면 쪽 쓰기는 그 커밋을 기다린 뒤 확정된 부모를 보고 거절된다.
      await confirmer.query('BEGIN');
      await confirmer.query(confirmSql, [job, NOW]);
      const inserting = writer.query(insertSql, [job, `olive-reply:${job}:0`, NOW]).then(() => 'inserted', (e: Error) => e.message);
      await settle(200);
      await confirmer.query('COMMIT');
      assert.match(await inserting, /front_reply_pages_parent/);
      assert.equal((await a.query<{ n: number }>('SELECT count(*)::int AS n FROM front_reply_pages WHERE job_id = $1', [job])).rows[0]!.n, 0);
    } finally {
      writer.release();
      confirmer.release();
    }
  });
});
