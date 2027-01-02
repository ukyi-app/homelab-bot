import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { inspect } from 'node:util';
import { PGlite } from '@electric-sql/pglite';
import { z } from 'zod';
import { ConfigError, loadPublisherConfig } from '../src/config.js';
import { Denied, DiscordRejected, DiscordUnauthorized, RateLimited } from '../src/contracts.js';
import { MIGRATIONS, migrate, migrationVersion } from '../src/database.js';
import type { Database } from '../src/database.js';
import { DiscordPublisher } from '../src/discord.js';
import { BUTTONS, DiscordProtocol } from '../src/discord-protocol.js';
import type { DiscordApi } from '../src/discord-protocol.js';
import { authorizePress, FRONT_BUTTONS, FrontButtons, outboxButton, parseFrontButton, PRESS_ANSWER_MS, PressUnanswered, THANKS_ROW } from '../src/front-buttons.js';
import type { ButtonPort, ButtonPress, Drawn, FrontButton, FrontButtonPorts } from '../src/front-buttons.js';
import { inputByMessage, insertInput } from '../src/front-input-jobs.js';
import { ALIVE_TEXT } from '../src/plain-lookup.js';
import type { Delivery, OutboxButton } from '../src/store.js';
import { fixture, localDatabase, thread, wireBody } from './helpers.js';
import { boot, CHAT, GUILD, NOTIFY, OWNER, publisherConfig, Trace, waitFor } from './t20-harness.js';

// 의견 버튼과 지우기 확인 버튼의 바탕. 누름을 처리하는 쪽은 가짜다. 문장과 번호와 토큰은 꾸며 낸 값이다.
const BOT = '900000000000000001';
const JOB = '00000000-0000-4000-8000-0000000000b1';
const TOKEN = 'Fixture-Interaction-Token_0123456789';
const BOTH = { feedback: true, erase: true };
const pressed = (customId: string, over: Record<string, unknown> = {}) => ({ id: '9100', token: TOKEN, type: 3, channel_id: CHAT, guild_id: GUILD,
  member: { user: { id: OWNER } }, message: { id: '5100' }, data: { custom_id: customId, component_type: 2 }, ...over });

let database: Awaited<ReturnType<typeof localDatabase>>;
before(async () => { database = await localDatabase(); });
after(async () => { await database.pg.close(); });
beforeEach(async () => { await database.pg.exec('TRUNCATE events,conversations,jobs,results,outbox,schedules,denied_actors,controls,audit,incidents RESTART IDENTITY CASCADE'); });

// 부른 누름을 모으고 정한 답을 준다.
function port(draw: (press: ButtonPress) => Promise<Drawn> = async () => ({ kind: 'buttons', rows: [THANKS_ROW] })) {
  const presses: ButtonPress[] = [];
  const own: ButtonPort = { press: async press => { presses.push(press); return draw(press); }, idle: async () => {} };
  return { ...own, presses };
}
// 모든 표의 모든 행을 글로 떠낸다.
async function dump(db: Database): Promise<string> {
  const tables = (await db.query<{ name: string }>("SELECT quote_ident(tablename) AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1")).rows;
  const rows: string[] = [];
  for (const { name } of tables) rows.push(name, ...(await db.query<{ row: string }>(`SELECT t::text AS row FROM ${name} t ORDER BY 1`)).rows.map(r => r.row));
  return rows.join('\n');
}

// ---- 표와 이름

test('이름: 네 버튼만 그 스위치가 켜졌을 때 읽고, 만든 이름이 그대로 읽히며, 꼴이 틀린 대상과 옛 버튼의 이름은 모두 모른다', () => {
  const all: FrontButton[] = [{ kind: 'good', jobId: JOB }, { kind: 'bad', jobId: JOB }, { kind: 'erase', jobId: JOB, seq: 1 }, { kind: 'keep', jobId: JOB, seq: 99 }];
  const ids = [`olive-good:${JOB}`, `olive-bad:${JOB}`, `olive-erase:${JOB}.1`, `olive-keep:${JOB}.99`];
  assert.deepEqual(all.map(outboxButton), [{ id: ids[0], label: '도움됐어', style: 'secondary' }, { id: ids[1], label: '아쉬웠어', style: 'secondary' },
    { id: ids[2], label: '지워줘', style: 'primary' }, { id: ids[3], label: '그냥 둘래', style: 'secondary' }]);
  assert.deepEqual(ids.map(id => parseFrontButton(id, BOTH)), all);
  assert.deepEqual(ids.map(id => parseFrontButton(id, { feedback: true, erase: false })), [all[0], all[1], undefined, undefined]);
  assert.deepEqual(ids.map(id => parseFrontButton(id, { feedback: false, erase: true })), [undefined, undefined, all[2], all[3]]);
  assert.deepEqual(ids.map(id => parseFrontButton(id, { feedback: false, erase: false })), Array(4).fill(undefined));
  for (const id of ['', 'olive-good', 'olive-good:', `olive-good:${JOB}.1`, `olive-good:${JOB}:1`, `olive-good:${JOB.toUpperCase()}`, `olive-good:${JOB}\n`, ` olive-good:${JOB}`, `good:${JOB}`, `toString:${JOB}`,
    `olive-erase:${JOB}`, `olive-erase:${JOB}.0`, `olive-erase:${JOB}.01`, `olive-erase:${JOB}.100`, `olive-erase:${JOB}.-1`, `olive-erase:${JOB}.1.1`, `olive-keep:${JOB}.1 `, 'olive-done']) {
    assert.equal(parseFrontButton(id, BOTH), undefined, JSON.stringify(id));
  }
  const old = BUTTONS.map(button => button.name);
  assert.equal(old.length, 11);
  for (const name of old) for (const id of [name, `${name}:${JOB}`, `${name}:${JOB}.1`, `${name}:${JOB}:1`]) assert.equal(parseFrontButton(id, BOTH), undefined, id);
});

