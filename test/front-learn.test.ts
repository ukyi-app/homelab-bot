import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { ConfigError, loadPublisherConfig } from '../src/config.js';
import { insertInput } from '../src/front-input-jobs.js';
import { createFrontLearn } from '../src/front-learn.js';
import type { FrontLearnPorts } from '../src/front-learn.js';
import { IGNORED_TEXT, UNLEARNED_TEXT } from '../src/front-reactions.js';
import { FAKE_APP_KEY } from './change-github-fake.js';
import { event, localDatabase } from './helpers.js';
import { FRONT_DOOR_NS, makePki } from './olive-link-certs.js';
import { boot, publisherConfig, Trace, waitFor } from './t20-harness.js';

// 배우기, 배운 문장의 PR, 거둔 부탁의 PR 닫기의 스위치 셋과 배우기의 조립. 배움 표시의 동작은 front-learn-marks.test.ts가 본다. 키와 번호는 꾸며 낸 값이다.
const pem = (key: KeyObject) => key.export({ type: 'pkcs8', format: 'pem' }) as string;
const BASE = { DATABASE_URL: 'postgresql://u:p@db/x', DISCORD_BOT_TOKEN: 't', GRAFANA_READER_TOKEN: 't', HEALTHCHECKS_PING_URL: 'https://hc.example/x', GITHUB_REVIEW_WEBHOOK_SECRET: 'fixture-webhook-secret',
  WORKER_URL: 'http://worker:8080/', GRAFANA_URL: 'http://grafana/', KUBERNETES_API_URL: 'https://k8s/', WORKER_CONTROL_PRIVATE_KEY: pem(generateKeyPairSync('ed25519').privateKey),
  RUNTIME_POLICIES: JSON.stringify({ revision: 'r1', owner: '100000000000000001', guild: '100000000000000002', conversationChannel: '100000000000000003', notificationChannel: '100000000000000004', dmEnabled: false, services: ['homelab-bot'] }) };
