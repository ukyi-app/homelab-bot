import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import type { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { loadPublisherConfig } from '../src/config.js';
import { DEFAULTS, Denied, DiscordRejected, PolicyUnavailable } from '../src/contracts.js';
import type { EventInput, Scope } from '../src/contracts.js';
import { Postgres, migrate } from '../src/database.js';
import type { Database } from '../src/database.js';
import { DiscordPublisher, ERASE_UNASKED } from '../src/discord.js';
import { DiscordProtocol, discordHttpApi } from '../src/discord-protocol.js';
import type { DiscordApi } from '../src/discord-protocol.js';
import { FrontButtons, PRESS_ANSWER_MS, PressUnanswered } from '../src/front-buttons.js';
import { ERASE_ASK_MS, ERASE_CLOSED, ERASE_UNSENT_MS, eraseAskText, FrontEraseAsks } from '../src/front-erase-asks.js';
import { FORGET_TEXT, FrontForgetIntake, recordedText } from '../src/front-forget-intake.js';
import { FrontForgetRunner } from '../src/front-forget-runner.js';
import { inheritForget, openForgets, recordForget } from '../src/front-forgets.js';
import { inputByMessage, insertCancel, insertInput, settleJob, waitingInputs } from '../src/front-input-jobs.js';
import type { InputJob, InputOutcome, InputSource } from '../src/front-input-jobs.js';
import { FRONT_TEXT, FrontIntake } from '../src/front-intake.js';
import type { ContextSource } from '../src/front-context.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import type { FrontRawPort } from '../src/front-olive-desk.js';
import { ACCEPTED_TEXT, FrontReactions, NOTICE_LOOK_MS, receivedMark } from '../src/front-reactions.js';
import { FrontReplies } from '../src/front-replies.js';
import { FrontWordOutcomes } from '../src/front-word-outcomes.js';
import { digestOf } from '../src/olive-control-canonical.js';
import { ERASE_CONFIRM_DIGEST } from '../src/olive-control-outputs.js';
import { dropDatabase } from './drop-database.js';
import { fixture, localDatabase, wireBody } from './helpers.js';
import { closeLedgers, initLedger, ledgerAt } from './ledger-fixture.js';
import { boot, publisherConfig, Trace, waitFor } from './t20-harness.js';

// 지우기 확인. 감독의 카드부터 발송함, 누름의 응답, 잊기 기록까지를 실제 출력 장부와 발송 길과 누름의 해석으로 본다. 문장과 번호와 토큰은 꾸며 낸 값이다.
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); await closeLedgers(); });
const folders: string[] = [];
await mkdir('.local', { recursive: true });
after(async () => { for (const path of folders) await rm(path, { recursive: true, force: true }); });

const BOT = '900000000000000001';
const OWNER = 'fixture-owner';
const GUILD = 'fixture-guild';
const TOKEN = 'Fixture-Interaction-Token_0123456789';
const chat: Scope = { kind: 'channel', guild: GUILD, channel: 'fixture-chat', parent: null };
const elsewhere: Scope = { kind: 'channel', guild: GUILD, channel: 'fixture-notifications', parent: null };
// Discord의 글 ID는 만든 때를 담는다.
let serial = 0n;
const idAt = (ms: number) => String((BigInt(ms - 1_420_070_400_000) << 22n) + ++serial);

interface Saying { repliedTo?: string | null; outcome?: InputOutcome | null; copies?: readonly InputJob[]; scope?: Scope; actor?: string; source?: InputSource; marked?: boolean }

async function open(o: { db?: Database; learns?: boolean; start?: number } = {}) {
  let db = o.db!;
  if (!db) { const local = await localDatabase(); closers.push(() => (local.pg as PGlite).close()); db = local.db; }
  const f = await fixture(db, { start: o.start });
  f.rest.sendMessage = async (channel, body) => {
    const record = { id: idAt(f.now()), channel, body };
    f.rest.messages.push(record);
    return record;
  };
  const logs: { event: string; fields?: Record<string, unknown> }[] = [];
  const log = (event: string, fields?: Record<string, unknown>) => { logs.push({ event, fields }); };
  const publisher = new DiscordPublisher(f.store, f.gate, f.rest, log, true, true, undefined, false, false, { feedback: false, erase: true });
  // 누름의 응답이 나간 그대로. answer가 던지면 응답이 실패한 것이다.
  const wire = { answers: [] as { content: string; buttons: string[] }[], answer: (): unknown => undefined };
  const api: DiscordApi = { request: async (_method, _path, body) => {
    const { data } = wireBody(body) as { data: { content: string; components: { components: { custom_id: string }[] }[] } };
    wire.answers.push({ content: data.content, buttons: data.components.flatMap(row => row.components.map(button => button.custom_id)) });
    return wire.answer();
  } };
  const unused: DiscordApi = { request: async () => assert.fail('누름이 다른 전송을 썼다') };
  const inbox = { receive: async () => assert.fail('누름이 말 입구에 닿았다') };
  // 부를 때마다 새로 뜬 봇이다. 기억은 DB에만 있다.
  const bot = (over: Database = db, settled?: (channel: string) => Promise<void>) => {
    const forgets = new FrontForgetIntake({ db: over, store: f.store, now: f.now, log, kick: () => {}, pause: async () => {}, dropped: () => {}, settled });
    const asks = new FrontEraseAsks({ db: over, store: f.store, gate: f.gate, now: f.now, log, learns: o.learns === true, forgets: () => forgets, edit: input => publisher.edit(input) });
    const protocol = new DiscordProtocol(unused, BOT, f.now, undefined, undefined, { desk: new FrontButtons({ erase: asks }), api });
    return { forgets, asks, replies: new FrontReplies({ db: over, now: f.now, log, eraseAsks: asks }),
      press: (customId: string, messageId: string, raw: Record<string, unknown> = {}) => protocol.gateway('INTERACTION_CREATE', { id: '9100', token: TOKEN, type: 3, channel_id: chat.channel, guild_id: GUILD,
        member: { user: { id: OWNER } }, message: { id: messageId }, data: { custom_id: customId, component_type: 2 }, ...raw }, inbox) };
  };
  const first = bot();
  const said = async (s: Saying = {}): Promise<InputJob> => {
    f.advance(1_000);
    const messageId = idAt(f.now());
    await insertInput(db, { messageId, scope: s.scope ?? chat, actorId: s.actor ?? OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: f.now(), stopGeneration: 0,
      source: s.source, repliedTo: s.repliedTo, ...(s.marked ? { mark: receivedMark({ id: messageId, channel: chat.channel }, f.now()) } : {}), context: (s.copies ?? []).map(copy => ({ inputJobId: copy.jobId, withReply: true })) }, f.now());
    if (s.outcome !== null) await settleJob(db, 'front_input_jobs', (await inputByMessage(db, messageId))!.jobId, s.outcome ?? 'queued', f.now());
    return (await inputByMessage(db, messageId))!;
  };
  // 감독이 이 입력의 카드를 부탁한다.
  const card = async (inputJobId: string, over: Record<string, unknown> = {}, on: Pick<FrontReplies, 'receive'> = first.replies) => {
    const body = { job_id: randomUUID(), input_job_id: inputJobId, candidate_digest: ERASE_CONFIRM_DIGEST, stop_generation: 0, execution_generation: 3, ...over };
    return { jobId: body.job_id, status: await on.receive({ job_id: body.job_id, action: 'approval_card_request', request_digest: digestOf(body) }, body) };
  };
  const deliver = async () => { while (await publisher.deliver()) { /* 발송함을 비운다 */ } };
  // 지울 말, 그 말에 답장한 부탁, 나간 확인 글까지.
  const asked = async (copies = 0) => {
    const target = await said();
    for (let i = 0; i < copies; i++) await said({ copies: [target] });
    const request = await said({ repliedTo: target.messageId });
    const { jobId, status } = await card(request.jobId);
    assert.deepEqual(status, SHOWN);
    await deliver();
    const posted = f.rest.messages.at(-1)!;
    return { target, request, jobId, messageId: posted.id, postedAt: f.now(), erase: `olive-erase:${jobId}.1`, keep: `olive-keep:${jobId}.1` };
  };
  const marks = async () => Object.fromEntries((await db.query<{ input: string; cause: string }>('SELECT input_job_id AS input, cause FROM front_input_forgets')).rows.map(row => [row.input, row.cause]));
  const asks = async () => (await db.query<{ input: string; target: string; shown: string[]; seq: number; state: string }>('SELECT input_job_id AS input, target_job_id AS target, shown_ids AS shown, seq, state FROM front_erase_asks ORDER BY created_at, card_job_id')).rows;
  const state = async () => (await asks()).map(row => [row.state, row.seq]);
  const keys = async (like: string) => (await db.query<{ key: string }>('SELECT idempotency_key AS key FROM outbox WHERE idempotency_key LIKE $1 ORDER BY 1', [like])).rows.map(row => row.key);
  // 감독이 열린 잊기에 모두 답한 뒤의 끝 알림까지.
  const finish = async () => {
    await deliver();
    for (const job of await openForgets(db)) await settleJob(db, 'front_input_forgets', job.jobId, 'recorded', f.now());
    const entries: { memoryId: string }[] = [];
    await new FrontForgetRunner({ db, now: f.now, log, raw: () => ({ forget: async () => true }), kick: () => {}, finished: (tx, id) => bot().forgets.finished(tx, id),
      ledger: { append: async entry => { entries.push(entry); }, has: async id => entries.some(entry => entry.memoryId === id), entries: async () => [] } }).tick();
    await deliver();
  };
  return { db, f, logs, log, wire, bot, first, said, card, deliver, asked, marks, asks, state, keys, finish, publisher };
}
type Harness = Awaited<ReturnType<typeof open>>;
const SHOWN = { state: 'confirmed', result: { outcome: 'shown' } };
const REFUSED = { state: 'confirmed', result: { outcome: 'refused' } };
const refusals = async (h: Harness) => (await h.db.query<{ refusal: string | null }>("SELECT refusal FROM front_output_jobs WHERE action = 'approval_card_request' ORDER BY received_at, job_id")).rows.map(row => row.refusal);
const last = (h: Harness) => h.wire.answers.at(-1);

