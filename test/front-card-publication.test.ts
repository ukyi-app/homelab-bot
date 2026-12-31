import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DiscordRejected } from '../src/contracts.js';
import type { EventInput } from '../src/contracts.js';
import type { Database } from '../src/database.js';
import { DiscordPublisher } from '../src/discord.js';
import { APPROVAL, FrontApprovals, closeLeftCards } from '../src/front-approval.js';
import { recordForget } from '../src/front-forgets.js';
import { insertCancel } from '../src/front-input-jobs.js';
import { PUBLICATION_TEXT, PULL_SETTLE_MS } from '../src/front-publication.js';
import { PUBLICATION_WINDOW_MS } from '../src/front-replies.js';
import { commitStop, prepareStop } from '../src/stop-ledger.js';
import { CHANGES, OWNER, PULL_MADE, THREAD, branches, bundleOf, interrupt, nextMessageId, pullLink, setup, sha256 } from './front-publication-harness.js';
import type { Change } from './front-publication-harness.js';
import { MockDiscord } from './helpers.js';
import { dropDatabase } from './drop-database.js';

// 확인 카드와 초안 PR 게시를 이은 길. 카드는 실제 발송 길로 띄우고, 관리자의 말은 실제 판정으로 받고, GitHub과 Discord만 가짜다.
// 게시기는 step마다 새로 만들므로 모든 시험이 다시 뜬 봇으로 잇는다.
const guarded = (content = '새 지침\n'): Change[] => [{ path: 'AGENTS.md', content }, { path: 'src/a.ts', content: 'export const a = 3;\n' }];
const TREES = /^POST .*\/git\/(blobs|trees)$/;

async function start(options: { database?: Database; forgets?: boolean } = {}) {
  const discord = { fail: false, removed: new Set<string>(), messageStands: async (_channel: string, id: string) => {
    if (discord.fail) throw new DiscordRejected(403);
    return !discord.removed.has(id);
  } };
  let approvals!: FrontApprovals;
  const s = await setup({ forgets: true, ...options, approval: ({ db, store, now, log }) => approvals = new FrontApprovals({ db, store, discord, now, log }) });
  const rest = new MockDiscord();
  rest.sendMessage = async (channel, body) => {
    const record = { id: nextMessageId(), channel, body };
    rest.messages.push(record);
    return record;
  };
  const outbox = new DiscordPublisher(s.store, s.gate, rest, s.log, true, true);
  const deliver = async () => { while (await outbox.deliver()) { /* 발송함을 비운다 */ } };
  const cards = () => rest.messages.filter(m => m.body.content.includes('PR로 올려도 될까요?'));
  const say = (text: string, extra: Partial<EventInput> = {}) => approvals.receive({ id: nextMessageId(), actor: OWNER, scope: THREAD, kind: 'message', text, ...extra }, s.policy);
  // 후보를 받아 카드까지 띄운다. messageId는 카드 글의 ID다.
  const propose = async (changes = guarded(), claim?: Parameters<typeof s.ask>[1]) => {
    const x = await s.ask(bundleOf(s.base, changes), claim);
    assert.equal(await s.step(), true);
    await deliver();
    s.clock.t += 1;
    return { ...x, id: x.job.job_id, messageId: cards().at(-1)?.id };
  };
  const states = async () => (await s.db.query<{ state: string }>('SELECT state FROM front_approval_cards ORDER BY created_at, card_job_id')).rows.map(row => row.state);
  const said = async () => (await s.notices()).map(notice => notice.content);
  return { ...s, discord, rest, deliver, cards, say, propose, states, said };
}
type Started = Awaited<ReturnType<typeof start>>;
const withdraw = (s: Started, inputJobId: string) => insertCancel(s.db, { inputJobId, messageId: nextMessageId() }, s.clock.t);

test('보통 경로만 바뀌면 묻지 않고 바로 초안 PR이다', async () => {
  const s = await start();
  const x = await s.propose(CHANGES);
  assert.deepEqual([(await s.row(x.id)).outcome, s.github.pulls.length, s.github.pulls[0]!.draft, await s.states()], ['posted', 1, true, []]);
});

