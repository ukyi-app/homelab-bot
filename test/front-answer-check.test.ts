import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { SERVICES, TEMPLATES } from '../src/catalog.js';
import { PolicyUnavailable } from '../src/contracts.js';
import type { EventInput, Scope } from '../src/contracts.js';
import { DiscordPublisher, deliveryMarker } from '../src/discord.js';
import { FRONT_TEXT, FrontIntake } from '../src/front-intake.js';
import { PLAIN_LOOKUPS, PlainLookup } from '../src/plain-lookup.js';
import type { PolicyGate } from '../src/policy.js';
import { ReadAdapter } from '../src/read.js';
import { Store } from '../src/store.js';
import type { Delivery } from '../src/store.js';
import { fixture, localDatabase } from './helpers.js';

// 봇이 스스로 한 답에 비밀이 섞였을 때(AC-06). 말 입구로 물음을 넣고 발송함의 행과 게시자가 내보낸 바이트로 본다.
let database: Awaited<ReturnType<typeof localDatabase>>;
let f: Awaited<ReturnType<typeof fixture>>;
let logs: unknown[][];
let duringRead: () => void;
before(async () => { database = await localDatabase(); });
after(async () => { await database.pg.close(); });
beforeEach(async () => {
  await database.pg.exec('TRUNCATE events,conversations,jobs,results,outbox,schedules,denied_actors,controls,audit,incidents RESTART IDENTITY CASCADE');
  f = await fixture(database.db);
  f.policy.services = ['fixture-service', 'homelab-bot'];
  mark(MARKER);
  logs = [];
  duringRead = () => {};
});

const NOTICE = '답에 비밀로 보이는 내용이 섞여 있어 보내지 않았어요. 서버에서 직접 확인해 주세요.';
// 표시명은 40자까지라(src/read.ts) 둘을 섞어도 들어가게 짧게 둔다.
const TOKEN = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0';
const TAILNET = ['fixture-host', 'fixture-net', 'ts', 'net'].join('.');
const MARKER = 'fixture-mrk9';
const SECRETS = { '토큰 꼴': TOKEN, '내부 표식': MARKER, '섞인 글': `값 ${MARKER} ${TOKEN}`, 'tailnet 이름': TAILNET };
const NEEDLES = [TOKEN, MARKER, TAILNET, 'secret_detected', 'internal_marker', 'public_check'];