// ---- 글과 상수

test('두 저장소의 카드는 같은 고정 값을 쓴다: 옮겨 온 표본의 카드가 실은 값이 봇의 상수다', async () => {
  const sample = JSON.parse(await readFile('test/fixtures/olive-control-v2/accept/approval-card-request.json', 'utf8')) as { message: { body: { candidate_digest: string } } };
  assert.equal(sample.message.body.candidate_digest, ERASE_CONFIRM_DIGEST);
});

test('확인 글은 함께 지워질 말의 수와 되돌릴 수 없다는 것을 말하고, 배우기를 켰을 때만 배운 문장을 말한다', () => {
  assert.equal(eraseAskText(0, { learns: false }), '이 말을 지울까요? 이 말로 남긴 진단 메모도 지워지고, 되돌릴 수 없어요.');
  assert.equal(eraseAskText(2, { learns: true, grown: true }), '그사이 함께 지워질 말이 늘어서 다시 여쭤요. 이 말을 지울까요? 이 말의 사본이 든 다른 말 2개와 진단 메모도 지워지고, 되돌릴 수 없어요.'
    + ' 여기서 배운 문장도 지워지고, 바로잡은 말이었다면 옛 글을 다시 쓰게 돼요.');
});

// ---- 카드

test('카드: 확인 글은 지울 말에 답장으로 달리고 두 버튼이 있다. 출력 행과 확인 행이 함께 있고, 어느 쪽에도 지울 말의 내용이 없다', async () => {
  for (const learns of [false, true]) {
    const h = await open({ learns });
    const a = await h.asked(1);
    const [posted] = h.f.rest.messages;
    assert.equal(h.f.rest.messages.length, 1);
    assert.equal(posted!.body.content.split('\n')[0], eraseAskText(1, { learns }));
    assert.deepEqual(posted!.body.message_reference, { message_id: a.target.messageId, fail_if_not_exists: true });
    assert.deepEqual(posted!.body.components?.[0]?.components.map(button => [button.label, button.custom_id]), [['지워줘', a.erase], ['그냥 둘래', a.keep]]);
    const [row] = await h.asks();
    assert.deepEqual([row!.input, row!.target, row!.seq, row!.state, row!.shown.length, row!.shown.includes(a.target.jobId)], [a.request.jobId, a.target.jobId, 1, 'waiting', 2, true]);
    assert.deepEqual((await h.db.query('SELECT outcome, refusal, input_job_id FROM front_output_jobs')).rows, [{ outcome: 'shown', refusal: null, input_job_id: null }]);
    assert.deepEqual(await h.marks(), {});
  }
});

test('카드: 답장이면 가리킨 말, 아니면 같은 대화에서 바로 앞에 쓴 말을 고른다. 잊은 말과 경보와 다른 대화의 말과 다른 사람의 말은 바로 앞의 말이 아니다', async () => {
  const h = await open();
  const old = await h.said();
  const before = await h.said();
  const forgotten = await h.said();
  await recordForget(h.db, { inputJobId: forgotten.jobId, requestMessageId: '1' }, h.f.now());
  await h.said({ source: 'alert' });
  await h.said({ scope: elsewhere });
  await h.said({ actor: 'fixture-other' });
  const plain = await h.said({ repliedTo: 'none' });
  // 부탁보다 뒤에 온 말은 카드가 늦게 와도 고르지 않는다.
  await h.said();
  assert.deepEqual((await h.card(plain.jobId)).status, SHOWN);
  const reply = await h.said({ repliedTo: old.messageId, outcome: null });
  assert.deepEqual((await h.card(reply.jobId)).status, SHOWN);
  assert.deepEqual((await h.asks()).map(row => [row.input, row.target]), [[plain.jobId, before.jobId], [reply.jobId, old.jobId]]);
});

test('카드: 지울 말을 고르지 못하면 거절하고 아무것도 묻지 않는다. 봇의 글, 모르는 글, 답장인지 모르는 부탁, 이미 잊은 말, 앞선 말이 없는 대화, 거절됐거나 거둔 부탁, 경보', async () => {
  const h = await open();
  const first = await h.said({ repliedTo: 'none' });
  const target = await h.said(), gone = await h.said();
  await recordForget(h.db, { inputJobId: gone.jobId, requestMessageId: '1' }, h.f.now());
  // 봇이 그 말에 낸 글. 입력이 아니라 발송함의 글이다.
  await h.f.store.enqueue({ key: 'fixture:notice', actor: OWNER, scope: chat, revision: 'at-send', payload: { kind: 'message', channel: chat.channel, content: '지어낸 안내', classification: 'safe_summary', replyTo: target.messageId } });
  await h.deliver();
  const own = h.f.rest.messages[0]!.id;
  const withdrawn = await h.said({ repliedTo: target.messageId });
  await h.db.transaction(tx => insertCancel(tx, { messageId: '7', inputJobId: withdrawn.jobId }, h.f.now()));
  const cases: [string, string][] = [['앞선 말이 없다', first.jobId], ['없는 입력', randomUUID()], ['거둔 부탁', withdrawn.jobId]];
  for (const [name, s] of [['봇의 글', { repliedTo: own }], ['모르는 글', { repliedTo: '12345' }], ['답장인지 모름', { repliedTo: null }], ['이미 잊은 말', { repliedTo: gone.messageId }],
    ['거절된 부탁', { repliedTo: target.messageId, outcome: 'refused' }], ['경보', { repliedTo: target.messageId, source: 'alert' }], ['자기 자신', {}]] as [string, Saying][]) cases.push([name, (await h.said(s)).jobId]);
  for (const [name, input] of cases) assert.deepEqual((await h.card(input)).status, REFUSED, name);
  assert.deepEqual(new Set(await refusals(h)), new Set(['erase_target']));
  assert.deepEqual([await h.asks(), await h.keys('front-erase-ask:%')], [[], []]);
});

test('카드: 지우기 확인이 아닌 카드는 확인 글 없이 거절하고, 같은 부탁의 둘째 카드는 shown이지만 글은 하나다', async () => {
  const h = await open();
  const a = await h.asked();
  const other = await h.said({ repliedTo: a.target.messageId });
  assert.deepEqual((await h.card(other.jobId, { candidate_digest: 'd'.repeat(64) })).status, REFUSED);
  assert.deepEqual((await h.card(a.request.jobId)).status, SHOWN);
  // 같은 카드의 재전달도 적힌 그대로다.
  assert.deepEqual((await h.card(a.request.jobId, { job_id: a.jobId })).status, SHOWN);
  await h.deliver();
  assert.deepEqual([(await h.asks()).length, h.f.rest.messages.length, (await refusals(h)).filter(Boolean)], [1, 1, ['out_of_scope']]);
  assert.match(h.first.replies.metrics(), /action="approval_card_request",result="shown"\} 2\n/);
});

test('카드: 확인 글을 넣지 못하면 출력 행도 남지 않아, 감독이 다시 보낸 카드가 처음처럼 된다', async () => {
  const h = await open();
  const target = await h.said(), request = await h.said({ repliedTo: target.messageId });
  const cut: Database = { ...h.db, transaction: (fn, deadline) => h.db.transaction(tx => fn({ ...tx, query: (sql, params) => sql.includes('INSERT INTO outbox') ? Promise.reject(new Error('Connection terminated')) : tx.query(sql, params) }), deadline) };
  const job = randomUUID();
  await assert.rejects(h.card(request.jobId, { job_id: job }, h.bot(cut).replies), /Connection terminated/);
  assert.deepEqual([await refusals(h), await h.asks()], [[], []]);
  assert.deepEqual((await h.card(request.jobId, { job_id: job })).status, SHOWN);
});

