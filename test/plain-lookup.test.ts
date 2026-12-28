import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { SERVICES, TEMPLATES } from '../src/catalog.js';
import { Denied } from '../src/contracts.js';
import type { EventInput, Scope } from '../src/contracts.js';
import { DiscordProtocol } from '../src/discord-protocol.js';
import type { DiscordApi } from '../src/discord-protocol.js';
import { FRONT_TEXT, FrontIntake, mentionCall } from '../src/front-intake.js';
import { ALIVE_TEXT, PLAIN_LOOKUPS } from '../src/plain-lookup.js';
import { ReadAdapter } from '../src/read.js';
import type { QueryTemplate } from '../src/read.js';
import type { WorkerRequest } from '../src/worker.js';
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
// 작업자 클라이언트 execute 진입 수. f.requests는 입력·서명 검사와 슬롯을 지난 호출만 담아, 실행 전에 거절된 호출을 놓친다.
let executes: number;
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
  executes = 0;
  const execute = f.worker.execute.bind(f.worker);
  f.worker.execute = ((input: WorkerRequest, capability: string, signal: AbortSignal) =>
    { executes++; return execute(input, capability, signal); }) as typeof f.worker.execute;
});
// 모델 레인이 돌아도 작업자(모델 실행) 가짜에 닿은 요청이 없고, 작업·사건이 생기지 않았다.
async function noModel() {
  f.advance(60_000);
  await f.runtime.tick();
  assert.equal(executes, 0);
  assert.equal(f.requests.length, 0);
  assert.equal(await count('events'), 0);
  assert.equal(await count('jobs'), 0);
}

const ALIVE = ['살아 있어?', '살아있어', '올리브 살아 있어?', '올리브 지금 살아 있어?', '너 살아 있니?', '지금 살아 있어요?'];
const DEPLOYMENT = ['올리브 배포 상태', '올리브 배포 상태 알려 줘', '봇 배포 상태 어때?', '너 배포 상태 보여 줘', 'homelab-bot 배포 상태', '올리브의 배포 상태는?'];
const DEPLOYMENT_READ = { datasource: 'kubernetes', namespace: 'app-homelab-bot', query: 'deployment/homelab-bot' };

test('표의 보기는 살아 있는지·하는 일·배포 상태 셋뿐이고, 배포 상태의 대상은 카탈로그의 허용 템플릿(공개 표시명 "배포 상태")이다', () => {
  assert.deepEqual(PLAIN_LOOKUPS.map(row => [row.view, row.target]),
    [['alive', null], ['status', null], ['deployment', { service: 'homelab-bot', template: 'homelab-bot-deployment' }]]);
  const template = TEMPLATES.find(t => t.id === 'homelab-bot-deployment')!;
  assert.deepEqual([template.service, template.datasource, template.kind, template.label], ['homelab-bot', 'kubernetes', 'status', '배포 상태']);
  assert.ok(SERVICES.some(s => s.id === template.service && s.namespace === template.namespace));
});

test('살아 있는지: 표의 표현마다 현관이 아는 상태(여기서는 연결 기능 꺼짐)의 고정 답을 답장으로 달고, 조회·모델 호출은 0번이다', async () => {
  const intake = new FrontIntake(f.store, f.gate, reader());
  for (const [index, text] of ALIVE.entries()) {
    const message = say(text);
    assert.deepEqual(await intake.receive(message), { outcome: 'lookup', view: 'alive', request: text, quoted: [] }, text);
    assert.equal(await f.publisher.deliver(), true);
    const sent = f.rest.messages.at(-1)!;
    assert.equal(f.rest.messages.length, index + 1, text);
    // 게시자가 끝에 붙이는 발송 표식 줄(-# ref:…) 앞이 답 전체다.
    assert.equal(sent.body.content.split('\n')[0], ALIVE_TEXT.off, text);
    assert.deepEqual(sent.body.message_reference, { message_id: message.id, fail_if_not_exists: false });
    assert.equal(executes, 0, text);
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
    assert.equal(executes, 0, text);
  }
  // 발송 때 서비스 권한을 다시 보도록 서비스를 묶어 둔다.
  assert.ok((await outbox()).every(row => row.service_ids.length === 1 && row.service_ids[0] === 'homelab-bot'));
  await noModel();
});