const BOT = '900000000000000001';
const chat: Scope = { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-chat', parent: null };
let ids = 9000;
const mark = (...internalMarkers: string[]) => { (f.policy as { review?: unknown }).review = { internalMarkers }; };
const say = (text: string): EventInput => ({ id: String(ids++), actor: f.policy.owner, scope: chat, kind: 'message', text: `<@${BOT}> ${text}`, mention: true, botUser: BOT });
// 배포 상태의 답은 템플릿의 표시명을 싣는다. label에 비밀을 심으면 봇의 답에 비밀이 든다.
const reader = (label = '배포 상태') => new ReadAdapter([...SERVICES], TEMPLATES.map(t => t.id === 'homelab-bot-deployment' ? { ...t, label } : t), f.gate,
  { query: async () => { duringRead(); return new TextEncoder().encode(JSON.stringify({ observedAt: f.now(), rows: [{ status: 'healthy' }] })); } }, f.now);
const intake = (label?: string, gate: PolicyGate = f.gate) => new FrontIntake(f.store, gate, reader(label), undefined, (...entry) => { logs.push(entry); });
// 봇이 하려던 답. 말 입구를 거치지 않고 조회기에서 바로 얻는다.
const answerOf = async (label?: string) => {
  const answer = await new PlainLookup(reader(label)).answer(f.policy.owner, chat, PLAIN_LOOKUPS.find(row => row.view === 'deployment')!.target!);
  assert.ok('content' in answer);
  return answer.content;
};
const rows = async () => (await database.db.query<{ key: string; state: string; content: string; services: string[] }>(
  "SELECT idempotency_key AS key,state,payload->>'content' AS content,service_ids AS services FROM outbox ORDER BY created_at")).rows;
const audits = async () => (await database.db.query<{ kind: string }>('SELECT kind FROM audit ORDER BY id')).rows.map(row => row.kind);
// 다시 뜬 봇의 게시자. 메모리를 물려받지 않는다.
const restarted = () => new DiscordPublisher(new Store(database.db, f.now), f.gate, f.rest);
async function drain(publisher = f.publisher) {
  for (let round = 0; round < 4; round++) { await publisher.deliver(); await publisher.reconcile(); f.advance(60_000); }
}
// 게시자가 끝에 붙이는 발송 표식 줄(-# ref:…) 앞이 관리자가 읽는 글이다.
const shown = () => f.rest.messages.map(({ body }) => [body.content.replace(/\n-# ref:[^\n]*$/, ''), body.message_reference?.message_id]);

for (const [name, secret] of Object.entries(SECRETS)) test(`${name}: 비밀이 든 답은 발송함에도 남지 않고 고정 글 하나가 같은 행으로 나간다. 다시 뜨거나 같은 말이 다시 와도 하나다`, async () => {
  assert.ok((await answerOf(secret)).includes(secret), '답에 비밀이 실려야 이 시험이 뜻이 있다');
  const front = intake(secret);
  const question = say('올리브 배포 상태');
  assert.equal((await front.receive(question)).outcome, 'lookup');
  await drain();
  await front.receive(question);
  await drain(restarted());
  assert.deepEqual(shown(), [[NOTICE, question.id]]);
  assert.equal(f.rest.wires.length, 1);
  assert.deepEqual(await rows(), [{ key: `front:${question.id}`, state: 'sent', content: NOTICE, services: [] }]);
  assert.deepEqual(await audits(), []);
  // 같은 말이 두 번 와서 로그도 둘이다. 이벤트 이름 말고는 싣지 않는다.
  assert.deepEqual(logs, [['front_answer_withheld'], ['front_answer_withheld']]);
  for (const needle of NEEDLES) assert.ok(!f.rest.wires[0]!.bytes.includes(needle), needle);
});

test('하는 일과 살아 있는지의 답도 걸리면 같은 고정 글로 바뀐다', async () => {
  mark('제 기록으로는', '올리브와 연결하는');
  const questions = [say('지금 뭐 하고 있어?'), say('살아 있어?')];
  for (const question of questions) await intake().receive(question);
  await drain();
  assert.deepEqual(shown().sort(), questions.map(question => [NOTICE, question.id]));
});

test('조회하는 사이에 정책에 더해진 표식도 본다', async () => {
  mark();
  duringRead = () => { mark(MARKER); };
  const question = say('올리브 배포 상태');
  await intake(MARKER).receive(question);
  await drain();
  assert.deepEqual(shown(), [[NOTICE, question.id]]);
});

test('걸리지 않은 답은 글자까지 그대로 나간다', async () => {
  const expected = await answerOf();
  const question = say('올리브 배포 상태');
  await intake().receive(question);
  assert.deepEqual(await rows(), [{ key: `front:${question.id}`, state: 'pending', content: expected, services: ['homelab-bot'] }]);
  await drain();
  assert.deepEqual(shown(), [[expected, question.id]]);
  assert.deepEqual([await audits(), logs], [[], []]);
});

test('본문은 깨끗하고 발송 식별자만 걸리면 본문 탓이라는 글이 나가지 않는다', async () => {
  for (const identifier of [(id: string) => id, (id: string) => deliveryMarker({ idempotency_key: `front:${id}` } as Delivery).slice(0, 6)]) {
    await database.pg.exec('TRUNCATE outbox,audit RESTART IDENTITY CASCADE');
    const expected = await answerOf();
    const question = say('올리브 배포 상태');
    mark(identifier(question.id));
    await intake().receive(question);
    await drain();
    assert.deepEqual((await rows()).map(row => [row.state, row.content]), [['blocked', expected]]);
    assert.deepEqual(await audits(), ['delivery_public_check_blocked']);
  }
  assert.equal(f.rest.wires.length, 0);
  assert.deepEqual(logs, []);
});

test('넣기 전 검사에서 정책을 읽지 못하면 답을 그대로 넣는다: 깨끗한 답은 나가고 비밀이 든 답은 게시 직전에 막힌다', async () => {
  // 입구의 인가와 조회는 지났고, 답을 만든 뒤에만 읽지 못한다.
  const unreadable = { authorize: (...args: Parameters<PolicyGate['authorize']>) => f.gate.authorize(...args),
    current: async () => { throw new PolicyUnavailable(); } } as unknown as PolicyGate;
  const [clean, dirty] = [say('올리브 배포 상태'), say('올리브 배포 상태')];
  const expected = await answerOf();
  assert.equal((await intake(undefined, unreadable).receive(clean)).outcome, 'lookup');
  await drain();
  assert.equal((await intake(TOKEN, unreadable).receive(dirty)).outcome, 'lookup');
  await drain();
  assert.deepEqual(shown(), [[expected, clean.id]]);
  assert.deepEqual((await rows()).map(row => [row.key, row.state]), [[`front:${clean.id}`, 'sent'], [`front:${dirty.id}`, 'blocked']]);
  assert.deepEqual(logs, []);
});

test('코드에 적힌 고정 글은 넣기 전에 보지 않는다: 관리 요청 거절은 표식과 겹쳐도 그 글 그대로 넣는다', async () => {
  mark('CLI');
  await intake().receive(say('비상 정지 걸어 줘'));
  assert.deepEqual((await rows()).map(row => row.content), [FRONT_TEXT.adminOnly]);
  assert.deepEqual(logs, []);
});