// ---- 지울 말이 화면에 없다

// Discord의 오류 본문. 꼴은 Discord 문서 "Error Messages"의 것이다.
const invalid = (field: string, code: string) => ({ message: 'Invalid Form Body', code: 50035, errors: { [field]: { _errors: [{ code, message: 'fixture' }] } } });
const GONE: [string, number, unknown][] = [['답장할 글이 없음', 400, invalid('message_reference', 'MESSAGE_REFERENCE_UNKNOWN_MESSAGE')], ['답장할 글이 없음, 다른 이름', 400, invalid('message_reference', 'REPLIES_UNKNOWN_MESSAGE')],
  ['모르는 글', 404, { message: 'Unknown Message', code: 10008 }]];
const OTHER: [string, number, unknown][] = [['답장할 수 없는 글', 400, invalid('message_reference', 'REPLIES_CANNOT_REPLY_TO_SYSTEM_MESSAGE')], ['본문이 틀림', 400, invalid('content', 'BASE_TYPE_MAX_LENGTH')],
  ['기록을 읽을 권한이 없음', 400, { message: 'Cannot reply without permission to read message history', code: 160002 }], ['보낼 권한이 없음', 403, { message: 'Missing Permissions', code: 50013 }],
  ['모르는 채널', 404, { message: 'Unknown Channel', code: 10003 }], ['읽을 수 없는 본문', 400, undefined]];

test('지울 말이 화면에 없으면 확인 글은 나가지 않고 그 사실을 한 번 알린다. 다른 까닭의 거절에는 찾지 못했다고 말하지 않는다. 지운 것은 없고 다음 부탁에는 새로 묻는다', async () => {
  const h = await open();
  const posts: { content: string; message_reference?: { message_id: string; fail_if_not_exists: boolean } }[] = [];
  let refuse: { status: number; body: unknown } | undefined;
  const api = discordHttpApi('fixture-token', (async (_url: string, init: RequestInit = {}) => {
    const sent = JSON.parse(String(init.body)) as (typeof posts)[number];
    if (refuse && sent.message_reference?.fail_if_not_exists) return refuse.body === undefined ? new Response('<html>', { status: refuse.status }) : Response.json(refuse.body, { status: refuse.status });
    posts.push({ ...sent, content: sent.content.split('\n')[0]! });
    return Response.json({ id: idAt(h.f.now()) });
  }) as unknown as typeof fetch, h.f.now);
  const publisher = new DiscordPublisher(h.f.store, h.f.gate, new DiscordProtocol(api, BOT, h.f.now), h.log, true, true, undefined, false, false, { feedback: false, erase: true });
  const deliver = async () => { while (await publisher.deliver()) { /* 발송함을 비운다 */ } };
  const ask = async () => {
    const target = await h.said(), request = await h.said({ repliedTo: target.messageId });
    assert.deepEqual((await h.card(request.jobId)).status, SHOWN);
    await deliver();
    return target;
  };
  for (const [cases, text] of [[GONE, ERASE_UNASKED.gone], [OTHER, ERASE_UNASKED.rejected]] as const) for (const [name, status, body] of cases) {
    refuse = { status, body };
    posts.length = 0;
    await ask();
    await deliver();
    assert.deepEqual(posts.map(post => [post.content, post.message_reference]), [[text, undefined]], name);
  }
  const refusedAsks = GONE.length + OTHER.length;
  assert.deepEqual([await h.marks(), await h.state()], [{}, Array(refusedAsks).fill(['waiting', 1])]);

  refuse = undefined;
  posts.length = 0;
  const target = await ask();
  assert.deepEqual(posts.map(post => [post.content, post.message_reference]), [[eraseAskText(0, { learns: false }), { message_id: target.messageId, fail_if_not_exists: true }]]);
  h.f.advance(ERASE_UNSENT_MS);
  await h.first.asks.expire();
  assert.deepEqual([await h.marks(), new Set((await h.state()).map(([state]) => state))], [{}, new Set(['expired'])]);
});

test('답장할 글이 없어도 나가야 하는 글이 거절되면 본문을 읽지 않고, 확인 글의 알림도 내지 않는다', async () => {
  const h = await open();
  const answers: Response[] = [], sent: string[] = [];
  const api = discordHttpApi('fixture-token', (async (_url: string, init: RequestInit = {}) => {
    sent.push(String(init.body));
    answers.push(Response.json(GONE[0]![2], { status: 400 }));
    return answers.at(-1)!;
  }) as unknown as typeof fetch, h.f.now);
  const publisher = new DiscordPublisher(h.f.store, h.f.gate, new DiscordProtocol(api, BOT, h.f.now), h.log, true, true, undefined, false, false, { feedback: false, erase: true });
  await h.f.store.enqueue({ key: 'fixture:notice', actor: OWNER, scope: chat, revision: 'at-send', payload: { kind: 'message', channel: chat.channel, content: '지어낸 안내', classification: 'safe_summary', replyTo: '11' } });
  // 거절된 알림이 다시 알림을 만들면 발송함이 비지 않는다.
  for (let i = 0; i < 5 && await publisher.deliver(); i++) { /* 발송함을 비운다 */ }
  assert.ok(sent.length === 1 && sent[0]!.includes('"message_reference":{"message_id":"11","fail_if_not_exists":false}'));
  assert.deepEqual([answers[0]!.bodyUsed, (await h.db.query('SELECT idempotency_key AS key, state FROM outbox')).rows], [false, [{ key: 'fixture:notice', state: 'blocked' }]]);
});

// ---- 누름

test('누름: 다른 사람, 채널, 서버, 글이면 응답도 기록도 없고, 이어 관리자가 누르면 지워진다', async () => {
  const h = await open();
  const a = await h.asked(1);
  const rows = async () => (await h.db.query("SELECT i::text AS i FROM front_input_jobs i UNION ALL SELECT e::text FROM front_erase_asks e UNION ALL SELECT o::text FROM outbox o ORDER BY 1")).rows;
  const held = await rows();
  for (const raw of [{ member: { user: { id: 'fixture-other' } } }, { channel_id: elsewhere.channel }, { guild_id: 'fixture-elsewhere' }, { guild_id: undefined }, { message: { id: a.target.messageId } }]) {
    for (const button of [a.erase, a.keep]) await assert.rejects(h.first.press(button, a.messageId, raw), Denied, JSON.stringify(raw));
  }
  await assert.rejects(h.first.press(`olive-erase:${randomUUID()}.1`, a.messageId), Denied);
  assert.deepEqual([await h.marks(), await rows(), h.wire.answers], [{}, held, []]);

  await h.first.press(a.erase, a.messageId);
  assert.deepEqual(Object.values(await h.marks()).sort(), ['asked', 'copy']);
  assert.equal((await h.marks())[a.target.jobId], 'asked');
  assert.deepEqual([h.wire.answers, await h.state()], [[{ content: ERASE_CLOSED.erased, buttons: [] }], [['erased', 1]]]);
  await h.finish();
  assert.deepEqual(h.f.rest.messages.slice(1).map(m => [m.body.content.split('\n')[0], m.body.message_reference])[0], [recordedText(1).split('\n')[0], { message_id: a.messageId, fail_if_not_exists: false }]);
  assert.deepEqual(await h.keys('front-forget-done:%'), [`front-forget-done:${a.messageId}`]);
});

test('누름: 그냥 두면 아무것도 지우지 않고, 끝난 확인을 다시 누르면 그 끝만 다시 보인다', async () => {
  const h = await open();
  const a = await h.asked();
  await h.first.press(a.keep, a.messageId);
  for (const button of [a.erase, a.keep]) await h.bot().press(button, a.messageId);
  assert.deepEqual([await h.marks(), await h.state(), h.wire.answers], [{}, [['kept', 1]], Array(3).fill({ content: ERASE_CLOSED.kept, buttons: [] })]);
  assert.deepEqual(await h.keys('front:%'), []);
});

test('누름: 그사이 함께 지워질 말이 늘었으면 하나도 지우지 않고 새 수로 다시 묻는다. 앞 회차의 누름은 지우지 않고, 새 회차의 누름이 지운다', async () => {
  const h = await open();
  const a = await h.asked(1);
  const more = await h.said({ copies: [a.target] });
  const grown = { content: eraseAskText(2, { learns: false, grown: true }), buttons: [`olive-erase:${a.jobId}.2`, `olive-keep:${a.jobId}.2`] };
  await h.first.press(a.erase, a.messageId);
  assert.deepEqual([await h.marks(), await h.state(), last(h), await h.keys('front:%')], [{}, [['waiting', 2]], grown, []]);
  assert.ok((await h.asks())[0]!.shown.includes(more.jobId));
  await h.first.press(a.erase, a.messageId);
  assert.deepEqual([await h.marks(), await h.state(), last(h)], [{}, [['waiting', 2]], grown]);
  await h.first.press(grown.buttons[0]!, a.messageId);
  assert.deepEqual([Object.keys(await h.marks()).length, await h.state(), last(h)], [3, [['erased', 2]], { content: ERASE_CLOSED.erased, buttons: [] }]);
});