// ---- 누름의 해석과 응답

function wire(answer: () => unknown = () => undefined) {
  const requests: { method: string; path: string; bytes: string; options: unknown }[] = [];
  const api: DiscordApi = { async request(method, path, body, options) {
    requests.push({ method, path, bytes: JSON.stringify(wireBody(body)), options });
    return answer();
  } };
  return { api, requests };
}
// 다른 길(메시지 전송)은 부르면 실패한다. 누름의 응답은 제 전송으로만 나가야 한다.
const closed: DiscordApi = { request: async () => assert.fail('누름이 다른 전송을 썼다') };
const inbox = { receive: async () => assert.fail('누름이 말 입구에 닿았다') };
function protocol(ports: FrontButtonPorts, answer?: () => unknown, now: () => number = () => 1000) {
  const out = wire(answer);
  return { ...out, gateway: (raw: unknown) => new DiscordProtocol(closed, BOT, now, undefined, undefined, { desk: new FrontButtons(ports), api: out.api }).gateway('INTERACTION_CREATE', raw, inbox) };
}

test('꺼진 봇: 네 버튼의 누름도 어느 칸도 읽지 않고 닫는다', async () => {
  const reads: unknown[] = [];
  const raw = new Proxy(pressed(`olive-good:${JOB}`), { get: (target, key) => { reads.push(key); return Reflect.get(target, key); }, has: (_, key) => { reads.push(key); return true; },
    ownKeys: target => { reads.push('keys'); return Reflect.ownKeys(target); } });
  await assert.rejects(new DiscordProtocol(closed, BOT).gateway('INTERACTION_CREATE', raw, inbox), Denied);
  assert.deepEqual(reads, []);
});

test('켠 봇: 모르는 이름, 옛 버튼의 이름, 꺼진 스위치의 이름, 명령, 꼴이 틀린 누름은 토큰을 읽지 않거나 처리하지 않고 닫으며 응답이 없다', async () => {
  const feedback = port(), erase = port();
  const h = protocol({ feedback });
  const unread = (customId: string, over: Record<string, unknown> = {}) => Object.defineProperty(pressed(customId, over), 'token', { enumerable: true, get: () => assert.fail(`토큰을 읽었다: ${customId}`) });
  for (const name of ['unknown', 'olive-done', ...BUTTONS.map(button => button.name)]) for (const id of [name, `${name}:${JOB}`]) await assert.rejects(h.gateway(unread(id)), Denied, id);
  await assert.rejects(h.gateway(unread(`olive-erase:${JOB}.1`)), Denied);
  await assert.rejects(protocol({ erase }).gateway(unread(`olive-good:${JOB}`)), Denied);
  await assert.rejects(h.gateway(unread(`olive-good:${JOB}`, { type: 2 })), Denied);
  for (const over of [{ token: undefined }, { id: 1 }, { channel_id: undefined }, { member: undefined }, { message: undefined }, { message: {} }, { data: {} }]) {
    await assert.rejects(h.gateway(pressed(`olive-good:${JOB}`, over)), Denied, JSON.stringify(over));
  }
  for (const raw of [null, undefined, 'x', []]) await assert.rejects(h.gateway(raw), Denied);
  assert.deepEqual([feedback.presses, erase.presses, h.requests], [[], [], []]);
});

test('누름은 제 스위치의 쪽에만 가고, 응답은 누른 글만 다시 그린다: 버튼만 바꿀 때 본문 칸이 없고, 본문을 바꿀 때 아무도 부르지 않는다', async () => {
  const feedback = port(), erase = port(async () => ({ kind: 'message', content: '고쳐 쓴 확인 글', rows: [] }));
  const h = protocol({ feedback, erase });
  await h.gateway(pressed(`olive-bad:${JOB}`));
  await h.gateway(pressed(`olive-erase:${JOB}.7`, { guild_id: undefined, member: undefined, user: { id: 'fixture-dm-user' } }));
  assert.deepEqual(feedback.presses, [{ id: '9100', token: TOKEN, actorId: OWNER, channelId: CHAT, guildId: GUILD, messageId: '5100', button: { kind: 'bad', jobId: JOB }, receivedAt: 1000 }]);
  assert.deepEqual(erase.presses, [{ id: '9100', token: TOKEN, actorId: 'fixture-dm-user', channelId: CHAT, guildId: null, messageId: '5100', button: { kind: 'erase', jobId: JOB, seq: 7 }, receivedAt: 1000 }]);
  const to = { method: 'POST', path: `/interactions/9100/${TOKEN}/callback`, options: { expiresAt: 1000 + PRESS_ANSWER_MS } };
  assert.deepEqual(h.requests, [
    { ...to, bytes: '{"type":7,"data":{"components":[{"type":1,"components":[{"type":2,"style":2,"label":"고마워요","custom_id":"olive-done","disabled":true}]}]}}' },
    { ...to, bytes: '{"type":7,"data":{"content":"고쳐 쓴 확인 글","allowed_mentions":{"parse":[]},"components":[]}}' }]);
});

