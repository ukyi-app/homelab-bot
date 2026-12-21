import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { X509Certificate } from 'node:crypto';
import { ConfigError, loadPublisherConfig } from '../src/config.js';
import { encodeFrame, FRAME_MAX_BODY_BYTES, FrameDecoder } from '../src/olive-framing.js';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dataLinkOf, loadOliveLinkMaterial, OLIVE_LINK_ENVIRONMENTS, OLIVE_LINK_FILE_KEYS, oliveLinkConfig, oliveLinkSwitch, readDataLink,
  readOliveLinkMaterial } from '../src/olive-link-config.js';
import type { OliveLinkSettings } from '../src/olive-link-config.js';
import { checkSupervisor, prepareFrontDoorMaterial } from '../src/olive-tls.js';
import { CLIENT_AUTH, FRONT_DOOR_NS, makePki, SERVER_AUTH, SUPERVISOR_DNS, SUPERVISOR_URI } from './olive-link-certs.js';

// O08 F3a 링크의 순수 부분: 바이트 틀(감독 쪽 틀과 같은 바이트·거절 경계), 감독·현관 인증서 판정, 스위치와 켰을 때만 읽는 설정.

const utf8 = (text: string) => Buffer.from(text, 'utf8');
const framed = (text: string) => { const r = encodeFrame(utf8(text)); assert.ok(r.ok); return Buffer.from(r.frame); };
const prefix = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };

test('틀: 접두는 봉투 바이트 수의 4바이트 big-endian이고 한 조각에 든 여러 틀과 1바이트씩 나뉜 틀을 같게 자른다', () => {
  const a = framed('{"a":1}');
  assert.deepEqual([...a.subarray(0, 4)], [0, 0, 0, 7]);
  const both = Buffer.concat([a, framed('[true,null,"x"]')]);
  const whole = new FrameDecoder().push(both);
  assert.equal(whole.rejected, null);
  assert.deepEqual(whole.envelopes.map(e => e.value), [{ a: 1 }, [true, null, 'x']]);
  const decoder = new FrameDecoder();
  const values: unknown[] = [];
  for (const byte of both) {
    const step = decoder.push(Uint8Array.of(byte));
    assert.equal(step.rejected, null);
    values.push(...step.envelopes.map(e => e.value));
  }
  assert.deepEqual(values, [{ a: 1 }, [true, null, 'x']]);
  assert.deepEqual(decoder.end(), { envelopes: [], rejected: null });
});

test('틀: 64KiB 정확히는 받고 +1은 본문 버퍼를 잡기 전에 거절한다, 길이 0도 거절한다', () => {
  const body = `"${'a'.repeat(FRAME_MAX_BODY_BYTES - 2)}"`;
  assert.equal(utf8(body).length, 65_536);
  const ok = new FrameDecoder().push(framed(body));
  assert.equal(ok.rejected, null);
  assert.equal(ok.envelopes.length, 1);
  assert.deepEqual(encodeFrame(new Uint8Array(65_537)), { ok: false, reason: 'frame_too_large' });
  assert.deepEqual(encodeFrame(new Uint8Array(0)), { ok: false, reason: 'frame_empty' });
  const big = new FrameDecoder();
  assert.equal(big.push(prefix(65_537)).rejected, 'frame_too_large');
  assert.equal(big.heldBytes(), 4);
  assert.equal(new FrameDecoder().push(prefix(0)).rejected, 'frame_empty');
  // 자격 값 틀(첫 바이트 0x01)은 봉투로 해석하지 않고 같은 자리에서 거절한다.
  assert.equal(new FrameDecoder().push(Uint8Array.of(1, 0, 0, 5)).rejected, 'frame_too_large');
});