const LINK = { OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm', OLIVE_LINK_SUPERVISOR_HOST: 'supervisor.olive-system.svc', OLIVE_LINK_SUPERVISOR_PORT: '8443', OLIVE_LINK_SUPERVISOR_NAMESPACE: 'olive-system',
  OLIVE_LINK_SUPERVISOR_DNS_NAME: 'supervisor.olive-system.svc', OLIVE_LINK_FRONT_DOOR_NAMESPACE: 'homelab-bot', OLIVE_LINK_POLICY_REVISION: 'policy-7', OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt',
  OLIVE_LINK_TLS_KEY_FILE: '/t/key', OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' };
const KNOWLEDGE = { FRONT_KNOWLEDGE_LOOKUP: 'on', FRONT_KNOWLEDGE_REPOSITORY_ID: '4242', GITHUB_REVIEW_APP_ID: '11', GITHUB_REVIEW_APP_PRIVATE_KEY: pem(FAKE_APP_KEY) };
const WRITER = { GITHUB_WRITER_APP_ID: '12345', GITHUB_WRITER_APP_PRIVATE_KEY: pem(FAKE_APP_KEY) };
const BRIEFING = { MEMORY_LEDGER_DIR: '/var/lib/homelab-bot/ledger', BRIEFING_TIME: '08:50', BRIEFING_TIMEZONE: 'Asia/Seoul' };
const ALL: Record<string, string> = { ...LINK, ...KNOWLEDGE, ...WRITER, ...BRIEFING, FRONT_PUBLICATION: 'on' };
const KEYS = ['FRONT_LEARN', 'FRONT_LEARN_PULL', 'FRONT_CLOSE_PULL'] as const;
// 세 스위치의 값이나, 거절이면 그 이름들이다.
function load(env: Record<string, string>): unknown[] {
  try {
    const { frontLearn, frontLearnPull, frontClosePull } = loadPublisherConfig({ ...BASE, ...env }, Date.now());
    return [frontLearn, frontLearnPull && [frontLearnPull.app.appId, frontLearnPull.repositoryId], frontClosePull];
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return [...error.problems];
  }
}
const without = (...keys: string[]) => Object.fromEntries(Object.entries(ALL).filter(([key]) => !keys.includes(key)));

test('스위치 셋: 없음과 off는 꺼짐, on은 켜짐이고, 그 밖의 값은 링크가 꺼져 있어도 기동을 거절한다', () => {
  assert.deepEqual(load(ALL), [undefined, undefined, undefined]);
  assert.deepEqual(load({ ...ALL, ...Object.fromEntries(KEYS.map(key => [key, 'off'])) }), [undefined, undefined, undefined]);
  assert.deepEqual(load({ ...ALL, FRONT_LEARN: 'on' }), [true, undefined, undefined]);
  assert.deepEqual(load({ ...ALL, FRONT_CLOSE_PULL: 'on' }), [undefined, undefined, true]);
  assert.deepEqual(load({ ...ALL, ...Object.fromEntries(KEYS.map(key => [key, 'on'])) }), [true, ['12345', 4242], true]);
  for (const key of KEYS) for (const value of ['', 'ON', 'true', ' on']) for (const env of [ALL, {}]) assert.deepEqual(load({ ...env, [key]: value }), [key + '(invalid)'], JSON.stringify([key, value]));
});

test('전제가 빠지면 켜지 않고 빠진 것의 이름으로 기동을 거절한다', () => {
  const learn = (...missing: string[]) => 'FRONT_LEARN(on requires ' + missing.join(', ') + ')';
  const pull = (...missing: string[]) => 'FRONT_LEARN_PULL(on requires ' + missing.join(', ') + ')';
  const close = (...missing: string[]) => 'FRONT_CLOSE_PULL(on requires ' + missing.join(', ') + ')';
  const cases: [Record<string, string>, string[]][] = [
    [{ FRONT_LEARN: 'on' }, [learn('OLIVE_LINK', 'FRONT_KNOWLEDGE_LOOKUP=on')]],
    [{ ...without('FRONT_KNOWLEDGE_LOOKUP'), FRONT_LEARN: 'on' }, [learn('FRONT_KNOWLEDGE_LOOKUP=on')]],
    [{ ...ALL, FRONT_LEARN_PULL: 'on' }, [pull('FRONT_LEARN=on')]],
    [{ ...without('BRIEFING_TIME', 'BRIEFING_TIMEZONE'), FRONT_LEARN: 'on', FRONT_LEARN_PULL: 'on' }, [pull('BRIEFING_TIME')]],
    [{ ...without('GITHUB_WRITER_APP_ID', 'FRONT_PUBLICATION'), FRONT_LEARN: 'on', FRONT_LEARN_PULL: 'on' }, [pull('GITHUB_WRITER_APP_ID', 'GITHUB_WRITER_APP_PRIVATE_KEY')]],
    [{ ...without('FRONT_KNOWLEDGE_REPOSITORY_ID'), FRONT_LEARN: 'on', FRONT_LEARN_PULL: 'on' }, ['FRONT_KNOWLEDGE_REPOSITORY_ID(missing)', pull('FRONT_KNOWLEDGE_REPOSITORY_ID')]],
    [{ ...without('FRONT_PUBLICATION'), FRONT_CLOSE_PULL: 'on' }, [close('FRONT_PUBLICATION=on')]],
    // 링크가 꺼진 봇은 게시 스위치를 읽지 않으므로 게시도 꺼진 것이다.
    [{ ...ALL, OLIVE_LINK: 'off', FRONT_CLOSE_PULL: 'on' }, [close('OLIVE_LINK')]],
  ];
  for (const [env, problems] of cases) assert.deepEqual(load(env), problems);
});

test('조립: 배움 표시의 루프 하나와 그 지표가 있다. 하루 PR의 스위치를 켜도 루프와 하루 글의 원본이 더 없다', () => {
  for (const pull of [undefined, { source: { app: { appId: '1', privateKey: FAKE_APP_KEY }, repositoryId: 4242 }, briefing: { time: '08:50', timezone: 'Asia/Seoul' } }]) {
    const learn = createFrontLearn({ pull } as unknown as FrontLearnPorts);
    assert.deepEqual([learn.loops.map(loop => loop.name), learn.note], [['front_learn_mark'], undefined]);
    assert.deepEqual(learn.metrics().split('\n').filter(Boolean).map(line => line.replace(/\{.*/, '')), [...Array(3).fill('homelab_bot_learn_fetch_total'), ...Array(6).fill('homelab_bot_learn_mark_total')]);
  }
});

const opened: { close(): Promise<void> }[] = [];
afterEach(async () => { for (const db of opened.splice(0)) await db.close(); });
// 링크를 켠 봇을 띄워 답장 둘을 보낸다. 감독에는 닿지 못하고 GitHub을 부르면 떨어진다. 돌려주는 것은 이 스위치들의 기록, 지표의 이름, 두 말의 답, 발송을 기다리던 물음의 끝, 이어받은 취소의 글이다.
async function entry(on: boolean, close = on) {
  const local = await localDatabase();
  opened.push(local.pg);
  const trace = new Trace();
  const pki = makePki();
  const leaf = pki.frontDoor();
  const files: Record<string, string> = { '/t/ca': pki.ca.pem, '/t/crt': leaf.pem, '/t/key': leaf.keyPem, '/v/sign': pem(generateKeyPairSync('ed25519').privateKey),
    '/v/sup': generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }) as string };
  const { oliveLink } = loadPublisherConfig({ ...BASE, ...LINK, OLIVE_LINK_FRONT_DOOR_NAMESPACE: FRONT_DOOR_NS }, Date.now());
  const app = { appId: '2', privateKey: FAKE_APP_KEY };
  const bot = '900000000000000001';
  const live = await boot(local.db, publisherConfig({ oliveLink, frontWriterApp: app, ...(on ? { frontLearn: true as const, frontLearnPull: { app, repositoryId: 4242 } } : {}),
    ...(close ? { frontPublication: true as const, frontClosePull: true as const } : {}) }), trace, {
    send: async () => assert.fail('GitHub을 부르지 않는다'), stopTimeoutMs: 20_000,
    oliveLink: { periods: { reconnectMinMs: 60_000, materialReloadMs: 60_000 }, connect: () => { throw new Error('no supervisor in this test'); }, readFile: path => files[path]! } }, { userId: bot });
  try {
    await waitFor(() => trace.count('commands_registered') === 1);
    // 물음은 나갔지만 그 물음이 가리키는 부탁은 기록에 없다.
    await local.db.query(`INSERT INTO outbox(id, owner_id, scope, policy_revision, idempotency_key, payload, available_at, created_at, service_ids, message_key, page_index, state, external_id)
      VALUES ('00000000-0000-4000-8000-000000000001', 'fixture-owner', '{}', 'r1', 'front-close-ask:800001', '{"kind":"message","channel":"fixture-chat","content":"물음"}', 0, 0, '[]', 'front-close-ask:800001', 0, 'sent', '800009')`);
    // 켜져 있을 때 남긴 물음이 아직 나가지 않았다.
    await local.db.query(`INSERT INTO outbox(id, owner_id, scope, policy_revision, idempotency_key, payload, available_at, created_at, service_ids, message_key, page_index)
      VALUES ('00000000-0000-4000-8000-000000000002', 'fixture-owner', '{"kind":"channel","guild":"fixture-guild","channel":"fixture-chat","parent":null}', 'r1', 'front-close-ask:800002',
        '{"kind":"message","channel":"fixture-chat","content":"물음","classification":"safe_summary"}', 0, 0, '[]', 'front-close-ask:800002', 0)`);
    const say = (id: string, text: string, to: string) => live.gw.dispatch(live.gw.latest, Number(id) - 800_000, 'MESSAGE_CREATE', { id, type: 19, channel_id: 'fixture-chat', guild_id: 'fixture-guild', author: { id: 'fixture-owner' },
      content: '<@' + bot + '> ' + text, mentions: [{ id: bot }], message_reference: { type: 0, message_id: to, channel_id: 'fixture-chat', guild_id: 'fixture-guild' } });
    say('800010', '무시해 줘', '800005');
    say('800011', '닫아 줘', '800009');
    const told = async () => (await local.db.query<{ content: string }>("SELECT payload->>'content' AS content FROM outbox WHERE idempotency_key IN ('front:800010', 'front:800011') ORDER BY idempotency_key")).rows.map(row => row.content);
    await waitFor(async () => (await told()).length === 2, 20_000);
    const ask = async () => (await local.db.query<{ state: string }>("SELECT state FROM outbox WHERE idempotency_key = 'front-close-ask:800002'")).rows[0]!.state;
    await waitFor(async () => ['sent', 'blocked'].includes(await ask()), 20_000);
    // 배우기를 켠 봇이 글만 남기고 내려간 취소. 이어받은 봇이 그 글을 낸다.
    const { actor, scope } = event('800012');
    const [at, input] = [Date.now(), crypto.randomUUID()];
    await insertInput(local.db, { messageId: '800012', scope, actorId: actor, sourceRef: 'front-raw/' + crypto.randomUUID(), sourceDigest: 'e'.repeat(64), receivedAt: at, stopGeneration: 0 }, at, input);
    await local.db.query("INSERT INTO controls(key, value) VALUES ('front-cancel-mark:800013', $1::jsonb)",
      [JSON.stringify({ channel: scope.channel, input, target: '800012', step: 'text', since: at, next: 0, attempt: 0, replied: true, ignored: true, learned: true })]);
    const inherited = async () => (await local.db.query<{ body: string }>("SELECT payload->>'content' AS body FROM outbox WHERE idempotency_key = 'front:800013'")).rows[0]?.body;
    await waitFor(async () => (await inherited()) !== undefined, 20_000);
    const metrics = (await (await fetch('http://127.0.0.1:' + live.publisher.ports.app + '/metrics')).text()).split('\n').map(line => line.split(' ')[0]!).filter(name => name && !name.startsWith('#'));
    return { told: await told(), ask: await ask(), inherited: await inherited(), metrics, events: trace.events.filter(item => /^front_(?:learn|close)/.test(item.name)).map(item => item.name) };
  } finally { await live.close(); }
}
test('진입점: 셋이 꺼진 봇은 기록과 지표를 더하지 않고 답장 "무시해 줘"와 "닫아 줘"를 보통 말로 받고, 발송을 기다리던 물음을 보내지 않는다. 켠 봇은 둘을 받고 배움 표시의 지표만 더한다', async () => {
  const off = await entry(false);
  const on = await entry(true);
  assert.deepEqual([off.events, off.told], [[], ['지금은 부탁을 받을 수 없어요.', '지금은 부탁을 받을 수 없어요.']]);
  assert.deepEqual(on.events, ['front_learn_mode', 'front_learn_pull_mode', 'front_close_pull_mode', 'front_close_pull']);
  assert.deepEqual(on.told, ['무시할 말을 찾지 못했어요. 그 말이나 제 답에 답장으로 다시 보내 주세요.', 'PR을 닫지 못했어요. GitHub에서 직접 닫아 주세요.']);
  assert.deepEqual([off.ask, on.ask], ['blocked', 'sent']);
  // 배우기를 끈 봇이 늘 내던 글이다. 상수를 가져다 쓰면 그 상수가 바뀌어도 통과한다.
  const plain = '취소를 받았을 때 제 기록의 마지막 부탁은 이미 답이나 안내가 나갔거나 취소한 상태였어요. 남은 일이 있으면 멈추도록 취소를 적었어요.';
  const closeOnly = await entry(false, true);
  assert.deepEqual([off.inherited, closeOnly.inherited, on.inherited], [plain, plain, IGNORED_TEXT + ' ' + UNLEARNED_TEXT]);
  // 두 봇에 함께 더해진 지표는 둘을 견줘서는 드러나지 않는다.
  assert.ok(off.metrics.includes('homelab_bot_front_input_cancels_total'));
  assert.deepEqual(off.metrics.filter(name => /^homelab_bot_(?:front_)?(?:learn|close)/.test(name)), []);
  assert.deepEqual(on.metrics.filter(name => !/^homelab_bot_learn_(?:fetch|mark)_total\{/.test(name)), off.metrics);
  assert.ok(on.metrics.length > off.metrics.length);
});