test('응답의 기한은 받은 때부터 2,500ms다: 1ms 남으면 보내고, 다 지나면 보내지 않고 까닭만 알린다', async () => {
  assert.equal(PRESS_ANSWER_MS, 2500);
  for (const [spent, sent] of [[2499, 1], [2500, 0]] as const) {
    let time = 1000;
    const h = protocol({ feedback: port(async () => { time += spent; return { kind: 'buttons', rows: [] }; }) }, undefined, () => time);
    const result = h.gateway(pressed(`olive-good:${JOB}`));
    if (sent) await result; else await assert.rejects(result, (error: unknown) => error instanceof PressUnanswered && error.reason === 'expired');
    assert.equal(h.requests.length, sent, String(spent));
  }
});

test('응답이 실패하면 다시 보내지 않고, 던지는 오류에는 고정 낱말만 있고 토큰과 원래 오류가 없다', async () => {
  const cases: [unknown, string][] = [[new Error(`fetch failed https://fixture/interactions/9100/${TOKEN}/callback`), 'error'], [new DiscordUnauthorized(), 'unauthorized'],
    [new DiscordRejected(404), 'rejected:404'], [new RateLimited(1000, false), 'rate_limited'], [Object.assign(new Error(TOKEN), { name: 'TimeoutError' }), 'timeout']];
  for (const [failure, reason] of cases) {
    const h = protocol({ feedback: port() }, () => { throw failure; });
    await assert.rejects(h.gateway(pressed(`olive-good:${JOB}`)), (error: unknown) => {
      assert.ok(error instanceof PressUnanswered);
      assert.equal(error.reason, reason);
      assert.ok(!inspect(error, { depth: null, showHidden: true }).includes(TOKEN), reason);
      return true;
    });
    assert.equal(h.requests.length, 1);
  }
});

test('처리하는 쪽이 던진 오류도 토큰을 싣지 않는다: 거절은 Denied, 실패는 고정 이름 하나이고 응답이 없다', async () => {
  const thrown = async (failure: unknown) => {
    const h = protocol({ feedback: port(async () => { throw failure; }) });
    const error: unknown = await h.gateway(pressed(`olive-good:${JOB}`)).then(() => assert.fail('던지지 않았다'), (reason: unknown) => reason);
    assert.ok(!inspect(error, { depth: null, showHidden: true }).includes(TOKEN));
    assert.deepEqual(h.requests, []);
    return error;
  };
  for (const refusal of [Object.assign(new Denied(), { token: TOKEN }), Object.assign(new DiscordRejected(404), { token: TOKEN }), new z.ZodError([{ code: 'custom', path: [], message: TOKEN, input: TOKEN }])]) {
    assert.ok(await thrown(refusal) instanceof Denied, refusal.name);
  }
  for (const failure of [new Error(TOKEN), Object.assign(new Error('failed'), { name: TOKEN }), new Error('failed', { cause: TOKEN }), new RateLimited(1000, false), TOKEN]) {
    const error = await thrown(failure);
    assert.ok(error instanceof Error && !(error instanceof Denied));
    assert.equal(error.message, 'front_button_failed');
  }
});

test('누른 사람, 채널, 서버, 글이 그 입력의 것과 모두 같고 지금도 권한이 있어야 한다. 하나라도 다르면 쓰기 없이 거절한다', async () => {
  const f = await fixture(database.db);
  await insertInput(database.db, { messageId: '5001', scope: thread, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: 1, stopGeneration: 0 }, 1);
  const input = (await inputByMessage(database.db, '5001'))!;
  const press: ButtonPress = { id: '9100', token: TOKEN, actorId: OWNER, channelId: thread.channel, guildId: GUILD, messageId: '5100', button: { kind: 'good', jobId: JOB }, receivedAt: 1 };
  const held = await dump(database.db);
  assert.equal((await authorizePress(f.gate, press, input, '5100')).owner, OWNER);
  for (const other of [{ actorId: 'fixture-other' }, { channelId: CHAT }, { guildId: 'fixture-other' }, { guildId: null }, { messageId: '5101' }]) {
    await assert.rejects(authorizePress(f.gate, { ...press, ...other }, input, '5100'), Denied, JSON.stringify(other));
  }
  for (const missing of [null, undefined]) {
    await assert.rejects(authorizePress(f.gate, press, missing, '5100'), Denied);
    await assert.rejects(authorizePress(f.gate, press, input, missing), Denied);
  }
  assert.equal(await dump(database.db), held);
  await database.db.query('INSERT INTO denied_actors(actor_id,created_at) VALUES ($1,1)', [OWNER]);
  await assert.rejects(authorizePress(f.gate, press, input, '5100'), Denied);
});

// ---- 게시자

