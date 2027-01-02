import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { DiscordRejected, DiscordUnauthorized, RateLimited } from '../src/contracts.js';
import type { EventInput, Scope } from '../src/contracts.js';
import type pg from 'pg';
import { Postgres } from '../src/database.js';
import type { Database } from '../src/database.js';
import { DiscordProtocol, discordHttpApi } from '../src/discord-protocol.js';
import { DiscordPublisher } from '../src/discord.js';
import { inputByMessage, insertCancel, insertInput, PASSED_OVER_AFTER_MS, raiseExecutionGeneration, raiseSent, settleJob } from '../src/front-input-jobs.js';
import { FRONT_TEXT, FrontIntake, ignoreRequest } from '../src/front-intake.js';
import { LEARN_MARK_KEY } from '../src/front-learn-types.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import type { FrontRawPort } from '../src/front-olive-desk.js';
import { CANCELLED_TEXT, FOLLOW_UP_MS, FrontReactions, NOTICE_LOOK_MS, PASSED_OVER_LOOK_MS, replyKind, SETTLE_ATTEMPTS } from '../src/front-reactions.js';
import { FrontReplies } from '../src/front-replies.js';
import { FrontReplySender } from '../src/front-reply-sender.js';
import type { ReplyChannel } from '../src/front-reply-sender.js';
import { REPLY_NOTICE_TEXT } from '../src/front-reply-notice.js';
import { digestOf } from '../src/olive-control-canonical.js';
import { ReactionSync } from '../src/reactions.js';
import { recordForget } from '../src/front-forgets.js';
import { cancelledAfterText, CANCELLED_REPLIED_TEXT } from '../src/front-reactions.js';
import { InputFollower } from '../src/olive-link-input.js';
import { Store } from '../src/store.js';
import { FrontWordOutcomes, UNKNOWN_WHYS } from '../src/front-word-outcomes.js';
import { REFUSED_NOTICE_ATTEMPTS, REFUSED_NOTICE_WITHIN_MS, REFUSED_TEXT } from '../src/front-refused-notice.js';
import { fixture, localDatabase } from './helpers.js';

// 현관의 반응: 접수는 👀, 답의 마지막 쪽이 확정되면 👀를 지우고 ✅. 단언은 Discord로 나간 요청의 차례와 대상으로 한다.

