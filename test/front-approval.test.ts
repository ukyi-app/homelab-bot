import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { ConfigError, loadPublisherConfig } from '../src/config.js';
import { Denied, DiscordRejected } from '../src/contracts.js';
import type { EventInput, Scope } from '../src/contracts.js';
import type { Database } from '../src/database.js';
import { MIGRATIONS, appliedMigrations, migrate, migrationVersion } from '../src/database.js';
import { DiscordPublisher } from '../src/discord.js';
import { DiscordProtocol } from '../src/discord-protocol.js';
import { APPROVAL, FrontApprovals, approvalMessage, cardWord, noteCandidate, spendApproval } from '../src/front-approval.js';
import type { ApprovalCandidate, ApprovalMessage, CardRequest } from '../src/front-approval.js';
import { CARD_ANSWERS } from '../src/front-approval-text.js';
import { insertInput, inputByMessage } from '../src/front-input-jobs.js';
import { FRONT_TEXT, FrontIntake } from '../src/front-intake.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import { fixture, localDatabase } from './helpers.js';

// 확인 카드의 승인: AC-24의 예, 이번 메시지의 ID로만, "취소"가 겹칠 때, 카드의 글, 꺼진 봇, 이관 038.
const opened: PGlite[] = [];
after(async () => { for (const pg of opened) await pg.close(); });

const HOUR = 3_600_000;
const MIN = 60_000;
const BOT = '900000000000000001';
const OWNER = 'fixture-owner';
const GUILD = 'fixture-guild';
const chat: Scope = { kind: 'channel', guild: GUILD, channel: 'fixture-chat', parent: null };
const thread: Scope = { kind: 'thread', guild: GUILD, channel: 'fixture-thread', parent: 'fixture-chat' };
const elsewhere: Scope = { kind: 'thread', guild: GUILD, channel: 'fixture-thread-2', parent: 'fixture-chat' };
const REPO = 'ukyi-app/homelab';