test('틀: 중복 키(이스케이프를 풀어 같은 이름 포함)·깊이 17·깨진 UTF-8·문법 오류를 거절하고 다시 동기화하지 않는다', () => {
  const reject = (bytes: Buffer) => new FrameDecoder().push(bytes).rejected;
  assert.equal(reject(framed('{"a":1,"a":2}')), 'frame_duplicate_key');
  assert.equal(reject(framed('{"a":1,"\\u0061":2}')), 'frame_duplicate_key');
  assert.equal(reject(framed('{"x":{"a":1},"y":{"a":1}}')), null);
  const nest = (n: number) => '['.repeat(n) + ']'.repeat(n);
  assert.equal(reject(framed(nest(17))), null);
  assert.equal(reject(framed(nest(18))), 'frame_too_deep');
  assert.equal(reject(Buffer.concat([prefix(2), Buffer.from([0xc3, 0x28])])), 'frame_bad_utf8');
  assert.equal(reject(framed('{"a":01}')), 'frame_not_json');
  assert.equal(reject(framed('\ufeff{}')), 'frame_not_json');
  // 거절 앞의 온전한 틀은 돌려주고, 거절 뒤에는 온전한 틀이 와도 받지 않는다.
  const decoder = new FrameDecoder();
  const step = decoder.push(Buffer.concat([framed('{"ok":1}'), framed('{"a":1,"a":1}'), framed('{"after":1}')]));
  assert.deepEqual(step.envelopes.map(e => e.value), [{ ok: 1 }]);
  assert.equal(step.rejected, 'frame_duplicate_key');
  assert.deepEqual(decoder.push(framed('{"later":1}')), { envelopes: [], rejected: 'frame_duplicate_key' });
  const cut = new FrameDecoder();
  cut.push(framed('{"a":1}').subarray(0, 6));
  assert.equal(cut.end().rejected, 'frame_truncated');
  assert.equal(cut.push(framed('{}')).rejected, 'frame_truncated');
});

const now = Date.now();
const pki = makePki();
const trust = [new X509Certificate(pki.ca.pem)];
const expect = { uri: SUPERVISOR_URI, dnsName: SUPERVISOR_DNS };
const peer = (cert: { der: Buffer }, authorized = true) => checkSupervisor(authorized, cert.der, trust, expect, now);

test('TLS 신원: 감독 URI·DNS SAN 하나·서버 용도만 받고, 틀린 감독 URI·DNS SAN 둘·클라이언트 용도·현관 신원은 거절한다', () => {
  assert.equal(peer(pki.supervisor()).ok, true);
  const reason = (cert: { der: Buffer }, authorized = true) => { const r = peer(cert, authorized); return r.ok ? 'ok' : r.reason; };
  assert.equal(reason(pki.supervisor({ uris: ['spiffe://olive.internal/ns/olive-other/supervisor'] })), 'identity_mismatch');
  assert.equal(reason(pki.supervisor({ dns: [SUPERVISOR_DNS, 'other.svc'] })), 'dns_san_mismatch');
  assert.equal(reason(pki.supervisor({ dns: ['other.svc'] })), 'dns_san_mismatch');
  assert.equal(reason(pki.supervisor({ ekus: [CLIENT_AUTH] })), 'usage_mismatch');
  assert.equal(reason(pki.supervisor({ ekus: [SERVER_AUTH, CLIENT_AUTH] })), 'usage_mismatch');
  assert.equal(reason(pki.supervisor({ ekus: undefined })), 'usage_mismatch');
  assert.equal(reason(pki.supervisor({ uris: ['spiffe://olive.internal/ns/olive-control/front-door'] })), 'identity_mismatch');
  assert.equal(reason(pki.supervisor({ uris: ['spiffe://olive.internal/ns/olive-control/executor/supervisor'] })), 'identity_mismatch');
  assert.equal(reason(pki.supervisor({ uris: [SUPERVISOR_URI, SUPERVISOR_URI] })), 'uri_san_count');
  assert.equal(reason(pki.supervisor({ uris: ['spiffe://olive.internal/supervisor'] })), 'uri_san_malformed');
  assert.equal(reason(pki.supervisor({ ips: [[127, 0, 0, 1]] })), 'unexpected_san');
  assert.equal(reason(pki.supervisor({ notBefore: now - 7200_000, notAfter: now - 1 })), 'expired');
  assert.equal(reason(pki.supervisor(), false), 'chain_unverified');
  assert.equal(reason(makePki('other-ca').supervisor()), 'chain_unverified');
  assert.equal(reason(pki.ca), 'certificate_is_ca');
});