const BOT = '900000000000000001';
const OWNER = 'fixture-owner';
const CHAT: Scope = { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-chat', parent: null };
const START = '조사를 시작했습니다. 보통 5분 안에 끝나고 길면 13분쯤 걸려요. 그동안 보낸 다른 말은 조사가 끝난 뒤에 답할게요.';
const MEMO = '메모리 상한에 걸려 다시 시작됐어요.';
// 시작 알림의 낱말이 든 결과.
const RESTORED = '조사를 시작했을 때 이미 복구된 상태였어요.';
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
  // 반응이 달리거나 지워진 뒤에 부른다. 던지면 관리자의 화면은 바뀌었는데 봇은 결과를 모른다.
  reacted: (call: string) => void = () => {};
  // 관리자가 화면에서 보는 봇의 반응.
  readonly #shown = new Map<string, Set<string>>();
  marks = (message: string): string => [...this.#shown.get(message) ?? []].join('');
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
      const shown = this.#shown.get(parts[4]!) ?? new Set<string>();
      this.#shown.set(parts[4]!, shown);
      if (method === 'PUT') shown.add(parts[6]!); else shown.delete(parts[6]!);
      this.reacted(call);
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

async function setup(options: { withoutRef?: boolean; learns?: boolean; erases?: boolean } = {}) {
  const local = await localDatabase();
  opened.push(local);
  const { db } = local;
  const f = await fixture(db);
  await raiseExecutionGeneration(db, 3, f.now());
  const logs: { event: string; fields: unknown }[] = [];
  const log = (event: string, fields?: Record<string, unknown>) => { logs.push({ event, fields }); };
  const raw: FrontRawPort = { put: async (bytes, receivedAt) => ({ ref: `front-raw/${randomUUID()}`, digest: sha256(Buffer.from(bytes)), expiresAt: receivedAt + 168 * 3_600_000 }),
    forget: async () => true, read: async () => null, held: async () => false, purgeExpired: async () => ({ purged: 0, overdue: 0, unreadable: 0, complete: true }), metrics: () => '', close: async () => {} };
  const desk = new FrontOliveDesk(db, raw, f.now, log, { setInterval: () => 0, clearInterval: () => {} }, 1, options.learns, options.erases);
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
  const sender = new FrontReplySender({ db, link: { replyChannel: () => channel }, gate: f.gate, store: f.store, discord: () => protocol, now: f.now, log, withoutRef: options.withoutRef });
  const publisher = new DiscordPublisher(f.store, f.gate, protocol, log, true, false, undefined, options.withoutRef);
  const front = new FrontIntake(f.store, f.gate, f.reader, undefined, log, desk, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, options.erases);
  // 부를 때마다 새로 만들면 봇이 다시 뜬 것과 같다. 전송도 새것이고 반응만 쓴다(조립은 front-input-f10a의 진입점 시험이 본다).
  const boot = (over: Database = db, learns = options.learns === true) => {
    const own = connect();
    return new FrontReactions({ db: over, store: f.store, discord: () => own, now: f.now, log, learns, erases: options.erases });
  };
  const reactions = boot();
  const say = (text: string, options: Partial<EventInput> = {}): EventInput =>
    ({ id: String(ids++), actor: OWNER, scope: CHAT, kind: 'message', text: `<@${BOT}> ${text}`, mention: true, botUser: BOT, ...options });
  const h = {
    db, f, api, logs, kicks, front, sender, reactions, boot, say, desk,
    // 부탁 하나를 받고 감독이 큐에 넣었다고 적는다.
    async ask(text = '배포 하나 봐 줘'): Promise<string> {
      const message = say(text);
      assert.equal((await front.receive(message)).outcome, 'submitted');
      await settleJob(db, 'front_input_jobs', (await inputByMessage(db, message.id))!.jobId, 'queued', f.now());
      return message.id;
    },
    // 감독이 아직 답하지 않은 부탁 하나.
    async open(text = '배포 하나 봐 줘'): Promise<string> {
      const message = say(text);
      assert.equal((await front.receive(message)).outcome, 'submitted');
      return message.id;
    },
    // 새 연결의 링크가 열린 입력을 한 바퀴 싣고, 감독은 모두 이 결과로 답한다. 부를 때마다 다시 이은 것과 같다.
    async link(outcome = 'refused', store: Store = f.store): Promise<void> {
      const follower = new InputFollower({ db, store, log, now: f.now, resendMinMs: 0, resendMaxMs: 0 }, { closed: () => false, agreed: () => true,
        request: async () => ({ status: { state: 'confirmed', result: { outcome } } }) });
      follower.kick();
      await follower.settled();
    },
    // 정지했다 풀려 세대가 바뀌었다. 앞 세대에 받아 아직 싣지 못한 부탁은 다음 바퀴에 lapsed다.
    async restart(): Promise<void> {
      for (const phase of ['stop_prepared', 'stopped', 'release_prepared', 'released']) {
        await db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,$1,'cli',$2)", [phase, f.now()]);
      }
    },
    outcome: async (message: string) => (await inputByMessage(db, message))!.outcome,
    // 게시와 반응 정리를 안내의 끝을 다시 볼 만큼 되풀이한다.
    async settleAll(learns?: boolean): Promise<void> { for (let i = 0; i < 4; i++) { await h.publish(); await h.react(h.boot(db, learns)); f.advance(NOTICE_LOOK_MS); } await h.publish(); },
    // 감독이 답 글 하나를 냈다. 보내지는 않는다.
    async offer(message: string, text: string, purpose: 'answer' | 'start' = 'answer'): Promise<void> {
      const bytes = Buffer.from(JSON.stringify({ v: 1, text }));
      contents.set(sha256(bytes), bytes);
      const body = { job_id: randomUUID(), input_job_id: (await inputByMessage(db, message))!.jobId, purpose, candidate_digest: sha256(bytes), stop_generation: 0, execution_generation: 3 };
      assert.deepEqual(await ledger.receive({ job_id: body.job_id, action: 'reply_candidate', request_digest: digestOf(body) }, body), { state: 'pending' });
    },
    async send(): Promise<void> { for (let i = 0; i < 20 && await sender.step(); i++) { /* 한 바퀴씩 */ } },
    async reply(message: string, text: string, purpose: 'answer' | 'start' = 'answer'): Promise<void> { await h.offer(message, text, purpose); await h.send(); },
    async react(over = reactions): Promise<void> { for (let i = 0; i < 20 && await over.step(); i++) { /* 한 바퀴씩 */ } },
    // 마지막 부탁을 거두는 말. 취소 갈래로 갔는지만 본다.
    async cancel(text = '취소'): Promise<string> {
      const message = say(text);
      assert.equal((await front.receive(message)).outcome, 'cancel');
      return message.id;
    },
    // 답장으로 단 "취소". Discord 프레임처럼 봇의 글에 단 답장에만 replyTo가 있다.
    async cancelReply(target: string, extra: Partial<EventInput> = {}): Promise<{ id: string; result: unknown }> {
      const message = say('취소', { reply: true, replyToMessage: target, ...(api.posted.some(row => row.id === target) ? { replyTo: target } : {}), ...extra });
      const heard = await front.receive(message);
      assert.equal(heard.outcome, 'cancel');
      return { id: message.id, result: (heard as { result: unknown }).result };
    },
    // 두 쪽짜리 글이 나갔는지 모른 채 거절됐고, 그 뒤에 앞의 found쪽을 찾았다.
    async foundLate(message: string, found: number, purpose: 'answer' | 'start' = 'answer'): Promise<void> {
      const jobId = randomUUID();
      await db.query('INSERT INTO front_output_jobs(job_id,action,request_digest,input_job_id,candidate_digest,purpose,stop_generation,execution_generation,received_at,deadline_at,next_attempt_at,page_count,state)'
        + " VALUES ($1,'reply_candidate',$2,$3,$2,$4,0,3,$5,$6,$5,2,'open')", [jobId, 'b'.repeat(64), (await inputByMessage(db, message))!.jobId, purpose, f.now(), f.now() + 3_600_000]);
      for (const index of [0, 1]) await db.query("INSERT INTO front_reply_pages(job_id,page_index,delivery_key,page_digest,state,available_at,created_at) VALUES ($1,$2,$3,$4,'pending',$5,$5)",
        [jobId, index, `olive-reply:${jobId}:${index}`, 'c'.repeat(64), f.now()]);
      await db.query("UPDATE front_reply_pages SET state = 'unknown' WHERE job_id = $1", [jobId]);
      await db.query("UPDATE front_output_jobs SET state = 'confirmed', outcome = 'refused', refusal = 'generation_mismatch', settled_at = $2 WHERE job_id = $1", [jobId, f.now()]);
      await db.query("UPDATE front_reply_pages SET state = 'sent', external_id = '9' || page_index WHERE job_id = $1 AND page_index < $2", [jobId, found]);
    },
    // 취소를 적은 부탁의 글 ID.
    withdrawn: async () => (await db.query<{ id: string }>('SELECT i.message_id AS id FROM front_input_cancels c JOIN front_input_jobs i ON i.job_id = c.input_job_id ORDER BY i.message_id')).rows.map(row => row.id),
    // 관리자의 화면: 부탁의 반응, 취소 말의 반응, 취소 말에 답장한 글.
    screen: async (asked: string, cancelled: string) => [api.marks(asked), api.marks(cancelled),
      (await db.query<{ content: string }>("SELECT payload->>'content' AS content FROM outbox WHERE payload->>'replyTo' = $1", [cancelled])).rows.map(row => row.content)],
    cancelRows: async () => (await db.query<{ value: Record<string, unknown> }>("SELECT value FROM controls WHERE key LIKE 'front-cancel-mark:%' ORDER BY key")).rows.map(row => row.value),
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

test('지우기 확인 글이 나간 부탁은 답 글이 없어도 👀가 ✅로 바뀌고, 그 뒤의 취소는 이미 답한 부탁의 취소다. 아직 못 나갔거나 안내만 나갔으면 아니다. 스위치를 끄면 그 기록을 읽지 않는다', async () => {
  const taken = ['🚫', '✅', []], answered = ['✅', '', [cancelledAfterText({})]];
  // 확인 글의 발송함 상태와 대신 낸 안내의 상태, 취소 전의 반응, "취소"의 화면, 답장으로 단 "취소"의 결과.
  for (const [erases, asked, notice, mark, screen, replied] of [
    [true, 'sent', null, '✅', answered, 'none'], [true, 'unknown', null, '👀', taken, 'marked'], [true, 'blocked', 'sent', '', taken, 'none'], [true, 'blocked', 'blocked', '', taken, 'marked'],
    [false, 'sent', null, '👀', taken, 'marked']] as const) {
    for (const reply of [false, true]) {
      const name = JSON.stringify([erases, asked, notice, reply]);
      const h = await setup({ erases });
      const target = await h.ask();
      h.f.advance(1_000);
      const id = await h.ask('이 말은 지워 줄래');
      await h.react();
      // 접수대가 답장한 글을 입력과 함께 적는다.
      assert.deepEqual((await h.db.query('SELECT reply_to_message_id AS id FROM front_input_jobs WHERE message_id = $1', [id])).rows, [{ id: erases ? 'none' : null }]);
      const [card, input, chosen] = [randomUUID(), (await inputByMessage(h.db, id))!.jobId, (await inputByMessage(h.db, target))!.jobId];
      await h.db.query("INSERT INTO front_output_jobs(job_id,action,request_digest,stop_generation,execution_generation,received_at,state,outcome,settled_at) VALUES ($1,'approval_card_request',$2,0,3,$3,'confirmed','shown',$3)", [card, 'b'.repeat(64), h.f.now()]);
      await h.db.query('INSERT INTO front_erase_asks(card_job_id,input_job_id,target_job_id,shown_ids,created_at) VALUES ($1,$2,$3,ARRAY[$3],$4)', [card, input, chosen, h.f.now()]);
      const put = async (key: string, state: string) => {
        await h.f.store.enqueue({ key, actor: OWNER, scope: CHAT, revision: 'at-send', payload: { kind: 'message', channel: CHAT.channel, content: '지어낸 글', classification: 'safe_summary' } });
        return (await h.db.query<{ id: string }>('UPDATE outbox SET state = $2 WHERE idempotency_key = $1 RETURNING id', [key, state])).rows[0]!.id;
      };
      const row = await put(`front-erase-ask:${card}`, asked);
      if (notice) await put(`front-erase-unasked:${row}`, notice);
      await h.react();
      assert.deepEqual([h.api.marks(target), h.api.marks(id)], ['👀', mark], name);
      if (reply) assert.equal((await h.cancelReply(id)).result, replied, name);
      else {
        const cancelled = await h.cancel();
        await h.settleAll();
        assert.deepEqual(await h.screen(id, cancelled), screen, name);
      }
      await opened.pop()!.pg.close();
    }
  }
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

test('답하지 못한 끝(막힌 답, 실패 안내, 취소, 감독의 거절, 만료)에는 ✅ 없이 👀를 지운다', async () => {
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
  h.api.take();
  await h.cancel();
  await h.publish();
  await h.react();
  assert.equal(h.api.take().some(call => call.includes(`✅ ${id}`) || call.startsWith('POST')), false);
  assert.deepEqual([h.api.marks(id), await h.rows()], ['🚫', []]);
  const refused = await h.open('다른 것도 봐 줘');
  await h.react();
  await h.link('refused');
  await h.publish();
  await h.react();
  assert.deepEqual(h.api.take(), [`PUT 👀 ${refused}`, post(REFUSED_TEXT, refused), `DELETE 👀 ${refused}`]);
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

test('ref를 끈 봇은 접수 글, 취소 답, 거절 안내, 답에 ref 없이 글만 보낸다', async () => {
  const h = await setup({ withoutRef: true });
  h.api.before = call => { if (call.startsWith('PUT')) throw new DiscordRejected(403); };
  const id = await h.ask();
  await h.react();
  await h.publish();
  await h.reply(id, MEMO);
  // 받은 때가 같으면 취소가 거둘 부탁이 정해지지 않는다.
  h.f.advance(1);
  await h.ask('하나 더 봐 줘');
  await h.cancel();
  await h.react();
  await h.publish();
  await h.open('다른 것도 봐 줘');
  await h.link('refused');
  await h.publish();
  assert.deepEqual(h.api.posted.map(row => row.content), [FRONT_TEXT.accepted, MEMO, CANCELLED_TEXT, REFUSED_TEXT]);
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
  // queued: 감독이 먼저 큐에 넣었는가. 반응 루프는 끝난 뒤에야 처음 돈다.
  const cases: [string, boolean, (h: Harness, id: string) => Promise<unknown>, (id: string) => string[]][] = [
    ['감독이 바로 거절', false, h => h.link('refused'), id => [post(REFUSED_TEXT, id)]],
    ['만료', true, async h => { h.f.advance(168 * 3_600_000); }, told],
    ['막힌 답의 안내', true, (h, id) => h.reply(id, '담당자는 someone@example.com 이에요'), id => [post(REPLY_NOTICE_TEXT.secret, id)]],
    ['올리브의 실패 안내', true, (h, id) => h.reply(id, failed), id => [post(failed, id)]],
    ['앞쪽만 나간 답', true, async (h, id) => {
      let posts = 0;
      h.api.before = call => { if (call.startsWith('POST') && ++posts === 2) throw new DiscordRejected(403); };
      await h.reply(id, `${'가'.repeat(1700)}\n\n${'나'.repeat(1700)}`);
    }, id => [post('가'.repeat(40), id), post('나'.repeat(40), '-'), post(REPLY_NOTICE_TEXT.partial, id)]],
    ['취소', true, async (h, id) => { h.api.before = call => { if (call.endsWith(id)) throw new DiscordRejected(403); }; await h.cancel(); }, id => [`PUT 🚫 ${id}`]],
    ['잊음', true, async (h, id) => recordForget(h.db, { inputJobId: (await inputByMessage(h.db, id))!.jobId, requestMessageId: '1' }, h.f.now()), () => []],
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
    assert.deepEqual(h.api.take().filter(call => call.endsWith(message.id) || call.endsWith('-')), expected(message.id), name);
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

test('감독이 거절했거나 보내지 못하고 끝난 부탁에는 안내가 한 번만 나간다. 다시 이어지거나 다시 뜨거나 같은 말이 다시 와도 되풀이하지 않는다', async () => {
  for (const end of ['refused', 'lapsed'] as const) {
    const h = await setup();
    const message = h.say('배포 하나 봐 줘');
    await h.front.receive(message);
    await h.react();
    if (end === 'lapsed') await h.restart();
    // 두 연결이 같은 행을 겹쳐 끝낸다.
    await Promise.all([h.link(), h.link()]);
    assert.equal(await h.outcome(message.id), end);
    await h.settleAll();
    await h.link();
    await h.front.receive(message);
    await h.settleAll();
    assert.deepEqual(h.api.take(), [`PUT 👀 ${message.id}`, post(REFUSED_TEXT, message.id), `DELETE 👀 ${message.id}`], end);
    assert.deepEqual([await h.outbox(), await h.rows()], [[REFUSED_TEXT], []], end);
    await opened.pop()!.pg.close();
  }
});

test('이 안내가 생기기 전에 거절로 끝난 행에는 링크가 다시 이어지고 봇이 다시 떠도 안내가 나가지 않는다', async () => {
  const h = await setup();
  const ids = [await h.open(), await h.open()];
  await h.react();
  for (const [i, id] of ids.entries()) await settleJob(h.db, 'front_input_jobs', (await inputByMessage(h.db, id))!.jobId, i ? 'lapsed' : 'refused', h.f.now());
  await h.link();
  await h.settleAll();
  assert.deepEqual(h.api.take(), [...ids.map(id => `PUT 👀 ${id}`), ...ids.map(id => `DELETE 👀 ${id}`)]);
  assert.deepEqual(await h.outbox(), []);
});

test('취소했거나 거둔 사람의 부탁, 경보가 맡긴 진단, 받은 지 오래된 부탁에는 거절 안내를 내지 않는다', async () => {
  type Harness = Awaited<ReturnType<typeof setup>>;
  const cases: [string, (h: Harness) => Promise<unknown>, string, boolean][] = [
    ['취소', async h => { await h.front.receive(h.say('취소')); await h.link(); }, 'lapsed', false],
    ['잊음', async h => { await recordForget(h.db, { inputJobId: (await h.db.query<{ job_id: string }>('SELECT job_id FROM front_input_jobs')).rows[0]!.job_id, requestMessageId: '1' }, h.f.now()); await h.link(); }, 'lapsed', false],
    ['거둔 사람', async h => { await h.db.query('INSERT INTO denied_actors(actor_id, created_at) VALUES ($1, $2)', [OWNER, h.f.now()]); await h.link(); }, 'refused', false],
    ['시한 직전의 거절', async h => { h.f.advance(REFUSED_NOTICE_WITHIN_MS - 1); await h.link(); }, 'refused', true],
    ['늦은 거절', async h => { h.f.advance(REFUSED_NOTICE_WITHIN_MS); await h.link(); }, 'refused', false],
    ['늦은 lapsed', async h => { await h.restart(); h.f.advance(REFUSED_NOTICE_WITHIN_MS); await h.link(); }, 'lapsed', false],
  ];
  for (const [name, end, outcome, noticed] of cases) {
    const h = await setup();
    const id = await h.open();
    await h.react();
    await end(h);
    assert.equal(await h.outcome(id), outcome, name);
    assert.equal((await h.outbox()).includes(REFUSED_TEXT), noticed, name);
    await opened.pop()!.pg.close();
  }
  const h = await setup();
  await insertInput(h.db, { messageId: '6999', scope: CHAT, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'c'.repeat(64), receivedAt: h.f.now(), stopGeneration: 0, source: 'alert' }, h.f.now());
  await h.link();
  assert.equal(await h.outcome('6999'), 'refused');
  assert.deepEqual(await h.outbox(), []);
});

test('거절 안내가 나가는 부탁에는 접수 글이 함께 나가지 않는다. 안내가 막힐 때만 접수를 알린 적 없는 부탁에 접수 글을 한 번 낸다', async () => {
  type Harness = Awaited<ReturnType<typeof setup>>;
  const refusing = (status: 400 | 403 | 404) => (call: string) => { if (call.startsWith('PUT')) throw new DiscordRejected(status); };
  const unknown = (call: string) => { if (call.startsWith('PUT')) throw new Error('fixture_reset'); };
  // before: 감독의 거절 앞에 반응 루프가 한 일. eyes: 그때까지 닿은 요청과, 끝에서 지울 👀.
  const cases: [string, (h: Harness) => Promise<unknown>, (id: string) => string[], (id: string) => string[], boolean][] = [
    ['👀 전에 거절', async () => {}, () => [], () => [], true],
    ['👀가 거절돼 접수 글이 발송을 기다림', async h => { h.api.before = refusing(403); await h.react(); }, id => [`PUT 👀 ${id}`], () => [], true],
    ['붙었는지 모르는 👀로 접수 글이 발송을 기다림', async h => { h.api.before = unknown; for (let i = 0; i < 3; i++) { await h.react(); h.f.advance(5_000); } },
      id => [`PUT 👀 ${id}`, `PUT 👀 ${id}`, `PUT 👀 ${id}`], id => [`DELETE 👀 ${id}`], true],
    ['👀가 붙음', h => h.react(), id => [`PUT 👀 ${id}`], id => [`DELETE 👀 ${id}`], false],
  ];
  for (const [name, before, reached, cleared, untold] of cases) for (const blocked of ['', '정지', '429']) {
    const h = await setup();
    const id = await h.open();
    await before(h);
    h.api.before = () => {};
    await h.link();
    if (blocked === '정지') await h.db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,'stop_prepared','cli',$1)", [h.f.now()]);
    if (blocked === '429') h.api.before = call => { if (call.startsWith(`POST ${REFUSED_TEXT.slice(0, 10)}`)) throw new RateLimited(1_000, false, 'fixture'); };
    await h.settleAll();
    const notices = Array.from({ length: { '': 1, 정지: 0, 429: 3 }[blocked]! }, () => post(REFUSED_TEXT, id));
    const label = `${name} ${blocked}`;
    assert.deepEqual(h.api.take().sort(), [...reached(id), ...notices, ...cleared(id), ...(blocked && untold ? [post(FRONT_TEXT.accepted, id)] : [])].sort(), label);
    assert.deepEqual(await h.rows(), [], label);
    await opened.pop()!.pg.close();
  }
});

test('접수의 확정보다 답 글이 먼저 와 있던 부탁이 거절되면 답 글은 나가지 않고 거절 안내만 한 번 나간다', async () => {
  const h = await setup();
  const id = await h.open();
  await h.react();
  await h.reply(id, MEMO);
  await h.link();
  h.f.advance(60_000);
  await h.send();
  await h.settleAll();
  assert.deepEqual(h.api.take(), [`PUT 👀 ${id}`, post(REFUSED_TEXT, id), `DELETE 👀 ${id}`]);
});

test('이미 나간 접수 글은 두고 거절 안내를 그 뒤에 낸다', async () => {
  const h = await setup();
  const id = await h.open();
  h.api.before = call => { if (call.startsWith('PUT')) throw new DiscordRejected(403); };
  await h.react();
  await h.publish();
  await h.link();
  await h.settleAll();
  assert.deepEqual(h.api.take(), [`PUT 👀 ${id}`, post(FRONT_TEXT.accepted, id), post(REFUSED_TEXT, id)]);
});

test('안내를 넣지 못하면 거절도 적지 않고, 다음 바퀴가 둘을 함께 적는다', async () => {
  const h = await setup();
  const id = await h.open();
  const broken: Database = { query: h.db.query.bind(h.db), transaction: fn => h.db.transaction(tx => fn({ transaction: tx.transaction,
    query: (sql, params) => sql.startsWith('INSERT INTO outbox') ? Promise.reject(new Error('fixture_died')) : tx.query(sql, params) })) };
  await h.link('refused', new Store(broken, h.f.now));
  assert.deepEqual([await h.outcome(id), await h.outbox()], [null, []]);
  await h.link();
  assert.deepEqual([await h.outcome(id), await h.outbox()], ['refused', [REFUSED_TEXT]]);
});

test('한 부탁의 안내를 넣지 못해도 뒤의 부탁과 경보 진단은 같은 바퀴에 감독으로 간다. 계속 못 넣으면 안내 없이 끝을 적는다', async () => {
  for (const recovers of [true, false]) {
    const h = await setup();
    const id = await h.open();
    await h.react();
    h.f.advance(1);
    const next = await h.open('하나 더 봐 줘');
    h.f.advance(1);
    await insertInput(h.db, { messageId: '6998', scope: CHAT, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'c'.repeat(64), receivedAt: h.f.now(), stopGeneration: 0, source: 'alert' }, h.f.now());
    const { jobId } = (await inputByMessage(h.db, id))!;
    let broken = true;
    const store = new Store({ query: h.db.query, transaction: fn => h.db.transaction(tx => fn({ transaction: tx.transaction,
      query: (sql, params) => broken && sql.startsWith('INSERT INTO outbox') ? Promise.reject(new Error('fixture_died')) : tx.query(sql, params) })) }, h.f.now);
    const asked: string[] = [];
    const follower = new InputFollower({ db: h.db, store, log: (event, fields) => { h.logs.push({ event, fields }); }, now: h.f.now, resendMinMs: 1_000, resendMaxMs: 60_000 }, { closed: () => false, agreed: () => true,
      request: async (action, body) => { asked.push(action); return { status: { state: 'confirmed', result: { outcome: body.job_id === jobId ? 'refused' : 'queued' } } }; } });
    const drive = async () => { follower.poll(); await follower.settled(); };
    await drive();
    assert.deepEqual([await h.outcome(id), await h.outcome(next), await h.outcome('6998')], [null, 'queued', 'queued']);
    assert.deepEqual([asked.splice(0), await h.outbox()], [['input_submit', 'input_submit', 'input_submit'], []]);
    await drive();
    assert.equal(asked.length, 0, '물러선 동안에는 묻지 않는다');
    for (let i = 1; i < (recovers ? 2 : REFUSED_NOTICE_ATTEMPTS); i++) { h.f.advance(60_000); await drive(); assert.equal(await h.outcome(id), null); }
    broken = !recovers;
    h.f.advance(60_000);
    await drive();
    assert.deepEqual([await h.outcome(id), await h.outbox()], ['refused', recovers ? [REFUSED_TEXT] : []]);
    assert.equal(asked.includes('input_submit'), false, '이미 실은 부탁은 묻기만 한다');
    assert.deepEqual(h.logs.filter(row => row.event === 'olive_link_input_settled').map(row => row.fields).at(-1),
      { action: 'input_submit', outcome: 'refused', ...(recovers ? {} : { notice: 'skipped' }) });
    h.api.take();
    await h.settleAll();
    assert.deepEqual(h.api.take().filter(call => call.endsWith(id)), [...(recovers ? [post(REFUSED_TEXT, id)] : []), `DELETE 👀 ${id}`]);
    await opened.pop()!.pg.close();
  }
});

test('보내지 못했다고 판정한 뒤 다른 연결이 실은 부탁은 닫지 않고, 다음에 물어 감독의 답을 적는다', async () => {
  for (const already of [false, true]) {
    const h = await setup();
    const id = await h.open();
    const { jobId } = (await inputByMessage(h.db, id))!;
    if (already) await raiseSent(h.db, 'front_input_jobs', jobId, h.f.now() - 60_000);
    await h.restart();
    // 이 연결이 열린 행을 읽은 바로 뒤에 다른 연결이 봉투의 시한을 적고 싣는다.
    let read = false;
    const db: Database = { transaction: h.db.transaction, query: async (sql, params) => {
      const rows = await h.db.query(sql, params);
      if (!read && sql.includes('FROM front_input_jobs')) { read = true; await raiseSent(h.db, 'front_input_jobs', jobId, h.f.now() + 30_000); }
      return rows as never;
    } };
    let status: Record<string, unknown> = { state: 'unknown' };
    const asked: string[] = [];
    const follower = new InputFollower({ db, store: h.f.store, log: () => {}, now: h.f.now, resendMinMs: 0, resendMaxMs: 0 }, { closed: () => false, agreed: () => true,
      request: async action => { asked.push(action); return { status }; } });
    const drive = async () => { follower.poll(); await follower.settled(); };
    await drive();
    assert.deepEqual([asked.splice(0), await h.outcome(id), await h.outbox()], [already ? ['job_lookup'] : [], null, []]);
    status = { state: 'confirmed', result: { outcome: 'queued' } };
    await drive();
    assert.deepEqual([asked, await h.outcome(id), await h.outbox()], [['job_lookup'], 'queued', []]);
    await opened.pop()!.pg.close();
  }
});

test('반응 행을 읽은 뒤 거절이 접수 글을 거뒀으면 옛 표시로 행을 지우지 않는다. 안내가 막히면 접수 글을 한 번 낸다', async () => {
  const h = await setup();
  const id = await h.open();
  h.api.before = call => { if (call.startsWith('PUT')) throw new RateLimited(60_000, false, 'fixture'); };
  await h.react();
  h.api.before = () => {};
  assert.deepEqual(await h.outbox(), [FRONT_TEXT.accepted]);
  let once = true;
  const between: Database = { transaction: h.db.transaction, query: async (sql, params) => {
    const rows = await h.db.query(sql, params);
    if (once && sql.startsWith('SELECT key, value')) { once = false; await h.link(); }
    return rows as never;
  } };
  await h.react(h.boot(between));
  assert.deepEqual(await h.outbox(), [REFUSED_TEXT]);
  await h.db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,'stop_prepared','cli',$1)", [h.f.now()]);
  await h.settleAll();
  assert.deepEqual([h.api.take(), await h.rows()], [[`PUT 👀 ${id}`, post(FRONT_TEXT.accepted, id)], []]);
});

test('취소가 대상을 고르는 사이 감독이 거절해도 취소의 접수와 거절 안내가 함께 남지 않는다', async () => {
  const h = await setup();
  const id = await h.open();
  let refusing: Promise<void> | undefined;
  // 거절은 취소가 대상을 읽은 바로 뒤에 온다. 취소의 트랜잭션 안이면 그 트랜잭션이 끝날 때까지 기다린다.
  const hooked = (run: Database['query'], inside: boolean): Database['query'] => async (sql, params) => {
    const rows = await run(sql, params);
    if (!refusing && sql.includes('ORDER BY created_at DESC')) { refusing = h.link(); if (!inside) await refusing; }
    return rows as never;
  };
  const db: Database = { query: hooked(h.db.query, false), transaction: fn => h.db.transaction(tx => fn({ query: hooked(tx.query, true), transaction: tx.transaction })) };
  const desk = new FrontOliveDesk(db, null, h.f.now, () => {}, { setInterval: () => 0, clearInterval: () => {} });
  assert.equal(await desk.cancel({ messageId: '6997', channelId: CHAT.channel, actorId: OWNER }), 'marked');
  await refusing;
  assert.notEqual(await h.outcome(id), null);
  assert.deepEqual(await h.outbox(), []);
  // 거절이 먼저 끝났으면 취소할 것이 없다.
  h.f.advance(1);
  await h.open('하나 더 봐 줘');
  await h.link();
  assert.equal(await desk.cancel({ messageId: '6996', channelId: CHAT.channel, actorId: OWNER }), 'none');
  assert.deepEqual(await h.outbox(), [REFUSED_TEXT]);
});

test('취소의 트랜잭션만 트랜잭션 밖 질의와 같은 시한으로 입력 행을 기다린다', async () => {
  const h = await setup();
  await h.open();
  const { pg: lite } = opened.at(-1)!;
  const query = (sql: string, params?: unknown[]) => lite.query(sql, params);
  // 시한을 거는 쪽(Postgres)은 실물이고 연결만 PGlite다.
  const real = new Postgres({ query, connect: async () => ({ query, on: () => {}, removeListener: () => {}, release: () => {} }) } as unknown as pg.Pool);
  const limits = async (db: Pick<Database, 'query'>) =>
    (await db.query("SELECT current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock")).rows[0];
  let waiting: unknown;
  const db: Database = { query: (sql, params) => real.query(sql, params), transaction: fn => real.transaction(tx => fn({ transaction: tx.transaction, query: async (sql, params) => {
    if (sql.includes('ORDER BY created_at DESC')) waiting = await limits(tx);
    return tx.query(sql, params) as never;
  } })) };
  const desk = new FrontOliveDesk(db, null, h.f.now, () => {}, { setInterval: () => 0, clearInterval: () => {} });
  assert.equal(await desk.cancel({ messageId: '6995', channelId: CHAT.channel, actorId: OWNER }), 'marked');
  assert.deepEqual(waiting, await limits(real));
  assert.deepEqual(await real.transaction(limits), { statement: '1500ms', lock: '1s' });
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
  assert.deepEqual([h.api.marks(flying), h.api.take().includes(`PUT ✅ ${flying}`)], ['🚫', false]);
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

// 낱말로는 답이나 실패로 읽히는 글이다. 목적 칸이 start면 글을 보지 않는다.
const NAMED_STARTS = ['맡아 볼게요. 끝나면 말씀드릴게요.', '지금은 답하지 못했어요. 자료를 더 모으는 중이에요.'];

test('목적 칸이 start인 글은 낱말과 상관없이 시작이다: 게시돼도 👀를 두고, 뒤의 답에 ✅를 달고, 답이 없으면 두 시간 뒤 👀만 지운다', async () => {
  for (const text of NAMED_STARTS) {
    assert.notEqual(replyKind(text), 'start', text);
    const h = await setup();
    const [done, silent] = [await h.ask(), await h.ask()];
    await h.react();
    h.api.take();
    for (const id of [done, silent]) await h.reply(id, text, 'start');
    await h.react(h.boot());
    assert.deepEqual(h.api.take(), [post(text, done), post(text, silent)]);
    await h.reply(done, MEMO);
    await h.react();
    assert.deepEqual(h.api.take(), [post(MEMO, done), `DELETE 👀 ${done}`, `PUT ✅ ${done}`]);
    h.f.advance(FOLLOW_UP_MS - 1);
    await h.react();
    assert.deepEqual(h.api.take(), []);
    h.f.advance(1);
    await h.react();
    assert.deepEqual(h.api.take(), [`DELETE 👀 ${silent}`]);
    await opened.pop()!.pg.close();
  }
});

// 시작 글(목적 칸 start)이 나간 부탁 하나. 👀가 붙어 있고 지금까지의 요청은 비웠다.
async function announced() {
  const h = await setup();
  const id = await h.ask();
  await h.react();
  await h.reply(id, NAMED_STARTS[0]!, 'start');
  await h.react();
  h.api.take();
  return { h, id };
}

test('목적 칸이 start인 글이 나가고 두 시간이 지난 뒤에 온 답에도 ✅를 단다. 그사이 봇이 다시 떠도 👀를 다시 달지 않는다', async () => {
  const { h, id } = await announced();
  h.f.advance(FOLLOW_UP_MS);
  await h.react();
  assert.deepEqual(h.api.take(), [`DELETE 👀 ${id}`]);
  h.f.advance(60_000);
  await h.react(h.boot());
  await h.offer(id, MEMO);
  await h.react(h.boot());
  assert.deepEqual(h.api.take(), []);
  await h.send();
  await h.react();
  assert.deepEqual(h.api.take(), [post(MEMO, id), `PUT ✅ ${id}`]);
  assert.deepEqual(await h.rows(), []);
});

test('목적 칸이 start인 글이 나간 부탁은 두 시간 뒤 👀를 지우고, 취소·철회·만료에 요청 없이 행을 정리한다', async () => {
  const ends: [string, (h: Awaited<ReturnType<typeof setup>>, id: string) => Promise<unknown>][] = [
    ['취소', async (h, id) => insertCancel(h.db, { inputJobId: (await inputByMessage(h.db, id))!.jobId, messageId: '7' }, h.f.now())],
    ['철회', h => h.db.query('INSERT INTO denied_actors(actor_id, created_at) VALUES ($1, $2)', [OWNER, h.f.now()])],
    ['만료', async h => { h.f.advance(168 * 3_600_000); }],
  ];
  for (const [name, end] of ends) {
    const { h, id } = await announced();
    h.f.advance(FOLLOW_UP_MS);
    await h.react();
    assert.deepEqual([h.api.take(), (await h.rows()).length], [[`DELETE 👀 ${id}`], 1], name);
    await end(h, id);
    await h.react();
    await h.publish();
    assert.deepEqual([h.api.take(), await h.rows()], [[], []], name);
    await opened.pop()!.pg.close();
  }
});

test('목적 칸이 start인 글이 나간 부탁의 👀를 두 시간 뒤 지우지 못하는 동안에도 행을 놓지 않고, 그사이 답이 열려도 👀를 다시 달지 않는다', async () => {
  // 👀가 붙었는지 모르는 부탁이다. 붙은 것을 아는 부탁과 달리, 기다리는 상태로 돌아가면 👀를 다시 다는 길에 들 수 있다.
  const h = await setup();
  const id = await h.ask();
  await h.reply(id, NAMED_STARTS[0]!, 'start');
  h.api.before = call => { if (!call.startsWith('POST')) throw new Error('fixture_reset'); };
  await h.react();
  h.f.advance(FOLLOW_UP_MS);
  h.api.take();
  for (let i = 0; i < SETTLE_ATTEMPTS + 1; i++) { await h.react(); h.f.advance(600_000); }
  assert.deepEqual(h.api.take(), Array(SETTLE_ATTEMPTS + 1).fill(`DELETE 👀 ${id}`));
  h.api.before = () => {};
  await h.offer(id, MEMO);
  await h.react();
  assert.deepEqual(h.api.take(), []);
  await h.send();
  await h.react();
  assert.deepEqual(h.api.take(), [post(MEMO, id), `DELETE 👀 ${id}`, `PUT ✅ ${id}`]);
});

test('목적 칸이 start인 글이 나간 부탁은 답 하나가 막히거나 실패 안내로 끝나 👀를 지웠어도 뒤의 답에 ✅를 단다', async () => {
  const failed = '지금은 답하지 못했어요. 모델 사용이 제한돼 있어요.';
  for (const [first, shown] of [['담당자는 someone@example.com 이에요', []], [failed, [failed]]] as const) {
    const { h, id } = await announced();
    await h.reply(id, first);
    await h.react();
    assert.deepEqual(h.api.take(), [...shown.map(text => post(text, id)), `DELETE 👀 ${id}`]);
    await h.reply(id, MEMO);
    await h.react();
    assert.deepEqual(h.api.take(), [post(MEMO, id), `PUT ✅ ${id}`]);
    await opened.pop()!.pg.close();
  }
});

// 결과를 말하는 글이지만 낱말로는 시작 알림으로 읽힌다.
const STARTED_IN_RESULT = '조사를 시작했을 때 이미 메모리가 가득 차 있었어요. 원인은 메모리 부족이었어요.';

test('목적 칸이 start인 글이 나간 뒤의 answer는 낱말이 시작처럼 읽혀도 답이다. 그 앞에 온 answer와 answer만 온 부탁은 낱말대로 가른다', async () => {
  assert.equal(replyKind(STARTED_IN_RESULT), 'start');
  const { h, id } = await announced();
  await h.reply(id, STARTED_IN_RESULT);
  await h.react();
  assert.deepEqual(h.api.take(), [post(STARTED_IN_RESULT, id), `DELETE 👀 ${id}`, `PUT ✅ ${id}`]);

  const [before, only] = [await h.ask(), await h.ask()];
  await h.react();
  for (const one of [before, only]) await h.reply(one, START);
  h.f.advance(1);
  await h.reply(before, NAMED_STARTS[0]!, 'start');
  h.api.take();
  await h.react();
  assert.deepEqual(h.api.take(), []);
  // answer만 온 부탁은 두 시간에 행까지 정리한다. 뒤의 답에는 ✅가 없다.
  h.f.advance(FOLLOW_UP_MS);
  await h.react();
  assert.deepEqual(h.api.take().sort(), [`DELETE 👀 ${before}`, `DELETE 👀 ${only}`].sort());
  assert.deepEqual((await h.rows()).map(row => row.key), [`front-reaction:${before}`]);
  await h.reply(only, MEMO);
  await h.react();
  assert.deepEqual(h.api.take(), [post(MEMO, only)]);
});

test('목적 칸이 start인 글도 비밀이 섞이면 나가지 않고, 막힌 답처럼 안내를 내고 👀를 지운다', async () => {
  const h = await setup();
  const id = await h.ask();
  await h.react();
  h.api.take();
  await h.reply(id, '조사를 시작했어요. 담당자는 someone@example.com 이에요', 'start');
  await h.react();
  await h.publish();
  assert.deepEqual(h.api.take(), [`DELETE 👀 ${id}`, post(REPLY_NOTICE_TEXT.secret, id)]);
});

test('목적 칸이 start인 글이 보인 부탁에는 👀를 달지 못해도 접수 글을 덧붙이지 않는다', async () => {
  const h = await setup();
  const id = await h.ask();
  await h.reply(id, NAMED_STARTS[0]!, 'start');
  h.api.before = call => { if (call.startsWith('PUT 👀')) throw new DiscordRejected(403); };
  await h.react();
  await h.publish();
  assert.deepEqual(h.api.take(), [post(NAMED_STARTS[0]!, id), `PUT 👀 ${id}`]);
  assert.deepEqual(await h.outbox(), []);
});

test('뒤의 부탁에 시작 글이 닿은 것도 앞의 부탁을 넘어갔다는 근거다. 시작 글을 받은 부탁은 넘어간 것이 아니다', async () => {
  const h = await setup();
  const [passed, started] = [await h.ask(), await h.ask()];
  await h.reply(started, NAMED_STARTS[0]!, 'start');
  h.f.advance(1_000);
  const last = await h.ask('아 그리고 이것도');
  await h.react();
  h.f.advance(1_000);
  await h.reply(last, NAMED_STARTS[0]!, 'start');
  h.api.take();
  h.f.advance(PASSED_OVER_AFTER_MS - 1);
  await h.react();
  assert.deepEqual(h.api.take(), []);
  h.f.advance(PASSED_OVER_LOOK_MS);
  await h.react();
  assert.deepEqual(h.api.take(), [`DELETE 👀 ${passed}`]);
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
    '지금은 답할 수 없어요. 이 말은 처리하지 않았으니 나중에 다시 보내 주세요.',
    '대화가 새로 시작돼 이 말의 답을 끝내지 못했어요. 필요하면 다시 부탁해 주세요.', REPLY_NOTICE_TEXT.secret]) assert.equal(replyKind(text), 'failed', text);
});

// ---- 취소를 알리는 반응. 기대값은 [부탁의 반응, "취소" 말의 반응, "취소" 말에 온 글]이다.

const CANCELLED = ['🚫', '✅', []];
const SAID = ['', '', [FRONT_TEXT.cancelled]];
// ✅를 달지 못해 대신한 글.
const MISSED = ['', '', [CANCELLED_TEXT]];

test('답이 나가지 않은 부탁의 취소는 글 없이 부탁에 🚫, 취소 말에 ✅로 알리고 👀를 지운다', async () => {
  const cases: [string, (h: Awaited<ReturnType<typeof setup>>, id: string) => Promise<unknown>][] = [
    ['답을 기다리는 부탁', async () => {}],
    ['낱말로 시작을 알린 부탁', (h, id) => h.reply(id, START)],
    ['목적 칸으로 시작을 알린 부탁', (h, id) => h.reply(id, '확인해 볼게요.', 'start')],
    ['답이 도착했지만 아직 보내지 않은 부탁', (h, id) => h.offer(id, MEMO)],
    ['막힌 답', (h, id) => h.reply(id, '담당자는 someone@example.com 이에요')],
  ];
  for (const [name, before] of cases) {
    const h = await setup();
    const id = await h.ask();
    await h.react();
    await before(h, id);
    const cancel = await h.cancel();
    const texts = h.api.posted.length;
    await h.react();
    await h.send();
    await h.settleAll();
    assert.deepEqual(await h.screen(id, cancel), CANCELLED, name);
    if (name !== '막힌 답') assert.equal(h.api.posted.length, texts, name);
    assert.deepEqual([await h.rows(), await h.cancelRows()], [[], []], name);
    await opened.pop()!.pg.close();
  }
  // 👀도 달기 전에, 감독이 받기도 전에 거뒀다.
  const h = await setup();
  const id = await h.open();
  const cancel = await h.cancel('아니');
  await h.settleAll();
  assert.deepEqual(await h.screen(id, cancel), CANCELLED);
});

test('거둘 부탁이 없거나, 답이 이미 나갔거나, 이미 거둔 부탁이면 지금의 글로 알리고 새 반응을 달지 않는다', async () => {
  const h = await setup();
  const none = await h.cancel();
  await h.settleAll();
  assert.deepEqual(await h.screen('-', none), ['', '', [FRONT_TEXT.nothingToCancel]]);
  // ✅가 달린 부탁.
  const done = await h.ask();
  await h.react();
  await h.reply(done, MEMO);
  await h.react();
  const late = await h.cancel();
  await h.settleAll();
  assert.deepEqual(await h.screen(done, late), ['✅', '', [FRONT_TEXT.cancelled]]);
  // 답은 확정됐는데 ✅는 아직이다.
  h.f.advance(1);
  const settled = await h.ask();
  await h.react();
  await h.reply(settled, MEMO);
  const early = await h.cancel();
  await h.settleAll();
  assert.deepEqual(await h.screen(settled, early), SAID);
  // 두 번 거뒀다. 첫 취소의 반응은 그대로다.
  h.f.advance(1);
  const twice = await h.ask();
  const [first, second] = [await h.cancel(), await h.cancel()];
  await h.settleAll();
  assert.deepEqual([await h.screen(twice, first), await h.screen(twice, second)], [CANCELLED, ['🚫', '', [FRONT_TEXT.cancelled]]]);
  assert.deepEqual(await h.cancelRows(), []);
});

test('앞의 답이 나가고 두 번째 답이 열려 있어도 답이 나간 부탁이라 글로 알린다', async () => {
  const h = await setup();
  const id = await h.ask();
  await h.react();
  await h.reply(id, MEMO);
  await h.offer(id, '둘째 답이에요.');
  const cancel = await h.cancel();
  await h.settleAll();
  assert.deepEqual(await h.screen(id, cancel), SAID);
});

test('취소 말에 ✅를 달지 못하면 지금의 글을 한 번만 내고, 부탁에는 🚫 없이 👀만 지운다. 붙었을 수 있는 ✅도 지운다', async () => {
  // attached: 요청은 Discord가 처리했는데 응답만 잃는다.
  const cases: [string, () => Error, string, { attached?: boolean }][] = [
    ['400', () => new DiscordRejected(400), 'rejected', {}],
    ['403', () => new DiscordRejected(403), 'forbidden', {}],
    ['404', () => new DiscordRejected(404), 'not_found', {}],
    ['401', () => new DiscordUnauthorized(), 'unauthorized', {}],
    ['429가 이어짐', () => new RateLimited(20_000, false, 'fixture'), 'rate_limited', {}],
    ['시간 초과가 이어짐', () => new Error('discord_request_failed'), 'unknown', {}],
    ['시간 초과가 이어지지만 붙었음', () => new Error('discord_request_failed'), 'unknown', { attached: true }],
  ];
  for (const [name, error, reason, { attached }] of cases) {
    const h = await setup();
    const id = await h.ask();
    await h.react();
    const cancel = await h.cancel();
    h.api[attached ? 'reacted' : 'before'] = call => { if (call === `PUT ✅ ${cancel}`) throw error(); };
    for (let i = 0; i < 12; i++) { await h.react(); await h.publish(); h.f.advance(5_000); }
    // 👀를 지우는 것도 401에는 다시 뜬 뒤에야 된다.
    h.f.advance(60_000);
    await h.settleAll();
    assert.deepEqual(await h.screen(id, cancel), MISSED, name);
    assert.deepEqual(h.api.posted.map(row => row.content.split('\n')[0]), [CANCELLED_TEXT], name);
    assert.equal(h.api.take().includes(`PUT 🚫 ${id}`), false, name);
    assert.deepEqual([await h.rows(), await h.cancelRows()], [[], []], name);
    assert.match(h.reactions.metrics(), new RegExp(`homelab_bot_front_ack_fallback_total\\{reason="${reason}"\\} 1\n`), name);
    await opened.pop()!.pg.close();
  }
});

test('✅가 잠깐 실패하면 다시 달고 글은 내지 않는다. 그동안에도 👀는 지운다', async () => {
  const h = await setup();
  const id = await h.ask();
  await h.react();
  const cancel = await h.cancel();
  const failures = [new RateLimited(2_000, false, 'fixture'), new Error('discord_request_failed')];
  h.api.before = call => { const error = call.startsWith('PUT ✅') ? failures.shift() : undefined; if (error) throw error; };
  await h.react();
  assert.deepEqual(await h.screen(id, cancel), ['', '', []]);
  for (let i = 0; i < 3; i++) { h.f.advance(2_000); await h.react(); }
  assert.deepEqual(await h.screen(id, cancel), CANCELLED);
});

test('✅는 달았는데 🚫를 달지 못하면 글 없이 셈과 로그만 남긴다', async () => {
  for (const [name, error, result] of [['403', () => new DiscordRejected(403), 'rejected'], ['시간 초과가 이어짐', () => new Error('discord_request_failed'), 'abandoned']] as const) {
    const h = await setup();
    const id = await h.ask();
    await h.react();
    const cancel = await h.cancel();
    h.api.before = call => { if (call.startsWith('PUT 🚫')) throw error(); };
    for (let i = 0; i < SETTLE_ATTEMPTS + 1; i++) { await h.react(); h.f.advance(600_000); }
    await h.settleAll();
    assert.deepEqual(await h.screen(id, cancel), ['', '✅', []], name);
    assert.deepEqual(await h.cancelRows(), [], name);
    assert.match(h.reactions.metrics(), new RegExp(`homelab_bot_front_reaction_total\\{op="add_withdrawn",result="${result}"\\} 1\n`), name);
    assert.deepEqual(h.logs.filter(row => row.event === 'front_reaction_dropped').map(row => row.fields), [{ op: 'add_withdrawn', result }], name);
    await opened.pop()!.pg.close();
  }
});

test('취소를 적은 직후, ✅ 뒤, 🚫 뒤, 👀를 지운 뒤에 죽어도 다시 뜬 봇이 반응과 글 가운데 하나로 끝낸다', async () => {
  // die: 이 요청이 화면에 닿은 뒤 봇이 죽는다. 그 뒤의 쓰기는 하나도 남지 않는다.
  const cases: [string, string | null, unknown[], boolean?][] = [
    ['취소를 적은 직후', null, CANCELLED],
    ['✅ 뒤', 'PUT ✅', CANCELLED],
    ['🚫 뒤', 'PUT 🚫', CANCELLED],
    ['👀를 지운 뒤', 'DELETE 👀', CANCELLED],
    ['✅가 붙은 뒤 죽고, 다시 뜨니 권한이 없음', 'PUT ✅', MISSED, true],
  ];
  for (const [name, die, expected, forbidden] of cases) {
    const h = await setup();
    const id = await h.ask();
    await h.react();
    const cancel = await h.cancel();
    if (die) {
      let dead = false;
      h.api.reacted = call => { if (call.startsWith(die)) dead = true; };
      const refuse = () => { if (dead) throw new Error('fixture_killed'); };
      const dying: Database = { query: async (sql, params) => { refuse(); return h.db.query(sql, params) as never; }, transaction: async fn => { refuse(); return h.db.transaction(fn); } };
      await h.react(h.boot(dying)).catch(() => {});
      assert.equal(dead, true, name);
    }
    if (forbidden) h.api.before = call => { if (call.startsWith('PUT')) throw new DiscordRejected(403); };
    h.f.advance(30_000);
    await h.settleAll();
    assert.deepEqual(await h.screen(id, cancel), expected, name);
    assert.deepEqual([await h.rows(), await h.cancelRows()], [[], []], name);
    await opened.pop()!.pg.close();
  }
});

test('답이 나간 부탁의 취소를 적은 직후 봇이 죽어도 글이 한 번 나간다', async () => {
  const h = await setup();
  const id = await h.ask();
  await h.react();
  await h.reply(id, MEMO);
  await h.react();
  // 접수대가 글을 넣기 전에 죽었다.
  const desk = new FrontOliveDesk(h.db, null, h.f.now, () => {}, { setInterval: () => 0, clearInterval: () => {} });
  assert.equal(await desk.cancel({ messageId: '6985', channelId: CHAT.channel, actorId: OWNER }), 'recorded');
  assert.deepEqual(await h.outbox().then(rows => rows.includes(FRONT_TEXT.cancelled)), false);
  await h.settleAll();
  assert.deepEqual([await h.screen(id, '6985'), await h.cancelRows()], [['✅', '', [FRONT_TEXT.cancelled]], []]);
  assert.match(h.reactions.metrics(), /homelab_bot_front_ack_fallback_total\{reason="ended"\} 0\n/);
});

test('반응이 멈춰 있어도 취소는 바로 적혀 감독으로 가고, 같은 말이 다시 와도 알리는 것은 한 번이다', async () => {
  const h = await setup();
  const id = await h.ask();
  let release!: () => void;
  h.api.before = () => new Promise<void>(resolve => { release = resolve; });
  const stuck = h.reactions.step();
  while (!h.api.calls.length) await new Promise(resolve => setTimeout(resolve, 5));
  const kicks = h.kicks.length;
  const message = h.say('취소');
  await h.front.receive(message);
  assert.deepEqual([h.kicks.length, (await h.db.query('SELECT 1 FROM front_input_cancels')).rows.length], [kicks + 1, 1]);
  h.api.before = () => {};
  release();
  await stuck;
  await h.settleAll();
  await h.front.receive(message);
  await h.settleAll();
  assert.deepEqual(await h.screen(id, message.id), CANCELLED);
  assert.equal(h.api.take().filter(call => call.startsWith('PUT ✅')).length, 1);
});

test('같은 취소 말의 두 처리가 겹쳐도 글을 더하지 않는다', async () => {
  const h = await setup();
  await h.ask();
  const desk = (db: Database) => new FrontOliveDesk(db, null, h.f.now, () => {}, { setInterval: () => 0, clearInterval: () => {} });
  const message = { messageId: '6984', channelId: CHAT.channel, actorId: OWNER };
  assert.equal(await desk(h.db).cancel(message), 'marked');
  // 앞 처리가 적기 전에 먼저 찾아봤다.
  const early: Database = { transaction: h.db.transaction, query: async (sql, params) => sql.includes('FROM front_input_cancels') ? { rows: [] } : h.db.query(sql, params) as never };
  assert.equal(await desk(early).cancel(message), 'marked');
  assert.equal(await desk(h.db).cancel({ ...message, messageId: '6983' }), 'already');
});

test('채널 한정 429가 두 취소에 번갈아 이어져도 다른 말의 접수와 취소를 밀어내지 않는다', async () => {
  const h = await setup();
  // 요청 하나가 쉬는 시간보다 오래 걸려, 하나를 마치면 다른 하나가 늘 다시 할 때가 돼 있다.
  h.api.before = call => { if (call.startsWith('PUT 🚫')) { h.f.advance(1_100); throw new RateLimited(1_000, false, 'fixture'); } };
  const stuck: [string, string][] = [];
  for (let i = 0; i < 2; i++) {
    const id = await h.ask();
    stuck.push([id, await h.cancel()]);
    await h.react();
  }
  const id = await h.ask();
  await h.react();
  assert.equal(h.api.marks(id), '👀');
  const cancel = await h.cancel();
  await h.react();
  assert.equal(h.api.marks(cancel), '✅');
  h.api.before = () => {};
  h.f.advance(1_000);
  await h.react();
  for (const pair of [...stuck, [id, cancel] as const]) assert.deepEqual(await h.screen(...pair), CANCELLED);
});

test('답과 취소가 겹치면 먼저 확정된 쪽대로 알린다', async () => {
  const h = await setup();
  // 취소가 먼저다. 보내던 답은 그 뒤에 확정돼도 부탁에 ✅를 달지 않는다.
  const first = await h.ask();
  await h.react();
  let cancel = '';
  h.api.before = async call => { if (call.startsWith('POST') && !cancel) cancel = await h.cancel(); };
  await h.reply(first, MEMO);
  h.api.before = () => {};
  await h.settleAll();
  assert.deepEqual(await h.screen(first, cancel), CANCELLED);
  // 답이 먼저다. ✅를 다는 요청이 나가 있는 사이에 온 취소는 글로 알린다.
  h.f.advance(1);
  const second = await h.ask();
  await h.react();
  await h.reply(second, MEMO);
  let late = '';
  h.api.before = async call => { if (call === `PUT ✅ ${second}`) late = await h.cancel(); };
  await h.settleAll();
  assert.deepEqual(await h.screen(second, late), ['✅', '', [FRONT_TEXT.cancelled]]);
});

test('권한이 거둬진 사람의 취소에는 반응도 글도 없고, 경보가 맡긴 진단의 취소에는 취소 말의 ✅만 단다', async () => {
  const h = await setup();
  await insertInput(h.db, { messageId: '6990', scope: CHAT, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: h.f.now(), stopGeneration: 0, source: 'alert' }, h.f.now());
  const alert = await h.cancel();
  await h.settleAll();
  assert.deepEqual([await h.screen('6990', alert), await h.cancelRows()], [['', '✅', []], []]);
  h.f.advance(1);
  const id = await h.ask();
  await h.react();
  const cancel = await h.cancel();
  await h.db.query('INSERT INTO denied_actors(actor_id, created_at) VALUES ($1, $2)', [OWNER, h.f.now()]);
  await h.settleAll();
  assert.deepEqual([await h.screen(id, cancel), await h.cancelRows()], [['', '', []], []]);
});

test('앞 봇이 글로 알린 취소에는 반응을 더하지 않고, 취소 행의 머리는 앞 봇이 찾는 머리가 아니다', async () => {
  const h = await setup();
  const id = await h.ask();
  await h.react();
  await insertCancel(h.db, { inputJobId: (await inputByMessage(h.db, id))!.jobId, messageId: '6980' }, h.f.now());
  await h.settleAll();
  assert.deepEqual(await h.screen(id, '6980'), ['', '', []]);
  h.f.advance(1);
  await h.ask('비밀 없는 원문 표지');
  await h.cancel();
  const [row] = (await h.db.query<{ key: string; value: Record<string, unknown> }>("SELECT key, value FROM controls WHERE key LIKE '%cancel%'")).rows;
  assert.doesNotMatch(row!.key, /^(?:front-)?reaction:/);
  assert.deepEqual(Object.keys(row!.value).sort(), ['attempt', 'channel', 'input', 'next', 'since', 'step', 'target']);
});

test('말의 끝은 반응을 정리한 뒤에도 실제로 나간 글과 거둔 차례대로 세고, 글을 싣지 않는다', async () => {
  const h = await setup();
  const failed = '지금은 답하지 못했어요. 모델 사용이 제한돼 있어요.';
  const names = new Map<string, string>();
  const jobOf = async (id: string) => (await inputByMessage(h.db, id))!.jobId;
  // 취소는 가장 최근의 부탁을 거두므로 받은 때를 하나씩 띄운다.
  const ask = async (name: string): Promise<string> => {
    h.f.advance(1);
    const id = await h.ask();
    names.set(await jobOf(id), name);
    return id;
  };
  await h.reply(await ask('답'), MEMO);
  const followed = await ask('시작 글 뒤의 답');
  await h.reply(followed, START, 'start');
  await h.reply(followed, MEMO);
  await h.reply(await ask('답 뒤의 취소'), MEMO);
  h.f.advance(1);
  await h.cancel();
  await h.reply(await ask('올리브의 실패 안내'), failed);
  await h.reply(await ask('막힌 답의 안내'), '담당자는 someone@example.com 이에요');
  const both = await ask('안내와 답이 모두 나감');
  await h.reply(both, '담당자는 someone@example.com 이에요');
  await h.publish();
  await h.reply(both, MEMO);
  await ask('취소');
  await h.cancel();
  // 보내는 사이에 거둔 부탁의 답이 그 뒤에 확정된다.
  const raced = await ask('취소 뒤의 답');
  let cancelled = false;
  h.api.before = async call => { if (call.startsWith('POST') && !cancelled) { cancelled = true; await h.cancel(); h.f.advance(1); } };
  await h.reply(raced, MEMO);
  h.api.before = () => {};
  const forgotten = await ask('잊은 말의 답');
  await h.reply(forgotten, MEMO);
  await recordForget(h.db, { inputJobId: await jobOf(forgotten), requestMessageId: '6970' }, h.f.now());
  await ask('아무것도 없음');
  await h.reply(await ask('시작 글만(목적 칸)'), START, 'start');
  await h.reply(await ask('시작 글만(글의 꼴)'), START);
  await h.reply(await ask('시작 글만(판정이 놓친 꼴)'), '점검을 이제 시작했어요. 길면 5분 걸려요.');
  await h.reply(await ask('공백만'), ' \n ');
  const diagnosed = await ask('시작 글 뒤의 긴 메모');
  await h.reply(diagnosed, '점검을 이제 시작했어요. 길면 5분 걸려요.');
  await h.reply(diagnosed, '조사해 보니 메모리 상한이 낮아 파드가 밀려났어요. '.repeat(16));
  h.f.advance(1);
  const refused = await h.open('다른 것도 봐 줘');
  names.set(await jobOf(refused), '감독의 거절 안내');
  await h.link('refused');
  await h.publish();
  // 둘째 쪽은 나가지 못한 채 남는다.
  const partial = await ask('여러 쪽의 일부만');
  let posts = 0;
  h.api.before = call => { if (call.startsWith('POST') && ++posts === 2) throw new Error('discord_request_failed'); };
  await h.reply(partial, `${'가'.repeat(1700)}\n\n${'나'.repeat(1700)}`);
  h.api.before = () => {};
  assert.deepEqual((await h.db.query<{ state: string }>('SELECT p.state FROM front_reply_pages p JOIN front_output_jobs o ON o.job_id = p.job_id WHERE o.input_job_id = $1 ORDER BY p.page_index', [await jobOf(partial)])).rows.map(row => row.state), ['sent', 'unknown']);

  h.f.advance(FOLLOW_UP_MS + 300_000);
  for (let i = 0; i < 5; i++) await h.react(h.boot());
  assert.equal(JSON.stringify(await h.rows()).includes('failed'), false, '실패 안내였다는 것은 반응 행에 남지 않는다');
  const logs: [string, unknown][] = [];
  const count = async () => {
    const words = new FrontWordOutcomes({ db: h.db, now: h.f.now, log: (event, detail) => { logs.push([event, detail]); } });
    await words.step();
    return words.metrics().trimEnd().split('\n');
  };
  const line = (result: string, n: number) => `homelab_bot_front_words{result="${result}"} ${n}`;
  assert.deepEqual(await count(), [line('answered', 5), line('notice', 3), line('cancelled', 2), line('forgotten', 1), line('unanswered', 5), line('unknown', 1)]);
  assert.deepEqual(logs.map(([event, detail]) => [event, Object.keys(detail as object).join(), (detail as { why?: string }).why, names.get((detail as { job: string }).job)]).sort(),
    [...['시작 글만(글의 꼴)', '시작 글만(목적 칸)', '아무것도 없음', '여러 쪽의 일부만', '공백만'].map(name => ['front_word_unanswered', 'job,received_at', undefined, name]),
      ['front_word_unknown', 'job,why,received_at', 'progress_word', '시작 글만(판정이 놓친 꼴)']].sort());
  const before = logs.length;
  // 갈래를 적지 않던 봇이 보낸 답: 발송함의 안내와 거둔 말만 확실하다.
  await h.db.query("DELETE FROM controls WHERE key LIKE 'front-reply-kind:%'");
  assert.deepEqual(await count(), [line('answered', 0), line('notice', 2), line('cancelled', 3), line('forgotten', 1), line('unanswered', 3), line('unknown', 8)]);
  assert.deepEqual([...new Set(logs.slice(before).filter(([event]) => event === 'front_word_unknown').map(([, detail]) => (detail as { why: string }).why))], ['no_kind']);
  // 값을 견준다. 말의 번호는 짧은 숫자라 글자로 찾으면 무작위 작업 ID 안에서도 나온다.
  assert.deepEqual(logs.filter(([event, detail]) => {
    const { job, why, received_at: at, ...rest } = detail as { job: string; why?: string; received_at: string };
    return !/^front_word_(?:unanswered|unknown)$/.test(event) || Object.keys(rest).length > 0 || !names.has(job) || (event === 'front_word_unknown') !== UNKNOWN_WHYS.includes(why as never) || new Date(at).toISOString() !== at;
  }), [], '로그에는 작업 ID와 정해진 까닭 이름, 받은 때만 남는다');
});

// ---- 답장으로 단 "취소"

test('답장으로 단 "취소"는 가리킨 부탁만 거둔다: 부탁에 달든 그 부탁의 시작 알림이나 접수 글에 달든 같고, 뒤에 온 말은 답을 받는다', async () => {
  for (const where of ['부탁', '시작 알림', '참조 글의 사본이 없는 답장', '접수 글'] as const) {
    const h = await setup();
    if (where === '접수 글') h.api.before = call => { if (call.startsWith('PUT 👀')) throw new DiscordRejected(403); };
    const diagnosis = await h.ask('파드가 왜 죽었는지 봐 줘');
    await h.react();
    await h.publish();
    h.api.before = () => {};
    await h.reply(diagnosis, START, 'start');
    h.f.advance(1);
    const other = await h.ask('다른 것도 봐 줘');
    await h.react();
    const own = where === '부탁' || where === '참조 글의 사본이 없는 답장';
    const target = own ? diagnosis : h.api.posted.find(row => row.content.startsWith(where === '접수 글' ? FRONT_TEXT.accepted : START))!.id;
    const cancel = await h.cancelReply(target, where === '참조 글의 사본이 없는 답장' ? { replyRef: target } : {});
    assert.equal(cancel.result, 'marked', where);
    assert.deepEqual(await h.withdrawn(), [diagnosis], where);
    await h.react();
    await h.reply(other, MEMO);
    await h.react();
    await h.publish();
    assert.deepEqual([await h.screen(diagnosis, cancel.id), h.api.marks(other), h.api.posted.at(-1)!.content.split('\n')[0]], [['🚫', '✅', []], '✅', MEMO], where);
    assert.deepEqual([await h.rows(), await h.cancelRows()], [[], []], where);
    await opened.pop()!.pg.close();
  }
});

test('경보가 맡긴 진단의 시작 알림에 답장으로 단 "취소"는 그 진단을 거두고 취소 말에 ✅만 단다', async () => {
  const h = await setup();
  const alert = String(ids++);
  await insertInput(h.db, { messageId: alert, scope: CHAT, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: h.f.now(), stopGeneration: 0, source: 'alert' }, h.f.now());
  await settleJob(h.db, 'front_input_jobs', (await inputByMessage(h.db, alert))!.jobId, 'queued', h.f.now());
  await h.reply(alert, START, 'start');
  h.f.advance(1);
  const last = await h.ask();
  await h.react();
  const cancel = await h.cancelReply(h.api.posted.at(-1)!.id);
  await h.react();
  assert.deepEqual([cancel.result, await h.withdrawn(), await h.screen(alert, cancel.id), h.api.marks(last)], ['marked', [alert], ['', '✅', []], '👀']);
});

test('답장으로 단 "취소"가 가리킨 것이 없거나 이미 끝났으면 아무것도 거두지 않고 거둘 것이 없다고 답한다. 마지막 부탁으로 넘어가지 않는다', async () => {
  type Harness = Awaited<ReturnType<typeof setup>>;
  const foreign = async (h: Harness, over: { scope?: Scope; actorId?: string }) => {
    const messageId = String(ids++);
    await insertInput(h.db, { messageId, scope: CHAT, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: h.f.now(), stopGeneration: 0, ...over }, h.f.now());
    await settleJob(h.db, 'front_input_jobs', (await inputByMessage(h.db, messageId))!.jobId, 'queued', h.f.now());
    return messageId;
  };
  // 돌려주는 값은 답장이 가리키는 글이다. undefined면 답장인 것만 안다.
  const cases: [string, (h: Harness) => Promise<string | undefined>, withdrawn?: number][] = [
    ['이미 거둔 부탁', async h => { const id = await h.ask(); await h.cancelReply(id); await h.react(); return id; }, 1],
    ['답이 나간 부탁', async h => { const id = await h.ask(); await h.reply(id, MEMO); return id; }],
    ['그 답 글', async h => { await h.reply(await h.ask(), MEMO); return h.api.posted.at(-1)!.id; }],
    ['시작 알림 뒤에 답이 나간 부탁의 시작 알림', async h => {
      const id = await h.ask();
      await h.reply(id, START, 'start');
      const start = h.api.posted.at(-1)!.id;
      await h.reply(id, MEMO);
      return start;
    }],
    ['발송함의 실패 안내가 나간 부탁의 시작 알림', async h => {
      const id = await h.ask();
      await h.reply(id, START, 'start');
      const start = h.api.posted.at(-1)!.id;
      await h.reply(id, '담당자는 someone@example.com 이에요');
      await h.publish();
      return start;
    }],
    ['글 ID를 받았지만 확정하지 못한 안내가 있는 부탁', async h => {
      const id = await h.ask();
      await h.reply(id, '담당자는 someone@example.com 이에요');
      await h.db.query("UPDATE outbox SET state = 'unknown', external_id = '9001' WHERE idempotency_key = $1", [`front-refused:${id}`]);
      return id;
    }],
    ['거절한 뒤 답의 쪽을 모두 찾은 부탁', async h => { const id = await h.ask(); await h.foundLate(id, 2); return id; }],
    ['시작을 알리는 낱말이 든 짧은 답', async h => { await h.reply(await h.ask(), RESTORED); return h.api.posted.at(-1)!.id; }],
    ['잊은 말', async h => {
      const id = await h.ask();
      h.desk.attachForgets(() => true);
      await recordForget(h.db, { inputJobId: (await inputByMessage(h.db, id))!.jobId, requestMessageId: 'forget-1' }, h.f.now(), async () => {});
      return id;
    }],
    ['만료된 말', async h => { const id = await h.ask(); h.f.advance(168 * 3_600_000); return id; }],
    ['감독이 거절한 부탁', async h => { const id = await h.open(); await h.link('refused'); return id; }],
    ['다른 채널의 말', h => foreign(h, { scope: { ...CHAT, channel: 'fixture-notifications' } })],
    ['다른 사람의 말', h => foreign(h, { actorId: 'someone-else' })],
    ['다른 채널의 부탁에 낸 시작 알림', async h => { await h.reply(await foreign(h, { scope: { ...CHAT, channel: 'fixture-notifications' } }), START, 'start'); return h.api.posted.at(-1)!.id; }],
    ['다른 사람의 부탁에 낸 봇의 글', async h => {
      const id = await foreign(h, { actorId: 'someone-else' });
      await h.f.store.enqueue({ key: 'front-notice', actor: OWNER, scope: CHAT, revision: 'fixture-v1', payload: { kind: 'message', channel: CHAT.channel, content: '안내', classification: 'safe_summary', replyTo: id } });
      await h.publish();
      return h.api.posted.at(-1)!.id;
    }],
    ['받은 적 없는 글', async () => '123456789'],
    ['부탁에 답하지 않은 봇의 글', async h => { await h.cancel(); await h.publish(); return h.api.posted.at(-1)!.id; }],
    ['참조를 읽지 못한 답장', async () => undefined],
  ];
  for (const [name, target, withdrawn = 0] of cases) {
    const h = await setup();
    const pointed = await target(h);
    h.f.advance(1);
    const last = await h.ask('다른 것도 봐 줘');
    await h.react();
    const cancel = pointed === undefined ? await (async () => {
      const message = h.say('취소', { reply: true });
      return { id: message.id, result: (await h.front.receive(message) as { result: unknown }).result };
    })() : await h.cancelReply(pointed);
    assert.equal(cancel.result, 'none', name);
    await h.react();
    await h.publish();
    assert.deepEqual([await h.screen(last, cancel.id), (await h.withdrawn()).length, await h.cancelRows()], [['👀', '', [FRONT_TEXT.nothingToCancel]], withdrawn, []], name);
    await h.reply(last, MEMO);
    await h.react();
    assert.equal(h.api.marks(last), '✅', name);
    await opened.pop()!.pg.close();
  }
});

test('보인 답도 안내도 없으면 끝난 부탁이 아니라 답장으로 단 "취소"가 거둔다. 답장이 아닌 "취소"는 안내나 시작 꼴의 글이 나갔어도 전과 같이 적는다', async () => {
  type Harness = Awaited<ReturnType<typeof setup>>;
  const blocked = (h: Harness, id: string) => h.reply(id, '담당자는 someone@example.com 이에요');
  const states: [string, (h: Harness, id: string) => Promise<unknown>, reply: boolean][] = [
    ['안내가 아직 발송함에 있음', blocked, true],
    ['안내가 막힘', async (h, id) => { await blocked(h, id); await h.db.query("UPDATE outbox SET state = 'blocked' WHERE idempotency_key = $1", [`front-refused:${id}`]); }, true],
    ['안내가 나갔는지 모름', async (h, id) => { await blocked(h, id); await h.db.query("UPDATE outbox SET state = 'unknown' WHERE idempotency_key = $1", [`front-refused:${id}`]); }, true],
    ['답의 일부 쪽만 나감', (h, id) => h.foundLate(id, 1), true],
    ['시작 글의 쪽을 모두 찾음', (h, id) => h.foundLate(id, 2, 'start'), true],
    ['안내가 나감', async (h, id) => { await blocked(h, id); await h.publish(); }, false],
    ['시작을 알리는 낱말이 든 짧은 글이 나감', (h, id) => h.reply(id, RESTORED), false],
  ];
  for (const [name, reach, reply] of states) {
    const h = await setup();
    const id = await h.ask();
    await reach(h, id);
    if (reply) assert.equal((await h.cancelReply(id)).result, 'marked', name);
    else await h.cancel();
    assert.deepEqual([await h.withdrawn(), (await h.cancelRows()).map(row => row.step)], [[id], ['ack']], name);
    await opened.pop()!.pg.close();
  }
});

test('답장으로 단 "취소"에 ✅를 달지 못하면 마지막 부탁이라고 하지 않는 글로 한 번 알린다', async () => {
  const h = await setup();
  const first = await h.ask();
  h.f.advance(1);
  const last = await h.ask('다른 것도 봐 줘');
  await h.react();
  h.api.before = call => { if (call.startsWith('PUT ✅')) throw new DiscordRejected(403); };
  const cancel = await h.cancelReply(first);
  for (let i = 0; i < 2; i++) { await h.react(h.boot()); await h.publish(); }
  assert.deepEqual([await h.screen(first, cancel.id), h.api.marks(last), await h.withdrawn()], [['', '', [CANCELLED_REPLIED_TEXT]], '👀', [first]]);
});

// ---- 배우기를 켰을 때의 "무시해 줘"와 답이 나간 말의 취소

// 관리자가 볼 글. 상수에서 가져오지 않고 적는다: 글이 바뀌면 여기서 드러난다.
const IGNORED = '이 말은 앞으로의 답에 쓰지 않아요. 이미 나간 답은 그대로 있고, 오늘 대화에는 새벽 4시까지 남을 수 있어요.';
const UNLEARNED = '그 말에서 배운 문장도 뺐어요.';
const IGNORE_NONE = '무시할 말을 찾지 못했어요. 그 말이나 제 답에 답장으로 다시 보내 주세요.';
type Bed = Awaited<ReturnType<typeof setup>>;
const learnFrom = (h: Bed, message: string) => h.db.query('INSERT INTO controls(key, value) VALUES ($1, $2::jsonb)', [LEARN_MARK_KEY + message,
  JSON.stringify({ channel: CHAT.channel, notes: ['n-1'], since: 0, next: 0, attempt: 0, step: 'on' })]);
const answer = (h: Bed, text: string, target: string) => h.say(text, { reply: true, replyToMessage: target });

test('배우기를 켜면 답장으로 단 "무시해 줘"와 "취소"가 답이 나간 말도 거둔다. 나간 답과 그 ✅는 그대로고, 글은 접수대가 죽어 반응 루프가 내도 같으며 한 번만 나간다', async () => {
  const cases: [string, boolean, string][] = [
    ['무시해 줘', false, IGNORED], ['무시해 줘', true, `${IGNORED} ${UNLEARNED}`], ['취소', false, FRONT_TEXT.cancelled], ['취소', true, `${FRONT_TEXT.cancelled} ${UNLEARNED}`],
  ];
  for (const [text, learned, told] of cases) for (const died of [false, true]) {
    const name = JSON.stringify([text, learned, died]);
    const h = await setup({ learns: true });
    const id = await h.ask();
    await h.react();
    await h.reply(id, MEMO);
    await h.react();
    if (learned) await learnFrom(h, id);
    const later = await h.ask('다른 것도 봐 줘');
    const kicks = h.kicks.length;
    // 답 글에 단 답장도 그 답이 답한 말을 거둔다.
    const message = answer(h, text, died ? id : h.api.posted.at(-1)!.id);
    if (died) await h.desk.cancel({ messageId: message.id, channelId: CHAT.channel, actorId: OWNER, reply: { to: id, ...(text === '취소' ? { evenAnswered: true as const } : { ignore: true as const }) } });
    else await h.front.receive(message);
    assert.deepEqual([await h.withdrawn(), h.kicks.length], [[id], kicks + 1], name);
    h.api.take();
    await h.settleAll();
    // 같은 이벤트가 다시 와도 글과 취소를 더하지 않는다.
    await h.front.receive(message);
    await h.settleAll();
    assert.deepEqual([await h.screen(id, message.id), await h.cancelRows()], [['✅', '', [told]], []], name);
    assert.deepEqual(h.api.take().filter(call => !call.includes(later)), [post(told, message.id)], name);
    await opened.pop()!.pg.close();
  }
});

test('배우기를 켜도 답이 나간 말을 거두는 답장은 "취소"와 "무시해 줘"뿐이다. 나머지 답장은 올리브로 가고, 답이 나가지 않은 말은 지금처럼 거둔다', async () => {
  const h = await setup({ learns: true });
  const id = await h.ask();
  await h.reply(id, '같은 설정을 다른 곳에도 넣을까요?');
  await learnFrom(h, id);
  const question = h.api.posted.at(-1)!.id;
  // 화면에는 인용이 아닌 뒷말이 보이는 "취소"는 거두는 말이 아니다.
  const asked = `취소\n<@${BOT}> >>> 라고 쓰면 어떻게 돼?`;
  for (const text of ['아니', '아니야', '아니요.', '멈춰', '그만해', asked]) for (const target of [question, id]) {
    const message = text === asked ? h.say('', { text, reply: true, replyToMessage: target }) : answer(h, text, target);
    assert.equal((await h.front.receive(message)).outcome, 'submitted', text);
    assert.equal((await inputByMessage(h.db, message.id))?.state, 'open', text);
  }
  assert.deepEqual([await h.withdrawn(), await h.cancelRows()], [[], []]);
  for (const text of ['아니요', '멈춰', '그만']) for (const replied of [true, false]) {
    h.f.advance(1);
    const working = await h.ask();
    await h.front.receive(replied ? answer(h, text, working) : h.say(text));
    assert.equal((await h.withdrawn()).includes(working), true, text);
  }
});

test('답장이 아닌 "취소", "멈춰", "그만"은 배우기를 켜도 마지막 부탁의 취소를 늘 적고 꺼진 봇과 똑같이 알린다. 켠 봇은 배운 문장이 있을 때 그 한 줄만 더한다', async () => {
  // 첫 글은 목적 칸이 answer인 시작 알림이라 일이 아직 돌고 있다.
  for (const [told, screen] of [[START, ['🚫', '✅', []]], [MEMO, ['✅', '', [FRONT_TEXT.cancelled]]]] as const) {
    for (const text of ['취소', '멈춰', '그만']) for (const [learns, learned] of [[false, false], [true, false], [true, true]] as const) {
      const name = JSON.stringify([told, text, learns, learned]);
      const h = await setup({ learns });
      const id = await h.ask();
      await h.react();
      await h.reply(id, told);
      await h.react();
      if (learned) await learnFrom(h, id);
      const kicks = h.kicks.length;
      const cancel = await h.cancel(text);
      await h.settleAll();
      const notes = learned ? [[...screen[2], UNLEARNED].join(' ')] : screen[2];
      assert.deepEqual([await h.withdrawn(), h.kicks.length, await h.screen(id, cancel)], [[id], kicks + 1, [screen[0], screen[1], notes]], name);
      await opened.pop()!.pg.close();
    }
  }
});

test('배우기를 켠 두 봇이 같은 새 글 "취소"를 차례로 받고 그사이 새 부탁이 들어와도 새 부탁은 남는다', async () => {
  const h = await setup({ learns: true });
  const id = await h.ask();
  await h.reply(id, MEMO);
  const cancel = h.say('취소');
  assert.equal((await h.front.receive(cancel)).outcome, 'cancel');
  h.f.advance(1);
  await h.ask('다른 것도 봐 줘');
  const other = new FrontIntake(h.f.store, h.f.gate, h.f.reader, undefined, () => {}, new FrontOliveDesk(h.db, null, h.f.now, () => {}, { setInterval: () => 0, clearInterval: () => {} }, 1, true));
  assert.equal((await other.receive(cancel)).outcome, 'cancel');
  assert.deepEqual([await h.withdrawn(), (await h.screen(id, cancel.id))[2]], [[id], [FRONT_TEXT.cancelled]]);
});

test('배우기를 켜면 답이 나간 뒤 새 글로 쓴 "아니" 꼴은 올리브로 가고, 같은 말이 다시 와도 자기나 그 뒤의 부탁을 거두지 않는다', async () => {
  // 둘째 답은 낱말만 보면 시작 알림이다.
  for (const told of ['같은 설정을 다른 곳에도 넣을까요?', RESTORED]) for (const text of ['아니', '아니야', '아니요']) {
    const h = await setup({ learns: true });
    const id = await h.ask();
    await h.reply(id, told);
    await learnFrom(h, id);
    h.f.advance(1);
    const no = h.say(text);
    assert.equal((await h.front.receive(no)).outcome, 'submitted');
    assert.equal((await h.front.receive(no)).outcome, 'submitted');
    h.f.advance(1);
    await h.ask('다른 것도 봐 줘');
    assert.equal((await h.front.receive(no)).outcome, 'submitted');
    assert.deepEqual([await h.withdrawn(), await h.cancelRows(), (await h.screen(id, no.id))[2]], [[], [], []], JSON.stringify([told, text]));
    await opened.pop()!.pg.close();
  }
});

test('배우기를 켜도 하던 일을 거두면 지금처럼 반응으로 알리고, 배운 문장이 있으면 그 한 줄만 글로 낸다. ✅를 달지 못하면 글 하나에 함께 적는다', async () => {
  for (const learned of [false, true]) for (const refused of [false, true]) {
    const name = JSON.stringify([learned, refused]);
    const h = await setup({ learns: true });
    const id = await h.ask();
    await h.react();
    if (learned) await learnFrom(h, id);
    const message = answer(h, '무시해 줘', id);
    await h.front.receive(message);
    if (refused) h.api.before = call => { if (call.startsWith('PUT')) throw new DiscordRejected(403); };
    await h.settleAll();
    assert.deepEqual(await h.screen(id, message.id), refused ? ['', '', [learned ? `${CANCELLED_REPLIED_TEXT} ${UNLEARNED}` : CANCELLED_REPLIED_TEXT]] : ['🚫', '✅', learned ? [UNLEARNED] : []], name);
    assert.deepEqual(await h.cancelRows(), [], name);
    await opened.pop()!.pg.close();
  }
});

test('배우기를 켰을 때 적힌 취소를 끈 봇이 이어받으면 배우기가 없던 때의 글만 낸다', async () => {
  for (const [how, screen] of [['반응', ['🚫', '✅', []]], ['반응 거절', ['', '', [CANCELLED_REPLIED_TEXT]]], ['답이 나간 말', ['✅', '', [FRONT_TEXT.cancelled]]]] as const) {
    const h = await setup({ learns: true });
    const id = await h.ask();
    await h.react();
    if (how === '답이 나간 말') { await h.reply(id, MEMO); await h.react(); }
    await learnFrom(h, id);
    const message = answer(h, '무시해 줘', id);
    // 접수대가 글을 넣기 전에 죽었다.
    await h.desk.cancel({ messageId: message.id, channelId: CHAT.channel, actorId: OWNER, reply: { to: id, ignore: true } });
    assert.deepEqual((await h.cancelRows()).map(row => [row.learned, row.ignored]), [[true, true]], how);
    if (how === '반응 거절') h.api.before = call => { if (call.startsWith('PUT')) throw new DiscordRejected(403); };
    await h.settleAll(false);
    assert.deepEqual([await h.screen(id, message.id), await h.cancelRows()], [screen, []], how);
    await opened.pop()!.pg.close();
  }
});

test('"무시해 줘"가 가리킨 말을 찾지 못했거나 이미 거뒀으면 아무것도 거두지 않고 그 말에 다시 답장해 달라고 답한다', async () => {
  const h = await setup({ learns: true });
  const gone = await h.ask();
  await h.cancelReply(gone);
  const last = await h.ask('다른 것도 봐 줘');
  for (const options of [{ reply: true, replyToMessage: gone }, { reply: true, replyToMessage: '6971' }, { reply: true }] as const) {
    const message = h.say('무시해 줘', options);
    await h.front.receive(message);
    assert.deepEqual((await h.screen(last, message.id))[2], [IGNORE_NONE], JSON.stringify(options));
  }
  assert.deepEqual(await h.withdrawn(), [gone]);
});

test('"무시해 줘"는 배우기를 켰고 답장이고 글 전체가 그 꼴일 때만 거두는 말이고, 나머지는 올리브로 간다', async () => {
  for (const text of ['무시해 줘', '무시해줘요', '이거 무시해 주세요.', '이 말은 무시해', '무시', '그거 없던 걸로 해 줘', '없던 일로']) assert.equal(ignoreRequest(text), true, text);
  const ordinary = ['이 경고는 무시해도 돼?', '무시하고 계속해 줘', '그 알림은 무시해 줘', '무시해 줘야 할 경고가 뭐야', '무시하지 마', '없던 걸로 하면 어떻게 돼?', '무시해 줘. 그리고 배포해 줘'];
  for (const text of ordinary) assert.equal(ignoreRequest(text), false, text);
  const on = await setup({ learns: true });
  const off = await setup();
  for (const [h, messages] of [
    [on, (id: string) => [on.say('무시해 줘'), answer(on, ordinary[0]!, id), answer(on, '무시해 줘\n>>> 이건 빼고', id), on.say('', { text: `무시해 줘\n<@${BOT}> >>> 라고 쓰면 어떻게 돼?`, reply: true, replyToMessage: id })]],
    [off, (id: string) => [answer(off, '무시해 줘', id)]],
  ] as const) {
    const id = await h.ask();
    await h.reply(id, MEMO);
    const expected = h === on ? ['submitted', 'submitted', 'cancel', 'submitted'] : ['submitted'];
    const seen: string[] = [];
    for (const message of messages(id)) seen.push((await h.front.receive(message)).outcome);
    assert.deepEqual(seen, expected);
  }
  // 켰던 때의 배움 표시가 남아 있어도, 끈 봇의 취소는 글도 행도 배우기가 없던 때와 같다.
  // 같은 때에 받은 부탁 둘은 어느 쪽이 마지막인지 정해지지 않는다.
  off.f.advance(1);
  const answered = await off.ask();
  await off.reply(answered, MEMO);
  await learnFrom(off, answered);
  const replied = await off.cancelReply(answered);
  assert.deepEqual([replied.result, await off.withdrawn()], ['none', []]);
  const plain = off.say('취소');
  await off.front.receive(plain);
  const working = await off.ask();
  await learnFrom(off, working);
  await off.cancelReply(working);
  assert.deepEqual([(await off.screen(answered, plain.id))[2], (await off.cancelRows()).map(row => Object.keys(row).filter(key => key === 'learned' || key === 'ignored'))], [[FRONT_TEXT.cancelled], [[], []]]);
});

test('답이 나간 뒤에 거둔 말은 답한 말로, 답 없이 거둔 말은 취소로 센다. 답을 잃은 말로 세지 않는다', async () => {
  const h = await setup({ learns: true });
  const answered = await h.ask();
  await h.reply(answered, MEMO);
  h.f.advance(1);
  await h.front.receive(answer(h, '무시해 줘', answered));
  await h.front.receive(answer(h, '무시해 줘', await h.ask()));
  h.f.advance(FOLLOW_UP_MS + 300_000);
  const logs: string[] = [];
  const words = new FrontWordOutcomes({ db: h.db, now: h.f.now, log: event => { logs.push(event); } });
  await words.step();
  assert.deepEqual([words.metrics().split('\n').filter(line => line && !line.endsWith(' 0')), logs],
    [['homelab_bot_front_words{result="answered"} 1', 'homelab_bot_front_words{result="cancelled"} 1'], []]);
});
