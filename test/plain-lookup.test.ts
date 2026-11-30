import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { SERVICES, TEMPLATES } from '../src/catalog.js';
import { Denied } from '../src/contracts.js';
import type { EventInput, Scope } from '../src/contracts.js';
import { DiscordProtocol } from '../src/discord-protocol.js';
import type { DiscordApi } from '../src/discord-protocol.js';
import { FRONT_TEXT, FrontIntake } from '../src/front-intake.js';
import { PLAIN_LOOKUPS } from '../src/plain-lookup.js';
import { ReadAdapter } from '../src/read.js';
import type { QueryTemplate } from '../src/read.js';
import { fixture, localDatabase } from './helpers.js';

// O08 F8 모델 없는 조회(AC-05): 한국어 표현 표 → 살아 있는지·배포 상태, 모호하면 고정 안내, 답은 발송 한 길(F6)로.
let database: Awaited<ReturnType<typeof localDatabase>>;
let f: Awaited<ReturnType<typeof fixture>>;
before(async () => { database = await localDatabase(); });
after(async () => { await database.pg.close(); });

const BOT = '900000000000000001';
const GUILD = 'fixture-guild';
const chat: Scope = { kind: 'channel', guild: GUILD, channel: 'fixture-chat', parent: null };
const thread: Scope = { kind: 'thread', guild: GUILD, channel: 'fixture-thread', parent: 'fixture-chat' };
let ids = 8000;
// 정책의 관리자 ID(칸 이름이 Policy 스키마에 정해져 있다).
const admin = () => f.policy.owner;
const say = (text: string, options: Partial<EventInput> = {}): EventInput =>
  ({ id: String(ids++), actor: admin(), scope: chat, kind: 'message', text: `<@${BOT}> ${text}`, mention: true, botUser: BOT, ...options });
const count = async (table: string) => Number((await database.db.query<{ count: string }>(`SELECT count(*) FROM ${table}`)).rows[0]!.count);
const outbox = async () => (await database.db.query<{ payload: { content: string }; service_ids: string[]; state: string }>(
  'SELECT payload,service_ids,state FROM outbox ORDER BY created_at')).rows;

// 실제 카탈로그(SERVICES·TEMPLATES)에 가짜 전송층을 단 조회기. 전송층에 닿은 요청을 센다.
let queries: { datasource: string; namespace: string; query: string }[];
let observation: unknown;
const reader = (templates: readonly QueryTemplate[] = TEMPLATES) => new ReadAdapter([...SERVICES], [...templates], f.gate, { query: async request => {
  queries.push({ datasource: request.datasource, namespace: request.namespace, query: request.query });
  return new TextEncoder().encode(JSON.stringify(observation));
} }, f.now);
beforeEach(async () => {
  await database.pg.exec('TRUNCATE events,conversations,jobs,results,outbox,schedules,denied_actors,controls,audit,incidents RESTART IDENTITY CASCADE');
  f = await fixture(database.db);
  f.policy.services = ['fixture-service', 'homelab-bot'];
  queries = [];
  observation = { observedAt: f.now(), rows: [{ status: 'healthy' }] };
});
// 모델 레인이 돌아도 작업자(모델 실행) 가짜에 닿은 요청이 없고, 작업·사건이 생기지 않았다.
async function noModel() {
  f.advance(60_000);
  await f.runtime.tick();
  assert.equal(f.requests.length, 0);
  assert.equal(await count('events'), 0);
  assert.equal(await count('jobs'), 0);
}

const ALIVE = ['살아 있어?', '살아있어', '올리브 살아 있어?', '올리브 지금 살아 있어?', '너 살아 있니?', '지금 살아 있어요?'];
const DEPLOYMENT = ['올리브 배포 상태', '올리브 배포 상태 알려 줘', '봇 배포 상태 어때?', '너 배포 상태 보여 줘', 'homelab-bot 배포 상태', '올리브의 배포 상태는?'];
const DEPLOYMENT_READ = { datasource: 'kubernetes', namespace: 'app-homelab-bot', query: 'deployment/homelab-bot' };

test('표의 보기는 살아 있는지·배포 상태 둘뿐이고, 배포 상태의 대상은 카탈로그의 허용 템플릿(공개 표시명 "배포 상태")이다', () => {
  assert.deepEqual(PLAIN_LOOKUPS.map(row => [row.view, row.target]),
    [['alive', null], ['deployment', { service: 'homelab-bot', template: 'homelab-bot-deployment' }]]);
  const template = TEMPLATES.find(t => t.id === 'homelab-bot-deployment')!;
  assert.deepEqual([template.service, template.datasource, template.kind, template.label], ['homelab-bot', 'kubernetes', 'status', '배포 상태']);
  assert.ok(SERVICES.some(s => s.id === template.service && s.namespace === template.namespace));
});