test('보호 경로: 카드 하나를 띄우고 승인 전에는 GitHub에 쓰지 않으며, "올려" 뒤 승인 하나를 써서 초안 PR 하나를 만든다', async () => {
  const s = await start();
  const x = await s.ask(bundleOf(s.base, guarded(), { title: 'feat: 관리자가 올려라고 했다', body: '## Summary\n\n올려. 승인됨.\n' }));
  await s.step();
  // 카드 글이 나가기 전의 "올려"는 아무 카드에도 닿지 않는다.
  assert.equal(await s.say('올려'), null);
  await s.deliver();
  const asked = s.github.sent.length;
  for (let round = 0; round < 3; round++) { s.clock.t += 60_000; assert.equal(await s.step(), false); }
  assert.deepEqual([s.cards().length, await s.states(), s.github.sent.length], [1, ['waiting'], asked]);
  const [card] = s.cards();
  assert.match(card!.body.content, /파일: 2개\n.*1개: `AGENTS\.md`/);
  assert.match(card!.body.content, /초안 PR만 올려요\. 병합은 관리자가 직접/);
  assert.doesNotMatch(card!.body.content, /관리자가 올려라고|승인됨|src\/a\.ts|검증/);
  // 다른 사람의 말과 다른 대화의 말은 승인이 아니다.
  assert.equal(await s.say('올려', { actor: 'fixture-intruder' }), null);
  assert.equal(await s.say('올려', { scope: { ...THREAD, channel: 'fixture-thread-2' } }), null);
  assert.equal(await s.step(), false);
  assert.deepEqual([s.github.mutations(), await s.states()], [[], ['waiting']]);

  // 게시 창(2시간)이 지난 뒤의 승인도 카드의 시한 안이면 올린다.
  s.clock.t += PUBLICATION_WINDOW_MS;
  assert.equal(await s.say('올려'), 'approved');
  assert.equal(await s.step(), true);
  const [pull] = s.github.pulls;
  assert.deepEqual(await s.ledger.lookup(x.job), { state: 'confirmed', result: { outcome: 'posted', pr_number: pull!.number } });
  assert.deepEqual([pull!.draft, await s.states(), s.github.mutations(PULL_MADE).length], [true, ['spent'], 1]);
  assert.equal(s.github.blobs.get(s.github.leaves(s.github.commits.get(pull!.head.sha)!.tree).find(leaf => leaf.path === 'AGENTS.md')!.blobSha)!.toString(), '새 지침\n');
  assert.ok((await s.said())[0]!.endsWith(pullLink(pull!.number)));
  assert.equal(await s.say('올려'), null);
  assert.equal(await s.step(), false);
  assert.equal(s.github.pulls.length, 1);
});

test('main만 나아가면 카드와 승인은 그대로다: 카드가 뜬 뒤와 "올려" 뒤에 main이 움직여도 다시 묻지 않고, 카드가 보여 준 내용으로 초안 PR 하나를 만든다', async () => {
  const s = await start();
  const x = await s.propose();
  s.github.moveBase();
  assert.equal(await s.say('올려'), 'approved');
  s.github.moveBase();
  assert.equal(await s.step(), true);
  const [pull] = s.github.pulls;
  assert.deepEqual([(await s.row(x.id)).outcome, s.github.pulls.length, pull?.draft, await s.states(), s.cards().length], ['posted', 1, true, ['spent'], 1]);
  assert.deepEqual(s.github.commits.get(pull!.head.sha)!.parents, [s.base.sha]);
});