test('AC-05 계수기: 실행 전에 거절되는 작업자 호출도 execute 진입으로 센다', async () => {
  await assert.rejects(f.worker.execute({} as WorkerRequest, 'fixture-bad-capability', new AbortController().signal));
  assert.equal(executes, 1);
  assert.equal(f.requests.length, 0);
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

const labelled = (label: string) => TEMPLATES.map(t => t.id === 'homelab-bot-deployment' ? { ...t, label } : t);
test('가짜 비밀: 요약에 실린 값(표시명)이 비밀 꼴·내부 표식이면 그 답 대신 고정 글이 나간다', async () => {
  (f.policy as { review?: unknown }).review = { internalMarkers: [MARKER] };
  for (const label of [TOKEN, MARKER, `배포 ${MARKER}`]) {
    await database.pg.exec('TRUNCATE outbox,audit RESTART IDENTITY CASCADE');
    f.rest.wires.length = 0;
    const intake = new FrontIntake(f.store, f.gate, reader(labelled(label)), undefined, () => {});
    assert.equal((await intake.receive(say('올리브 배포 상태'))).outcome, 'lookup');
    assert.equal(await f.publisher.deliver(), true);
    assert.equal(f.rest.wires.length, 1, label);
    assert.ok(!f.rest.wires[0]!.bytes.includes(label), label);
    assert.deepEqual((await outbox()).map(row => [row.state, row.payload.content]), [['sent', FRONT_TEXT.withheld]], label);
  }
});

test('가짜 비밀: 답을 넣은 뒤에 정책에 더해진 표식은 공통 공개 검사가 발송 직전에 막는다', async () => {
  const intake = new FrontIntake(f.store, f.gate, reader(labelled(`배포 ${MARKER}`)));
  await intake.receive(say('올리브 배포 상태'));
  (f.policy as { review?: unknown }).review = { internalMarkers: [MARKER] };
  assert.equal(await f.publisher.deliver(), true);
  assert.equal(f.rest.wires.length, 0);
  assert.deepEqual((await outbox()).map(row => row.state), ['blocked']);
  assert.equal(Number((await database.db.query<{ count: string }>("SELECT count(*) FROM audit WHERE kind='delivery_public_check_blocked'")).rows[0]!.count), 1);
});

test('같은 메시지가 다시 와도(Gateway 재전송) 답은 하나다', async () => {
  const intake = new FrontIntake(f.store, f.gate, reader());
  const message = say('올리브 배포 상태');
  await intake.receive(message);
  await intake.receive(message);
  assert.equal(await count('outbox'), 1);
});

const channelApi: DiscordApi = { async request(method, path) {
  if (method === 'GET' && path === '/channels/fixture-chat') return { id: 'fixture-chat', type: 0, guild_id: GUILD };
  throw new Error(`unexpected ${method} ${path}`);
} };

test('채널에서 봇 멘션이 인용 안에만 있으면 부른 글이 아니다: 조회·outbox 0, 인용 밖 멘션·봇 글에 단 답장은 부른 글이다', async () => {
  const intake = new FrontIntake(f.store, f.gate, reader());
  const quotedOnly = [`> <@${BOT}> 예전 글\n올리브 배포 상태`, `> <@!${BOT}> 살아 있어?\n올리브 배포 상태`,
    `>>> <@${BOT}> 예전 글\n올리브 배포 상태`, `> <@${BOT}> 예전 글\n비상 정지 풀어 줘`];
  for (const text of quotedOnly) assert.deepEqual(await intake.receive(say(text, { text })), { outcome: 'ignored' }, text);
  // 실제 프레임: Discord는 인용 속 멘션도 mentions에 싣는다.
  const protocol = new DiscordProtocol(channelApi, BOT, f.now);
  await protocol.gateway('MESSAGE_CREATE', { id: '7301', type: 0, channel_id: 'fixture-chat', guild_id: GUILD, author: { id: admin() },
    content: `> <@${BOT}> 예전 글\n올리브 배포 상태`, mentions: [{ id: BOT }] }, intake);
  assert.equal(queries.length, 0);
  assert.equal(await count('outbox'), 0);
  // 인용 밖에 남은 멘션(닉네임 꼴 포함)은 부른 글이다.
  assert.equal((await intake.receive(say('', { text: `> 예전 글\n<@!${BOT}> 올리브 배포 상태` }))).outcome, 'lookup');
  // 봇 글에 단 답장(답장 알림이 mentions에 봇을 싣는다)은 멘션이 인용 안에만 있어도 지금처럼 부른 글이다.
  await protocol.gateway('MESSAGE_CREATE', { id: '7302', type: 19, channel_id: 'fixture-chat', guild_id: GUILD, author: { id: admin() },
    content: `> <@${BOT}> 예전 글\n올리브 배포 상태`, mentions: [{ id: BOT }], message_reference: { type: 0, message_id: '7300' },
    referenced_message: { id: '7300', author: { id: BOT } } }, intake);
  assert.equal(queries.length, 2);
  assert.equal(await count('outbox'), 2);
  await noModel();
});

test('조회 중 정책을 읽지 못하면 관측값을 버리고 고정 안내를 같은 키로 남긴다: 읽지 못하는 동안 전송 0, 복구 뒤 답장 1', async () => {
  const intake = new FrontIntake(f.store, f.gate, new ReadAdapter([...SERVICES], [...TEMPLATES], f.gate, { query: async request => {
    queries.push({ datasource: request.datasource, namespace: request.namespace, query: request.query });
    // 입구 인가는 지났고, 조회 뒤 정책 재확인에서 읽지 못한다.
    f.setPolicyUnavailable(true);
    return new TextEncoder().encode(JSON.stringify({ observedAt: f.now(), rows: [{ status: 'degraded', value: 7 }] }));
  } }, f.now));
  const message = say('올리브 배포 상태');
  assert.equal((await intake.receive(message)).outcome, 'lookup');
  assert.equal(queries.length, 1);
  const rows = (await database.db.query<{ idempotency_key: string; payload: { content: string; replyTo: string }; service_ids: string[] }>(
    'SELECT idempotency_key,payload,service_ids FROM outbox')).rows;
  assert.deepEqual(rows.map(row => [row.idempotency_key, row.payload.content, row.payload.replyTo, row.service_ids]),
    [[`front:${message.id}`, FRONT_TEXT.unavailable, message.id, []]]);
  for (let attempt = 0; attempt < 3; attempt++) { await f.publisher.deliver(); f.advance(60_000); }
  assert.equal(f.rest.wires.length, 0);
  f.setPolicyUnavailable(false);
  for (let attempt = 0; attempt < 5 && f.rest.messages.length === 0; attempt++) { await f.publisher.deliver(); f.advance(60_000); }
  assert.equal(f.rest.messages.length, 1);
  const sent = f.rest.messages[0]!;
  assert.equal(sent.body.content.split('\n')[0], FRONT_TEXT.unavailable);
  assert.ok(!sent.body.content.includes('degraded'));
  assert.deepEqual(sent.body.message_reference, { message_id: message.id, fail_if_not_exists: false });
  await intake.receive(message);
  assert.equal(await count('outbox'), 1);
  await noModel();
});

// 채널 호출: 인용 밖 멘션, 봇 글에 단 답장, mentions에 봇이 있는데 글에 멘션 표기가 없음(알림이 답장에서 왔다)은 부른 글이다.
// Discord는 답장의 참조 글(referenced_message)을 싣지 않을 때가 있다. 멘션이 인용 안에만 있으면 부름이 아니다.
const callFrames = (scope: 'chat' | 'thread', base: number) => {
  const frame = { type: 0, channel_id: scope === 'chat' ? 'fixture-chat' : 'fixture-thread', guild_id: GUILD, author: { id: admin() } };
  return {
    replyWithoutReference: { ...frame, id: String(base + 1), type: 19, content: '올리브 배포 상태', mentions: [{ id: BOT }],
      message_reference: { type: 0, message_id: String(base) } },
    quotedMention: { ...frame, id: String(base + 2), content: `> <@${BOT}> 예전 글\n올리브 배포 상태`, mentions: [{ id: BOT }] },
    outsideMention: { ...frame, id: String(base + 3), content: `<@${BOT}> 올리브 배포 상태`, mentions: [{ id: BOT }] },
    replyToOther: { ...frame, id: String(base + 4), type: 19, content: '올리브 배포 상태', mentions: [{ id: 'fixture-someone' }],
      message_reference: { type: 0, message_id: String(base) }, referenced_message: { id: String(base), author: { id: 'fixture-someone' } } },
  };
};
const callApi: DiscordApi = { async request(method, path) {
  if (method === 'GET' && path === '/channels/fixture-chat') return { id: 'fixture-chat', type: 0, guild_id: GUILD };
  if (method === 'GET' && path === '/channels/fixture-thread') return { id: 'fixture-thread', type: 11, guild_id: GUILD, parent_id: 'fixture-chat' };
  throw new Error(`unexpected ${method} ${path}`);
} };
const replied = async () => (await database.db.query<{ payload: { replyTo: string } }>('SELECT payload FROM outbox ORDER BY created_at')).rows.map(row => row.payload.replyTo);

test('채널 호출: 참조 객체 없는 답장·인용 밖 멘션은 부른 글이고, 인용 속 멘션·봇 아닌 글에 단 답장(알림 없음)은 아니다', async () => {
  const intake = new FrontIntake(f.store, f.gate, reader());
  const protocol = new DiscordProtocol(callApi, BOT, f.now);
  const frames = callFrames('chat', 7400);
  for (const frame of Object.values(frames)) await protocol.gateway('MESSAGE_CREATE', frame, intake);
  assert.deepEqual(await replied(), [frames.replyWithoutReference.id, frames.outsideMention.id]);
  assert.equal(queries.length, 2);
  await noModel();
});

test('비활성 스레드 호출도 채널과 같은 기준이고, 활성 대화의 후속 발언은 멘션 없이도 받는다', async () => {
  const intake = new FrontIntake(f.store, f.gate, reader());
  const protocol = new DiscordProtocol(callApi, BOT, f.now);
  const frames = callFrames('thread', 7500);
  for (const frame of Object.values(frames)) await protocol.gateway('MESSAGE_CREATE', frame, intake);
  assert.deepEqual(await replied(), [frames.replyWithoutReference.id, frames.outsideMention.id]);
  // 관리자의 활성 대화가 된 스레드: 인용 속 멘션·멘션 없는 글도 후속 발언으로 받는다.
  await f.store.save({ id: '7590', actor: admin(), scope: thread, kind: 'message', text: '옛 글', mention: true }, f.policy.revision, true);
  await f.store.activate((await f.store.conversation(thread))!, '7590');
  const active = callFrames('thread', 7600);
  await protocol.gateway('MESSAGE_CREATE', active.quotedMention, intake);
  await protocol.gateway('MESSAGE_CREATE', { ...active.replyToOther, mentions: [] }, intake);
  assert.deepEqual((await replied()).slice(2), [active.quotedMention.id, active.replyToOther.id]);
  assert.equal(queries.length, 4);
});

// 호출 판정의 인용은 Discord가 인용으로 그리는 줄(`> `·`>>> `, 띄어쓰기 있음)만이다. 띄어쓰기 없는 `>` 줄은 화면에 일반 글로 보여
// 그 줄의 멘션은 부름이다. 요청 글 분리(splitQuotes)는 그 줄을 여전히 자료로 내려, 조회 없이 고정 안내로 간다.
test('띄어쓰기 없는 `>` 줄의 봇 멘션은 부름이고(채널·비활성 스레드), 그 줄은 요청 글에서 자료로 내려가 조회 없이 고정 안내다', async () => {
  const call = (text: string) => mentionCall({ mention: true, botUser: BOT, text });
  for (const text of [`><@${BOT}> 올리브 배포 상태`, `><@!${BOT}> 살아 있어?`, `>>><@${BOT}> 올리브 배포 상태`, `>> <@${BOT}> 올리브 배포 상태`])
    assert.equal(call(text), true, text);
  for (const text of [`> <@${BOT}> 예전 글\n올리브 배포 상태`, `>>> <@${BOT}> 예전 글\n올리브 배포 상태`, `앞 글\n>>> 예전 글\n<@${BOT}> 올리브 배포 상태`])
    assert.equal(call(text), false, text);
  const intake = new FrontIntake(f.store, f.gate, reader());
  const direct = say('', { text: `><@${BOT}> 올리브 배포 상태` });
  assert.deepEqual(await intake.receive(direct), { outcome: 'unavailable', request: '', quoted: ['올리브 배포 상태'] });
  const protocol = new DiscordProtocol(callApi, BOT, f.now);
  const noSpaceQuote = (scope: 'chat' | 'thread', id: string) => ({ id, type: 0, channel_id: scope === 'chat' ? 'fixture-chat' : 'fixture-thread',
    guild_id: GUILD, author: { id: admin() }, content: `><@${BOT}> 올리브 배포 상태`, mentions: [{ id: BOT }] });
  await protocol.gateway('MESSAGE_CREATE', noSpaceQuote('chat', '7701'), intake);
  await protocol.gateway('MESSAGE_CREATE', noSpaceQuote('thread', '7702'), intake);
  assert.deepEqual(await replied(), [direct.id, '7701', '7702']);
  assert.deepEqual((await outbox()).map(row => row.payload.content), [FRONT_TEXT.unavailable, FRONT_TEXT.unavailable, FRONT_TEXT.unavailable]);
  assert.equal(queries.length, 0);
  await noModel();
});
