import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import * as tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { parseAdminArgs, runAdmin } from '../src/admin.js';
import type { PublisherConfig } from '../src/config.js';
import { startPublisher } from '../src/main.js';
import type { LinkTimers } from '../src/olive-link.js';
import type { OliveLinkSettings } from '../src/olive-link-config.js';
import { fixture, localDatabase } from './helpers.js';
import { FRONT_DOOR_NS, makePki, SUPERVISOR_DNS, SUPERVISOR_NS } from './olive-link-certs.js';
import { publisherConfig } from './t20-harness.js';

// O08 F3a 운영 안전 근거: 스위치가 꺼진(기본) 게시 서버는 링크 연결·키 파일 읽기·링크 타이머가 0이고, olive-stop 보고가 F2와 바이트까지 같다.
// 운영 values에는 올리브 env가 없으므로 운영 이미지가 바뀌어도 이 경로만 돈다.

let database: Awaited<ReturnType<typeof localDatabase>> | undefined;
after(async () => { await database?.pg.close(); });

function spies() {
  const calls = { connect: 0, readFile: 0, timers: 0 };
  const timers: LinkTimers = {
    setTimeout: (fn, ms) => { calls.timers++; return setTimeout(fn, ms); },
    clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    setInterval: (fn, ms) => { calls.timers++; return setInterval(fn, ms); },
    clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
  };
  return { calls, timers };
}

async function boot(config: PublisherConfig, oliveLink: NonNullable<Parameters<typeof startPublisher>[1]['oliveLink']>) {
  database ??= await localDatabase();
  const logs: { event: string; fields: unknown }[] = [];
  const publisher = await startPublisher(config, { db: database.db, gatewayUrl: () => new Promise(() => {}), ports: { app: 0, alerts: 0 },
    serviceAccount: { tokenFile: '/nonexistent', caFile: null }, idleMs: 20, stopTimeoutMs: 3000, log: (event, fields) => { logs.push({ event, fields }); },
    oliveLink });
  return { publisher, logs };
}

