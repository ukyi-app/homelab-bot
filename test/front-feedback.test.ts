import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import type { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { Denied } from '../src/contracts.js';
import type { EventInput, Scope } from '../src/contracts.js';
import { migrate, Postgres } from '../src/database.js';
import type { Database } from '../src/database.js';
import { DiscordProtocol, discordHttpApi } from '../src/discord-protocol.js';
import { DiscordPublisher } from '../src/discord.js';
import { FrontButtons, PRESS_ANSWER_MS, PressUnanswered } from '../src/front-buttons.js';
import type { ButtonPress } from '../src/front-buttons.js';
import { FrontFeedback } from '../src/front-feedback.js';
import { inputByMessage, raiseExecutionGeneration, settleJob } from '../src/front-input-jobs.js';
import { FrontIntake } from '../src/front-intake.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import type { FrontRawPort } from '../src/front-olive-desk.js';
import { REPLY_NOTICE_TEXT } from '../src/front-reply-notice.js';
import { FrontReplies } from '../src/front-replies.js';
import { FrontReplySender } from '../src/front-reply-sender.js';
import type { ReplyChannel } from '../src/front-reply-sender.js';
import { digestOf } from '../src/olive-control-canonical.js';
import { dropDatabase } from './drop-database.js';
import { CHANGES, bundleOf, pullLink, setup as publication } from './front-publication-harness.js';
import { fixture, localDatabase } from './helpers.js';
import { breakable } from './t20-harness.js';

// 의견 버튼: 어느 답에 다는가, 누름이 무엇을 남기는가, "아쉬웠어" 뒤의 물음에 단 답장을 어떻게 받는가.
// 단언은 Discord로 나간 바이트와 DB의 행으로 한다. 문장과 번호는 꾸며 낸 값이다.

const BOT = '900000000000000001';
const OWNER = 'fixture-owner';
const GUILD = 'fixture-guild';
const CHAT: Scope = { kind: 'channel', guild: GUILD, channel: 'fixture-chat', parent: null };
const THREAD: Scope = { kind: 'thread', guild: GUILD, channel: 'fixture-thread', parent: 'fixture-chat' };
const START = '조사를 시작했습니다. 보통 5분 안에 끝나요.';
const RESULT = '메모리 상한에 걸려 다시 떴어요.\n본 곳: fixture-api, 최근 1시간';
const CLOSED = '파일 2개를 고쳤어요. 변경 0123456789ab 는 PR 없이 끝났으니, PR이 필요하면 처음부터 다시 말해 주세요.';
const HANDED = '파일 2개를 고친 변경 0123456789ab 를 PR로 올려 달라고 했어요.';
const ASK = '앗, 어떤 점이 아쉬웠어요? 이 글에 답장으로 편하게 말해 주세요.';
const CONTEXT = '[현관 기록: 관리자가 앞의 답에 "아쉬웠어"를 눌렀고, 이 말은 어떤 점이 아쉬웠는지 물은 글에 대한 답이다]';
const DRAWN = '{"type":7,"data":{"components":[{"type":1,"components":[{"type":2,"style":2,"label":"고마워요","custom_id":"olive-done","disabled":true}]}]}}';
const row = (job: string) => [{ type: 1, components: [{ type: 2, style: 2, label: '도움됐어', custom_id: `olive-good:${job}` }, { type: 2, style: 2, label: '아쉬웠어', custom_id: `olive-bad:${job}` }] }];

const opened: PGlite[] = [];
afterEach(async () => { for (const db of opened.splice(0)) await db.close(); });
const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
let ids = 7000;

interface Sent { id: string; channel: string; bytes: string; content: string; components?: unknown; message_reference?: { message_id: string } }
// Discord의 HTTP 대역. 글과 누름의 응답만 받는다.
class Wire {
  readonly posts: Sent[] = [];
  readonly callbacks: string[] = [];
  // 다음 글 하나를 429로 막는다. 막힌 글은 refused에 남는다.
  rate = false;
  // 다음 글 하나가 Discord에 보인 뒤, 응답이 오기 전에 부른다. 던지면 응답을 잃은 것이다.
  shown: ((id: string) => Promise<void>) | undefined;
  readonly refused: string[] = [];
  // 답장한 글의 사본이 없을 때 그 글이 이 봇의 것인가.
  own: (id: string) => boolean = () => assert.fail('글의 주인을 물었다');
  answer: () => Response = () => new Response(null, { status: 204 });
  #ids = 910_000_000_000_000_000n;
  readonly transport = (now: () => number) => discordHttpApi('fixture-token', async (url, init = {}) => {
    const path = new URL(String(url)).pathname.replace('/api/v10', ''), bytes = String(init.body);
    if (path.startsWith('/interactions/')) { this.callbacks.push(bytes); return this.answer(); }
    if (init.method !== 'POST') return Response.json([]);
    if (this.rate) { this.rate = false; this.refused.push(bytes); return Response.json({ retry_after: 2, global: false }, { status: 429 }); }
    const post = { ...JSON.parse(bytes) as Omit<Sent, 'id' | 'channel' | 'bytes'>, id: String(this.#ids++), channel: path.split('/')[2]!, bytes };
    this.posts.push(post);
    const shown = this.shown;
    this.shown = undefined;
    await shown?.(post.id);
    return Response.json({ id: post.id });
  }, now);
}

async function world(database?: Database) {
  let db = database!;
  if (!db) { const local = await localDatabase(); opened.push(local.pg as PGlite); db = local.db; }
  const f = await fixture(db);
  await raiseExecutionGeneration(db, 3, f.now());
  const wire = new Wire();
  const contents = new Map<string, Buffer>(), puts: { request: string; quoted: string[] }[] = [], logs: { event: string; fields?: Record<string, unknown> }[] = [];
  const log = (event: string, fields?: Record<string, unknown>) => { logs.push({ event, fields }); };
  const raw: FrontRawPort = { put: async (bytes, receivedAt) => { puts.push(JSON.parse(Buffer.from(bytes).toString('utf8'))); return { ref: `front-raw/${randomUUID()}`, digest: sha256(bytes), expiresAt: receivedAt + 168 * 3_600_000 }; },
    forget: async () => true, read: async () => null, held: async () => false, purgeExpired: async () => ({ purged: 0, overdue: 0, unreadable: 0, complete: true }), metrics: () => '', close: async () => {} };
  const desk = new FrontOliveDesk(db, raw, f.now, log, { setInterval: () => 0, clearInterval: () => {} });
  const kicks: number[] = [];
  desk.attach({ agreed: () => true, kickInputs: () => { kicks.push(f.now()); } });
  desk.start();
  for (let i = 0; i < 200 && !desk.ready(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  const channel: ReplyChannel = { id: 1, open: () => true, execution: () => ({ known: false }), fetch: async (digest, offset) => ({ answered: true, reply: { in_reply_to: randomUUID(), candidate_digest: digest, offset,
    piece: { state: 'chunk', total: contents.get(digest)!.length, chunk_b64url: contents.get(digest)!.toString('base64url') } } }) };
  const ledger = new FrontReplies({ db, now: f.now, log });
  // 부를 때마다 새 봇이다. 기억은 DB에만 있다.
  const bot = (on = true, options: { withoutRef?: boolean; db?: Database } = {}) => {
    const own = options.db ?? db;
    const feedback = on ? new FrontFeedback({ db: own, store: f.store, gate: f.gate, now: f.now, messageStands: async (_channel, id) => wire.own(id) }) : undefined;
    const buttons = feedback && new FrontButtons({ feedback });
    const api = wire.transport(f.now);
    const protocol = new DiscordProtocol(api, BOT, f.now, undefined, undefined, buttons && { desk: buttons, api });
    const sender = new FrontReplySender({ db: own, link: { replyChannel: () => channel }, gate: f.gate, store: f.store, discord: () => protocol, now: f.now, log, withoutRef: options.withoutRef, feedback: on });
    const publisher = new DiscordPublisher(f.store, f.gate, protocol, log, true, false, undefined, options.withoutRef, false, buttons?.on);
    const front = new FrontIntake(f.store, f.gate, f.reader, undefined, log, desk, undefined, undefined, undefined, undefined, undefined, undefined, undefined, feedback);
    return { feedback, receive: front.receive.bind(front),
      send: async () => { for (let i = 0; i < 20 && await sender.step(); i++) { /* 한 바퀴씩 */ } },
      publish: async () => { for (let i = 0; i < 20 && await publisher.deliver(); i++) { /* 한 바퀴씩 */ } },
      press: (customId: string, message: string, over: Record<string, unknown> = {}) => protocol.gateway('INTERACTION_CREATE', { id: '9100', token: 'Fixture-Interaction-Token', type: 3, channel_id: CHAT.channel, guild_id: GUILD,
        member: { user: { id: OWNER } }, message: { id: message }, data: { custom_id: customId, component_type: 2 }, ...over }, { receive: async () => assert.fail('누름이 말 입구에 닿았다') }) };
  };
  const say = (text: string, over: Partial<EventInput> = {}): EventInput => ({ id: String(ids++), actor: OWNER, scope: CHAT, kind: 'message', text: `<@${BOT}> ${text}`, mention: true, botUser: BOT, ...over });
  const h = {
    db, f, wire, puts, logs, kicks, bot, say,
    // 부탁 하나를 올리브가 받았다.
    async ask(scope: Scope = CHAT): Promise<string> {
      const message = say('배포 하나 봐 줘', { scope });
      assert.equal((await bot(false).receive(message)).outcome, 'submitted');
      await settleJob(db, 'front_input_jobs', (await inputByMessage(db, message.id))!.jobId, 'queued', f.now());
      return message.id;
    },
    // 감독이 답 글 하나를 냈다. 보내지는 않는다.
    async offer(message: string, text: string, purpose: 'answer' | 'start' = 'answer'): Promise<string> {
      f.advance(1_000);
      const bytes = Buffer.from(JSON.stringify({ v: 1, text }));
      contents.set(sha256(bytes), bytes);
      const body = { job_id: randomUUID(), input_job_id: (await inputByMessage(db, message))!.jobId, purpose, candidate_digest: sha256(bytes), stop_generation: 0, execution_generation: 3 };
      assert.deepEqual(await ledger.receive({ job_id: body.job_id, action: 'reply_candidate', request_digest: digestOf(body) }, body), { state: 'pending' });
      return body.job_id;
    },
    // 시작 글 뒤에 온 결과 하나를 버튼과 함께 보냈다.
    async answered(scope: Scope = CHAT, text = RESULT): Promise<{ asked: string; job: string; message: string }> {
      const asked = await h.ask(scope), own = bot();
      await h.offer(asked, START, 'start');
      const job = await h.offer(asked, text);
      await own.send();
      assert.deepEqual(wire.posts.at(-1)!.components, row(job));
      return { asked, job, message: wire.posts.at(-1)!.id };
    },
    count: async (table: string) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n,
    verdicts: async () => (await db.query<{ job_id: string; verdict: string }>('SELECT job_id, verdict FROM front_feedback ORDER BY pressed_at')).rows.map(item => [item.job_id, item.verdict]),
    asks: async () => (await db.query<{ key: string; content: string; reply: string; channel: string }>("SELECT idempotency_key AS key, payload->>'content' AS content, payload->>'replyTo' AS reply, payload->>'channel' AS channel FROM outbox WHERE idempotency_key LIKE 'front-feedback-ask:%' ORDER BY created_at, idempotency_key")).rows,
  };
  return h;
}
type World = Awaited<ReturnType<typeof world>>;

// ---- 어느 답에 다는가

const MANY = [...Array.from({ length: 3 }, () => '가나다라 '.repeat(300).trim()), '본 곳: fixture-api, 최근 1시간'].join('\n');
const SHAPES: [name: string, start: 'none' | 'posted' | 'refused', text: string, asks: boolean, purpose?: 'start'][] = [
  ['진단 결과', 'posted', RESULT, true],
  ['PR 없이 끝난 변경', 'posted', CLOSED, true],
  ['여러 쪽 결과', 'posted', MANY, true],
  ['시작 글이 없다', 'none', RESULT, false],
  ['시작 글이 나가지 않았다', 'refused', RESULT, false],
  ['둘째 시작 글', 'posted', RESULT, false, 'start'],
  ['인사', 'posted', '안녕하세요. 무엇을 볼까요?', false],
  ['되묻는 글', 'posted', '어느 앱을 볼까요? 이름을 알려 주세요.', false],
  ['실패 안내', 'posted', REPLY_NOTICE_TEXT.secret, false],
  ['PR 글이 따로 나가는 변경', 'posted', HANDED, false],
  ['PR 글이 따로 나가는 변경에 본 곳이 적혔다', 'posted', `${HANDED}\n본 곳: fixture-api, 최근 1시간`, false],
];
test('다는 답: 시작 글 뒤에 온 결과의 마지막 쪽에만 달고, 그 밖의 답과 꺼진 봇의 모든 답에는 없다. 버튼을 뺀 본문은 두 봇이 같다', async () => {
  const h = await world();
  for (const [name, start, text, asks, purpose] of SHAPES) {
    const shown: Omit<Sent, 'id' | 'bytes'>[][] = [];
    for (const on of [false, true]) {
      const asked = await h.ask();
      if (start !== 'none') {
        const job = await h.offer(asked, START, 'start');
        if (start === 'refused') await h.db.query("UPDATE front_output_jobs SET state = 'confirmed', outcome = 'refused', refusal = 'expired', settled_at = $2 WHERE job_id = $1", [job, h.f.now()]);
      }
      const before = h.wire.posts.length + (start === 'posted' ? 1 : 0);
      const job = await h.offer(asked, text, purpose);
      await h.bot(on).send();
      const posts = h.wire.posts.slice(before);
      assert.equal(posts.length > 1, text === MANY, name);
      assert.deepEqual(posts.map(post => post.components), posts.map((_, i) => on && asks && i === posts.length - 1 ? row(job) : undefined), `${name} ${on}`);
      // 쪽마다 다른 것은 작업 번호에서 온 표식과 답장한 글뿐이다.
      shown.push(posts.map(({ channel, content }) => ({ channel, content: content.replace(/-# ref:\S+$/, '-# ref:') })));
    }
    assert.deepEqual(shown[0], shown[1], name);
  }
  // 시작 글에도 달리지 않았다.
  assert.ok(h.wire.posts.filter(post => post.content.startsWith(START)).every(post => post.components === undefined));
});

test('결과인지 알아보지 못하면 버튼 없이 답이 나가고, 꺼진 봇은 알아보려고도 하지 않는다', async () => {
  const h = await world();
  const seen = breakable(h.db, sql => sql.includes("s.purpose = 'start'"), () => new TypeError('fixture_query_failed'));
  for (const on of [true, false]) {
    const asked = await h.ask();
    await h.offer(asked, START, 'start');
    const job = await h.offer(asked, RESULT);
    await h.bot(on, { db: seen.db }).send();
    assert.ok(h.wire.posts.at(-1)!.content.startsWith(RESULT));
    assert.equal(h.wire.posts.at(-1)!.components, undefined);
    assert.equal(seen.state.hits, 1);
    if (on) assert.deepEqual(h.logs.filter(line => line.event === 'olive_reply_feedback_skipped').map(line => line.fields), [{ job, error: 'TypeError' }]);
  }
});

test('429로 미룬 쪽: 의견과 ref의 스위치가 그사이 어떻게 바뀌어도 처음 만든 바이트 그대로 한 번 나간다', async () => {
  const h = await world();
  const shapes = [[true, false], [true, true], [false, false], [false, true]] as const;
  for (const [on, withoutRef] of shapes) for (const [laterOn, laterRef] of shapes) {
    const name = JSON.stringify({ on, withoutRef, laterOn, laterRef });
    const asked = await h.ask();
    await h.offer(asked, START, 'start');
    await h.bot(on, { withoutRef }).send();
    const job = await h.offer(asked, RESULT);
    const before = h.wire.posts.length;
    h.wire.rate = true;
    await h.bot(on, { withoutRef }).send();
    assert.equal(h.wire.posts.length, before, name);
    h.f.advance(2_000);
    await h.bot(laterOn, { withoutRef: laterRef }).send();
    assert.deepEqual(h.wire.posts.slice(before).map(post => post.bytes), [h.wire.refused.at(-1)], name);
    assert.deepEqual([h.wire.posts.at(-1)!.components, h.wire.posts.at(-1)!.content.includes('-# ref:')], [on ? row(job) : undefined, !withoutRef], name);
    assert.deepEqual((await h.db.query('SELECT state, sent_digest FROM front_reply_pages WHERE job_id = $1', [job])).rows, [{ state: 'sent', sent_digest: sha256(h.wire.refused.at(-1)!) }], name);
  }
});

test('버튼이 든 채 미룬 쪽은 다시 보낼 때 결과인지 알아보지 못해도 같은 바이트로 나간다', async () => {
  const h = await world();
  const asked = await h.ask();
  const own = h.bot();
  await h.offer(asked, START, 'start');
  await own.send();
  const job = await h.offer(asked, RESULT);
  h.wire.rate = true;
  await own.send();
  h.f.advance(2_000);
  await h.bot(true, { db: breakable(h.db, sql => sql.includes("s.purpose = 'start'"), () => new Error('fixture_query_failed')).db }).send();
  assert.equal(h.wire.posts.at(-1)!.bytes, h.wire.refused.at(-1));
  assert.deepEqual(h.wire.posts.at(-1)!.components, row(job));
});

// 버튼의 이름이 내부 표식과 겹친 정책이다.
const MARKED = { internalMarkers: ['olive-good'] };
test('버튼만 공개 검사에 걸리면 버튼 없이 답이 나가고, 미룬 뒤에도 같은 바이트다. 글이 걸리면 지금처럼 거절한다', async () => {
  const h = await world();
  h.f.policy.review = MARKED;
  for (const rate of [false, true]) {
    const asked = await h.ask();
    await h.offer(asked, START, 'start');
    await h.bot().send();
    const job = await h.offer(asked, RESULT);
    h.wire.rate = rate;
    await h.bot().send();
    h.f.advance(2_000);
    await h.bot().send();
    const post = h.wire.posts.at(-1)!;
    assert.ok(post.content.startsWith(RESULT));
    assert.equal(post.components, undefined);
    if (rate) assert.equal(post.bytes, h.wire.refused.at(-1));
    assert.deepEqual((await h.db.query('SELECT outcome FROM front_output_jobs WHERE job_id = $1', [job])).rows, [{ outcome: 'posted' }]);
  }
  h.f.policy.review = { internalMarkers: ['fixture-api'] };
  const asked = await h.ask();
  await h.offer(asked, START, 'start');
  const job = await h.offer(asked, RESULT);
  await h.bot().send();
  assert.deepEqual((await h.db.query('SELECT outcome, refusal FROM front_output_jobs WHERE job_id = $1', [job])).rows, [{ outcome: 'refused', refusal: 'public_check' }]);
});

test('꺼진 봇이 미룬 답은 ref 설정이 바뀌어도, 보내지 않을 버튼이 공개 검사에 걸리는 정책에서 그대로 나간다', async () => {
  const h = await world();
  h.f.policy.review = MARKED;
  for (const withoutRef of [false, true]) {
    await h.offer(await h.ask(), RESULT);
    h.wire.rate = true;
    await h.bot(false, { withoutRef }).send();
    h.f.advance(2_000);
    await h.bot(false, { withoutRef: !withoutRef }).send();
    assert.equal(h.wire.posts.at(-1)?.bytes, h.wire.refused.at(-1));
  }
});

// ---- 누름

test('"도움됐어": 본문 칸이 없는 응답으로 버튼만 바꾸고 의견 하나만 적는다. 입력도 물음도 생기지 않고 올리브를 깨우지 않는다', async () => {
  const h = await world();
  const { job, message } = await h.answered();
  const before = [await h.count('front_input_jobs'), await h.count('outbox'), h.puts.length, h.kicks.length];
  await h.bot().press(`olive-good:${job}`, message);
  assert.deepEqual(h.wire.callbacks, [DRAWN]);
  assert.equal('content' in (JSON.parse(h.wire.callbacks[0]!) as { data: object }).data, false);
  assert.deepEqual(await h.verdicts(), [[job, 'good']]);
  // 먼저 누른 것이 남는다.
  await h.bot().press(`olive-bad:${job}`, message);
  assert.deepEqual([h.wire.callbacks, await h.verdicts()], [[DRAWN, DRAWN], [[job, 'good']]]);
  assert.deepEqual([await h.count('front_input_jobs'), await h.count('outbox'), h.puts.length, h.kicks.length], before);
});

test('"아쉬웠어": 처음 부탁한 말에 답장으로 한 번, 이 글에 답장으로 써 달라고 묻는다', async () => {
  const h = await world();
  const told: unknown[] = [];
  for (const scope of [CHAT, THREAD]) {
    const { asked, job, message } = await h.answered(scope);
    for (let i = 0; i < 2; i++) await h.bot().press(`olive-bad:${job}`, message, { channel_id: scope.channel });
    told.push({ key: `front-feedback-ask:${job}`, content: ASK, reply: asked, channel: scope.channel });
    assert.deepEqual(await h.asks(), told);
    await h.bot().publish();
    const post = h.wire.posts.at(-1)!;
    assert.deepEqual([post.content.split('\n')[0], post.channel, post.message_reference?.message_id, post.components], [ASK, scope.channel, asked, undefined]);
  }
  // 물음이 나가기 전에 스위치를 껐으면 내지 않는다. 답해도 받을 쪽이 없다.
  const { job, message } = await h.answered();
  await h.bot().press(`olive-bad:${job}`, message);
  const posts = h.wire.posts.length;
  await h.bot(false).publish();
  assert.equal(h.wire.posts.length, posts);
});

test('맞지 않는 누름: 다른 사람, 채널, 서버, 글, 모르는 작업, 마지막이 아닌 쪽, 지우기 버튼은 거절하고 아무것도 적지 않는다', async () => {
  const h = await world();
  const { job, message } = await h.answered(CHAT, MANY);
  const first = h.wire.posts.at(-2)!;
  assert.equal(first.components, undefined);
  const held = await h.count('outbox');
  const own = h.bot();
  const wrong: [string, string, Record<string, unknown>?][] = [[message, job, { member: { user: { id: 'fixture-stranger' } } }], [message, job, { channel_id: 'fixture-notifications' }], [message, job, { guild_id: 'fixture-other' }],
    [message, job, { guild_id: undefined }], ['5100', job], [first.id, job], [message, randomUUID()]];
  for (const [at, target, over] of wrong) for (const name of ['good', 'bad']) await assert.rejects(own.press(`olive-${name}:${target}`, at, over), Denied, JSON.stringify({ at, over }));
  const press: ButtonPress = { id: '9100', token: 't', actorId: OWNER, channelId: CHAT.channel, guildId: GUILD, messageId: message, button: { kind: 'erase', jobId: job, seq: 1 }, receivedAt: h.f.now() };
  await assert.rejects(own.feedback!.press(press), Denied);
  // 정책이 막은 관리자의 누름도 같다.
  await h.db.query('INSERT INTO denied_actors(actor_id,created_at,policy_revision,denial_id) VALUES ($1,$2,$3,$4)', [OWNER, h.f.now(), 'fixture-v1', randomUUID()]);
  await assert.rejects(own.press(`olive-bad:${job}`, message), Denied);
  await h.db.query('DELETE FROM denied_actors');
  assert.deepEqual([h.wire.callbacks, await h.verdicts(), await h.count('outbox')], [[], [], held]);
  await own.press(`olive-bad:${job}`, message);
  assert.deepEqual([await h.verdicts(), (await h.asks()).length], [[[job, 'bad']], 1]);
});

test('시한: 받은 때부터 2,500ms가 지나면 의견도 물음도 적지 않고, 다시 누르면 적는다', async () => {
  const h = await world();
  const { job, message } = await h.answered();
  // 의견을 넣은 바로 뒤에 시한이 지난다.
  const slow: Database = { query: h.db.query, transaction: (fn, deadline) => h.db.transaction(tx => fn({ ...tx, query: async (sql, params) => {
    const result = await tx.query(sql, params);
    if (sql.includes('INSERT INTO front_feedback')) h.f.advance(PRESS_ANSWER_MS);
    return result as never;
  } }), deadline) };
  await assert.rejects(h.bot(true, { db: slow }).press(`olive-bad:${job}`, message), /front_button_failed/);
  assert.deepEqual([await h.verdicts(), await h.asks(), h.wire.callbacks], [[], [], []]);
  await h.bot().press(`olive-bad:${job}`, message);
  assert.deepEqual([await h.verdicts(), (await h.asks()).length, h.wire.callbacks], [[[job, 'bad']], 1, [DRAWN]]);
});

// ---- PR이 생긴 결과

test('PR 글: 켠 봇은 버튼을 달고 누름을 받으며 그 스레드에 묻는다. 넣은 뒤에 스위치를 끄면 버튼만 빠지고 글은 나간다. 꺼진 봇은 처음부터 달지 않는다', async () => {
  for (const feedback of [true, false]) for (const sendsOn of [true, false]) {
    const s = await publication({ feedback });
    const x = await s.ask(bundleOf(s.base, CHANGES));
    await s.step();
    const [notice] = await s.notices() as { buttons?: unknown }[];
    const job = x.job.job_id;
    assert.deepEqual(notice!.buttons, feedback ? [{ id: `olive-good:${job}`, label: '도움됐어', style: 'secondary' }, { id: `olive-bad:${job}`, label: '아쉬웠어', style: 'secondary' }] : undefined);
    assert.equal('buttons' in notice!, feedback);
    const wire = new Wire();
    const publisher = new DiscordPublisher(s.store, s.gate, new DiscordProtocol(wire.transport(s.now), BOT, s.now), s.log, true, false, undefined, false, false, { feedback: sendsOn, erase: false });
    while (await publisher.deliver()) { /* 발송함을 비운다 */ }
    assert.equal(wire.posts.length, 1);
    assert.ok(wire.posts[0]!.content.includes(pullLink(s.github.pulls[0]!.number)));
    assert.deepEqual(wire.posts[0]!.components, feedback && sendsOn ? row(job) : undefined);
    if (!feedback || !sendsOn) continue;
    const port = new FrontFeedback({ db: s.db, store: s.store, gate: s.gate, now: s.now, messageStands: async () => assert.fail('글의 주인을 물었다') });
    const press: ButtonPress = { id: '9100', token: 't', actorId: OWNER, channelId: THREAD.channel, guildId: GUILD, messageId: wire.posts[0]!.id, button: { kind: 'bad', jobId: job }, receivedAt: s.now() };
    await assert.rejects(port.press({ ...press, messageId: '5100' }), Denied);
    await port.press(press);
    assert.deepEqual((await s.db.query("SELECT payload->>'content' AS content, payload->>'replyTo' AS reply FROM outbox WHERE idempotency_key = $1", [`front-feedback-ask:${job}`])).rows, [{ content: ASK, reply: x.input.messageId }]);
  }
});
test('PR 글: 버튼만 공개 검사에 걸리면 버튼 없이 나가고, 그 글이 429로 미뤄져도 나간다', async () => {
  const s = await publication({ feedback: true });
  await s.ask(bundleOf(s.base, CHANGES));
  await s.step();
  s.policy.review = MARKED;
  const wire = new Wire();
  wire.rate = true;
  const publisher = new DiscordPublisher(s.store, s.gate, new DiscordProtocol(wire.transport(s.now), BOT, s.now), s.log, true, false, undefined, false, false, { feedback: true, erase: false });
  await publisher.deliver();
  s.clock.t += 2_000;
  await publisher.deliver();
  assert.deepEqual(wire.posts.map(post => [post.bytes, post.components, post.content.includes(pullLink(s.github.pulls[0]!.number))]), [[wire.refused[0], undefined, true]]);
});
test('PR이 없이 끝난 게시 글에는 버튼이 없다', async () => {
  const s = await publication({ feedback: true });
  await s.ask(bundleOf(s.base, [{ path: '.github/workflows/build.yml', content: 'name: other\n' }]));
  await s.step();
  const notices = await s.notices();
  assert.deepEqual(notices.map(notice => ['buttons' in notice, notice.content.includes('/pull/')]), [[false, false]]);
});

// ---- 물음에 단 답장

test('물음에 답장한 말은 부르지 않아도 보통 말로 받고 앞말 한 줄이 붙는다. 꺼진 봇과 다른 봇 글에 단 답장은 지금처럼 버린다', async () => {
  const h = await world();
  for (const scope of [CHAT, THREAD]) {
    const { job, message, asked } = await h.answered(scope);
    await h.bot().press(`olive-bad:${job}`, message, { channel_id: scope.channel });
    await h.bot().publish();
    const question = h.wire.posts.at(-1)!;
    const reply = (target: string, over: Partial<EventInput> = {}) => h.say('', { text: '원인을 더 짧게 써 줘', mention: false, scope, reply: true, replyTo: target, replyToMessage: target, ...over });
    // 같은 발송함에서 나간 봇의 다른 글.
    await h.bot().receive(h.say('살아 있어', { scope }));
    await h.bot().publish();
    const other = h.wire.posts.at(-1)!.id;
    assert.notEqual(other, question.id);
    const puts = h.puts.length;
    assert.equal((await h.bot(false).receive(reply(question.id))).outcome, 'ignored');
    for (const target of [other, message, asked, '5100']) assert.equal((await h.bot().receive(reply(target))).outcome, 'ignored', target);
    assert.equal((await h.bot().receive(h.say('', { text: '원인을 더 짧게 써 줘', mention: false, scope }))).outcome, 'ignored');
    // 물음 글의 번호라도 다른 채널에서 온 답장은 그 물음의 답이 아니다.
    assert.equal((await h.bot().receive(reply(question.id, { scope: { ...CHAT, channel: 'fixture-notifications' } }))).outcome, 'ignored');
    await assert.rejects(h.bot().receive(reply(question.id, { actor: 'fixture-stranger' })), Denied);
    assert.equal(await h.bot().feedback!.answers({ actor: 'fixture-stranger', scope, replyTo: question.id }), false);
    assert.equal(h.puts.length, puts);
    assert.equal((await h.bot().receive(reply(question.id))).outcome, 'submitted');
    // 불러서 답장해도 그 물음의 답이다.
    assert.equal((await h.bot().receive(h.say('원인을 더 짧게 써 줘', { scope, reply: true, replyTo: question.id, replyToMessage: question.id }))).outcome, 'submitted');
    assert.deepEqual(h.puts.slice(puts), Array(2).fill({ v: 1, request: '원인을 더 짧게 써 줘', quoted: [CONTEXT] }));
    // 꺼진 봇이 부른 답장을 받으면 앞말은 없다.
    assert.equal((await h.bot(false).receive(h.say('원인을 더 짧게 써 줘', { scope, reply: true, replyTo: question.id, replyToMessage: question.id }))).outcome, 'submitted');
    assert.deepEqual(h.puts.at(-1), { v: 1, request: '원인을 더 짧게 써 줘', quoted: [] });
  }
});

test('물음의 글 ID가 적히기 전에 온 답장도 그 물음의 답으로 받는다. 봇이 아는 글과 남의 글에 단 답장은 아니다', async () => {
  const h = await world();
  const { job, message } = await h.answered();
  await h.bot().receive(h.say('살아 있어'));
  await h.bot().publish();
  const other = h.wire.posts.at(-1)!.id;
  const reply = (target: string, over: Partial<EventInput> = {}) => h.bot().receive(h.say('', { text: '원인을 더 짧게 써 줘', mention: false, reply: true, replyTo: target, replyToMessage: target, ...over }));
  await h.bot().press(`olive-bad:${job}`, message);
  const state = async () => (await h.db.query('SELECT state, external_id FROM outbox WHERE idempotency_key = $1', [`front-feedback-ask:${job}`])).rows[0];
  // 아직 보내지 않은 물음은 아무도 보지 못했다.
  assert.equal((await reply('5100')).outcome, 'ignored');
  const answered = async (id: string, name: string) => {
    assert.deepEqual(await state(), { state: name, external_id: null });
    const puts = h.puts.length;
    for (const known of [message, other]) assert.equal((await reply(known)).outcome, 'ignored', name);
    // 봇의 글이 아니면 replyTo가 없다.
    assert.equal((await reply(id, { replyTo: undefined })).outcome, 'ignored', name);
    assert.equal((await reply(id, { scope: { ...CHAT, channel: 'fixture-notifications' } })).outcome, 'ignored', name);
    assert.equal(h.puts.length, puts);
    assert.equal((await reply(id)).outcome, 'submitted', name);
    assert.deepEqual(h.puts.slice(puts), [{ v: 1, request: '원인을 더 짧게 써 줘', quoted: [CONTEXT] }]);
    // Discord가 답장한 글의 사본을 주지 않은 답장. 이 봇의 글일 때만 받고, 확인하지 못하면 없음으로 답하지 않는다.
    const copyless = () => reply(id, { replyTo: undefined, replyRef: id });
    h.wire.own = () => false;
    assert.equal((await copyless()).outcome, 'ignored', name);
    h.wire.own = () => { throw new Error('fixture_lookup_failed'); };
    await assert.rejects(copyless(), /fixture_lookup_failed/);
    assert.equal(h.puts.length, puts + 1);
    h.wire.own = asked => asked === id;
    assert.equal((await copyless()).outcome, 'submitted', name);
    assert.deepEqual(h.puts.at(-1), { v: 1, request: '원인을 더 짧게 써 줘', quoted: [CONTEXT] });
    h.wire.own = () => assert.fail('글의 주인을 물었다');
  };
  let question = '', checked = false;
  // 여기서 난 단언의 실패는 게시자가 잃은 응답으로 받아 삼킨다. 끝까지 봤는지는 밖에서 본다.
  h.wire.shown = async id => { question = id; await answered(id, 'sending'); checked = true; throw new Error('fixture_response_lost'); };
  await h.bot().publish();
  assert.ok(checked);
  await answered(question, 'unknown');
  // 끝내 찾지 못해 닫은 물음은 더 보지 않는다.
  await h.db.query("UPDATE outbox SET state = 'blocked' WHERE idempotency_key = $1", [`front-feedback-ask:${job}`]);
  assert.equal((await reply(question)).outcome, 'ignored');
});

test('물음인지 찾지 못해도 이미 부른 말은 앞말 없이 받고, 부르지 않은 답장은 실패로 드러낸다', async () => {
  const h = await world();
  const own = h.bot(true, { db: breakable(h.db, sql => sql.includes('starts_with(a.idempotency_key'), () => new TypeError('fixture_query_failed')).db });
  const reply = { reply: true as const, replyTo: '5100', replyToMessage: '5100' };
  assert.equal((await own.receive(h.say('원인을 더 짧게 써 줘', reply))).outcome, 'submitted');
  assert.deepEqual(h.puts, [{ v: 1, request: '원인을 더 짧게 써 줘', quoted: [] }]);
  assert.deepEqual(h.logs.filter(line => line.event === 'front_context_skipped').map(line => line.fields), [{ kind: 'feedback', reason: 'error', error: 'TypeError' }]);
  await assert.rejects(own.receive(h.say('', { ...reply, text: '원인을 더 짧게 써 줘', mention: false })), /fixture_query_failed/);
  assert.equal(h.puts.length, 1);
});

// ---- 세기와 자리

test('지표: 세기 전과 세지 못한 뒤에는 내지 않고, 세면 두 갈래를 낸다', async () => {
  const h = await world();
  const broken = breakable(h.db, sql => sql.includes('GROUP BY verdict'), () => new Error('fixture_query_failed'));
  const feedback = h.bot(true, { db: broken.db }).feedback!;
  assert.equal(feedback.metrics(), '');
  broken.state.broken = false;
  await feedback.measure();
  assert.equal(feedback.metrics(), 'homelab_bot_front_feedback_total{verdict="good"} 0\nhomelab_bot_front_feedback_total{verdict="bad"} 0\n');
  for (const name of ['good', 'bad', 'bad']) { const { job, message } = await h.answered(); await h.bot().press(`olive-${name}:${job}`, message); }
  await feedback.measure();
  assert.equal(feedback.metrics(), 'homelab_bot_front_feedback_total{verdict="good"} 1\nhomelab_bot_front_feedback_total{verdict="bad"} 2\n');
  broken.state.broken = true;
  await assert.rejects(feedback.measure());
  assert.equal(feedback.metrics(), '');
});
test('의견의 표를 읽고 쓰는 src 파일은 하나다: 누름이 진단의 근거로 쓰이지 않는다', () => {
  const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.ts'));
  assert.ok(files.length > 50);
  assert.deepEqual(files.filter(name => /\bfront_feedback\b/.test(readFileSync(`src/${name}`, 'utf8'))), ['front-feedback.ts']);
});

test('조립: PR 글의 버튼은 의견의 스위치를 따른다', () => {
  assert.match(readFileSync('src/main.ts', 'utf8'), /new FrontPublisher\(\{[^;]*feedback: config\.frontFeedback\b/);
});

// ---- 진짜 PostgreSQL: 동시에 누른 둘과 다시 뜬 봇

const socket = process.env.HOMELAB_TEST_PG_SOCKET;
test('실제 PostgreSQL: 같은 누름 둘을 동시에, 새로 뜬 봇에서 한 번 더, 커밋 뒤 응답이 실패해도 의견 하나와 물음 하나다', { skip: socket ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)' }, async () => {
  const admin = new pg.Pool({ host: socket, user: 'postgres', database: 'postgres', max: 1 });
  const name = `feedback_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const pools: pg.Pool[] = [];
  const open = () => { const pool = new pg.Pool({ host: socket, user: 'postgres', database: name, max: 4 }); pools.push(pool); return new Postgres(pool); };
  try {
    const db = open();
    await migrate(db);
    const h: World = await world(db);
    for (const fails of [false, true]) {
      h.wire.callbacks.length = 0;
      h.wire.answer = () => new Response(null, { status: fails ? 500 : 204 });
      const { job, message } = await h.answered();
      const own = h.bot();
      const presses = await Promise.allSettled([own.press(`olive-bad:${job}`, message), own.press(`olive-bad:${job}`, message)]);
      presses.push(...await Promise.allSettled([h.bot(true, { db: open() }).press(`olive-bad:${job}`, message)]));
      assert.deepEqual(presses.map(result => result.status === 'rejected' && result.reason instanceof PressUnanswered), Array(3).fill(fails));
      assert.deepEqual(h.wire.callbacks, Array(3).fill(DRAWN));
      assert.deepEqual((await h.verdicts()).filter(([id]) => id === job), [[job, 'bad']]);
      assert.equal((await h.asks()).filter(ask => ask.key.endsWith(job)).length, 1);
      await h.bot().publish();
      assert.equal(h.wire.posts.filter(post => post.content.startsWith(ASK)).length, fails ? 2 : 1);
    }
    // 진짜 서버의 시한: 이미 지난 누름은 아무것도 적지 않는다.
    const { job, message } = await h.answered();
    const late: ButtonPress = { id: '9100', token: 't', actorId: OWNER, channelId: CHAT.channel, guildId: GUILD, messageId: message, button: { kind: 'bad', jobId: job }, receivedAt: h.f.now() - PRESS_ANSWER_MS };
    await assert.rejects(h.bot().feedback!.press(late));
    assert.deepEqual([(await h.verdicts()).length, (await h.asks()).length], [2, 2]);
  } finally {
    for (const pool of pools) await pool.end().catch(() => {});
    await dropDatabase(admin, name);
    await admin.end();
  }
});