async function open(options: { approvals?: boolean } = {}) {
  const { db: real, pg } = await localDatabase();
  opened.push(pg);
  // 봇이 하는 모든 질의를 적는다.
  const queries: string[] = [];
  const db: Database = { query: (sql, params) => { queries.push(sql); return real.query(sql, params); }, transaction: (fn, deadline) => real.transaction(tx => fn({
    query: (sql, params) => { queries.push(sql); return tx.query(sql, params); }, transaction: tx.transaction }), deadline) };
  const f = await fixture(db);
  let ids = 1000;
  // Discord처럼 쓴 차례대로 커지는 숫자 ID를 준다.
  f.rest.sendMessage = async (channel, body) => {
    const old = f.rest.messages.find(m => m.body.nonce === body.nonce);
    if (old) return old;
    const record = { id: String(++ids), channel, body };
    f.rest.messages.push(record);
    return record;
  };
  const removed = new Set<string>();
  const lookups: string[] = [];
  const discord = { fail: false, messageStands: async (_channel: string, id: string) => {
    lookups.push(id);
    if (discord.fail) throw new DiscordRejected(403);
    return !removed.has(id);
  } };
  const logs: { event: string; fields?: Record<string, unknown> }[] = [];
  const log = (event: string, fields?: Record<string, unknown>) => { logs.push({ event, fields }); };
  const desk = new FrontOliveDesk(db, null, f.now, log, { setInterval: () => 1, clearInterval: () => {} });
  const submitted: { request: string; quoted: readonly string[] }[] = [];
  const olive = { submit: async (m: { request: string; quoted: readonly string[] }) => { submitted.push({ request: m.request, quoted: m.quoted }); return 'accepted' as const; },
    cancel: desk.cancel.bind(desk), intake: () => 'open' as const };
  // 부를 때마다 새로 만든다. 다시 뜬 봇처럼 기억이 DB에만 있다.
  const approvals = () => new FrontApprovals({ db, store: f.store, discord, now: f.now, log });
  const front = () => new FrontIntake(f.store, f.gate, f.reader, undefined, log, olive, undefined, undefined, options.approvals === false ? undefined : approvals());
  const publisher = new DiscordPublisher(f.store, f.gate, f.rest, log, true);
  const message = (text: string, extra: Partial<EventInput> = {}): EventInput => ({ id: String(++ids), actor: OWNER, scope: thread, kind: 'message', text, botUser: BOT, ...extra });
  const say = async (text: string, extra: Partial<EventInput> = {}) => {
    const input = message(text, extra);
    return { input, outcome: await front().receive(input) };
  };
  const ask = async (scope: Scope = thread) => {
    const messageId = String(++ids);
    await insertInput(db, { messageId, scope, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: f.now(), stopGeneration: 0 }, f.now());
    return (await inputByMessage(db, messageId))!.jobId;
  };
  const deliver = async () => { while (await publisher.deliver()) { /* 발송함을 비운다 */ } };
  // 카드 하나를 실제 발송 길로 띄운다. id는 카드 글의 Discord ID다.
  const card = async (extra: Partial<CardRequest> = {}, scope: Scope = thread) => {
    const request: CardRequest = { cardJobId: randomUUID(), inputJobId: extra.inputJobId ?? await ask(scope), candidateDigest: 'b'.repeat(64), repository: REPO, base: 'main',
      title: '지식 저장소의 main 규칙 추가', files: ['infra/github/rulesets.tf', 'docs/github.md'], ...extra };
    assert.deepEqual(await approvals().open(request, f.policy), { opened: true });
    await deliver();
    return { ...request, id: f.rest.messages.at(-1)!.id, text: f.rest.messages.at(-1)!.body.content };
  };
  const spend = (candidate: ApprovalCandidate) => db.transaction(tx => spendApproval(tx, candidate, f.now()));
  const states = async () => (await db.query<{ state: string }>('SELECT state FROM front_approval_cards ORDER BY created_at, card_job_id')).rows.map(r => r.state);
  const approved = async () => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM front_approval_cards WHERE approved_at IS NOT NULL")).rows[0]!.n;
  const replies = async (id: string) => (await db.query<{ content: string }>("SELECT payload->>'content' AS content FROM outbox WHERE idempotency_key = $1", [`front:${id}`])).rows.map(r => r.content);
  const cancels = async () => (await db.query<{ input_job_id: string }>('SELECT input_job_id FROM front_input_cancels')).rows.map(r => r.input_job_id);
  const stop = async (generation: number, ...phases: string[]) => { for (const phase of phases) await db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES ($1,$2,'cli',$3)", [generation, phase, f.now()]); };
  return { db, pg, f, queries, removed, lookups, discord, logs, submitted, approvals, front, message, say, ask, card, spend, states, approved, replies, cancels, stop, advance: f.advance };
}
const word = (result: string) => ({ outcome: 'card', result });

// ---- AC-24

test('23시간 뒤의 "올려"는 승인이고 올리브로 가지 않으며, 게시는 그 승인을 한 번만 쓴다', async () => {
  const h = await open();
  const card = await h.card();
  assert.deepEqual(await h.spend(card), { spent: false, reason: 'not_approved' });
  h.advance(23 * HOUR);
  const { input, outcome } = await h.say('올려');
  assert.deepEqual(outcome, word('approved'));
  assert.deepEqual(await h.replies(input.id), [CARD_ANSWERS.approved]);
  assert.deepEqual(h.submitted, []);
  assert.deepEqual((await Promise.all([h.spend(card), h.spend(card)])).sort((a, b) => Number(b.spent) - Number(a.spent)),
    [{ spent: true, cardJobId: card.cardJobId, messageId: input.id }, { spent: false, reason: 'used' }]);
  assert.deepEqual(await h.states(), ['spent']);
});

test('25시간 뒤의 "올려"는 만료 안내만 받고, 경계는 정각부터 지난 것이다. 만료를 알린 카드는 다음 "올려"를 잡지 않는다', async () => {
  const h = await open();
  const card = await h.card();
  h.advance(25 * HOUR);
  const { input, outcome } = await h.say('올려');
  assert.deepEqual(outcome, word('expired'));
  assert.deepEqual(await h.replies(input.id), [CARD_ANSWERS.expired]);
  assert.deepEqual(await h.spend(card), { spent: false, reason: 'closed' });
  assert.deepEqual((await h.say('올려', { mention: true })).outcome, { outcome: 'submitted', request: '올려', quoted: [] });
  for (const [ms, result] of [[24 * HOUR - 1, 'approved'], [24 * HOUR, 'expired']] as const) {
    const edge = await open();
    await edge.card();
    edge.advance(ms);
    assert.deepEqual((await edge.say('올려')).outcome, word(result), String(ms));
  }
});

test('승인한 뒤 10분이 되면 승인은 사라진다', async () => {
  for (const [ms, spent] of [[10 * MIN - 1, true], [10 * MIN, false]] as const) {
    const h = await open();
    const card = await h.card();
    await h.say('올려');
    h.advance(ms);
    const result = await h.spend(card);
    assert.equal(result.spent, spent, String(ms));
    if (!spent) assert.deepEqual(result, { spent: false, reason: 'lapsed' });
    assert.deepEqual(await h.states(), [spent ? 'spent' : 'closed']);
  }
});

test('카드를 띄운 뒤 내용, 대상 브랜치, 보호 경로 가운데 하나라도 바뀌면 승인할 수 없고, 승인한 뒤에 바뀌면 옛 후보도 새 후보도 올라가지 않는다', async () => {
  const changes: Partial<ApprovalCandidate>[] = [{ candidateDigest: 'c'.repeat(64) }, { base: 'release' }, { files: ['infra/github/rulesets.tf', 'infra/github/locals.tf'] }];
  for (const change of changes) {
    const name = JSON.stringify(change);
    const before = await open();
    const card = await before.card();
    await before.db.transaction(tx => noteCandidate(tx, { ...card, ...change }));
    // 옛 후보가 다시 와도 살아나지 않는다.
    await before.db.transaction(tx => noteCandidate(tx, card));
    assert.deepEqual((await before.say('올려')).outcome, word('changed'), name);
    assert.equal(await before.approved(), 0, name);

    const later = await open();
    const other = await later.card();
    await later.say('올려');
    assert.deepEqual(await later.spend({ ...other, ...change }), { spent: false, reason: 'changed' }, name);
    assert.deepEqual(await later.spend(other), { spent: false, reason: 'changed' }, name);
    assert.deepEqual(await later.states(), ['closed'], name);
  }
  const h = await open();
  const card = await h.card();
  await h.say('올려');
  assert.deepEqual(await h.spend({ ...card, repository: 'ukyi-app/homelab-smoke' }), { spent: false, reason: 'no_card' });
  assert.equal((await h.spend(card)).spent, true);
});

test('글 전체가 "올려"가 아니면 승인이 아니다: 비슷한 말에는 쓰는 법을 알리고, 다른 말이 붙으면 새 부탁으로 넘긴다', async () => {
  const h = await open();
  await h.card();
  for (const text of ['올려줘', '올려 줘', '올려!', '올려.', '올려 ', ' 올려', '올려'.normalize('NFD').normalize('NFC') + '~', `<@${BOT}> 올려`, 'ㅇㅋ', 'OK', '취소!', '취소해 줘']) {
    const { input, outcome } = await h.say(text);
    assert.deepEqual(outcome, word('near'), text);
    assert.deepEqual(await h.replies(input.id), [CARD_ANSWERS.near], text);
  }
  assert.deepEqual(h.submitted, []);
  assert.deepEqual(await h.cancels(), []);
  const requests = ['올려 근데 이 파일은 빼고', '> 올려', '> 카드 글\n올려', '`올려`', '올려\n올려', '응'];
  for (const text of requests) assert.equal((await h.say(text, { mention: true })).outcome.outcome, 'submitted', text);
  assert.equal(h.submitted.length, requests.length);
  // 눈에 같아 보여도 바이트가 다른 글은 승인이 아니다.
  assert.equal(cardWord('올려'.normalize('NFD')), undefined);
  assert.equal(await h.approved(), 0);
  assert.deepEqual(await h.states(), ['waiting']);
});

test('고친 메시지는 승인이 아니다: Discord 프레임의 edited_timestamp부터 끝까지', async () => {
  const h = await open();
  const card = await h.card();
  const protocol = new DiscordProtocol({ request: async () => ({ id: 'fixture-thread', type: 11, guild_id: GUILD, parent_id: 'fixture-chat' }) }, BOT, h.f.now);
  const frame = (edited_timestamp: string | null) => ({ id: h.message('').id, channel_id: 'fixture-thread', guild_id: GUILD, author: { id: OWNER }, type: 0, content: '올려', edited_timestamp });
  const edited = frame('2027-01-15T08:00:00.000000+00:00');
  await protocol.gateway('MESSAGE_CREATE', edited, h.front());
  assert.deepEqual(await h.replies(edited.id), [CARD_ANSWERS.edited]);
  assert.equal(await h.approved(), 0);
  // 그 카드에 단 답장이어도 같다.
  assert.deepEqual((await h.say('올려', { edited: true, replyTo: card.id, reply: true })).outcome, word('edited'));
  assert.equal(await h.approved(), 0);
  await protocol.gateway('MESSAGE_CREATE', frame(null), h.front());
  assert.equal(await h.approved(), 1);
});

test('카드가 둘이면 답장한 카드만 승인하고, 답장이 없으면 번호로 되묻는다', async () => {
  const h = await open();
  const first = await h.card();
  h.advance(MIN);
  const second = await h.card({ files: ['infra/a.tf'] });
  const { input, outcome } = await h.say('올려');
  assert.deepEqual(outcome, word('which'));
  assert.deepEqual(await h.replies(input.id), ['기다리는 카드가 2개예요. 어느 카드인지 알 수 있게 그 카드에 답장으로 써 주세요.\n'
    + '1. `ukyi-app/homelab` 파일 2개, 1월 16일 17:00까지\n2. `ukyi-app/homelab` 파일 1개, 1월 16일 17:01까지']);
  // 카드가 아닌 글에 단 답장, 누구의 글인지 모르는 답장은 어느 카드도 승인하지 않는다.
  assert.deepEqual((await h.say('올려', { replyTo: '999', reply: true })).outcome, word('elsewhere'));
  assert.deepEqual((await h.say('올려', { reply: true })).outcome, word('elsewhere'));
  assert.equal(await h.approved(), 0);
  assert.deepEqual((await h.say('올려', { replyTo: second.id, reply: true })).outcome, word('approved'));
  assert.deepEqual(await h.states(), ['waiting', 'approved']);
  assert.deepEqual(await h.spend(first), { spent: false, reason: 'not_approved' });
  assert.equal((await h.spend(second)).spent, true);
  // 끝난 카드에 단 답장이 남은 카드로 새지 않는다.
  assert.deepEqual((await h.say('올려', { replyTo: second.id, reply: true })).outcome, word('settled'));
  assert.deepEqual(await h.states(), ['waiting', 'spent']);
});

// ---- 이번 메시지로만

test('다른 스레드의 카드, 관리자가 아닌 사람, 카드보다 먼저 쓴 글, 아직 나가지 않은 카드는 승인되지 않는다', async () => {
  const h = await open();
  const early = h.message('올려');
  await h.card();
  assert.deepEqual((await h.say('올려', { scope: elsewhere, mention: true })).outcome, { outcome: 'submitted', request: '올려', quoted: [] });
  await assert.rejects(h.say('올려', { actor: 'fixture-intruder' }), Denied);
  // 정책의 관리자가 바뀌어도 옛 관리자의 메시지는 승인이 아니다.
  assert.equal(await h.approvals().receive(h.message('올려'), { owner: 'fixture-new-owner', revision: 'r' }), null);
  assert.deepEqual(await h.front().receive(early), { outcome: 'ignored' });
  assert.equal(await h.approved(), 0);

  const unsent = await open();
  const request = { cardJobId: randomUUID(), inputJobId: await unsent.ask(), candidateDigest: 'b'.repeat(64), repository: REPO, base: 'main', title: 't', files: ['infra/a.tf'] };
  assert.deepEqual(await unsent.approvals().open(request, unsent.f.policy), { opened: true });
  assert.deepEqual((await unsent.say('올려')).outcome, { outcome: 'ignored' });
  assert.equal(await unsent.approved(), 0);
});

test('앞 대화 칸과 인용에 "올려"가 있어도 승인은 0건이다', async () => {
  const h = await open();
  // 앞 대화: 카드보다 먼저 받은 "올려"가 입력 기록에 있고, 봇이 쓴 글에도 있다.
  await h.say('올려', { mention: true });
  const card = await h.card();
  await h.f.store.enqueue({ key: 'fixture:olive-says', actor: OWNER, scope: thread, revision: h.f.policy.revision, payload: { kind: 'message', channel: thread.channel, content: '올려', classification: 'safe_summary' } });
  while (await h.f.publisher.deliver()) { /* 발송함을 비운다 */ }
  assert.deepEqual((await h.say('> 올려\n이 말은 무슨 뜻이야?', { mention: true })).outcome, { outcome: 'submitted', request: '이 말은 무슨 뜻이야?', quoted: ['올려'] });
  assert.equal((await h.say('>>> 올려', { mention: true })).outcome.outcome, 'submitted');
  assert.deepEqual((await h.say('올려', { bot: true })).outcome, { outcome: 'ignored' });
  assert.equal(await h.approved(), 0);
  assert.deepEqual(await h.spend(card), { spent: false, reason: 'not_approved' });
  // 판정의 입력에는 자료를 넣을 칸이 없다(컴파일이 막는다).
  const message: ApprovalMessage = approvalMessage(h.message('올려'));
  assert.deepEqual(Object.keys(message).sort(), ['authorId', 'channelId', 'content', 'edited', 'id', 'repliesTo']);
  // @ts-expect-error 앞 대화를 받는 칸이 없다.
  const withHistory: ApprovalMessage = { ...message, history: ['올려'] };
  // @ts-expect-error 인용을 받는 칸이 없다.
  const withQuotes: ApprovalMessage = { ...message, quoted: ['올려'] };
  assert.ok(withHistory && withQuotes);
});

test('지운 카드는 승인되지 않고, 카드가 있는지 확인하지 못해도 승인하지 않는다. 그 메시지는 다시 와도 승인이 되지 않는다', async () => {
  const h = await open();
  const card = await h.card();
  h.discord.fail = true;
  const failed = await h.say('올려');
  assert.deepEqual(failed.outcome, word('unverified'));
  h.discord.fail = false;
  assert.deepEqual(await h.front().receive(failed.input), word('unverified'));
  assert.equal(await h.approved(), 0);
  h.removed.add(card.id);
  assert.deepEqual((await h.say('올려')).outcome, word('deleted'));
  h.removed.clear();
  assert.deepEqual((await h.say('올려')).outcome, { outcome: 'ignored' });
  assert.equal(await h.approved(), 0);
  assert.deepEqual(await h.states(), ['closed']);
});

test('카드 글 확인: 404만 지워진 것이고, 다른 사람의 글은 카드가 아니며, 권한 없음은 던진다', async () => {
  const reply = (value: unknown) => new DiscordProtocol({ request: async () => { if (value instanceof Error) throw value; return value; } }, BOT);
  const post = { id: '5', channel_id: 'c', author: { id: BOT, bot: true } };
  assert.equal(await reply(post).messageStands('c', '5'), true);
  assert.equal(await reply({ ...post, author: { id: '1' } }).messageStands('c', '5'), false);
  assert.equal(await reply(new DiscordRejected(404)).messageStands('c', '5'), false);
  await assert.rejects(reply(new DiscordRejected(403)).messageStands('c', '5'), DiscordRejected);
});

test('같은 메시지가 다시 오거나 겹쳐 와도 승인과 답은 하나이고, 그사이 생긴 카드를 승인하지 않는다. 봇이 다시 떠도 같다', async () => {
  const h = await open();
  const card = await h.card();
  const input = h.message('올려');
  assert.deepEqual(await Promise.all([h.front().receive(input), h.front().receive(input)]), [word('approved'), word('approved')]);
  assert.equal((await h.replies(input.id)).length, 1);
  assert.equal((await h.spend(card)).spent, true);
  assert.deepEqual(await h.front().receive(input), word('approved'));
  assert.deepEqual(await h.states(), ['spent']);

  const two = await open();
  const [a, b] = [await two.card(), await two.card()];
  const asked = await two.say('올려');
  assert.deepEqual(asked.outcome, word('which'));
  assert.deepEqual((await two.say('취소', { replyTo: a.id, reply: true })).outcome, word('declined'));
  // 남은 카드가 하나가 된 뒤 처음의 "올려"가 다시 온다.
  assert.deepEqual(await two.front().receive(asked.input), word('which'));
  assert.deepEqual(await two.spend(b), { spent: false, reason: 'not_approved' });
});

test('승인을 적지 못하면 던지고, "올려"가 새 부탁으로 넘어가지 않는다', async () => {
  const h = await open();
  await h.card();
  const input = h.message('올려', { mention: true });
  const broken = new FrontApprovals({ db: { query: h.db.query, transaction: async () => { throw new Error('db_down'); } }, store: h.f.store, discord: h.discord, now: h.f.now, log: () => {} });
  const front = new FrontIntake(h.f.store, h.f.gate, h.f.reader, undefined, () => {}, { submit: async () => { throw new Error('must not submit'); }, cancel: async () => 'none', intake: () => 'open' }, undefined, undefined, broken);
  await assert.rejects(front.receive(input), /db_down/);
  assert.deepEqual(await h.replies(input.id), []);
  assert.deepEqual(await h.front().receive(input), word('approved'));
});

// ---- 카드를 무효로 만드는 일

test('정지는 카드와 승인을 무효로 하고 풀어도 살아나지 않는다', async () => {
  const waiting = await open();
  await waiting.card();
  await waiting.stop(1, 'stop_prepared', 'stopped');
  assert.deepEqual((await waiting.say('올려')).outcome, word('stopped'));
  const released = await open();
  await released.card();
  await released.stop(1, 'stop_prepared', 'stopped', 'release_prepared', 'released');
  assert.deepEqual((await released.say('올려')).outcome, word('stopped'));
  const approved = await open();
  const card = await approved.card();
  await approved.say('올려');
  await approved.stop(1, 'stop_prepared', 'stopped', 'release_prepared', 'released');
  assert.deepEqual(await approved.spend(card), { spent: false, reason: 'stopped' });
  const next = await approved.card({ files: ['infra/b.tf'] });
  await approved.say('올려');
  assert.equal((await approved.spend(next)).spent, true);
});

test('같은 일의 새 카드가 나오면 앞 카드와 쓰지 않은 승인은 무효이고, 새 카드만 받는다', async () => {
  const h = await open();
  const old = await h.card();
  await h.say('올려');
  h.advance(MIN);
  const next = await h.card({ inputJobId: old.inputJobId, candidateDigest: 'c'.repeat(64) });
  assert.deepEqual(await h.spend(next), { spent: false, reason: 'not_approved' });
  assert.deepEqual((await h.say('올려', { replyTo: old.id, reply: true })).outcome, word('settled'));
  assert.deepEqual((await h.say('올려')).outcome, word('approved'));
  assert.equal((await h.spend(next)).spent, true);
});

// ---- "취소"

test('카드가 없을 때의 "취소"는 마지막 부탁을 취소한다(스위치와 무관하게 같은 결과)', async () => {
  for (const approvals of [true, false]) {
    const h = await open({ approvals });
    const job = await h.ask();
    const { input, outcome } = await h.say('취소', { mention: true });
    assert.deepEqual(outcome, { outcome: 'cancel', result: 'recorded', request: '취소', quoted: [] });
    assert.deepEqual(await h.replies(input.id), [FRONT_TEXT.cancelled]);
    assert.deepEqual(await h.cancels(), [job]);
  }
});

test('카드도 있고 진행 중인 부탁도 있으면 "취소"는 카드만 거절하고, "멈춰"는 부탁만 취소한다', async () => {
  const h = await open();
  const card = await h.card();
  h.advance(MIN);
  const running = await h.ask();
  const { input, outcome } = await h.say('취소', { mention: true, text: '취소' });
  assert.deepEqual(outcome, word('declined'));
  assert.deepEqual(await h.replies(input.id), [CARD_ANSWERS.declined]);
  assert.deepEqual(await h.cancels(), []);
  assert.deepEqual(await h.spend(card), { spent: false, reason: 'declined' });
  // 카드가 끝난 뒤의 "취소"는 다시 부탁의 취소다.
  assert.equal((await h.say('취소', { mention: true })).outcome.outcome, 'cancel');
  assert.deepEqual(await h.cancels(), [running]);

  const other = await open();
  const kept = await other.card();
  other.advance(MIN);
  const last = await other.ask();
  assert.equal((await other.say('멈춰', { mention: true })).outcome.outcome, 'cancel');
  assert.deepEqual(await other.cancels(), [last]);
  // 카드가 아닌 글에 단 "취소"도 부탁의 취소다.
  await other.say('취소', { mention: true, replyTo: '999', reply: true });
  assert.deepEqual(await other.states(), ['waiting']);
  await other.say('올려');
  assert.equal((await other.spend(kept)).spent, true);
});

test('승인한 뒤에도 게시 전이면 "취소"로 거둘 수 있고, 카드를 만든 부탁을 취소하면 카드와 승인이 무효다', async () => {
  const h = await open();
  const card = await h.card();
  await h.say('올려');
  assert.deepEqual((await h.say('취소')).outcome, word('declined'));
  assert.deepEqual(await h.spend(card), { spent: false, reason: 'declined' });

  const withdrawn = await open();
  const first = await withdrawn.card();
  await withdrawn.say('올려');
  await withdrawn.say('멈춰', { mention: true });
  assert.deepEqual(await withdrawn.spend(first), { spent: false, reason: 'withdrawn' });
  const waiting = await open();
  await waiting.card();
  await waiting.say('아니', { mention: true });
  assert.deepEqual((await waiting.say('올려')).outcome, word('withdrawn'));
});

// ---- 꺼진 봇

test('꺼짐: 카드가 기다리는 DB에서도 "올려"는 보통 말이고, 결과와 답이 카드가 없던 때와 같으며 새 표를 읽지도 쓰지도 않는다', async () => {
  const h = await open({ approvals: false });
  await h.card();
  h.queries.length = 0;
  const rows = async () => (await h.pg.query('SELECT to_jsonb(c)::text AS row FROM front_approval_cards c')).rows;
  const before = await rows();
  assert.deepEqual((await h.say('올려', { mention: true })).outcome, { outcome: 'submitted', request: '올려', quoted: [] });
  assert.deepEqual((await h.say('올려')).outcome, { outcome: 'ignored' });
  assert.equal((await h.say('취소', { mention: true })).outcome.outcome, 'cancel');
  assert.deepEqual(h.submitted, [{ request: '올려', quoted: [] }]);
  assert.deepEqual(h.queries.filter(sql => sql.includes('front_approval')), []);
  assert.deepEqual(await rows(), before);
  assert.deepEqual((await h.db.query('SELECT * FROM front_approval_words')).rows, []);
  assert.deepEqual(h.lookups, []);
  // 켜졌어도 카드의 낱말이 아닌 글에는 새 표를 읽지 않는다.
  const on = await open();
  await on.say('안녕', { mention: true });
  assert.deepEqual(on.queries.filter(sql => sql.includes('front_approval')), []);
});

test('꺼진 봇은 켜져 있을 때 발송함에 남긴 카드를 보내지 않고 닫으며, 다른 글은 그대로 보낸다', async () => {
  const h = await open();
  const request = { cardJobId: randomUUID(), inputJobId: await h.ask(), candidateDigest: 'b'.repeat(64), repository: REPO, base: 'main', title: 't', files: ['infra/a.tf'] };
  assert.deepEqual(await h.approvals().open(request, h.f.policy), { opened: true });
  await h.f.store.enqueue({ key: 'fixture:plain', actor: OWNER, scope: thread, revision: h.f.policy.revision, payload: { kind: 'message', channel: thread.channel, content: '보통 글', classification: 'safe_summary' } });
  while (await h.f.publisher.deliver()) { /* 발송함을 비운다 */ }
  assert.deepEqual(h.f.rest.messages.map(m => m.body.content.split('\n')[0]), ['보통 글']);
  assert.deepEqual((await h.db.query("SELECT state, dispatch_started FROM outbox WHERE starts_with(idempotency_key, 'approval-card:')")).rows, [{ state: 'blocked', dispatch_started: false }]);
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

test('스위치: 기본은 꺼짐이고 링크가 꺼지면 읽지 않으며, on과 off가 아니면 기동을 거절한다. 게시 서버는 켜졌을 때만 승인 처리기를 만든다', () => {
  const load = (env: Record<string, string>) => loadPublisherConfig({ ...BASE_ENV, ...LINK_ENV, ...env }, Date.now());
  assert.equal('frontApproval' in load({}), false);
  assert.equal('frontApproval' in load({ FRONT_APPROVAL: 'off' }), false);
  assert.equal(load({ FRONT_APPROVAL: 'on' }).frontApproval, true);
  assert.equal('frontApproval' in loadPublisherConfig({ ...BASE_ENV, FRONT_APPROVAL: 'on' }, Date.now()), false);
  for (const value of ['', 'true', 'ON']) assert.throws(() => load({ FRONT_APPROVAL: value }), (error: unknown) => error instanceof ConfigError && error.problems.includes('FRONT_APPROVAL(invalid)'), value);
  const src = fileURLToPath(new URL('../../src/', import.meta.url));
  const makers = readdirSync(src).filter(name => name.endsWith('.ts') && readFileSync(src + name, 'utf8').includes('new FrontApprovals('));
  assert.deepEqual(makers, ['main.ts']);
  assert.match(readFileSync(`${src}main.ts`, 'utf8'), /const approvals = config\.frontApproval && desk \? new FrontApprovals\(/);
});

// ---- 카드의 글

test('카드의 글: 무엇을, 왜, 어떻게 답하고 언제까지인지 말한다', async () => {
  const h = await open();
  const card = await h.card();
  const [text] = card.text.split('\n-# ref:');
  assert.equal(text!.trimEnd(), [
    '이 변경은 함부로 바꾸면 안 되는 파일을 건드려요. PR로 올려도 될까요?', '',
    '- 올릴 곳: `ukyi-app/homelab`의 `main` 브랜치', '- 바뀌는 것: 지식 저장소의 main 규칙 추가 (파일 2개)',
    '- 확인이 필요한 파일 1개: `infra/github/rulesets.tf`', '- 나머지 파일 1개: `docs/github.md`', '',
    '승인하면 PR만 올려요. 병합은 직접 하셔야 하고, 병합하면 배포될 수 있어요.', '',
    '올리려면 `올려`, 그만두려면 `취소`라고만 써 주세요. 1월 16일 17:00까지 받아요. 기다리는 카드가 여럿이면 이 글에 답장으로 써 주세요.',
  ].join('\n'));
  // 부탁한 글에 단 답장이다.
  assert.equal(h.f.rest.messages.at(-1)!.body.message_reference!.message_id, (await h.db.query<{ message_id: string }>('SELECT message_id FROM front_input_jobs')).rows[0]!.message_id);
});

test('공개 검사에 걸리거나 글을 깨는 이름과 제목은 싣지 않고 수로 알리며, 가장 긴 카드도 한 글이다', async () => {
  const h = await open();
  const secret = `ghp_${'a'.repeat(24)}`;
  const hidden = await h.card({ title: `열쇠 ${secret}`, files: [`infra/${secret}.tf`, 'infra/a`b.tf', 'infra/ok.tf', `docs/${secret}`] });
  assert.doesNotMatch(hidden.text, /ghp_|a`b/);
  assert.match(hidden.text, /확인이 필요한 파일 3개: `infra\/ok\.tf`, 이름을 보일 수 없는 파일 2개/);
  assert.match(hidden.text, /나머지 파일 1개: 이름을 보일 수 없는 파일 1개/);
  const injected = await h.card({ title: '줄\n바꿈 `올려` https://example.com @everyone', files: ['infra/a.tf'] });
  assert.match(injected.text, /- 바뀌는 것: 줄 바꿈 '올려' https:\u200b\/\/example\.com @\u200beveryone \(파일 1개\)/);

  const long = (prefix: string) => Array.from({ length: 60 }, (_, i) => `${prefix}/${String(i).padStart(3, '0')}${'가'.repeat(80)}.md`);
  const sent = h.f.rest.messages.length;
  const repository = `${'o'.repeat(100)}/${'r'.repeat(100)}`;
  await h.card({ repository, base: 'b'.repeat(128), title: '@'.repeat(400), files: [...long('.github'), ...long('docs')] });
  assert.equal(h.f.rest.messages.length, sent + 1);
});

test('카드를 띄우지 않는 경우: 보호 경로가 없음, 막는 저장소, 모르는·취소된·만료된 부탁, 정지, 같은 ID의 다른 내용', async () => {
  const h = await open();
  const base = { cardJobId: randomUUID(), inputJobId: await h.ask(), candidateDigest: 'b'.repeat(64), repository: REPO, base: 'main', title: 't', files: ['infra/a.tf'] };
  const refused = async (extra: Partial<CardRequest>, reason: string) => assert.deepEqual(await h.approvals().open({ ...base, ...extra }, h.f.policy), { opened: false, reason }, reason);
  await refused({ files: ['docs/a.md'] }, 'not_protected');
  await refused({ files: [] }, 'malformed');
  await refused({ base: 'a b' }, 'malformed');
  for (const repository of ['ukyi-app/olive', 'Ukyi-App/Homelab-Bot']) await refused({ repository }, 'blocked_repository');
  await refused({ inputJobId: randomUUID() }, 'unknown_input');
  assert.equal((await h.db.query('SELECT 1 FROM outbox')).rows.length, 0);
  assert.deepEqual(await h.approvals().open(base, h.f.policy), { opened: true });
  assert.deepEqual(await h.approvals().open(base, h.f.policy), { opened: true });
  await refused({ candidateDigest: 'c'.repeat(64) }, 'conflict');
  assert.equal((await h.db.query('SELECT 1 FROM outbox')).rows.length, 1);
  const cancelled = await h.ask();
  await h.db.query("INSERT INTO front_input_cancels(job_id,input_job_id,message_id,request_digest,state,created_at) VALUES ($1,$2,'1',repeat('a',64),'open',1)", [randomUUID(), cancelled]);
  await refused({ cardJobId: randomUUID(), inputJobId: cancelled }, 'input_withdrawn');
  h.advance(168 * HOUR);
  await refused({ cardJobId: randomUUID() }, 'input_expired');
  await h.stop(1, 'stop_prepared');
  await refused({ cardJobId: randomUUID() }, 'stopped');
});

// ---- 이관 038

const direct = (pg: PGlite): Database => ({ query: async <T>(sql: string, params: unknown[] = []) => params.length ? pg.query<T>(sql, params) : { rows: ((await pg.exec(sql)).at(-1)?.rows ?? []) as T[] },
  transaction: fn => pg.transaction(tx => fn({ query: (sql, params = []) => tx.query(sql, params), transaction: () => { throw new Error('nested'); } })) });

test('이관 038: 036까지 쓰던 DB에 표 둘만 더하고 기존 표를 바꾸지 않으며, 빈 번호 037은 나중에 와도 적용된다', async () => {
  const pg = new PGlite();
  opened.push(pg);
  const d = direct(pg);
  for (const name of (await readdir('migrations')).filter(n => n.endsWith('.sql') && migrationVersion(n) <= 36).sort()) await pg.exec(await readFile(`migrations/${name}`, 'utf8'));
  const shape = async () => (await d.query("SELECT table_name, column_name, data_type, column_default, is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name NOT LIKE 'front_approval%' ORDER BY 1, 2")).rows;
  const before = await shape();
  // 037이 목록에 있으면 함께 돈다. 038은 늘 마지막에 있고 앞 번호를 기다리지 않는다.
  assert.equal((await migrate(d)).at(-1), 38);
  if (!MIGRATIONS.some(name => migrationVersion(name) === 37)) assert.deepEqual(await shape(), before);
  await pg.exec(await readFile('migrations/038_front_approval.sql', 'utf8'));
  assert.deepEqual(await migrate(d), []);
  // 앞 이미지의 기동 검사(main.ts)는 자기 목록에 빠진 번호만 본다. 038이 더 있어도 빠진 것이 없다.
  const applied = await appliedMigrations(d);
  assert.deepEqual(MIGRATIONS.map(migrationVersion).filter(v => v <= 36 && !applied.has(v)), []);
  // migrate()는 번호가 이어지는지 보지 않고 적용하지 않은 것만 돌린다.
  await d.query('DELETE FROM schema_migrations WHERE version = 36');
  assert.deepEqual(await migrate(d), [36]);
});

test('이관 038의 시한은 코드와 같고, 코드를 거치지 않은 늦은 승인, 두 번 쓰기, 승인 없이 쓰기, 되살리기는 DB가 거절한다', async () => {
  const sql = await readFile('migrations/038_front_approval.sql', 'utf8');
  assert.match(sql, new RegExp(`expires_at = created_at \\+ ${APPROVAL.cardMs}\\)`));
  assert.match(sql, new RegExp(`settled_at < approved_at \\+ ${APPROVAL.spendMs} `));
  const h = await open();
  const set = (text: string) => h.db.query(`UPDATE front_approval_cards SET ${text}`);
  const { created_at } = (await h.card(), (await h.db.query<{ created_at: string }>('SELECT created_at::text FROM front_approval_cards')).rows[0]!);
  const at = Number(created_at);
  await assert.rejects(set(`state='approved', approved_message_id='1', approved_at=${at + APPROVAL.cardMs}`), /check constraint/);
  await assert.rejects(set("state='approved'"), /check constraint/);
  await assert.rejects(set(`state='spent', approved_message_id='1', approved_at=${at}, settled_at=${at}`), /front_approval_cards_transition/);
  await assert.rejects(set(`expires_at=${at + 1}`), /front_approval_cards_identity/);
  await set(`state='approved', approved_message_id='1', approved_at=${at}`);
  await assert.rejects(set(`approved_at=${at + 1}`), /front_approval_cards_approved_once/);
  await assert.rejects(set("state='waiting', approved_at=NULL, approved_message_id=NULL"), /front_approval_cards_approved_once/);
  await assert.rejects(set(`state='spent', settled_at=${at + APPROVAL.spendMs}`), /check constraint/);
  await set(`state='spent', settled_at=${at}`);
  await assert.rejects(set("state='approved', settled_at=NULL"), /front_approval_cards_settled/);
  // 글이나 파일 이름을 두는 칸이 없다.
  const columns = (await h.db.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_name LIKE 'front_approval%'")).rows.map(r => r.column_name);
  assert.deepEqual(columns.filter(name => /text|content|title|path|file(?!_count)/.test(name)), []);
});
