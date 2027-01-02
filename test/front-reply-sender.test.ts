import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import * as tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import { newMetadata } from '../src/change-publication.js';
import { Denied, DiscordRejected, RateLimited } from '../src/contracts.js';
import type { Scope } from '../src/contracts.js';
import type { Database } from '../src/database.js';
import { DISCORD_REST_TIMEOUT_MS } from '../src/discord-protocol.js';
import { DiscordPublisher, hasMarker } from '../src/discord.js';
import type { DiscordMessageBody, DiscordRest } from '../src/discord.js';
import { messagePages } from '../src/format.js';
import { recordForget } from '../src/front-forgets.js';
import { inputByMessage, insertCancel, insertInput, raiseExecutionGeneration, settleJob } from '../src/front-input-jobs.js';
import type { InputJob, InputOutcome } from '../src/front-input-jobs.js';
import { FrontReplies, MAX_OPEN_REPLIES, MAX_REPLY_PAGES, REFUSALS } from '../src/front-replies.js';
import { frontReplyMetrics, REPLY_REFUSAL_REASONS } from '../src/front-reply-metrics.js';
import { parseReplyContent, REPLY_MAX_BYTES } from '../src/front-reply-content.js';
import { noticeRefusal, REPLY_NOTICES, REPLY_NOTICE_TEXT } from '../src/front-reply-notice.js';
import { ADMIT_LEASE_RESERVE_MS, FrontReplySender, REPLY_SENDER_PERIODS, REPLY_SWEEP_MS, replyMarker } from '../src/front-reply-sender.js';
import type { ReplyChannel, ReplySenderPeriods } from '../src/front-reply-sender.js';
import { digestOf } from '../src/olive-control-canonical.js';
import type { CandidateFetchOutcome } from '../src/olive-control-candidates.js';
import type { GenerationAuthority } from '../src/olive-control-generations.js';
import { CANDIDATE_CHUNK_MAX_BYTES } from '../src/olive-control-limits.js';
import { freshIds, seal } from '../src/olive-control.js';
import { encodeFrame, FrameDecoder } from '../src/olive-framing.js';
import { OliveLink } from '../src/olive-link.js';
import { loadOliveLinkMaterial } from '../src/olive-link-config.js';
import type { OliveLinkSettings } from '../src/olive-link-config.js';
import { openOutbound } from '../src/outbound.js';
import { freeTextRisk } from '../src/public-check.js';
import type { OutboundBytes } from '../src/outbound.js';
import type { Policy, PolicyGate } from '../src/policy.js';
import { commitRelease, commitStop, intakeOpen, prepareRelease, prepareStop, readStopLedger } from '../src/stop-ledger.js';
import { Store } from '../src/store.js';
import { localDatabase } from './helpers.js';
import { FRONT_DOOR_NS, makePki, SUPERVISOR_DNS, SUPERVISOR_NS } from './olive-link-certs.js';
import { dropDatabase } from './drop-database.js';

// O08 F10b-2b 감독 답 글 발송: B-F04 엄격 해석, 다시 받기(candidate_fetch)·조립, 사전 관문·마지막 관문(admit), 쪽 나누기·쪽 수 상한·쪽 지문,
// 결과 모름 대조와 정리 박자, 429 되돌림, 물러남·조회 예산·Discord 일시정지, D-236(글자가 DB·매개변수·기록에 0), 링크 루프백, 정적 간선.

const OWNER = 'fixture-owner';
const NOW = 1_800_000_000_000;
const opened: { pg: PGlite }[] = [];
const running: (() => Promise<void>)[] = [];
// PGlite 하나가 수백 MB를 잡는다. 파일 끝까지 모아 두면 시험 수만큼 쌓여 CI 러너 메모리를 넘기므로 시험마다 닫는다.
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
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const b04 = (text: string) => Buffer.from(JSON.stringify({ v: 1, text }), 'utf8');
// 공용 벡터 B-F04(37바이트).
const VECTOR = Buffer.from('{"v":1,"text":"시험 답입니다."}', 'utf8');
const VECTOR_TEXT = '시험 답입니다.';

// ---- B-F04 해석기

test('B-F04 해석: 공용 벡터는 통과하고, 빈 글·중복 키·비정규 이스케이프·공백·키 순서·짝 없는 서로게이트·깨진 UTF-8·BOM·상한 초과는 고정 코드로 거절한다', () => {
  assert.equal(VECTOR.length, 37);
  assert.equal(sha256(VECTOR), '1a5130123f736fbf77379b0c3599508b10336200b22e75ba9c0cada5cb7e8319');
  assert.deepEqual(parseReplyContent(VECTOR), { ok: true, text: VECTOR_TEXT });
  assert.deepEqual(parseReplyContent(b04('줄\n"따옴"\t\u0001/\u2028')), { ok: true, text: '줄\n"따옴"\t\u0001/\u2028' });
  const cases: [string, Buffer, string][] = [
    ['empty', Buffer.from('{"v":1,"text":""}'), 'empty'],
    ['duplicate', Buffer.from('{"v":1,"text":"a","text":"b"}'), 'noncanonical'],
    ['duplicate v', Buffer.from('{"v":1,"text":"a","v":1}'), 'noncanonical'],
    ['escape A', Buffer.from('{"v":1,"text":"\\u0041"}'), 'noncanonical'],
    ['escape slash', Buffer.from('{"v":1,"text":"a\\/b"}'), 'noncanonical'],
    ['upper hex', Buffer.from('{"v":1,"text":"\\u001F"}'), 'noncanonical'],
    ['short form as u', Buffer.from('{"v":1,"text":"\\u000a"}'), 'noncanonical'],
    ['space', Buffer.from('{"v":1, "text":"a"}'), 'noncanonical'],
    ['newline at end', Buffer.from('{"v":1,"text":"a"}\n'), 'noncanonical'],
    ['key order', Buffer.from('{"text":"a","v":1}'), 'shape'],
    ['extra key', Buffer.from('{"v":1,"text":"a","to":"x"}'), 'shape'],
    ['version', Buffer.from('{"v":2,"text":"a"}'), 'shape'],
    ['version string', Buffer.from('{"v":"1","text":"a"}'), 'shape'],
    ['version float', Buffer.from('{"v":1.0,"text":"a"}'), 'noncanonical'],
    ['text type', Buffer.from('{"v":1,"text":["a"]}'), 'shape'],
    ['array', Buffer.from('[1]'), 'shape'],
    ['lone surrogate', Buffer.from('{"v":1,"text":"\\ud800"}'), 'surrogate'],
    ['lone low surrogate', Buffer.from('{"v":1,"text":"a\\udc00"}'), 'surrogate'],
    ['broken utf8', Buffer.concat([Buffer.from('{"v":1,"text":"'), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from('"}')]), 'utf8'],
    ['truncated utf8', Buffer.concat([Buffer.from('{"v":1,"text":"'), Buffer.from([0xea, 0xb0]), Buffer.from('"}')]), 'utf8'],
    ['bom', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), VECTOR]), 'json'],
    ['too large', b04('a'.repeat(REPLY_MAX_BYTES)), 'too_large'],
  ];
  for (const [name, bytes, fault] of cases) assert.deepEqual(parseReplyContent(bytes), { ok: false, fault }, name);
  // 상한 정확히는 받는다.
  const exact = b04('a'.repeat(REPLY_MAX_BYTES - 17));
  assert.equal(exact.length, REPLY_MAX_BYTES);
  assert.equal(parseReplyContent(exact).ok, true);
});

test('B-F04 해석: 깨진 JSON의 결과에 입력 조각이 실리지 않는다(JSON.parse 오류 문구는 입력을 담는다)', () => {
  const secret = '비밀조각-7731';
  const bytes = Buffer.from(`{"v":1,"text":${secret}}`, 'utf8');
  let message = '';
  try { JSON.parse(bytes.toString('utf8')); } catch (error) { message = (error as Error).message; }
  assert.match(message, /비밀조각/, 'Node의 오류 문구가 입력을 담는다는 전제');
  const result = parseReplyContent(bytes);
  assert.deepEqual(result, { ok: false, fault: 'json' });
  assert.doesNotMatch(JSON.stringify(result), /비밀|7731/);
});

// ---- 대역: 감독 연결, Discord, 정책

