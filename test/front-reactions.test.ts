import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { DiscordRejected, DiscordUnauthorized, RateLimited } from '../src/contracts.js';
import type { EventInput, Scope } from '../src/contracts.js';
import type { Database } from '../src/database.js';
import { DiscordProtocol, discordHttpApi } from '../src/discord-protocol.js';
import { DiscordPublisher } from '../src/discord.js';
import { inputByMessage, PASSED_OVER_AFTER_MS, raiseExecutionGeneration, settleJob } from '../src/front-input-jobs.js';
import { FRONT_TEXT, FrontIntake } from '../src/front-intake.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import type { FrontRawPort } from '../src/front-olive-desk.js';
import { FOLLOW_UP_MS, FrontReactions, NOTICE_LOOK_MS, PASSED_OVER_LOOK_MS, replyKind } from '../src/front-reactions.js';
import { FrontReplies } from '../src/front-replies.js';
import { FrontReplySender } from '../src/front-reply-sender.js';
import type { ReplyChannel } from '../src/front-reply-sender.js';
import { REPLY_NOTICE_TEXT } from '../src/front-reply-notice.js';
import { digestOf } from '../src/olive-control-canonical.js';
import { ReactionSync } from '../src/reactions.js';
import { fixture, localDatabase } from './helpers.js';

// 현관의 반응: 접수는 👀, 답의 마지막 쪽이 확정되면 👀를 지우고 ✅. 단언은 Discord로 나간 요청의 차례와 대상으로 한다.