test('살아 있는지: 표의 표현마다 현관 자신의 고정 답을 답장으로 달고, 조회·모델 호출은 0번이다', async () => {
  assert.equal(FRONT_TEXT.alive, '살아 있어요. 본체는 아직 연결 전이라 부탁은 받을 수 없어요.');
  const intake = new FrontIntake(f.store, f.gate, reader());
  for (const [index, text] of ALIVE.entries()) {
    const message = say(text);
    assert.deepEqual(await intake.receive(message), { outcome: 'lookup', view: 'alive', request: text, quoted: [] }, text);
    assert.equal(await f.publisher.deliver(), true);
    const sent = f.rest.messages.at(-1)!;
    assert.equal(f.rest.messages.length, index + 1, text);
    // 게시자가 끝에 붙이는 발송 표식 줄(-# ref:…) 앞이 답 전체다.
    assert.equal(sent.body.content.split('\n')[0], FRONT_TEXT.alive, text);
    assert.deepEqual(sent.body.message_reference, { message_id: message.id, fail_if_not_exists: false });
  }
  assert.equal(queries.length, 0);
  await noModel();
});

test('배포 상태: 표의 표현마다 허용된 조회 템플릿 하나를 읽어 요약(출처는 공개 표시명)을 달고, 모델 호출은 0번이다', async () => {
  const intake = new FrontIntake(f.store, f.gate, reader());
  for (const [index, text] of DEPLOYMENT.entries()) {
    const message = say(text);
    assert.deepEqual(await intake.receive(message), { outcome: 'lookup', view: 'deployment', request: text, quoted: [] }, text);
    assert.deepEqual(queries.at(-1), DEPLOYMENT_READ, text);
    assert.equal(queries.length, index + 1, text);
    assert.equal(await f.publisher.deliver(), true);
    const content = f.rest.messages.at(-1)!.body.content;
    assert.ok(content.startsWith('대상: homelab-bot\n출처: 배포 상태\n'), content);
    assert.match(content, /\n사실: .*상태: healthy/);
    assert.ok(!content.includes('homelab-bot-deployment'), '템플릿 ID는 싣지 않는다');
  }
  // 발송 때 서비스 권한을 다시 보도록 서비스를 묶어 둔다.
  assert.ok((await outbox()).every(row => row.service_ids.length === 1 && row.service_ids[0] === 'homelab-bot'));
  await noModel();
});

test('모호한 말·표 밖 대상·진행 중 작업·인용 속 표현은 지금의 고정 안내로 가고, 조회·모델 호출은 0번이다', async () => {
  const intake = new FrontIntake(f.store, f.gate, reader());
  const texts = ['배포 상태', '배포 상태 알려 줘', 'adguard 배포 상태 알려 줘', '서버 살아 있어?', 'adguard 살아 있어?',
    '진행 중인 작업 알려 줘', '지금 하는 일 있어?', '올리브 배포 상태 알려 주고 재시작해 줘', '왜 배포가 실패했어?',
    '살아 있어? 배포도 해 줘', '올리브 배포 상태 1시간치 보여 줘', '> 살아 있어?\n이 글 무슨 뜻이야?', '> 올리브 배포 상태'];
  for (const text of texts) assert.equal((await intake.receive(say(text))).outcome, 'unavailable', text);
  assert.deepEqual((await outbox()).map(row => row.payload.content), texts.map(() => FRONT_TEXT.unavailable));
  // 관리 요청이 조회 표보다 먼저다.
  assert.equal((await intake.receive(say('비상 정지 풀어 줘'))).outcome, 'admin_refused');
  assert.equal(queries.length, 0);
  await noModel();
});