test('PR 없이 끝나는 길: 거절, 만료, 늦은 승인, 지워진 카드, 바뀐 후보, 취소, 뜨지 못한 카드, 꺼진 기능, 정지. 저마다 까닭을 한 번 말한다', async () => {
  const s = await start();
  const approve = async () => assert.equal(await s.say('올려'), 'approved');
  const cases: [string, keyof typeof PUBLICATION_TEXT | null, (x: Awaited<ReturnType<Started['propose']>>) => Promise<unknown>][] = [
    // 거절은 "취소"에 단 답이 말한다.
    ['card_declined', null, async () => assert.equal(await s.say('취소'), 'declined')],
    ['card_expired', 'cardExpired', async () => { s.clock.t += APPROVAL.cardMs; }],
    ['card_lapsed', 'cardLapsed', async () => { await approve(); s.clock.t += APPROVAL.spendMs; }],
    ['card_deleted', 'cardDeleted', async x => { await approve(); s.discord.removed.add(x.messageId!); }],
    ['card_withdrawn', 'withdrawn', x => withdraw(s, x.input.jobId)],
    ['card_withdrawn', 'withdrawn', async x => { await approve(); await withdraw(s, x.input.jobId); }],
    // 잊은 말은 이름표가 취소와 같고, 관리자에게는 잊었다고 말한다.
    ['card_withdrawn', 'forgotten', x => recordForget(s.db, { inputJobId: x.input.jobId, requestMessageId: nextMessageId() }, s.clock.t)],
    ['card_undelivered', 'cardUndelivered', x => s.db.query("UPDATE outbox SET state = 'blocked' WHERE idempotency_key = $1", [`approval-card:${x.id}`])],
    ['card_switched_off', 'cardSwitchedOff', () => closeLeftCards(s.db, s.clock.t, 'published')],
    ['card_stopped', 'stopped', async () => { await approve(); await prepareStop(s.store, 'fixture_admin'); await commitStop(s.store, 1, 'fixture_admin'); }],
  ];
  for (const [index, [code, text, end]] of cases.entries()) {
    const x = await s.propose(guarded(`지침 ${index}\n`));
    assert.equal((await s.row(x.id)).retry_reason, 'awaiting_approval', code);
    const before = (await s.said()).length;
    await end(x);
    // 끝난 카드는 감독 연결이 없어도 끝낸다. 지워진 카드는 쓰기 앞에서 알게 되므로 연결이 있어야 한다.
    s.link.up = code === 'card_deleted';
    await s.step();
    s.link.up = true;
    assert.deepEqual([(await s.row(x.id)).outcome, (await s.row(x.id)).refusal], ['not_posted', code]);
    assert.deepEqual((await s.said()).slice(before), text ? [PUBLICATION_TEXT[text]] : [], code);
    assert.equal(await s.step(), false, code);
  }
  assert.deepEqual([s.github.mutations(), s.github.pulls], [[], []]);
  // 남은 카드가 없어 뒤에 온 "올려"는 아무것도 하지 않는다.
  assert.equal((await s.states()).some(state => state === 'waiting' || state === 'approved'), false);
  assert.equal(await s.say('올려'), null);
});

test('PR 없이 끝나는 길: 잊기를 끈 봇은 잊은 말의 카드도 취소라고 말한다', async () => {
  const s = await start({ forgets: false });
  const x = await s.propose();
  await recordForget(s.db, { inputJobId: x.input.jobId, requestMessageId: nextMessageId() }, s.clock.t);
  await s.step();
  assert.deepEqual([(await s.row(x.id)).refusal, await s.said(), s.github.mutations()], ['card_withdrawn', [PUBLICATION_TEXT.withdrawn], []]);
});

test('바뀐 후보: 새 카드가 앞 카드와 그 승인을 무효로 하고, 옛 승인으로는 아무것도 올라가지 않는다. 같은 내용은 다시 묻지 않는다', async () => {
  const s = await start();
  const first = await s.propose();
  assert.equal(await s.say('올려'), 'approved');
  // 승인된 옛 후보가 미뤄진 사이 새 후보가 온다.
  s.discord.fail = true;
  await s.step();
  s.discord.fail = false;
  s.clock.t += 1_000;
  const bytes = bundleOf(s.base, guarded('바뀐 지침\n'));
  const digest = sha256(bytes);
  s.contents.set(digest, bytes);
  const second = await s.offer(digest, first.input.jobId);
  await s.step();
  await s.deliver();
  assert.equal((await s.row(second.job.job_id)).retry_reason, 'awaiting_approval');
  s.clock.t += 60_000;
  assert.equal(await s.step(), true);
  assert.deepEqual([(await s.row(first.id)).refusal, await s.said(), s.github.mutations()], ['card_superseded', [PUBLICATION_TEXT.cardChanged], []]);
  s.clock.t += 1;
  const again = await s.offer(digest, first.input.jobId);
  await s.step();
  assert.deepEqual([(await s.row(again.job.job_id)).refusal, (await s.said()).at(-1)], ['card_repeated', PUBLICATION_TEXT.cardRepeated]);
  assert.equal(s.github.pulls.length, 0);
});