const material = (over: Partial<{ cert: string; key: string; trust: string }> = {}, namespace = FRONT_DOOR_NS) => {
  const leaf = pki.frontDoor();
  const r = prepareFrontDoorMaterial({ certificatePem: over.cert ?? leaf.pem, privateKeyPem: over.key ?? leaf.keyPem, trustBundlePem: over.trust ?? pki.ca.pem }, namespace, now);
  return r.ok ? 'ok' : r.reason;
};

test('TLS 재료: 현관 leaf는 클라이언트 용도·현관 URI(설정한 네임스페이스)·DNS SAN 없음·키 짝·묶음 발급만 받는다', () => {
  assert.equal(material(), 'ok');
  assert.equal(material({}, 'other-ns'), 'certificate_shape');
  const other = pki.frontDoor({ ekus: [SERVER_AUTH] });
  assert.equal(material({ cert: other.pem, key: other.keyPem }), 'certificate_shape');
  const dns = pki.frontDoor({ dns: ['front.svc'] });
  assert.equal(material({ cert: dns.pem, key: dns.keyPem }), 'certificate_shape');
  assert.equal(material({ key: pki.frontDoor().keyPem }), 'key_mismatch');
  assert.equal(material({ trust: '' }), 'trust_empty');
  assert.equal(material({ trust: pki.supervisor().pem }), 'trust_not_ca');
  assert.equal(material({ trust: makePki('other-ca').ca.pem }), 'certificate_not_from_trust');
  assert.equal(material({ key: 'not a key' }), 'key_unreadable');
});

test('스위치: 없음·off는 꺼짐, on은 클러스터 이름이 vm·prod 중 하나와 글자까지 같을 때만 켜짐, 그 밖은 기동 거절', () => {
  assert.deepEqual([...OLIVE_LINK_ENVIRONMENTS].sort(), ['prod', 'vm']);
  assert.ok(Object.isFrozen(OLIVE_LINK_ENVIRONMENTS));
  const read: string[] = [];
  const env = (base: Record<string, string>) => new Proxy(base, { get: (target, key) => { if (typeof key === 'string') read.push(key); return target[key as string]; } });
  assert.deepEqual(oliveLinkSwitch(env({})), { on: false, problems: [] });
  assert.deepEqual(oliveLinkSwitch(env({ OLIVE_LINK: 'off', OLIVE_LINK_ENVIRONMENT: 'staging' })), { on: false, problems: [] });
  assert.deepEqual([...new Set(read)], ['OLIVE_LINK']);
  for (const name of ['vm', 'prod']) assert.deepEqual(oliveLinkSwitch({ OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: name }), { on: true, problems: [] });
  for (const raw of ['', 'true', 'ON', ' on']) assert.deepEqual(oliveLinkSwitch({ OLIVE_LINK: raw }), { on: false, problems: ['OLIVE_LINK(invalid)'] });
  assert.deepEqual(oliveLinkSwitch({ OLIVE_LINK: 'on' }), { on: false, problems: ['OLIVE_LINK_ENVIRONMENT(missing)'] });
  for (const name of ['staging', 'prod-vm', 'VM', ' vm', 'vm ', 'PROD', 'prod ', '']) {
    assert.deepEqual(oliveLinkSwitch({ OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: name }), { on: false, problems: ['OLIVE_LINK_ENVIRONMENT(not_allowed)'] });
  }
});

