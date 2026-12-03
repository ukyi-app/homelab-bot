import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, X509Certificate } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tls from 'node:tls';
import { parseAdminArgs, runAdmin } from '../src/admin.js';
import { ConfigError } from '../src/config.js';
import type { Database } from '../src/database.js';
import { readLinkJobs } from '../src/front-link-jobs.js';
import { freshIds, NonceBook, seal, verify } from '../src/olive-control.js';
import { encodeFrame, FrameDecoder } from '../src/olive-framing.js';
import { OliveLink } from '../src/olive-link.js';
import type { LinkPeriods, LinkTimers } from '../src/olive-link.js';
import { loadOliveLinkMaterial } from '../src/olive-link-config.js';
import type { OliveLinkSettings } from '../src/olive-link-config.js';
import { Store } from '../src/store.js';
import { localDatabase } from './helpers.js';
import { FRONT_DOOR_NS, issue, makePki, SUPERVISOR_DNS, SUPERVISOR_NS } from './olive-link-certs.js';
import type { Issued, Pki } from './olive-link-certs.js';

// O08 F3c 재료 다시 읽기(D-231): 링크가 주기마다 재료 파일 다섯을 기동과 같은 판정으로 다시 읽고, 바뀌고 한 벌로 맞을 때만 통째로 바꿔
// 새 재료로 다시 붙는다. 루프백 임시 포트의 실제 TLS 1.3 위에서 감독 대역이 현관이 낸 인증서(지문)와 인사의 서명 키를 본다.
// 시계는 now 포트(가짜), 파일은 readFile 포트가 읽는 표이고, 첫 시험만 임시 폴더의 실제 파일과 kubelet 꼴 심볼릭 링크다.
// 한계: 감독 대역이 이 저장소의 seal·verify를 쓴다. kubelet의 실제 갱신 지연·subPath 여부는 여기서 볼 수 없다(차트 쪽 사실).

const POLICY = 'policy-7';
const HOUR = 3_600_000;
const PERIODS: Partial<LinkPeriods> = { reconnectMinMs: 20, reconnectMaxMs: 40, requestTimeoutMs: 2_000, tickMs: 20, materialReloadMs: 60 };
const supervisorKeys = generateKeyPairSync('ed25519');
const pem = (key: KeyObject, type: 'pkcs8' | 'spki') => key.export({ type, format: 'pem' }).toString();
const fingerprint = (cert: Issued) => new X509Certificate(cert.pem).fingerprint256;
// OpenSSL 기본 보안 수준이 받지 않는 키 길이(ee key too small). 자체 판정은 키 길이를 보지 않으므로 문맥 실패 시험의 재료가 된다.
const weakRsa = () => generateKeyPairSync('rsa', { modulusLength: 512 });

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > until) throw new Error('waitFor timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Frame = { header: { action: string; request_id: string }; body: Record<string, unknown> };

// 감독 쪽 연결 하나. 현관이 낸 leaf의 지문과 첫 인사의 서명 검증 결과를 남긴다.
class Side {
  readonly decoder = new FrameDecoder();
  readonly frames: Frame[] = [];
  readonly peer: string;
  // 감독이 본 현관 leaf의 발급 인증서 지문. 현관이 보낸 체인에서 먼저 찾고, 없으면 감독 저장소에서 찾는다(node:tls getPeerCertificate).
  readonly issuer: string;
  signed: string | null = null;
  constructor(readonly socket: tls.TLSSocket, readonly sup: FakeSupervisor) {
    this.peer = socket.getPeerX509Certificate()?.fingerprint256 ?? '';
    this.issuer = socket.getPeerCertificate(true).issuerCertificate?.fingerprint256 ?? '';
    socket.on('data', chunk => { for (const e of this.decoder.push(chunk).envelopes) this.receive(e.value as Frame); });
    socket.on('error', () => {});
  }
  send(action: string, body: unknown): void {
    const { requestId, nonce } = freshIds();
    const envelope = seal({ sender: 'supervisor', recipient: 'front-door', action, requestId, nonce, issuedAt: this.sup.now(), body }, this.sup.signKey);
    const r = encodeFrame(Buffer.from(JSON.stringify(envelope)));
    if (r.ok && !this.socket.destroyed) this.socket.write(r.frame);
  }
  // 인사를 sup.frontKey(감독이 믿는 현관 공개 키)로 검증한다. 다른 키로 서명했으면 답하지 않는다(실제 감독도 bad_signature로 버린다).
  checkHandshake(frame: Frame, key: KeyObject) {
    return verify(frame, { now: this.sup.now(), expectedRecipient: 'supervisor', publicKeyFor: s => s === 'front-door' ? key : undefined, handshake: 'none',
      intakeOpen: false, generations: { stop: { known: false }, execution: { known: false } }, awaiting: () => undefined, nonces: new NonceBook(this.sup.now) });
  }
  receive(frame: Frame): void {
    this.frames.push(frame);
    if (frame.header.action === 'handshake') {
      const v = this.checkHandshake(frame, this.sup.frontKey);
      this.signed = v.ok ? 'ok' : v.reason;
      if (v.ok) this.send('handshake_reply', { in_reply_to: frame.header.request_id, policy_revision: POLICY });
      return;
    }
    this.sup.onFrame?.(this, frame);
  }
  actions(): string[] { return this.frames.map(f => f.header.action); }
}

class FakeSupervisor {
  readonly sides: Side[] = [];
  server!: tls.Server;
  port = 0;
  onFrame?: (side: Side, frame: Frame) => void;
  // 감독 대역이 봉투에 서명하는 키. 감독 키 교체 시험만 바꾼다.
  signKey: KeyObject = supervisorKeys.privateKey;
  constructor(readonly trustPem: string, readonly cert: Issued, public frontKey: KeyObject, readonly now: () => number) {}
  async start(): Promise<void> {
    this.server = tls.createServer({ cert: this.cert.pem, key: this.cert.keyPem, ca: this.trustPem, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3' },
      socket => { this.sides.push(new Side(socket, this)); });
    this.server.on('tlsClientError', () => {});
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }
  async close(): Promise<void> {
    for (const side of this.sides) side.socket.destroy();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }
  last(): Side { return this.sides[this.sides.length - 1]!; }
}

type LogLine = { event: string; fields: Record<string, unknown> };
const FILES = { OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt', OLIVE_LINK_TLS_KEY_FILE: '/t/key',
  OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' };

// 하네스 없이 기동 판정만 보는 시험의 설정과 파일(감독에 붙지 않는다).
const START_SETTINGS: OliveLinkSettings = { supervisorHost: SUPERVISOR_DNS, supervisorPort: 7443, supervisorNamespace: SUPERVISOR_NS,
  supervisorDnsName: SUPERVISOR_DNS, frontDoorNamespace: FRONT_DOOR_NS, policyRevision: POLICY, files: FILES };
const startFiles = (pki: Pki): Record<string, string> => ({ '/t/ca': pki.ca.pem, '/v/sign': pem(generateKeyPairSync('ed25519').privateKey, 'pkcs8'),
  '/v/sup': pem(supervisorKeys.publicKey, 'spki') });

const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const fn of cleanup.reverse()) await fn().catch(() => {}); });