const good = outboxButton({ kind: 'good', jobId: JOB }), bad = outboxButton({ kind: 'bad', jobId: JOB }), eraseButton = outboxButton({ kind: 'erase', jobId: JOB, seq: 1 });
async function posting(on?: { feedback: boolean; erase: boolean }, colleague = false) {
  const f = await fixture(database.db, { colleague });
  const publisher = new DiscordPublisher(f.store, f.gate, f.rest, () => {}, true, false, undefined, false, false, on);
  return { f, publisher, post: async (key: string, content: string, buttons?: OutboxButton[]) => {
    const payload: Delivery['payload'] = { kind: 'message', channel: thread.channel, content, classification: 'safe_summary', ...(buttons ? { buttons } : {}) };
    await f.store.enqueue({ key, actor: OWNER, scope: thread, revision: f.policy.revision, payload });
    while (await publisher.deliver()) { /* 발송함을 비운다 */ }
    return (await database.db.query<{ state: string }>('SELECT state FROM outbox WHERE message_key = $1 ORDER BY page_index', [key])).rows.map(row => row.state);
  } };
}
// 기다리는 확인 행을 적고 그 확인 글의 키를 준다. 게시자는 이 행이 없거나 닫혔으면 확인 글을 보내지 않는다.
async function waitingAsk(messageId: string): Promise<string> {
  const card = randomUUID(), input = randomUUID();
  await insertInput(database.db, { messageId, scope: thread, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: 1, stopGeneration: 0 }, 1, input);
  await database.db.query("INSERT INTO front_output_jobs(job_id,action,request_digest,stop_generation,execution_generation,received_at,state,outcome,settled_at) VALUES ($1,'approval_card_request',$2,0,1,1,'confirmed','shown',1)", [card, 'b'.repeat(64)]);
  await database.db.query('INSERT INTO front_erase_asks(card_job_id,input_job_id,target_job_id,shown_ids,created_at) VALUES ($1,$2,$2,ARRAY[$2],1)', [card, input]);
  return `front-erase-ask:${card}`;
}
const rowsOf = (h: Awaited<ReturnType<typeof posting>>) => h.f.rest.messages.map(message => message.body.components);

test('새 버튼이 든 글은 동료 기능이 꺼진 봇에서도 나간다. 여러 쪽이면 마지막 쪽에만 버튼이 있다', async () => {
  for (const colleague of [false, true]) {
    await database.pg.exec('TRUNCATE outbox CASCADE');
    const h = await posting(BOTH, colleague);
    assert.deepEqual(await h.post('fixture:one', '결과가 있는 답', [good, bad]), ['sent']);
    const row = { type: 1, components: [{ type: 2, style: 2, label: '도움됐어', custom_id: good.id }, { type: 2, style: 2, label: '아쉬웠어', custom_id: bad.id }] };
    assert.deepEqual(rowsOf(h), [[row]]);
    assert.deepEqual(await h.post('fixture:long', `${'가'.repeat(1700)}\n${'나'.repeat(900)}`, [good, bad]), ['sent', 'sent']);
    assert.deepEqual(rowsOf(h).slice(1), [undefined, [row]]);
  }
});

test('스위치가 꺼진 버튼은 떼고 글은 보낸다. 확인 글과 의견의 물음은 그 스위치가 꺼졌으면 보내지 않는다', async () => {
  const off = await posting();
  assert.deepEqual(await off.post('fixture:answer', '결과가 있는 답', [good, bad]), ['sent']);
  assert.deepEqual([rowsOf(off), off.f.rest.messages[0]!.body.content.split('\n')[0]], [[undefined], '결과가 있는 답']);
  assert.deepEqual(await off.post(await waitingAsk('5201'), '지울까요', [eraseButton]), ['blocked']);
  assert.deepEqual(await off.post('front-feedback-ask:1', '무엇이 아쉬웠나요'), ['blocked']);
  assert.equal(off.f.rest.messages.length, 1);
  const on = await posting(BOTH);
  assert.deepEqual([await on.post(await waitingAsk('5202'), '지울까요', [eraseButton]), await on.post('front-feedback-ask:2', '무엇이 아쉬웠나요')], [['sent'], ['sent']]);
  assert.deepEqual(rowsOf(on).map(rows => rows?.[0]?.components.map(button => [button.custom_id, button.style])), [[[eraseButton.id, 1]], undefined]);
});

test('두 표에 없는 버튼이 든 글은 나가지 않고, 동료 기능의 버튼은 전과 같은 바이트로 나간다', async () => {
  const h = await posting(BOTH, true);
  for (const [index, id] of ['olive-done', `olive-good:${JOB}.1`, 'fixture:x'].entries()) assert.deepEqual(await h.post(`fixture:${index}`, '글', [{ ...good, id }]), ['blocked'], id);
  assert.equal(h.f.rest.wires.length, 0);
  await h.post('fixture:old', '글', [{ id: 'list', label: '목록', style: 'primary' }, { id: `cancel:${JOB}`, label: '취소', style: 'secondary' }]);
  assert.match(h.f.rest.wires[0]!.bytes, new RegExp(`,"components":\\[\\{"type":1,"components":\\[\\{"type":2,"style":1,"label":"목록","custom_id":"list"\\},\\{"type":2,"style":2,"label":"취소","custom_id":"cancel:${JOB}"\\}\\]\\}\\]\\}$`));
});