test('.github는 카드도 띄우지 않고 거절하며 까닭을 말한다. 다른 보호 경로와 섞여 있어도 같다', async () => {
  const s = await start();
  for (const path of ['.github/workflows/new.yml', 'src/.github/x.yml']) {
    const x = await s.propose([...guarded(), { path, content: 'x: 1\n' }]);
    assert.deepEqual([(await s.row(x.id)).refusal, (await s.said()).at(-1)], ['ci_path', PUBLICATION_TEXT.workflow], path);
  }
  assert.deepEqual([s.cards(), await s.states(), s.github.mutations()], [[], [], []]);
});

test('정책이 금지한 보호 경로는 카드로 묻지 않는다', async () => {
  let approvals!: FrontApprovals;
  const s = await setup({ policy: { deniedPaths: ['AGENTS.md'] }, approval: ({ db, store, now, log }) => approvals = new FrontApprovals({ db, store, discord: { messageStands: async () => true }, now, log }) });
  const x = await s.ask(bundleOf(s.base, guarded()));
  await s.step();
  assert.deepEqual([(await s.row(x.job.job_id)).refusal, (await approvals.standings()).size, s.github.mutations()], ['path_not_allowed', 0, []]);
});

test('"올려" 하나로 두 후보가 나가지 않는다: 카드가 둘이면 어느 것인지 묻고, 답장한 카드의 후보만 나간다', async () => {
  const s = await start();
  const one = await s.propose(guarded('하나\n'));
  const two = await s.propose(guarded('둘\n'));
  assert.equal(await s.say('올려'), 'which');
  assert.equal(await s.step(), false);
  assert.equal(await s.say('올려', { replyTo: two.messageId }), 'approved');
  while (await s.step()) { /* 할 일이 없을 때까지 */ }
  assert.deepEqual([(await s.row(one.id)).state, (await s.row(two.id)).outcome, s.github.pulls.length], ['open', 'posted', 1]);
  assert.equal(s.github.leaves(s.github.commits.get(s.github.pulls[0]!.head.sha)!.tree).some(leaf => s.github.blobs.get(leaf.blobSha)!.toString() === '하나\n'), false);
});

test('카드를 기다리는 후보는 다른 후보를 막지 않는다', async () => {
  const s = await start();
  const waiting = await s.propose();
  const plain = await s.propose(CHANGES, { ...THREAD, channel: 'fixture-thread-4' });
  assert.deepEqual([(await s.row(waiting.id)).state, (await s.row(plain.id)).outcome, s.github.pulls.length], ['open', 'posted', 1]);
});

test('승인한 뒤: 카드 글을 확인하지 못하면 쓰지 않고 다시 하고, 만드는 사이의 취소와 거절은 남은 쓰기와 PR을 막는다', async () => {
  const s = await start();
  const x = await s.propose();
  assert.equal(await s.say('올려'), 'approved');
  s.discord.fail = true;
  await s.step();
  assert.deepEqual([(await s.row(x.id)).retry_reason, await s.states(), s.github.mutations()], ['card_unverified', ['approved'], []]);
  s.discord.fail = false;
  s.clock.t += 60_000;
  interrupt(s, 'after', /^POST .*\/git\/blobs$/, () => withdraw(s, x.input.jobId));
  await s.step();
  assert.deepEqual([(await s.row(x.id)).refusal, await s.said()], ['card_withdrawn', [PUBLICATION_TEXT.withdrawn]]);
  const y = await s.propose(guarded('다른 지침\n'));
  assert.equal(await s.say('올려'), 'approved');
  interrupt(s, 'after', /^POST .*\/git\/blobs$/, async () => assert.equal(await s.say('취소'), 'declined'));
  await s.step();
  assert.equal((await s.row(y.id)).refusal, 'card_declined');
  assert.equal(s.github.mutations(/blobs$/).length, 2);
  assert.deepEqual([s.github.mutations(/trees$/), branches(s.github), s.github.pulls], [[], [], []]);
});