test('누름: 다시 물은 뒤 앞 회차의 "그냥 둘래"도 그대로 두고, 함께 지워질 말이 줄었으면 다시 묻지 않고 지운다', async () => {
  const h = await open();
  const a = await h.asked(1);
  await h.said({ copies: [a.target] });
  await h.first.press(a.erase, a.messageId);
  await h.first.press(a.keep, a.messageId);
  assert.deepEqual([await h.marks(), await h.state()], [{}, [['kept', 2]]]);

  const b = await h.asked(2);
  const copy = (await h.asks())[1]!.shown.find(id => id !== b.target.jobId)!;
  await recordForget(h.db, { inputJobId: copy, requestMessageId: '1' }, h.f.now());
  await h.first.press(b.erase, b.messageId);
  assert.deepEqual([(await h.state())[1], last(h)?.content, (await h.marks())[b.target.jobId]], [['erased', 1], ERASE_CLOSED.erased, 'asked']);
});

test('누름: 그사이 답장 "잊어 줘"로 지운 말이면 새로 적지 않고 이미 잊었다고 답한다. 확인 글의 답은 하나 더 나가지 않는다', async () => {
  const h = await open();
  const a = await h.asked(1);
  const intake = new FrontIntake(h.f.store, h.f.gate, h.f.reader, undefined, h.log, undefined, undefined, undefined, undefined, h.first.forgets, undefined, undefined, undefined, undefined, true);
  const outcome = await intake.receive({ id: idAt(h.f.now()), actor: OWNER, scope: chat, kind: 'message', text: `<@${BOT}> 잊어 줘`, mention: true, botUser: BOT, reply: true, replyToMessage: a.target.messageId });
  assert.equal(outcome.outcome === 'forget' && await outcome.result, 'recorded');
  const held = await h.db.query('SELECT * FROM front_input_forgets ORDER BY job_id');
  await h.first.press(a.erase, a.messageId);
  assert.deepEqual(await h.db.query('SELECT * FROM front_input_forgets ORDER BY job_id').then(r => r.rows), held.rows);
  assert.deepEqual([await h.state(), last(h), await h.keys(`front:${a.messageId}`)], [[['already', 1]], { content: ERASE_CLOSED.already, buttons: [] }, []]);
});

test('누름의 시한: 답할 시간이 지난 뒤에 끝나는 지우기는 모두 되돌아가고, 다시 누르면 지워진다', async () => {
  const h = await open();
  const a = await h.asked(1);
  // 누름을 받고 확인 행을 읽는 데 시간을 다 썼다.
  const slow = (): Database => { let read = false; return { ...h.db, query: async (sql, params) => { const rows = await h.db.query<never>(sql, params); if (!read) { read = true; h.f.advance(PRESS_ANSWER_MS); } return rows; } }; };
  for (const button of [a.erase, a.keep]) await assert.rejects(h.bot(slow()).press(button, a.messageId), /front_button_failed/);
  assert.deepEqual([await h.marks(), await h.state(), await h.keys('front:%'), h.wire.answers], [{}, [['waiting', 1]], [], []]);
  await h.bot().press(a.erase, a.messageId);
  assert.deepEqual([Object.keys(await h.marks()).length, await h.state()], [2, [['erased', 1]]]);
});

test('누름의 시한은 누름을 받은 때부터 센다: 잊기를 적는 트랜잭션은 남은 시간과 제 상한 가운데 이른 쪽에서 끊긴다', async () => {
  const h = await open();
  const target = await h.said();
  const left: number[] = [];
  const over: Pick<Database, 'transaction'> = { transaction: async (_fn, deadline) => { left.push(deadline!.expiresAt - deadline!.now()); return { recorded: 0, already: 0 } as never; } };
  const spec = { inputJobId: target.jobId, requestMessageId: '1' };
  await recordForget(over, spec, 0);
  await recordForget(over, spec, 0, undefined, { expiresAt: 1_500, now: () => 1_000 });
  await recordForget(over, spec, 0, undefined, { expiresAt: 9_000, now: () => 1_000 });
  assert.ok(left[0]! > 1_500 && left[0]! <= 2_000 && left[1]! > 0 && left[1]! <= 500 && left[2]! > 1_500 && left[2]! <= 2_000, String(left));
});

// ---- 누름과 겹친 접수