type Chunked = { answered: true; reply: { in_reply_to: string; candidate_digest: string; offset: number; piece: Record<string, unknown> } };
class FakeLink {
  conn: { id: number; alive: boolean } | null = { id: 1, alive: true };
  readonly contents = new Map<string, Buffer>();
  readonly fetches: { digest: string; offset: number; at: number }[] = [];
  mode: 'answer' | 'silent' | 'unavailable' = 'answer';
  chunk = CANDIDATE_CHUNK_MAX_BYTES;
  total: number | undefined;
  execution: GenerationAuthority = { known: false };
  // 답을 정한 뒤 돌려주기 전에 부른다(조회와 발송 사이 주입).
  afterFetch: (() => void | Promise<void>) | undefined;
  constructor(private readonly clock: () => number) {}
  reconnect(): void { this.conn = { id: (this.conn?.id ?? 0) + 1, alive: true }; }
  replyChannel(): ReplyChannel | null {
    const c = this.conn;
    if (!c || !c.alive) return null;
    const open = () => this.conn === c && c.alive;
    return {
      id: c.id, open, execution: () => this.execution,
      fetch: async (digest: string, offset: number): Promise<CandidateFetchOutcome> => {
        this.fetches.push({ digest, offset, at: this.clock() });
        if (!open()) return { answered: false, cause: 'disconnected' };
        let outcome: CandidateFetchOutcome;
        const bytes = this.contents.get(digest);
        if (this.mode === 'silent') outcome = { answered: false, cause: 'timeout' };
        else if (this.mode === 'unavailable' || !bytes) {
          outcome = { answered: true, reply: { in_reply_to: randomUUID(), candidate_digest: digest, offset, piece: { state: 'unavailable' } } };
        } else {
          const piece = bytes.subarray(offset, offset + this.chunk);
          outcome = { answered: true, reply: { in_reply_to: randomUUID(), candidate_digest: digest, offset,
            piece: { state: 'chunk', total: this.total ?? bytes.length, chunk_b64url: piece.toString('base64url') } } } as Chunked as CandidateFetchOutcome;
        }
        await this.afterFetch?.();
        return outcome;
      },
    };
  }
}
type SentMessage = { id: string; channel: string; body: DiscordMessageBody; bytes: string };
class FakeDiscord {
  readonly messages: SentMessage[] = [];
  readonly searches: string[] = [];
  // 다음 전송의 실패: 응답만 잃음(메시지는 생김), 닿은 뒤 실패(메시지 없음), 429, 거절.
  next: 'lose' | 'fail' | 'rate' | 'reject' | undefined;
  beforeWire: (() => void) | undefined;
  #ids = 0n;
  async wire(method: 'POST' | 'PATCH', path: string, body: OutboundBytes): Promise<unknown> {
    const bytes = openOutbound(body, method, path);
    if (bytes === undefined) throw new Denied();
    this.beforeWire?.();
    const next = this.next;
    this.next = undefined;
    if (next === 'rate') throw new RateLimited(2_000, false, 'fixture');
    if (next === 'reject') throw new DiscordRejected(403);
    if (next === 'fail') throw new Error('socket hang up');
    const parts = path.split('/').map(decodeURIComponent);
    assert.equal(method, 'POST');
    assert.equal(parts[3], 'messages');
    const record = { id: String(900_000_000_000_000_000n + this.#ids++), channel: parts[2]!, body: JSON.parse(bytes) as DiscordMessageBody, bytes };
    this.messages.push(record);
    if (next === 'lose') throw new Error('response_lost');
    return { id: record.id };
  }
  async findDelivery(channel: string, marker: string, kind: 'message' | 'thread'): Promise<{ id: string } | undefined> {
    assert.equal(kind, 'message');
    this.searches.push(marker);
    return this.messages.find(m => m.channel === channel && hasMarker(m.body.content, marker));
  }
}
class FakeGate {
  denied = false;
  unreadable = false;
  revision = 'fixture-v1';
  review: unknown = undefined;
  calls = 0;
  // 실제 PolicyGate.authorize처럼 철회 목록(denied_actors)을 읽는다.
  db: Pick<Database, 'query'> | undefined;
  async authorize(actor?: string): Promise<Policy> {
    this.calls++;
    if (this.unreadable) throw new Error('policy_unavailable');
    if (this.denied) throw new Denied();
    if (this.db && (await this.db.query('SELECT 1 FROM denied_actors WHERE actor_id = $1', [actor])).rows.length) throw new Denied();
    return { revision: this.revision, review: this.review } as unknown as Policy;
  }
  // PGlite는 연결이 하나라, 트랜잭션 안의 판정이 바깥 db로 질의하면 서로 기다린다. 실제 PolicyGate처럼 넘겨받은 db를 쓴다.
  withDatabase(db: Database): FakeGate { const gate = Object.assign(new FakeGate(), this); gate.db = db; return gate; }
}

let messages = 7000;
const CHAT: Scope = { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-chat', parent: null };
async function input(d: Database, outcome: InputOutcome | null = 'queued', receivedAt = NOW, who: { scope?: Scope; actor?: string } = {}): Promise<InputJob> {
  const messageId = String(messages++);
  await insertInput(d, { messageId, scope: who.scope ?? CHAT, actorId: who.actor ?? OWNER,
    sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt, stopGeneration: 0 }, receivedAt);
  const job = (await inputByMessage(d, messageId))!;
  if (outcome) await settleJob(d, 'front_input_jobs', job.jobId, outcome, receivedAt);
  return (await inputByMessage(d, messageId))!;
}
const replyEffect = (inputJobId: string, candidateDigest: string, execution = 3, purpose: 'answer' | 'start' = 'answer') => {
  const body = { job_id: randomUUID(), input_job_id: inputJobId, purpose, candidate_digest: candidateDigest, stop_generation: 0, execution_generation: execution };
  return { body, job: { job_id: body.job_id, action: 'reply_candidate', request_digest: digestOf(body) } };
};

async function setup(options: { bytes?: Buffer; outcome?: InputOutcome | null; periods?: Partial<ReplySenderPeriods>; database?: Database; scope?: Scope; actor?: string; purpose?: 'answer' | 'start' } = {}) {
  let d = options.database;
  if (!d) {
    const local = await localDatabase();
    opened.push(local);
    d = local.db;
  }
  // 모든 질의와 매개변수(실패한 것 포함)를 적는다: 글자가 DB 쪽으로 가는 길이 PostgreSQL 서버 기록까지 덮이는지 본다.
  const params: unknown[][] = [];
  const sqls: string[] = [];
  const spy: Database = {
    query: (sql, p) => { sqls.push(sql); params.push(p ?? []); return d.query(sql, p); },
    transaction: (fn, deadline) => d.transaction(tx => fn({ query: (sql, p) => { sqls.push(sql); params.push(p ?? []); return tx.query(sql, p); }, transaction: tx.transaction }), deadline),
  };
  await raiseExecutionGeneration(d, 3, NOW);
  const queued = await input(d, options.outcome === undefined ? 'queued' : options.outcome, NOW, { scope: options.scope, actor: options.actor });
  const bytes = options.bytes ?? VECTOR;
  const digest = sha256(bytes);
  const clock = { t: NOW + 1_000 };
  const link = new FakeLink(() => clock.t);
  link.contents.set(digest, bytes);
  const discord = new FakeDiscord();
  const gate = new FakeGate();
  // 발송기가 부르는 정책 판정·Store 메서드의 질의도 같은 스파이를 지난다(매개변수 검사가 발송기 포트 밖까지 덮게).
  gate.db = spy;
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const log = (event: string, fields: Record<string, unknown> = {}) => { logs.push({ event, fields }); };
  const store = new Store(spy, () => clock.t);
  const ledger = new FrontReplies({ db: d, now: () => clock.t, log, noticeLimit: (tx, job) => noticeRefusal(tx, store, job, 'open_limit') });
  const x = replyEffect(queued.jobId, digest, 3, options.purpose);
  assert.deepEqual(await ledger.receive(x.job, x.body), { state: 'pending' });
  const make = () => new FrontReplySender({ db: spy, link, gate, store, discord: () => discord, now: () => clock.t, log, periods: options.periods });
  return { d, spy, params, sqls, queued, bytes, digest, clock, link, discord, gate, logs, store, ledger, x, sender: make(), make };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const job = async (s: Setup) => (await s.d.query<Record<string, unknown>>('SELECT state, outcome, refusal, page_count, attempts, retry_reason, retry_count,'
  + ' next_attempt_at::text AS next FROM front_output_jobs WHERE job_id = $1', [s.x.job.job_id])).rows[0]!;
const pageRows = async (s: Setup) => (await s.d.query<Record<string, unknown>>('SELECT page_index, state, dispatch_started, sent_digest, external_id, pause_reason,'
  + ' pause_count, available_at::text AS available_at FROM front_reply_pages WHERE job_id = $1 ORDER BY page_index', [s.x.job.job_id])).rows;
// 발송 루프를 할 일이 없을 때까지 돌린다.
async function drain(s: Setup, sender = s.sender): Promise<void> { for (let i = 0; i < 64 && await sender.step(); i++) { /* 한 바퀴씩 */ } }

// ---- 보내기

test('보내기: 감독이 B-F04 벡터를 주면 원래 메시지에 답장으로 글 하나(꼬리 표식)를 보내고 posted, job_lookup은 confirmed/posted', async () => {
  const s = await setup();
  assert.equal(await s.sender.step(), true);
  assert.equal(s.discord.messages.length, 1);
  const marker = replyMarker(s.x.job.job_id, 0);
  const sent = s.discord.messages[0]!;
  assert.equal(sent.channel, 'fixture-chat');
  assert.deepEqual(sent.body, { content: `${VECTOR_TEXT}\n-# ref:${marker}`, nonce: marker, enforce_nonce: true, allowed_mentions: { parse: [], replied_user: false },
    message_reference: { message_id: s.queued.messageId, fail_if_not_exists: false } });
  assert.deepEqual(s.link.fetches.map(f => [f.digest, f.offset]), [[s.digest, 0]]);
  assert.deepEqual(await job(s), { state: 'confirmed', outcome: 'posted', refusal: null, page_count: 1, attempts: 0, retry_reason: null, retry_count: 0, next: String(NOW + 1_000) });
  const [page] = await pageRows(s);
  assert.equal(page!.state, 'sent');
  assert.equal(page!.external_id, sent.id);
  assert.equal(page!.sent_digest, sha256(sent.bytes));
  assert.deepEqual(await s.ledger.lookup(s.x.job), { state: 'confirmed', result: { outcome: 'posted' } });
  // 확정된 뒤에는 다시 묻지도 보내지도 않는다.
  assert.equal(await s.sender.step(), false);
  assert.equal(s.link.fetches.length, 1);
  assert.match(s.sender.metrics(), /homelab_bot_olive_reply_posted_total 1\n/);
});

test('보내기: 지표의 갈래를 적는 쓰기가 실패하거나 끝나지 않아도 기한 직전의 답을 미루지 않고 보낸다', async () => {
  for (const write of [() => Promise.reject(new Error('fixture_broken')), () => new Promise<never>(() => {})]) {
    const local = await localDatabase();
    opened.push(local);
    let tried = 0;
    const s = await setup({ database: { transaction: (fn, deadline) => local.db.transaction(fn, deadline),
      query: (sql, params) => { if (!String(params?.[0]).startsWith('front-reply-kind:')) return local.db.query(sql, params); tried++; return write(); } } });
    s.clock.t = s.queued.expiresAt - 500;
    assert.equal(await Promise.race([s.sender.step(), settle(3_000).then(() => 'stuck')]), true);
    const { outcome, retry_reason: retry } = await job(s);
    assert.deepEqual([outcome, retry, s.discord.messages.length, tried], ['posted', null, 1, 1]);
  }
});

test('D-236: 보낸 뒤 DB 모든 표의 모든 행, 모든 질의의 매개변수(실패한 것 포함), 기록에 답 글 글자·base64·바이트가 없다', async () => {
  const text = '평문-표지-QX17 답 글 본문입니다';
  const s = await setup({ bytes: b04(text) });
  // 쪽 기록 INSERT 하나를 한 번 실패시켜, 실패한 질의의 매개변수도 덮는다.
  let failed = false;
  const failing: Database = { query: s.spy.query, transaction: (fn, deadline) => s.spy.transaction(tx => fn({ query: (sql, p) => {
    if (!failed && sql.startsWith('INSERT INTO front_reply_pages')) { failed = true; return Promise.reject(new Error('fixture_insert_failed')); }
    return tx.query(sql, p);
  }, transaction: tx.transaction }), deadline) };
  const sender = new FrontReplySender({ db: failing, link: s.link, gate: s.gate, store: s.store, discord: () => s.discord, now: () => s.clock.t, log: (event, fields = {}) => { s.logs.push({ event, fields }); } });
  assert.equal(await sender.step(), true);
  assert.equal(failed, true);
  assert.equal(s.discord.messages.length, 0);
  s.clock.t += 2_000;
  await drain(s, sender);
  assert.equal(s.discord.messages.length, 1);
  assert.equal((await job(s)).outcome, 'posted');
  const needles = [text, '평문-표지', 'QX17', s.bytes.toString('base64'), s.bytes.toString('base64url'), JSON.stringify(text).slice(1, -1), s.bytes.toString('hex')];
  const tables = (await s.d.query<{ t: string }>("SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public'")).rows.map(r => r.t);
  assert.ok(tables.length > 20);
  for (const table of tables) {
    const dump = JSON.stringify((await s.d.query(`SELECT row_to_json(x)::text AS r FROM ${table} x`)).rows);
    for (const needle of needles) assert.equal(dump.includes(needle), false, `${table}: ${needle.slice(0, 8)}`);
  }
  const all = JSON.stringify(s.params, (_k, v: unknown) => Buffer.isBuffer(v) || v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v);
  for (const needle of needles) assert.equal(all.includes(needle), false, `params: ${needle.slice(0, 8)}`);
  const logged = JSON.stringify(s.logs);
  for (const needle of needles) assert.equal(logged.includes(needle), false, `logs: ${needle.slice(0, 8)}`);
  // 발송 쪽 질의는 outbox·events·enqueue를 쓰지 않는다.
  assert.deepEqual(s.sqls.filter(sql => /\b(outbox|events)\b/.test(sql)), []);
});

test('D-236 연결 중에만: 연결이 없으면 묻지도 보내지도 않고, 다시 붙으면 candidate_fetch를 다시 보낸 뒤 보낸다', async () => {
  const s = await setup();
  s.link.conn = null;
  assert.equal(await s.sender.step(), false);
  s.clock.t += 120_000;
  assert.equal(await s.sender.step(), false);
  assert.equal(s.link.fetches.length, 0);
  assert.equal(s.discord.messages.length, 0);
  // 끊긴 동안 다음 시도 시각은 늘지 않는다.
  assert.equal((await job(s)).attempts, 0);
  s.link.reconnect();
  assert.equal(await s.sender.step(), true);
  assert.equal(s.link.fetches.length, 1);
  assert.equal(s.discord.messages.length, 1);
});

// ---- 관문

const gateCases: [string, (s: Setup) => Promise<void>, string | null][] = [
  ['정지 준비', async s => { await prepareStop(new Store(s.d, () => s.clock.t), 'fixture_admin'); }, 'intake_closed'],
  ['실행 세대 오름', async s => { await raiseExecutionGeneration(s.d, 4, s.clock.t); }, 'generation_mismatch'],
  ['입력 취소', async s => { await insertCancel(s.d, { inputJobId: s.queued.jobId, messageId: String(messages++) }, s.clock.t); }, 'input_withdrawn'],
  ['입력 잊기', async s => { await recordForget(s.d, { inputJobId: s.queued.jobId, requestMessageId: String(messages++) }, s.clock.t); }, 'input_withdrawn'],
  ['기한 지남', async s => { s.clock.t = s.queued.expiresAt; }, 'input_expired'],
  ['철회', async s => { await s.d.query("INSERT INTO denied_actors(actor_id,created_at) VALUES ($1,$2)", [OWNER, s.clock.t]); }, 'denied'],
  ['연결 교체', async s => { s.link.reconnect(); }, null],
];
for (const [name, inject, refusal] of gateCases) {
  test(`관문(조회와 발송 사이 주입): ${name} → Discord 쓰기 0, ${refusal ?? '이 시도만 버림'}`, async () => {
    const s = await setup();
    s.link.afterFetch = async () => { s.link.afterFetch = undefined; await inject(s); };
    await s.sender.step();
    assert.equal(s.link.fetches.length, 1);
    assert.equal(s.discord.messages.length, 0);
    const row = await job(s);
    if (refusal) {
      assert.deepEqual([row.state, row.outcome, row.refusal], ['confirmed', 'refused', refusal]);
      // 남은 쪽은 모두 blocked(뒤 쪽만 따로 나가지 않는다).
      assert.ok((await pageRows(s)).every(p => p.state === 'blocked'));
      assert.deepEqual(await s.ledger.lookup(s.x.job), { state: 'confirmed', result: { outcome: 'refused' } });
    } else {
      assert.equal(row.state, 'open');
      assert.deepEqual((await pageRows(s)).map(p => [p.state, p.dispatch_started]), [['pending', false]]);
    }
  });
}

test('관문: 검사 뒤 정책 판이 바뀌면 보내지 않고 미룬 뒤 새 판으로 다시 보낸다', async () => {
  const s = await setup();
  s.discord.beforeWire = () => { throw new Error('should not reach wire'); };
  let calls = 0;
  const authorize = s.gate.authorize.bind(s.gate);
  // 사전 관문이 본 판(v1)으로 검사한 뒤, 발송 한 길의 revision이 보는 판은 v2다.
  s.gate.authorize = async () => { calls++; const policy = await authorize(); if (calls === 1) s.gate.revision = 'fixture-v2'; return policy; };
  await s.sender.step();
  assert.equal(s.discord.messages.length, 0);
  assert.deepEqual([(await job(s)).state, (await job(s)).retry_reason], ['open', 'policy_changed']);
  s.discord.beforeWire = undefined;
  s.clock.t += 1_000;
  await drain(s);
  assert.equal(s.discord.messages.length, 1);
  assert.equal((await job(s)).outcome, 'posted');
});

test('관문: 감독 접수 확정 모름이면 묻지 않고 미루고, queued로 확정되면 보낸다. 거절로 확정되면 refused', async () => {
  for (const [later, expect] of [['queued', 'posted'], ['refused', 'refused']] as const) {
    const s = await setup({ outcome: null });
    await s.sender.step();
    assert.equal(s.link.fetches.length, 0);
    assert.deepEqual([(await job(s)).state, (await job(s)).retry_reason], ['open', 'acceptance_unknown']);
    await settleJob(s.d, 'front_input_jobs', s.queued.jobId, later, s.clock.t);
    s.clock.t += 1_000;
    await drain(s);
    assert.equal((await job(s)).outcome, expect);
    assert.equal(s.discord.messages.length, expect === 'posted' ? 1 : 0);
    assert.equal(s.link.fetches.length, expect === 'posted' ? 1 : 0);
  }
});

test('관문: 사전 관문의 확정 거절(취소·정지·철회·정책 거부·실행 세대)은 묻기 전에 끝난다', async () => {
  for (const [name, inject, refusal] of gateCases.filter(c => c[2] !== null && c[2] !== 'input_expired')) {
    const s = await setup();
    await inject(s);
    await s.sender.step();
    assert.equal(s.link.fetches.length, 0, name);
    assert.deepEqual([(await job(s)).outcome, (await job(s)).refusal], ['refused', refusal], name);
  }
  const s = await setup();
  s.gate.denied = true;
  await s.sender.step();
  assert.deepEqual([s.link.fetches.length, (await job(s)).refusal], [0, 'denied']);
});

// 발송 한 길의 revision()(두 번째 authorize)이 지난 뒤, 마지막 관문 직전에 상태를 바꾼다. 사전 관문과 revision은 바뀌기 전 상태를 본다.
function atAdmit(s: Setup, inject: () => Promise<void>): void {
  const authorize = s.gate.authorize.bind(s.gate);
  let calls = 0;
  s.gate.authorize = async (actor?: string) => { const policy = await authorize(actor); if (++calls === 2) await inject(); return policy; };
}
const conversation = (s: Setup, scope: Scope, holder: string) => s.d.query('INSERT INTO conversations(id,owner_id,scope,channel_id,created_at,active) VALUES ($1,$2,$3,$4,$5,false)',
  [s.store.scopeId(scope), holder, JSON.stringify(scope), scope.channel, s.clock.t]);

test('마지막 관문 단독: revision()까지 지난 뒤 admit 직전의 철회·대화 소유자 변경(스레드)은 Discord 쓰기 0, refused, 쪽 blocked·발송 시작 거짓', async () => {
  for (const refusal of ['denied', 'conversation'] as const) {
    const scope: Scope = { kind: 'thread', guild: 'fixture-guild', channel: `fixture-thread-${refusal}`, parent: 'fixture-chat' };
    const s = await setup({ scope });
    atAdmit(s, async () => {
      if (refusal === 'denied') await s.d.query('INSERT INTO denied_actors(actor_id,created_at) VALUES ($1,$2)', [OWNER, s.clock.t]);
      else await conversation(s, scope, 'fixture-someone');
    });
    await s.sender.step();
    assert.equal(s.gate.calls, 2, refusal);
    assert.equal(s.discord.messages.length, 0, refusal);
    assert.deepEqual([(await job(s)).outcome, (await job(s)).refusal], ['refused', refusal]);
    assert.deepEqual((await pageRows(s)).map(p => [p.state, p.dispatch_started, p.sent_digest]), [['blocked', false, null]]);
  }
});

test('마지막 관문: 관문 트랜잭션 안에서 표시 UPDATE 직전에 연결이 바뀌면 Discord 쓰기 0, 쪽 pending·발송 시작 거짓, 새 연결로 다시 보낸다', async () => {
  const s = await setup();
  let switched = false;
  const db: Database = { query: s.spy.query, transaction: (fn, deadline) => s.spy.transaction(tx => fn({ query: (sql, p) => {
    if (!switched && sql.startsWith('UPDATE front_reply_pages p SET dispatch_started')) { switched = true; s.link.reconnect(); }
    return tx.query(sql, p);
  }, transaction: tx.transaction }), deadline) };
  const sender = new FrontReplySender({ db, link: s.link, gate: s.gate, store: s.store, discord: () => s.discord, now: () => s.clock.t, log: () => {} });
  await sender.step();
  assert.equal(switched, true);
  assert.equal(s.discord.messages.length, 0);
  assert.deepEqual((await pageRows(s)).map(p => [p.state, p.dispatch_started, p.sent_digest]), [['pending', false, null]]);
  assert.deepEqual([(await job(s)).state, (await job(s)).retry_reason], ['open', 'disconnected']);
  s.clock.t += 1_000;
  await drain(s);
  assert.deepEqual([s.discord.messages.length, s.link.fetches.length, (await job(s)).outcome], [1, 2, 'posted']);
});

test('마지막 관문: 남은 lease가 전송 시한과 여유보다 짧으면 보내지 않고 쪽을 놓아, 다음 시도가 새 lease로 보낸다', async () => {
  // lease는 관문이 요구하는 여유보다 늘 길어야 한다(아니면 어떤 쪽도 보내지 못한다).
  assert.ok(ADMIT_LEASE_RESERVE_MS > DISCORD_REST_TIMEOUT_MS);
  assert.ok(REPLY_SENDER_PERIODS.leaseMs >= ADMIT_LEASE_RESERVE_MS * 2, String(REPLY_SENDER_PERIODS.leaseMs));
  const s = await setup();
  // 쪽 lease를 잡은 뒤 정책 읽기가 느려, 관문 때 남은 lease가 여유보다 1ms 짧다.
  atAdmit(s, async () => { s.clock.t += REPLY_SENDER_PERIODS.leaseMs - ADMIT_LEASE_RESERVE_MS + 1; });
  await s.sender.step();
  assert.equal(s.discord.messages.length, 0);
  assert.deepEqual((await pageRows(s)).map(p => [p.state, p.dispatch_started, p.sent_digest]), [['pending', false, null]]);
  assert.deepEqual([(await job(s)).state, (await job(s)).retry_reason], ['open', 'page_busy']);
  s.clock.t += 1_000;
  await drain(s);
  assert.deepEqual([s.discord.messages.length, (await job(s)).outcome], [1, 'posted']);
});

// ---- 쪽

const LINE = 'word '.repeat(179) + 'final';
test('쪽 수: 900자 줄 18개(B-F04 16,251바이트)는 쪽 행 18개를 차례대로 보내고 posted. 일반 글 길의 최대 쪽 수는 상한 안이다', async () => {
  assert.equal(LINE.length, 900);
  const text = Array(18).fill(LINE).join('\n');
  const bytes = b04(text);
  assert.equal(bytes.length, 16_251);
  assert.equal(messagePages(text).length, 18);
  const s = await setup({ bytes });
  await drain(s);
  assert.equal(s.discord.messages.length, 18);
  assert.deepEqual(s.discord.messages.map(m => hasMarker(m.body.content, replyMarker(s.x.job.job_id, s.discord.messages.indexOf(m)))), Array(18).fill(true));
  // 답장은 첫 쪽에만.
  assert.deepEqual(s.discord.messages.map(m => m.body.message_reference !== undefined), [true, ...Array(17).fill(false)]);
  assert.equal(s.discord.messages.map(m => m.body.content.replace(/\n-# ref:[0-9a-f]{24}$/, '')).join(''), text);
  assert.deepEqual([(await job(s)).outcome, (await job(s)).page_count], ['posted', 18]);
  assert.equal(s.link.fetches.length, 1);
  // 상수 시험: 900자 줄로 16,384바이트를 채운 글의 쪽 수 ≤ MAX_REPLY_PAGES.
  let full = LINE;
  while (b04(`${full}\n${LINE}`).length <= REPLY_MAX_BYTES) full = `${full}\n${LINE}`;
  const rest = REPLY_MAX_BYTES - b04(`${full}\n`).length;
  if (rest > 0) full = `${full}\n${'w'.repeat(rest)}`;
  assert.ok(b04(full).length <= REPLY_MAX_BYTES);
  assert.ok(messagePages(full).length <= MAX_REPLY_PAGES, String(messagePages(full).length));
});

test('쪽 수 관문: 원문 조각 쪽 나누기에서 16,384바이트 안의 글은 32쪽에 닿지 않는다(배열 최악 18쪽). [1e20,…] 3,273개(16,383바이트)는 원문 조각 10쪽으로 posted이고 조회는 그 한 번뿐이다', async () => {
  // 쪽 수 관문(front_reply_too_many_pages)은 지금 바이트 상한에서 닿는 입력이 없다. 상한을 올려 아래 상수 단언이 깨지면 관문을 끝까지 도는 시험을 다시 둔다.
  const text = `[${Array(3273).fill('1e20').join(',')}]`;
  const bytes = b04(text);
  assert.equal(bytes.length, 16_383);
  const pages = messagePages(text);
  assert.equal(pages.length, 10);
  // 쪽은 원문 조각이다. 다시 직렬화하면 1e20이 21자 숫자가 되어 41쪽이 된다.
  assert.equal(pages.some(page => page.includes('100000000000000000000')), false);
  assert.equal(pages.flatMap(page => JSON.parse(page) as number[]).length, 3273);
  const s = await setup({ bytes });
  await s.sender.step();
  s.clock.t += 120_000;
  await drain(s);
  assert.deepEqual([(await job(s)).outcome, (await job(s)).refusal, (await job(s)).page_count], ['posted', null, 10]);
  assert.equal((await pageRows(s)).length, 10);
  assert.equal(s.link.fetches.length, 1);
  assert.deepEqual(s.discord.messages.map(m => m.body.content.replace(/\n-# ref:[0-9a-f]{24}$/, '')), pages);
  // 상수 시험: 배열 길의 최악(두 항목이 한 쪽에 들지 않는 899자 항목)으로 16,384바이트를 채워도 쪽 수 ≤ MAX_REPLY_PAGES.
  const item = `"${'a'.repeat(897)}"`;
  let count = 1;
  while (b04(`[${Array(count + 1).fill(item).join(',')}]`).length <= REPLY_MAX_BYTES) count++;
  const worst = messagePages(`[${Array(count).fill(item).join(',')}]`);
  assert.deepEqual([count, worst.length], [18, 18]);
  assert.ok(worst.length <= MAX_REPLY_PAGES);
});

test('쪽: 공백으로 1,800자를 넘긴 빈 JSON 배열은 쪽이 0개라 쪽 행 0으로 refused(reply_malformed)이고 조회는 그 한 번뿐이다', async () => {
  for (const text of [`[${' '.repeat(1800)}]`, `[${'\n'.repeat(900)}${'\t'.repeat(900)}]`]) {
    assert.deepEqual(messagePages(text), []);
    const s = await setup({ bytes: b04(text) });
    await s.sender.step();
    s.clock.t += 120_000;
    await drain(s);
    assert.deepEqual([(await job(s)).outcome, (await job(s)).refusal, (await job(s)).page_count], ['refused', 'reply_malformed', null]);
    assert.equal((await pageRows(s)).length, 0);
    assert.equal(s.link.fetches.length, 1);
    assert.equal(s.discord.messages.length, 0);
  }
});

test('쪽: 항목 하나가 1,800자를 넘는 JSON 배열은 refused(front_reply_item_too_large)', async () => {
  const s = await setup({ bytes: b04(JSON.stringify(['word '.repeat(380)])) });
  await s.sender.step();
  assert.deepEqual([(await job(s)).outcome, (await job(s)).refusal], ['refused', 'front_reply_item_too_large']);
  assert.equal(s.discord.messages.length, 0);
});

test('여러 쪽: 첫 쪽 뒤 연결이 끊기고 프로세스가 다시 떠도 다시 받아 쪽 지문을 대조한 뒤 남은 쪽만 이어 보낸다', async () => {
  const text = Array(3).fill('word '.repeat(300).trim()).join('\n');
  const s = await setup({ bytes: b04(text) });
  // 첫 쪽을 보낸 뒤 연결이 끊긴 것으로 보이는 면.
  const firstOnly = new FrontReplySender({ db: s.spy, link: { replyChannel: () => {
    const channel = s.link.replyChannel();
    if (!channel) return null;
    return { ...channel, open: () => channel.open() && s.discord.messages.length < 1 };
  } }, gate: s.gate, store: s.store, discord: () => s.discord, now: () => s.clock.t, log: () => {} });
  await firstOnly.step();
  assert.equal(s.discord.messages.length, 1);
  assert.deepEqual((await pageRows(s)).map(p => p.state), ['sent', 'pending', 'pending']);
  assert.equal((await job(s)).retry_reason, 'disconnected');
  // 재시작: 새 발송기, 새 연결.
  s.link.reconnect();
  s.clock.t += 2_000;
  await drain(s, s.make());
  assert.equal(s.discord.messages.length, 3);
  assert.equal(s.link.fetches.length, 2);
  assert.deepEqual((await pageRows(s)).map(p => p.state), ['sent', 'sent', 'sent']);
  assert.equal((await job(s)).outcome, 'posted');
  assert.equal(s.discord.messages.map(m => m.body.content.replace(/\n-# ref:[0-9a-f]{24}$/, '')).join(''), text);
});

test('쪽 지문: 적힌 쪽과 다시 나눈 쪽이 다르면(쪽 수가 같아도 지문이 다르면) 보내지 않고 refused(page_mismatch), 남은 pending 쪽은 blocked', async () => {
  for (const count of [1, 2]) {
    const s = await setup();
    await s.d.query('UPDATE front_output_jobs SET page_count = $2 WHERE job_id = $1', [s.x.job.job_id, count]);
    for (let index = 0; index < count; index++) {
      await s.d.query("INSERT INTO front_reply_pages(job_id,page_index,delivery_key,page_digest,state,available_at,created_at) VALUES ($1,$2,$3,repeat('f',64),'pending',$4,$4)",
        [s.x.job.job_id, index, `olive-reply:${s.x.job.job_id}:${index}`, NOW]);
    }
    await s.sender.step();
    assert.equal(s.discord.messages.length, 0, String(count));
    assert.deepEqual([(await job(s)).outcome, (await job(s)).refusal], ['refused', 'page_mismatch'], String(count));
    assert.deepEqual((await pageRows(s)).map(p => p.state), Array(count).fill('blocked'));
  }
});

test('거절 확정 때 남은 pending 쪽은 blocked이고, 이미 보낸 쪽이 있으면 감사 낱말은 front_reply_partial', async () => {
  const text = Array(3).fill('word '.repeat(300).trim()).join('\n');
  const s = await setup({ bytes: b04(text) });
  // 첫 쪽이 나간 직후 취소가 적힌다: 둘째 쪽의 마지막 관문이 본다.
  const sender = s.make();
  let sentOnce = false;
  s.discord.beforeWire = () => { sentOnce = true; };
  const realWire = s.discord.wire.bind(s.discord);
  s.discord.wire = async (method, path, body) => {
    const result = await realWire(method, path, body);
    if (s.discord.messages.length === 1) await insertCancel(s.d, { inputJobId: s.queued.jobId, messageId: String(messages++) }, s.clock.t);
    return result;
  };
  await sender.step();
  assert.equal(sentOnce, true);
  assert.equal(s.discord.messages.length, 1);
  assert.deepEqual([(await job(s)).outcome, (await job(s)).refusal], ['refused', 'front_reply_partial']);
  assert.deepEqual((await pageRows(s)).map(p => p.state), ['sent', 'blocked', 'blocked']);
  assert.ok(s.logs.some(l => l.event === 'olive_reply_refused' && l.fields.reason === 'input_withdrawn' && l.fields.partial === true));
});

// ---- 물러남·예산·일시정지

test('물러남: 감독이 candidate_fetch에 답하지 않으면 시도 간격이 1·2·4·8·16·32·60·60초이고 미룸 사유는 fetch_unknown', async () => {
  const s = await setup();
  s.link.mode = 'silent';
  const start = s.clock.t;
  while (s.clock.t < start + 250_000) { await s.sender.step(); s.clock.t += 250; }
  const times = s.link.fetches.map(f => f.at - start);
  const gaps = times.slice(1).map((t, i) => t - times[i]!);
  assert.deepEqual(gaps.slice(0, 8).map(g => Math.round(g / 1000)), [1, 2, 4, 8, 16, 32, 60, 60]);
  const row = await job(s);
  assert.deepEqual([row.state, row.retry_reason, row.retry_count], ['open', 'fetch_unknown', 7]);
  assert.equal(row.attempts, s.link.fetches.length);
});

test('조회 예산: 조회 뒤 관문이 늘 실패해도(정책 못 읽음) 연결 하나에서 60초 동안 candidate_fetch는 32회를 넘지 않는다', async () => {
  // 물러남을 1ms로 줄여 예산만 남긴다.
  const s = await setup({ periods: { retryMinMs: 1, retryMaxMs: 1 } });
  s.gate.review = { internalMarkers: 'not-a-list' };
  const start = s.clock.t;
  while (s.clock.t < start + 60_000) { await s.sender.step(); s.clock.t += 50; }
  assert.equal(s.link.fetches.length, 32);
  assert.equal(s.discord.messages.length, 0);
  assert.ok(s.link.fetches.every(f => f.at - start < 60_000));
  assert.equal((await job(s)).retry_reason, 'fetch_budget');
  // 창이 지나면 다시 쓴다.
  s.clock.t = start + 60_001;
  await s.sender.step();
  assert.equal(s.link.fetches.length, 33);
});

test('Discord 일시정지 중에는 묻지 않고 끝 시각까지 미룬 뒤 보낸다. 재시작해도 다음 시도 시각 전에는 묻지 않는다', async () => {
  const s = await setup();
  const until = s.clock.t + 5_000;
  await s.d.query("INSERT INTO controls VALUES ('discord_global_after', to_jsonb($1::bigint))", [until]);
  await s.sender.step();
  assert.equal(s.link.fetches.length, 0);
  assert.deepEqual([(await job(s)).retry_reason, (await job(s)).next], ['discord_global_pause', String(until)]);
  const restarted = s.make();
  s.clock.t = until - 1;
  assert.equal(await restarted.step(), false);
  assert.equal(s.link.fetches.length, 0);
  s.clock.t = until;
  await drain(s, restarted);
  assert.equal(s.discord.messages.length, 1);
});

test('일시정지: 여러 쪽을 보내는 사이 다른 발송기가 채널 일시정지를 적으면 다음 쪽은 Discord 쓰기 0으로 그 시각까지 미루고(쪽 pending), 뒤에 이어 보낸다', async () => {
  const text = Array(3).fill('word '.repeat(300).trim()).join('\n');
  const s = await setup({ bytes: b04(text) });
  const until = s.clock.t + 5_000;
  const realWire = s.discord.wire.bind(s.discord);
  s.discord.wire = async (method, path, body) => {
    const result = await realWire(method, path, body);
    if (s.discord.messages.length === 1) await s.d.query('INSERT INTO controls VALUES ($1, to_jsonb($2::bigint))', ['discord_channel_after:fixture-chat', until]);
    return result;
  };
  await s.sender.step();
  assert.equal(s.discord.messages.length, 1);
  const pages = await pageRows(s);
  assert.deepEqual(pages.map(p => p.state), ['sent', 'pending', 'pending']);
  assert.deepEqual(pages.slice(1).map(p => [p.dispatch_started, p.sent_digest]), [[false, null], [false, null]]);
  assert.deepEqual([(await job(s)).retry_reason, (await job(s)).next], ['discord_global_pause', String(until)]);
  s.clock.t = until - 1;
  assert.equal(await s.sender.step(), false);
  assert.equal(s.discord.messages.length, 1);
  s.clock.t = until;
  await drain(s);
  assert.deepEqual([s.discord.messages.length, (await job(s)).outcome], [3, 'posted']);
});

test('물러남: 조회는 성공하고 그 뒤 관문(정책 표식 못 읽음)이 같은 사유로 거듭 실패하면 재시도 이력을 지우지 않아 간격이 1·2·4초로 늘고 조회 예산을 쓰지 않는다', async () => {
  const s = await setup();
  s.gate.review = { internalMarkers: 'not-a-list' };
  const start = s.clock.t;
  while (s.clock.t < start + 8_000) { await s.sender.step(); s.clock.t += 250; }
  assert.deepEqual(s.link.fetches.map(f => f.at - start), [0, 1_000, 3_000, 7_000]);
  const row = await job(s);
  assert.deepEqual([row.state, row.retry_reason, row.retry_count, row.attempts], ['open', 'gate_unreadable', 4, 4]);
  assert.equal(s.discord.messages.length, 0);
});

test('첫 READY 전(Discord 길 없음)에는 묻지 않고 미룬다. 기한이 지났는데 발송 중 쪽이 있으면 쉬지 않고 다시 고르지 않고 그 결과를 기다린다', async () => {
  const s = await setup();
  const early = new FrontReplySender({ db: s.spy, link: s.link, gate: s.gate, store: s.store, discord: () => undefined, now: () => s.clock.t, log: () => {} });
  assert.equal(await early.step(), true);
  assert.deepEqual([s.link.fetches.length, (await job(s)).retry_reason], [0, 'discord_not_ready']);
  // 다른 프로세스가 남긴 발송 중 쪽(lease 유효, 발송 시작)을 두고 기한을 넘긴다.
  const id = s.x.job.job_id;
  await s.d.query('UPDATE front_output_jobs SET page_count = 1 WHERE job_id = $1', [id]);
  await s.d.query("INSERT INTO front_reply_pages(job_id,page_index,delivery_key,page_digest,state,available_at,created_at) VALUES ($1,0,$2,repeat('f',64),'pending',$3,$3)",
    [id, `olive-reply:${id}:0`, NOW]);
  await s.d.query("UPDATE front_reply_pages SET state = 'sending', lease_token = 'other', lease_until = $2, dispatch_started = true, sent_digest = repeat('1',64) WHERE job_id = $1",
    [id, s.queued.expiresAt + 10_000]);
  s.clock.t = s.queued.expiresAt;
  assert.equal(await s.sender.step(), true);
  assert.deepEqual([(await job(s)).state, (await job(s)).retry_reason], ['open', 'page_unresolved']);
  assert.equal(await s.sender.step(), false);
  // lease가 지나면 정리 박자가 결과 모름으로 돌리고, 기한이 지났으므로 찾지 않고 거절로 닫는다.
  s.clock.t = s.queued.expiresAt + 10_000;
  await s.sender.sweep();
  assert.deepEqual([(await job(s)).outcome, (await job(s)).refusal, (await pageRows(s))[0]!.state], ['refused', 'front_reply_unresolved', 'blocked']);
  assert.equal(s.discord.messages.length, 0);
});

// ---- 결과 모름·429

test('결과 모름: 전송 뒤 응답을 잃으면 쪽 unknown, 다시 보내지 않고 묻지도 않으며, 정리 박자가 표식으로 찾아 sent → posted', async () => {
  const s = await setup();
  s.discord.next = 'lose';
  await s.sender.step();
  assert.equal(s.discord.messages.length, 1);
  assert.deepEqual((await pageRows(s)).map(p => [p.state, p.external_id]), [['unknown', null]]);
  s.clock.t += 120_000;
  await drain(s);
  assert.equal(s.discord.messages.length, 1);
  assert.equal(s.link.fetches.length, 1);
  // 감독 연결이 없어도 정리 박자는 돈다.
  s.link.conn = null;
  await s.sender.sweep();
  assert.deepEqual(s.discord.searches, [replyMarker(s.x.job.job_id, 0)]);
  assert.deepEqual((await pageRows(s)).map(p => [p.state, p.external_id]), [['sent', s.discord.messages[0]!.id]]);
  assert.equal((await job(s)).outcome, 'posted');
});

test('결과 모름: 표식으로 못 찾으면 다시 보내지 않고 검색 간격을 늘리며, 기한에 쪽 blocked·작업 refused(front_reply_unresolved)', async () => {
  const s = await setup();
  s.discord.next = 'fail';
  await s.sender.step();
  assert.equal(s.discord.messages.length, 0);
  assert.equal((await pageRows(s))[0]!.state, 'unknown');
  for (let i = 0; i < 5; i++) { s.clock.t += 60_000; await s.sender.sweep(); await drain(s); }
  assert.equal(s.discord.messages.length, 0);
  assert.equal(s.link.fetches.length, 1);
  assert.ok(s.discord.searches.length >= 3);
  const page = (await pageRows(s))[0]!;
  assert.deepEqual([page.state, page.pause_reason], ['unknown', 'marker_not_found']);
  s.clock.t = s.queued.expiresAt;
  await s.sender.sweep();
  assert.deepEqual([(await job(s)).outcome, (await job(s)).refusal], ['refused', 'front_reply_unresolved']);
  assert.equal((await pageRows(s))[0]!.state, 'blocked');
  assert.equal(s.discord.messages.length, 0);
});

test('결과 모름: 기한 직전에 응답을 잃은 쪽(메시지는 있음)은 기한 거절 전에 표식으로 한 번 찾아 sent → posted', async () => {
  const s = await setup();
  s.clock.t = s.queued.expiresAt - 200;
  s.discord.next = 'lose';
  await s.sender.step();
  assert.equal(s.discord.messages.length, 1);
  assert.deepEqual((await pageRows(s)).map(p => [p.state, p.external_id]), [['unknown', null]]);
  s.clock.t = s.queued.expiresAt + 1;
  await s.sender.sweep();
  assert.deepEqual(s.discord.searches, [replyMarker(s.x.job.job_id, 0)]);
  assert.deepEqual((await pageRows(s)).map(p => [p.state, p.external_id]), [['sent', s.discord.messages[0]!.id]]);
  assert.deepEqual([(await job(s)).state, (await job(s)).outcome, (await job(s)).refusal], ['confirmed', 'posted', null]);
});

test('결과 모름: 응답 ID를 받은 뒤 sent 쓰기가 실패하면 unknown에 ID를 적고 정리 박자가 그 ID로 확정한다', async () => {
  const s = await setup();
  const sender = new FrontReplySender({ db: { query: (sql, p) => {
    if (sql.startsWith("UPDATE front_reply_pages SET state = 'sent'")) return Promise.reject(new Error('fixture_write_failed'));
    return s.spy.query(sql, p);
  }, transaction: (fn, deadline) => s.spy.transaction(tx => fn({ query: (sql, p) => {
    if (sql.startsWith("UPDATE front_reply_pages SET state = 'sent'")) return Promise.reject(new Error('fixture_write_failed'));
    return tx.query(sql, p);
  }, transaction: tx.transaction }), deadline) }, link: s.link, gate: s.gate, store: s.store, discord: () => s.discord, now: () => s.clock.t, log: () => {} });
  await sender.step();
  assert.deepEqual((await pageRows(s)).map(p => [p.state, p.external_id]), [['unknown', s.discord.messages[0]!.id]]);
  await s.sender.sweep();
  assert.deepEqual(s.discord.searches, []);
  assert.deepEqual([(await pageRows(s))[0]!.state, (await job(s)).outcome], ['sent', 'posted']);
});

test('결과 모름: 전송 뒤 DB가 잠깐 끊겨 sending에 남으면, 감독 연결 없이도 정리 박자가 lease 뒤 unknown으로 돌리고 표식으로 확정한다', async () => {
  const s = await setup();
  let down = false;
  const flaky: Database = { query: (sql, p) => down ? Promise.reject(new Error('connection terminated')) : s.spy.query(sql, p),
    transaction: (fn, deadline) => down ? Promise.reject(new Error('connection terminated')) : s.spy.transaction(fn, deadline) };
  const realWire = s.discord.wire.bind(s.discord);
  s.discord.wire = async (method, path, body) => { const result = await realWire(method, path, body); down = true; return result; };
  const sender = new FrontReplySender({ db: flaky, link: s.link, gate: s.gate, store: s.store, discord: () => s.discord, now: () => s.clock.t, log: () => {} });
  await assert.rejects(sender.step());
  down = false;
  assert.deepEqual((await pageRows(s)).map(p => [p.state, p.dispatch_started]), [['sending', true]]);
  s.link.conn = null;
  await s.sender.sweep();
  assert.equal((await pageRows(s))[0]!.state, 'sending');
  s.clock.t += 30_000;
  await s.sender.sweep();
  await s.sender.sweep();
  assert.deepEqual([(await pageRows(s))[0]!.state, (await job(s)).outcome], ['sent', 'posted']);
  assert.equal(s.discord.messages.length, 1);
});

// 전송 뒤 DB가 끊겨 결과를 적지 못한 쪽(sending·발송 시작)을 남긴 채 입력 기한과 lease가 모두 지나고, 발송 루프가 정리 박자보다 먼저 돈다.
// wire는 Discord 쪽 결과: ok는 메시지가 생기고 응답이 오며, fail은 닿은 뒤 실패해 메시지가 없다.
async function strandedPastDeadline(s: Setup, wire: 'ok' | 'fail'): Promise<void> {
  let down = false;
  const flaky: Database = { query: (sql, p) => down ? Promise.reject(new Error('connection terminated')) : s.spy.query(sql, p),
    transaction: (fn, deadline) => down ? Promise.reject(new Error('connection terminated')) : s.spy.transaction(fn, deadline) };
  const realWire = s.discord.wire.bind(s.discord);
  s.discord.wire = async (method, path, body) => { try { return await realWire(method, path, body); } finally { down = true; } };
  s.discord.next = wire === 'fail' ? 'fail' : undefined;
  const sender = new FrontReplySender({ db: flaky, link: s.link, gate: s.gate, store: s.store, discord: () => s.discord, now: () => s.clock.t, log: () => {} });
  await assert.rejects(sender.step());
  down = false;
  s.discord.wire = realWire;
  assert.deepEqual((await pageRows(s)).map(p => [p.state, p.dispatch_started]), [['sending', true]]);
  s.clock.t = Math.max(s.queued.expiresAt, s.clock.t + REPLY_SENDER_PERIODS.leaseMs) + 1;
  assert.equal(await s.sender.step(), true);
}
async function assertStrandedFound(s: Setup): Promise<void> {
  await strandedPastDeadline(s, 'ok');
  assert.deepEqual([(await job(s)).state, (await job(s)).outcome, (await job(s)).refusal], ['confirmed', 'posted', null]);
  assert.deepEqual((await pageRows(s)).map(p => [p.state, p.external_id]), [['sent', s.discord.messages[0]!.id]]);
  assert.deepEqual(s.discord.searches, [replyMarker(s.x.job.job_id, 0)]);
  assert.deepEqual([s.discord.messages.length, s.link.fetches.length], [1, 1]);
}
async function assertStrandedMissing(s: Setup): Promise<void> {
  await strandedPastDeadline(s, 'fail');
  assert.deepEqual(s.discord.searches, [replyMarker(s.x.job.job_id, 0)]);
  assert.deepEqual([(await pageRows(s))[0]!.state, (await job(s)).outcome, (await job(s)).refusal], ['blocked', 'refused', 'front_reply_unresolved']);
  assert.deepEqual([s.discord.messages.length, s.link.fetches.length], [0, 1]);
}

test('결과 모름: 전송 뒤 결과를 적지 못해 sending에 남은 쪽은 기한·lease가 모두 지난 뒤 발송 루프가 먼저 돌아도 표식으로 한 번 찾아 sent → posted(다시 보내지 않음)', async () => {
  await assertStrandedFound(await setup());
});

test('결과 모름: 같은 꼴에서 메시지가 실제로 없으면 표식으로 한 번 찾은 뒤 쪽 blocked·작업 refused(front_reply_unresolved), Discord 쓰기 0', async () => {
  await assertStrandedMissing(await setup());
});

test('429: 발송 중 쪽은 같은 UPDATE에서 pending·발송 시작 거짓·discord_rate_limit·pause_count+1·available_at 뒤로, 같은 바이트로 다시 보낸다', async () => {
  const s = await setup();
  s.discord.next = 'rate';
  await s.sender.step();
  const [page] = await pageRows(s);
  assert.deepEqual([page!.state, page!.dispatch_started, page!.pause_reason, page!.pause_count, page!.external_id], ['pending', false, 'discord_rate_limit', 1, null]);
  assert.equal(Number(page!.available_at), s.clock.t + 2_000);
  const digest = page!.sent_digest;
  assert.match(String(digest), /^[0-9a-f]{64}$/);
  // 게시자와 같은 controls 키(채널 일시정지)를 적는다.
  assert.equal(await s.store.discordPauseUntil('fixture-chat'), s.clock.t + 2_000);
  assert.deepEqual([(await job(s)).retry_reason, (await job(s)).next], ['discord_rate_limit', String(s.clock.t + 2_000)]);
  s.clock.t += 1_000;
  assert.equal(await s.sender.step(), false);
  s.clock.t += 1_000;
  await drain(s);
  assert.equal(s.discord.messages.length, 1);
  assert.equal(sha256(s.discord.messages[0]!.bytes), digest);
  assert.deepEqual([(await pageRows(s))[0]!.sent_digest, (await job(s)).outcome], [digest, 'posted']);
});

test('429: 채널 일시정지 기록(recordRateLimit)이 실패해도 되돌림은 적혀 쪽 pending·발송 시작 거짓이고, 같은 바이트로 다시 보낸다', async () => {
  const s = await setup();
  s.discord.next = 'rate';
  const store = { discordPauseUntil: (channel?: string) => s.store.discordPauseUntil(channel), recordRateLimit: () => Promise.reject(new Error('fixture_controls_failed')),
    scopeId: (scope: Scope) => s.store.scopeId(scope), enqueue: s.store.enqueue.bind(s.store) };
  const sender = new FrontReplySender({ db: s.spy, link: s.link, gate: s.gate, store, discord: () => s.discord, now: () => s.clock.t,
    log: (event, fields = {}) => { s.logs.push({ event, fields }); } });
  await sender.step();
  const [page] = await pageRows(s);
  assert.deepEqual([page!.state, page!.dispatch_started, page!.pause_reason, page!.pause_count], ['pending', false, 'discord_rate_limit', 1]);
  assert.equal((await job(s)).retry_reason, 'discord_rate_limit');
  assert.ok(s.logs.some(l => l.event === 'olive_reply_rate_record_failed'));
  s.clock.t += 2_000;
  await drain(s);
  assert.deepEqual([s.discord.messages.length, sha256(s.discord.messages[0]!.bytes), (await job(s)).outcome], [1, page!.sent_digest, 'posted']);
});

test('Discord 거절(403)은 쪽 blocked·작업 refused(discord_rejected)', async () => {
  const s = await setup();
  s.discord.next = 'reject';
  await s.sender.step();
  assert.deepEqual([(await pageRows(s))[0]!.state, (await job(s)).refusal], ['blocked', 'discord_rejected']);
});

// ---- 크기·조립

test('크기·조립: total > 16,384면 첫 조각 뒤 더 묻지 않고 refused, unavailable은 refused, 답 없음은 미룸(거절 아님), 여러 조각은 이어 붙여 보낸다', async () => {
  const big = await setup({ bytes: b04('a'.repeat(20_000)) });
  await big.sender.step();
  assert.deepEqual([big.link.fetches.length, (await job(big)).refusal], [1, 'front_reply_too_large']);
  const gone = await setup();
  gone.link.mode = 'unavailable';
  await gone.sender.step();
  assert.equal((await job(gone)).refusal, 'candidate_unavailable');
  const silent = await setup();
  silent.link.mode = 'silent';
  await silent.sender.step();
  assert.deepEqual([(await job(silent)).state, (await job(silent)).retry_reason], ['open', 'fetch_unknown']);
  const other = await setup();
  other.link.contents.set(other.digest, b04('바뀐 내용'));
  await other.sender.step();
  assert.equal((await job(other)).refusal, 'candidate_rejected');
  const malformed = await setup({ bytes: Buffer.from('{"v":1,"text":""}') });
  await malformed.sender.step();
  assert.equal((await job(malformed)).refusal, 'reply_malformed');
  // 운영 축소에서는 늘 조각 하나지만, 여러 조각 길은 대역으로 지킨다.
  const pieces = await setup();
  pieces.link.chunk = 10;
  await drain(pieces);
  assert.deepEqual(pieces.link.fetches.map(f => f.offset), [0, 10, 20, 30]);
  assert.equal(pieces.discord.messages[0]!.body.content.startsWith(VECTOR_TEXT), true);
});

test('공개 검사: 긴 JSON 배열에 이스케이프로 숨긴 이메일은 쪽(원문 조각)에서도 풀리지 않고 표식은 꼬리 꼴이라, Discord에 쓰인 바이트를 풀어도 이메일 0이고 글자는 매개변수·기록에 0', async () => {
  // 글자 그대로의 역슬래시-u 이스케이프. 쪽 나누기나 표식 붙이기가 다시 직렬화하면 @가 된다(게시자의 markedContent가 그렇게 싣는다).
  const text = `["mail-QZ9\\u0040example.com",${Array(10).fill(`"${'word '.repeat(40).trim()}"`).join(',')}]`;
  assert.equal(text.includes('@'), false);
  assert.ok(text.length > 1_800);
  const pages = messagePages(text);
  assert.ok(pages.length > 1);
  assert.ok(pages[0]!.includes('mail-QZ9\\u0040example.com'));
  const policy = await new FakeGate().authorize();
  assert.equal(freeTextRisk(text, policy), null);
  assert.deepEqual(pages.map(page => freeTextRisk(page, policy)), pages.map(() => null));
  const s = await setup({ bytes: b04(text) });
  await s.sender.step();
  assert.deepEqual([(await job(s)).outcome, (await job(s)).page_count, s.discord.messages.length], ['posted', pages.length, pages.length]);
  // Discord가 받은 바이트를 Discord처럼 풀어 실린 본문을 본다. 쪽 + 꼬리 표식 그대로이고, 게시자의 게시 직전 대조(newMetadata)로도 새 꼴 0이다.
  const shown = s.discord.messages.map(m => (JSON.parse(m.bytes) as { content: string }).content);
  assert.deepEqual(shown.map(content => content.replace(/\n-# ref:[0-9a-f]{24}$/, '')), pages);
  assert.deepEqual(shown.map((content, i) => newMetadata(pages[i]!, content)), pages.map(() => false));
  assert.deepEqual(shown.map(content => freeTextRisk(content, policy)), pages.map(() => null));
  assert.ok(shown[0]!.includes('mail-QZ9\\u0040example.com'));
  assert.equal(s.discord.messages.some(m => m.bytes.includes('@')), false);
  const leaked = JSON.stringify([s.params, s.logs]);
  for (const needle of ['mail-QZ9', 'example.com']) assert.equal(leaked.includes(needle), false, needle);
});

test('공개 검사: 글 전체가 대화 답 기준에 걸리면 refused(public_check), Discord 쓰기 0', async () => {
  const s = await setup({ bytes: b04('관리자 메일은 someone@example.com 입니다') });
  await s.sender.step();
  assert.deepEqual([(await job(s)).refusal, s.discord.messages.length], ['public_check', 0]);
});

// ---- 거절 안내

const SECRET_NOTICE = '답에 비밀로 보이는 값이 섞여 있어 그대로 보내지 않았어요. 값을 빼고 다시 물어봐 주세요.';
const UNDELIVERED_NOTICE = '답을 만들었지만 보내지 못했어요. 한 번 더 말해 주세요.';
const PARTIAL_NOTICE = '답의 뒷부분을 보내지 못했어요. 한 번 더 말해 주세요.';
const RISKY = b04('관리자 메일은 someone@example.com 입니다');
const LONG = b04(Array(3).fill('word '.repeat(300).trim()).join('\n'));
const notices = async (s: Setup) => (await s.d.query<{ key: string; state: string; content: string }>("SELECT idempotency_key AS key, state, payload->>'content' AS content"
  + ' FROM outbox ORDER BY created_at, idempotency_key')).rows;
const publisherOf = (s: Setup) => new DiscordPublisher(new Store(s.d, () => s.clock.t), s.gate as unknown as PolicyGate, s.discord as unknown as DiscordRest, () => {});
// 게시 루프를 보낼 글이 없을 때까지 돌린다.
async function publish(s: Setup, publisher = publisherOf(s)): Promise<void> { for (let i = 0; i < 16 && await publisher.deliver(); i++) { /* 한 바퀴씩 */ } }
const shownNotices = (s: Setup) => s.discord.messages.map(m => m.body.content.replace(/\n-# ref:[0-9a-f]{24}$/, '')).filter(text => [SECRET_NOTICE, UNDELIVERED_NOTICE, PARTIAL_NOTICE].includes(text));
// 같은 입력에 감독이 낸 다른 답.
async function another(s: Setup, bytes: Buffer, execution = 3, purpose: 'answer' | 'start' = 'answer'): Promise<Setup> {
  const digest = sha256(bytes);
  s.link.contents.set(digest, bytes);
  let x = replyEffect(s.queued.jobId, digest, execution, purpose);
  // 기한이 같은 답은 정리 박자가 job_id 차례로 닫는다. 늘 앞 답이 먼저 닫히게 한다.
  while (x.job.job_id <= s.x.job.job_id) x = replyEffect(s.queued.jobId, digest, execution, purpose);
  await s.ledger.receive(x.job, x.body);
  return { ...s, x };
}
const stopTo = async (s: Setup, phase: 'stop_prepared' | 'stopped' | 'release_prepared' | 'released') => {
  const store = new Store(s.d, () => s.clock.t);
  await prepareStop(store, 'fixture_admin');
  if (phase === 'stop_prepared') return;
  await commitStop(store, 1, 'fixture_admin');
  if (phase === 'stopped') return;
  await prepareRelease(store, 1, 'fixture_admin');
  if (phase === 'released') await commitRelease(store, 1, 'fixture_admin');
};

test('거절 안내: public_check로 버린 답은 답이 갔을 자리(채널·스레드, 원래 메시지 답장)에 고정 글 하나를 내고, 막힌 글·걸린 값·사유 코드는 outbox와 Discord에 없다', async () => {
  for (const scope of [CHAT, { kind: 'thread', guild: 'fixture-guild', channel: 'fixture-thread', parent: 'fixture-chat' }] as Scope[]) {
    const s = await setup({ bytes: RISKY, scope });
    await drain(s);
    assert.equal(s.discord.messages.length, 0);
    await publish(s);
    assert.equal(s.discord.messages.length, 1);
    const sent = s.discord.messages[0]!;
    assert.equal(sent.channel, scope.channel);
    assert.equal(sent.body.content.replace(/\n-# ref:[0-9a-f]{24}$/, ''), SECRET_NOTICE);
    assert.deepEqual(sent.body.message_reference, { message_id: s.queued.messageId, fail_if_not_exists: false });
    assert.deepEqual(sent.body.allowed_mentions, { parse: [], replied_user: false });
    const stored = JSON.stringify((await s.d.query('SELECT row_to_json(o)::text AS r FROM outbox o')).rows);
    for (const needle of ['someone', 'example.com', 'public_check', 'metadata_sensitive']) {
      assert.equal(stored.includes(needle), false, needle);
      assert.equal(sent.bytes.includes(needle), false, needle);
    }
    // 뒤에 다시 돌아도 하나다.
    s.clock.t += 60_000;
    await drain(s);
    await s.sender.sweep();
    await publish(s);
    assert.equal(s.discord.messages.length, 1);
  }
});

test('거절 안내: 사유마다 낼 글과 내지 않는 사유(취소·정지·권한·감독 거절)', async () => {
  const withdraw = async (s: Setup) => { await insertCancel(s.d, { inputJobId: s.queued.jobId, messageId: String(messages++) }, s.clock.t); };
  const cases: [string, Parameters<typeof setup>[0], (s: Setup) => void | Promise<void>, string, string | null][] = [
    ['너무 큼', { bytes: b04('a'.repeat(20_000)) }, () => {}, 'front_reply_too_large', UNDELIVERED_NOTICE],
    ['꼴 틀림', { bytes: Buffer.from('{"v":1,"text":""}') }, () => {}, 'reply_malformed', UNDELIVERED_NOTICE],
    ['내용 없음', {}, s => { s.link.mode = 'unavailable'; }, 'candidate_unavailable', UNDELIVERED_NOTICE],
    ['Discord 거절', {}, s => { s.discord.next = 'reject'; }, 'discord_rejected', UNDELIVERED_NOTICE],
    ['실행 세대', {}, async s => { await raiseExecutionGeneration(s.d, 4, s.clock.t); }, 'generation_mismatch', UNDELIVERED_NOTICE],
    ['정지·풀기 뒤의 옛 답', {}, s => stopTo(s, 'released'), 'generation_mismatch', UNDELIVERED_NOTICE],
    ['기한', {}, s => { s.clock.t = s.queued.expiresAt; }, 'input_expired', UNDELIVERED_NOTICE],
    ['취소', {}, withdraw, 'input_withdrawn', null],
    ['정지', {}, s => stopTo(s, 'stopped'), 'intake_closed', null],
    ['권한 없음', {}, s => { s.gate.denied = true; }, 'denied', null],
    ['감독이 거절한 입력', { outcome: null }, async s => { await settleJob(s.d, 'front_input_jobs', s.queued.jobId, 'refused', s.clock.t); }, 'input_refused', null],
    // 거절 사유가 취소가 아니어도, 거절을 적는 때 취소가 적혀 있으면 내지 않는다.
    ['막힌 답 + 취소', { bytes: RISKY }, s => { s.link.afterFetch = () => withdraw(s); }, 'public_check', null],
  ];
  for (const [name, options, inject, refusal, text] of cases) {
    const s = await setup(options);
    await inject(s);
    await drain(s);
    assert.equal((await job(s)).refusal, refusal, name);
    assert.deepEqual((await notices(s)).map(n => [n.key, n.content]), text === null ? [] : [[`front-refused:${s.queued.messageId}`, text]], name);
  }
  // 시험이 직접 만들지 못하는 사유까지 고정한다.
  assert.deepEqual(Object.entries(REPLY_NOTICES).filter(([, notice]) => notice === null).map(([code]) => code).sort(),
    ['conversation', 'denied', 'front_reply_unresolved', 'input_refused', 'input_withdrawn', 'intake_closed', 'unknown_input']);
  assert.deepEqual(Object.entries(REPLY_NOTICES).filter(([, notice]) => notice === 'secret').map(([code]) => code), ['public_check']);
  const policy = await new FakeGate().authorize();
  for (const text of Object.values(REPLY_NOTICE_TEXT)) assert.equal(freeTextRisk(text, policy), null, text);
});

test('거절 안내: 앞쪽만 나간 답은 뒷부분을 못 보냈다고 말하고, 나갔는지 모르는 쪽이 있으면 내지 않는다', async () => {
  const cut = async (options: { next?: 'reject' | 'lose' }) => {
    const s = await setup({ bytes: LONG });
    const wire = s.discord.wire.bind(s.discord);
    s.discord.wire = async (method, path, body) => {
      if (s.discord.messages.length === 1) s.discord.next = options.next;
      return wire(method, path, body);
    };
    await s.sender.step();
    return s;
  };
  const partial = await cut({ next: 'reject' });
  assert.deepEqual([(await job(partial)).refusal, (await notices(partial)).map(n => n.content)], ['front_reply_partial', [PARTIAL_NOTICE]]);
  // 둘째 쪽의 결과를 모르는 채 실행 세대가 바뀌어 거절된다.
  const unknown = await cut({ next: 'lose' });
  assert.deepEqual((await pageRows(unknown)).map(p => p.state), ['sent', 'unknown', 'pending']);
  await raiseExecutionGeneration(unknown.d, 4, unknown.clock.t);
  unknown.clock.t += 60_000;
  await drain(unknown);
  assert.deepEqual([(await job(unknown)).refusal, await notices(unknown)], ['front_reply_partial', []]);
  // 기한까지 결과를 모르는 쪽(front_reply_unresolved).
  const lost = await setup();
  lost.discord.next = 'fail';
  await lost.sender.step();
  lost.clock.t = lost.queued.expiresAt;
  await lost.sender.sweep();
  assert.deepEqual([(await job(lost)).refusal, await notices(lost)], ['front_reply_unresolved', []]);
  // 기한에 앞쪽만 나가 있던 답은 정리 박자가 닫아도 안내가 나간다.
  const late = await setup({ bytes: LONG });
  const wire = late.discord.wire.bind(late.discord);
  late.discord.wire = async (method, path, body) => { const sent = await wire(method, path, body); late.link.conn = null; return sent; };
  await late.sender.step();
  late.clock.t = late.queued.expiresAt;
  await late.sender.sweep();
  assert.deepEqual([(await job(late)).refusal, (await notices(late)).map(n => n.content)], ['front_reply_partial', [PARTIAL_NOTICE]]);
});

test('거절 안내는 입력마다 한 번: 재시작, 같은 답의 다시 내기, 같은 입력의 둘째 답이 거절돼도 하나이고, 이미 게시된 답이 있으면 없다. 열린 다른 답이 있으면 그 답의 끝을 기다린다', async () => {
  const s = await setup({ bytes: RISKY });
  await drain(s);
  await publish(s);
  assert.deepEqual(await s.ledger.receive(s.x.job, s.x.body), { state: 'confirmed', result: { outcome: 'refused' } });
  await drain(s, s.make());
  const second = await another(s, b04('둘째 답도 other@example.com'));
  await drain(second, s.make());
  assert.equal((await job(second)).refusal, 'public_check');
  await publish(s);
  assert.deepEqual([shownNotices(s), (await notices(s)).length], [[SECRET_NOTICE], 1]);

  const posted = await setup();
  await drain(posted);
  const after = await another(posted, RISKY);
  await drain(after);
  assert.deepEqual([(await job(after)).refusal, await notices(posted)], ['public_check', []]);

  // 막힌 답을 다루는 동안 열린 둘째 답이 있다: 나가면 안내가 없고, 그 답도 막히면 그때 하나다.
  for (const [bytes, expected] of [[VECTOR, []], [b04('둘째도 other@example.com'), [SECRET_NOTICE]]] as [Buffer, string[]][]) {
    const first = await setup({ bytes: RISKY });
    first.clock.t += 1;
    const open = await another(first, bytes);
    await first.sender.step();
    assert.deepEqual([(await job(first)).refusal, (await job(open)).state, await notices(first)], ['public_check', 'open', []]);
    await drain(first);
    assert.deepEqual((await notices(first)).map(n => n.content), expected);
  }
});

test('시작 글(purpose start)은 답과 똑같이 나가고 감독에 posted로 답한다. 비밀·취소·만료·세대·권한으로 막히는 것도 같다', async () => {
  const s = await setup({ purpose: 'start' });
  const same = await setup();
  for (const one of [s, same]) await drain(one);
  const seen = (one: Setup) => one.discord.messages.map(m => ({ ...m.body, content: m.body.content.replace(/\n-# ref:[0-9a-f]{24}$/, ''), nonce: null, message_reference: { ...m.body.message_reference, message_id: null } }));
  assert.deepEqual([(await job(s)).outcome, seen(s)], ['posted', seen(same)]);
  assert.equal(s.discord.messages[0]!.body.message_reference?.message_id, s.queued.messageId);
  assert.deepEqual(await s.ledger.lookup(s.x.job), { state: 'confirmed', result: { outcome: 'posted' } });
  const blocks: [string, (one: Setup) => unknown, Buffer?][] = [
    ['public_check', () => {}, RISKY],
    ['input_withdrawn', one => insertCancel(one.d, { inputJobId: one.queued.jobId, messageId: '7777' }, NOW)],
    ['input_expired', one => { one.clock.t = one.queued.expiresAt; }],
    ['generation_mismatch', one => raiseExecutionGeneration(one.d, 4, NOW)],
    ['denied', one => one.d.query('INSERT INTO denied_actors(actor_id, created_at) VALUES ($1, $2)', [OWNER, NOW])],
  ];
  for (const [refusal, arrange, bytes] of blocks) {
    const blocked = await setup({ purpose: 'start', bytes });
    await arrange(blocked);
    await drain(blocked);
    assert.deepEqual([(await job(blocked)).refusal, blocked.discord.messages.length], [refusal, 0], refusal);
  }
});

test('거절 안내와 같은 입력의 시작 글: 시작 글이 나갔거나 열려 있어도 막힌 답의 안내를 내고, 답이 나갔으면 막힌 시작 글의 안내는 내지 않는다', async () => {
  const s = await setup({ purpose: 'start' });
  await drain(s);
  const answer = await another(s, RISKY);
  await drain(answer);
  assert.deepEqual([(await job(answer)).refusal, (await notices(s)).map(n => n.content)], ['public_check', [SECRET_NOTICE]]);

  const first = await setup({ bytes: RISKY });
  first.clock.t += 1;
  const open = await another(first, VECTOR, 3, 'start');
  await first.sender.step();
  assert.deepEqual([(await job(open)).state, (await notices(first)).map(n => n.content)], ['open', [SECRET_NOTICE]]);

  const posted = await setup();
  await drain(posted);
  const late = await another(posted, RISKY, 3, 'start');
  await drain(late);
  assert.deepEqual([(await job(late)).refusal, await notices(posted)], ['public_check', []]);
});

// 한 입력의 열린 답 글을 상한까지 채운다. 안내는 열린 답(answer)이 있으면 그 끝을 기다리므로 기본은 시작 글이다.
async function fill(s: Setup, inputJobId: string, purpose: 'answer' | 'start' = 'start'): Promise<void> {
  for (let i = 0; i < MAX_OPEN_REPLIES; i++) {
    const filler = replyEffect(inputJobId, s.digest, 3, purpose);
    assert.deepEqual(await s.ledger.receive(filler.job, filler.body), { state: 'pending' });
  }
}
const nothing = async () => {};
const LIMIT_CASES: [string, 'start' | 'answer', 'start' | 'answer', (s: Setup) => Promise<unknown>, (s: Setup) => Promise<unknown>, string[]][] = [
  ['시작 글이 나감', 'start', 'start', nothing, nothing, [UNDELIVERED_NOTICE]],
  ['answer만 나감', 'answer', 'start', nothing, nothing, []],
  ['시작 글이 나갔고 다른 답이 열려 있음', 'start', 'answer', nothing, nothing, []],
  ['시작 글과 답이 나감', 'start', 'start', async s => drain(await another(s, b04('원인은 메모리 부족이에요.'))), nothing, []],
  ['시작 글 뒤 취소', 'start', 'start', nothing, s => insertCancel(s.d, { inputJobId: s.queued.jobId, messageId: '7777' }, NOW), []],
];
// 사례마다 빈 DB를 쓴다: 앞 사례의 열린 답이 남아 있으면 발송기가 그것부터 보낸다.
async function noticeAtLimit([name, purpose, filler, before, after, expected]: typeof LIMIT_CASES[number], database?: Database): Promise<void> {
  const s = await setup({ purpose, database });
  await drain(s);
  await before(s);
  await fill(s, s.queued.jobId, filler);
  await after(s);
  // 시작 글의 거절은 답이 막힌 것이 아니다. 같은 답의 재전달과 다음 답에도 안내는 하나다.
  const start = replyEffect(s.queued.jobId, s.digest, 3, 'start');
  await s.ledger.receive(start.job, start.body);
  assert.deepEqual(await notices(s), [], name);
  const [late, next] = [replyEffect(s.queued.jobId, s.digest), replyEffect(s.queued.jobId, s.digest)];
  for (const x of [late, late, next]) assert.deepEqual(await s.ledger.receive(x.job, x.body), { state: 'confirmed', result: { outcome: 'refused' } }, name);
  assert.equal((await job({ ...s, x: late })).refusal, name === '시작 글 뒤 취소' ? 'input_withdrawn' : 'open_limit', name);
  // 아무 글도 나가지 않은 부탁의 답은 안내 없이 거절만 한다.
  const quiet = await input(s.d);
  await fill(s, quiet.jobId);
  const silent = replyEffect(quiet.jobId, s.digest);
  assert.deepEqual(await s.ledger.receive(silent.job, silent.body), { state: 'confirmed', result: { outcome: 'refused' } }, name);
  assert.deepEqual((await notices(s)).map(n => [n.key, n.content]), expected.map(text => [`front-refused:${s.queued.messageId}`, text]), name);
}
test('한 부탁의 열린 답 글이 상한이라 받자마자 거절한 답: 시작 글이 나간 부탁이면 안내를 한 번 내고, 시작 글이 없거나 취소했거나 다른 답이 열려 있거나 나갔으면 내지 않는다', async () => { for (const one of LIMIT_CASES) await noticeAtLimit(one); });

// 여러 말의 답 200개가 밀린 뒤에 온 새 말의 답까지, 조회 예산만큼씩 받은 차례대로 나간다.
async function backlog(database?: Database): Promise<void> {
  const s = await setup({ database });
  const expected = [s.queued.messageId];
  const inputs = [];
  for (let i = 0; i < 25; i++) inputs.push(await input(s.d));
  const receive = async (to: InputJob) => {
    s.clock.t += 1;
    const x = replyEffect(to.jobId, s.digest);
    assert.deepEqual(await s.ledger.receive(x.job, x.body), { state: 'pending' });
    expected.push(to.messageId);
  };
  for (let i = 0; i < 200; i++) await receive(inputs[i % inputs.length]!);
  await receive(await input(s.d));
  let windows = 0;
  for (; s.discord.messages.length < expected.length && windows < 20; windows++) {
    for (let i = 0; i < 1_000 && await s.sender.step(); i++) { /* 예산을 다 쓰면 남은 답을 모두 미루고 멈춘다 */ }
    s.clock.t += REPLY_SENDER_PERIODS.fetchWindowMs;
  }
  assert.deepEqual(s.discord.messages.map(m => m.body.message_reference?.message_id), expected);
  assert.equal(windows, Math.ceil(expected.length / REPLY_SENDER_PERIODS.fetchBudget));
  assert.equal(s.link.fetches.length, expected.length);
  assert.deepEqual((await s.d.query("SELECT state, outcome, count(*)::int AS n FROM front_output_jobs GROUP BY 1, 2")).rows, [{ state: 'confirmed', outcome: 'posted', n: expected.length }]);
}
test('밀린 답 200개: 조회 예산만큼씩 받은 차례대로 모두 나가고, 맨 뒤에 온 다른 말의 답도 거절되지 않는다', () => backlog());

test('열린 답 글이 상한이라 거절한 답의 안내를 넣지 못하면 거절도 적지 않아, 다시 온 같은 답이 거절과 안내를 함께 남긴다', async () => {
  const s = await setup({ purpose: 'start' });
  await drain(s);
  await fill(s, s.queued.jobId);
  const late = replyEffect(s.queued.jobId, s.digest);
  const failing = new FrontReplies({ db: s.d, now: () => s.clock.t, log: () => {}, noticeLimit: async () => { throw new Error('fixture_died'); } });
  await assert.rejects(failing.receive(late.job, late.body), /fixture_died/);
  assert.deepEqual([await s.ledger.lookup(late.job), await notices(s)], [{ state: 'unknown' }, []]);
  await s.ledger.receive(late.job, late.body);
  assert.deepEqual([(await job({ ...s, x: late })).refusal, (await notices(s)).length], ['open_limit', 1]);
});

test('거절 안내와 같은 입력의 다른 답: 그 답이 나갔는지 모르거나 다 보이면 내지 않고, 앞쪽만 보이면 보내지 못했다는 말 대신 뒷부분을 못 보냈다고 한다', async () => {
  // 첫 답의 결과를 모르는 채 두 답의 기한이 지나, 첫 답이 front_reply_unresolved로 닫힌 뒤 둘째 답이 거절된다.
  const lost = await setup();
  lost.discord.next = 'fail';
  await lost.sender.step();
  const afterLost = await another(lost, b04('둘째 답'));
  lost.clock.t = lost.queued.expiresAt;
  // 채널 일시정지 중이면 표식으로 찾지 못한 채 닫힌다.
  await lost.store.recordRateLimit(new RateLimited(60_000, false, 'fixture'), CHAT.channel);
  await lost.sender.sweep();
  assert.deepEqual([(await job(lost)).refusal, (await pageRows(lost)).map(p => p.state), (await job(afterLost)).refusal, await notices(lost)],
    ['front_reply_unresolved', ['blocked'], 'input_expired', []]);

  // 결과 모름 쪽을 둔 채 다른 사유로 거절된 첫 답. 그 쪽을 나중에 표식으로 찾으면 답은 거절로 남아도 글은 다 보인다.
  for (const found of [false, true]) {
    const first = await setup();
    first.discord.next = 'lose';
    await first.sender.step();
    await raiseExecutionGeneration(first.d, 4, first.clock.t);
    first.clock.t += 60_000;
    await drain(first);
    if (found) await first.sender.sweep();
    assert.deepEqual([(await job(first)).refusal, (await pageRows(first)).map(p => p.state)], ['generation_mismatch', [found ? 'sent' : 'unknown']]);
    const second = await another(first, b04('둘째 답'));
    await drain(second);
    assert.deepEqual([(await job(second)).refusal, await notices(first)], ['generation_mismatch', []], String(found));
  }

  // 첫 답의 결과 모름 쪽을 기한 뒤 정리 박자가 blocked로 닫는 동안, 둘째 답은 발송 중이라 열려 있다가 거절된다.
  const closed = await setup();
  closed.discord.next = 'fail';
  await closed.sender.step();
  await raiseExecutionGeneration(closed.d, 4, closed.clock.t);
  closed.clock.t += 60_000;
  await drain(closed);
  await closed.sender.sweep();
  const sending = await another(closed, b04('둘째 답'), 4);
  closed.clock.t = closed.queued.expiresAt - 1_000;
  const send = closed.discord.wire.bind(closed.discord);
  closed.discord.wire = async (method, path, body) => {
    closed.clock.t = closed.queued.expiresAt;
    await closed.sender.sweep();
    closed.discord.next = 'reject';
    return send(method, path, body);
  };
  await closed.sender.step();
  assert.deepEqual([(await job(closed)).refusal, (await pageRows(closed)).map(p => p.state), (await job(sending)).refusal, await notices(closed)],
    ['generation_mismatch', ['blocked'], 'discord_rejected', []]);

  // 첫 답은 앞쪽만 나갔고, 그때 열려 있던 둘째 답이 이어서 거절된다.
  for (const [bytes, refusal, text] of [[Buffer.from('{"v":1,"text":""}'), 'reply_malformed', PARTIAL_NOTICE], [RISKY, 'public_check', SECRET_NOTICE]] as const) {
    const first = await setup({ bytes: LONG });
    const wire = first.discord.wire.bind(first.discord);
    first.discord.wire = async (method, path, body) => {
      if (first.discord.messages.length === 1) first.discord.next = 'reject';
      return wire(method, path, body);
    };
    first.clock.t += 1;
    const second = await another(first, bytes);
    await first.sender.step();
    assert.deepEqual([(await job(first)).refusal, (await job(second)).state, await notices(first)], ['front_reply_partial', 'open', []]);
    await drain(first);
    assert.deepEqual([(await job(second)).refusal, (await notices(first)).map(n => n.content)], [refusal, [text]]);
  }
});

test('거절 안내와 정지: 넣은 뒤 보내기 전에 정지하면(정지 준비~풀기 준비) Discord 쓰기 0·blocked로 끝나고 풀어도 나가지 않는다. 판정은 intakeOpen과 같고 다른 현관 글은 막지 않는다', async () => {
  for (const phase of [null, 'stop_prepared', 'stopped', 'release_prepared', 'released'] as const) {
    const s = await setup({ bytes: RISKY });
    await drain(s);
    assert.equal((await notices(s)).length, 1);
    if (phase) await stopTo(s, phase);
    const open = intakeOpen(await readStopLedger(s.d));
    await s.store.enqueue({ key: 'front:fixture-stopped', actor: OWNER, scope: CHAT, revision: 'fixture-v1',
      payload: { kind: 'message', channel: CHAT.channel, content: '정지 안내', classification: 'safe_summary' } });
    await publish(s);
    assert.deepEqual(shownNotices(s), open ? [SECRET_NOTICE] : [], String(phase));
    assert.equal(s.discord.messages.length, open ? 2 : 1, String(phase));
    assert.equal((await notices(s)).find(n => n.key.startsWith('front-refused:'))!.state, open ? 'sent' : 'blocked', String(phase));
    if (phase !== 'stopped') continue;
    await prepareRelease(new Store(s.d, () => s.clock.t), 1, 'fixture_admin');
    await commitRelease(new Store(s.d, () => s.clock.t), 1, 'fixture_admin');
    await publish(s);
    assert.deepEqual(shownNotices(s), []);
  }
});

test('거절 안내와 죽는 자리: 거절 커밋 앞이면 거절도 안내도 없이 다시 해서 하나, 커밋 뒤 발송 앞이면 새 프로세스가 하나, 발송 뒤 결과 쓰기 앞이면 다시 보내지 않고 표식으로 확정한다', async () => {
  // 거절과 안내는 한 트랜잭션이다: 안내 행을 넣은 뒤 커밋 전에 죽으면 둘 다 없다.
  const s = await setup({ bytes: RISKY });
  let died = false;
  const dying: Database = { query: s.spy.query, transaction: (fn, deadline) => s.spy.transaction(async tx => {
    const result = await fn(tx);
    if (!died && (await tx.query("SELECT 1 FROM outbox WHERE idempotency_key LIKE 'front-refused:%'")).rows.length) { died = true; throw new Error('fixture_died'); }
    return result;
  }, deadline) };
  await assert.rejects(new FrontReplySender({ db: dying, link: s.link, gate: s.gate, store: s.store, discord: () => s.discord, now: () => s.clock.t, log: () => {} }).step(), /fixture_died/);
  assert.equal(died, true);
  assert.deepEqual([(await job(s)).state, await notices(s)], ['open', []]);
  await drain(s, s.make());
  assert.deepEqual([(await job(s)).refusal, (await notices(s)).map(n => n.state)], ['public_check', ['pending']]);
  // 커밋 뒤 발송 앞: 새 게시자가 남은 행을 보낸다.
  await publish(s);
  assert.deepEqual(shownNotices(s), [SECRET_NOTICE]);

  // 발송 뒤 결과 쓰기 앞: Discord에는 글이 있고 응답만 잃었다.
  const lost = await setup({ bytes: RISKY });
  await drain(lost);
  lost.discord.next = 'lose';
  await publish(lost);
  assert.equal((await notices(lost))[0]!.state, 'unknown');
  await publish(lost);
  await publisherOf(lost).reconcile();
  assert.deepEqual([(await notices(lost))[0]!.state, shownNotices(lost)], ['sent', [SECRET_NOTICE]]);

  // 닿은 뒤 실패(글 없음)와 Discord 거절은 되풀이하지 않는다.
  for (const [next, state] of [['fail', 'unknown'], ['reject', 'blocked']] as const) {
    const failed = await setup({ bytes: RISKY });
    await drain(failed);
    failed.discord.next = next;
    await publish(failed);
    failed.clock.t += 600_000;
    await drain(failed);
    await failed.sender.sweep();
    await publisherOf(failed).reconcile();
    await publish(failed);
    assert.deepEqual([(await notices(failed)).map(n => n.state), failed.discord.messages.length], [[state], 0], next);
  }
});

// ---- 지표

// 지표 본문을 계열마다의 값으로 읽는다. 같은 계열이 둘이면 실패한다.
async function replyMetrics(s: Setup, sources: Parameters<typeof frontReplyMetrics>[2] = { sender: s.sender, ledger: s.ledger }): Promise<Map<string, number>> {
  const series = new Map<string, number>();
  for (const line of (await frontReplyMetrics(s.d, s.clock.t, sources)).trimEnd().split('\n')) {
    const m = line.match(/^(homelab_bot_front_repl[a-z_]+(?:\{[a-z]+="[a-z_]+"(?:,[a-z]+="[a-z_]+")*\})?) ([0-9.]+)$/);
    assert.ok(m, line);
    assert.equal(series.has(m[1]!), false, line);
    series.set(m[1]!, Number(m[2]));
  }
  return series;
}
// 열린 답의 상태마다의 수, 가장 오래 기다린 나이, 0이 아닌 끝난 답의 수.
async function replyView(s: Setup) {
  const m = await replyMetrics(s);
  const results = [...m].flatMap(([key, n]) => { const label = key.match(/^homelab_bot_front_reply_results_total\{result="([a-z]+)",reason="([a-z_]+)"\}$/); return label && n ? [[`${label[1]}/${label[2]}`, n]] : []; });
  return { open: ['pending', 'deferred', 'sending', 'unknown'].map(state => m.get(`homelab_bot_front_replies{state="${state}"}`)),
    oldest: m.get('homelab_bot_front_reply_oldest_seconds'), results: Object.fromEntries(results) as Record<string, number> };
}
// 답 하나가 접수 → 미룸 → 보내는 중 → 결과 모름 → 확정으로 가고, 다음 답은 감독이 내용을 잃어 거절되고, 그다음은 받자마자 거절된다.
async function replyMetricWalk(database?: Database): Promise<void> {
  const s = await setup({ database });
  // 답 글이 아닌 출력은 열려 있어도, 거절돼도 세지 않는다.
  const publisher = new FrontReplies({ db: s.d, now: () => s.clock.t, log: () => {}, publish: true });
  const publication = { ...replyEffect(s.queued.jobId, s.digest).body, purpose: undefined, kind: 'pull_request', run_id: randomUUID() };
  assert.deepEqual(await publisher.receive({ job_id: publication.job_id, action: 'publication_candidate', request_digest: 'b'.repeat(64) }, publication), { state: 'pending' });
  const card = replyEffect(s.queued.jobId, s.digest);
  assert.deepEqual(await s.ledger.receive({ ...card.job, action: 'approval_card_request' }, card.body), { state: 'confirmed', result: { outcome: 'refused' } });

  assert.deepEqual(await replyView(s), { open: [1, 0, 0, 0], oldest: 0, results: {} });
  s.link.mode = 'silent';
  await s.sender.step();
  assert.deepEqual(await replyView(s), { open: [0, 1, 0, 0], oldest: 0, results: {} });
  s.clock.t += 5_000;
  assert.deepEqual(await replyView(s), { open: [1, 0, 0, 0], oldest: 5, results: {} });

  s.link.mode = 'answer';
  s.discord.next = 'lose';
  const wire = s.discord.wire.bind(s.discord);
  let during: Awaited<ReturnType<typeof replyView>> | undefined;
  s.discord.wire = async (method, path, body) => { during ??= await replyView(s); return wire(method, path, body); };
  await s.sender.step();
  assert.deepEqual(during, { open: [0, 0, 1, 0], oldest: 5, results: {} });
  // 결과 모름 쪽이 있는 답은 다음 시도도 앞날로 미뤄진다. 그래도 미룸이 아니라 결과 모름이다.
  assert.equal(Number((await job(s)).next) > s.clock.t, true);
  assert.deepEqual(await replyView(s), { open: [0, 0, 0, 1], oldest: 5, results: {} });
  await s.sender.sweep();
  assert.deepEqual(await replyView(s), { open: [0, 0, 0, 0], oldest: 0, results: { 'posted/none': 1 } });

  const lost = await another(s, b04('둘째 답'));
  s.link.mode = 'unavailable';
  await s.sender.step();
  assert.equal((await job(lost)).refusal, 'candidate_unavailable');
  assert.deepEqual(await replyView(s), { open: [0, 0, 0, 0], oldest: 0, results: { 'posted/none': 1, 'refused/candidate_unavailable': 1 } });

  // 같은 답을 다시 받아도 한 번이다.
  const stray = replyEffect(randomUUID(), s.digest);
  for (let i = 0; i < 2; i++) assert.deepEqual(await s.ledger.receive(stray.job, stray.body), { state: 'confirmed', result: { outcome: 'refused' } });
  assert.deepEqual((await replyView(s)).results, { 'posted/none': 1, 'refused/candidate_unavailable': 1, 'refused/unknown_input': 1 });
}

test('지표: 답 하나가 접수 → 미룸 → 보내는 중 → 결과 모름 → 확정으로 갈 때 열린 답은 늘 한 상태로만 세고, 내용을 잃은 답과 받자마자 거절한 답은 그 까닭으로 센다', async () => {
  await replyMetricWalk();
});

test('지표: 거절 까닭은 발송기의 코드 표와 출력 장부의 낱말을 모두 담고, 목록에 없는 낱말은 other 하나로 모여 라벨이 늘지 않는다', async () => {
  // 장부의 out_of_scope는 답 글이 아닌 출력에만 쓴다.
  assert.deepEqual([...Object.keys(REPLY_NOTICES), ...REFUSALS].filter(code => code !== 'out_of_scope' && !REPLY_REFUSAL_REASONS.includes(code)), []);
  const s = await setup();
  const before = [...(await replyMetrics(s)).keys()];
  const refused = new Map([['fixture_new_reason', 2], ['fixture"} 1', 1], ['denied', 1]]);
  const m = await replyMetrics(s, { sender: { results: () => ({ posted: 0, refused }) }, ledger: { refusals: () => new Map([['fixture_other_reason', 4], ['denied', 1]]) } });
  assert.deepEqual([...m.keys()], before);
  const of = (reason: string) => m.get(`homelab_bot_front_reply_results_total{result="refused",reason="${reason}"}`);
  assert.deepEqual([of('other'), of('denied')], [7, 2]);
});

// ---- 링크 루프백(실제 TLS)

const POLICY = 'policy-7';
const frontKeys = generateKeyPairSync('ed25519');
const supervisorKeys = generateKeyPairSync('ed25519');
const pem = (key: import('node:crypto').KeyObject, type: 'pkcs8' | 'spki') => key.export({ type, format: 'pem' }).toString();
type Frame = { header: { action: string; request_id: string }; body: Record<string, unknown> };
class Supervisor {
  readonly frames: Frame[] = [];
  readonly contents = new Map<string, Buffer>();
  chunkDelayMs = 0;
  answer = true;
  socket: tls.TLSSocket | null = null;
  server!: tls.Server;
  port = 0;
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
          if (frame.header.action === 'execution_generation_lookup') this.send('execution_generation_reply', { in_reply_to: frame.header.request_id, generation: 3 });
          if (frame.header.action === 'candidate_fetch' && this.answer) {
            const digest = frame.body.candidate_digest as string;
            const offset = frame.body.offset as number;
            const bytes = this.contents.get(digest);
            const piece = bytes ? { state: 'chunk', total: bytes.length, chunk_b64url: bytes.subarray(offset, offset + CANDIDATE_CHUNK_MAX_BYTES).toString('base64url') } : { state: 'unavailable' };
            const reply = () => this.send('candidate_chunk', { in_reply_to: frame.header.request_id, candidate_digest: digest, offset, piece });
            if (this.chunkDelayMs) setTimeout(reply, this.chunkDelayMs); else reply();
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
  statusFor(requestId: string): Frame | undefined { return this.frames.find(f => f.header.action === 'job_status' && f.body.in_reply_to === requestId); }
  async close(): Promise<void> { this.socket?.destroy(); await new Promise<void>(resolve => this.server.close(() => resolve())); }
}
async function linked(options: { requestTimeoutMs?: number } = {}) {
  const local = await localDatabase();
  opened.push(local);
  const d = local.db;
  await raiseExecutionGeneration(d, 3, Date.now());
  const pki = makePki('olive-test-ca');
  const sup = new Supervisor();
  await sup.start(pki);
  const leaf = pki.frontDoor();
  const settings: OliveLinkSettings = { supervisorHost: '127.0.0.1', supervisorPort: sup.port, supervisorNamespace: SUPERVISOR_NS, supervisorDnsName: SUPERVISOR_DNS,
    frontDoorNamespace: FRONT_DOOR_NS, policyRevision: POLICY, files: { OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt',
      OLIVE_LINK_TLS_KEY_FILE: '/t/key', OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' } };
  const files: Record<string, string> = { '/t/ca': pki.ca.pem, '/t/crt': leaf.pem, '/t/key': leaf.keyPem, '/v/sign': pem(frontKeys.privateKey, 'pkcs8'),
    '/v/sup': pem(supervisorKeys.publicKey, 'spki') };
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const log = (event: string, fields: Record<string, unknown> = {}) => { logs.push({ event, fields }); };
  const outputs = new FrontReplies({ db: d, now: Date.now, log });
  const link = new OliveLink(settings, loadOliveLinkMaterial(settings, path => files[path]!, Date.now()), { db: d, store: new Store(d, Date.now), log, now: Date.now,
    periods: { reconnectMinMs: 20, reconnectMaxMs: 40, requestTimeoutMs: options.requestTimeoutMs ?? 20_000, tickMs: 20 }, outputs });
  link.start();
  running.push(async () => { await link.stop(500); await sup.close(); });
  await waitFor(() => link.agreed());
  const discord = new FakeDiscord();
  const sender = new FrontReplySender({ db: d, link, gate: new FakeGate(), store: new Store(d, Date.now), discord: () => discord, now: Date.now, log });
  return { d, sup, link, logs, outputs, discord, sender };
}

test('링크 루프백: reply_candidate → pending, 발송기가 같은 연결로 candidate_fetch를 보내 B-F04 벡터를 받아 Discord에 보내고, job_lookup은 confirmed/posted', async () => {
  const l = await linked();
  const queued = await input(l.d, 'queued', Date.now());
  const x = replyEffect(queued.jobId, sha256(VECTOR));
  l.sup.contents.set(sha256(VECTOR), VECTOR);
  const asked = l.sup.send('reply_candidate', x.body);
  await waitFor(() => l.sup.statusFor(asked) !== undefined);
  assert.deepEqual(l.sup.statusFor(asked)!.body.status, { state: 'pending' });
  assert.equal(await l.sender.step(), true);
  assert.equal(l.discord.messages.length, 1);
  assert.match(l.discord.messages[0]!.body.content, new RegExp(`^${VECTOR_TEXT}\\n-# ref:[0-9a-f]{24}$`));
  const fetch = l.sup.frames.find(f => f.header.action === 'candidate_fetch')!;
  assert.deepEqual(fetch.body, { candidate_digest: sha256(VECTOR), offset: 0 });
  const lookup = l.sup.send('job_lookup', x.job);
  await waitFor(() => l.sup.statusFor(lookup) !== undefined);
  assert.deepEqual(l.sup.statusFor(lookup)!.body.status, { state: 'confirmed', result: { outcome: 'posted' } });
  assert.deepEqual(l.logs.filter(e => e.event === 'olive_link_rejected'), []);
  // 링크·발송기 기록에도 답 글 글자가 없다.
  assert.ok(l.logs.length > 0);
  const logged = JSON.stringify(l.logs);
  for (const needle of [VECTOR_TEXT, '시험 답', VECTOR.toString('base64'), VECTOR.toString('base64url'), VECTOR.toString('hex')]) {
    assert.equal(logged.includes(needle), false, needle.slice(0, 8));
  }
});

test('링크 루프백: 조회 답을 기다리는 동안에도 받기 줄은 막히지 않아 같은 연결의 job_lookup이 먼저 답해지고, 조회 시한은 연결을 닫지 않는다', async () => {
  const l = await linked({ requestTimeoutMs: 400 });
  const queued = await input(l.d, 'queued', Date.now());
  const x = replyEffect(queued.jobId, sha256(VECTOR));
  l.sup.contents.set(sha256(VECTOR), VECTOR);
  const asked = l.sup.send('reply_candidate', x.body);
  await waitFor(() => l.sup.statusFor(asked) !== undefined);
  l.sup.chunkDelayMs = 250;
  const stepping = l.sender.step();
  await waitFor(() => l.sup.frames.some(f => f.header.action === 'candidate_fetch'));
  const lookup = l.sup.send('job_lookup', x.job);
  await waitFor(() => l.sup.statusFor(lookup) !== undefined, 200);
  assert.deepEqual(l.sup.statusFor(lookup)!.body.status, { state: 'pending' });
  assert.equal(l.discord.messages.length, 0);
  await stepping;
  assert.equal(l.discord.messages.length, 1);
  // 답하지 않는 감독: 시한이 지나면 이 시도만 버리고 연결은 그대로다.
  const second = await input(l.d, 'queued', Date.now());
  const y = replyEffect(second.jobId, 'e'.repeat(64));
  l.sup.answer = false;
  const asked2 = l.sup.send('reply_candidate', y.body);
  await waitFor(() => l.sup.statusFor(asked2) !== undefined);
  const connects = l.link.metrics().match(/connects_total (\d+)/)![1];
  await l.sender.step();
  assert.equal(l.link.agreed(), true);
  assert.equal(l.link.metrics().match(/connects_total (\d+)/)![1], connects);
  assert.equal((await l.d.query<{ r: string }>('SELECT retry_reason AS r FROM front_output_jobs WHERE job_id = $1', [y.job.job_id])).rows[0]!.r, 'fetch_unknown');
});

// ---- 실제 PostgreSQL(HOMELAB_TEST_PG_SOCKET, 유닉스 소켓). 없으면 건너뛴다.
const PG_SOCKET = process.env.HOMELAB_TEST_PG_SOCKET;
const realPg = { skip: PG_SOCKET ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)' };
async function withRealPg(run: (database: Database) => Promise<void>): Promise<void> {
  const pg = (await import('pg')).default;
  const { Postgres, migrate } = await import('../src/database.js');
  const admin = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: 'postgres', max: 1 });
  const name = `f10b2b_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  let pool: import('pg').Pool | undefined;
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    pool = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: name, max: 4 });
    pool.on('error', () => {});
    const database = new Postgres(pool);
    assert.equal((await migrate(database)).at(-1), 42);
    assert.match((await database.query<{ v: string }>("SELECT current_setting('server_version') AS v")).rows[0]!.v, /^18\./);
    await run(database);
  } finally {
    await pool?.end().catch(() => {});
    await dropDatabase(admin, name);
    await admin.end();
  }
}
test('실제 PostgreSQL: 034 트리거 아래에서 429 되돌림 → 같은 바이트로 posted, 결과 모름 → 표식으로 확정(다시 보내지 않음), 16,384바이트 안 최다 쪽(18쪽) 배열 글은 쪽 행 18로 posted, 빈 배열 글은 쪽 행 0으로 거절', realPg, async () => {
  await withRealPg(async database => {
    const rate = await setup({ database });
    rate.discord.next = 'rate';
    await rate.sender.step();
    const [paused] = await pageRows(rate);
    assert.deepEqual([paused!.state, paused!.dispatch_started, paused!.pause_reason, paused!.pause_count], ['pending', false, 'discord_rate_limit', 1]);
    rate.clock.t += 2_000;
    await drain(rate);
    assert.deepEqual([rate.discord.messages.length, sha256(rate.discord.messages[0]!.bytes), (await job(rate)).outcome], [1, paused!.sent_digest, 'posted']);
    // 앞 사례가 적은 채널 일시정지(같은 DB의 controls)를 지운다.
    await database.query("DELETE FROM controls WHERE key LIKE 'discord_%'");
    const text = Array(3).fill('word '.repeat(300).trim()).join('\n');
    const lost = await setup({ database, bytes: b04(text) });
    lost.discord.next = 'lose';
    await lost.sender.step();
    assert.deepEqual((await pageRows(lost)).map(p => p.state), ['unknown', 'pending', 'pending']);
    lost.clock.t += 5_000;
    await drain(lost);
    assert.equal(lost.discord.messages.length, 1);
    await lost.sender.sweep();
    lost.clock.t += 5_000;
    await drain(lost);
    assert.deepEqual([lost.discord.messages.length, (await job(lost)).outcome], [3, 'posted']);
    // 16,384바이트 안 최다 쪽(배열 최악 18쪽)도 034의 page_count CHECK(1~32) 안이다.
    const most = await setup({ database, bytes: b04(`[${Array(18).fill(`"${'a'.repeat(897)}"`).join(',')}]`) });
    await most.sender.step();
    assert.deepEqual([(await job(most)).outcome, (await job(most)).page_count, (await pageRows(most)).length, most.link.fetches.length], ['posted', 18, 18, 1]);
    const none = await setup({ database, bytes: b04(`[${' '.repeat(1800)}]`) });
    await none.sender.step();
    assert.deepEqual([(await job(none)).refusal, (await pageRows(none)).length, none.link.fetches.length], ['reply_malformed', 0, 1]);
  });
});

test('실제 PostgreSQL: 밀린 답 200개가 받은 차례대로 모두 나간다', realPg, () => withRealPg(backlog));

test('실제 PostgreSQL: 한 부탁의 상한으로 거절한 답의 안내는 시작 글만 나간 부탁에 한 번이다', realPg, async () => { for (const one of LIMIT_CASES) await withRealPg(database => noticeAtLimit(one, database)); });

test('실제 PostgreSQL: 지표의 상태마다의 수가 답의 진행(접수 → 미룸 → 보내는 중 → 결과 모름 → 확정·거절)을 따른다', realPg, async () => {
  await withRealPg(database => replyMetricWalk(database));
});

test('실제 PostgreSQL: 전송 뒤 sending에 남은 쪽이 기한·lease 뒤 발송 루프에서 먼저 만나도 표식 대조를 거친다(있으면 posted, 없으면 front_reply_unresolved)', realPg, async () => {
  await withRealPg(async database => {
    await assertStrandedFound(await setup({ database }));
    await assertStrandedMissing(await setup({ database }));
  });
});

test('실제 PostgreSQL 표: 범위(channel·thread·dm)×철회×대화(없음·같은 사람·다른 사람)마다 현관 outbox 글(conversation_id NULL)의 dispatchDelivery와 답 글 마지막 관문이 같은 답을 낸다', realPg, async () => {
  await withRealPg(async database => {
    let n = 0;
    for (const kind of ['channel', 'thread', 'dm'] as const) {
      for (const revoked of [false, true]) {
        for (const holder of ['none', 'same', 'other'] as const) {
          n++;
          const label = `${kind}/${revoked ? 'revoked' : 'live'}/${holder}`;
          const actor = `fixture-actor-${n}`;
          const channel = `fixture-${kind}-${n}`;
          const scope: Scope = kind === 'dm' ? { kind, guild: null, channel, parent: null }
            : { kind, guild: 'fixture-guild', channel, parent: kind === 'thread' ? 'fixture-chat' : null };
          const s = await setup({ database, scope, actor });
          // 사전 관문·revision은 깨끗한 상태를 보고, 표본 상태는 마지막 관문 직전에 들어간다(admit만 판정한다).
          atAdmit(s, async () => {
            if (revoked) await database.query('INSERT INTO denied_actors(actor_id,created_at) VALUES ($1,$2)', [actor, s.clock.t]);
            if (holder !== 'none') await conversation(s, scope, holder === 'same' ? actor : 'fixture-someone');
          });
          await s.sender.step();
          const row = await job(s);
          const reply = row.outcome === 'posted' ? 'ok' : String(row.refusal);
          // 같은 DB·같은 표본 상태에서 같은 사람·같은 범위의 현관 outbox 글 하나를 게시자 길로 잡아 발송 시작 판정을 받는다.
          const publisher = new Store(database, () => s.clock.t);
          await publisher.enqueue({ key: `fixture-table-${n}-${randomUUID()}`, actor, scope, revision: 'fixture-v1', payload: { kind: 'message', channel, content: 'fixture', classification: 'safe_summary' } });
          const delivery = await publisher.claimDelivery();
          assert.ok(delivery, label);
          assert.deepEqual([delivery.owner_id, delivery.conversation_id], [actor, null], label);
          const dispatched = await publisher.dispatchDelivery(delivery);
          const expected = revoked ? 'denied' : kind !== 'channel' && holder === 'other' ? 'conversation' : 'ok';
          assert.equal(reply, expected, label);
          assert.equal(dispatched, expected === 'ok' ? 'dispatched' : 'blocked', label);
          assert.equal(s.discord.messages.length, expected === 'ok' ? 1 : 0, label);
        }
      }
    }
    assert.equal(n, 18);
  });
});

test('실제 PostgreSQL: 같은 입력의 두 답이 다른 연결에서 동시에 거절돼도 거절 안내는 정확히 하나다(서로를 열린 답으로 보고 둘 다 넘기지 않는다)', realPg, async () => {
  await withRealPg(async database => {
    const s = await setup({ database, bytes: RISKY });
    const other = await another(s, b04('둘째 답도 other@example.com'));
    let arrived = 0;
    let meet!: () => void;
    const both = new Promise<void>(resolve => { meet = resolve; });
    const refuseOne = (one: Setup) => database.transaction(async tx => {
      await tx.query("UPDATE front_output_jobs SET state = 'confirmed', outcome = 'refused', refusal = 'public_check', settled_at = $2 WHERE job_id = $1", [one.x.job.job_id, s.clock.t]);
      if (++arrived === 2) meet();
      await both;
      await noticeRefusal(tx, s.store, { jobId: one.x.job.job_id, inputJobId: s.queued.jobId }, 'public_check');
      // 커밋을 늦춰, 잠금이 없으면 두 판정이 모두 상대의 커밋 앞에서 끝나게 한다.
      await settle(200);
    });
    await Promise.all([refuseOne(s), refuseOne(other)]);
    assert.deepEqual((await notices(s)).map(n => [n.key, n.content]), [[`front-refused:${s.queued.messageId}`, SECRET_NOTICE]]);
  });
});

// ---- 정적

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const sources = readdirSync(SRC).filter(name => name.endsWith('.ts')).map(name => ({ name, text: readFileSync(SRC + name, 'utf8') }));
const code = (text: string) => text.replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');
const importers = (module: string) => sources.filter(s => new RegExp(`from '\\./${module}\\.js'`).test(s.text)).map(s => s.name).sort();

test('정적: 발송기는 main.ts와 olive-link.ts(형만)·front-candidate.ts(조회 예산과 형)·두 게시기(형만), 해석기는 발송기만 가져오고, 발송기는 링크·outbox·enqueue·게시자를 쓰지 않으며 발송 한 길 하나로 보낸다', () => {
  assert.deepEqual(importers('front-reply-sender'), ['front-candidate.ts', 'front-publication.ts', 'front-review.ts', 'main.ts', 'olive-link.ts']);
  const imported = (name: string) => readFileSync(SRC + name, 'utf8').match(/^import .*front-reply-sender\.js';$/gm);
  assert.deepEqual(imported('front-candidate.ts'), ["import { FetchBudget, REPLY_SENDER_PERIODS } from './front-reply-sender.js';", "import type { ReplyChannel } from './front-reply-sender.js';"]);
  for (const name of ['front-publication.ts', 'front-review.ts']) assert.deepEqual(imported(name), ["import type { ReplyChannel } from './front-reply-sender.js';"], name);
  assert.match(readFileSync(SRC + 'olive-link.ts', 'utf8'), /^import type \{ ReplyChannel \} from '\.\/front-reply-sender\.js';$/m);
  assert.deepEqual(importers('olive-link'), ['main.ts']);
  assert.deepEqual(importers('front-reply-content'), ['front-reply-sender.ts']);
  const sender = code(sources.find(s => s.name === 'front-reply-sender.ts')!.text);
  for (const needle of [/enqueue/, /\boutbox\b/, /DiscordPublisher/, /markedContent/, /front_raw|rawStore/, /JSON\.parse/]) assert.doesNotMatch(sender, needle, String(needle));
  assert.equal(sender.match(/sendOutbound\(/g)?.length, 1);
  assert.equal(code(sources.find(s => s.name === 'front-reply-content.ts')!.text).match(/catch \{/g)?.length, 2);
});

test('정적: 발송 루프와 정리 박자는 링크를 켰을 때만 만들고 alive=false로 등록한다(하트비트 생존 근거가 아니다)', () => {
  const main = code(sources.find(s => s.name === 'main.ts')!.text);
  assert.equal(main.match(/new FrontReplySender\(/g)?.length, 1);
  const block = main.slice(main.indexOf('  if (oliveLink) {'));
  assert.match(block, /^ {2}if \(oliveLink\) \{\s*\n {4}const replies = new FrontReplySender\(/);
  // 빠지면 발송함 글에서만 ref가 없어지고 답에는 남는다.
  assert.match(block, /new FrontReplySender\(\{[^;]*withoutRef: config\.frontPostWithoutRef\b/);
  // 상한 거절의 안내는 장부를 만드는 자리에서 잇는다. 빠지면 거절만 남고 관리자에게는 아무것도 가지 않는다.
  assert.match(main, /new FrontReplies\(\{[^;]*noticeLimit: \(tx, job\) => noticeRefusal\(tx, store, job, 'open_limit'\) \}\)/);
  assert.match(block, /loop\('front_reply_send', \(\) => replies\.step\(\), false\);/);
  assert.match(block, /loop\('front_reply_sweep', \(\) => replies\.sweep\(\), false, deps\.idleMs \?\? REPLY_SWEEP_MS\);/);
  assert.equal(REPLY_SWEEP_MS, 1_000);
});