test('보낸 글 고치기는 버튼을 없앨 수 있고, 말하지 않으면 버튼 칸을 보내지 않는다', async () => {
  const h = await posting(BOTH);
  assert.deepEqual(await h.post(await waitingAsk('5203'), '지울까요', [eraseButton]), ['sent']);
  const { id } = h.f.rest.messages[0]!;
  await h.publisher.edit({ owner: OWNER, scope: thread, message: id, content: '그대로 뒀어요' });
  await h.publisher.edit({ owner: OWNER, scope: thread, message: id, content: '그대로 뒀어요', rows: [] });
  assert.deepEqual(h.f.rest.wires.slice(1).map(sent => sent.bytes), ['{"content":"그대로 뒀어요","allowed_mentions":{"parse":[]}}', '{"content":"그대로 뒀어요","allowed_mentions":{"parse":[]},"components":[]}']);
});

// ---- 스위치

const pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const BASE = { DATABASE_URL: 'postgresql://u:p@db/x', DISCORD_BOT_TOKEN: 't', GRAFANA_READER_TOKEN: 't', HEALTHCHECKS_PING_URL: 'https://hc.example/x', GITHUB_REVIEW_WEBHOOK_SECRET: 'fixture-webhook-secret',
  WORKER_URL: 'http://worker:8080/', GRAFANA_URL: 'http://grafana/', KUBERNETES_API_URL: 'https://k8s/', WORKER_CONTROL_PRIVATE_KEY: pem,
  RUNTIME_POLICIES: JSON.stringify({ revision: 'r1', owner: '100000000000000001', guild: '100000000000000002', conversationChannel: '100000000000000003', notificationChannel: '100000000000000004', dmEnabled: false, services: ['homelab-bot'] }) };