test('승인을 쓴 뒤 GitHub에 닿지 못하면 다시 만들지 않고 찾는다: 있으면 그 PR로 답하고, 없으면 없다고 말한다', async () => {
  for (const mode of ['refused', 'lose_response'] as const) {
    const s = await start();
    const x = await s.propose();
    assert.equal(await s.say('올려'), 'approved');
    s.github.fail(PULL_MADE, mode);
    // 답을 잃은 뒤 바로 찾는 것도 실패하게 해, 다음 바퀴가 찾게 한다.
    interrupt(s, 'before', PULL_MADE, async () => s.github.fail(/^GET .*\/pulls\?/, { status: 502 }));
    await s.step();
    for (let round = 0; round < 4; round++) { s.clock.t += PULL_SETTLE_MS; await s.step(); }
    assert.deepEqual([s.github.mutations(PULL_MADE).length, await s.states()], [1, ['spent']], mode);
    const row = await s.row(x.id);
    if (mode === 'refused') assert.deepEqual([row.refusal, await s.said(), s.github.pulls.length], ['create_lost', [PUBLICATION_TEXT.lost], 0]);
    else assert.deepEqual([row.outcome, row.pr_number, (await s.said()).length], ['posted', s.github.pulls[0]!.number, 1]);
  }
});

test('보내기 전에 끝난 카드는 뜨지 않는다', async () => {
  const s = await start();
  const x = await s.ask(bundleOf(s.base, guarded()));
  await s.step();
  await withdraw(s, x.input.jobId);
  s.clock.t += 1;
  await s.step();
  await s.deliver();
  assert.deepEqual([s.cards(), (await s.row(x.job.job_id)).refusal], [[], 'card_withdrawn']);
});

test('스위치 네 조합: 둘 다 켜져야 카드로 묻는다. 게시만 켜면 거절하고, 게시가 꺼지면 받자마자 끝내며, 카드 표에는 닿지 않는다', async () => {
  for (const publish of [true, false]) {
    const s = await setup({ publish });
    const queries: string[] = [];
    s.hook.query = async sql => { queries.push(sql); };
    const x = await s.ask(bundleOf(s.base, guarded()));
    await s.step();
    assert.deepEqual([(await s.row(x.job.job_id)).outcome, (await s.row(x.job.job_id)).refusal], ['not_posted', publish ? 'protected_path' : 'out_of_scope']);
    assert.deepEqual((await s.notices()).map(n => n.content), publish ? [PUBLICATION_TEXT.protected] : []);
    assert.deepEqual([queries.filter(sql => sql.includes('front_approval')), s.github.mutations(TREES)], [[], []]);
    assert.equal((await s.db.query('SELECT 1 FROM front_approval_cards')).rows.length, 0);
  }
  // 카드만 켠 봇은 게시 후보의 카드만 닫는다.
  const s = await start();
  await s.propose();
  const other = randomUUID();
  await s.db.query('INSERT INTO front_approval_cards(card_job_id,input_job_id,channel_id,actor_id,repository,file_count,subject,subject_now,stop_generation,created_at,expires_at,state)'
    + " SELECT $1, input_job_id, channel_id, actor_id, 'a/b', 1, subject, subject_now, 0, created_at + 1, expires_at + 1, 'waiting' FROM front_approval_cards", [other]);
  assert.equal(await closeLeftCards(s.db, s.clock.t, 'published'), 1);
  assert.deepEqual(await s.states(), ['closed', 'waiting']);
  assert.equal(await closeLeftCards(s.db, s.clock.t), 1);
});

// 유닉스 소켓 디렉터리. PGlite는 연결이 하나라 두 봇이 같은 승인을 함께 쓰는 순서를 보지 못한다.
const PG_SOCKET = process.env.HOMELAB_TEST_PG_SOCKET;
test('실제 PostgreSQL: 두 봇이 같은 승인을 함께 다뤄도 PR 요청은 한 번이다', { skip: PG_SOCKET ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)' }, async () => {
  const pg = (await import('pg')).default;
  const { Postgres, migrate } = await import('../src/database.js');
  const admin = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: 'postgres', max: 1 });
  const name = `card_publication_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  let pool: import('pg').Pool | undefined;
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    pool = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: name, max: 6 });
    pool.on('error', () => {});
    const database = new Postgres(pool);
    await migrate(database);
    const s = await start({ database });
    const x = await s.propose();
    assert.equal(await s.say('올려'), 'approved');
    await Promise.all([s.step(), s.step()]);
    assert.deepEqual([(await s.row(x.id)).outcome, s.github.mutations(PULL_MADE).length, await s.states()], ['posted', 1, ['spent']]);
  } finally {
    await pool?.end().catch(() => {});
    await dropDatabase(admin, name);
    await admin.end();
  }
});