// 앞말 읽기를 붙잡아 두는 실제 접수대. 그 앞말에는 지울 말이 들어 있다.
async function storing(h: Harness, erases = true) {
  const raw: FrontRawPort = { put: async (_bytes, receivedAt) => ({ ref: `front-raw/${randomUUID()}`, digest: 'a'.repeat(64), expiresAt: receivedAt + 168 * 3_600_000 }),
    forget: async () => true, read: async () => null, held: async () => false, metrics: () => '', close: async () => {}, purgeExpired: async () => ({ purged: 0, overdue: 0, unreadable: 0, complete: true }) };
  const desk = new FrontOliveDesk(h.db, raw, h.f.now, h.log, { setInterval: () => 0, clearInterval: () => {} }, 1, false, erases);
  desk.attach({ agreed: () => true, kickInputs: () => {} });
  desk.start();
  await waitFor(() => desk.ready());
  const bot = h.bot(h.db, channel => desk.settled(channel));
  const submit = (scope: Scope, context: ContextSource) => {
    h.f.advance(1_000);
    const messageId = idAt(h.f.now());
    return { messageId, done: desk.submit({ messageId, actorId: OWNER, scope, request: '지어낸 새 부탁', quoted: [], stopGeneration: 0, repliedTo: 'none', context: [context] }) };
  };
  // 읽기가 시작된 뒤에 돌아온다. release를 부르면 지울 말이 붙는다. target이 없으면 붙는 것 없이 접수된다.
  const held = async (target?: InputJob, scope: Scope = chat) => {
    let started!: () => void, release!: () => void;
    const began = new Promise<void>(resolve => { started = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    const sent = submit(scope, { kind: 'history', read: async () => { started(); await gate; return target && { text: '지어낸 앞말', from: [{ inputJobId: target.jobId, withReply: true }], receivedAt: target.receivedAt }; } });
    await began;
    return { ...sent, release };
  };
  return { desk, bot, submit, held };
}

test('누름과 겹친 새 말: 먼저 시작한 접수가 끝나기를 기다려 그 말까지 세어 다시 묻는다. 기다리는 동안 온 말은 누름을 기다리지 않고 접수된다', async () => {
  const h = await open();
  const s = await storing(h);
  const a = await h.asked();
  const early = await s.held(a.target);
  let pressed = false;
  const press = s.bot.press(a.erase, a.messageId).then(() => { pressed = true; });
  await waitFor(() => pressed || s.bot.forgets.busy(chat.channel));
  // 앞말 읽기(front-history.ts)는 busy면 붙이지 않는다.
  let busy = false;
  const late = s.submit(chat, { kind: 'history', read: async () => { busy = s.bot.forgets.busy(chat.channel); return undefined; } });
  assert.equal(await late.done, 'accepted');
  assert.deepEqual([busy, pressed, await h.marks()], [true, false, {}]);
  early.release();
  assert.equal(await early.done, 'accepted');
  await press;
  const word = (await inputByMessage(h.db, early.messageId))!;
  assert.deepEqual([await h.marks(), await h.state(), last(h)?.content], [{}, [['waiting', 2]], eraseAskText(1, { learns: false, grown: true })]);
  assert.deepEqual([(await h.asks())[0]!.shown.includes(word.jobId), await inheritForget(h.db, word, h.f.now())], [true, false]);
  await s.bot.press(`olive-erase:${a.jobId}.2`, a.messageId);
  assert.deepEqual(Object.keys(await h.marks()).sort(), [a.target.jobId, word.jobId].sort());
});

test('누름과 겹친 새 말: 기다리다 누름의 시한이 지나면 아무것도 지우지 않고, 다른 채널의 접수는 기다리지 않는다', async () => {
  const h = await open();
  const s = await storing(h);
  const a = await h.asked();
  const slow = await s.held();
  let ended = false;
  const press = s.bot.press(a.erase, a.messageId).then(() => 'answered', () => 'refused').finally(() => { ended = true; });
  await waitFor(() => ended || s.bot.forgets.busy(chat.channel));
  h.f.advance(PRESS_ANSWER_MS);
  slow.release();
  assert.deepEqual(await Promise.all([press, slow.done]), ['refused', 'accepted']);
  assert.deepEqual([await h.marks(), await h.state(), await h.keys('front:%'), h.wire.answers], [{}, [['waiting', 1]], [], []]);

  const b = await h.asked();
  const other = await s.held(b.target, elsewhere);
  let stored = false;
  const done = other.done.then(() => { stored = true; });
  await s.bot.press(b.erase, b.messageId);
  assert.deepEqual([stored, (await h.state())[1], last(h)?.content], [false, ['erased', 1], ERASE_CLOSED.erased]);
  other.release();
  await done;
});

test('조립: 누름이 기다리는 접수는 말 입구가 쓰는 그 접수대의 것이다', async () => {
  const main = await readFile('src/main.ts', 'utf8');
  assert.match(main, /new FrontForgetIntake\(\{[^\n]*settled: channel => desk\.settled\(channel\)/);
});

// ---- 확인 글에 답장한 "취소"

test('확인 글에 답장한 "취소"는 지울 말의 일을 멈추지 않고 확인도 그대로다. 봇의 다른 글에 답장한 취소와 스위치를 끈 봇의 질의는 지금 그대로다', async () => {
  for (const erases of [true, false]) {
    const h = await open();
    const sql: { text: string; params: unknown[] | undefined }[] = [];
    const over: Database = { ...h.db, transaction: (fn, deadline) => h.db.transaction(tx => fn({ ...tx, query: (text, params) => { sql.push({ text, params }); return tx.query(text, params); } }), deadline) };
    const s = await storing({ ...h, db: over }, erases);
    const a = await h.asked();
    const cancel = (to: string) => { h.f.advance(1_000); return s.desk.cancel({ messageId: idAt(h.f.now()), channelId: chat.channel, actorId: OWNER, reply: { to } }); };
    const cancelled = async () => (await h.db.query<{ id: string }>('SELECT input_job_id AS id FROM front_input_cancels')).rows.map(row => row.id);
    const result = await cancel(a.messageId);
    const asked = sql.find(({ text }) => text.includes('FROM outbox b JOIN front_input_jobs'))!;
    if (!erases) {
      assert.deepEqual([await cancelled(), asked.text.endsWith(" WHERE b.external_id = $1"), asked.params], [[a.target.jobId], true, [a.messageId]]);
      continue;
    }
    assert.deepEqual([result, await cancelled(), await h.state()], ['none', [], [['waiting', 1]]]);
    await h.f.store.enqueue({ key: 'fixture:notice', actor: OWNER, scope: chat, revision: 'at-send', payload: { kind: 'message', channel: chat.channel, content: '지어낸 안내', classification: 'safe_summary', replyTo: a.target.messageId } });
    await h.deliver();
    await cancel(h.f.rest.messages.at(-1)!.id);
    assert.deepEqual(await cancelled(), [a.target.jobId]);
  }
});

// ---- 응답을 못 냈을 때

test('응답이 실패하면 끝난 확인만 글을 고쳐 버튼을 없앤다. 다시 물은 글은 고치지 않고, 고치기까지 실패해도 까닭은 응답의 것 하나다', async () => {
  const h = await open();
  h.wire.answer = () => { throw new DiscordRejected(404); };
  const unanswered = (error: unknown) => error instanceof PressUnanswered && error.reason === 'rejected:404';
  const a = await h.asked();
  await h.said({ copies: [a.target] });
  await assert.rejects(h.first.press(a.erase, a.messageId), unanswered);
  assert.deepEqual([await h.state(), h.f.rest.edits], [[['waiting', 2]], []]);
  await assert.rejects(h.first.press(`olive-erase:${a.jobId}.2`, a.messageId), unanswered);
  assert.deepEqual(h.f.rest.edits, [{ channel: chat.channel, message: a.messageId, body: { content: ERASE_CLOSED.erased, allowed_mentions: { parse: [] }, components: [] } }]);
  const b = await h.asked();
  h.f.rest.editMessage = async () => { throw new Error('response_lost'); };
  await assert.rejects(h.first.press(b.keep, b.messageId), unanswered);
  assert.deepEqual((await h.state()).map(([state]) => state), ['erased', 'kept']);
});

// ---- 한 시간

test('한 시간: 나간 때부터 3,599,999ms에는 지워지고 3,600,000ms에는 지우지 않고 닫는다. 다시 물어도 처음 나간 때부터 센다', async () => {
  const h = await open();
  const a = await h.asked();
  h.f.advance(a.postedAt + ERASE_ASK_MS - 1 - h.f.now());
  await h.first.press(a.erase, a.messageId);
  assert.equal((await h.marks())[a.target.jobId], 'asked');
  const held = await h.marks();

  const b = await h.asked();
  await h.said({ copies: [b.target] });
  await h.first.press(b.erase, b.messageId);
  h.f.advance(b.postedAt + ERASE_ASK_MS - h.f.now());
  await h.first.press(`olive-erase:${b.jobId}.2`, b.messageId);
  assert.deepEqual([await h.marks(), await h.state(), last(h)], [held, [['erased', 1], ['expired', 2]], { content: ERASE_CLOSED.expired, buttons: [] }]);
});

test('누르지 않은 확인: 눈금이 글을 고쳐 버튼을 없앤 뒤에 닫는다. 고치지 못하면 다음 눈금에 다시 하고, 글이 없거나 막혔으면 행만 닫는다', async () => {
  const h = await open();
  const a = await h.asked();
  await h.first.asks.expire();
  // 마지막 순간에 누른 것이 답을 끝낼 때까지는 글을 건드리지 않는다.
  h.f.advance(a.postedAt + ERASE_ASK_MS + PRESS_ANSWER_MS - 1 - h.f.now());
  await h.first.asks.expire();
  assert.deepEqual([h.f.rest.edits, await h.state()], [[], [['waiting', 1]]]);
  h.f.advance(1);
  const edit = h.f.rest.editMessage.bind(h.f.rest);
  h.f.rest.editMessage = async () => { throw new Error('response_lost'); };
  await h.first.asks.expire();
  assert.deepEqual([await h.state(), h.logs.filter(line => line.event === 'front_erase_ask_expire_failed').length], [[['waiting', 1]], 1]);
  h.f.rest.editMessage = edit;
  await h.bot().asks.expire();
  assert.deepEqual([h.f.rest.edits, await h.state(), await h.marks()],
    [[{ channel: chat.channel, message: a.messageId, body: { content: ERASE_CLOSED.expired, allowed_mentions: { parse: [] }, components: [] } }], [['expired', 1]], {}]);
  await h.bot().asks.expire();
  assert.equal(h.f.rest.edits.length, 1);

  for (const status of [403, 404] as const) {
    const b = await h.asked();
    h.f.advance(b.postedAt + ERASE_ASK_MS + PRESS_ANSWER_MS - h.f.now());
    h.f.rest.editMessage = async () => { throw new DiscordRejected(status); };
    await h.first.asks.expire();
    assert.deepEqual((await h.state()).at(-1), ['expired', 1], String(status));
  }
});

test('고칠 권한이 없어진 확인 글: 두 시간까지는 눈금마다 다시 고치고 그 뒤에 행만 닫는다. 정책을 읽지 못한 것은 두 시간이 지나도 다시 한다', async () => {
  const h = await open();
  const a = await h.asked();
  const made = Number((await h.db.query<{ at: string }>('SELECT created_at::text AS at FROM front_erase_asks')).rows[0]!.at);
  const failures = () => h.logs.filter(line => line.event === 'front_erase_ask_expire_failed').length;
  const at = async (ms: number, error: Error) => { h.f.advance(made + ms - h.f.now()); h.f.gate.authorize = async () => { throw error; }; await h.first.asks.expire(); return [(await h.state())[0]![0], failures()]; };
  assert.deepEqual(await at(ERASE_ASK_MS + PRESS_ANSWER_MS + 1_000, new Denied()), ['waiting', 1]);
  assert.deepEqual(await at(ERASE_UNSENT_MS - 1, new Denied()), ['waiting', 2]);
  assert.deepEqual(await at(ERASE_UNSENT_MS, new PolicyUnavailable()), ['waiting', 3]);
  assert.deepEqual(await at(ERASE_UNSENT_MS, new Denied()), ['expired', 3]);
  assert.deepEqual([h.f.rest.edits, await h.marks()], [[], {}]);
  assert.ok(a.messageId);
});

test('나가지 못한 확인 글: 두 시간까지는 기다리고, 그 뒤에 행만 닫는다. 닫힌 뒤에는 보내지 않고 띄우지 못했다고 알린다. 늦게 나간 글은 나간 때부터 한 시간이다', async () => {
  const h = await open();
  const target = await h.said(), request = await h.said({ repliedTo: target.messageId });
  await h.card(request.jobId);
  const made = h.f.now();
  h.f.advance(ERASE_UNSENT_MS - 1);
  await h.first.asks.expire();
  assert.deepEqual(await h.state(), [['waiting', 1]]);
  h.f.advance(1);
  await h.first.asks.expire();
  assert.deepEqual([await h.state(), h.f.rest.edits], [[['expired', 1]], []]);
  await h.deliver();
  assert.deepEqual(h.f.rest.messages.map(m => [m.body.content.split('\n')[0], m.body.components]), [[ERASE_UNASKED.rejected, undefined]]);
  assert.deepEqual((await h.db.query('SELECT state FROM outbox WHERE idempotency_key LIKE $1', ['front-erase-ask:%'])).rows, [{ state: 'blocked' }]);

  const late = await h.said({ repliedTo: target.messageId });
  await h.card(late.jobId);
  h.f.advance(ERASE_ASK_MS);
  await h.deliver();
  h.f.advance(ERASE_ASK_MS);
  await h.first.asks.expire();
  assert.deepEqual((await h.state()).at(-1), ['waiting', 1]);
  assert.ok(h.f.now() > made);
});

// ---- 확인 글이 답이다

test('확인 글을 낸 부탁은 기다리는 말로 세지 않고 하루 세기에서 답한 말이다. 스위치를 끄면 둘 다 그 표를 읽지 않는다', async () => {
  const midnight = Date.parse('2027-01-15T00:00:00+09:00');
  const h = await open({ start: midnight - 3_600_000 });
  const a = await h.asked();
  const who = { actorId: OWNER, channelId: chat.channel };
  const sql: string[] = [];
  const spied: Database = { ...h.db, query: (text, params) => { sql.push(text); return h.db.query(text, params); } };
  const waiting = async (erases: boolean) => (await waitingInputs(spied, who, h.f.now(), erases)).requests;
  const counted = async (erases: boolean) => {
    const words = new FrontWordOutcomes({ db: spied, now: h.f.now, log: h.log, erases });
    await words.step();
    return [...words.metrics().matchAll(/result="(\w+)"\} ([1-9]\d*)/g)].map(m => [m[1], Number(m[2])]);
  };
  // 지울 말과 부탁의 두 말이다.
  assert.deepEqual([await waiting(true), await waiting(false)], [1, 2]);
  h.f.advance(midnight + 2 * 3_600_000 - h.f.now());
  sql.length = 0;
  assert.deepEqual([await waiting(false), await counted(false)], [2, [['unanswered', 2]]]);
  assert.ok(sql.length >= 2 && !sql.some(text => /front_erase_asks|'shown'/.test(text)));
  assert.deepEqual(await counted(true), [['answered', 1], ['unanswered', 1]]);
  assert.ok(a.messageId);
});

// 반응 루프와 지금 말마다 달린 반응.
function reacting(h: Harness) {
  const on = new Map<string, Set<string>>();
  const at = (message: string) => on.get(message) ?? on.set(message, new Set()).get(message)!;
  const rest = { addReaction: async (_channel: string, message: string, emoji: string) => { at(message).add(emoji); }, removeOwnReaction: async (_channel: string, message: string, emoji: string) => { at(message).delete(emoji); } };
  const reactions = new FrontReactions({ db: h.db, store: h.f.store, discord: () => rest, now: h.f.now, log: h.log, erases: true });
  return async (input: InputJob) => { while (await reactions.step()) { /* 한 바퀴씩 */ } return [...at(input.messageId)].join(''); };
}

test('하루 세기: 확인 글은 나간 때에만 답이다. 대신 나간 안내는 안내이고, 기다리거나 안내도 막혔거나 응답을 잃었으면 답 없음이다. 반응과 기다리는 말의 수도 같은 것을 본다', async () => {
  const midnight = Date.parse('2027-01-15T00:00:00+09:00');
  const h = await open({ start: midnight - 3_600_000 });
  const counted = async () => {
    const words = new FrontWordOutcomes({ db: h.db, now: () => midnight + 2 * 3_600_000, log: h.log, erases: true });
    await words.step();
    return Object.fromEntries([...words.metrics().matchAll(/result="(\w+)"\} ([1-9]\d*)/g)].map(m => [m[1], Number(m[2])]));
  };
  const mark = reacting(h);
  // 지울 말은 늘 답 없음 하나이고 기다리는 말 하나다. 기다리는 말의 수에서는 뺀다.
  let targets = 0;
  const ask = async () => {
    targets++;
    const target = await h.said(), request = await h.said({ repliedTo: target.messageId, marked: true });
    assert.deepEqual((await h.card(request.jobId)).status, SHOWN);
    return request;
  };
  const cancel = async (input: InputJob) => { h.f.advance(1_000); await insertCancel(h.db, { messageId: idAt(h.f.now()), inputJobId: input.jobId }, h.f.now()); h.f.advance(1_000); };
  const send = h.f.rest.sendMessage;
  // 부탁에 달린 반응, 기다리는 부탁의 수, 그 가운데 답이 도착해 보내는 중인 것.
  const seen = async (request: InputJob) => {
    const { requests, arrived, unconfirmed, passedOver } = await waitingInputs(h.db, { actorId: OWNER, channelId: chat.channel }, h.f.now(), true);
    assert.deepEqual([unconfirmed, passedOver], [0, null]);
    return [await mark(request), requests - targets, arrived];
  };

  const shown = await ask();
  assert.deepEqual(await counted(), { unanswered: 2 }, '발송 대기');
  assert.deepEqual(await seen(shown), ['👀', 1, 1], '발송 대기');
  await h.deliver();
  assert.deepEqual(await counted(), { answered: 1, unanswered: 1 }, '나감');
  assert.deepEqual(await seen(shown), ['✅', 0, 0], '나감');
  await h.db.query("UPDATE outbox SET state = 'unknown' WHERE external_id IS NOT NULL");
  assert.deepEqual(await counted(), { answered: 1, unanswered: 1 }, '글 ID를 받고 확정만 남음');
  assert.deepEqual(await seen(shown), ['✅', 0, 0], '글 ID를 받고 확정만 남음');
  await cancel(shown);
  assert.deepEqual(await counted(), { answered: 1, unanswered: 1 }, '나간 뒤의 취소');
  await cancel(await ask());
  await h.deliver();
  assert.deepEqual(await counted(), { answered: 1, cancelled: 1, unanswered: 2 }, '취소한 뒤에 나감');

  h.f.rest.sendMessage = async (channel, body) => { if (body.message_reference) throw new DiscordRejected(403); return send(channel, body); };
  const noticed = await ask();
  assert.equal(await mark(noticed), '👀');
  await h.publisher.deliver();
  assert.deepEqual(await counted(), { answered: 1, cancelled: 1, unanswered: 4 }, '거절됐고 안내는 발송 대기');
  assert.deepEqual(await seen(noticed), ['', 1, 1], '거절됐고 안내는 발송 대기');
  await h.deliver();
  assert.deepEqual(await counted(), { answered: 1, cancelled: 1, notice: 1, unanswered: 3 }, '안내만 나감');
  assert.deepEqual(await seen(noticed), ['', 0, 0], '안내만 나감');
  let lost!: InputJob;
  for (const [name, error, screen] of [['안내도 막힘', new DiscordRejected(403), ['', 0, 0]], ['응답을 잃음', new Error('response_lost'), ['👀', 1, 1]]] as const) {
    const { unanswered, ...rest } = await counted();
    h.f.rest.sendMessage = async () => { throw error; };
    lost = await ask();
    assert.equal(await mark(lost), '👀');
    await h.deliver();
    assert.deepEqual(await counted(), { ...rest, unanswered: unanswered! + 2 }, name);
    assert.deepEqual(await seen(lost), screen, name);
  }
  assert.deepEqual((await h.db.query('SELECT state, count(*)::int AS n FROM outbox GROUP BY state ORDER BY state')).rows, [{ state: 'blocked', n: 3 }, { state: 'sent', n: 2 }, { state: 'unknown', n: 2 }]);
  // 결과를 모르는 확인 글은 발송함이 하루 뒤에 닫는다.
  h.f.advance(DEFAULTS.unknownDeliveryMs);
  await h.f.store.retireUnknownDeliveries();
  assert.deepEqual(await seen(lost), ['', 0, 0], '끝내 모름');
});

test('접수 표시를 달기 전에 확인 글이 막히고 안내가 나갔으면 접수 글을 더 내지 않는다. 안내도 막혔으면 접수 글을 낸다', async () => {
  for (const blocked of [false, true]) {
    const h = await open();
    const send = h.f.rest.sendMessage, mark = reacting(h);
    h.f.rest.sendMessage = async (channel, body) => { if (blocked || body.message_reference) throw new DiscordRejected(403); return send(channel, body); };
    const target = await h.said(), request = await h.said({ repliedTo: target.messageId, marked: true });
    await h.card(request.jobId);
    await h.publisher.deliver();
    assert.equal(await mark(request), '', '안내는 발송 대기');
    assert.deepEqual(await h.keys('front:%'), [], '안내는 발송 대기');
    await h.deliver();
    h.f.advance(NOTICE_LOOK_MS);
    assert.equal(await mark(request), '');
    assert.deepEqual((await h.db.query("SELECT payload->>'content' AS text FROM outbox WHERE idempotency_key LIKE 'front:%'")).rows, blocked ? [{ text: ACCEPTED_TEXT }] : []);
  }
});

// ---- 말 입구

async function entrance(on: boolean) {
  const h = await open();
  const given: Record<string, unknown>[] = [];
  const olive = { submit: async (message: unknown) => { given.push(message as Record<string, unknown>); return 'submitted' as const; }, cancel: async () => assert.fail('취소가 아니다'), intake: () => 'open' as const };
  const intake = new FrontIntake(h.f.store, h.f.gate, h.f.reader, undefined, h.log, olive as never, undefined, undefined, undefined, h.first.forgets, undefined, undefined, undefined, undefined, on);
  let ids = 100;
  const say = async (text: string, extra: Partial<EventInput> = {}) => {
    const outcome = await intake.receive({ id: String(++ids), actor: OWNER, scope: chat, kind: 'message', text: `<@${BOT}> ${text}`, mention: true, botUser: BOT, ...extra });
    return outcome.outcome === 'forget' ? { ...outcome, result: await outcome.result } : outcome;
  };
  return { ...h, given, say };
}

test('답장 "잊어 줘"는 스위치를 켜도 끄나 같은 답과 같은 기록이다: 내 말, 이미 잊은 말, 봇의 안내, 모르는 글, 무엇에 답장했는지 모르는 답장', async () => {
  const runs: unknown[] = [];
  for (const on of [false, true]) {
    const h = await entrance(on);
    await insertInput(h.db, { messageId: '11', scope: chat, actorId: OWNER, sourceRef: 'front-raw/00000000-0000-4000-8000-000000000011', sourceDigest: 'a'.repeat(64), receivedAt: h.f.now(), stopGeneration: 0 }, h.f.now());
    await insertInput(h.db, { messageId: '12', scope: chat, actorId: OWNER, sourceRef: 'front-raw/00000000-0000-4000-8000-000000000012', sourceDigest: 'a'.repeat(64), receivedAt: h.f.now(), stopGeneration: 0,
      context: [{ inputJobId: (await inputByMessage(h.db, '11'))!.jobId, withReply: true }] }, h.f.now());
    await h.f.store.enqueue({ key: 'fixture:notice', actor: OWNER, scope: chat, revision: 'at-send', payload: { kind: 'message', channel: chat.channel, content: '지어낸 안내', classification: 'safe_summary' } });
    await h.db.query("UPDATE outbox SET state = 'sent', external_id = '13' WHERE idempotency_key = 'fixture:notice'");
    const outcomes = [];
    for (const extra of [{ replyToMessage: '11' }, { replyToMessage: '11' }, { replyToMessage: '13', replyTo: '13' }, { replyToMessage: '14' }, {}]) outcomes.push(await h.say('잊어 줘', { reply: true, ...extra }));
    runs.push([outcomes, (await h.db.query("SELECT i.message_id, f.cause, f.request_message_id FROM front_input_forgets f JOIN front_input_jobs i ON i.job_id = f.input_job_id ORDER BY 1")).rows,
      (await h.db.query("SELECT idempotency_key, payload FROM outbox ORDER BY 1")).rows, h.given]);
  }
  assert.deepEqual(runs[1], runs[0]);
  assert.deepEqual((runs[0] as [{ result: string }[]])[0].slice(0, 2).map(outcome => outcome.result), ['recorded', 'already']);
});

test('답장이 아닌 "잊어 줘"는 켜면 올리브로 넘어가고, 끄면 지금의 안내다. 켠 봇만 답장한 글을 입력과 함께 적는다', async () => {
  const off = await entrance(false), on = await entrance(true);
  assert.deepEqual([(await off.say('잊어 줘')).outcome, off.given.length], ['forget', 0]);
  assert.deepEqual((await off.db.query<{ text: string }>("SELECT payload->>'content' AS text FROM outbox")).rows.map(row => row.text), [FORGET_TEXT.unpicked]);
  for (const h of [off, on]) {
    await h.say('잊어 줘');
    await h.say('이 말은 지워 줄래', { reply: true, replyToMessage: '21' });
    await h.say('이 말은 지워 줄래', { reply: true, replyTo: '22' });
    await h.say('이 말은 지워 줄래', { reply: true });
  }
  assert.deepEqual(off.given.map(message => 'repliedTo' in message), [false, false, false]);
  assert.deepEqual(on.given.map(message => message.repliedTo), ['none', '21', '22', null]);
});

// ---- 게시 서버

const pem = (type: 'pkcs8' | 'spki') => { const keys = generateKeyPairSync('ed25519'); return (type === 'pkcs8' ? keys.privateKey.export({ type, format: 'pem' }) : keys.publicKey.export({ type, format: 'pem' })).toString(); };
// Discord의 HTTP. 글에는 지금의 ID를 주고, 누름의 응답과 고치기를 적는다.
class Wire {
  readonly answers: string[] = [];
  readonly posts: { id: string; content: string; reply?: string }[] = [];
  readonly edits: { id: string; body: unknown }[] = [];
  readonly marks: string[] = [];
  answer = () => new Response(null, { status: 204 });
  readonly send = (async (input: string, init: RequestInit = {}) => {
    if (!input.startsWith('https://discord.com/')) throw new Error('fixture_offline');
    const path = new URL(input).pathname.replace('/api/v10', '');
    if (path.startsWith('/interactions/')) { this.answers.push((JSON.parse(String(init.body)) as { data: { content: string } }).data.content); return this.answer(); }
    const mark = /\/messages\/([^/]+)\/reactions\/([^/]+)\/@me$/.exec(path);
    if (mark) { this.marks.push(`${init.method} ${decodeURIComponent(mark[2]!)} ${mark[1]}`); return new Response(null, { status: 204 }); }
    const [, channel, rest = '', message] = /^\/channels\/([^/]+)(\/messages(?:\/([^/]+))?)?$/.exec(path) ?? [];
    if (channel && init.method === 'GET' && !rest) return Response.json({ id: channel, type: 0, guild_id: GUILD });
    if (message && init.method === 'PATCH') { this.edits.push({ id: message, body: JSON.parse(String(init.body)) }); return Response.json({ id: message }); }
    if (rest === '/messages' && init.method === 'POST') {
      const sent = JSON.parse(String(init.body)) as { content: string; message_reference?: { message_id: string } };
      const post = { id: idAt(Date.now()), content: sent.content.split('\n')[0]!, reply: sent.message_reference?.message_id };
      this.posts.push(post);
      return Response.json({ id: post.id });
    }
    return Response.json([]);
  }) as unknown as typeof fetch;
}

test('진입점: 켜면 뜨고, 확인 글을 보내고, 누르면 지운 뒤 답한다. 응답이 실패하면 글을 고치고, 지난 확인은 눈금이 닫는다', async () => {
  const { makePki, FRONT_DOOR_NS } = await import('./olive-link-certs.js');
  const pki = makePki(), leaf = pki.frontDoor();
  const files: Record<string, string> = { '/t/ca': pki.ca.pem, '/t/crt': leaf.pem, '/t/key': leaf.keyPem, '/v/sign': pem('pkcs8'), '/v/sup': pem('spki') };
  const config = loadPublisherConfig({ DATABASE_URL: 'postgresql://u:p@db/x', DISCORD_BOT_TOKEN: 't', GRAFANA_READER_TOKEN: 't', HEALTHCHECKS_PING_URL: 'https://hc.example/x', GITHUB_REVIEW_WEBHOOK_SECRET: 'fixture-webhook-secret',
    WORKER_URL: 'http://worker:8080/', GRAFANA_URL: 'http://grafana/', KUBERNETES_API_URL: 'https://k8s/', WORKER_CONTROL_PRIVATE_KEY: pem('pkcs8'),
    RUNTIME_POLICIES: JSON.stringify({ revision: 'r1', owner: '100000000000000001', guild: '100000000000000002', conversationChannel: '100000000000000003', notificationChannel: '100000000000000004', dmEnabled: false, services: ['homelab-bot'] }),
    OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm', OLIVE_LINK_SUPERVISOR_HOST: 'supervisor.olive-system.svc', OLIVE_LINK_SUPERVISOR_PORT: '8443', OLIVE_LINK_SUPERVISOR_NAMESPACE: 'olive-system',
    OLIVE_LINK_SUPERVISOR_DNS_NAME: 'supervisor.olive-system.svc', OLIVE_LINK_FRONT_DOOR_NAMESPACE: FRONT_DOOR_NS, OLIVE_LINK_POLICY_REVISION: 'policy-7', OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt',
    OLIVE_LINK_TLS_KEY_FILE: '/t/key', OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup',
    FRONT_RAW_DIR: '/var/raw', FRONT_RAW_COPY_DIR: '/var/raw-copy', MEMORY_LEDGER_DIR: '/var/lib/homelab-bot/ledger', BRIEFING_TIME: '08:50', BRIEFING_TIMEZONE: 'Asia/Seoul', FRONT_FORGET: 'on', FRONT_ERASE_ASK: 'on' }, Date.now());
  const h = await open({ start: Date.now() - 10_000 });
  const { dir } = await initLedger('erase-entry');
  folders.push(dir);
  const store: FrontRawPort = { put: async () => { throw new Error('unused'); }, read: async () => null, held: async () => false, metrics: () => '', forget: async () => true, close: async () => {}, purgeExpired: async () => ({ purged: 0, overdue: 0, unreadable: 0, complete: true }) };
  const ask = async () => {
    const target = await h.said(), request = await h.said({ repliedTo: target.messageId });
    return { target, request, jobId: (await h.card(request.jobId)).jobId };
  };
  // 두 시간 전에 나가 아무도 누르지 않은 확인 글.
  const stale = await ask();
  const old = idAt(Date.now() - 2 * ERASE_ASK_MS);
  await h.db.query("UPDATE outbox SET state = 'sent', external_id = $1", [old]);
  await h.db.query('UPDATE front_erase_asks SET created_at = $1', [Date.now() - 2 * ERASE_ASK_MS]);
  const pressed = await ask(), lost = await ask();

  const mark = receivedMark({ id: pressed.request.messageId, channel: chat.channel }, Date.now() - 1_000);
  await h.db.query('INSERT INTO controls(key, value) VALUES ($1, $2::jsonb)', [mark.key, JSON.stringify(mark.value)]);

  const net = new Wire(), trace = new Trace(), sql: string[] = [];
  const spied: Database = { query: (text, params) => { sql.push(text); return h.db.query(text, params); }, transaction: (fn, deadline) => h.db.transaction(fn, deadline) };
  const live = await boot(spied, publisherConfig({ oliveLink: config.oliveLink, frontRaw: config.frontRaw, frontForget: config.frontForget, frontEraseAsk: config.frontEraseAsk, memory: { ledgerDir: dir, acceptGeneration: null }, briefing: null }), trace, {
    discord: undefined, send: net.send, ledger: ledgerAt(dir, h.db), frontRaw: { open: () => store },
    oliveLink: { periods: { reconnectMinMs: 60_000, materialReloadMs: 60_000 }, connect: () => { throw new Error('no supervisor in this test'); }, readFile: path => files[path]! } }, { userId: BOT });
  closers.push(() => live.close());
  let seq = 1;
  const press = (jobId: string, messageId: string) => live.gw.dispatch(live.gw.latest, ++seq, 'INTERACTION_CREATE', { id: '9100', token: TOKEN, type: 3, channel_id: chat.channel, guild_id: GUILD, member: { user: { id: OWNER } },
    message: { id: messageId }, data: { custom_id: `olive-erase:${jobId}.1`, component_type: 2 } });
  const posted = (target: InputJob) => net.posts.find(post => post.reply === target.messageId);
  await waitFor(() => posted(pressed.target) !== undefined && posted(lost.target) !== undefined);
  assert.equal(posted(pressed.target)!.content, eraseAskText(0, { learns: false }));

  press(pressed.jobId, posted(pressed.target)!.id);
  await waitFor(() => net.posts.some(post => post.reply === posted(pressed.target)!.id));
  assert.deepEqual([net.answers, await h.marks()], [[ERASE_CLOSED.erased], { [pressed.target.jobId]: 'asked' }]);
  net.answer = () => new Response(null, { status: 404 });
  press(lost.jobId, posted(lost.target)!.id);
  await waitFor(() => net.edits.some(edit => edit.id === posted(lost.target)!.id));
  await waitFor(() => net.edits.some(edit => edit.id === old));
  const closed = (content: string) => ({ content, allowed_mentions: { parse: [] }, components: [] });
  assert.deepEqual(net.edits.map(edit => [edit.id, edit.body]).sort(), [[old, closed(ERASE_CLOSED.expired)], [posted(lost.target)!.id, closed(ERASE_CLOSED.erased)]].sort());
  await waitFor(async () => (await h.asks()).every(row => row.state !== 'waiting'));
  assert.deepEqual(Object.fromEntries((await h.asks()).map(row => [row.target, row.state])), { [stale.target.jobId]: 'expired', [pressed.target.jobId]: 'erased', [lost.target.jobId]: 'erased' });
  assert.deepEqual(trace.events.filter(event => event.name === 'front_button_unanswered').map(event => event.detail), [{ reason: 'rejected:404' }]);

  // 나머지 조립: 확인 글을 낸 부탁의 ✅, 하루 세기, 출력 장부의 지표, 답장이 아닌 "잊어 줘"(감독이 없어 받지 못했다는 안내가 나간다).
  await waitFor(() => net.marks.includes(`PUT ✅ ${pressed.request.messageId}`) && sql.some(text => text.includes('front_erase_asks e ON')));
  assert.match(await (await fetch(`http://127.0.0.1:${live.publisher.ports.app}/metrics`)).text(), /olive_link_output_total\{action="approval_card_request",result="shown"\} 0\n/);
  live.gw.dispatch(live.gw.latest, ++seq, 'MESSAGE_CREATE', { id: '800001', type: 0, channel_id: chat.channel, guild_id: GUILD, author: { id: OWNER }, content: `<@${BOT}> 잊어 줘`, mentions: [{ id: BOT }] });
  await waitFor(() => net.posts.some(post => post.reply === '800001'));
  assert.ok(net.posts.find(post => post.reply === '800001')!.content.startsWith(FRONT_TEXT.unavailable));
});

// ---- 실제 PostgreSQL: 겹친 두 누름이 서로의 잠금을 기다리는 것은 연결이 하나인 PGlite로 볼 수 없다.

const socket = process.env.HOMELAB_TEST_PG_SOCKET;
test('실제 PostgreSQL: 같은 누름 둘이 겹치고 다시 뜬 봇에서 한 번 더 눌러도 잊기와 답과 끝 알림은 한 벌이다. 적은 뒤 응답이 실패해도 같다', { skip: socket ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)' }, async () => {
  const admin = new pg.Pool({ host: socket, user: 'postgres', database: 'postgres', max: 1 });
  closers.push(() => admin.end());
  const name = `eraseasks_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  closers.push(() => dropDatabase(admin, name));
  const pool = new pg.Pool({ host: socket, user: 'postgres', database: name, max: 6 });
  closers.push(() => pool.end());
  const db = new Postgres(pool);
  await migrate(db);
  const h = await open({ db });
  for (const lost of [false, true]) {
    h.wire.answer = () => { if (lost) throw new Error('response_lost'); return undefined; };
    const a = await h.asked(1);
    const before = Object.keys(await h.marks()).length, edits = h.f.rest.edits.length;
    h.wire.answers.length = 0;
    // 둘 다 확인 행을 읽은 뒤에 지우기를 시작한다.
    let arrived = 0;
    let go!: () => void;
    const both = new Promise<void>(resolve => { go = resolve; });
    const meet: Database = { query: db.query.bind(db), transaction: async (fn, deadline) => { if (++arrived === 2) go(); await both; return db.transaction(fn, deadline); } };
    const racing = h.bot(meet);
    const settled = [...await Promise.allSettled([racing.press(a.erase, a.messageId), racing.press(a.erase, a.messageId)]), ...await Promise.allSettled([h.bot().press(a.erase, a.messageId)])];
    assert.deepEqual(settled.map(result => result.status), Array(3).fill(lost ? 'rejected' : 'fulfilled'));
    assert.deepEqual(h.wire.answers, Array(3).fill({ content: ERASE_CLOSED.erased, buttons: [] }));
    assert.equal(h.f.rest.edits.length - edits, lost ? 3 : 0);
    await h.finish();
    assert.deepEqual([Object.keys(await h.marks()).length - before, (await h.asks()).find(row => row.target === a.target.jobId)!.state, await h.keys(`front:${a.messageId}`), await h.keys(`front-forget-done:${a.messageId}`)],
      [2, 'erased', [`front:${a.messageId}`], [`front-forget-done:${a.messageId}`]]);
    assert.equal(h.f.rest.messages.filter(m => m.body.message_reference?.message_id === a.messageId).length, 2);
  }
});