// 감독 서버는 A와 B 두 발급 기관을 받는다(묶음을 넓혀 B의 leaf로 옮기는 시험). 링크가 믿는 기관은 묶음 파일이 정한다.
async function harness(options: { now?: () => number; periods?: Partial<LinkPeriods>; db?: Pick<Database, 'query'>; store?: Store;
  pki?: Pki; front?: { publicKey: KeyObject; privateKey: KeyObject }; leaf?: (pki: Pki) => Issued; readFile?: (path: string) => string;
  files?: OliveLinkSettings['files']; timers?: LinkTimers; connect?: (options: tls.ConnectionOptions) => tls.TLSSocket } = {}) {
  const pki = options.pki ?? makePki('olive-test-ca');
  const other = makePki('olive-other-ca');
  const now = options.now ?? Date.now;
  const front = options.front ?? generateKeyPairSync('ed25519');
  const sup = new FakeSupervisor(pki.ca.pem + other.ca.pem, pki.supervisor(), front.publicKey, now);
  await sup.start();
  const leaf = (options.leaf ?? (p => p.frontDoor()))(pki);
  const files: Record<string, string> = { '/t/ca': pki.ca.pem, '/t/crt': leaf.pem, '/t/key': leaf.keyPem,
    '/v/sign': pem(front.privateKey, 'pkcs8'), '/v/sup': pem(supervisorKeys.publicKey, 'spki') };
  const broken = new Set<string>();
  const reads = { count: 0 };
  const readFile = options.readFile ?? ((path: string) => { reads.count++; if (broken.has(path)) throw new Error('EIO'); return files[path]!; });
  const settings: OliveLinkSettings = { supervisorHost: '127.0.0.1', supervisorPort: sup.port, supervisorNamespace: SUPERVISOR_NS, supervisorDnsName: SUPERVISOR_DNS,
    frontDoorNamespace: FRONT_DOOR_NS, policyRevision: POLICY, files: options.files ?? FILES };
  const logs: LogLine[] = [];
  const delays: number[] = [];
  // 아직 멈추지 않은 주기 타이머. stop() 뒤에 남으면 다시 읽기 주기가 프로세스를 붙든다.
  const intervals = new Set<unknown>();
  const timers: LinkTimers = {
    setTimeout: (fn, ms) => { delays.push(ms); return setTimeout(fn, ms); },
    clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    setInterval: (fn, ms) => { const handle = setInterval(fn, ms); intervals.add(handle); return handle; },
    clearInterval: handle => { intervals.delete(handle); clearInterval(handle as ReturnType<typeof setInterval>); },
  };
  const link = new OliveLink(settings, loadOliveLinkMaterial(settings, readFile, now()), {
    db: options.db ?? emptyDb, store: options.store ?? queryStore(options.db ?? emptyDb), log: (event, fields = {}) => { logs.push({ event, fields }); }, now, readFile,
    timers: options.timers ?? timers, connect: options.connect, periods: { ...PERIODS, ...options.periods } });
  link.start();
  cleanup.push(async () => { await link.stop(300); await sup.close(); });
  const events = (name: string) => logs.filter(l => l.event === name);
  const agreed = async (i: number, ms = 5000) => { await waitFor(() => sup.sides.length > i && sup.sides[i]!.signed === 'ok' && link.state() === 'agreed', ms); return sup.sides[i]!; };
  const metric = (name: string) => Number(new RegExp('^' + name.replace(/[{}"=]/g, c => '\\' + c) + ' (\\S+)$', 'm').exec(link.metrics())?.[1]);
  return { pki, other, sup, front, leaf, link, logs, files, broken, reads, delays, intervals, events, agreed, metric };
}
// 원장·작업 표 읽기에 빈 표를 준다(정지 따라잡기는 할 일이 없다).
const emptyDb: Pick<Database, 'query'> = { query: async <T>() => ({ rows: [] as T[] }) };
// 질의만 흉내 내는 DB 위의 Store. 링크는 Store가 필수라 원장 표 잠금 트랜잭션도 같은 질의 길로 흉내 낸다.
function queryStore(db: Pick<Database, 'query'>): Store {
  const tx: Database = { query: (sql, params) => db.query(sql, params), transaction: fn => fn(tx) };
  return new Store(tx, Date.now);
}

// kubelet 꼴 마운트: dir/..<세대>/<이름>, dir/..data → ..<세대>, dir/<이름> → ..data/<이름>. 갱신은 새 세대 폴더를 만들고 ..data를 rename으로 원자 교체한다.
function kubeletMount(dir: string, names: readonly string[]) {
  mkdirSync(dir);
  let linked = false;
  return (stamp: string, files: Record<string, string>) => {
    mkdirSync(join(dir, '..' + stamp));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, '..' + stamp, name), text);
    symlinkSync('..' + stamp, join(dir, '..data_tmp'));
    renameSync(join(dir, '..data_tmp'), join(dir, '..data'));
    if (!linked) for (const name of names) symlinkSync(join('..data', name), join(dir, name));
    linked = true;
  };
}

test('교체(..data 심볼릭 링크): 같은 Secret의 crt·key를 한 번에 바꾸면 reloaded 한 줄(files는 CERT·KEY), 옛 연결은 material_changed로 닫혀 실패로 세지 않고 처음 간격 뒤 새 leaf로 인사부터 한다. 같은 바이트로 다시 바꾸면 기록 0', async () => {
  const root = mkdtempSync(join(tmpdir(), 'olive-link-reload-'));
  try {
    // kubelet 꼴: tls/..<시각>/tls.crt, tls/..data → ..<시각>, tls/tls.crt → ..data/tls.crt. 갱신은 새 폴더를 만들고 ..data를 rename으로 원자 교체한다.
    const secret = join(root, 'tls');
    const trust = join(root, 'trust');
    mkdirSync(secret);
    mkdirSync(trust);
    const publish = (stamp: string, crt: string, key: string) => {
      mkdirSync(join(secret, '..' + stamp));
      writeFileSync(join(secret, '..' + stamp, 'tls.crt'), crt);
      writeFileSync(join(secret, '..' + stamp, 'tls.key'), key);
      symlinkSync('..' + stamp, join(secret, '..data_tmp'));
      renameSync(join(secret, '..data_tmp'), join(secret, '..data'));
    };
    const pki = makePki('olive-test-ca');
    const first = pki.frontDoor();
    const front = generateKeyPairSync('ed25519');
    publish('2026_a', first.pem, first.keyPem);
    symlinkSync('..data/tls.crt', join(secret, 'tls.crt'));
    symlinkSync('..data/tls.key', join(secret, 'tls.key'));
    writeFileSync(join(trust, 'ca-bundle.pem'), pki.ca.pem);
    writeFileSync(join(trust, 'supervisor-v2.pub'), pem(supervisorKeys.publicKey, 'spki'));
    writeFileSync(join(root, 'signing.key'), pem(front.privateKey, 'pkcs8'));
    const paths: Record<string, string> = { '/t/ca': join(trust, 'ca-bundle.pem'), '/t/crt': join(secret, 'tls.crt'), '/t/key': join(secret, 'tls.key'),
      '/v/sign': join(root, 'signing.key'), '/v/sup': join(trust, 'supervisor-v2.pub') };
    const h = await harness({ pki, front, readFile: path => readFileSync(paths[path]!, 'utf8'), periods: { reconnectMaxMs: 1_000 } });
    // 인사 직후 두 번 끊겨 재연결 간격이 늘어난 상태를 만든다.
    let side = await h.agreed(0);
    for (let i = 0; i < 2; i++) {
      const n = h.sup.sides.length;
      side.socket.destroy();
      side = await h.agreed(n);
    }
    assert.equal(side.peer, fingerprint(first));
    const before = { sides: h.sup.sides.length, delays: h.delays.length, closed: h.events('olive_link_closed').length };
    const second = pki.frontDoor();
    publish('2026_b', second.pem, second.keyPem);
    await waitFor(() => h.events('olive_link_material_reloaded').length === 1);
    const reloaded = h.events('olive_link_material_reloaded')[0]!.fields;
    assert.deepEqual(reloaded.files, ['OLIVE_LINK_TLS_CERT_FILE', 'OLIVE_LINK_TLS_KEY_FILE']);
    assert.equal(reloaded.notAfter, new X509Certificate(second.pem).validToDate.getTime());
    assert.deepEqual(h.events('olive_link_closed').slice(before.closed).map(l => l.fields), [{ connection: before.sides, reason: 'material_changed' }]);
    // 앞서 두 번 끊겨 다음 간격은 4배였지만, 재료 교체는 실패가 아니라 처음 간격이다.
    assert.deepEqual(h.delays.slice(before.delays, before.delays + 1), [PERIODS.reconnectMinMs]);
    const next = await h.agreed(before.sides);
    assert.equal(next.peer, fingerprint(second));
    assert.equal(next.actions()[0], 'handshake');
    assert.equal(h.events('olive_link_material_alert').length, 0);
    assert.equal(h.metric('homelab_bot_olive_link_material_reloads_total{result="replaced"}'), 1);
    assert.equal(h.metric('homelab_bot_olive_link_material_not_after_seconds'), Math.floor(new X509Certificate(second.pem).validToDate.getTime() / 1000));
    // 같은 바이트의 새 폴더로 다시 바꾼다: 기록·연결 변화 0.
    publish('2026_c', second.pem, second.keyPem);
    const reads = h.logs.length;
    await settle(PERIODS.materialReloadMs! * 4);
    assert.deepEqual(h.logs.slice(reads).filter(l => l.event.startsWith('olive_link_material') || l.event === 'olive_link_closed'), []);
    assert.equal(h.sup.sides.length, before.sides + 1);
    assert.equal(h.link.state(), 'agreed');
    // 교체가 건 처음 간격은 실패로 세지 않는다: 새 재료의 첫 실제 실패 뒤 간격도 기동 직후처럼 처음 간격이다.
    h.sup.last().socket.destroy();
    await h.agreed(before.sides + 1);
    assert.deepEqual(h.delays.slice(before.delays), [PERIODS.reconnectMinMs, PERIODS.reconnectMinMs]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('세대: 같은 ConfigMap의 신뢰 묶음과 감독 키를 읽는 사이 ..data가 바뀌면 generation_changed 경보로 후보를 버리고 옛 연결을 둔다. 다음 주기에 한 세대로 둘을 함께 바꾼다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'olive-link-generation-'));
  try {
    const pki = makePki('olive-test-ca');
    const leaf = pki.frontDoor();
    const front = generateKeyPairSync('ed25519');
    const publishTls = kubeletMount(join(root, 'tls'), ['tls.crt', 'tls.key']);
    const publishTrust = kubeletMount(join(root, 'trust'), ['ca-bundle.pem', 'supervisor-v2.pub']);
    publishTls('2026_a', { 'tls.crt': leaf.pem, 'tls.key': leaf.keyPem });
    publishTrust('2026_a', { 'ca-bundle.pem': pki.ca.pem, 'supervisor-v2.pub': pem(supervisorKeys.publicKey, 'spki') });
    writeFileSync(join(root, 'signing.key'), pem(front.privateKey, 'pkcs8'));
    // 세대는 설정 경로의 폴더에서 읽으므로 설정에 실제 경로를 넣는다.
    const files = { OLIVE_LINK_TLS_TRUST_FILE: join(root, 'trust', 'ca-bundle.pem'), OLIVE_LINK_TLS_CERT_FILE: join(root, 'tls', 'tls.crt'),
      OLIVE_LINK_TLS_KEY_FILE: join(root, 'tls', 'tls.key'), OLIVE_LINK_SIGNING_KEY_FILE: join(root, 'signing.key'),
      OLIVE_LINK_SUPERVISOR_KEY_FILE: join(root, 'trust', 'supervisor-v2.pub') };
    // 묶음을 읽은 직후 한 번, kubelet이 같은 ConfigMap의 새 세대를 낸다(감독 키는 새 세대에서 읽힌다).
    let between: (() => void) | null = null;
    const h = await harness({ pki, front, leaf: () => leaf, files, readFile: path => {
      const text = readFileSync(path, 'utf8');
      if (path === files.OLIVE_LINK_TLS_TRUST_FILE && between) { between(); between = null; }
      return text;
    } });
    const first = await h.agreed(0);
    const nextSup = generateKeyPairSync('ed25519');
    h.sup.signKey = nextSup.privateKey;
    between = () => publishTrust('2026_b', { 'ca-bundle.pem': pki.ca.pem + h.other.ca.pem, 'supervisor-v2.pub': pem(nextSup.publicKey, 'spki') });
    await waitFor(() => h.events('olive_link_material_alert').length + h.events('olive_link_material_reloaded').length >= 1);
    assert.deepEqual(h.events('olive_link_material_alert').map(l => l.fields),
      [{ reason: 'OLIVE_LINK_TLS_TRUST_FILE(generation_changed),OLIVE_LINK_SUPERVISOR_KEY_FILE(generation_changed)' }]);
    assert.equal(h.events('olive_link_material_reloaded').length, 0);
    assert.equal(h.events('olive_link_closed').length, 0);
    assert.equal(h.link.state(), 'agreed');
    await waitFor(() => h.events('olive_link_material_reloaded').length === 1);
    assert.deepEqual(h.events('olive_link_material_reloaded')[0]!.fields.files, ['OLIVE_LINK_TLS_TRUST_FILE', 'OLIVE_LINK_SUPERVISOR_KEY_FILE']);
    assert.equal(h.events('olive_link_material_alert').length, 1);
    const next = await h.agreed(1);
    assert.equal(next.peer, first.peer);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('찢어 읽기: 새 crt + 옛 key는 key_mismatch 경보, 연결은 그대로이고 끊겨 다시 붙어도 옛 leaf다. 짝 key가 오면 다음 주기에 교체한다', async () => {
  const h = await harness();
  const first = await h.agreed(0);
  const old = first.peer;
  const fresh = h.pki.frontDoor();
  h.files['/t/crt'] = fresh.pem;
  await waitFor(() => h.events('olive_link_material_alert').length >= 1);
  assert.deepEqual(h.events('olive_link_material_alert')[0]!.fields, { reason: 'OLIVE_LINK_TLS(key_mismatch)' });
  assert.equal(h.events('olive_link_closed').length, 0);
  assert.equal(h.link.state(), 'agreed');
  assert.equal(h.metric('homelab_bot_olive_link_material_rejecting'), 1);
  // 옛 재료가 통째로 남는다: 끊겨 다시 붙으면 옛 leaf로 인사한다.
  first.socket.destroy();
  const second = await h.agreed(1);
  assert.equal(second.peer, old);
  h.files['/t/key'] = fresh.keyPem;
  await waitFor(() => h.events('olive_link_material_reloaded').length === 1);
  assert.deepEqual(h.events('olive_link_material_reloaded')[0]!.fields.files, ['OLIVE_LINK_TLS_CERT_FILE', 'OLIVE_LINK_TLS_KEY_FILE']);
  const third = await h.agreed(2);
  assert.equal(third.peer, fingerprint(fresh));
  assert.ok(h.events('olive_link_material_alert').every(l => l.fields.reason === 'OLIVE_LINK_TLS(key_mismatch)'));
  assert.equal(h.metric('homelab_bot_olive_link_material_rejecting'), 0);
  assert.ok(h.metric('homelab_bot_olive_link_material_reloads_total{result="rejected"}') >= 1);
  assert.equal(h.metric('homelab_bot_olive_link_material_reloads_total{result="replaced"}'), 1);
});

test('묶음 밖 leaf: 다른 기관이 낸 leaf는 certificate_not_from_trust로 받지 않고, 묶음을 A+B로 넓힌 뒤 B의 leaf는 교체한다(D-211)', async () => {
  const h = await harness();
  const first = await h.agreed(0);
  const foreign = h.other.frontDoor();
  h.files['/t/crt'] = foreign.pem;
  h.files['/t/key'] = foreign.keyPem;
  await waitFor(() => h.events('olive_link_material_alert').length >= 1);
  assert.deepEqual(h.events('olive_link_material_alert')[0]!.fields, { reason: 'OLIVE_LINK_TLS(certificate_not_from_trust)' });
  assert.equal(h.events('olive_link_material_reloaded').length, 0);
  h.files['/t/ca'] = h.pki.ca.pem + h.other.ca.pem;
  await waitFor(() => h.events('olive_link_material_reloaded').length === 1);
  assert.deepEqual(h.events('olive_link_material_reloaded')[0]!.fields.files, ['OLIVE_LINK_TLS_TRUST_FILE', 'OLIVE_LINK_TLS_CERT_FILE', 'OLIVE_LINK_TLS_KEY_FILE']);
  const next = await h.agreed(1);
  assert.notEqual(next.peer, first.peer);
  assert.equal(next.peer, fingerprint(foreign));
});

test('읽기 오류: 키 파일 하나만 읽지 못하면 같은 주기에 맞게 바뀐 묶음도 받지 않고 옛 재료로 다시 붙으며, 읽히면 다음 주기에 묶음만 바꾼다', async () => {
  const h = await harness();
  const first = await h.agreed(0);
  const notAfter = h.metric('homelab_bot_olive_link_material_not_after_seconds');
  h.files['/t/ca'] = h.pki.ca.pem + h.other.ca.pem;
  h.broken.add('/t/key');
  await waitFor(() => h.events('olive_link_material_alert').length >= 1);
  assert.deepEqual(h.events('olive_link_material_alert')[0]!.fields, { reason: 'OLIVE_LINK_TLS_KEY_FILE(unreadable)' });
  first.socket.destroy();
  const second = await h.agreed(1);
  assert.equal(second.peer, first.peer);
  assert.equal(h.metric('homelab_bot_olive_link_material_not_after_seconds'), notAfter);
  assert.equal(h.metric('homelab_bot_olive_link_material_reloads_total{result="replaced"}'), 0);
  h.broken.delete('/t/key');
  await waitFor(() => h.events('olive_link_material_reloaded').length === 1);
  assert.deepEqual(h.events('olive_link_material_reloaded')[0]!.fields.files, ['OLIVE_LINK_TLS_TRUST_FILE']);
  await h.agreed(2);
});

test('서명 키: 꼴이 틀린 서명 키는 경보이고 같은 주기에 맞게 바뀐 leaf도 받지 않는다. own_key도 경보다. 서명 키만 바꾸면 다시 붙어 새 인사가 새 키로 서명된다', async () => {
  const h = await harness();
  const first = await h.agreed(0);
  const goodSign = h.files['/v/sign']!;
  const fresh = h.pki.frontDoor();
  h.files['/t/crt'] = fresh.pem;
  h.files['/t/key'] = fresh.keyPem;
  h.files['/v/sign'] = 'not a key';
  await waitFor(() => h.events('olive_link_material_alert').length >= 1);
  assert.deepEqual(h.events('olive_link_material_alert')[0]!.fields, { reason: 'OLIVE_LINK_SIGNING_KEY_FILE(invalid)' });
  first.socket.destroy();
  const second = await h.agreed(1);
  assert.equal(second.peer, first.peer);
  // 파일이 지금 재료로 돌아오면 경보가 그치고 거절 표시가 내려간다.
  Object.assign(h.files, { '/t/crt': h.leaf.pem, '/t/key': h.leaf.keyPem, '/v/sign': goodSign });
  await waitFor(() => h.metric('homelab_bot_olive_link_material_rejecting') === 0);
  const own = generateKeyPairSync('ed25519');
  h.files['/v/sign'] = pem(own.privateKey, 'pkcs8');
  h.files['/v/sup'] = pem(own.publicKey, 'spki');
  await waitFor(() => h.events('olive_link_material_alert').some(l => l.fields.reason === 'OLIVE_LINK_SUPERVISOR_KEY_FILE(own_key)'));
  assert.equal(h.events('olive_link_material_reloaded').length, 0);
  // 감독이 새 현관 공개 키를 먼저 받고(맞춤 절차), 봇의 서명 키 파일만 바뀐다.
  h.files['/v/sup'] = pem(supervisorKeys.publicKey, 'spki');
  h.sup.frontKey = own.publicKey;
  await waitFor(() => h.events('olive_link_material_reloaded').length === 1);
  assert.deepEqual(h.events('olive_link_material_reloaded')[0]!.fields.files, ['OLIVE_LINK_SIGNING_KEY_FILE']);
  assert.equal(h.events('olive_link_closed').at(-1)!.fields.reason, 'material_changed');
  const third = await h.agreed(2);
  assert.equal(third.signed, 'ok');
  assert.equal(third.peer, first.peer);
  const withOld = third.checkHandshake(third.frames[0]!, h.front.publicKey);
  assert.equal(withOld.ok ? 'ok' : withOld.reason, 'bad_signature');
});

test('만료: 새 재료 없이 자기 leaf가 만료되면 연결을 열지 않고 olive_link_no_material로 간격을 늘리며, 새 leaf를 받으면 늘어난 기다림 대신 처음 간격 뒤 붙는다', async () => {
  let clock = Date.now();
  const h = await harness({ now: () => clock, periods: { reconnectMaxMs: 5_000 }, leaf: p => p.frontDoor({ notAfter: Date.now() + HOUR }) });
  const first = await h.agreed(0);
  const notAfter = new X509Certificate(h.leaf.pem).validToDate.getTime();
  // 맺은 연결은 자기 leaf 만료로 닫지 않는다(감독이 정각에 닫는다). 여기서는 감독 대역이 끊는다.
  clock = notAfter;
  await settle(80);
  assert.equal(h.link.state(), 'agreed');
  const opened = h.events('olive_link_connected').length;
  first.socket.destroy();
  await waitFor(() => h.events('olive_link_no_material').length >= 3);
  assert.deepEqual(h.events('olive_link_no_material')[0]!.fields, { notAfter });
  assert.equal(h.sup.sides.length, 1);
  assert.equal(h.events('olive_link_connected').length, opened);
  assert.ok(h.delays.at(-1)! >= PERIODS.reconnectMinMs! * 8, String(h.delays));
  const before = h.delays.length;
  const fresh = h.pki.frontDoor();
  h.files['/t/crt'] = fresh.pem;
  h.files['/t/key'] = fresh.keyPem;
  await waitFor(() => h.events('olive_link_material_reloaded').length === 1);
  assert.deepEqual(h.delays.slice(before, before + 1), [PERIODS.reconnectMinMs]);
  const next = await h.agreed(1, 1_000);
  assert.equal(next.peer, fingerprint(fresh));
});

test('시계: 바뀐 파일을 판정할 때 now가 유한한 수가 아니면 OLIVE_LINK(clock_failed) 경보이고 옛 재료 그대로다', async () => {
  let clock = Date.now();
  const h = await harness({ now: () => clock });
  await h.agreed(0);
  const fresh = h.pki.frontDoor();
  clock = Number.NaN;
  h.files['/t/crt'] = fresh.pem;
  h.files['/t/key'] = fresh.keyPem;
  await waitFor(() => h.events('olive_link_material_alert').length >= 1);
  assert.deepEqual(h.events('olive_link_material_alert')[0]!.fields, { reason: 'OLIVE_LINK(clock_failed)' });
  assert.equal(h.events('olive_link_material_reloaded').length, 0);
  clock = Date.now();
  await waitFor(() => h.events('olive_link_material_reloaded').length === 1);
});

test('멈춤: stop() 뒤에는 주기 타이머가 남지 않고, 주기가 지나도 재료 파일을 읽지 않고 바꾸지 않는다', async () => {
  const h = await harness();
  await h.agreed(0);
  await waitFor(() => h.reads.count >= 15);
  await h.link.stop(300);
  assert.equal(h.intervals.size, 0);
  const reads = h.reads.count;
  h.files['/t/crt'] = h.pki.frontDoor().pem;
  await settle(PERIODS.materialReloadMs! * 5);
  assert.equal(h.reads.count, reads);
  assert.equal(h.events('olive_link_material_alert').length + h.events('olive_link_material_reloaded').length, 0);
});

test('정지 따라잡기 중 교체(F3b): 감독이 stop_prepare의 답을 붙든 채 재료가 바뀌면 작업 행은 open으로 남고, 새 연결은 인사 뒤 같은 job_id의 job_lookup부터 묻고 그 답으로 확정한다. 원장은 그대로', async () => {
  const local = await localDatabase();
  cleanup.push(() => local.pg.close());
  const store = new Store(local.db, Date.now);
  const h = await harness({ db: local.db, store, periods: { requestTimeoutMs: 10_000, resendMinMs: 30, resendMaxMs: 120 } });
  const held: Frame[] = [];
  const lookups: { side: number; frame: Frame }[] = [];
  h.sup.onFrame = (side, frame) => {
    if (frame.header.action === 'stop_prepare') { held.push(frame); return; }
    if (frame.header.action !== 'job_lookup') return;
    lookups.push({ side: h.sup.sides.indexOf(side), frame });
    const b = frame.body;
    side.send('job_status', { in_reply_to: frame.header.request_id, job_id: b.job_id, action: b.action, request_digest: b.request_digest,
      status: { state: 'confirmed', result: { outcome: 'prepared' } } });
  };
  await h.agreed(0);
  const on = await runAdmin(store, parseAdminArgs(['olive-stop', 'on']), { oliveLink: true });
  assert.equal(on.report.result, 'stopped');
  await waitFor(() => held.length === 1);
  const ledgerRows = async () => (await local.db.query<{ n: number }>('SELECT count(*)::int AS n FROM front_stop_ledger')).rows[0]!.n;
  const rows = await ledgerRows();
  const jobId = held[0]!.body.job_id;
  const fresh = h.pki.frontDoor();
  h.files['/t/crt'] = fresh.pem;
  h.files['/t/key'] = fresh.keyPem;
  await waitFor(() => h.events('olive_link_material_reloaded').length === 1);
  assert.deepEqual(h.events('olive_link_closed').map(l => l.fields), [{ connection: 1, reason: 'material_changed' }]);
  const open = (await readLinkJobs(local.db, 1))!;
  assert.deepEqual(open.map(j => [j.action, j.state, j.jobId]), [['stop_prepare', 'open', jobId]]);
  const next = await h.agreed(1);
  assert.equal(next.peer, fingerprint(fresh));
  await waitFor(async () => (await readLinkJobs(local.db, 1))!.find(j => j.action === 'stop_prepare')?.state === 'confirmed');
  // 기다리던 답은 시한(10초)을 기다리지 않고 끝났다: 옛 연결에서 request_timeout이 없고 새 연결이 곧 같은 job_id로 묻는다.
  assert.equal(h.events('olive_link_request_timeout').length, 0);
  assert.deepEqual(next.actions().slice(0, 2), ['handshake', 'job_lookup']);
  assert.deepEqual(lookups.map(l => [l.side, l.frame.body.job_id, l.frame.body.action]), [[1, jobId, 'stop_prepare']]);
  assert.equal(held.length, 1);
  assert.equal(await ledgerRows(), rows);
});

test('교체 닫기의 종료 대기(F3b): 재료 교체로 닫은 연결에 남은 원장 읽기도 stop()이 기다린다. 그 읽기가 끝나야 stop()이 돌아온다', async () => {
  // 한 번만 붙드는 DB: arm 뒤 첫 질의를 release까지 붙든다. 붙든 질의는 옛 연결의 받기 처리나 따라잡기 것이고, 새 연결의 질의는 그대로 지난다.
  let armed = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let held = 0;
  const db: Pick<Database, 'query'> = { query: async <T>(sql: string, params?: unknown[]) => {
    if (armed) { armed = false; held++; await gate; }
    return emptyDb.query<T>(sql, params);
  } };
  const h = await harness({ db });
  const side = await h.agreed(0);
  armed = true;
  side.send('stop_record_lookup', {});
  await waitFor(() => held === 1);
  const fresh = h.pki.frontDoor();
  h.files['/t/crt'] = fresh.pem;
  h.files['/t/key'] = fresh.keyPem;
  await waitFor(() => h.events('olive_link_material_reloaded').length === 1);
  assert.deepEqual(h.events('olive_link_closed').map(l => l.fields), [{ connection: 1, reason: 'material_changed' }]);
  const next = await h.agreed(1);
  assert.equal(next.peer, fingerprint(fresh));
  let stopped = false;
  const stopping = h.link.stop(3_000).then(() => { stopped = true; });
  await settle(300);
  assert.equal(stopped, false);
  release();
  await waitFor(() => stopped, 2_000);
  await stopping;
});

test('TLS 문맥: 판정을 지나도 OpenSSL이 문맥을 거절하는 재료(보안 수준에 못 미치는 512비트 RSA leaf)는 주기마다 OLIVE_LINK_TLS(context_failed) 경보, 옛 연결·재료·지문 그대로이고 프로세스는 살아 끊겨도 옛 leaf로 다시 붙는다. 맞는 leaf가 오면 교체한다', async () => {
  const h = await harness();
  const first = await h.agreed(0);
  const weak = h.pki.frontDoor({ pair: weakRsa() });
  h.files['/t/crt'] = weak.pem;
  h.files['/t/key'] = weak.keyPem;
  // 지문을 바꾸지 않았으므로 다음 주기에 같은 후보를 다시 판정하고 다시 경보한다.
  await waitFor(() => h.events('olive_link_material_alert').length >= 2);
  assert.deepEqual(h.events('olive_link_material_alert').slice(0, 2).map(l => l.fields),
    [{ reason: 'OLIVE_LINK_TLS(context_failed)' }, { reason: 'OLIVE_LINK_TLS(context_failed)' }]);
  assert.equal(h.events('olive_link_material_reloaded').length, 0);
  assert.equal(h.events('olive_link_closed').length, 0);
  assert.equal(h.link.state(), 'agreed');
  assert.equal(h.metric('homelab_bot_olive_link_material_rejecting'), 1);
  assert.equal(h.metric('homelab_bot_olive_link_material_reloads_total{result="replaced"}'), 0);
  first.socket.destroy();
  const second = await h.agreed(1);
  assert.equal(second.peer, first.peer);
  assert.equal(h.events('olive_link_connect_failed').length, 0);
  const fresh = h.pki.frontDoor();
  h.files['/t/crt'] = fresh.pem;
  h.files['/t/key'] = fresh.keyPem;
  await waitFor(() => h.events('olive_link_material_reloaded').length === 1);
  const third = await h.agreed(2);
  assert.equal(third.peer, fingerprint(fresh));
  assert.equal(h.metric('homelab_bot_olive_link_material_rejecting'), 0);
});

test('TLS 문맥(기동): 판정은 지나도 문맥을 만들지 못하는 재료(512비트 RSA leaf)면 링크를 만들지 않고 ConfigError(OLIVE_LINK_TLS(context_failed))로 기동을 거절한다', () => {
  const pki = makePki('olive-test-ca');
  const leaf = pki.frontDoor({ pair: weakRsa() });
  const files: Record<string, string> = { ...startFiles(pki), '/t/crt': leaf.pem, '/t/key': leaf.keyPem };
  const material = loadOliveLinkMaterial(START_SETTINGS, path => files[path]!, Date.now());
  assert.throws(() => new OliveLink(START_SETTINGS, material, { db: emptyDb, store: queryStore(emptyDb), log: () => {}, now: Date.now }),
    (error: unknown) => error instanceof ConfigError && JSON.stringify(error.problems) === JSON.stringify(['OLIVE_LINK_TLS(context_failed)']));
});

// 같은 기관 키·주체로 다시 서명한 기관 인증서를 leaf 뒤 체인에 둔다. 감독 대역의 저장소에는 원래 기관 인증서만 있으므로, 감독이 본
// 발급 인증서 지문이 이것이면 체인에서 받은 것이고 원래 것이면 저장소에서 찾은 것이다(체인 블록이 문맥에서 빠짐).
const chainCa = (pki: Pki) => issue({ subject: pki.ca.subject, ca: true, pair: { publicKey: pki.ca.publicKey, privateKey: pki.ca.key },
  notBefore: Date.now() - 2 * HOUR, notAfter: Date.now() + 24 * HOUR });
// 앞의 셋은 블록 밖 공백을 허용하는 블록 자르기를 지난다. 들여쓴 시작 표지는 OpenSSL이 그 블록을 예외 없이 건너뛰고, 끝 표지와 같은
// 줄(공백 하나·붙임)은 OpenSSL이 bad end line으로 거절한다. 잡글은 블록 밖 글자라 블록 자르기에서 거절된다.
const BAD_CHAINS: Record<string, (leaf: string, ca: string) => string> = {
  indented: (leaf, ca) => leaf + '  ' + ca,
  sameLine: (leaf, ca) => leaf.trimEnd() + ' ' + ca,
  adjacent: (leaf, ca) => leaf.trimEnd() + ca,
  junk: (leaf, ca) => leaf + 'chain follows\n' + ca,
};
const UNREADABLE = ['OLIVE_LINK_TLS(certificate_unreadable)'];

test('체인 표지(기동): 후속 블록의 시작 표지가 들여쓰였거나 끝 표지와 같은 줄이거나 블록 사이에 잡글이 있는 cert는 ConfigError(OLIVE_LINK_TLS(certificate_unreadable))로 기동을 거절한다. 정상 두 블록이면 뜨고 감독이 본 발급 인증서는 체인 쪽이다', async () => {
  const pki = makePki('olive-test-ca');
  const chain = chainCa(pki);
  const leaf = pki.frontDoor();
  for (const [name, layout] of Object.entries(BAD_CHAINS)) {
    const files: Record<string, string> = { ...startFiles(pki), '/t/crt': layout(leaf.pem, chain.pem), '/t/key': leaf.keyPem };
    assert.throws(() => loadOliveLinkMaterial(START_SETTINGS, path => files[path]!, Date.now()),
      (error: unknown) => error instanceof ConfigError && JSON.stringify(error.problems) === JSON.stringify(UNREADABLE), name);
  }
  const h = await harness({ pki, leaf: () => ({ ...leaf, pem: leaf.pem + chain.pem }) });
  const side = await h.agreed(0);
  assert.equal(side.peer, fingerprint(leaf));
  assert.equal(side.issuer, fingerprint(chain));
  assert.notEqual(side.issuer, fingerprint(pki.ca));
});

test('체인 표지(다시 읽기): 같은 꼴의 cert는 주기마다 OLIVE_LINK_TLS(certificate_unreadable) 경보, 교체·닫힘 0이고 끊겨 다시 붙어도 옛 leaf·옛 발급 인증서다. 정상 두 블록이면 교체하고 감독이 본 발급 인증서는 체인 쪽이다', async () => {
  const h = await harness();
  const first = await h.agreed(0);
  assert.equal(first.issuer, fingerprint(h.pki.ca));
  const chain = chainCa(h.pki);
  const fresh = h.pki.frontDoor();
  for (const layout of Object.values(BAD_CHAINS)) {
    const seen = h.events('olive_link_material_alert').length;
    h.files['/t/crt'] = layout(fresh.pem, chain.pem);
    h.files['/t/key'] = fresh.keyPem;
    // 경보 두 줄을 기다린다: 앞 꼴의 주기가 바꾸기 직전에 돌았어도 둘째 줄은 이 꼴을 읽은 것이다.
    await waitFor(() => h.events('olive_link_material_alert').length >= seen + 2);
  }
  assert.deepEqual([...new Set(h.events('olive_link_material_alert').map(l => l.fields.reason))], UNREADABLE);
  assert.equal(h.events('olive_link_material_reloaded').length, 0);
  assert.equal(h.events('olive_link_closed').length, 0);
  assert.equal(h.link.state(), 'agreed');
  assert.equal(h.metric('homelab_bot_olive_link_material_rejecting'), 1);
  first.socket.destroy();
  const second = await h.agreed(1);
  assert.equal(second.peer, first.peer);
  assert.equal(second.issuer, fingerprint(h.pki.ca));
  h.files['/t/crt'] = fresh.pem + chain.pem;
  await waitFor(() => h.events('olive_link_material_reloaded').length === 1);
  const third = await h.agreed(2);
  assert.equal(third.peer, fingerprint(fresh));
  assert.equal(third.issuer, fingerprint(chain));
  assert.equal(h.metric('homelab_bot_olive_link_material_rejecting'), 0);
});

test('신뢰 묶음 문맥: CA 둘 묶음은 블록 사이 줄바꿈이 빠져도 정상 묶음과 같게 두 기관을 모두 믿는다(문맥은 판정한 인증서만 받는다). 두 기관이 각각 낸 감독 leaf로 인사를 마친다', async () => {
  const observe = async (bundle: (a: string, b: string) => string) => {
    const h = await harness();
    await h.agreed(0);
    const agreedCount = () => h.sup.sides.filter(side => side.signed === 'ok').length;
    const reached = (count: number) => waitFor(() => agreedCount() >= count && h.link.state() === 'agreed', 3000).then(() => true, () => false);
    h.files['/t/ca'] = bundle(h.pki.ca.pem, h.other.ca.pem);
    await waitFor(() => h.events('olive_link_material_reloaded').length + h.events('olive_link_material_alert').length >= 1);
    const reloaded = h.events('olive_link_material_reloaded').map(l => l.fields.files);
    // 교체가 옛 연결을 닫으므로 다음 인사는 새 문맥으로 A가 낸 감독 leaf를 검증한다.
    const byA = await reached(2);
    // 감독 대역이 B가 낸 감독 leaf를 내밀게 바꾸고 끊는다. 문맥이 B도 믿어야 다시 인사를 마친다.
    const supB = h.other.supervisor();
    h.sup.server.setSecureContext({ cert: supB.pem, key: supB.keyPem, ca: h.pki.ca.pem + h.other.ca.pem, minVersion: 'TLSv1.3' });
    const before = agreedCount();
    for (const side of h.sup.sides) side.socket.destroy();
    const byB = await reached(before + 1);
    return { reloaded, alerts: h.events('olive_link_material_alert').length, byA, byB };
  };
  const adjacent = await observe((a, b) => a.trimEnd() + b);
  const normal = await observe((a, b) => a + b);
  assert.deepEqual(normal, { reloaded: [['OLIVE_LINK_TLS_TRUST_FILE']], alerts: 0, byA: true, byB: true });
  assert.deepEqual(adjacent, normal);
});

test('재연결 지표(동기 실패): tls.connect가 동기로 던져도 소켓 오류처럼 다시 열기 예약마다 reconnects_total을 한 번 센다. 기동 첫 시도·실제 재시도·교체로 당긴 예약·멈춤 취소는 더 세지 않는다', async () => {
  let failing = true;
  const connect = (options: tls.ConnectionOptions) => { if (failing) throw new Error('connect failed'); return tls.connect(options); };
  type Fake = { fn: () => void; ms: number; live: boolean };
  const once: Fake[] = [];
  const every: Fake[] = [];
  const timers: LinkTimers = {
    setTimeout: (fn, ms) => { const t = { fn, ms, live: true }; once.push(t); return t; },
    clearTimeout: t => { if (t) (t as Fake).live = false; },
    setInterval: (fn, ms) => { const t = { fn, ms, live: true }; every.push(t); return t; },
    clearInterval: t => { if (t) (t as Fake).live = false; },
  };
  const live = () => once.filter(t => t.live);
  // 걸린 재연결 타이머 하나를 지금 울린다.
  const fire = () => { const [t, ...rest] = live(); assert.ok(t); assert.equal(rest.length, 0); t.live = false; t.fn(); };
  const reload = () => every.find(t => t.live && t.ms === PERIODS.materialReloadMs)!.fn();
  const h = await harness({ timers, connect });
  const counts = () => [h.metric('homelab_bot_olive_link_connects_total'), h.metric('homelab_bot_olive_link_reconnects_total'), live().length];
  // 기동 첫 시도가 동기로 실패: 시도 1, 예약 1(소켓 오류로 닫힌 첫 연결과 같은 셈).
  assert.deepEqual(counts(), [1, 1, 1]);
  fire();
  assert.deepEqual(counts(), [2, 2, 1]);
  // 교체가 걸린 예약을 처음 간격으로 당긴다: 예약을 바꿀 뿐 다시 세지 않는다.
  const fresh = h.pki.frontDoor();
  h.files['/t/crt'] = fresh.pem;
  h.files['/t/key'] = fresh.keyPem;
  reload();
  assert.equal(h.events('olive_link_material_reloaded').length, 1);
  assert.deepEqual(counts(), [2, 2, 1]);
  fire();
  assert.deepEqual(counts(), [3, 3, 1]);
  failing = false;
  fire();
  const side = await h.agreed(0);
  assert.equal(side.peer, fingerprint(fresh));
  assert.deepEqual(counts(), [4, 3, 0]);
  // 소켓 쪽 실패도 같은 셈이고, 그 예약이 동기로 실패하면 다시 한 번이다.
  failing = true;
  side.socket.destroy();
  await waitFor(() => live().length === 1);
  assert.deepEqual(counts(), [4, 4, 1]);
  fire();
  assert.deepEqual(counts(), [5, 5, 1]);
  assert.equal(h.events('olive_link_connect_failed').length, 4);
  await h.link.stop(300);
  assert.deepEqual(counts(), [5, 5, 0]);
});

test('감독 키 꼴: 감독 공개 키 자리에 Ed25519 개인 키나 공개 키 두 블록이 오면 not_public 경보이고 옛 연결·재료 그대로다', async () => {
  const h = await harness();
  const first = await h.agreed(0);
  const stray = generateKeyPairSync('ed25519');
  h.files['/v/sup'] = pem(stray.privateKey, 'pkcs8');
  await waitFor(() => h.events('olive_link_material_alert').length >= 1);
  assert.deepEqual(h.events('olive_link_material_alert')[0]!.fields, { reason: 'OLIVE_LINK_SUPERVISOR_KEY_FILE(not_public)' });
  const seen = h.events('olive_link_material_alert').length;
  h.files['/v/sup'] = pem(stray.publicKey, 'spki') + pem(supervisorKeys.publicKey, 'spki');
  await waitFor(() => h.events('olive_link_material_alert').length > seen);
  assert.deepEqual(h.events('olive_link_material_alert').at(-1)!.fields, { reason: 'OLIVE_LINK_SUPERVISOR_KEY_FILE(not_public)' });
  assert.equal(h.events('olive_link_material_reloaded').length, 0);
  assert.equal(h.events('olive_link_closed').length, 0);
  assert.equal(h.link.state(), 'agreed');
  // 옛 감독 키를 그대로 믿는다: 끊겨 다시 붙어도 감독 대역(옛 키로 서명)의 인사 답을 받아 agreed다.
  first.socket.destroy();
  const second = await h.agreed(1);
  assert.equal(second.peer, first.peer);
});