test('권한: 조회 표현도 말 입구 검사(관리자·서버·채널·대화 소유자, bot·webhook·전달 제외)를 지난 글에만 답한다', async () => {
  const intake = new FrontIntake(f.store, f.gate, reader());
  for (const text of ['살아 있어?', '올리브 배포 상태']) {
    await assert.rejects(intake.receive(say(text, { actor: 'fixture-intruder' })), Denied);
    await assert.rejects(intake.receive(say(text, { scope: { ...chat, guild: 'fixture-other-guild' } })), Denied);
    await assert.rejects(intake.receive(say(text, { scope: { ...chat, channel: 'fixture-elsewhere' } })), Denied);
    await assert.rejects(intake.receive(say(text, { scope: { kind: 'dm', guild: null, channel: 'fixture-dm', parent: null } })), Denied);
    assert.deepEqual(await intake.receive(say(text, { bot: true })), { outcome: 'ignored' });
    assert.deepEqual(await intake.receive(say(text, { webhook: true })), { outcome: 'ignored' });
    assert.deepEqual(await intake.receive(say(text, { mention: false, text })), { outcome: 'ignored' });
  }
  // 다른 사람이 맡긴 대화 스레드.
  await f.store.save({ id: '5001', actor: 'fixture-other', scope: thread, kind: 'message', text: '옛 글', mention: true }, f.policy.revision, true);
  await assert.rejects(intake.receive(say('올리브 배포 상태', { scope: thread })), Denied);
  await database.pg.exec('TRUNCATE events,conversations RESTART IDENTITY CASCADE');
  // 철회된 관리자.
  await database.db.query('INSERT INTO denied_actors(actor_id,created_at) VALUES ($1,$2)', [admin(), f.now()]);
  await assert.rejects(intake.receive(say('올리브 배포 상태')), Denied);
  await database.pg.exec('TRUNCATE denied_actors');
  // 전달 글은 관리자가 멘션해 보내도 입구에 닿지 않는다.
  const channels: Record<string, Record<string, unknown>> = { 'fixture-chat': { id: 'fixture-chat', type: 0, guild_id: GUILD } };
  const api: DiscordApi = { async request(method, path) {
    const id = /^\/channels\/([^/]+)$/.exec(path)?.[1];
    if (method === 'GET' && id && channels[id]) return channels[id];
    throw new Error(`unexpected ${method} ${path}`);
  } };
  const protocol = new DiscordProtocol(api, BOT, f.now);
  await protocol.gateway('MESSAGE_CREATE', { id: '7201', type: 0, channel_id: 'fixture-chat', guild_id: GUILD, author: { id: admin() },
    content: `<@${BOT}> 올리브 배포 상태`, mentions: [{ id: BOT }], message_reference: { type: 1, message_id: '6001', channel_id: 'fixture-chat' },
    message_snapshots: [{ message: { type: 0, content: `<@${BOT}> 올리브 배포 상태` } }] }, intake);
  assert.equal(queries.length, 0);
  assert.equal(await count('outbox'), 0);
  // 정책이 이 서비스를 열지 않으면 조회하지 않고(조회기가 거부) 고정 안내로 답한다.
  f.policy.services = ['fixture-service'];
  assert.equal((await intake.receive(say('올리브 배포 상태'))).outcome, 'lookup');
  assert.deepEqual((await outbox()).map(row => row.payload.content), [FRONT_TEXT.unavailable]);
  assert.equal(queries.length, 0);
  await noModel();
});

test('발송 때 서비스 권한을 다시 본다: 답을 쌓은 뒤 정책에서 서비스가 빠지면 나가지 않는다', async () => {
  const intake = new FrontIntake(f.store, f.gate, reader());
  await intake.receive(say('올리브 배포 상태'));
  f.policy.services = ['fixture-service'];
  await f.publisher.deliver();
  assert.equal(f.rest.wires.length, 0);
  assert.deepEqual((await outbox()).map(row => row.state), ['blocked']);
});

const TOKEN = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const UUID = '3f2a9c1e-7b4d-4e8a-9c2f-1d5e6a7b8c9d';
const MARKER = 'fixture-internal-marker-f8';

test('가짜 비밀: 조회 결과 행에 심은 토큰 꼴·내부 UUID·내부 표식은 나가는 바이트에 남지 않는다', async () => {
  (f.policy as { review?: unknown }).review = { internalMarkers: [MARKER] };
  observation = { observedAt: f.now(), rows: [{ status: 'degraded', value: 1, text: `${TOKEN} ${UUID} ${MARKER}` }] };
  const intake = new FrontIntake(f.store, f.gate, reader());
  await intake.receive(say('올리브 배포 상태'));
  assert.equal(await f.publisher.deliver(), true);
  assert.equal(f.rest.wires.length, 1);
  const bytes = f.rest.wires[0]!.bytes;
  for (const secret of [TOKEN, UUID, MARKER, 'homelab-bot-deployment', 'deployment/homelab-bot']) assert.ok(!bytes.includes(secret), secret);
  assert.ok(bytes.includes('출처: 배포 상태'));
  assert.ok(bytes.includes('상태: degraded'));
});

test('가짜 비밀: 요약에 실린 값(표시명)이 비밀 꼴·내부 표식이면 공통 공개 검사가 발송 직전에 막는다', async () => {
  (f.policy as { review?: unknown }).review = { internalMarkers: [MARKER] };
  for (const label of [TOKEN, MARKER, `배포 ${MARKER}`]) {
    await database.pg.exec('TRUNCATE outbox,audit RESTART IDENTITY CASCADE');
    f.rest.wires.length = 0;
    const tainted = TEMPLATES.map(t => t.id === 'homelab-bot-deployment' ? { ...t, label } : t);
    const intake = new FrontIntake(f.store, f.gate, reader(tainted));
    assert.equal((await intake.receive(say('올리브 배포 상태'))).outcome, 'lookup');
    assert.equal(await f.publisher.deliver(), true);
    assert.equal(f.rest.wires.length, 0, label);
    assert.deepEqual((await outbox()).map(row => row.state), ['blocked'], label);
    assert.equal(Number((await database.db.query<{ count: string }>("SELECT count(*) FROM audit WHERE kind='delivery_public_check_blocked'")).rows[0]!.count), 1, label);
  }
});

test('같은 메시지가 다시 와도(Gateway 재전송) 답은 하나다', async () => {
  const intake = new FrontIntake(f.store, f.gate, reader());
  const message = say('올리브 배포 상태');
  await intake.receive(message);
  await intake.receive(message);
  assert.equal(await count('outbox'), 1);
});