const BOT = '900000000000000001';
const OWNER = 'fixture-owner';
const CHAT: Scope = { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-chat', parent: null };
const START = '조사를 시작했습니다. 보통 5분 안에 끝나고 길면 13분쯤 걸려요. 그동안 보낸 다른 말은 조사가 끝난 뒤에 답할게요.';
const MEMO = '메모리 상한에 걸려 다시 시작됐어요.';
const opened: { pg: PGlite }[] = [];
afterEach(async () => { for (const d of opened.splice(0)) await d.pg.close(); });
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
let ids = 7000;

// Discord에 닿은 요청의 기록. 반응은 "PUT 👀 <글>", 글은 "POST <첫 줄> -> <답장한 글>"이다.
// 봇의 전송(discordHttpApi)은 실물이고 그 아래 HTTP만 대역이다: 401을 받은 전송이 그 뒤의 요청을 스스로 거절하는 것까지 실제와 같다.
class FakeDiscord {
  readonly calls: string[] = [];
  readonly posted: { id: string; channel_id: string; author: { id: string; bot: true }; content: string }[] = [];
  // 요청이 닿으면 부른다. 던진 오류에 맞는 HTTP 응답을 돌려주고, 맞는 응답이 없는 오류는 연결 실패다.
  before: (call: string) => void | Promise<void> = () => {};
  // 글은 만들어졌는데 응답만 잃는다.
  loseResponse = false;
  #ids = 900_000_000_000_000_000n;
  transport = (now: () => number) => discordHttpApi('fixture-token', async (url, init) => {
    try {
      const body = await this.#receive(init!.method!, String(url).slice('https://discord.com/api/v10'.length), init!.body as string | undefined);
      return body === undefined ? new Response(null, { status: 204 }) : Response.json(body);
    } catch (error) {
      if (error instanceof DiscordUnauthorized) return new Response(null, { status: 401 });
      if (error instanceof DiscordRejected) return new Response(null, { status: error.status });
      if (error instanceof RateLimited) return Response.json({ retry_after: error.retryAfterMs / 1000, global: error.global }, { status: 429 });
      throw error;
    }
  }, now);
  async #receive(method: string, path: string, body: string | undefined): Promise<unknown> {
    const parts = path.split('?')[0]!.split('/').map(decodeURIComponent);
    if (method === 'GET') return this.posted.toReversed();
    if (parts[5] === 'reactions') {
      assert.deepEqual([parts[1], parts[2], parts[3], parts[7]], ['channels', CHAT.channel, 'messages', '@me']);
      const call = `${method} ${parts[6]} ${parts[4]}`;
      this.calls.push(call);
      await this.before(call);
      return undefined;
    }
    assert.equal(method, 'POST');
    const sent = JSON.parse(body!) as { content: string; message_reference?: { message_id: string } };
    const call = `POST ${sent.content.split('\n')[0]!.slice(0, 40)} -> ${sent.message_reference?.message_id ?? '-'}`;
    this.calls.push(call);
    await this.before(call);
    const message = { id: String(this.#ids++), channel_id: parts[2]!, author: { id: BOT, bot: true as const }, content: sent.content };
    this.posted.push(message);
    if (this.loseResponse) { this.loseResponse = false; throw new Error('response_lost'); }
    return message;
  }
  take(): string[] { return this.calls.splice(0); }
}

async function setup() {
  const local = await localDatabase();
  opened.push(local);
  const { db } = local;
  const f = await fixture(db);
  await raiseExecutionGeneration(db, 3, f.now());
  const logs: { event: string; fields: unknown }[] = [];
  const log = (event: string, fields?: Record<string, unknown>) => { logs.push({ event, fields }); };
  const raw: FrontRawPort = { put: async (bytes, receivedAt) => ({ ref: `front-raw/${randomUUID()}`, digest: sha256(Buffer.from(bytes)), expiresAt: receivedAt + 168 * 3_600_000 }),
    forget: async () => true, read: async () => null, purgeExpired: async () => ({ purged: 0, overdue: 0, unreadable: 0, complete: true }), metrics: () => '', close: async () => {} };
  const desk = new FrontOliveDesk(db, raw, f.now, log, { setInterval: () => 0, clearInterval: () => {} });
  const kicks: number[] = [];
  desk.attach({ agreed: () => true, kickInputs: () => { kicks.push(f.now()); } });
  desk.start();
  for (let i = 0; i < 200 && !desk.ready(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  const api = new FakeDiscord();
  const connect = () => new DiscordProtocol(api.transport(f.now), BOT, f.now);
  const protocol = connect();
  const contents = new Map<string, Buffer>();
  const channel: ReplyChannel = { id: 1, open: () => true, execution: () => ({ known: false }), fetch: async (digest, offset) => ({ answered: true, reply: {
    in_reply_to: randomUUID(), candidate_digest: digest, offset, piece: { state: 'chunk', total: contents.get(digest)!.length, chunk_b64url: contents.get(digest)!.toString('base64url') } } }) };
  const ledger = new FrontReplies({ db, now: f.now, log });
  const sender = new FrontReplySender({ db, link: { replyChannel: () => channel }, gate: f.gate, store: f.store, discord: () => protocol, now: f.now, log });
  const publisher = new DiscordPublisher(f.store, f.gate, protocol, log);
  const front = new FrontIntake(f.store, f.gate, f.reader, undefined, log, desk);
  // 부를 때마다 새로 만들면 봇이 다시 뜬 것과 같다. 전송도 새것이고 반응만 쓴다(조립은 front-input-f10a의 진입점 시험이 본다).
  const boot = (over: Database = db) => {
    const own = connect();
    return new FrontReactions({ db: over, store: f.store, discord: () => own, now: f.now, log });
  };
  const reactions = boot();
  const say = (text: string, options: Partial<EventInput> = {}): EventInput =>
    ({ id: String(ids++), actor: OWNER, scope: CHAT, kind: 'message', text: `<@${BOT}> ${text}`, mention: true, botUser: BOT, ...options });
  const h = {
    db, f, api, logs, kicks, front, sender, reactions, boot, say,
    // 부탁 하나를 받고 감독이 큐에 넣었다고 적는다.
    async ask(text = '배포 하나 봐 줘'): Promise<string> {
      const message = say(text);
      assert.equal((await front.receive(message)).outcome, 'submitted');
      await settleJob(db, 'front_input_jobs', (await inputByMessage(db, message.id))!.jobId, 'queued', f.now());
      return message.id;
    },
    // 감독이 답 글 하나를 냈다. 보내지는 않는다.
    async offer(message: string, text: string): Promise<void> {
      const bytes = Buffer.from(JSON.stringify({ v: 1, text }));
      contents.set(sha256(bytes), bytes);
      const body = { job_id: randomUUID(), input_job_id: (await inputByMessage(db, message))!.jobId, purpose: 'answer', candidate_digest: sha256(bytes), stop_generation: 0, execution_generation: 3 };
      assert.deepEqual(await ledger.receive({ job_id: body.job_id, action: 'reply_candidate', request_digest: digestOf(body) }, body), { state: 'pending' });
    },
    async send(): Promise<void> { for (let i = 0; i < 20 && await sender.step(); i++) { /* 한 바퀴씩 */ } },
    async reply(message: string, text: string): Promise<void> { await h.offer(message, text); await h.send(); },
    async react(over = reactions): Promise<void> { for (let i = 0; i < 20 && await over.step(); i++) { /* 한 바퀴씩 */ } },
    async publish(): Promise<void> { for (let i = 0; i < 20 && await publisher.deliver(); i++) { /* 한 바퀴씩 */ } },
    reconcile: () => publisher.reconcile(),
    rows: async () => (await db.query<{ key: string; value: Record<string, unknown> }>("SELECT key, value FROM controls WHERE key LIKE 'front-reaction:%' ORDER BY key")).rows,
    outbox: async () => (await db.query<{ content: string }>("SELECT payload->>'content' AS content FROM outbox ORDER BY created_at, idempotency_key")).rows.map(row => row.content),
  };
  return h;
}
const post = (text: string, message: string) => `POST ${text.slice(0, 40)} -> ${message}`;

test('접수는 원래 말의 👀이고 글은 없다. 답의 마지막 쪽이 확정된 뒤에만 👀를 지우고 ✅를 단다', async () => {
  const h = await setup();
  const id = await h.ask();
  assert.deepEqual(h.api.take(), [], '말 입구는 Discord를 부르지 않는다');
  await h.react();
  await h.publish();
  assert.deepEqual(h.api.take(), [`PUT 👀 ${id}`]);
  assert.deepEqual(await h.outbox(), []);
  // 둘째 쪽이 429로 미뤄진 사이에는 아직 답이 끝나지 않았다.
  const [first, second] = ['가'.repeat(1700), '나'.repeat(1700)];
  let posts = 0;
  h.api.before = call => { if (call.startsWith('POST') && ++posts === 2) throw new RateLimited(2_000, false, 'fixture'); };
  await h.reply(id, `${first}\n\n${second}`);
  await h.react();
  assert.deepEqual(h.api.take(), [post(first!, id), post(second!, '-')]);
  h.f.advance(3_000);
  await h.send();
  await h.react();
  assert.deepEqual(h.api.take(), [post(second!, '-'), `DELETE 👀 ${id}`, `PUT ✅ ${id}`]);
  assert.deepEqual(await h.rows(), []);
  await h.react();
  assert.deepEqual(h.api.take(), []);
});

test('반응이 멈춰 있어도 다음 부탁은 바로 접수돼 감독으로 간다', async () => {
  const h = await setup();
  const first = await h.ask();
  let release!: () => void;
  h.api.before = () => new Promise<void>(resolve => { release = resolve; });
  const stuck = h.reactions.step();
  while (!h.api.calls.length) await new Promise(resolve => setTimeout(resolve, 5));
  const kicks = h.kicks.length;
  const second = await h.ask('하나 더 봐 줘');
  assert.equal(h.kicks.length, kicks + 1);
  assert.deepEqual(h.api.take(), [`PUT 👀 ${first}`]);
  h.api.before = () => {};
  release();
  await stuck;
  await h.react();
  assert.deepEqual(h.api.take(), [`PUT 👀 ${second}`]);
});

test('답하지 못한 끝(막힌 답, 실패 안내, 취소, 감독의 거절, 만료)에는 ✅ 없이 👀만 지운다', async () => {
  const failed = '지금은 답하지 못했어요. 모델 사용이 제한돼 있어요.';
  const cases: [string, (h: Awaited<ReturnType<typeof setup>>, id: string) => Promise<unknown>, (id: string) => string[]][] = [
    ['막힌 답', (h, id) => h.reply(id, '담당자는 someone@example.com 이에요'), id => [post(REPLY_NOTICE_TEXT.secret, id)]],
    ['올리브의 실패 안내', (h, id) => h.reply(id, failed), id => [post(failed, id)]],
    ['올리브의 비밀 안내', (h, id) => h.reply(id, REPLY_NOTICE_TEXT.secret), id => [post(REPLY_NOTICE_TEXT.secret, id)]],
    ['만료', async h => { h.f.advance(168 * 3_600_000); }, () => []],
  ];
  for (const [name, end, posts] of cases) {
    const h = await setup();
    const id = await h.ask();
    await h.react();
    h.api.take();
    await end(h, id);
    await h.publish();
    await h.react();
    assert.deepEqual(h.api.take(), [...posts(id), `DELETE 👀 ${id}`], name);
    assert.deepEqual(await h.rows(), [], name);
    await opened.pop()!.pg.close();
  }
  const h = await setup();
  const id = await h.ask();
  await h.react();
  const cancel = h.say('취소');
  assert.equal((await h.front.receive(cancel)).outcome, 'cancel');
  await h.publish();
  await h.react();
  assert.deepEqual(h.api.take(), [`PUT 👀 ${id}`, post(FRONT_TEXT.cancelled, cancel.id), `DELETE 👀 ${id}`], '취소 말에는 반응이 없다');
  const refused = h.say('다른 것도 봐 줘');
  await h.front.receive(refused);
  await h.react();
  await settleJob(h.db, 'front_input_jobs', (await inputByMessage(h.db, refused.id))!.jobId, 'refused', h.f.now());
  await h.react();
  assert.deepEqual(h.api.take(), [`PUT 👀 ${refused.id}`, `DELETE 👀 ${refused.id}`]);
});

test('진단의 시작 글 뒤에는 👀를 두고, 조사 메모가 올라가면 ✅로 바꾼다. 메모가 막히거나 오지 않으면 👀만 지운다', async () => {
  const h = await setup();
  const [done, blocked, silent] = [await h.ask(), await h.ask(), await h.ask()];
  await h.react();
  for (const id of [done, blocked, silent]) await h.reply(id, START);
  await h.react(h.boot());
  assert.deepEqual(h.api.take().filter(call => !call.startsWith('POST')), [done, blocked, silent].map(id => `PUT 👀 ${id}`));
  await h.reply(done, MEMO);
  await h.reply(blocked, '담당자는 someone@example.com 이에요');
  await h.react();
  assert.deepEqual(h.api.take(), [post(MEMO, done), `DELETE 👀 ${done}`, `PUT ✅ ${done}`, `DELETE 👀 ${blocked}`]);
  h.f.advance(PASSED_OVER_AFTER_MS);
  await h.react();
  assert.deepEqual(h.api.take(), [], '마지막 말은 뒤에 온 답이 없어 넘어간 것이 아니다');
  h.f.advance(FOLLOW_UP_MS);
  await h.react();
  assert.deepEqual(h.api.take(), [`DELETE 👀 ${silent}`]);
});

test('👀가 거절되면 접수 글로 한 번만 대신하고, 다시 떠도 되풀이하지 않는다', async () => {
  for (const [status, reason] of [[403, 'forbidden'], [404, 'not_found'], [400, 'rejected']] as const) {
    const h = await setup();
    const id = await h.ask();
    h.api.before = call => { if (call.startsWith('PUT')) throw new DiscordRejected(status); };
    await h.react();
    await h.publish();
    await h.react(h.boot());
    await h.publish();
    assert.deepEqual(h.api.take(), [`PUT 👀 ${id}`, post(FRONT_TEXT.accepted, id)], String(status));
    assert.match(h.reactions.metrics(), new RegExp(`homelab_bot_front_ack_fallback_total\\{reason="${reason}"\\} 1\\n`));
    assert.deepEqual(h.logs.filter(row => row.event === 'front_ack_fallback'), [{ event: 'front_ack_fallback', fields: { reason } }]);
    await h.reply(id, MEMO);
    await h.react();
    assert.deepEqual(h.api.take(), [post(MEMO, id)]);
    await opened.pop()!.pg.close();
  }
});

test('결과를 모르는 실패는 세 번까지 다시 하고 글로 한 번 대신하며, 붙었을 수 있는 👀는 끝에서 지운다', async () => {
  const h = await setup();
  const id = await h.ask();
  h.api.before = call => { if (call.startsWith('PUT')) throw new Error('discord_request_failed'); };
  for (let i = 0; i < 10; i++) { await h.react(); await h.publish(); h.f.advance(5_000); }
  assert.deepEqual(h.api.take(), [`PUT 👀 ${id}`, `PUT 👀 ${id}`, `PUT 👀 ${id}`, post(FRONT_TEXT.accepted, id)]);
  h.api.before = () => {};
  await h.reply(id, MEMO);
  await h.react();
  assert.deepEqual(h.api.take(), [post(MEMO, id), `DELETE 👀 ${id}`, `PUT ✅ ${id}`]);
});

test('429는 기다렸다 다시 달고 답 게시를 막지 않는다. 30초를 넘기면 글로 대신한다. 전체 제한은 글 없이 기다린다', async () => {
  const h = await setup();
  const failing = (error: () => Error) => { let once = true; h.api.before = call => { if (once && call.startsWith('PUT')) { once = false; throw error(); } }; };
  const short = await h.ask();
  failing(() => new RateLimited(5_000, false, 'fixture'));
  await h.react();
  assert.equal(await h.f.store.discordPauseUntil(CHAT.channel), 0);
  h.f.advance(4_999);
  await h.react();
  assert.deepEqual(h.api.take(), [`PUT 👀 ${short}`]);
  h.f.advance(1);
  await h.react();
  assert.deepEqual(h.api.take(), [`PUT 👀 ${short}`]);
  const long = await h.ask();
  failing(() => new RateLimited(60_000, false, 'fixture'));
  await h.react();
  await h.publish();
  assert.deepEqual(h.api.take(), [`PUT 👀 ${long}`, post(FRONT_TEXT.accepted, long)]);
  const all = await h.ask();
  failing(() => new RateLimited(60_000, true));
  await h.react();
  h.f.advance(59_999);
  await h.react();
  assert.deepEqual(h.api.take(), [`PUT 👀 ${all}`]);
  h.f.advance(1);
  await h.react();
  await h.publish();
  assert.deepEqual(h.api.take(), [`PUT 👀 ${all}`]);
});

test('반응이 401을 받으면 접수를 글로 알리고 답도 그대로 나간다. ✅는 다시 뜬 뒤에 단다', async () => {
  const h = await setup();
  h.api.before = call => { if (/^(PUT|DELETE)/.test(call)) throw new DiscordUnauthorized(); };
  const first = await h.ask();
  await h.react();
  const second = await h.ask('하나 더 봐 줘');
  await h.react();
  await h.publish();
  assert.deepEqual(h.api.take(), [`PUT 👀 ${first}`, post(FRONT_TEXT.accepted, first), post(FRONT_TEXT.accepted, second)], '멈춘 전송은 둘째 요청을 보내지 않는다');
  assert.match(h.reactions.metrics(), /homelab_bot_front_ack_fallback_total\{reason="unauthorized"\} 2\n/);
  await h.reply(first, MEMO);
  await h.reply(second, MEMO);
  for (let i = 0; i < 3; i++) { await h.react(); await h.publish(); h.f.advance(60_000); }
  assert.deepEqual(h.api.take(), [post(MEMO, first), post(MEMO, second)]);
  h.api.before = () => {};
  await h.react(h.boot());
  assert.deepEqual(h.api.take(), [`PUT ✅ ${first}`, `PUT ✅ ${second}`]);
  assert.deepEqual(await h.rows(), []);
});

test('접수를 알리지 못한 채 끝나면 접수 글을 한 번 낸다. 답이나 안내가 이미 보였거나 관리자가 거뒀으면 내지 않는다', async () => {
  const failed = '지금은 답하지 못했어요. 모델을 쓰는 중에 오류가 났어요.';
  const told = (id: string) => [post(FRONT_TEXT.accepted, id)];
  type Harness = Awaited<ReturnType<typeof setup>>;
  const refuse = async (h: Harness, id: string) => settleJob(h.db, 'front_input_jobs', (await inputByMessage(h.db, id))!.jobId, 'refused', h.f.now());
  // queued: 감독이 먼저 큐에 넣었는가. 반응 루프는 끝난 뒤에야 처음 돈다.
  const cases: [string, boolean, (h: Harness, id: string) => Promise<unknown>, (id: string) => string[]][] = [
    ['감독이 바로 거절', false, refuse, told],
    ['만료', true, async h => { h.f.advance(168 * 3_600_000); }, told],
    ['막힌 답의 안내', true, (h, id) => h.reply(id, '담당자는 someone@example.com 이에요'), id => [post(REPLY_NOTICE_TEXT.secret, id)]],
    ['올리브의 실패 안내', true, (h, id) => h.reply(id, failed), id => [post(failed, id)]],
    ['앞쪽만 나간 답', true, async (h, id) => {
      let posts = 0;
      h.api.before = call => { if (call.startsWith('POST') && ++posts === 2) throw new DiscordRejected(403); };
      await h.reply(id, `${'가'.repeat(1700)}\n\n${'나'.repeat(1700)}`);
    }, id => [post('가'.repeat(40), id), post('나'.repeat(40), '-'), post(REPLY_NOTICE_TEXT.partial, id)]],
    ['취소', true, async h => { await h.front.receive(h.say('취소')); }, () => []],
    ['권한 철회', true, h => h.db.query('INSERT INTO denied_actors(actor_id, created_at) VALUES ($1, $2)', [OWNER, h.f.now()]), () => []],
  ];
  for (const [name, queued, end, expected] of cases) {
    const h = await setup();
    const message = h.say('배포 하나 봐 줘');
    await h.front.receive(message);
    if (queued) await settleJob(h.db, 'front_input_jobs', (await inputByMessage(h.db, message.id))!.jobId, 'queued', h.f.now());
    await end(h, message.id);
    await h.react();
    await h.publish();
    h.f.advance(NOTICE_LOOK_MS);
    await h.react(h.boot());
    await h.publish();
    assert.deepEqual(h.api.take().filter(call => !call.includes(FRONT_TEXT.cancelled)), expected(message.id), name);
    assert.deepEqual(await h.rows(), [], name);
    await opened.pop()!.pg.close();
  }
  // 첫 요청의 결과를 모르는 사이 끝났다. 붙었을 수 있는 👀도 지운다.
  const h = await setup();
  const id = await h.ask();
  h.api.before = call => { if (call.startsWith('PUT')) throw new Error('fixture_reset'); };
  await h.react();
  h.api.before = () => {};
  h.f.advance(168 * 3_600_000);
  await h.react();
  await h.publish();
  assert.deepEqual(h.api.take(), [`PUT 👀 ${id}`, `DELETE 👀 ${id}`, post(FRONT_TEXT.accepted, id)]);
});

test('👀가 미뤄진 사이 실패 안내가 나갔으면 접수 글을 뒤늦게 붙이지 않는다', async () => {
  const h = await setup();
  const id = await h.ask();
  h.api.before = call => { if (call.startsWith('PUT')) throw new RateLimited(5_000, false, 'fixture'); };
  await h.react();
  await h.reply(id, '담당자는 someone@example.com 이에요');
  h.f.advance(5_000);
  await h.react();
  await h.publish();
  h.f.advance(NOTICE_LOOK_MS);
  await h.react();
  await h.publish();
  assert.deepEqual(h.api.take(), [`PUT 👀 ${id}`, post(REPLY_NOTICE_TEXT.secret, id)]);
  assert.deepEqual(await h.rows(), []);
});

test('기다리던 거절 안내가 막히면 접수 글을 한 번 낸다. 안내가 늦게라도 나가거나 그사이 거뒀으면 내지 않는다', async () => {
  const RISKY = '담당자는 someone@example.com 이에요';
  const notice = (id: string) => post(REPLY_NOTICE_TEXT.secret, id);
  type Harness = Awaited<ReturnType<typeof setup>>;
  // 안내의 POST에만 429를 주고 한 번씩 보낸다. 셋이면 막힌다.
  const limited = async (h: Harness, times: number) => {
    for (let i = 0; i < times; i++) {
      h.api.before = call => { if (call.startsWith('POST')) throw new RateLimited(1_000, false, 'fixture'); };
      await h.publish();
      h.f.advance(1_500);
      await h.react();
    }
    h.api.before = () => {};
  };
  const states = async (h: Harness) => (await h.db.query<{ state: string }>("SELECT state FROM outbox WHERE idempotency_key LIKE 'front-refused:%'")).rows.map(row => row.state);
  const stop = (h: Harness) => h.db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,'stop_prepared','cli',$1)", [h.f.now()]);
  // first: 첫 👀가 받는 오류. meanwhile: 안내가 대기인 것을 반응 루프가 본 뒤의 일. after: 그 뒤에 Discord에 닿는 요청.
  const cases: [string, () => Error, (h: Harness) => Promise<unknown>, string, (id: string) => string[]][] = [
    ['429 세 번으로 막힘', () => new RateLimited(5_000, false, 'fixture'), h => limited(h, 3), 'blocked', id => [notice(id), notice(id), notice(id), post(FRONT_TEXT.accepted, id)]],
    ['정지로 막힘', () => new RateLimited(5_000, false, 'fixture'), stop, 'blocked', id => [post(FRONT_TEXT.accepted, id)]],
    ['늦게 나감', () => new RateLimited(5_000, false, 'fixture'), h => limited(h, 2), 'sent', id => [notice(id), notice(id), notice(id)]],
    ['막히기 전에 권한 철회', () => new RateLimited(5_000, false, 'fixture'),
      h => h.db.query('INSERT INTO denied_actors(actor_id, created_at) VALUES ($1, $2)', [OWNER, h.f.now()]), 'blocked', () => []],
    ['붙었는지 모르는 👀', () => new Error('fixture_reset'), stop, 'blocked', id => [`DELETE 👀 ${id}`, post(FRONT_TEXT.accepted, id)]],
  ];
  for (const [name, first, meanwhile, state, after] of cases) {
    const h = await setup();
    const id = await h.ask();
    h.api.before = call => { if (call.startsWith('PUT')) throw first(); };
    await h.react();
    h.api.before = () => {};
    await h.reply(id, RISKY);
    h.f.advance(5_000);
    await h.react();
    assert.deepEqual([h.api.take(), await states(h)], [[`PUT 👀 ${id}`], ['pending']], name);
    await meanwhile(h);
    for (let i = 0; i < 3; i++) { await h.publish(); h.f.advance(NOTICE_LOOK_MS); await h.react(h.boot()); }
    await h.publish();
    assert.deepEqual([h.api.take(), await states(h), await h.rows()], [after(id), [state], []], name);
    await opened.pop()!.pg.close();
  }
});

test('👀가 거절됐는데 다른 답의 거절 안내가 대기 중이면 👀를 되풀이하지 않고 안내의 끝을 본 뒤 접수 글을 정한다', async () => {
  const h = await setup();
  const id = await h.ask();
  await h.reply(id, '담당자는 someone@example.com 이에요');
  await h.offer(id, MEMO);
  h.api.before = call => { if (call.startsWith('PUT')) throw new DiscordRejected(403); };
  for (let i = 0; i < 3; i++) { await h.react(); h.f.advance(NOTICE_LOOK_MS); }
  assert.deepEqual([h.api.take(), await h.outbox()], [[`PUT 👀 ${id}`], [REPLY_NOTICE_TEXT.secret]]);
  await h.db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,'stop_prepared','cli',$1)", [h.f.now()]);
  await h.publish();
  await h.react();
  await h.publish();
  assert.deepEqual([h.api.take(), await h.rows()], [[post(FRONT_TEXT.accepted, id)], []]);
  assert.match(h.reactions.metrics(), /homelab_bot_front_ack_fallback_total\{reason="forbidden"\} 1\n/);
});

test('거절 안내가 두 시간 안에 끝나지 않으면 게시된 글이 없을 때만 접수 글을 한 번 낸다', async () => {
  for (const [name, arrived, seen, last] of [
    ['게시 전에 연결이 끊김', false, FRONT_TEXT.accepted, 'blocked'],
    ['게시됐고 확정만 실패함', true, REPLY_NOTICE_TEXT.secret, 'sent'],
  ] as const) {
    const h = await setup();
    const id = await h.ask();
    h.api.before = call => {
      if (call.startsWith('PUT')) throw new RateLimited(5_000, false, 'fixture');
      if (!arrived) throw new Error('fixture_reset');
    };
    await h.react();
    await h.reply(id, '담당자는 someone@example.com 이에요');
    h.api.loseResponse = arrived;
    await h.publish();
    h.api.before = () => {};
    // 게시자는 글을 만든 뒤의 확정이 실패하면 받은 글 ID를 적은 채 결과 모름으로 둔다.
    if (arrived) await h.db.query('UPDATE outbox SET external_id = $1', [h.api.posted[0]!.id]);
    const notice = async () => (await h.db.query<{ state: string }>("SELECT state FROM outbox WHERE idempotency_key LIKE 'front-refused:%'")).rows.map(row => row.state);
    h.f.advance(FOLLOW_UP_MS - 1);
    await h.react();
    await h.publish();
    assert.deepEqual([h.api.take(), await notice(), (await h.rows()).length], [[`PUT 👀 ${id}`, post(REPLY_NOTICE_TEXT.secret, id)], ['unknown'], 1], name);
    h.f.advance(NOTICE_LOOK_MS);
    for (let i = 0; i < 2; i++) { await h.react(h.boot()); await h.publish(); }
    assert.deepEqual([h.api.take(), await h.rows()], [arrived ? [] : [post(FRONT_TEXT.accepted, id)], []], name);
    // 안내의 대조가 끝난 뒤에도 관리자가 보는 글은 하나다.
    h.f.advance(24 * 3_600_000);
    await h.reconcile();
    await h.react();
    await h.publish();
    assert.deepEqual([h.api.posted.map(message => message.content.split('\n')[0]), await notice(), h.api.take()], [[seen], [last], []], name);
    await opened.pop()!.pg.close();
  }
});

test('행을 읽고 답의 상태를 읽는 사이에 나간 실패 안내와 시작 글을 답으로 보지 않는다', async () => {
  for (const [text, after] of [['지금은 답하지 못했어요. 모델을 쓰는 중에 오류가 났어요.', (id: string) => [`DELETE 👀 ${id}`]], [START, () => []]] as const) {
    const h = await setup();
    const id = await h.ask();
    await h.react();
    let once = true;
    const between: Database = { transaction: h.db.transaction, query: async (sql, params) => {
      const rows = await h.db.query(sql, params);
      if (once && sql.startsWith('SELECT key, value')) { once = false; await h.reply(id, text); }
      return rows as never;
    } };
    h.api.take();
    await h.react(h.boot(between));
    await h.react();
    assert.deepEqual(h.api.take(), [post(text, id), ...after(id)]);
    await opened.pop()!.pg.close();
  }
});

test('정리가 끝난 말이 다시 와도 반응 행을 만들지 않는다', async () => {
  const h = await setup();
  const message = h.say('배포 하나 봐 줘');
  await h.front.receive(message);
  await settleJob(h.db, 'front_input_jobs', (await inputByMessage(h.db, message.id))!.jobId, 'queued', h.f.now());
  await h.react();
  await h.reply(message.id, '지금은 답하지 못했어요. 모델을 쓰는 중에 오류가 났어요.');
  await h.react();
  h.api.take();
  assert.equal((await h.front.receive(message)).outcome, 'submitted');
  assert.deepEqual(await h.rows(), []);
  await h.react();
  assert.deepEqual(h.api.take(), []);
});

test('취소가 먼저 적혔으면 그 뒤에 게시가 확정된 답에도, 다시 하는 ✅에도 ✅를 달지 않는다', async () => {
  const h = await setup();
  const flying = await h.ask();
  await h.react();
  h.api.take();
  h.api.before = async call => { if (call.startsWith(`POST ${MEMO}`)) await h.front.receive(h.say('취소')); };
  await h.reply(flying, MEMO);
  h.api.before = () => {};
  await h.react();
  assert.deepEqual(h.api.take(), [post(MEMO, flying), `DELETE 👀 ${flying}`]);
  // 답이 확정된 뒤 👀를 지우는 요청의 응답을 기다리는 사이에 거뒀다.
  h.f.advance(1);
  const clearing = await h.ask();
  await h.react();
  await h.reply(clearing, MEMO);
  h.api.take();
  h.api.before = async call => { if (call.startsWith('DELETE')) await h.front.receive(h.say('취소')); };
  await h.react();
  h.api.before = () => {};
  assert.deepEqual([h.api.take(), await h.rows()], [[`DELETE 👀 ${clearing}`], []]);
  // 취소는 가장 늦게 받은 부탁을 거둔다. 받은 때가 같으면 차례가 정해지지 않는다.
  h.f.advance(1);
  const retried = await h.ask();
  await h.react();
  await h.reply(retried, MEMO);
  h.api.before = call => { if (call.startsWith('PUT ✅')) throw new Error('fixture_reset'); };
  await h.react();
  h.api.before = () => {};
  await h.front.receive(h.say('취소'));
  h.api.take();
  h.f.advance(5_000);
  await h.react();
  assert.deepEqual(h.api.take(), []);
  assert.deepEqual(await h.rows(), []);
});

test('시작 글이 나간 부탁은 뒤의 부탁에 답이 와도 기다리고, 시작 글의 게시가 거절되면 바로 👀를 지운다', async () => {
  const h = await setup();
  const slow = await h.ask();
  await h.react();
  await h.reply(slow, START);
  h.f.advance(1_000);
  const next = await h.ask('아 그리고 이것도');
  await h.react();
  h.f.advance(1_000);
  await h.reply(next, '둘째 답이에요.');
  await h.react();
  h.api.take();
  h.f.advance(PASSED_OVER_AFTER_MS + PASSED_OVER_LOOK_MS);
  await h.react();
  assert.deepEqual(h.api.take(), []);
  await h.reply(slow, MEMO);
  await h.react();
  assert.deepEqual(h.api.take(), [post(MEMO, slow), `DELETE 👀 ${slow}`, `PUT ✅ ${slow}`]);
  const blocked = await h.ask();
  await h.react();
  await h.reply(blocked, '조사를 시작했어요. 담당자는 someone@example.com 이에요');
  await h.react();
  await h.publish();
  assert.deepEqual(h.api.take(), [`PUT 👀 ${blocked}`, `DELETE 👀 ${blocked}`, post(REPLY_NOTICE_TEXT.secret, blocked)]);
});

test('기다리는 말이 있는 바퀴에 답의 누적 이력을 훑는 조회는 간격마다 한 번이고, 답이 온 말만 남으면 없다', async () => {
  const h = await setup();
  const id = await h.ask();
  await h.react();
  let scans = 0;
  const counted = h.boot({ transaction: h.db.transaction, query: (sql, params) => { if (/max\(i\.created_at\)/.test(sql)) scans++; return h.db.query(sql, params); } });
  for (let i = 0; i < 20; i++) { await counted.step(); h.f.advance(500); }
  assert.equal(scans, 1);
  await counted.step();
  assert.equal(scans, 2);
  await h.reply(id, START);
  h.f.advance(PASSED_OVER_LOOK_MS);
  await counted.step();
  assert.equal(scans, 2);
});

test('끝의 정리가 실패하면 남은 것부터 다시 한다', async () => {
  const h = await setup();
  const id = await h.ask();
  await h.react();
  await h.reply(id, MEMO);
  h.api.take();
  const failures: Record<string, Error[]> = { DELETE: [new Error('discord_request_failed')], PUT: [new RateLimited(1_000, false, 'fixture'), new Error('discord_request_failed')] };
  h.api.before = call => { const error = failures[call.split(' ')[0]!]?.shift(); if (error) throw error; };
  for (let i = 0; i < 6; i++) { await h.react(h.boot()); h.f.advance(5_000); }
  assert.deepEqual(h.api.take(), [`DELETE 👀 ${id}`, `DELETE 👀 ${id}`, `PUT ✅ ${id}`, `PUT ✅ ${id}`, `PUT ✅ ${id}`]);
  assert.deepEqual(await h.rows(), []);
});

test('봇이 꺼진 사이 확정된 답과 반응을 달다 끊긴 말도 다시 뜬 봇이 정리한다', async () => {
  const h = await setup();
  const away = await h.ask();
  await h.react();
  await h.reply(away, MEMO);
  h.api.take();
  await h.react(h.boot());
  assert.deepEqual(h.api.take(), [`DELETE 👀 ${away}`, `PUT ✅ ${away}`]);
  // 👀는 붙었는데 붙었다고 적기 전에 끊겼다.
  const torn = await h.ask();
  const dying: Database = { transaction: h.db.transaction, query: (sql, params) => sql.includes("value - 'lease'") ? Promise.reject(new Error('fixture_killed')) : h.db.query(sql, params) };
  await h.react(h.boot(dying));
  await h.reply(torn, MEMO);
  h.f.advance(30_000);
  await h.react(h.boot());
  assert.deepEqual(h.api.take(), [`PUT 👀 ${torn}`, post(MEMO, torn), `DELETE 👀 ${torn}`, `PUT ✅ ${torn}`]);
  // 반응을 한 번도 달지 못한 채 답이 먼저 확정됐다.
  const late = await h.ask();
  await h.reply(late, MEMO);
  await h.react();
  assert.deepEqual(h.api.take(), [post(MEMO, late), `PUT ✅ ${late}`]);
});

test('결과 모름인 답은 대조로 확정된 뒤에 ✅를 단다', async () => {
  const h = await setup();
  const id = await h.ask();
  await h.react();
  h.api.take();
  h.api.loseResponse = true;
  await h.reply(id, MEMO);
  await h.react();
  assert.deepEqual(h.api.take(), [post(MEMO, id)]);
  await h.sender.sweep();
  await h.react();
  assert.deepEqual(h.api.take(), [`DELETE 👀 ${id}`, `PUT ✅ ${id}`]);
});

test('답이 여럿이면 열린 답이 모두 끝난 뒤 한 번 ✅를 달고, 그 뒤에 온 답에는 더 하지 않는다', async () => {
  const h = await setup();
  const id = await h.ask();
  await h.react();
  h.api.take();
  await h.offer(id, '첫째 답이에요.');
  await h.offer(id, '둘째 답이에요.');
  await h.sender.step();
  await h.react();
  assert.equal(h.api.take().length, 1);
  await h.send();
  await h.react();
  assert.deepEqual(h.api.take().slice(1), [`DELETE 👀 ${id}`, `PUT ✅ ${id}`]);
  await h.reply(id, '셋째 답이에요.');
  await h.react();
  assert.deepEqual(h.api.take(), [post('셋째 답이에요.', id)]);
});

test('두 부탁에 답이 뒤의 것 하나만 오면 뒤의 것에 ✅, 앞의 것은 여유가 지난 뒤 👀만 지운다', async () => {
  const h = await setup();
  const first = await h.ask();
  h.f.advance(1_000);
  const second = await h.ask('아 그리고 이것도');
  await h.react();
  h.api.take();
  h.f.advance(1_000);
  await h.reply(second, '둘 다 봤어요.');
  await h.react();
  assert.deepEqual(h.api.take(), [post('둘 다 봤어요.', second), `DELETE 👀 ${second}`, `PUT ✅ ${second}`]);
  h.f.advance(PASSED_OVER_AFTER_MS - 1);
  await h.react();
  assert.deepEqual(h.api.take(), []);
  h.f.advance(PASSED_OVER_LOOK_MS);
  await h.react();
  assert.deepEqual(h.api.take(), [`DELETE 👀 ${first}`]);
});

test('접수 대신 다른 글이 나가는 말에는 반응하지 않고, 같은 말이 다시 와도 되풀이하지 않는다', async () => {
  const h = await setup();
  const id = h.say('배포 하나 봐 줘');
  await h.front.receive(id);
  await h.react();
  await h.front.receive(id);
  await h.react();
  assert.deepEqual(h.api.take(), [`PUT 👀 ${id.id}`]);
  const admin = h.say('비상 정지 걸어 줘');
  await h.front.receive(admin);
  await h.db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,'stop_prepared','cli',$1)", [h.f.now()]);
  h.f.advance(1);
  const stopped = h.say('이것도 봐 줘');
  await h.front.receive(stopped);
  await h.react();
  await h.publish();
  assert.deepEqual(h.api.take(), [post(FRONT_TEXT.adminOnly, admin.id), post(FRONT_TEXT.stopped, stopped.id)]);
});

test('행에는 ID와 상태만 있고, 앞 이미지의 반응 동기화는 이 행을 읽지도 바꾸지도 않는다', async () => {
  const h = await setup();
  const id = await h.ask('비밀 없는 원문 표지');
  await h.react();
  await h.reply(id, START);
  h.api.take();
  const rows = await h.rows();
  assert.deepEqual(rows.map(row => row.key), [`front-reaction:${id}`]);
  const { kinds, ...rest } = rows[0]!.value;
  assert.deepEqual(rest, { channel: CHAT.channel, since: h.f.now(), next: 0, attempt: 0, eyes: 'on', seen: true });
  assert.deepEqual(Object.values(kinds as object), ['start']);
  const old = new ReactionSync(h.f.store, new DiscordProtocol(h.api.transport(h.f.now), BOT, h.f.now));
  assert.equal(await old.sync(), false);
  assert.deepEqual(h.api.take(), []);
  assert.deepEqual(await h.rows(), rows);
});

test('답 글의 갈래: 시작 알림과 실패 안내만 가르고 결과를 말하는 글은 답이다', () => {
  for (const text of [START, '조사를 시작했어요.', '진단을 바로 시작할게요. 끝나면 알려 드릴게요.', '진단 작업자에게 조사를 맡겼어요. 길면 13분쯤 걸려요.',
    '고치기 시작했어요. 길면 50분쯤 걸리고 PR은 아직 만들지 않아요.']) assert.equal(replyKind(text), 'start', text);
  for (const text of [MEMO, '안녕하세요!', '배포 작업이 3시 20분에 시작됐어요.', '조사해 봤는데 재시작은 5분쯤 걸렸어요.', '백업은 매일 시작해요.',
    `조사를 시작했을 때부터 본 것을 모두 적어요. ${'가'.repeat(400)}`]) assert.equal(replyKind(text), 'answer', text);
  for (const text of ['지금은 답하지 못했어요. 모델을 쓰는 중에 오류가 났어요.',
    '지금은 답할 수 없어요. 이 말은 처리하지 않았으니 나중에 다시 보내 주세요.', REPLY_NOTICE_TEXT.secret]) assert.equal(replyKind(text), 'failed', text);
});
