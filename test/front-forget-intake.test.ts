import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { rm, mkdir } from 'node:fs/promises';
import type { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { ConfigError, loadPublisherConfig } from '../src/config.js';
import type { EventInput, Scope } from '../src/contracts.js';
import { Postgres, migrate } from '../src/database.js';
import type { Database } from '../src/database.js';
import { DiscordPublisher } from '../src/discord.js';
import { DiscordProtocol } from '../src/discord-protocol.js';
import { FrontApprovals } from '../src/front-approval.js';
import { CARD_ANSWERS } from '../src/front-approval-text.js';
import { FORGET_ATTEMPTS, FORGET_DEADLINE_MS, FORGET_TEXT, FrontForgetIntake, recordedText } from '../src/front-forget-intake.js';
import type { ForgetIntakePorts } from '../src/front-forget-intake.js';
import { FrontForgetRunner } from '../src/front-forget-runner.js';
import { openForgets, recordForget } from '../src/front-forgets.js';
import { INPUT_RETENTION_MS, inputByMessage, insertCancel, insertInput, settleJob } from '../src/front-input-jobs.js';
import type { InputJob, InputOutcome, InputSource } from '../src/front-input-jobs.js';
import { FrontDroppedWords } from '../src/front-dropped-words.js';
import { FRONT_TEXT, FrontIntake, forgetRequest } from '../src/front-intake.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import type { FrontRawPort } from '../src/front-olive-desk.js';
import { commitStop, prepareStop } from '../src/stop-ledger.js';
import { dropDatabase } from './drop-database.js';
import { fixture, localDatabase } from './helpers.js';
import { closeLedgers, initLedger, ledgerAt } from './ledger-fixture.js';
import { boot, breakable, ProbeLedger, publisherConfig, Trace, waitFor } from './t20-harness.js';

// "잊어 줘"를 받는 쪽. 말의 꼴, 답장 대상, 받는 때마다 무엇을 답하고 어느 행이 생기는지를 말 입구부터 실제 발송 길까지로 본다.
const opened: { close(): Promise<void> }[] = [];
const folders: string[] = [];
await mkdir('.local', { recursive: true });
// PGlite 하나가 수백 MB를 쥔다. 시험마다 닫는다.
afterEach(async () => { await closeLedgers(); for (const db of opened.splice(0)) await db.close(); });
after(async () => { for (const path of folders) await rm(path, { recursive: true, force: true }); });

const BOT = '900000000000000001';
const OWNER = 'fixture-owner';
const GUILD = 'fixture-guild';
const chat: Scope = { kind: 'channel', guild: GUILD, channel: 'fixture-chat', parent: null };
const elsewhere: Scope = { kind: 'channel', guild: GUILD, channel: 'fixture-notifications', parent: null };
type Say = Partial<EventInput>;

async function open(options: { db?: Database; on?: boolean; ports?: Partial<ForgetIntakePorts> } = {}) {
  const on = options.on !== false;
  let db = options.db;
  if (!db) { const local = await localDatabase(); opened.push(local.pg as PGlite); db = local.db; }
  const f = await fixture(db);
  let ids = 1000;
  const nextId = () => String(++ids);
  f.rest.sendMessage = async (channel, body) => {
    const record = { id: nextId(), channel, body };
    f.rest.messages.push(record);
    return record;
  };
  const logs: { event: string; fields?: Record<string, unknown> }[] = [];
  const log = (event: string, fields?: Record<string, unknown>) => { logs.push({ event, fields }); };
  // 링크도 보관소도 없는 접수대다. 취소는 실제 것이고, 맡긴 말은 여기에 적힌다.
  const desk = new FrontOliveDesk(db, null, f.now, log, { setInterval: () => 1, clearInterval: () => {} });
  if (on) desk.attachForgets(() => true);
  const submitted: string[] = [];
  const olive = { submit: async (m: { request: string }) => { submitted.push(m.request); return 'unavailable' as const; }, cancel: desk.cancel.bind(desk), intake: () => 'open' as const };
  const calls = { kicks: 0, pauses: [] as number[] };
  const words = new FrontDroppedWords({ owner: OWNER, guild: GUILD, dmEnabled: false }, log);
  const dropped = { count: words.count.bind(words), seen: () => [words.metrics(), logs.filter(line => line.event === 'front_word_dropped').map(line => line.fields)] };
  const ports: ForgetIntakePorts = { db, store: f.store, now: f.now, log, kick: () => { calls.kicks++; }, pause: async ms => { calls.pauses.push(ms); }, dropped: dropped.count, ...options.ports };
  // 부를 때마다 새로 만든다. 다시 뜬 봇처럼 기억이 DB에만 있다.
  const forgets = () => new FrontForgetIntake(ports);
  const approvals = new FrontApprovals({ db, store: f.store, discord: { messageStands: async () => true }, now: f.now, log, forgets: on });
  const front = (intake = on ? forgets() : undefined) => new FrontIntake(f.store, f.gate, f.reader, undefined, log, olive, undefined, undefined, approvals, intake);
  // 말 입구는 잊기를 기다리지 않는다. 시험은 끝까지 기다린 결과로 견준다.
  const receive = async (input: EventInput) => { const outcome = await front().receive(input); return outcome.outcome === 'forget' ? { ...outcome, result: await outcome.result } : outcome; };
  const message = (text: string, extra: Say = {}): EventInput => ({ id: nextId(), actor: OWNER, scope: chat, kind: 'message', text: `<@${BOT}> ${text}`, mention: true, botUser: BOT, ...extra });
  const say = async (text: string, extra: Say = {}) => {
    const input = message(text, extra);
    return { input, outcome: await receive(input) };
  };
  // 그 말에 답장으로 "잊어 줘".
  const forget = (target: string, extra: Say = {}) => say('잊어 줘', { reply: true, replyToMessage: target, ...extra });
  // 앞서 올리브에 맡긴 말 하나. outcome이 null이면 감독이 아직 확정하지 않았다.
  const asked = async (o: { outcome?: InputOutcome | null; copies?: readonly InputJob[]; withReply?: boolean; receivedAt?: number; scope?: Scope; actor?: string; source?: InputSource } = {}): Promise<InputJob> => {
    const messageId = nextId();
    await insertInput(db, { messageId, scope: o.scope ?? chat, actorId: o.actor ?? OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: o.receivedAt ?? f.now(), stopGeneration: 0,
      ...(o.source ? { source: o.source } : {}), context: (o.copies ?? []).map(copy => ({ inputJobId: copy.jobId, withReply: o.withReply ?? true })) }, f.now());
    if (o.outcome !== null) await settleJob(db, 'front_input_jobs', (await inputByMessage(db, messageId))!.jobId, o.outcome ?? 'queued', f.now());
    return (await inputByMessage(db, messageId))!;
  };
  const marks = async () => Object.fromEntries((await db.query<{ input: string; cause: string }>('SELECT input_job_id AS input, cause FROM front_input_forgets')).rows.map(row => [row.input, row.cause]));
  const outbox = async () => (await db.query<{ key: string; content: string; reply: string; channel: string }>("SELECT idempotency_key AS key, payload->>'content' AS content, payload->>'replyTo' AS reply, payload->>'channel' AS channel FROM outbox ORDER BY created_at, idempotency_key")).rows;
  const answer = async (id: string) => (await outbox()).filter(row => row.key === `front:${id}`).map(row => row.content);
  const publisher = new DiscordPublisher(f.store, f.gate, f.rest, log, true, true);
  const deliver = async () => { while (await publisher.deliver()) { /* 발송함을 비운다 */ } };
  const posts = () => f.rest.messages.map(m => [m.body.content.split('\n')[0], m.body.message_reference?.message_id]);
  // 원문과 원장은 늘 되는 실행기. 지우는 차례 자체는 front-forget-runner.test.ts가 본다.
  const entries: { memoryId: string; createdAt: number; deletedAt: number }[] = [];
  const runner = (erase: (ref: string) => Promise<boolean> = async () => true) => new FrontForgetRunner({ db, now: f.now, log, raw: () => ({ forget: erase }), kick: () => {}, finished: (tx, id) => forgets().finished(tx, id),
    ledger: { append: async entry => { entries.push(entry); }, has: async id => entries.some(entry => entry.memoryId === id), entries: async () => entries } });
  // 감독이 열린 잊기에 모두 답했다.
  const settle = async () => { for (const job of await openForgets(db)) await settleJob(db, 'front_input_forgets', job.jobId, 'recorded', f.now()); };
  return { db, f, front, receive, say, message, forget, asked, marks, outbox, answer, deliver, posts, runner, settle, submitted, calls, logs, dropped, forgets, approvals, nextId };
}
const heard = (result: string, request = '잊어 줘', quoted: string[] = []) => ({ outcome: 'forget', result, request, quoted });

// ---- 말의 꼴

test('꼴: 요청 글 전체가 "잊어 줘"일 때만 맞고, 문장 속의 "잊어"와 물음과 부정은 보통 말이다', () => {
  for (const text of ['잊어 줘', '잊어줘', '잊어 줘요', '잊어 주세요', '잊어주세요', '잊어', '잊어 버려', '이거 잊어 줘', '이거잊어줘', '이것 잊어 줘.', '이건 잊어 줘', '이 말 잊어 줘', '이 말은 좀 잊어 줘!', '이 글을 잊어 줘~', '  잊어 줘  ']) {
    assert.equal(forgetRequest(text), true, text);
  }
  for (const text of ['잊어 줘?', '잊어도 돼', '잊어버렸어', '잊지 마', '비밀번호 잊어 줘', '아까 그 일은 잊어 줘, 그리고 배포해 줘', '잊어 줘 라고 하면 잊어?', '이거 잊어 줘\n그리고 이것도 봐 줘', '전부 잊어 줘', '이거 다 잊었어?', '']) {
    assert.equal(forgetRequest(text), false, text);
  }
});

test('꼴: 멘션은 글 어디에 끼어도 낱말 하나로 떼고, 인용 줄은 요청이 아니다. 문장 속의 "잊어"는 답장이어도 올리브로 간다', async () => {
  const h = await open();
  const target = await h.asked();
  const reply = { reply: true as const, replyToMessage: target.messageId };
  for (const text of [`이거 <@${BOT}> 잊어 줘`, `이거 잊어 줘 <@${BOT}>`, `<@!${BOT}> 이거  잊어 줘`]) assert.equal((await h.say('', { text })).outcome.outcome, 'forget', text);
  assert.deepEqual(await h.marks(), {});
  assert.deepEqual((await h.say('이 말은 잊어도 되는지 봐 줘', reply)).outcome.outcome, 'unavailable');
  assert.deepEqual([h.submitted, await h.marks()], [['이 말은 잊어도 되는지 봐 줘'], {}]);
  // 화면에 보이는 줄이 부정이면, 멘션을 먼저 떼어 그 줄이 인용으로 빠지더라도 잊지 않는다.
  const visible = [`잊어 줘\n<@${BOT}> >>> 예시\n실제로는 지우지 마`, `잊어 줘\n<@!${BOT}> > 지우지 마`, `<@${BOT}> 잊어 줘\n>지우지 마`];
  for (const text of visible) assert.equal((await h.say('', { text, ...reply })).outcome.outcome, 'unavailable', text);
  assert.deepEqual([h.submitted.length, await h.marks()], [1 + visible.length, {}]);
  assert.deepEqual((await h.say('', { text: `> 옮긴 줄\n<@${BOT}> 잊어 줘`, ...reply })).outcome, heard('recorded', '잊어 줘', ['옮긴 줄']));
  assert.deepEqual(await h.marks(), { [target.jobId]: 'asked' });
  // 채널에서 부르지 않은 글은 전처럼 읽지 않는다.
  assert.equal((await h.say('', { text: '잊어 줘', mention: false, ...reply })).outcome.outcome, 'ignored');
});

// ---- 답장 대상

test('산 말: 바로 적고 지금부터 쓰지 않는다고 답한다. 그 글은 올리브에 가지 않고, 감독 알리기와 지우기를 깨운다', async () => {
  const h = await open();
  // 감독이 아직 확정하지 않은 말, 올리브가 받은 말, 취소한 말, 끝난 말 모두 적힌다.
  const targets = [await h.asked({ outcome: null }), await h.asked(), await h.asked(), await h.asked({ outcome: 'lapsed' })];
  await insertCancel(h.db, { inputJobId: targets[2]!.jobId, messageId: h.nextId() }, h.f.now());
  for (const [index, target] of targets.entries()) {
    const { input, outcome } = await h.forget(target.messageId);
    assert.deepEqual(outcome, heard('recorded'));
    assert.deepEqual(await h.answer(input.id), ['지금부터 안 써요. 사본을 지우는 중이에요. 다 지우면 다시 알려 드릴게요.']);
    assert.equal(h.calls.kicks, index + 1);
  }
  assert.deepEqual(await h.marks(), Object.fromEntries(targets.map(target => [target.jobId, 'asked'])));
  assert.deepEqual(h.submitted, []);
  assert.equal((await h.db.query('SELECT 1 FROM front_input_jobs')).rows.length, targets.length);
});

test('사본: 그 말을 붙인 뒤의 말도 함께 잊고 그 수를 말한다. 사본으로만 적힌 말을 직접 고르면 거기서 새로 닿는 말까지 적는다', async () => {
  const h = await open();
  const first = await h.asked();
  const copy = await h.asked({ copies: [first] });
  const { input } = await h.forget(first.messageId);
  assert.deepEqual(await h.answer(input.id), ['지금부터 안 써요. 사본을 지우는 중이에요. 다 지우면 다시 알려 드릴게요. 이 말의 사본이 든 다른 말 1개도 함께 잊어요.']);
  assert.deepEqual(await h.marks(), { [first.jobId]: 'asked', [copy.jobId]: 'copy' });
  // 앞 잊기가 닿지 못한 말이 그 사본에 이어졌다.
  const later = await h.asked({ copies: [copy] });
  const again = await h.forget(copy.messageId);
  assert.deepEqual([again.outcome, await h.answer(again.input.id)], [heard('recorded'), [recordedText(1)]]);
  assert.deepEqual(await h.marks(), { [first.jobId]: 'asked', [copy.jobId]: 'asked', [later.jobId]: 'copy' });
  // 새로 닿는 말이 없으면 이미 잊었다고 말하고, 고른 말로만 올린다.
  const only = await h.forget(later.messageId);
  assert.deepEqual([only.outcome, await h.answer(only.input.id)], [heard('already'), [FORGET_TEXT.already]]);
  assert.equal((await h.marks())[later.jobId], 'asked');
});

test('적을 것이 없는 답장: 이미 잊은 말, 없는 글, 다른 채널의 말, 남의 말, 봇의 답과 안내와 경보 글을 저마다 다르게 답하고 아무것도 바꾸지 않는다. 그 말의 기한이 지났어도 같다', async () => {
  const h = await open();
  const forgotten = await h.asked();
  await h.forget(forgotten.messageId);
  // 봇의 안내 글을 실제로 띄운다.
  await h.deliver();
  const notice = h.f.rest.messages.at(-1)!.id;
  const others = async () => ({ other: await h.asked({ scope: elsewhere }), stranger: await h.asked({ actor: 'fixture-friend' }), alert: await h.asked({ source: 'alert' }) });
  const old = await others();
  h.f.advance(INPUT_RETENTION_MS);
  const { other, stranger, alert } = await others();
  const live = await h.asked();
  const before = [await h.marks(), h.calls.kicks];
  const cases: [string, Say, keyof typeof FORGET_TEXT][] = [
    ['답장 아님', {}, 'unpicked'],
    ['참조가 빠진 답장', { reply: true }, 'unpicked'],
    ['이미 잊은 말', { replyToMessage: forgotten.messageId }, 'already'],
    ['없는 글', { replyToMessage: '999' }, 'none'],
    ['다른 채널의 말', { replyToMessage: other.messageId }, 'none'],
    ['남의 말', { replyToMessage: stranger.messageId }, 'none'],
    ['기한이 지난 다른 채널의 말', { replyToMessage: old.other.messageId }, 'none'],
    ['기한이 지난 남의 말', { replyToMessage: old.stranger.messageId }, 'none'],
    ['기한이 지난 경보 글', { replyRef: old.alert.messageId, replyToMessage: old.alert.messageId }, 'ours'],
    // 참조 글의 사본이 같이 오면 replyTo로, 오지 않으면 글의 기록으로 봇의 글임을 안다.
    ['봇의 글', { replyTo: '998', replyToMessage: '998' }, 'ours'],
    ['사본 없이 온 봇의 안내', { replyRef: notice, replyToMessage: notice }, 'ours'],
    ['사본 없이 온 경보 글', { replyRef: alert.messageId, replyToMessage: alert.messageId }, 'ours'],
  ];
  for (const [name, extra, result] of cases) {
    const { input, outcome } = await h.say('이거 잊어 줘', extra);
    assert.deepEqual([outcome, await h.answer(input.id)], [heard(result, '이거 잊어 줘'), [FORGET_TEXT[result]]], name);
  }
  assert.deepEqual([await h.marks(), h.calls.kicks, h.submitted], [...before, []]);
  assert.equal((await h.marks())[live.jobId], undefined);
  // 되묻는 글은 어느 글에 어떻게 답장할지 말한다.
  for (const result of ['unpicked', 'ours', 'none'] as const) assert.match(FORGET_TEXT[result], /잊을 말에 답장으로, 저를 멘션하고 `잊어 줘`/);
  assert.match(FORGET_TEXT.ours, /직접 쓰신 말/);
});

test('Discord 프레임: 자기 말에 단 답장의 ID가 끝까지 와서 그 말을 잊는다. 답장이 아닌 전달 글의 참조는 읽지 않는다', async () => {
  const h = await open();
  const target = await h.asked();
  const protocol = new DiscordProtocol({ request: async () => ({ id: chat.channel, type: 0, guild_id: GUILD }) }, BOT, h.f.now);
  const outcomes: unknown[] = [];
  const receive = (extra: Record<string, unknown>) => protocol.gateway('MESSAGE_CREATE', { id: h.nextId(), channel_id: chat.channel, guild_id: GUILD, author: { id: OWNER },
    content: `<@${BOT}> 잊어 줘`, mentions: [{ id: BOT }], ...extra }, { receive: async input => { const outcome = await h.front().receive(input); outcomes.push('result' in outcome ? await outcome.result : outcome.outcome); return undefined; } });
  const referenced = { message_reference: { message_id: target.messageId }, referenced_message: { id: target.messageId, author: { id: OWNER }, content: '비밀 이야기' } };
  await receive({ type: 0, ...referenced });
  assert.deepEqual([outcomes, await h.marks()], [['unpicked'], {}]);
  await receive({ type: 19, ...referenced });
  assert.deepEqual([outcomes, await h.marks()], [['unpicked', 'recorded'], { [target.jobId]: 'asked' }]);
  // 참조 글만 와도 그 글의 ID로 안다.
  const other = await h.asked();
  await receive({ type: 19, referenced_message: { id: other.messageId, author: { id: OWNER }, content: '비밀 이야기' } });
  assert.deepEqual([outcomes.splice(2), (await h.marks())[other.jobId]], [['recorded'], 'asked']);
  // 글이 지워져 사본이 null이어도 ID로 안다.
  await receive({ type: 19, message_reference: { message_id: target.messageId }, referenced_message: null });
  assert.deepEqual(outcomes, ['unpicked', 'recorded', 'already']);
});

// ---- 받는 때

test('정지 중이고 링크가 끊겨 있어도 적고 답한다', async () => {
  const h = await open();
  const target = await h.asked();
  await prepareStop(h.f.store, 'fixture_admin');
  await commitStop(h.f.store, 1, 'fixture_admin');
  assert.deepEqual((await h.say('배포 봐 줘')).outcome.outcome, 'intake_closed');
  assert.deepEqual((await h.forget(target.messageId)).outcome, heard('recorded'));
  await h.deliver();
  assert.deepEqual(h.posts().at(-1)?.[0], FORGET_TEXT.recorded);
  assert.deepEqual(await h.marks(), { [target.jobId]: 'asked' });
});

test('재전달: 다시 뜬 봇에 같은 글이 또 와도 적은 행과 답이 하나다. 적을 것이 없던 답도, 꺼져 있을 때 부탁이나 취소로 받은 글도 다시 가르지 않는다', async () => {
  const h = await open();
  const target = await h.asked();
  const { input } = await h.forget(target.messageId);
  const asked = await h.say('잊어 줘');
  await h.deliver();
  const before = [await h.marks(), await h.outbox()];
  // 그 뒤에 이어진 말이 있어도 같은 글로는 더 적지 않는다.
  await h.asked({ copies: [target] });
  for (const again of [input, input, asked.input]) assert.deepEqual(await h.receive(again), heard('repeated'));
  assert.deepEqual([await h.marks(), await h.outbox()], before);
  // 스위치를 끈 봇이 보통 부탁으로 접수한 "잊어 줘".
  const plain = h.message('잊어 줘', { reply: true, replyToMessage: target.messageId });
  await insertInput(h.db, { messageId: plain.id, scope: chat, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: h.f.now(), stopGeneration: 0 }, h.f.now());
  assert.deepEqual([await h.receive(plain), await h.answer(plain.id)], [heard('repeated'), []]);
});

test('적지 못하면 정해진 수만큼 다시 하고, 끝내 안 되면 아직 잊은 것이 아니라고 답한다. 커밋됐는데 응답만 잃었으면 적은 답 하나만 남고, 그것이 마지막 시도여도 깨운다', async () => {
  let mode: 'broken' | 'once' | 'lost' | 'last' = 'broken';
  let tries = 0;
  const ports: { db?: Database } = {};
  const h = await open({ ports: ports as Partial<ForgetIntakePorts> });
  const flaky: Pick<Database, 'query' | 'transaction'> = { query: h.db.query, transaction: async (fn, deadline) => {
    tries++;
    if (mode === 'broken' || (mode === 'once' && tries === 1) || (mode === 'last' && tries < FORGET_ATTEMPTS)) throw Object.assign(new Error('front-raw/비밀'), { code: '55P03' });
    const result = await h.db.transaction(fn, deadline);
    if ((mode === 'lost' && tries === 1) || mode === 'last') throw new Error('response_lost');
    return result;
  } };
  const intake = () => new FrontForgetIntake({ db: flaky, store: h.f.store, now: h.f.now, log: (event, fields) => { h.logs.push({ event, fields }); }, kick: () => { h.calls.kicks++; }, pause: async ms => { h.calls.pauses.push(ms); }, dropped: h.dropped.count });
  const hear = async (target: InputJob) => { tries = 0; const input = h.message('잊어 줘', { reply: true, replyToMessage: target.messageId }); return { input, result: await intake().receive(input, 'fixture-v1') }; };
  const target = await h.asked();
  const failed = await hear(target);
  assert.deepEqual([failed.result, tries, h.calls.pauses], ['failed', FORGET_ATTEMPTS, [500, 500]]);
  assert.deepEqual([await h.answer(failed.input.id), await h.marks()], [['지금은 적지 못했어요. 아직 잊은 것이 아니에요. 잠시 뒤 다시 말해 주세요.'], {}]);
  assert.deepEqual(h.logs, [1, 2, 3].map(attempt => ({ event: 'front_forget_record_failed', fields: { attempt, error: 'Error' } })));
  mode = 'once';
  const second = await hear(target);
  assert.deepEqual([second.result, tries, await h.answer(second.input.id)], ['recorded', 2, [FORGET_TEXT.recorded]]);
  mode = 'lost';
  const other = await h.asked();
  const lost = await hear(other);
  assert.deepEqual([lost.result, tries, await h.answer(lost.input.id), (await h.marks())[other.jobId]], ['repeated', 1, [FORGET_TEXT.recorded], 'asked']);
  mode = 'last';
  const end = await h.asked();
  const kicks = h.calls.kicks;
  const last = await hear(end);
  assert.deepEqual([tries, await h.answer(last.input.id), (await h.marks())[end.jobId], h.calls.kicks > kicks], [FORGET_ATTEMPTS, [FORGET_TEXT.recorded], 'asked', true]);
});

test('겹친 처리: 다른 봇이 적지 못했다고 먼저 답했으면 이번에 적은 것을 되돌린다. 답과 실제가 어긋나지 않는다', async () => {
  const h = await open();
  const target = await h.asked();
  const input = h.message('잊어 줘', { reply: true, replyToMessage: target.messageId });
  // 다룬 글인지 본 뒤, 적기 전에 다른 봇의 답이 커밋된다.
  const db: ForgetIntakePorts['db'] = { query: h.db.query, transaction: async (fn, deadline) => {
    await h.f.store.enqueue({ key: `front:${input.id}`, actor: OWNER, scope: chat, revision: 'fixture-v1', payload: { kind: 'message', channel: chat.channel, content: FORGET_TEXT.failed, classification: 'safe_summary', replyTo: input.id } });
    return h.db.transaction(fn, deadline);
  } };
  await new FrontForgetIntake({ db, store: h.f.store, now: h.f.now, log: () => {}, kick: () => {}, pause: async () => {}, dropped: () => {} }).receive(input, 'fixture-v1');
  assert.deepEqual([await h.answer(input.id), await h.marks()], [[FORGET_TEXT.failed], {}]);
});

test('"기억해 둬"의 표식은 받은 적 없는 말에 답장했을 때만 읽는다: 그 조회가 끝나지 않아도 보통 말은 바로 잊고, 봇의 글에는 그대로 답한다', async () => {
  const local = await localDatabase();
  opened.push(local.pg as PGlite);
  let reads = 0;
  let stuck = true;
  const query = ((sql: string, params?: unknown[]) => {
    if (!sql.includes('FROM controls') || !String(params?.[0]).startsWith('front-remember:')) return local.db.query(sql, params);
    reads++;
    return stuck ? new Promise(() => {}) : local.db.query(sql, params);
  }) as Database['query'];
  const h = await open({ db: local.db, ports: { db: { query, transaction: local.db.transaction } } });
  const target = await h.asked();
  const input = h.message('잊어 줘', { reply: true, replyToMessage: target.messageId });
  assert.deepEqual([await h.receive(input), await h.answer(input.id), await h.marks(), reads], [heard('recorded'), [FORGET_TEXT.recorded], { [target.jobId]: 'asked' }, 0]);
  await h.deliver();
  const ours = h.message('잊어 줘', { reply: true, replyToMessage: h.f.rest.messages[0]!.id });
  const unpicked = h.message('잊어 줘');
  assert.deepEqual([await h.receive(ours), await h.receive(unpicked), reads], [heard('ours'), heard('unpicked'), 0]);
  stuck = false;
  assert.deepEqual([await h.receive(h.message('잊어 줘', { reply: true, replyToMessage: '77' })), reads], [heard('none'), 1]);
});

test('시한: 조회나 풀이 답하지 않아도 정한 때에 적지 못했다고 한 번 답하고, 그때까지 그 채널만 잊는 중이다', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const said: string[] = [];
  let kicks = 0;
  const intake = new FrontForgetIntake({ db: { query: () => new Promise(() => {}), transaction: () => new Promise(() => {}) }, store: { enqueue: async input => { said.push(input.payload.content); return true; } },
    now: () => 1, log: () => {}, kick: () => { kicks++; }, pause: async () => {}, dropped: () => {} });
  let result: string | undefined;
  const done = intake.receive({ id: '1', actor: OWNER, scope: chat, kind: 'message', text: '잊어 줘', reply: true, replyToMessage: '2' }, 'fixture-v1').then(value => { result = value; });
  t.mock.timers.tick(FORGET_DEADLINE_MS - 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([result, said, intake.busy(chat.channel), intake.busy(elsewhere.channel)], [undefined, [], true, false]);
  t.mock.timers.tick(1);
  await done;
  await intake.idle();
  assert.deepEqual([result, said, kicks, intake.busy(chat.channel)], ['failed', [FORGET_TEXT.failed], 1, false]);
  // 전체 종료 기한은 20초이고, 그 안에서 Gateway 정리와 원장 닫기도 한다.
  assert.ok(FORGET_DEADLINE_MS <= 10_000);
});

test('답을 넣지 못하면 적은 것도 되돌린다: 답 없이 잊은 말이 남지 않는다', async () => {
  const h = await open();
  const target = await h.asked();
  const input = h.message('잊어 줘', { reply: true, replyToMessage: target.messageId });
  let broken = true;
  const store = { enqueue: async (...args: Parameters<typeof h.f.store.enqueue>) => { if (broken && args[1]) throw new Error('disk_full'); return h.f.store.enqueue(...args); } };
  const intake = new FrontForgetIntake({ db: h.db, store, now: h.f.now, log: () => {}, kick: () => {}, pause: async () => {}, dropped: () => {} });
  assert.equal(await intake.receive(input, 'fixture-v1'), 'failed');
  assert.deepEqual([await h.marks(), await h.answer(input.id)], [{}, [FORGET_TEXT.failed]]);
  broken = false;
  assert.equal((await h.forget(target.messageId)).outcome.outcome, 'forget');
  assert.deepEqual(await h.marks(), { [target.jobId]: 'asked' });
});

const DROPPED = 'homelab_bot_front_words_dropped_total';
const NONE = [`${DROPPED} 0\n`, []];
const ONE = [`${DROPPED} 1\n`, [{ reason: 'error' }]];
const TWO = [`${DROPPED} 2\n`, [{ reason: 'error' }, { reason: 'error' }]];

test('받지 못한 말: DB의 모든 질의가 실패해 실패 답도 적지 못한 말만 말마다 하나 센다. 적은 말, 실패 답이 저장된 말, 이미 다룬 글은 세지 않는다', async () => {
  const local = await localDatabase();
  opened.push(local.pg as PGlite);
  let down: 'none' | 'record' | 'all' = 'none';
  const cut = breakable(local.db, sql => down === 'all' || (down === 'record' && sql.startsWith('LOCK TABLE front_input_context')), () => new Error('Connection terminated to fixture-host'));
  const h = await open({ db: cut.db });
  const intake = h.forgets();
  const hear = (input: EventInput) => intake.receive(input, 'fixture-v1');
  const ask = async () => h.message('잊어 줘', { reply: true, replyToMessage: (await h.asked()).messageId });
  const done = await ask();
  assert.deepEqual([await hear(done), await hear(done), h.dropped.seen()], ['recorded', 'repeated', NONE]);
  const told = await ask();
  down = 'record';
  assert.deepEqual([await hear(told), await h.answer(told.id), h.dropped.seen()], ['failed', [FORGET_TEXT.failed], NONE]);
  down = 'none';
  const [lost, next] = [await ask(), await ask()];
  down = 'all';
  // 같은 이벤트가 함께 두 번, 끝난 뒤 한 번 더 온다.
  assert.deepEqual([await Promise.all([hear(lost), hear(lost)]), await hear(lost)], [['failed', 'failed'], 'failed']);
  down = 'none';
  assert.deepEqual([await h.answer(lost.id), h.dropped.seen()], [[], ONE]);
  // 같은 처리기가 잃은 다음 말도 센다.
  down = 'all';
  assert.equal(await hear(next), 'failed');
  down = 'none';
  assert.deepEqual([await h.answer(next.id), h.dropped.seen()], [[], TWO]);
});

test('받지 못한 말: 적기가 커밋되고 응답부터 끊겨도 하나 오른다. 다시 보낸 "잊어 줘"는 이미 잊은 말로 끝난다', async () => {
  const local = await localDatabase();
  opened.push(local.pg as PGlite);
  const cut = breakable(local.db, () => true, () => new Error('Connection terminated'));
  cut.state.broken = false;
  let lose = false;
  const h = await open({ db: { query: cut.db.query, transaction: async (fn, deadline) => {
    const value = await cut.db.transaction(fn, deadline);
    if (lose) { cut.state.broken = true; throw new Error('response_lost'); }
    return value;
  } } });
  const target = await h.asked();
  lose = true;
  const first = await h.forgets().receive(h.message('잊어 줘', { id: '1', reply: true, replyToMessage: target.messageId }), 'fixture-v1');
  lose = cut.state.broken = false;
  assert.deepEqual([first, await h.answer('1'), await h.marks(), h.dropped.seen()], ['failed', [FORGET_TEXT.recorded], { [target.jobId]: 'asked' }, ONE]);
  const again = await h.forget(target.messageId);
  assert.deepEqual([again.outcome, await h.answer(again.input.id), h.dropped.seen()], [heard('already'), [FORGET_TEXT.already], ONE]);
});

// ---- 끝 알림과 지표

test('끝: 다 지운 뒤 "잊어 줘" 글에 답장으로 한 번 알리고, 앞의 답이 나가기 전에는 나가지 않는다. 지표는 끝나지 않은 부탁의 수다', async () => {
  const h = await open();
  const intake = h.forgets();
  assert.equal(intake.metrics(), '');
  const pending = async () => { await intake.measure(); return intake.metrics(); };
  assert.equal(await pending(), 'homelab_bot_front_forget_pending 0\n');
  const first = await h.asked();
  await h.asked({ copies: [first] });
  const one = await h.forget(first.messageId);
  const two = await h.forget((await h.asked()).messageId);
  // 사본까지 두 줄이어도 부탁은 하나로 센다.
  assert.equal(await pending(), 'homelab_bot_front_forget_pending 2\n');
  await h.runner().tick();
  assert.equal(await pending(), 'homelab_bot_front_forget_pending 2\n');
  await h.settle();
  // 앞의 답 하나는 결과를 모른다. 그 부탁의 끝 알림만 기다린다.
  await h.db.query("UPDATE outbox SET state = 'unknown' WHERE idempotency_key = $1", [`front:${two.input.id}`]);
  for (let round = 0; round < 2; round++) await h.runner().tick();
  await h.deliver();
  assert.deepEqual(h.posts(), [[recordedText(1), one.input.id], [FORGET_TEXT.done, one.input.id]]);
  assert.equal(await pending(), 'homelab_bot_front_forget_pending 0\n');
  await h.db.query("UPDATE outbox SET state = 'sent', external_id = '1' WHERE idempotency_key = $1", [`front:${two.input.id}`]);
  await h.deliver();
  assert.deepEqual(h.posts().slice(2), [[FORGET_TEXT.done, two.input.id]]);
  // 끝을 알린 뒤 더해진 늦은 사본은 지울 때까지 다시 센다. 다시 알리지는 않는다.
  await h.asked({ copies: [first] });
  await recordForget(h.db, { inputJobId: first.jobId, requestMessageId: one.input.id }, h.f.now());
  assert.equal(await pending(), 'homelab_bot_front_forget_pending 1\n');
  await h.settle();
  await h.runner().tick();
  await h.deliver();
  assert.deepEqual([await pending(), h.posts().length], ['homelab_bot_front_forget_pending 0\n', 3]);
  // 첫 답이 끝내 나가지 못한 부탁은 끝 알림도 나가지 않고 닫힌다.
  const three = await h.forget((await h.asked()).messageId);
  await h.db.query("UPDATE outbox SET state = 'blocked' WHERE idempotency_key = $1", [`front:${three.input.id}`]);
  await h.settle();
  await h.runner().tick();
  await h.deliver();
  assert.deepEqual([h.posts().length, (await h.db.query('SELECT state FROM outbox WHERE idempotency_key = $1', [`front-forget-done:${three.input.id}`])).rows], [3, [{ state: 'blocked' }]]);
  // 0을 센 뒤에 적은 부탁이 있으면, 다시 세기 전에는 0을 내지 않는다. 세는 도중에 적어도 같다.
  assert.equal(await pending(), 'homelab_bot_front_forget_pending 0\n');
  const record = async () => { const target = await h.asked(); await intake.receive(h.message('잊어 줘', { reply: true, replyToMessage: target.messageId }), 'fixture-v1'); };
  await record();
  assert.equal(intake.metrics(), '');
  let during: (() => Promise<void>) | undefined = record;
  const racing = new FrontForgetIntake({ db: { transaction: h.db.transaction, query: async (sql, params) => { const rows = await h.db.query(sql, params); const run = during; if (/count\(DISTINCT/.test(sql) && run) { during = undefined; await racing.receive(h.message('잊어 줘', { reply: true, replyToMessage: (await h.asked()).messageId }), 'fixture-v1'); } return rows as never; } },
    store: h.f.store, now: h.f.now, log: () => {}, kick: () => {}, pause: async () => {}, dropped: () => {} });
  await racing.measure();
  assert.equal(racing.metrics(), '');
  await racing.measure();
  assert.equal(racing.metrics(), 'homelab_bot_front_forget_pending 2\n');
  // 지울 수 없는 것을 말한다.
  assert.match(FORGET_TEXT.done, /^이 봇이 보관하던 원문과 사본은 다 지웠어요\./);
  for (const kept of [/Discord에 남은 글/, /PR/, /모델 회사/]) assert.match(FORGET_TEXT.done, kept);
  assert.doesNotMatch(JSON.stringify(h.logs), new RegExp(`front-raw/|${one.input.id}|${first.messageId}`));
});

test('끝: 다른 부탁이 먼저 적은 원문이 남아 있으면 뒤의 부탁도 끝났다고 하지 않는다. 다 지운 뒤 돌아온 파일을 다시 지우지 못할 때도 같다', async () => {
  const h = await open();
  // 말만 붙인 줄기라 a를 잊으면 b까지만, b를 잊으면 c까지 닿는다.
  const a = await h.asked();
  const b = await h.asked({ copies: [a], withReply: false });
  const c = await h.asked({ copies: [b], withReply: false });
  await h.forget(a.messageId);
  assert.deepEqual(await h.marks(), { [a.jobId]: 'asked', [b.jobId]: 'copy' });
  const second = await h.forget(b.messageId);
  assert.deepEqual([second.outcome, await h.marks()], [heard('recorded'), { [a.jobId]: 'asked', [b.jobId]: 'asked', [c.jobId]: 'copy' }]);
  const stuck = async (ref: string) => { if (ref === b.sourceRef) throw new Error('EIO'); return true; };
  const done = async () => (await h.outbox()).filter(row => row.key.startsWith('front-forget-done:')).map(row => row.reply);
  await h.settle();
  await h.deliver();
  await h.runner(stuck).tick();
  assert.deepEqual(await done(), []);
  // 이번에는 b도 지워 모든 칸이 찬다. 끝 알림만 붙잡아 두고 b의 파일이 돌아온 것으로 한다.
  const unfinished = async () => (await h.db.query('SELECT 1 FROM front_input_forgets WHERE raw_removed_at IS NULL OR ledger_recorded_at IS NULL')).rows.length;
  await h.runner(async ref => { if (ref === b.sourceRef && !await unfinished()) throw new Error('EIO'); return true; }).tick();
  assert.deepEqual([await unfinished(), await done()], [0, []]);
  await h.runner().tick();
  assert.equal((await done()).length, 2);
});

test('만료: 산 사본이 없는 기한 지난 말도 적고 끝까지 한 번씩 답한다. 커밋하지 못하면 잊었다고 하지 않고, 다시 부탁하면 이미 잊은 말이다', async () => {
  const h = await open();
  const target = await h.asked();
  h.f.advance(INPUT_RETENTION_MS);
  const uncommitted: ForgetIntakePorts['db'] = { query: h.db.query, transaction: (fn, deadline) => h.db.transaction(async tx => { await fn(tx); throw new Error('commit_failed'); }, deadline) };
  const lost = h.message('잊어 줘', { reply: true, replyToMessage: target.messageId });
  assert.equal(await new FrontForgetIntake({ db: uncommitted, store: h.f.store, now: h.f.now, log: () => {}, kick: () => {}, pause: async () => {}, dropped: () => {} }).receive(lost, 'fixture-v1'), 'failed');
  await h.runner().tick();
  assert.deepEqual([await h.marks(), (await h.outbox()).map(row => row.content)], [{}, [FORGET_TEXT.failed]]);
  const first = await h.forget(target.messageId);
  assert.deepEqual([first.outcome, await h.answer(first.input.id), h.calls.kicks], [heard('recorded'), [FORGET_TEXT.recorded], 1]);
  const again = await h.forget(target.messageId);
  assert.deepEqual([again.outcome, await h.answer(again.input.id), await h.marks()], [heard('already'), [FORGET_TEXT.already], { [target.jobId]: 'asked' }]);
  // 감독이 답하기 전에는 끝이 아니다.
  await h.runner().tick();
  assert.equal((await h.outbox()).some(row => row.content === FORGET_TEXT.done), false);
  await h.settle();
  for (let round = 0; round < 2; round++) await h.runner(async () => false).tick();
  await h.deliver();
  const answers = (id: string) => h.posts().filter(([, reply]) => reply === id).map(([content]) => content);
  assert.deepEqual([lost.id, first.input.id, again.input.id].map(answers), [[FORGET_TEXT.failed], [FORGET_TEXT.recorded, FORGET_TEXT.done], [FORGET_TEXT.already]]);
});

test('만료: 고른 말의 원문이 먼저 만료됐어도 산 사본을 함께 잊는다. 이미 잊은 말을 골라도 같고, 새로 적을 말이 없을 때만 이미 잊었다고 답한다', async () => {
  const HOUR = 3_600_000;
  for (const before of ['none', 'copy', 'asked'] as const) {
    const h = await open();
    const start = h.f.now();
    const a = await h.asked();
    h.f.advance(60 * HOUR);
    // 붙인 앞말의 만료를 따라 당겨진다.
    const b = await h.asked({ copies: [a], withReply: false, receivedAt: start });
    if (before === 'copy') await h.forget(a.messageId);
    if (before === 'asked') await h.forget(b.messageId);
    h.f.advance(60 * HOUR);
    const c = await h.asked({ copies: [b], withReply: false, receivedAt: start + 60 * HOUR });
    h.f.advance(49 * HOUR);
    assert.ok(b.expiresAt <= h.f.now() && c.expiresAt > h.f.now());
    const picked = await h.forget(b.messageId);
    assert.deepEqual([picked.outcome, await h.answer(picked.input.id)], [heard('recorded'), [recordedText(1)]], before);
    assert.deepEqual(await h.marks(), { ...(before === 'copy' ? { [a.jobId]: 'asked' } : {}), [b.jobId]: 'asked', [c.jobId]: 'copy' }, before);
    // 새로 적을 말이 남지 않았다.
    const again = await h.forget(b.messageId);
    assert.deepEqual(again.outcome, heard('already'), before);
    if (before !== 'copy') assert.deepEqual([(await h.forget(a.messageId)).outcome, (await h.marks())[a.jobId]], [heard('recorded'), 'asked'], before);
  }
});

// ---- 취소와 확인 카드

test('취소: 마지막 부탁이 잊은 말이면 취소할 것이 없다고 답하고, 더 오래된 부탁으로 넘어가지 않는다', async () => {
  const h = await open();
  // 마지막 부탁은 맡긴 때로 고른다.
  const older = await h.asked();
  h.f.advance(1);
  const last = await h.asked();
  await h.forget(last.messageId);
  const { input } = await h.say('취소');
  assert.deepEqual([await h.answer(input.id), (await h.db.query('SELECT 1 FROM front_input_cancels')).rows], [[FRONT_TEXT.nothingToCancel], []]);
  assert.equal((await h.marks())[older.jobId], undefined);
  h.f.advance(1);
  const next = await h.asked();
  await h.say('취소');
  assert.deepEqual((await h.db.query('SELECT input_job_id FROM front_input_cancels')).rows, [{ input_job_id: next.jobId }]);
});

test('확인 카드: 카드에 답장한 "잊어 줘"는 카드의 말이 아니고, 맡긴 말을 잊은 뒤의 "올려"에는 취소가 아니라 잊었다고 답한다', async () => {
  const texts: string[] = [];
  for (const how of ['forget', 'cancel'] as const) {
    const h = await open();
    const target = await h.asked();
    const cardJobId = randomUUID();
    assert.deepEqual(await h.approvals.open({ cardJobId, inputJobId: target.jobId, candidateDigest: 'b'.repeat(64), repository: 'ukyi-app/homelab', base: 'main', files: ['infra/a.tf'] }, h.f.policy), { opened: true });
    await h.deliver();
    const card = h.f.rest.messages.at(-1)!.id;
    assert.deepEqual((await h.say('잊어 줘', { reply: true, replyTo: card, replyToMessage: card })).outcome, heard('ours'));
    assert.deepEqual((await h.db.query('SELECT state FROM front_approval_cards')).rows, [{ state: 'waiting' }]);
    if (how === 'forget') await h.forget(target.messageId);
    else await insertCancel(h.db, { inputJobId: target.jobId, messageId: h.nextId() }, h.f.now());
    const { input, outcome } = await h.say('올려', { text: '올려', mention: false });
    // 기록에 남는 결과 이름은 취소와 같다.
    assert.deepEqual(outcome, { outcome: 'card', result: 'withdrawn' });
    texts.push(...await h.answer(input.id));
  }
  assert.deepEqual(texts, [CARD_ANSWERS.forgotten, CARD_ANSWERS.withdrawn]);
  assert.deepEqual(CARD_ANSWERS.forgotten, '이 변경을 맡긴 말을 잊어서 올리지 않았어요.');
});

// ---- 꺼짐

test('껐다: 켰을 때 적은 잊기가 있어도 "취소"와 카드의 말은 잊기가 없던 때와 같다', async () => {
  const h = await open({ on: false });
  const target = await h.asked();
  const cardJobId = randomUUID();
  await h.approvals.open({ cardJobId, inputJobId: target.jobId, candidateDigest: 'b'.repeat(64), repository: 'ukyi-app/homelab', base: 'main', files: ['infra/a.tf'] }, h.f.policy);
  await h.deliver();
  await recordForget(h.db, { inputJobId: target.jobId, requestMessageId: '1' }, h.f.now());
  const card = await h.say('올려', { text: '올려', mention: false });
  assert.deepEqual(await h.answer(card.input.id), [CARD_ANSWERS.withdrawn]);
  const { input } = await h.say('취소');
  assert.deepEqual([await h.answer(input.id), (await h.db.query('SELECT input_job_id FROM front_input_cancels')).rows], [[], [{ input_job_id: target.jobId }]]);
});

test('꺼짐: "잊어 줘"는 보통 말이라 올리브로 가고, 발송함 행이 바이트까지 다른 보통 말과 같으며, 잊기 표를 쓰지 않는다', async () => {
  const h = await open({ on: false });
  const target = await h.asked();
  const said = [];
  for (const text of ['이거 잊어 줘', '배포 하나 봐 줘']) said.push(await h.say(text, { reply: true, replyToMessage: target.messageId }));
  assert.deepEqual(said.map(one => one.outcome.outcome), ['unavailable', 'unavailable']);
  assert.deepEqual(h.submitted, ['이거 잊어 줘', '배포 하나 봐 줘']);
  const rows = (await h.db.query<{ row: string }>("SELECT concat_ws('|', job_id, conversation_id, owner_id, scope::text, policy_revision, idempotency_key, payload::text, available_at, created_at, service_ids::text, message_key, page_index, state) AS row FROM outbox ORDER BY idempotency_key")).rows.map(row => row.row);
  assert.deepEqual(rows, said.map(({ input }) => `${OWNER}|{"kind": "channel", "guild": "fixture-guild", "parent": null, "channel": "fixture-chat"}|fixture-v1|front:${input.id}`
    + `|{"kind": "message", "channel": "fixture-chat", "content": "지금은 부탁을 받을 수 없어요.", "replyTo": "${input.id}", "classification": "safe_summary"}|1800000000000|1800000000000|[]|front:${input.id}|0|pending`));
  assert.deepEqual([await h.marks(), h.calls.kicks], [{}, 0]);
});

const BASE_ENV = { DATABASE_URL: 'postgresql://u:p@db/x', DISCORD_BOT_TOKEN: 't', GRAFANA_READER_TOKEN: 't', HEALTHCHECKS_PING_URL: 'https://hc.example/x',
  GITHUB_REVIEW_WEBHOOK_SECRET: 'fixture-webhook-secret', WORKER_URL: 'http://worker:8080/', GRAFANA_URL: 'http://grafana/', KUBERNETES_API_URL: 'https://k8s/',
  WORKER_CONTROL_PRIVATE_KEY: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  RUNTIME_POLICIES: JSON.stringify({ revision: 'r1', owner: '100000000000000001', guild: '100000000000000002', conversationChannel: '100000000000000003',
    notificationChannel: '100000000000000004', dmEnabled: false, services: ['homelab-bot'] }) };
const LINK_ENV = { OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm', OLIVE_LINK_SUPERVISOR_HOST: 'supervisor.olive-system.svc', OLIVE_LINK_SUPERVISOR_PORT: '8443',
  OLIVE_LINK_SUPERVISOR_NAMESPACE: 'olive-system', OLIVE_LINK_SUPERVISOR_DNS_NAME: 'supervisor.olive-system.svc', OLIVE_LINK_FRONT_DOOR_NAMESPACE: 'homelab-bot',
  OLIVE_LINK_POLICY_REVISION: 'policy-7', OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt', OLIVE_LINK_TLS_KEY_FILE: '/t/key',
  OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' };
const RAW_ENV = { FRONT_RAW_DIR: '/var/lib/front-raw', FRONT_RAW_COPY_DIR: '/mnt/ssd/front-raw' };
const LEDGER_ENV = { MEMORY_LEDGER_DIR: '/var/lib/homelab-bot/ledger' };
const problemsOf = (env: Record<string, string>): string[] => { try { loadPublisherConfig({ ...BASE_ENV, ...env }, Date.now()); return []; } catch (error) { assert.ok(error instanceof ConfigError); return [...error.problems]; } };

test('스위치: 없거나 off면 꺼짐이고, on도 off도 아닌 값은 링크가 꺼져 있어도 기동을 거절하며, 링크나 원문 보관소나 삭제 원장이 없으면 켤 수 없다', () => {
  const all = { ...LINK_ENV, ...RAW_ENV, ...LEDGER_ENV };
  assert.equal('frontForget' in loadPublisherConfig({ ...BASE_ENV, ...all }, Date.now()), false);
  assert.equal(loadPublisherConfig({ ...BASE_ENV, ...all, FRONT_FORGET: 'on' }, Date.now()).frontForget, true);
  for (const env of [all, {}]) assert.equal('frontForget' in loadPublisherConfig({ ...BASE_ENV, ...env, FRONT_FORGET: 'off' }, Date.now()), false);
  for (const value of ['', 'OFF', 'ON', 'true']) {
    assert.deepEqual(problemsOf({ ...all, FRONT_FORGET: value }), ['FRONT_FORGET(invalid)'], value);
    assert.deepEqual(problemsOf({ FRONT_FORGET: value }), ['FRONT_FORGET(invalid)'], value);
  }
  assert.deepEqual(problemsOf({ ...RAW_ENV, ...LEDGER_ENV, OLIVE_LINK: 'off', FRONT_FORGET: 'on' }), ['FRONT_FORGET(on requires OLIVE_LINK, FRONT_RAW_DIR, FRONT_RAW_COPY_DIR)']);
  assert.deepEqual(problemsOf({ ...LINK_ENV, ...LEDGER_ENV, FRONT_FORGET: 'on' }), ['FRONT_FORGET(on requires FRONT_RAW_DIR, FRONT_RAW_COPY_DIR)']);
  assert.deepEqual(problemsOf({ ...LINK_ENV, ...RAW_ENV, FRONT_FORGET: 'on' }), ['FRONT_FORGET(on requires MEMORY_LEDGER_DIR)']);
});

// ---- 진입점

// 실제 원장 파일과 가짜 원문 보관소로 게시 서버를 띄운다. held를 걸면 원문 지우기가 그 약속을 기다린다.
async function entry(on: boolean) {
  const { makePki, FRONT_DOOR_NS } = await import('./olive-link-certs.js');
  const pki = makePki();
  const leaf = pki.frontDoor();
  const files: Record<string, string> = { '/t/ca': pki.ca.pem, '/t/crt': leaf.pem, '/t/key': leaf.keyPem,
    '/v/sign': generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    '/v/sup': generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString() };
  const config = loadPublisherConfig({ ...BASE_ENV, ...LINK_ENV, ...RAW_ENV, ...LEDGER_ENV, OLIVE_LINK_FRONT_DOOR_NAMESPACE: FRONT_DOOR_NS, ...(on ? { FRONT_FORGET: 'on' } : {}) }, Date.now());
  const local = await localDatabase();
  opened.push(local.pg as PGlite);
  const { dir } = await initLedger('forget-entry');
  folders.push(dir);
  const trace = new Trace();
  const inner = ledgerAt(dir, local.db);
  class Closing extends ProbeLedger { override close() { trace.push('ledger_close'); return super.close(); } }
  const raw = { held: undefined as Promise<void> | undefined };
  const store: FrontRawPort = { put: async () => { throw new Error('unused'); }, read: async () => null, held: async () => false, metrics: () => '',
    forget: async ref => { trace.push('raw_forget', { ref }); await raw.held; trace.push('raw_forgotten'); return true; },
    close: async () => { trace.push('raw_close'); }, purgeExpired: async () => ({ purged: 0, overdue: 0, unreadable: 0, complete: true }) };
  const asked = async () => {
    const messageId = String(700_000 + trace.events.length);
    await insertInput(local.db, { messageId, scope: chat, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: Date.now(), stopGeneration: 0 }, Date.now());
    await settleJob(local.db, 'front_input_jobs', (await inputByMessage(local.db, messageId))!.jobId, 'queued', Date.now());
    return (await inputByMessage(local.db, messageId))!;
  };
  // 걸면 잊기를 적는 트랜잭션이 그 약속을 기다린다.
  const record = { held: undefined as Promise<void> | undefined, waiting: 0 };
  // 걸면 "잊어 줘"의 첫 질의부터 DB가 끊긴다. 접수는 이미 지났다.
  const cut = { armed: false, down: false };
  const broken = breakable(local.db, sql => { if (cut.armed && sql.startsWith('SELECT 1 WHERE (EXISTS (SELECT 1 FROM outbox')) cut.down = true; return cut.down; }, () => new Error('Connection terminated'));
  const db: Database = { query: broken.db.query, transaction: async (fn, deadline) => { if (deadline && record.held) { record.waiting++; await record.held; } return broken.db.transaction(fn, deadline); } };
  const start = () => boot(db, publisherConfig({ oliveLink: config.oliveLink, frontRaw: config.frontRaw, frontForget: config.frontForget, memory: { ledgerDir: dir, acceptGeneration: null }, briefing: null }), trace, {
    ledger: new Closing(inner, trace), frontRaw: { open: () => store },
    oliveLink: { periods: { reconnectMinMs: 60_000, materialReloadMs: 60_000 }, connect: () => { throw new Error('no supervisor in this test'); }, readFile: path => files[path]! } }, { userId: BOT });
  return { db: local.db, trace, inner, raw, record, cut, asked, start };
}

test('진입점: 켜면 원장이 열린 뒤 원장을 한 번 다시 읽고, Gateway로 온 "잊어 줘"를 적어 바로 지우고 끝까지 알리며, 멈출 때는 도는 지우기를 기다린 뒤 원장과 보관소를 닫는다', async () => {
  const e = await entry(true);
  const live = await e.start();
  let stopping: Promise<void> | undefined;
  try {
    await waitFor(() => e.trace.count('front_forget_reapplied') === 1);
    assert.ok(e.trace.index('memory_opened') < e.trace.index('front_forget_reapplied'));
    assert.deepEqual(e.trace.events.filter(event => event.name === 'front_forget_mode').map(event => event.detail), [{ mode: 'on' }]);
    let seq = 1;
    const receive = (id: string, target: InputJob) => live.gw.dispatch(live.gw.latest, ++seq, 'MESSAGE_CREATE', { id, type: 19, channel_id: chat.channel, guild_id: GUILD, author: { id: OWNER },
      content: `<@${BOT}> 이거 잊어 줘`, mentions: [{ id: BOT }], message_reference: { message_id: target.messageId } });
    const pending = async () => (await (await fetch(`http://127.0.0.1:${live.publisher.ports.app}/metrics`)).text()).split('\n').filter(line => line.includes('front_forget'));
    const first = await e.asked();
    receive('800001', first);
    // 박자(60초)를 기다리지 않고 적은 직후에 지운다.
    await waitFor(() => e.trace.count('raw_forgotten') === 1);
    await waitFor(async () => (await pending())[0] === 'homelab_bot_front_forget_pending 1');
    assert.equal(await e.inner.has(first.sourceRef, first.receivedAt), true);
    await waitFor(() => live.rest.sent.length === 1);
    for (const job of await openForgets(e.db)) await settleJob(e.db, 'front_input_forgets', job.jobId, 'recorded', Date.now());
    // 다음 부탁이 지우기를 깨우고, 그 바퀴가 앞 부탁의 끝도 알린다. 이번 지우기는 붙잡아 둔다.
    let release!: () => void;
    e.raw.held = new Promise(resolve => { release = resolve; });
    receive('800002', await e.asked());
    await waitFor(() => e.trace.count('raw_forget') === 2);
    stopping = live.publisher.stop();
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.deepEqual([e.trace.count('ledger_close'), e.trace.count('raw_close')], [0, 0]);
    release();
    await stopping;
    const order = ['raw_forgotten', 'ledger_close', 'raw_close'].map(name => e.trace.events.map(event => event.name).lastIndexOf(name));
    assert.ok(order[0]! < order[1]! && order[0]! < order[2]!, String(order));
    assert.equal(e.trace.count('front_forget_reapplied'), 1);
    assert.deepEqual(live.rest.sent.map(sent => sent.content.split('\n')[0]).slice(0, 1), [FORGET_TEXT.recorded]);
    assert.deepEqual((await e.db.query<{ key: string }>("SELECT idempotency_key AS key FROM outbox WHERE idempotency_key LIKE 'front-forget-done:%'")).rows, [{ key: 'front-forget-done:800001' }]);
  } finally { await stopping; await live.close(); }
});

test('진입점: 멈출 때 적는 중인 "잊어 줘"를 기다려 적고 답까지 남긴다', async () => {
  const e = await entry(true);
  const live = await e.start();
  try {
    await waitFor(() => e.trace.count('front_forget_reapplied') === 1);
    const target = await e.asked();
    let release!: () => void;
    e.record.held = new Promise(resolve => { release = resolve; });
    live.gw.dispatch(live.gw.latest, 2, 'MESSAGE_CREATE', { id: '800001', type: 19, channel_id: chat.channel, guild_id: GUILD, author: { id: OWNER }, content: `<@${BOT}> 잊어 줘`,
      mentions: [{ id: BOT }], message_reference: { message_id: target.messageId } });
    await waitFor(() => e.record.waiting === 1);
    const stopping = live.publisher.stop();
    await new Promise(resolve => setTimeout(resolve, 300));
    const early = e.trace.count('ledger_close');
    release();
    await stopping;
    assert.deepEqual([early, (await e.db.query('SELECT input_job_id FROM front_input_forgets')).rows, (await e.db.query("SELECT payload->>'content' AS content FROM outbox WHERE idempotency_key = 'front:800001'")).rows],
      [0, [{ input_job_id: target.jobId }], [{ content: FORGET_TEXT.recorded }]]);
  } finally { await live.close(); }
});

test('진입점: "잊어 줘"를 받은 뒤 DB가 끊겨 답도 적지 못하면 받지 못한 말이 하나 오르고, 같은 이벤트가 다시 와서 접수가 던져도 하나다', async () => {
  const e = await entry(true);
  const live = await e.start();
  const lines = async () => (await (await fetch(`http://127.0.0.1:${live.publisher.ports.app}/metrics`)).text()).split('\n').filter(line => line.startsWith(DROPPED));
  try {
    await waitFor(() => e.trace.count('front_forget_reapplied') === 1);
    const target = await e.asked();
    assert.deepEqual(await lines(), [`${DROPPED} 0`]);
    const send = (seq: number) => live.gw.dispatch(live.gw.latest, seq, 'MESSAGE_CREATE', { id: '800001', type: 19, channel_id: chat.channel, guild_id: GUILD, author: { id: OWNER }, content: `<@${BOT}> 잊어 줘`,
      mentions: [{ id: BOT }], message_reference: { message_id: target.messageId } });
    e.cut.armed = true;
    send(2);
    await waitFor(() => e.trace.count('front_forget_answer_failed') === 1);
    assert.equal(e.trace.count('front_word_dropped'), 1);
    send(3);
    await waitFor(() => e.trace.count('discord_event_failed') === 1);
    e.cut.armed = e.cut.down = false;
    assert.deepEqual([await lines(), e.trace.events.filter(event => event.name === 'front_word_dropped').map(event => event.detail)], [[`${DROPPED} 1`], [{ reason: 'error' }]]);
    assert.deepEqual((await e.db.query("SELECT 1 FROM outbox WHERE idempotency_key = 'front:800001'")).rows, []);
  } finally { e.cut.armed = e.cut.down = false; await live.close(); }
});

test('진입점: 끄면 실행기도 기록도 지표도 없고, "잊어 줘"는 보통 말이며, 이미 적힌 잊기가 있어도 원문을 지우지 않는다', async () => {
  const e = await entry(false);
  const target = await e.asked();
  await recordForget(e.db, { inputJobId: target.jobId, requestMessageId: '1' }, Date.now());
  const live = await e.start();
  try {
    await waitFor(() => e.trace.count('memory_opened') === 1);
    live.gw.dispatch(live.gw.latest, 2, 'MESSAGE_CREATE', { id: '800001', type: 19, channel_id: chat.channel, guild_id: GUILD, author: { id: OWNER }, content: `<@${BOT}> 이거 잊어 줘`,
      mentions: [{ id: BOT }], message_reference: { message_id: (await e.asked()).messageId } });
    await waitFor(() => live.rest.sent.length === 1);
    assert.ok(live.rest.sent[0]!.content.startsWith(FRONT_TEXT.unavailable));
    await new Promise(resolve => setTimeout(resolve, 200));
    const metrics = await (await fetch(`http://127.0.0.1:${live.publisher.ports.app}/metrics`)).text();
    assert.doesNotMatch(metrics, /front_forget/);
    assert.deepEqual(e.trace.events.filter(event => event.name.startsWith('front_forget') || event.name === 'raw_forget'), []);
    assert.equal((await e.db.query('SELECT 1 FROM front_input_forgets')).rows.length, 1);
  } finally { await live.close(); }
});

// ---- 실제 PostgreSQL: 다른 연결이 잡은 잠금은 연결이 하나인 PGlite로 볼 수 없다.

const socket = process.env.HOMELAB_TEST_PG_SOCKET;
test('실제 PostgreSQL: 답을 보내는 쪽이 사본 표를 오래 쥐어 한 번 시한이 지나도 다시 해서 적고 답은 하나이며, 그동안 다른 채널의 말은 기다리지 않는다. 두 봇이 같은 글을 함께 받아도 한 벌이다', { skip: socket ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)' }, async () => {
  const admin = new pg.Pool({ host: socket, user: 'postgres', database: 'postgres', max: 1 });
  const name = `forgetintake_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const pool = new pg.Pool({ host: socket, user: 'postgres', database: name, max: 6 });
  try {
    const db = new Postgres(pool);
    await migrate(db);
    let release!: () => void;
    const h = await open({ db, ports: { pause: async () => { release(); } } });
    const target = await h.asked();
    let locked!: () => void;
    const ready = new Promise<void>(resolve => { locked = resolve; });
    const holder = db.transaction(async tx => {
      await tx.query('LOCK TABLE front_input_context IN SHARE MODE');
      const wait = new Promise<void>(resolve => { release = resolve; });
      locked();
      await wait;
    });
    await ready;
    const input = h.message('잊어 줘', { reply: true, replyToMessage: target.messageId });
    const intake = h.forgets();
    // 잠금이 풀리기 전에 말 입구가 돌아온다. 기다리는 구현이면 여기서 실패한다.
    const front = h.front(intake);
    const passed = await Promise.race([front.receive(input), new Promise<undefined>(resolve => { setTimeout(resolve, 700); })]);
    const other = passed && await front.receive(h.message('배포 봐 줘', { scope: elsewhere }));
    const seen = [other?.outcome, h.submitted, await h.marks(), intake.busy(chat.channel), intake.busy(elsewhere.channel)];
    let idle = false;
    const waited = intake.idle().then(() => { idle = true; });
    await new Promise(resolve => setTimeout(resolve, 50));
    const early = idle;
    // 첫 시도의 시한이 지나야 다시 하기가 놓는다. 다시 하지 않는 구현이면 pause가 불리지 않아 여기서도 놓는다.
    await waitFor(() => h.logs.some(line => line.event === 'front_forget_record_failed')).catch(() => {});
    release();
    await holder;
    assert.deepEqual([seen, early], [['unavailable', ['배포 봐 줘'], {}, true, false], false]);
    await waited;
    const outcome = passed!.outcome === 'forget' ? { ...passed, result: await passed!.result } : passed;
    assert.deepEqual([outcome, await h.answer(input.id), await h.marks()], [heard('recorded'), [FORGET_TEXT.recorded], { [target.jobId]: 'asked' }]);
    assert.equal(h.logs.filter(line => line.event === 'front_forget_record_failed').length, 1);

    const both = await h.asked();
    const twice = h.message('잊어 줘', { reply: true, replyToMessage: both.messageId });
    await Promise.all([h.receive(twice), h.receive(twice)]);
    assert.deepEqual([await h.answer(twice.id), (await h.marks())[both.jobId]], [[FORGET_TEXT.recorded], 'asked']);
  } finally {
    await pool.end();
    await dropDatabase(admin, name);
    await admin.end();
  }
});