const ON = { OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm', OLIVE_LINK_SUPERVISOR_HOST: 'supervisor.olive-control.svc', OLIVE_LINK_SUPERVISOR_PORT: '7443',
  OLIVE_LINK_SUPERVISOR_NAMESPACE: 'olive-control', OLIVE_LINK_SUPERVISOR_DNS_NAME: 'supervisor.olive-control.svc', OLIVE_LINK_FRONT_DOOR_NAMESPACE: 'homelab-bot',
  OLIVE_LINK_POLICY_REVISION: 'policy-7', OLIVE_LINK_TLS_TRUST_FILE: '/etc/olive/tls/ca.crt', OLIVE_LINK_TLS_CERT_FILE: '/etc/olive/tls/tls.crt',
  OLIVE_LINK_TLS_KEY_FILE: '/etc/olive/tls/tls.key', OLIVE_LINK_SIGNING_KEY_FILE: '/etc/olive/v2/front-door.key', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/etc/olive/v2/supervisor.pub' };

test('설정: 켰을 때 값을 모두 읽고, 빠지거나 틀린 값·상대 경로는 키 이름으로만 거절한다', () => {
  const problems: string[] = [];
  const settings = oliveLinkConfig(ON, problems);
  assert.deepEqual(problems, []);
  assert.equal(settings?.supervisorPort, 7443);
  assert.equal(settings?.files.OLIVE_LINK_TLS_KEY_FILE, '/etc/olive/tls/tls.key');
  const bad: string[] = [];
  assert.equal(oliveLinkConfig({ ...ON, OLIVE_LINK_SUPERVISOR_PORT: '70000', OLIVE_LINK_TLS_CERT_FILE: 'tls.crt', OLIVE_LINK_POLICY_REVISION: undefined,
    OLIVE_LINK_FRONT_DOOR_NAMESPACE: 'Bad_NS' }, bad), null);
  assert.deepEqual(bad, ['OLIVE_LINK_SUPERVISOR_PORT(invalid)', 'OLIVE_LINK_FRONT_DOOR_NAMESPACE(invalid)', 'OLIVE_LINK_POLICY_REVISION(missing)',
    'OLIVE_LINK_TLS_CERT_FILE(invalid)']);
  assert.ok(!bad.join().includes('70000'));
});

test('설정: 꺼져 있으면 OLIVE_LINK 밖의 올리브 값을 읽지 않고, 틀린 값이 있어도 거절하지 않는다', () => {
  const read: string[] = [];
  const env = (base: Record<string, string>) => new Proxy(base, { get: (target, key) => { if (typeof key === 'string') read.push(key); return target[key as string]; } });
  const problems: string[] = [];
  assert.equal(oliveLinkConfig(env({ OLIVE_LINK_SUPERVISOR_PORT: 'x', OLIVE_LINK_TLS_KEY_FILE: 'relative' }), problems), null);
  assert.equal(oliveLinkConfig(env({ OLIVE_LINK: 'off', OLIVE_LINK_ENVIRONMENT: 'prod', OLIVE_LINK_SUPERVISOR_PORT: 'x' }), problems), null);
  assert.deepEqual(problems, []);
  assert.deepEqual([...new Set(read)], ['OLIVE_LINK']);
});

test('설정: 게시 서버 설정에서 꺼짐이면 oliveLink 칸이 없고, on인데 이름이 vm·prod 밖이면 기동을 거절한다', () => {
  const base = { DATABASE_URL: 'postgresql://u:p@db/x', DISCORD_BOT_TOKEN: 't', GRAFANA_READER_TOKEN: 't', HEALTHCHECKS_PING_URL: 'https://hc.example/x',
    GITHUB_REVIEW_WEBHOOK_SECRET: 'fixture-webhook-secret', WORKER_URL: 'http://worker:8080/', GRAFANA_URL: 'http://grafana/', KUBERNETES_API_URL: 'https://k8s/',
    WORKER_CONTROL_PRIVATE_KEY: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    RUNTIME_POLICIES: JSON.stringify({ revision: 'r1', owner: '100000000000000001', guild: '100000000000000002', conversationChannel: '100000000000000003',
      notificationChannel: '100000000000000004', dmEnabled: false, services: ['homelab-bot'] }) };
  const off = loadPublisherConfig(base, Date.now());
  assert.equal('oliveLink' in off, false);
  assert.throws(() => loadPublisherConfig({ ...base, ...ON, OLIVE_LINK_ENVIRONMENT: 'staging' }, Date.now()),
    (error: unknown) => error instanceof ConfigError && error.problems.includes('OLIVE_LINK_ENVIRONMENT(not_allowed)'));
  assert.ok(loadPublisherConfig({ ...base, ...ON }, Date.now()).oliveLink);
  assert.ok(loadPublisherConfig({ ...base, ...ON, OLIVE_LINK_ENVIRONMENT: 'prod' }, Date.now()).oliveLink);
});

test('재료: 키·인증서를 읽지 못하거나 꼴이 틀리면 기동을 거절한다(빈 키로 뜨지 않는다)', () => {
  const problems: string[] = [];
  const settings = oliveLinkConfig(ON, problems) as OliveLinkSettings;
  const leaf = pki.frontDoor();
  const own = generateKeyPairSync('ed25519');
  const supervisor = generateKeyPairSync('ed25519');
  const files: Record<string, string> = {
    '/etc/olive/tls/ca.crt': pki.ca.pem, '/etc/olive/tls/tls.crt': leaf.pem, '/etc/olive/tls/tls.key': leaf.keyPem,
    '/etc/olive/v2/front-door.key': own.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    '/etc/olive/v2/supervisor.pub': supervisor.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
  const read = (over: Record<string, string | null>) => (path: string) => {
    const value = path in over ? over[path] : files[path];
    if (value === null || value === undefined) throw new Error('ENOENT');
    return value;
  };
  const loaded = loadOliveLinkMaterial(settings, read({}), Date.now());
  assert.equal(loaded.signingKey.asymmetricKeyType, 'ed25519');
  const problemsOf = (over: Record<string, string | null>) => {
    try { loadOliveLinkMaterial(settings, read(over), Date.now()); return []; }
    catch (error) { assert.ok(error instanceof ConfigError); return error.problems; }
  };
  assert.deepEqual(problemsOf({ '/etc/olive/tls/tls.key': null }), ['OLIVE_LINK_TLS_KEY_FILE(unreadable)']);
  assert.deepEqual(problemsOf({ '/etc/olive/v2/front-door.key': '' }), ['OLIVE_LINK_SIGNING_KEY_FILE(invalid)']);
  assert.deepEqual(problemsOf({ '/etc/olive/v2/supervisor.pub': own.publicKey.export({ type: 'spki', format: 'pem' }).toString() }),
    ['OLIVE_LINK_SUPERVISOR_KEY_FILE(own_key)']);
  // 감독 키 자리는 공개 키 PEM 한 블록만 받는다(createPublicKey는 인증서·개인 키에서도 공개 키를 꺼낸다).
  const spki = (key: KeyObject) => key.export({ type: 'spki', format: 'pem' }).toString();
  assert.deepEqual(problemsOf({ '/etc/olive/v2/supervisor.pub': leaf.pem }), ['OLIVE_LINK_SUPERVISOR_KEY_FILE(not_public)']);
  assert.deepEqual(problemsOf({ '/etc/olive/v2/supervisor.pub': supervisor.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }),
    ['OLIVE_LINK_SUPERVISOR_KEY_FILE(not_public)']);
  assert.deepEqual(problemsOf({ '/etc/olive/v2/supervisor.pub': spki(supervisor.publicKey) + spki(generateKeyPairSync('ed25519').publicKey) }),
    ['OLIVE_LINK_SUPERVISOR_KEY_FILE(not_public)']);
  assert.deepEqual(problemsOf({ '/etc/olive/v2/supervisor.pub': spki(generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey) }),
    ['OLIVE_LINK_SUPERVISOR_KEY_FILE(invalid)']);
  // 앞뒤 빈 줄(Helm 블록 끝)은 받는다.
  assert.deepEqual(problemsOf({ '/etc/olive/v2/supervisor.pub': '\n' + spki(supervisor.publicKey) + '\n\n' }), []);
  assert.deepEqual(problemsOf({ '/etc/olive/tls/tls.key': pki.frontDoor().keyPem }), ['OLIVE_LINK_TLS(key_mismatch)']);
});

test('재료 세대: 한 마운트 폴더의 ..data가 읽는 사이 바뀌면 그 폴더의 파일 키마다 generation_changed로 거절하고, 기동은 세 번까지 다시 읽는다. ..data가 없으면 보지 않는다', () => {
  const problems: string[] = [];
  const settings = oliveLinkConfig(ON, problems) as OliveLinkSettings;
  const leaf = pki.frontDoor();
  const files: Record<string, string> = {
    '/etc/olive/tls/ca.crt': pki.ca.pem, '/etc/olive/tls/tls.crt': leaf.pem, '/etc/olive/tls/tls.key': leaf.keyPem,
    '/etc/olive/v2/front-door.key': generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    '/etc/olive/v2/supervisor.pub': generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
  // 세대 조회는 읽기 앞뒤로 한 번씩이다. /etc/olive/tls만 ..data가 있고 /etc/olive/v2에는 없다.
  const once = readOliveLinkMaterial(settings, path => files[path]!, Date.now, undefined, (() => { let n = 0; return (dir: string) => dir === '/etc/olive/tls' ? (n++ === 0 ? '..a' : '..b') : null; })());
  assert.deepEqual(once, { kind: 'rejected', problems: ['OLIVE_LINK_TLS_TRUST_FILE(generation_changed)', 'OLIVE_LINK_TLS_CERT_FILE(generation_changed)',
    'OLIVE_LINK_TLS_KEY_FILE(generation_changed)'] });
  const steady = readOliveLinkMaterial(settings, path => files[path]!, Date.now, undefined, () => '..a');
  assert.equal(steady.kind, 'ok');
  assert.equal(readOliveLinkMaterial(settings, path => files[path]!, Date.now, undefined, () => null).kind, 'ok');
  // 기동: 첫 읽기가 두 세대에 걸쳐도 다음 읽기는 한 세대라 뜬다. 세 번 다 걸치면 거절한다.
  let reads = 0;
  const counting = (path: string) => { reads++; return files[path]!; };
  const shifting = () => { let n = 0; return (dir: string) => dir === '/etc/olive/tls' ? (n++ < 2 ? '..' + n : '..2') : null; };
  assert.equal(loadOliveLinkMaterial(settings, counting, Date.now(), shifting()).signingKey.asymmetricKeyType, 'ed25519');
  assert.equal(reads, 10);
  let n = 0;
  assert.throws(() => loadOliveLinkMaterial(settings, path => files[path]!, Date.now(), dir => dir === '/etc/olive/tls' ? '..' + n++ : null),
    (error: unknown) => error instanceof ConfigError && error.problems.every(p => p.endsWith('(generation_changed)')) && error.problems.length === 3);
  assert.equal(n, 6);
});

test('재료 세대 조회 실패: 파일은 읽히는데 ..data 조회만 EIO·EPERM으로 실패하면 그 폴더의 파일 키마다 generation_unreadable로 거절한다(기동은 다시 읽지 않는다). 링크 없음(ENOENT)·링크 아님(EINVAL)은 일반 폴더로 받는다', () => {
  const problems: string[] = [];
  const settings = oliveLinkConfig(ON, problems) as OliveLinkSettings;
  const leaf = pki.frontDoor();
  const files: Record<string, string> = {
    '/etc/olive/tls/ca.crt': pki.ca.pem, '/etc/olive/tls/tls.crt': leaf.pem, '/etc/olive/tls/tls.key': leaf.keyPem,
    '/etc/olive/v2/front-door.key': generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    '/etc/olive/v2/supervisor.pub': generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
  const fail = (code: string) => Object.assign(new Error(code), { code });
  // /etc/olive/tls의 ..data 조회만 실패시킨다. at: 몇 번째 조회부터 실패하는가(0이면 앞, 1이면 뒤 조회).
  const failing = (code: string, at = 0) => { let n = 0; return dataLinkOf(path => {
    if (path === '/etc/olive/tls/..data') { if (n++ >= at) throw fail(code); return '..a'; }
    throw fail('ENOENT');
  }); };
  let reads = 0;
  const read = (path: string) => { reads++; return files[path]!; };
  const tlsUnreadable = ['OLIVE_LINK_TLS_TRUST_FILE(generation_unreadable)', 'OLIVE_LINK_TLS_CERT_FILE(generation_unreadable)',
    'OLIVE_LINK_TLS_KEY_FILE(generation_unreadable)'];
  for (const [code, at] of [['EIO', 0], ['EPERM', 0], ['EIO', 1]] as const) {
    reads = 0;
    assert.deepEqual(readOliveLinkMaterial(settings, read, Date.now, undefined, failing(code, at)), { kind: 'rejected', problems: tlsUnreadable });
    assert.equal(reads, 5);
  }
  // 다시 읽기: 바뀐 파일이 있으면 같은 사유로 거절하고, 같은 바이트면 판정하지 않는다(경보 없음).
  const first = readOliveLinkMaterial(settings, read, Date.now, undefined, () => '..a');
  assert.equal(first.kind, 'ok');
  if (first.kind !== 'ok') return;
  const fresh = pki.frontDoor();
  const changed = (path: string) => path === '/etc/olive/tls/tls.crt' ? fresh.pem : path === '/etc/olive/tls/tls.key' ? fresh.keyPem : files[path]!;
  assert.deepEqual(readOliveLinkMaterial(settings, changed, Date.now, first.material.stamp, failing('EIO')), { kind: 'rejected', problems: tlsUnreadable });
  assert.deepEqual(readOliveLinkMaterial(settings, read, Date.now, first.material.stamp, failing('EIO')), { kind: 'unchanged' });
  // 기동: 세대가 바뀐 것과 달리 다시 읽어도 나아질 근거가 없어 한 번에 거절한다.
  reads = 0;
  assert.throws(() => loadOliveLinkMaterial(settings, read, Date.now(), failing('EIO')),
    (error: unknown) => error instanceof ConfigError && JSON.stringify(error.problems) === JSON.stringify(tlsUnreadable));
  assert.equal(reads, 5);
  for (const code of ['ENOENT', 'EINVAL']) assert.equal(readOliveLinkMaterial(settings, read, Date.now, undefined, failing(code)).kind, 'ok');
  // 실제 파일 시스템: ..data가 없거나 일반 파일이면 null, 심볼릭 링크면 대상 이름.
  const root = mkdtempSync(join(tmpdir(), 'olive-data-link-'));
  try {
    assert.equal(readDataLink(root), null);
    writeFileSync(join(root, '..data'), 'not a link');
    assert.equal(readDataLink(root), null);
    const linked = join(root, 'linked');
    mkdirSync(linked);
    symlinkSync('..2026_a', join(linked, '..data'));
    assert.equal(readDataLink(linked), '..2026_a');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('다시 읽기 판정: 문제 문자열은 기동 거절과 같고, 지문은 파일마다 SHA-256이며, 같은 바이트면 시계도 읽지 않고 unchanged다', () => {
  const problems: string[] = [];
  const settings = oliveLinkConfig(ON, problems) as OliveLinkSettings;
  const leaf = pki.frontDoor();
  const own = generateKeyPairSync('ed25519');
  const files: Record<string, string> = {
    '/etc/olive/tls/ca.crt': pki.ca.pem, '/etc/olive/tls/tls.crt': leaf.pem, '/etc/olive/tls/tls.key': leaf.keyPem,
    '/etc/olive/v2/front-door.key': own.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    '/etc/olive/v2/supervisor.pub': generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
  const read = (over: Record<string, string | null>) => (path: string) => {
    const value = path in over ? over[path] : files[path];
    if (value === null || value === undefined) throw new Error('ENOENT');
    return value;
  };
  let clockReads = 0;
  const clock = () => { clockReads++; return Date.now(); };
  const first = readOliveLinkMaterial(settings, read({}), clock);
  assert.equal(first.kind, 'ok');
  if (first.kind !== 'ok') return;
  assert.deepEqual(first.changed, [...OLIVE_LINK_FILE_KEYS]);
  for (const key of OLIVE_LINK_FILE_KEYS) assert.equal(first.material.stamp[key], createHash('sha256').update(files[settings.files[key]]!).digest('hex'));
  clockReads = 0;
  // 같은 바이트(새 문자열 객체)면 판정하지 않는다.
  const same = readOliveLinkMaterial(settings, path => files[path]!.slice(0), clock, first.material.stamp);
  assert.deepEqual([same, clockReads], [{ kind: 'unchanged' }, 0]);
  const fresh = pki.frontDoor();
  const changed = readOliveLinkMaterial(settings, read({ '/etc/olive/tls/tls.crt': fresh.pem, '/etc/olive/tls/tls.key': fresh.keyPem }), clock, first.material.stamp);
  assert.equal(changed.kind, 'ok');
  assert.deepEqual(changed.kind === 'ok' && changed.changed, ['OLIVE_LINK_TLS_CERT_FILE', 'OLIVE_LINK_TLS_KEY_FILE']);
  assert.equal(clockReads, 1);
  // 기동 거절(ConfigError)과 같은 문자열.
  const startup = (over: Record<string, string | null>) => {
    try { loadOliveLinkMaterial(settings, read(over), Date.now()); return []; }
    catch (error) { assert.ok(error instanceof ConfigError); return error.problems; }
  };
  for (const over of [{ '/etc/olive/tls/tls.key': null }, { '/etc/olive/v2/front-door.key': '' },
    { '/etc/olive/v2/supervisor.pub': own.publicKey.export({ type: 'spki', format: 'pem' }).toString() }, { '/etc/olive/tls/tls.key': fresh.keyPem },
    { '/etc/olive/tls/ca.crt': makePki('other-ca').ca.pem }, { '/etc/olive/tls/tls.crt': null, '/etc/olive/v2/supervisor.pub': null }] as Record<string, string | null>[]) {
    const verdict = readOliveLinkMaterial(settings, read(over), Date.now, first.material.stamp);
    assert.equal(verdict.kind, 'rejected');
    assert.deepEqual(verdict.kind === 'rejected' && [...verdict.problems], startup(over));
  }
  assert.deepEqual(startup({ '/etc/olive/tls/tls.crt': null, '/etc/olive/v2/supervisor.pub': null }),
    ['OLIVE_LINK_TLS_CERT_FILE(unreadable)', 'OLIVE_LINK_SUPERVISOR_KEY_FILE(unreadable)']);
  // 시계: 바뀐 파일을 판정할 때만 읽고, 유한한 수가 아니면 거절한다.
  assert.deepEqual(readOliveLinkMaterial(settings, read({ '/etc/olive/tls/tls.crt': fresh.pem }), () => Number.NaN, first.material.stamp),
    { kind: 'rejected', problems: ['OLIVE_LINK(clock_failed)'] });
  assert.deepEqual(readOliveLinkMaterial(settings, read({}), () => Number.NaN, first.material.stamp), { kind: 'unchanged' });
});