test('꺼짐: 게시 서버를 띄우고 재료 다시 읽기 주기를 여러 번 넘겨도 링크 연결 0·키·인증서 파일 읽기 0·링크 타이머 0이고 기동 기록 첫 줄이 olive_link mode=off다', async () => {
  const { calls, timers } = spies();
  const { publisher, logs } = await boot(publisherConfig(), {
    connect: () => { calls.connect++; throw new Error('connect must not run'); },
    readFile: () => { calls.readFile++; throw new Error('readFile must not run'); },
    timers, periods: { materialReloadMs: 20, tickMs: 20 },
  });
  // 다시 읽기 주기(시험 값 20ms)의 열 배 넘게 띄워 둔다. 꺼짐에는 링크가 없으므로 주기가 와도 읽을 것이 없다.
  await new Promise(resolve => setTimeout(resolve, 250));
  const metrics = await (await fetch(`http://127.0.0.1:${publisher.ports.app}/metrics`)).text();
  assert.equal((await fetch(`http://127.0.0.1:${publisher.ports.app}/readyz`)).status, 200);
  await publisher.stop();
  assert.deepEqual(calls, { connect: 0, readFile: 0, timers: 0 });
  assert.deepEqual(logs[0], { event: 'olive_link', fields: { mode: 'off' } });
  assert.equal(logs.filter(l => l.event.startsWith('olive_link')).length, 1);
  assert.doesNotMatch(metrics, /olive_link|front_words\{/);
});

test('켜짐(대조군): 같은 주입 자리로 재료 파일 다섯 읽기·연결·타이머가 실제로 잡힌다', async () => {
  const { calls, timers } = spies();
  const pki = makePki();
  const leaf = pki.frontDoor();
  const keys = generateKeyPairSync('ed25519');
  const files: Record<string, string> = { '/t/ca': pki.ca.pem, '/t/crt': leaf.pem, '/t/key': leaf.keyPem,
    '/v/sign': keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    '/v/sup': generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString() };
  // 닫힌 임시 포트: 연결은 바로 거절되고 링크는 다시 붙기를 예약한다.
  const probe = createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const settings: OliveLinkSettings = { supervisorHost: '127.0.0.1', supervisorPort: port, supervisorNamespace: SUPERVISOR_NS, supervisorDnsName: SUPERVISOR_DNS,
    frontDoorNamespace: FRONT_DOOR_NS, policyRevision: 'policy-7', files: { OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt',
      OLIVE_LINK_TLS_KEY_FILE: '/t/key', OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' } };
  const { publisher, logs } = await boot(publisherConfig({ oliveLink: settings }), {
    connect: options => { calls.connect++; return tls.connect(options); },
    readFile: path => { calls.readFile++; return files[path]!; },
    timers, periods: { reconnectMinMs: 10_000, materialReloadMs: 200 },
  });
  const booted = calls.readFile;
  const deadline = Date.now() + 5000;
  while (!logs.some(l => l.event === 'olive_link_closed') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  // 같은 주입 자리의 readFile로 주기마다 다섯을 다시 읽는다(같은 내용이라 기록은 없다).
  while (calls.readFile < booted + 10 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  let metrics = '';
  // 끝난 말은 루프의 첫 바퀴가 센다. 그 전의 수집에는 계열이 없다.
  while (!metrics.includes('front_words{') && Date.now() < deadline) metrics = await (await fetch(`http://127.0.0.1:${publisher.ports.app}/metrics`)).text();
  await publisher.stop();
  assert.match(metrics, /homelab_bot_front_words\{result="unanswered"\} 0\n/);
  assert.deepEqual(logs[0], { event: 'olive_link', fields: { mode: 'on' } });
  assert.equal(booted, 5);
  assert.ok(calls.readFile >= 15, String(calls.readFile));
  assert.equal(calls.readFile % 5, 0);
  assert.equal(calls.connect, 1);
  // 박자·다시 읽기 주기·재연결 셋.
  assert.ok(calls.timers >= 3);
  assert.equal(logs.filter(l => l.event.startsWith('olive_link_material')).length, 0);
  assert.match(metrics, /homelab_bot_olive_link_agreed 0\n/);
  assert.match(metrics, /homelab_bot_olive_link_material_rejecting 0\n/);
});

// F2(#166)의 olive-stop 보고. 이 PR은 관리 진입점을 바꾸지 않으므로 같은 바이트여야 한다(homelab CLI가 이 JSON을 읽는다).
test('꺼짐: olive-stop status/on/off/status 보고 JSON이 F2와 바이트 단위로 같다', async () => {
  const local = await localDatabase();
  try {
    const f = await fixture(local.db);
    const run = async (...argv: string[]) => { const r = await runAdmin(f.store, parseAdminArgs(argv)); return [r.code, JSON.stringify(r.report)]; };
    assert.deepEqual(await run('olive-stop', 'status'), [0, '{"schema":"homelab-bot-admin/v1","command":"olive-stop status","result":"stop_status","stop":{"state":"absent"}}']);
    assert.deepEqual(await run('olive-stop', 'on'), [0, '{"schema":"homelab-bot-admin/v1","command":"olive-stop on","result":"stopped","stop":{"state":"recorded","generation":1,"phase":"stopped","stopped":true}}']);
    assert.deepEqual(await run('olive-stop', 'on'), [0, '{"schema":"homelab-bot-admin/v1","command":"olive-stop on","result":"already_stopped","stop":{"state":"recorded","generation":1,"phase":"stopped","stopped":true}}']);
    assert.deepEqual(await run('olive-stop', 'off'), [0, '{"schema":"homelab-bot-admin/v1","command":"olive-stop off","result":"released","stop":{"state":"recorded","generation":1,"phase":"released","stopped":false}}']);
    assert.deepEqual(await run('olive-stop', 'off'), [0, '{"schema":"homelab-bot-admin/v1","command":"olive-stop off","result":"not_stopped","stop":{"state":"recorded","generation":1,"phase":"released","stopped":false}}']);
    assert.deepEqual(await run('olive-stop', 'status'), [0, '{"schema":"homelab-bot-admin/v1","command":"olive-stop status","result":"stop_status","stop":{"state":"recorded","generation":1,"phase":"released","stopped":false}}']);
  } finally { await local.pg.close(); }
});

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const sources = readdirSync(SRC).filter(name => name.endsWith('.ts')).map(name => ({ name, text: readFileSync(SRC + name, 'utf8') }));

test('정적: node:tls를 가져오는 모듈은 olive-link.ts 하나이고, 게시 서버는 스위치를 지나야만 링크와 재료 읽기를 만든다', () => {
  const tlsImporters = sources.filter(s => /from '(?:node:)?tls'/.test(s.text)).map(s => s.name);
  assert.deepEqual(tlsImporters, ['olive-link.ts']);
  const linkImporters = sources.filter(s => /from '\.\/olive-link\.js'/.test(s.text)).map(s => s.name);
  assert.deepEqual(linkImporters, ['main.ts']);
  const main = sources.find(s => s.name === 'main.ts')!.text;
  assert.equal(main.match(/new OliveLink\(/g)?.length, 1);
  assert.equal(main.match(/loadOliveLinkMaterial\(/g)?.length, 1);
  assert.match(main, /const oliveLink = config\.oliveLink \? new OliveLink\(config\.oliveLink,\n\s+loadOliveLinkMaterial\(config\.oliveLink, readOliveFile, now\(\)\),\n\s+\{ db: deps\.db, store, log, now, readFile: readOliveFile,/);
  // 다시 읽기의 타이머는 링크 안에만 있다. 조립은 다시 읽기를 따로 띄우지 않는다.
  assert.doesNotMatch(main, /readOliveLinkMaterial|materialReloadMs/);
  assert.deepEqual(sources.filter(s => /readOliveLinkMaterial\(/.test(s.text)).map(s => s.name).sort(), ['olive-link-config.ts', 'olive-link.ts']);
  // 관리 진입점(olive-stop)은 링크를 모른다. 걸기·풀기 결과는 원장만으로 정해진다.
  for (const name of ['admin.ts', 'admin-main.ts']) assert.doesNotMatch(sources.find(s => s.name === name)!.text, /olive-link/);
});