const LINK = { OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm', OLIVE_LINK_SUPERVISOR_HOST: 'supervisor.olive-system.svc', OLIVE_LINK_SUPERVISOR_PORT: '8443', OLIVE_LINK_SUPERVISOR_NAMESPACE: 'olive-system',
  OLIVE_LINK_SUPERVISOR_DNS_NAME: 'supervisor.olive-system.svc', OLIVE_LINK_FRONT_DOOR_NAMESPACE: 'homelab-bot', OLIVE_LINK_POLICY_REVISION: 'policy-7', OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt',
  OLIVE_LINK_TLS_KEY_FILE: '/t/key', OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' };
const FORGET = { FRONT_FORGET: 'on', FRONT_RAW_DIR: '/var/raw', FRONT_RAW_COPY_DIR: '/var/raw-copy', MEMORY_LEDGER_DIR: '/var/lib/homelab-bot/ledger', BRIEFING_TIME: '08:50', BRIEFING_TIMEZONE: 'Asia/Seoul' };
// 두 스위치의 값이나, 거절이면 그 까닭들이다.
function load(env: Record<string, string>): unknown[] {
  try {
    const config = loadPublisherConfig({ ...BASE, ...env }, Date.now());
    return [config.frontFeedback, config.frontEraseAsk];
  } catch (error) { assert.ok(error instanceof ConfigError); return [...error.problems]; }
}

test('스위치: 없음과 off는 꺼짐, on은 켜짐이고, 다른 값이거나 전제가 꺼져 있으면 까닭 한 줄로 기동을 거절한다', () => {
  const all = { ...LINK, ...FORGET };
  assert.deepEqual(load(all), [undefined, undefined]);
  assert.deepEqual(load({ ...all, FRONT_FEEDBACK: 'off', FRONT_ERASE_ASK: 'off' }), [undefined, undefined]);
  assert.deepEqual(load({ ...LINK, FRONT_FEEDBACK: 'on' }), [true, undefined]);
  assert.deepEqual(load({ ...all, FRONT_ERASE_ASK: 'on' }), [undefined, true]);
  assert.deepEqual(load({ FRONT_FEEDBACK: 'on' }), ['FRONT_FEEDBACK(on requires OLIVE_LINK)']);
  assert.deepEqual(load({ ...all, OLIVE_LINK: 'off', FRONT_FORGET: 'off', FRONT_FEEDBACK: 'on' }), ['FRONT_FEEDBACK(on requires OLIVE_LINK)']);
  for (const env of [LINK, {}, { ...all, FRONT_FORGET: 'off' }]) assert.deepEqual(load({ ...env, FRONT_ERASE_ASK: 'on' }), ['FRONT_ERASE_ASK(on requires FRONT_FORGET=on)']);
  for (const key of ['FRONT_FEEDBACK', 'FRONT_ERASE_ASK']) for (const value of ['', 'ON', 'true', ' on']) for (const env of [all, {}]) assert.deepEqual(load({ ...env, [key]: value }), [`${key}(invalid)`], JSON.stringify([key, value]));
});

// ---- 게시 서버

type Channel = { type: number; guild_id: string; parent_id?: string };
class Wire {
  readonly callbacks: { path: string; bytes: string; at: number }[] = [];
  readonly posts: string[] = [];
  readonly asked: string[] = [];
  requests = 0;
  answer: (path: string) => Response = () => new Response(null, { status: 204 });
  readonly channels = new Map<string, Channel>([[CHAT, { type: 0, guild_id: GUILD }], [NOTIFY, { type: 0, guild_id: GUILD }], [thread.channel, { type: 11, guild_id: GUILD, parent_id: CHAT }]]);
  // 이 채널의 조회는 놓아줄 때까지 답하지 않는다.
  stuck: { channel: string; free: Promise<void> } | undefined;
  readonly send = (async (input: string, init: RequestInit = {}) => {
    if (!input.startsWith('https://discord.com/')) throw new Error('fixture_offline');
    this.requests++;
    const path = new URL(input).pathname.replace('/api/v10', '');
    if (path.startsWith('/interactions/')) { this.callbacks.push({ path, bytes: String(init.body), at: Date.now() }); return this.answer(path); }
    const [, channel, rest] = /^\/channels\/([^/]+)(.*)$/.exec(path) ?? [];
    if (channel && init.method === 'GET' && !rest) {
      this.asked.push(channel);
      if (this.stuck?.channel === channel) await this.stuck.free;
      return Response.json({ id: channel, ...this.channels.get(channel) });
    }
    if (channel && init.method === 'POST' && rest === '/messages') {
      const sent = JSON.parse(String(init.body)) as { content: string; message_reference?: { message_id: string } };
      this.posts.push(sent.message_reference?.message_id ?? sent.content);
      return Response.json({ id: String(1000 + this.posts.length) });
    }
    return Response.json([]);
  }) as unknown as typeof fetch;
}
const running: { close(): Promise<void> }[] = [];
afterEach(async () => { for (const h of running.splice(0)) await h.close(); });

async function open(ports: FrontButtonPorts = {}, db: Database = database.db, on = { ...(ports.feedback ? { frontFeedback: true as const } : {}), ...(ports.erase ? { frontEraseAsk: true as const } : {}) }) {
  const net = new Wire(), trace = new Trace();
  const h = await boot(db, publisherConfig(on), trace, { discord: undefined, send: net.send, stopTimeoutMs: 1500, frontButtons: ports }, { userId: BOT });
  running.push(h);
  await waitFor(() => trace.count('commands_registered') > 0 && net.asked.length === 2);
  net.asked.length = 0;
  let seq = 1;
  return { ...h, net, trace,
    press: (customId: string, over: Record<string, unknown> = {}) => h.gw.dispatch(h.gw.latest, ++seq, 'INTERACTION_CREATE', pressed(customId, over)),
    say: (id: string, channel: string = CHAT) => h.gw.dispatch(h.gw.latest, ++seq, 'MESSAGE_CREATE', { id, type: 0, channel_id: channel, guild_id: GUILD, author: { id: OWNER }, content: `<@${BOT}> 살아 있어`, mentions: [{ id: BOT }] }) };
}
const answered = async () => (await database.db.query<{ key: string }>("SELECT idempotency_key AS key FROM outbox WHERE idempotency_key LIKE 'front:%' ORDER BY created_at, idempotency_key")).rows.map(row => row.key);

test('처리하는 쪽이 없는 봇에서 스위치를 켜면 까닭을 말하고 뜨지 않는다. DB에 쓰지 않고 Discord를 부르지 않는다', async () => {
  const held = await dump(database.db);
  const only = port();
  const cases: [Parameters<typeof publisherConfig>[0], FrontButtonPorts, string[]][] = [
    [{ frontFeedback: true }, {}, ['FRONT_FEEDBACK']], [{ frontEraseAsk: true }, {}, ['FRONT_ERASE_ASK']],
    [{ frontFeedback: true, frontEraseAsk: true }, {}, ['FRONT_FEEDBACK', 'FRONT_ERASE_ASK']], [{ frontFeedback: true, frontEraseAsk: true }, { feedback: only }, ['FRONT_ERASE_ASK']]];
  for (const [on, frontButtons, keys] of cases) {
    const net = new Wire();
    const start = boot(database.db, publisherConfig(on), new Trace(), { discord: undefined, send: net.send, frontButtons });
    start.then(h => running.push(h), () => {});
    await assert.rejects(start, (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.deepEqual(error.problems, keys.map(key => `${key}(on has no handler in this image)`));
      return true;
    });
    assert.equal(net.requests, 0);
  }
  assert.equal(await dump(database.db), held);
});

test('꺼진 봇: 누름에 응답도 기록도 없고 누름을 읽는 쪽을 만들지 않으며, 말의 처리는 새 표와 칸을 어느 문장에도 쓰지 않는다', async () => {
  const sql: string[] = [];
  const spied = (db: Pick<Database, 'query'>): Database['query'] => (text, params) => { sql.push(text); return db.query(text, params); };
  const db: Database = { query: spied(database.db), transaction: (fn, deadline) => database.db.transaction(tx => fn({ ...tx, query: spied(tx) }), deadline) };
  const h = await open({}, db);
  const logs = h.trace.events.length;
  for (const button of Object.values(FRONT_BUTTONS)) h.press(`${button.name}:${JOB}${button.needs === 'erase' ? '.1' : ''}`);
  h.say('7001');
  await waitFor(() => h.net.posts.length > 0);
  assert.deepEqual([h.net.posts, h.net.callbacks, await answered()], [['7001'], [], ['front:7001']]);
  assert.deepEqual(h.trace.events.slice(logs).filter(event => /button|event_failed/.test(event.name)), []);
  assert.ok(sql.some(text => text.includes('INSERT INTO outbox')));
  assert.deepEqual(sql.filter(text => /front_feedback|front_erase_asks|reply_to_message_id/.test(text)), []);
  // 만들어도 밖으로 드러나는 것이 없어 조립 글로 본다. 만든 봇은 꺼져 있어도 누름의 이름을 읽는다.
  const main = await readFile('src/main.ts', 'utf8');
  assert.equal(main.match(/new FrontButtons\(/g)?.length, 1);
  assert.match(main, /const buttons = config\.frontFeedback \|\| config\.frontEraseAsk \? new FrontButtons\(buttonPorts\) : undefined;/);
});

test('앞 말의 처리가 막혀 있어도 누름에 2,500ms 안에 답하고, 뒤에 온 말은 앞 말이 끝난 뒤에 처리한다', async () => {
  const h = await open({ feedback: port() });
  let free = () => {};
  h.net.stuck = { channel: thread.channel, free: new Promise<void>(resolve => { free = resolve; }) };
  h.say('7001', thread.channel);
  await waitFor(() => h.net.asked.includes(thread.channel));
  h.say('7002');
  const at = Date.now();
  h.press(`olive-good:${JOB}`);
  await waitFor(() => h.net.callbacks.length === 1, PRESS_ANSWER_MS).catch(() => {});
  assert.equal(h.net.callbacks.length, 1, '막힌 말 뒤에서 기다렸다');
  assert.ok(h.net.callbacks[0]!.at - at < PRESS_ANSWER_MS);
  assert.deepEqual(await answered(), []);
  free();
  await waitFor(() => h.net.posts.length === 2);
  assert.deepEqual(await answered(), ['front:7001', 'front:7002']);
});

test('토큰은 로그, 지표, DB에 남지 않는다: 답한 누름, 응답이 실패한 누름, 처리가 실패한 누름 모두. 응답의 401은 답 발송을 멈추지 않는다', async () => {
  let broken = false;
  const h = await open({ feedback: port(async () => { if (broken) throw Object.assign(new Error(`처리하지 못했다 ${TOKEN}`), { name: TOKEN }); return { kind: 'buttons', rows: [THANKS_ROW] }; }) });
  const id = `olive-good:${JOB}`;
  const answers: (() => Response)[] = [() => new Response(null, { status: 204 }), () => { throw new TypeError(`fetch failed: ${TOKEN}`); }, () => new Response(TOKEN, { status: 500 }),
    () => Response.json({ message: TOKEN }, { status: 404 }), () => new Response(null, { status: 401 })];
  for (const [index, answer] of answers.entries()) {
    h.net.answer = answer;
    h.press(id);
    await waitFor(() => h.net.callbacks.length === index + 1 && h.trace.count('front_button_unanswered') === index);
  }
  broken = true;
  h.press(id);
  await waitFor(() => h.trace.count('discord_event_failed') === 1);
  // 대조: 토큰은 실제로 요청 경로에 실렸다.
  assert.ok(h.net.callbacks.every(call => call.path.includes(TOKEN)));
  assert.deepEqual(h.trace.events.filter(event => event.name === 'front_button_unanswered').map(event => event.detail), [{ reason: 'error' }, { reason: 'http_error' }, { reason: 'rejected:404' }, { reason: 'unauthorized' }]);
  h.say('7001');
  await waitFor(() => h.net.posts.length > 0);
  const metrics = await (await fetch(`http://127.0.0.1:${h.publisher.ports.app}/metrics`)).text();
  for (const [where, text] of [['로그', JSON.stringify(h.trace.events)], ['지표', metrics], ['DB', await dump(database.db)]] as const) assert.ok(!text.includes(TOKEN), where);
});

test('종료는 누름을 처리하는 쪽이 비기를 기다린다', async () => {
  let idle = false;
  const h = await open({ erase: { press: async () => ({ kind: 'buttons', rows: [] }), idle: async () => { await new Promise(resolve => setTimeout(resolve, 200)); idle = true; } } });
  running.splice(running.indexOf(h), 1);
  await h.close();
  assert.equal(idle, true);
});

// ---- 이관 042

test('이관 042: 041까지의 DB에 행을 그대로 두고 적용되며, 다시 돌려도 같다. 카드만 shown으로 끝나고 다른 출력은 거절한다', async () => {
  const pg = new PGlite();
  try {
    const db: Database = { query: async <T>(sql: string, params: unknown[] = []) => params.length ? pg.query<T>(sql, params) : { rows: ((await pg.exec(sql)).at(-1)?.rows ?? []) as T[] },
      transaction: fn => pg.transaction(tx => fn({ query: (sql, params = []) => tx.query(sql, params), transaction: () => { throw new Error('nested'); } })) };
    for (const name of MIGRATIONS.filter(file => migrationVersion(file) < 42)) await pg.exec(await readFile(`migrations/${name}`, 'utf8'));
    await insertInput(db, { messageId: '1', scope: thread, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: 1, stopGeneration: 0 }, 1);
    const settle = async (action: string, outcome: string, extra: Record<string, unknown> = {}) => {
      const row: Record<string, unknown> = { job_id: randomUUID(), action, request_digest: 'a'.repeat(64), stop_generation: 0, execution_generation: 1, received_at: 1, state: 'confirmed', outcome, settled_at: 2, ...extra };
      await db.query(`INSERT INTO front_output_jobs(${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
      return row.job_id as string;
    };
    await settle('approval_card_request', 'refused', { refusal: 'out_of_scope' });
    await assert.rejects(settle('approval_card_request', 'shown'), /front_output_jobs_outcomes/);
    const rows = async () => [(await db.query('SELECT * FROM front_output_jobs')).rows, (await db.query<Record<string, unknown>>('SELECT * FROM front_input_jobs')).rows.map(({ reply_to_message_id = null, ...row }) => [reply_to_message_id, row])];
    const before = await rows();
    assert.deepEqual(await migrate(db), [42]);
    assert.deepEqual(await rows(), before);

    const card = await settle('approval_card_request', 'shown');
    await settle('approval_card_request', 'refused', { refusal: 'out_of_scope' });
    const reply = { input_job_id: randomUUID(), candidate_digest: 'b'.repeat(64), purpose: 'answer', next_attempt_at: 1, deadline_at: 2 };
    for (const [action, extra] of [['progress_update', {}], ['publication_candidate', {}], ['reply_candidate', reply]] as const) await assert.rejects(settle(action, 'shown', extra), /front_output_jobs_outcomes/, action);
    await settle('progress_update', 'refused', { refusal: 'out_of_scope' });
    const answer = await settle('reply_candidate', 'posted', reply);

    const input = (await inputByMessage(db, '1'))!.jobId;
    await db.query("INSERT INTO front_feedback VALUES ($1,'good',3)", [answer]);
    await db.query('INSERT INTO front_erase_asks(card_job_id,input_job_id,target_job_id,shown_ids,created_at) VALUES ($1,$2,$2,ARRAY[$2],3)', [card, input]);
    for (const sql of ["UPDATE front_feedback SET verdict = 'meh'", "UPDATE front_erase_asks SET state = 'kept'", 'UPDATE front_erase_asks SET closed_at = 4', 'UPDATE front_erase_asks SET seq = 100', "UPDATE front_erase_asks SET shown_ids = '{}'"]) {
      await assert.rejects(db.query(sql), /check constraint/, sql);
    }
    const kept = await dump(db);
    assert.deepEqual(await migrate(db), []);
    await pg.exec(await readFile('migrations/042_front_buttons.sql', 'utf8'));
    assert.equal(await dump(db), kept);
  } finally { await pg.close(); }
});

test('이관 042의 잠금: 한 트랜잭션은 입력 표와 출력 표 가운데 하나만 잠근다. 읽기까지 막는 동안 행을 검증하거나 다시 쓰지 않고, 검증은 읽기와 쓰기를 막지 않는다. 어디서 멈춰도 다시 돌리면 같은 모양이다', async () => {
  const { pg } = await localDatabase();
  try {
    const sql = await readFile('migrations/042_front_buttons.sql', 'utf8');
    const steps = sql.split(/^COMMIT;$/m);
    assert.equal(steps.pop()!.trim(), '');
    const undo = () => pg.exec('DROP TABLE IF EXISTS front_erase_asks, front_feedback; ALTER TABLE front_input_jobs DROP COLUMN IF EXISTS reply_to_message_id');
    const validated = async () => (await pg.query<{ v: boolean }>("SELECT convalidated AS v FROM pg_constraint WHERE conname = 'front_output_jobs_outcomes'")).rows[0]!.v;
    const files = async () => (await pg.query("SELECT relname, relfilenode FROM pg_class WHERE relname IN ('front_input_jobs','front_output_jobs') ORDER BY 1")).rows;
    const locks = async () => (await pg.query<{ name: string; mode: string }>("SELECT relation::regclass::text AS name, mode FROM pg_locks WHERE pid = pg_backend_pid() AND granted AND relation IN ('front_input_jobs'::regclass,'front_output_jobs'::regclass)")).rows;
    const shape = async () => (await pg.query(`SELECT conrelid::regclass::text AS name, conname AS part, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = ANY($1::regclass[])
      UNION ALL SELECT attrelid::regclass::text, attname, format_type(atttypid, atttypmod) || attnotnull FROM pg_attribute WHERE attrelid = ANY($1::regclass[]) AND attnum > 0 AND NOT attisdropped
      UNION ALL SELECT tablename, indexname, indexdef FROM pg_indexes WHERE tablename = ANY($1::text[]) ORDER BY 1, 2, 3`, [['front_input_jobs', 'front_output_jobs', 'front_feedback', 'front_erase_asks']])).rows;
    const whole = await shape();
    const before = await files();

    await undo();
    // 둘째 바퀴는 끝까지 돈 뒤 버전을 남기지 못해 처음부터 다시 도는 이관이다.
    for (const round of ['처음', '다시']) for (const [index, step] of steps.entries()) {
      const where = `${round} ${index + 1}번째`;
      const was = await validated();
      await pg.exec(step);
      const held = await locks();
      assert.ok(new Set(held.map(lock => lock.name)).size <= 1, `${where}: ${JSON.stringify(held)}`);
      assert.deepEqual(await files(), before, where);
      if (held.some(lock => lock.name === 'front_output_jobs' && lock.mode === 'AccessExclusiveLock')) assert.equal(await validated(), false, where);
      if (!was && await validated()) assert.ok(held.every(lock => ['AccessShareLock', 'RowShareLock', 'RowExclusiveLock', 'ShareUpdateExclusiveLock'].includes(lock.mode)), `${where}: ${JSON.stringify(held)}`);
      await pg.exec('COMMIT');
    }
    assert.equal(await validated(), true);

    for (let done = 0; done <= steps.length; done++) {
      await undo();
      for (const step of steps.slice(0, done)) await pg.exec(`${step}COMMIT`);
      await pg.exec(sql);
      assert.deepEqual(await shape(), whole, `${done}번째 뒤에 멈춤`);
    }
  } finally { await pg.close(); }
});
