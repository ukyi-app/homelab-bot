import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, randomUUID, X509Certificate } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import * as tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { loadPublisherConfig } from '../src/config.js';
import type { Database } from '../src/database.js';
import { startPublisher } from '../src/main.js';
import { Store } from '../src/store.js';
import { freshIds, NonceBook, seal, verify } from '../src/olive-control.js';
import type { AwaitedRequest, HandshakeState } from '../src/olive-control.js';
import { encodeFrame, FrameDecoder } from '../src/olive-framing.js';
import { LEARNED_ASK_RATE, LINK_LIMITS, OliveLink } from '../src/olive-link.js';
import type { LinkPeriods, LinkTimers } from '../src/olive-link.js';
import { loadOliveLinkMaterial } from '../src/olive-link-config.js';
import type { OliveLinkSettings } from '../src/olive-link-config.js';
import { FRONT_DOOR_NS, makePki, SUPERVISOR_DNS, SUPERVISOR_NS } from './olive-link-certs.js';
import { inputBody, inputByMessage, insertInput, settleJob } from '../src/front-input-jobs.js';
import { PUBLICATION_REPOSITORIES } from '../src/front-publication.js';
import { FrontSourceResponder } from '../src/front-source-responder.js';
import type { SourceReader } from '../src/front-source-responder.js';
import { FRONT_RAW_RETENTION_MS } from '../src/front-raw-store.js';
import { createFrontLearn } from '../src/front-learn.js';
import { LEARNED_PATH, LEARNED_TOP } from '../src/learned-file.js';
import { repositoryBaseReader } from '../src/repository-base.js';
import type { RepositoryBaseReader } from '../src/repository-base.js';
import { repositoryKnowledgeReader } from '../src/repository-knowledge.js';
import type { RepositoryKnowledgeReader } from '../src/repository-knowledge.js';
import type { RepositoryPullReader } from '../src/repository-pull.js';
import type { PinnedPull, RepositoryBase } from '../src/olive-control.js';
import { PolicyGate } from '../src/policy.js';
import type { Policy } from '../src/policy.js';
import { FAKE_APP_KEY, FakeGitHub, REPO, repositoryPolicy } from './change-github-fake.js';
import { FakeGateway } from './fake-gateway.js';
import { BASE_FILES, CHANGES, bundleOf, sha256 } from './front-publication-harness.js';
import { fixture as botFixture, localDatabase, wireBody } from './helpers.js';
import { Knowledge } from './knowledge-github-fake.js';
import type { Issued, Pki } from './olive-link-certs.js';

// O08 F3a 가짜 감독 루프백: 127.0.0.1 임시 포트의 실제 TLS 1.3 위에서 링크의 인사·조회 답·틀 거절·재연결·옛 기다림 버림·감독 신원 거절.
// 한계: 가짜 감독이 이 저장소의 seal·verify를 쓰므로 같은 오해가 양쪽에서 통과할 수 있다. 그래서 끝의 표본 재생은 감독 구현이
// 서명한 공유 표본의 바이트를 같은 연결로 흘린다.

const FIXTURES = fileURLToPath(new URL('../../test/fixtures/olive-control-v2/accept/', import.meta.url));
const POLICY = 'policy-7';
const PERIODS = { reconnectMinMs: 20, reconnectMaxMs: 40, requestTimeoutMs: 400, tickMs: 20 };
const frontKeys = generateKeyPairSync('ed25519');
const supervisorKeys = generateKeyPairSync('ed25519');

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error('waitFor timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
const settle = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms));

// 감독 쪽 연결 하나. 받은 봉투를 현관 공개 키로 검증해 쌓는다.
class SupervisorSide {
  readonly decoder = new FrameDecoder();
  readonly frames: Record<string, unknown>[] = [];
  readonly awaiting = new Map<string, AwaitedRequest>();
  readonly nonces: NonceBook;
  handshake: HandshakeState = 'none';
  closed = false;
  constructor(readonly socket: tls.TLSSocket, private readonly fake: FakeSupervisor) {
    this.nonces = new NonceBook(fake.now);
    socket.on('data', chunk => {
      const step = this.decoder.push(chunk);
      for (const e of step.envelopes) this.frames.push(e.value as Record<string, unknown>);
    });
    socket.on('close', () => { this.closed = true; });
    socket.on('error', () => {});
  }
  actions(): string[] { return this.frames.map(f => (f.header as { action: string }).action); }
  // 인사 뒤 링크가 스스로 싣는 실행 세대 조회(agreed마다 한 번)를 뺀 봉투. 그 조회는 olive-link-input 시험이 따로 본다.
  replies(): string[] { return this.actions().filter(action => action !== 'execution_generation_lookup'); }
  // 현관이 보낸 i번째 봉투를 감독의 받는 쪽 문맥으로 검증한다.
  check(i: number) {
    return verify(this.frames[i], { now: this.fake.now(), expectedRecipient: 'supervisor', publicKeyFor: s => s === 'front-door' ? frontKeys.publicKey : undefined,
      handshake: i === 0 ? 'none' : this.handshake, intakeOpen: false, generations: { stop: { known: false }, execution: { known: false } },
      awaiting: id => this.awaiting.get(id), nonces: this.nonces });
  }
  send(action: string, body: unknown): string {
    const { requestId, nonce } = freshIds();
    const envelope = seal({ sender: 'supervisor', recipient: 'front-door', action, requestId, nonce, issuedAt: this.fake.now(), body }, supervisorKeys.privateKey);
    // job_status는 기다리는 요청의 작업(job_id, action, request_digest)을 되풀이해야 받아진다. 원문 조각, 저장소 기준, PR 고정, 지식 글은 물은 본문을 되풀이해야 받아진다.
    if (action.endsWith('_lookup')) this.awaiting.set(requestId, { action, job: action === 'job_lookup' ? body as AwaitedRequest['job'] : null });
    if (action === 'source_fetch' || action === 'base_lookup' || action === 'pull_lookup' || action === 'knowledge_fetch') this.awaiting.set(requestId, { action, job: null, body });
    this.raw(Buffer.from(JSON.stringify(envelope)));
    return requestId;
  }
  raw(bytes: Uint8Array, framed = true): void {
    const r = encodeFrame(bytes);
    this.socket.write(framed && r.ok ? r.frame : bytes);
  }
  replyHandshake(policy = POLICY, inReplyTo?: string): void {
    this.handshake = policy === POLICY ? 'agreed' : 'policy_mismatch';
    this.send('handshake_reply', { in_reply_to: inReplyTo ?? (this.frames[0]!.header as { request_id: string }).request_id, policy_revision: policy });
  }
}

class FakeSupervisor {
  readonly sides: SupervisorSide[] = [];
  server!: tls.Server;
  port = 0;
  constructor(readonly pki: Pki, readonly cert: Issued, readonly now: () => number) {}
  async start(): Promise<void> {
    this.server = tls.createServer({ cert: this.cert.pem, key: this.cert.keyPem, ca: this.pki.ca.pem, requestCert: true, rejectUnauthorized: true,
      minVersion: 'TLSv1.3' }, socket => { this.sides.push(new SupervisorSide(socket, this)); });
    this.server.on('tlsClientError', () => {});
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }
  async close(): Promise<void> {
    for (const side of this.sides) side.socket.destroy();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }
}

const pem = (key: KeyObject, type: 'pkcs8' | 'spki') => key.export({ type, format: 'pem' }).toString();
type LogLine = { event: string; fields: Record<string, unknown> };

async function harness(options: { db?: Pick<Database, 'query'>; supervisorCert?: (pki: Pki) => Issued; now?: () => number; from?: number;
  supervisorPublic?: KeyObject; ids?: () => { requestId: string; nonce: string }; policy?: string; periods?: Partial<LinkPeriods>;
  timers?: LinkTimers; connect?: (options: tls.ConnectionOptions) => tls.TLSSocket; handlersOff?: readonly string[]; leaf?: (pki: Pki) => Issued; store?: Store;
  sources?: FrontSourceResponder; bases?: RepositoryBaseReader; pulls?: RepositoryPullReader; knowledge?: RepositoryKnowledgeReader; monotonic?: () => number } = {}) {
  // 시계는 멈춰 둔다. 실제 시계면 바쁜 기계에서 이벤트 루프나 DB가 requestTimeoutMs보다 오래 밀릴 때 링크가 인사 답을 처리하기 전에 연결을 닫는다.
  // 시한을 보는 시험은 now를 넘겨 스스로 민다.
  const started = Date.now();
  const now = options.now ?? (() => started);
  const pki = makePki('olive-test-ca', options.from);
  const fake = new FakeSupervisor(pki, (options.supervisorCert ?? (p => p.supervisor()))(pki), now);
  await fake.start();
  const leaf = (options.leaf ?? (p => p.frontDoor()))(pki);
  const settings: OliveLinkSettings = { supervisorHost: '127.0.0.1', supervisorPort: fake.port, supervisorNamespace: SUPERVISOR_NS, supervisorDnsName: SUPERVISOR_DNS,
    frontDoorNamespace: FRONT_DOOR_NS, policyRevision: options.policy ?? POLICY, files: { OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt',
      OLIVE_LINK_TLS_KEY_FILE: '/t/key', OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' } };
  const files: Record<string, string> = { '/t/ca': pki.ca.pem, '/t/crt': leaf.pem, '/t/key': leaf.keyPem, '/v/sign': pem(frontKeys.privateKey, 'pkcs8'),
    '/v/sup': pem(options.supervisorPublic ?? supervisorKeys.publicKey, 'spki') };
  const logs: LogLine[] = [];
  const db = options.db ?? ledger([]);
  const link = new OliveLink(settings, loadOliveLinkMaterial(settings, path => files[path]!, now()), {
    db, store: options.store ?? queryStore(db), log: (event, fields = {}) => { logs.push({ event, fields }); }, now, periods: { ...PERIODS, ...options.periods },
    ids: options.ids, timers: options.timers, connect: options.connect, handlersOff: options.handlersOff, sources: options.sources, bases: options.bases, pulls: options.pulls, knowledge: options.knowledge, monotonic: options.monotonic });
  link.start();
  running.push(async () => { await link.stop(500); await fake.close(); });
  return { fake, link, logs, now, side: async (i: number) => { await waitFor(() => fake.sides.length > i && fake.sides[i]!.frames.length > 0); return fake.sides[i]!; } };
}
const running: (() => Promise<void>)[] = [];
// 질의만 흉내 내는 DB 위의 Store. 링크의 권위 답은 늘 Store 트랜잭션(원장 표 잠금) 안에서 나가므로 시험도 같은 포트를 쓴다. 트랜잭션은 같은
// 질의 길을 그대로 쓴다(잠금 순서는 이 파일이 아니라 olive-link-stop 시험의 몫이다).
function queryStore(db: Pick<Database, 'query'>): Store {
  const tx: Database = { query: (sql, params) => db.query(sql, params), transaction: fn => fn(tx) };
  return new Store(tx, Date.now);
}
// 나중에 연 것부터 닫는다. DB를 링크보다 먼저 닫으면 링크가 기다리는 질의가 끝나지 않는다.
afterEach(async () => { for (const stop of running.splice(0).reverse()) await stop(); });
// 원장 읽기에만 rows를 준다. 작업 표(front_link_jobs) 읽기는 빈 표다.
const ledger = (rows: unknown[]): Pick<Database, 'query'> => ({ query: async <T>(sql: string) => ({ rows: (sql.includes('front_stop_ledger') ? rows : []) as T[] }) });
const failing: Pick<Database, 'query'> = { query: async () => { throw new Error('statement timeout'); } };
const bodyOf = (frame: Record<string, unknown>) => frame.body as Record<string, unknown>;
const closedWith = (logs: LogLine[]) => logs.find(l => l.event === 'olive_link_closed')?.fields;
async function agreedSide(h: Awaited<ReturnType<typeof harness>>, i = 0): Promise<SupervisorSide> {
  const side = await h.side(i);
  side.replyHandshake();
  await waitFor(() => h.link.state() === 'agreed');
  return side;
}

test('인사: 새 연결의 첫 봉투는 현관 키로 서명한 handshake이고, 같은 정책 답이면 agreed다', async () => {
  const h = await harness();
  const side = await h.side(0);
  assert.deepEqual(side.actions(), ['handshake']);
  const first = side.check(0);
  assert.ok(first.ok);
  assert.deepEqual(first.body, { policy_revision: POLICY });
  assert.equal(h.link.state(), 'handshaking');
  side.replyHandshake();
  await waitFor(() => h.link.state() === 'agreed');
  assert.match(h.link.metrics(), /homelab_bot_olive_link_agreed 1\n/);
  assert.ok(h.logs.some(l => l.event === 'olive_link_handshake' && l.fields.result === 'agreed'));
});

test('정책 어긋남: policy_mismatch로 드러내고 그 연결에서도 정지 기록 조회에는 답한다', async () => {
  const h = await harness({ db: ledger([{ generation: '3', phase: 'stopped' }]) });
  const side = await h.side(0);
  side.replyHandshake('policy-8');
  await waitFor(() => h.link.state() === 'policy_mismatch');
  assert.match(h.link.metrics(), /homelab_bot_olive_link_policy_mismatch 1\n/);
  const asked = side.send('stop_record_lookup', {});
  await waitFor(() => side.frames.length === 2);
  const reply = side.check(1);
  assert.ok(reply.ok);
  assert.equal(reply.action, 'stop_record');
  assert.deepEqual(reply.body, { in_reply_to: asked, record: { state: 'recorded', generation: 3, stopped: true } });
});

// 답이 없음을 보이려고 뒤에 job_lookup을 하나 더 묻는다. 받은 차례대로 처리하므로 그 답이 오면 앞 조회의 처리는 끝났다.
async function stopRecordAnswerFor(db: Pick<Database, 'query'>) {
  const h = await harness({ db });
  const side = await h.side(0);
  side.replyHandshake();
  await waitFor(() => h.link.state() === 'agreed');
  const asked = side.send('stop_record_lookup', {});
  side.send('job_lookup', { job_id: '00000000-0000-4000-8000-0000000000aa', action: 'reply_candidate', request_digest: 'a'.repeat(64) });
  await waitFor(() => side.actions().includes('job_status'));
  const at = side.actions().indexOf('stop_record');
  if (at < 0) return { answered: false as const, logs: h.logs };
  const checked = side.check(at);
  assert.ok(checked.ok);
  return { answered: true as const, body: checked.body as { in_reply_to: string; record: unknown }, asked };
}

test('정지 기록 네 답: 기록 없음은 absent, 정지·풀기 준비는 recorded(정지), 정지 준비 중과 원장 읽기 실패는 답하지 않는다', async () => {
  const absent = await stopRecordAnswerFor(ledger([]));
  assert.ok(absent.answered);
  assert.deepEqual(absent.body, { in_reply_to: absent.asked, record: { state: 'absent' } });
  const releasing = await stopRecordAnswerFor(ledger([{ generation: '4', phase: 'release_prepared' }]));
  assert.ok(releasing.answered);
  assert.deepEqual(releasing.body.record, { state: 'recorded', generation: 4, stopped: true });
  const released = await stopRecordAnswerFor(ledger([{ generation: '4', phase: 'released' }]));
  assert.ok(released.answered);
  assert.deepEqual(released.body.record, { state: 'recorded', generation: 4, stopped: false });
  const preparing = await stopRecordAnswerFor(ledger([{ generation: '5', phase: 'stop_prepared' }]));
  assert.equal(preparing.answered, false);
  assert.ok(preparing.logs.some(l => l.event === 'olive_link_stop_record_withheld'));
  const unreadable = await stopRecordAnswerFor(failing);
  assert.equal(unreadable.answered, false);
});

test('작업 조회: 감독의 job_lookup에는 같은 작업을 되풀이한 job_status unknown으로 답한다', async () => {
  const h = await harness();
  const side = await h.side(0);
  side.replyHandshake();
  await waitFor(() => h.link.state() === 'agreed');
  const job = { job_id: '00000000-0000-4000-8000-0000000000bb', action: 'publication_candidate', request_digest: 'b'.repeat(64) };
  const asked = side.send('job_lookup', job);
  // 인사 뒤 링크가 먼저 싣는 실행 세대 조회는 olive-link-input 시험이 따로 본다.
  await waitFor(() => side.actions().includes('job_status'));
  const reply = side.check(side.actions().indexOf('job_status'));
  assert.ok(reply.ok);
  assert.equal(reply.action, 'job_status');
  assert.deepEqual(reply.body, { in_reply_to: asked, ...job, status: { state: 'unknown' } });
});

test('인사 전: 인사 답 전에 온 조회는 handshake_required로 거절하고 아무것도 싣지 않는다, 인사 뒤에는 답한다', async () => {
  const h = await harness();
  const side = await h.side(0);
  side.send('stop_record_lookup', {});
  await waitFor(() => h.logs.some(l => l.event === 'olive_link_rejected'));
  assert.deepEqual(h.logs.find(l => l.event === 'olive_link_rejected')?.fields, { connection: 1, reason: 'handshake_required', action: 'stop_record_lookup' });
  await settle();
  assert.deepEqual(side.actions(), ['handshake']);
  side.replyHandshake();
  await waitFor(() => h.link.state() === 'agreed');
  side.send('stop_record_lookup', {});
  await waitFor(() => side.actions().includes('stop_record'));
  assert.deepEqual(side.replies(), ['handshake', 'stop_record']);
});

test('틀 거절: 중복 키·64KiB+1·길이 0이면 연결을 닫고 다시 붙어 새 연결은 인사부터 한다', async () => {
  for (const [bytes, reason] of [
    [Buffer.concat([Buffer.from([0, 0, 0, 25]), Buffer.from('{"header":{},"header":{}}')]), 'frame_duplicate_key'],
    [Buffer.from([0, 1, 0, 1]), 'frame_too_large'],
    [Buffer.from([0, 0, 0, 0]), 'frame_empty'],
  ] as const) {
    const h = await harness();
    const side = await h.side(0);
    side.replyHandshake();
    await waitFor(() => h.link.state() === 'agreed');
    side.raw(bytes, false);
    await waitFor(() => h.logs.some(l => l.event === 'olive_link_closed'));
    assert.deepEqual(h.logs.find(l => l.event === 'olive_link_closed')?.fields, { connection: 1, reason: 'frame_rejected', detail: reason });
    const next = await h.side(1);
    assert.deepEqual(next.actions(), ['handshake']);
    assert.ok(next.check(0).ok);
    assert.match(h.link.metrics(), /homelab_bot_olive_link_reconnects_total 1\n/);
  }
});

test('재연결: 옛 연결의 기다림은 버린다. 새 연결에 온 옛 인사의 답은 reply_mismatch이고 새 인사의 답만 받는다', async () => {
  const h = await harness();
  const first = await h.side(0);
  const oldRequest = (first.frames[0]!.header as { request_id: string }).request_id;
  first.socket.destroy();
  const second = await h.side(1);
  assert.deepEqual(second.actions(), ['handshake']);
  second.replyHandshake(POLICY, oldRequest);
  await waitFor(() => h.logs.some(l => l.event === 'olive_link_rejected'));
  assert.equal(h.logs.find(l => l.event === 'olive_link_rejected')?.fields.reason, 'reply_mismatch');
  assert.equal(h.link.state(), 'handshaking');
  second.replyHandshake();
  await waitFor(() => h.link.state() === 'agreed');
});

test('인사 시간 초과: 답이 없으면 연결을 닫고 다시 붙어 다시 인사한다', async () => {
  let clock = Date.now();
  const h = await harness({ now: () => clock });
  await h.side(0);
  clock += PERIODS.requestTimeoutMs;
  await waitFor(() => h.logs.some(l => l.event === 'olive_link_closed'));
  assert.deepEqual(h.logs.find(l => l.event === 'olive_link_closed')?.fields, { connection: 1, reason: 'stale' });
  assert.ok(h.logs.some(l => l.event === 'olive_link_request_timeout' && l.fields.action === 'handshake'));
  const next = await h.side(1);
  assert.deepEqual(next.actions(), ['handshake']);
});

test('감독 신원: URI가 다른 감독·DNS SAN 둘·클라이언트 용도 인증서면 인사를 보내지 않고 닫는다', async () => {
  for (const [make, reason] of [
    [(p: Pki) => p.supervisor({ uris: ['spiffe://olive.internal/ns/olive-other/supervisor'] }), 'identity_mismatch'],
    [(p: Pki) => p.supervisor({ dns: [SUPERVISOR_DNS, 'extra.svc'] }), 'dns_san_mismatch'],
    [(p: Pki) => p.supervisor({ uris: ['spiffe://olive.internal/ns/olive-control/front-door'] }), 'identity_mismatch'],
  ] as const) {
    const h = await harness({ supervisorCert: make });
    await waitFor(() => h.logs.some(l => l.event === 'olive_link_closed'));
    assert.deepEqual(h.logs.find(l => l.event === 'olive_link_closed')?.fields, { connection: 1, reason: 'peer_rejected', detail: reason });
    await settle();
    assert.equal(h.fake.sides.reduce((n, s) => n + s.frames.length, 0), 0);
  }
});

test('효과 서명: 감독 키가 아닌 키로 서명한 봉투는 bad_signature로 거절하고 인사 상태를 바꾸지 않는다', async () => {
  const h = await harness({ supervisorPublic: generateKeyPairSync('ed25519').publicKey });
  const side = await h.side(0);
  side.replyHandshake();
  await waitFor(() => h.logs.some(l => l.event === 'olive_link_rejected'));
  assert.equal(h.logs.find(l => l.event === 'olive_link_rejected')?.fields.reason, 'bad_signature');
  assert.equal(h.link.state(), 'handshaking');
});

// 감독 구현이 서명한 공유 표본(test/fixtures/olive-control-v2)을 그 바이트 그대로 링크에 흘린다. 링크의 시계는 표본 시각이고,
// 인사의 요청 ID는 표본 문맥이 기다리는 값이다. 감독 공개 키는 표본의 키다.
function fixture(name: string) {
  const fx = JSON.parse(readFileSync(FIXTURES + name, 'utf8')) as { context: { now: number; own_policy_revision: string; awaiting: Record<string, unknown> };
    keys: { supervisor: string }; message: unknown };
  return { fx, bytes: Buffer.from(JSON.stringify(fx.message)) };
}

test('표본 재생: 감독 구현이 서명한 handshake_reply는 agreed, 정책 다른 답은 policy_mismatch, 이어 온 stop_record_lookup에 답한다', async () => {
  const agreed = fixture('handshake-reply.json');
  const mismatch = fixture('handshake-reply-policy-mismatch.json');
  const lookup = fixture('stop-record-lookup.json');
  const replayed: string[] = [];
  for (const [reply, expected] of [[agreed, 'agreed'], [mismatch, 'policy_mismatch']] as const) {
    // 시계·정책 판·인사 요청 ID·감독 키는 흘리는 표본의 검증 문맥에서 읽는다. 표본을 다시 서명해도 고칠 값이 없게 한다.
    let clock = reply.fx.context.now;
    const awaited = Object.keys(reply.fx.context.awaiting)[0]!;
    const fixtureKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: reply.fx.keys.supervisor }, format: 'jwk' });
    let n = 0;
    const ids = () => ({ requestId: n++ === 0 ? awaited : freshIds().requestId, nonce: freshIds().nonce });
    const h = await harness({ now: () => clock, from: Math.min(clock, lookup.fx.context.now) - 3_600_000, policy: reply.fx.context.own_policy_revision,
      supervisorPublic: fixtureKey, ids, db: ledger([{ generation: '7', phase: 'stopped' }]) });
    const side = await h.side(0);
    assert.equal((side.frames[0]!.header as { request_id: string }).request_id, awaited);
    side.raw(reply.bytes);
    await waitFor(() => h.link.state() === expected);
    replayed.push(expected);
    if (expected !== 'policy_mismatch') continue;
    clock = lookup.fx.context.now;
    side.raw(lookup.bytes);
    await waitFor(() => side.frames.length === 2);
    const asked = (lookup.fx.message as { header: { request_id: string } }).header.request_id;
    side.awaiting.set(asked, { action: 'stop_record_lookup', job: null });
    side.handshake = 'policy_mismatch';
    const answer = side.check(1);
    assert.ok(answer.ok);
    assert.deepEqual(answer.body, { in_reply_to: asked, record: { state: 'recorded', generation: 7, stopped: true } });
    replayed.push('stop_record');
  }
  assert.deepEqual(replayed, ['agreed', 'policy_mismatch', 'stop_record']);
});

test('감독 인증서 만료 정각: notAfter 1ms 전에는 그대로, 정각의 박자에서 peer_expired로 닫고 새 인증서로 다시 붙으면 인사부터 한다', async () => {
  let clock = Date.now();
  // 현관 leaf는 감독 인증서보다 늦게 만료되게 둔다. 같은 시각이면 링크가 만료된 자기 leaf로는 다시 열지 않는다(olive_link_no_material).
  const h = await harness({ now: () => clock, leaf: p => p.frontDoor({ notAfter: Date.now() + 13 * 3_600_000 }) });
  await agreedSide(h);
  const notAfter = new X509Certificate(h.fake.cert.pem).validToDate.getTime();
  // 감독이 인증서를 갈았다. 다음 연결은 새 인증서로 받는다.
  const renewed = h.fake.pki.supervisor({ notAfter: notAfter + 3_600_000 });
  h.fake.server.setSecureContext({ cert: renewed.pem, key: renewed.keyPem, ca: h.fake.pki.ca.pem, minVersion: 'TLSv1.3' });
  clock = notAfter - 1;
  await settle(120);
  assert.equal(closedWith(h.logs), undefined);
  clock = notAfter;
  await waitFor(() => closedWith(h.logs) !== undefined);
  assert.deepEqual(closedWith(h.logs), { connection: 1, reason: 'peer_expired' });
  const next = await h.side(1);
  assert.deepEqual(next.actions(), ['handshake']);
  assert.ok(next.check(0).ok);
  next.replyHandshake();
  await waitFor(() => h.link.state() === 'agreed');
});

test('반쪽 닫힘: 감독이 end만 보내면 peer_end로 닫고 다시 붙어 인사부터 한다', async () => {
  const h = await harness();
  const side = await agreedSide(h);
  side.socket.end();
  await waitFor(() => closedWith(h.logs) !== undefined);
  assert.deepEqual(closedWith(h.logs), { connection: 1, reason: 'peer_end' });
  const next = await h.side(1);
  assert.deepEqual(next.actions(), ['handshake']);
  assert.ok(next.check(0).ok);
});

test('처리기 없는 조회: 검증을 지난 감독 조회에 처리기가 없으면 답 0건, olive_link_unhandled 1건, 연결은 그대로다', async () => {
  const h = await harness({ handlersOff: ['job_lookup'] });
  const side = await agreedSide(h);
  side.send('job_lookup', { job_id: '00000000-0000-4000-8000-0000000000cc', action: 'reply_candidate', request_digest: 'c'.repeat(64) });
  // 받은 차례대로 처리하므로 뒤 조회의 답이 오면 앞 조회의 처리는 끝났다.
  side.send('stop_record_lookup', {});
  await waitFor(() => side.actions().includes('stop_record'));
  assert.deepEqual(side.replies(), ['handshake', 'stop_record']);
  assert.deepEqual(h.logs.filter(l => l.event === 'olive_link_unhandled').map(l => l.fields), [{ action: 'job_lookup' }]);
  assert.equal(h.logs.filter(l => l.event === 'olive_link_effect_ignored' || l.event === 'olive_link_rejected').length, 0);
  assert.equal(closedWith(h.logs), undefined);
  assert.equal(h.link.state(), 'agreed');
  assert.equal(h.fake.sides.length, 1);
});

test('관측 조회: 검증을 지난 observation_lookup에는 처리기가 없어 답 0건, olive_link_unhandled 1건, 연결은 그대로다', async () => {
  const h = await harness();
  const side = await agreedSide(h);
  side.send('observation_lookup', { view: 'alerts', input_job_id: '00000000-0000-4000-8000-0000000000cd', target: null });
  // 받은 차례대로 처리하므로 뒤 조회의 답이 오면 앞 조회의 처리는 끝났다.
  side.send('stop_record_lookup', {});
  await waitFor(() => side.actions().includes('stop_record'));
  assert.deepEqual(side.replies(), ['handshake', 'stop_record']);
  assert.deepEqual(h.logs.filter(l => l.event === 'olive_link_unhandled').map(l => l.fields), [{ action: 'observation_lookup' }]);
  assert.equal(h.logs.filter(l => l.event === 'olive_link_effect_ignored' || l.event === 'olive_link_rejected').length, 0);
  assert.equal(closedWith(h.logs), undefined);
  assert.equal(h.link.state(), 'agreed');
  assert.equal(h.fake.sides.length, 1);
});

// 원문 응답기는 접수대가 있을 때만 조립이 넘긴다(main.ts). 응답기를 넘기지 않은 링크는 검증만 하고 답하지도 묻지도 않는다.
test('원문 조회(응답기 없음): 검증을 지난 source_fetch에는 처리기가 없어 답 0건, olive_link_unhandled 1건, 연결은 그대로다', async () => {
  const h = await harness();
  const side = await agreedSide(h);
  side.send('source_fetch', {
    input_job_id: '00000000-0000-4000-8000-0000000000ce', source_ref: 'originals/00000000-0000-4000-8000-0000000000cf',
    source_digest: 'd'.repeat(64), offset: 0,
  });
  // 받은 차례대로 처리하므로 뒤 조회의 답이 오면 앞 조회의 처리는 끝났다.
  side.send('stop_record_lookup', {});
  await waitFor(() => side.actions().includes('stop_record'));
  assert.deepEqual(side.replies(), ['handshake', 'stop_record']);
  assert.deepEqual(h.logs.filter(l => l.event === 'olive_link_unhandled').map(l => l.fields), [{ action: 'source_fetch' }]);
  assert.equal(h.logs.filter(l => l.event === 'olive_link_effect_ignored' || l.event === 'olive_link_rejected').length, 0);
  assert.equal(closedWith(h.logs), undefined);
  assert.equal(h.link.state(), 'agreed');
  assert.equal(h.fake.sides.length, 1);
});

test('정적: 링크 모듈(src/olive-link*.ts)에서 원문 조회 두 동작 이름을 쓰는 코드는 olive-link.ts의 넘기기 갈래 두 줄뿐이다(감독에 원문을 묻는 코드 0줄)', () => {
  const src = fileURLToPath(new URL('../../src/', import.meta.url));
  const modules = readdirSync(src).filter(name => /^olive-link.*\.ts$/.test(name)).sort();
  assert.deepEqual(modules, ['olive-link-config.ts', 'olive-link-input.ts', 'olive-link-stop.ts', 'olive-link.ts']);
  for (const name of modules) {
    const lines = readFileSync(src + name, 'utf8').split('\n').filter(line => /'source_(?:fetch|chunk)'/.test(line)).map(line => line.trim());
    assert.deepEqual(lines, name === 'olive-link.ts' ? [
      "if (handled && v.action === 'source_fetch' && this.#ports.sources) {",
      "reply: reply => this.#send(conn, 'source_chunk', reply) !== null,",
    ] : [], name);
  }
});

// O08 F10b-1: 원문 조회 응답기를 넘긴 링크. 실제 TLS 위에서 B-F05 벡터 조각, 느린 보관소 읽기 동안의 정지 기록 답, 연결당 동시 처리 상한.
const SOURCE_VECTOR = JSON.parse(readFileSync(new URL('../../test/fixtures/olive-control-v2/content/b-f05-input-v1.json', import.meta.url), 'utf8')) as
  { bytes_b64url: string; sha256: string };
// blockLink: 링크 쪽 DB 질의를 linkDb.blocked인 동안 붙든다(받기 줄을 채우는 시험). 응답기는 막지 않은 DB를 그대로 쓴다.
async function sourceHarness(options: { blockLink?: boolean } = {}) {
  const local = await localDatabase();
  running.push(async () => { await local.pg.close(); });
  const bytes = Buffer.from(SOURCE_VECTOR.bytes_b64url, 'base64url');
  const ref = 'front-raw/00000000-0000-4000-8000-0000000f10b1';
  const receivedAt = Date.now();
  await insertInput(local.db, { messageId: '7401', scope: { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-chat', parent: null }, actorId: 'fixture-owner',
    sourceRef: ref, sourceDigest: createHash('sha256').update(bytes).digest('hex'), receivedAt, stopGeneration: 0 }, receivedAt);
  const job = (await inputByMessage(local.db, '7401'))!;
  await settleJob(local.db, 'front_input_jobs', job.jobId, 'queued', receivedAt);
  // 느린 보관소: hold가 참이면 release 전까지 읽기를 붙든다.
  const raw = { hold: false, reads: 0, release: () => {} };
  const reader: SourceReader = { read: async () => {
    raw.reads++;
    if (raw.hold) await new Promise<void>(resolve => { const prev = raw.release; raw.release = () => { prev(); resolve(); }; });
    return { bytes: Buffer.from(bytes), digest: job.sourceDigest, receivedAt, expiresAt: receivedAt + FRONT_RAW_RETENTION_MS };
  } };
  const store = new Store(local.db);
  const gate = PolicyGate.fixed({ revision: 'fixture-v1', confirmedAt: 0, owner: 'fixture-owner', guild: 'fixture-guild', conversationChannel: 'fixture-chat',
    notificationChannel: 'fixture-notifications', dmEnabled: null, services: ['fixture-service'] }, local.db);
  const sources = new FrontSourceResponder({ db: local.db, gate, conversation: scope => store.conversation(scope), raw: () => reader, now: Date.now, log: () => {} });
  const linkDb = { blocked: false, release: () => {} };
  const unblocked = new Promise<void>(resolve => { linkDb.release = resolve; });
  const blockable: Pick<Database, 'query'> = { query: (async (sql: string, params?: unknown[]) => {
    if (linkDb.blocked) await unblocked;
    return local.db.query(sql, params);
  }) as Database['query'] };
  const h = await harness(options.blockLink ? { db: blockable, store: queryStore(blockable), sources } : { db: local.db, store, sources });
  const fetch = { input_job_id: job.jobId, source_ref: ref, source_digest: job.sourceDigest, offset: 0 };
  return { h, raw, fetch, bytes, linkDb };
}

test('원문 조회(F10b-1): 접수 확정된 입력에 B-F05 벡터 조각을 감독 검증기가 받는 봉투로 답한다(실제 TLS)', async () => {
  const { h, fetch, bytes } = await sourceHarness();
  const side = await agreedSide(h);
  const asked = side.send('source_fetch', fetch);
  await waitFor(() => side.actions().includes('source_chunk'));
  const checked = side.check(side.actions().indexOf('source_chunk'));
  assert.ok(checked.ok, JSON.stringify(checked));
  assert.deepEqual(checked.body, { in_reply_to: asked, ...fetch, piece: { state: 'chunk', total: 53, chunk_b64url: SOURCE_VECTOR.bytes_b64url } });
  assert.deepEqual(Buffer.from(SOURCE_VECTOR.bytes_b64url, 'base64url'), bytes);
  assert.match(h.link.metrics(), /homelab_bot_olive_link_source_fetch_total\{result="chunk"\} 1\n/);
  assert.equal(h.logs.filter(l => l.event === 'olive_link_unhandled' || l.event === 'olive_link_rejected').length, 0);
  assert.doesNotMatch(JSON.stringify(h.logs), new RegExp(SOURCE_VECTOR.bytes_b64url.slice(0, 12)));
});

test('원문 조회(F10b-1): 보관소 읽기가 붙들린 동안에도 같은 연결의 정지 기록 물음에 답하고, 풀리면 조각을 낸다(받기 줄 밖)', async () => {
  const { h, raw, fetch } = await sourceHarness();
  const side = await agreedSide(h);
  raw.hold = true;
  side.send('source_fetch', fetch);
  await waitFor(() => raw.reads === 1);
  side.send('stop_record_lookup', {});
  await waitFor(() => side.actions().includes('stop_record'));
  assert.equal(side.actions().includes('source_chunk'), false);
  raw.release();
  await waitFor(() => side.actions().includes('source_chunk'));
  assert.ok(side.actions().indexOf('stop_record') < side.actions().indexOf('source_chunk'));
});

test('원문 조회(F10b-1): 연결당 동시 처리는 LINK_LIMITS.sourceFetches개이고 넘는 물음은 답하지 않으며(busy) 연결은 그대로다', async () => {
  const { h, raw, fetch } = await sourceHarness();
  const side = await agreedSide(h);
  raw.hold = true;
  for (let i = 0; i <= LINK_LIMITS.sourceFetches; i++) side.send('source_fetch', fetch);
  await waitFor(() => raw.reads === LINK_LIMITS.sourceFetches);
  side.send('stop_record_lookup', {});
  await waitFor(() => side.actions().includes('stop_record'));
  assert.match(h.link.metrics(), /homelab_bot_olive_link_source_unanswered_total\{reason="busy"\} 1\n/);
  raw.release();
  await waitFor(() => side.actions().filter(a => a === 'source_chunk').length === LINK_LIMITS.sourceFetches);
  await settle();
  assert.equal(side.actions().filter(a => a === 'source_chunk').length, LINK_LIMITS.sourceFetches);
  assert.equal(raw.reads, LINK_LIMITS.sourceFetches);
  assert.equal(closedWith(h.logs), undefined);
  // 처리가 끝나면 다시 받는다.
  raw.hold = false;
  side.send('source_fetch', fetch);
  await waitFor(() => side.actions().filter(a => a === 'source_chunk').length === LINK_LIMITS.sourceFetches + 1);
});

test('원문 조회(F10b-1): 넘긴 조회는 받기 상한에 센다. 읽기가 붙들린 조회 4개 + 처리 전 봉투 60개면 그대로, 하나 더 오면 receive_overflow', async () => {
  const { h, raw, fetch, linkDb } = await sourceHarness({ blockLink: true });
  try {
    const side = await agreedSide(h);
    raw.hold = true;
    for (let i = 0; i < LINK_LIMITS.sourceFetches; i++) side.send('source_fetch', fetch);
    await waitFor(() => raw.reads === LINK_LIMITS.sourceFetches);
    // 링크 쪽 DB를 막아 정지 기록 물음이 끝나지 않고 받기 상한에 남게 한다.
    linkDb.blocked = true;
    for (let i = 0; i < LINK_LIMITS.receiveQueue - LINK_LIMITS.sourceFetches; i++) side.send('stop_record_lookup', {});
    await settle(300);
    assert.equal(closedWith(h.logs), undefined);
    side.send('stop_record_lookup', {});
    await waitFor(() => closedWith(h.logs) !== undefined);
    assert.deepEqual(closedWith(h.logs), { connection: 1, reason: 'receive_overflow' });
  } finally {
    linkDb.release();
    raw.release();
  }
});

test('원문 조회(F10b-1): link.stop()은 보관소 읽기가 붙들린 조회가 끝날 때까지 기한 안에서 기다린다', async () => {
  const { h, raw, fetch } = await sourceHarness();
  const side = await agreedSide(h);
  raw.hold = true;
  side.send('source_fetch', fetch);
  await waitFor(() => raw.reads === 1);
  let stopped = false;
  const stopping = h.link.stop(5_000).then(() => { stopped = true; });
  await settle(300);
  assert.equal(stopped, false);
  raw.release();
  // 풀린 조회는 닫힌 연결이라 답하지 않고 끝나며, stop은 기한(5초)보다 먼저 돌아온다.
  await waitFor(() => stopped, 2_000);
  await stopping;
  assert.equal(side.actions().includes('source_chunk'), false);
});

test('받기 줄 상한: 처리 전 봉투가 LINK_LIMITS.receiveQueue개면 그대로, 하나 더 오면 receive_overflow로 닫는다', async () => {
  let blocked = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const db: Pick<Database, 'query'> = { query: async <T>() => { if (blocked) await gate; return { rows: [] as T[] }; } } as Pick<Database, 'query'>;
  const h = await harness({ db });
  try {
    const side = await agreedSide(h);
    blocked = true;
    for (let i = 0; i < LINK_LIMITS.receiveQueue; i++) side.send('stop_record_lookup', {});
    await settle(300);
    assert.equal(closedWith(h.logs), undefined);
    side.send('stop_record_lookup', {});
    await waitFor(() => closedWith(h.logs) !== undefined);
    assert.deepEqual(closedWith(h.logs), { connection: 1, reason: 'receive_overflow' });
  } finally {
    release();
  }
});

test('쓰기 버퍼 상한: writableLength가 LINK_LIMITS.writeBufferBytes면 답하고, 넘으면 write_overflow로 닫는다', async () => {
  // 감독이 읽지 않아 쌓인 쓰기 버퍼를 흉내 낸다. 커널 버퍼를 실제로 채우면 시험이 느리고 기계마다 다르다.
  let buffered: number | null = null;
  const connect = (options: tls.ConnectionOptions) => {
    const socket = tls.connect(options);
    Object.defineProperty(socket, 'writableLength', { configurable: true,
      get: () => buffered ?? Reflect.get(Object.getPrototypeOf(socket) as object, 'writableLength', socket) as number });
    return socket;
  };
  const h = await harness({ connect });
  const side = await agreedSide(h);
  buffered = LINK_LIMITS.writeBufferBytes;
  side.send('stop_record_lookup', {});
  await waitFor(() => side.actions().includes('stop_record'));
  assert.equal(closedWith(h.logs), undefined);
  buffered = LINK_LIMITS.writeBufferBytes + 1;
  side.send('stop_record_lookup', {});
  await waitFor(() => closedWith(h.logs) !== undefined);
  assert.deepEqual(closedWith(h.logs), { connection: 1, reason: 'write_overflow' });
});

test('재연결 박자: 인사 직후 끊기면 간격이 계속 늘고, 인사 뒤 reconnectResetMs를 붙어 있다 끊기면 처음 값으로 돌아간다', async () => {
  let clock = Date.now();
  const delays: number[] = [];
  const timers: LinkTimers = {
    setTimeout: (fn, ms) => { delays.push(ms); return setTimeout(fn, ms); },
    clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
  };
  const reset = 60_000;
  const h = await harness({ now: () => clock, timers, periods: { reconnectMaxMs: 1_000, reconnectResetMs: reset } });
  for (const [i, held] of [0, 0, reset - 1, reset].entries()) {
    const side = await agreedSide(h, i);
    clock += held;
    side.socket.destroy();
    await waitFor(() => delays.length === i + 1);
  }
  const min = PERIODS.reconnectMinMs;
  assert.deepEqual(delays, [min, min * 2, min * 4, min]);
});

// O08 F10a: 인사 뒤 실행 세대 조회와 영속, 입력의 싣기와 확정. 감독의 답을 기다리는 동안 같은 연결의 다른 물음에 답한다(수신 루프 밖).
test('입력(F10a): agreed마다 실행 세대를 묻고 033에 적으며, 입력은 저장된 본문으로 싣고 그 답을 기다리는 동안에도 정지 기록 물음에 답한다', async () => {
  const local = await localDatabase();
  running.push(async () => { await local.pg.close(); });
  const h = await harness({ db: local.db, store: new Store(local.db) });
  const side = await agreedSide(h);
  await waitFor(() => side.actions().includes('execution_generation_lookup'));
  assert.equal(side.actions().filter(a => a === 'execution_generation_lookup').length, 1);
  const lookup = side.frames[side.actions().indexOf('execution_generation_lookup')]!;
  assert.deepEqual(bodyOf(lookup), {});
  side.send('execution_generation_reply', { in_reply_to: (lookup.header as { request_id: string }).request_id, generation: 4 });
  const seen = async () => (await local.db.query<{ g: string }>('SELECT generation::text AS g FROM front_execution_generation')).rows[0]?.g;
  for (let i = 0; i < 200 && await seen() !== '4'; i++) await settle(10);
  assert.equal(await seen(), '4');
  // 입력 행을 배정하고 깨운다.
  await insertInput(local.db, { messageId: '7301', scope: { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-chat', parent: null }, actorId: 'fixture-owner', sourceRef: 'front-raw/00000000-0000-4000-8000-00000000f10a',
    sourceDigest: 'e'.repeat(64), receivedAt: h.now(), stopGeneration: 0 }, h.now());
  const job = (await inputByMessage(local.db, '7301'))!;
  h.link.kickInputs();
  await waitFor(() => side.actions().includes('input_submit'));
  const frame = side.frames[side.actions().indexOf('input_submit')]!;
  const checked = verify(frame, { now: h.now(), expectedRecipient: 'supervisor', publicKeyFor: s => s === 'front-door' ? frontKeys.publicKey : undefined,
    handshake: 'agreed', intakeOpen: true, generations: { stop: { known: true, current: 0, prepared: null }, execution: { known: true, current: 4, prepared: null } },
    awaiting: () => undefined, nonces: new NonceBook(h.now) });
  assert.ok(checked.ok, JSON.stringify(checked));
  assert.deepEqual(bodyOf(frame), inputBody(job));
  // 감독이 그 답을 붙든 채 정지 기록을 묻는다. 링크는 답한다.
  side.send('stop_record_lookup', {});
  await waitFor(() => side.actions().includes('stop_record'));
  const state = async () => (await local.db.query<{ state: string; outcome: string | null }>('SELECT state, outcome FROM front_input_jobs')).rows[0];
  assert.deepEqual(await state(), { state: 'open', outcome: null });
  side.send('job_status', { in_reply_to: (frame.header as { request_id: string }).request_id, job_id: job.jobId, action: 'input_submit',
    request_digest: job.requestDigest, status: { state: 'confirmed', result: { outcome: 'queued' } } });
  for (let i = 0; i < 200 && (await state())?.state !== 'confirmed'; i++) await settle(10);
  assert.deepEqual(await state(), { state: 'confirmed', outcome: 'queued' });
  assert.equal(h.logs.filter(l => l.event === 'olive_link_rejected').length, 0);
});

test('입력(F10a): 접수의 질의가 던져 다시 읽으라고 하면 바로 한 번, 다음 박자에 한 번 더 읽어 그 사이 확정된 입력을 싣는다', async () => {
  const local = await localDatabase();
  running.push(async () => { await local.pg.close(); });
  let tick = () => {};
  const timers: LinkTimers = {
    setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    setInterval: (fn, ms) => { if (ms === PERIODS.tickMs) tick = fn; return 0; }, clearInterval: () => {},
  };
  let reads = 0;
  const h = await harness({ db: { query: (sql, params) => { if (sql.includes('FROM front_input_jobs WHERE state')) reads++; return local.db.query(sql, params); } }, store: new Store(local.db), timers });
  const side = await agreedSide(h);
  await waitFor(() => side.actions().includes('execution_generation_lookup'));
  const lookup = side.frames[side.actions().indexOf('execution_generation_lookup')]!;
  side.send('execution_generation_reply', { in_reply_to: (lookup.header as { request_id: string }).request_id, generation: 1 });
  await waitFor(() => reads === 1);
  h.link.kickInputs(true);
  await waitFor(() => reads === 2);
  await settle(50);
  await insertInput(local.db, { messageId: '7302', scope: { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-chat', parent: null }, actorId: 'fixture-owner', sourceRef: 'front-raw/00000000-0000-4000-8000-00000000f10b',
    sourceDigest: 'e'.repeat(64), receivedAt: h.now(), stopGeneration: 0 }, h.now());
  assert.equal(side.actions().includes('input_submit'), false);
  tick();
  await waitFor(() => side.actions().includes('input_submit'));
});

const BASE: RepositoryBase = { state: 'pinned', repository_id: 4242, commit: '1a'.repeat(20), tree: '2b'.repeat(20) };
const LOOKUP = { repository: 'example-org/example-app' };
const answersOf = (side: SupervisorSide) => side.frames.map((frame, i) => ({ frame, i })).filter(({ frame }) => (frame.header as { action: string }).action === 'base_reply');

test('저장소 기준 조회: 읽은 값을 물은 저장소와 함께 답하고, 감독의 검증기가 그 답을 받는다', async () => {
  const asked: string[] = [];
  const h = await harness({ bases: async repository => { asked.push(repository); return BASE; } });
  const side = await agreedSide(h);
  const id = side.send('base_lookup', LOOKUP);
  await waitFor(() => answersOf(side).length === 1);
  const { frame, i } = answersOf(side)[0]!;
  assert.deepEqual(bodyOf(frame), { in_reply_to: id, ...LOOKUP, base: BASE });
  assert.ok(side.check(i).ok);
  assert.deepEqual(asked, [LOOKUP.repository]);
});

test('저장소 기준 조회: 읽는 동안 다른 조회에 답하고, 연결당 상한을 넘는 물음에는 답하지 않으며, 끝나면 다시 받는다', async () => {
  const waiting: ((base: RepositoryBase) => void)[] = [];
  const h = await harness({ bases: () => new Promise(resolve => { waiting.push(resolve); }) });
  const side = await agreedSide(h);
  for (let i = 0; i <= LINK_LIMITS.baseLookups; i++) side.send('base_lookup', LOOKUP);
  side.send('stop_record_lookup', {});
  await waitFor(() => side.actions().includes('stop_record'));
  assert.equal(waiting.length, LINK_LIMITS.baseLookups);
  assert.deepEqual(h.logs.filter(l => l.event === 'olive_link_base').map(l => l.fields), [{ result: 'busy' }]);
  assert.equal(answersOf(side).length, 0);
  for (const resolve of waiting.splice(0)) resolve(BASE);
  await waitFor(() => answersOf(side).length === LINK_LIMITS.baseLookups);
  side.send('base_lookup', LOOKUP);
  await waitFor(() => waiting.length === 1);
  waiting[0]!(BASE);
  await waitFor(() => answersOf(side).length === LINK_LIMITS.baseLookups + 1);
});

test('저장소 기준 조회: 연결이 닫히면 그 연결의 읽기를 끊고 더 읽지 않으며, 새 연결의 물음은 처음부터 읽어 답한다', async () => {
  // 첫 연결의 읽기는 끊길 때까지 답하지 않는다.
  const signals: AbortSignal[] = [];
  let hang = true;
  const send = ((url: string, init: RequestInit) => {
    const signal = init.signal!;
    signals.push(signal);
    if (hang) return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => { reject(signal.reason as Error); }); });
    return Promise.resolve(new Response(JSON.stringify(url.includes('/branches/') ? { name: 'main', commit: { sha: '1a'.repeat(20), commit: { tree: { sha: '2b'.repeat(20) } } } }
      : { id: 4242, full_name: LOOKUP.repository, default_branch: 'main' })));
  }) as typeof fetch;
  const policy = { change: { repositories: [{ repoId: 4242, fullName: LOOKUP.repository, baseBranches: ['main'] }] } } as unknown as Policy;
  const results: unknown[] = [];
  const h = await harness({ bases: repositoryBaseReader({ enabled: () => true, policy: async () => policy, log: (_event, fields = {}) => { results.push(fields.result); }, send }) });
  const first = await agreedSide(h);
  for (let i = 0; i < LINK_LIMITS.baseLookups; i++) first.send('base_lookup', LOOKUP);
  await waitFor(() => signals.length === LINK_LIMITS.baseLookups);
  assert.deepEqual(signals.map(signal => signal.aborted), [false, false]);
  first.socket.destroy();
  await waitFor(() => results.length === LINK_LIMITS.baseLookups);
  assert.deepEqual(results, ['read_failed', 'read_failed']);
  assert.equal(signals.length, LINK_LIMITS.baseLookups);
  hang = false;
  const second = await agreedSide(h, 1);
  second.send('base_lookup', LOOKUP);
  await waitFor(() => answersOf(second).length === 1);
  assert.deepEqual(bodyOf(answersOf(second)[0]!.frame).base, BASE);
  assert.equal(signals.slice(LINK_LIMITS.baseLookups).some(signal => signal.aborted), false);
});

test('저장소 기준 조회: 읽는 쪽이 던지거나 없으면 답하지 않고 연결은 그대로다. 정책이 어긋난 연결의 물음은 읽지 않는다', async () => {
  const throwing = await harness({ bases: async () => { throw new Error('policy_unavailable'); } });
  const without = await harness();
  for (const h of [throwing, without]) {
    const side = await agreedSide(h);
    side.send('base_lookup', LOOKUP);
    side.send('stop_record_lookup', {});
    await waitFor(() => side.actions().includes('stop_record'));
    await settle();
    assert.equal(answersOf(side).length, 0);
    assert.equal(h.link.state(), 'agreed');
  }
  assert.ok(throwing.logs.some(l => l.event === 'olive_link_receive_failed'));
  assert.deepEqual(without.logs.filter(l => l.event === 'olive_link_unhandled').map(l => l.fields), [{ action: 'base_lookup' }]);
  let reads = 0;
  const mismatch = await harness({ bases: async () => { reads++; return BASE; } });
  const side = await mismatch.side(0);
  side.replyHandshake('policy-8');
  await waitFor(() => mismatch.link.state() === 'policy_mismatch');
  side.send('base_lookup', LOOKUP);
  await waitFor(() => mismatch.logs.some(l => l.event === 'olive_link_rejected' && l.fields.reason === 'policy_mismatch'));
  assert.equal(reads, 0);
});

test('섞인 판: 기준을 묻지 않는 앞 판의 감독에는 기준 봉투를 하나도 보내지 않고 읽지도 않는다', async () => {
  let reads = 0;
  const h = await harness({ bases: async () => { reads++; return BASE; } });
  const side = await agreedSide(h);
  side.send('stop_record_lookup', {});
  side.send('job_lookup', { job_id: '00000000-0000-4000-8000-0000000000bb', action: 'publication_candidate', request_digest: 'b'.repeat(64) });
  await waitFor(() => side.actions().includes('job_status') && side.actions().includes('stop_record'));
  assert.deepEqual(side.replies().sort(), ['handshake', 'job_status', 'stop_record']);
  assert.equal(reads, 0);
});

const PULL: PinnedPull = { state: 'pinned', repository_id: 4242, draft: false, base: { commit: '1a'.repeat(20), tree: '2b'.repeat(20) }, head: { commit: '3c'.repeat(20), tree: '4d'.repeat(20) } };
const ASKED_PULL = { repository: LOOKUP.repository, number: 42 };
const pullAnswersOf = (side: SupervisorSide) => side.frames.map((frame, i) => ({ frame, i })).filter(({ frame }) => (frame.header as { action: string }).action === 'pull_reply');

test('PR 고정 조회: 읽은 값을 물은 저장소와 번호와 함께 답하고, 감독의 검증기가 그 답을 받는다', async () => {
  const asked: unknown[] = [];
  const h = await harness({ pulls: async (repository, number) => { asked.push([repository, number]); return PULL; } });
  const side = await agreedSide(h);
  const id = side.send('pull_lookup', ASKED_PULL);
  await waitFor(() => pullAnswersOf(side).length === 1);
  const { frame, i } = pullAnswersOf(side)[0]!;
  assert.deepEqual(bodyOf(frame), { in_reply_to: id, ...ASKED_PULL, pull: PULL });
  assert.ok(side.check(i).ok);
  assert.deepEqual(asked, [[ASKED_PULL.repository, 42]]);
});

test('PR 고정 조회: 연결당 상한을 넘는 물음에는 답하지 않고, 그동안 저장소 기준 조회의 자리는 그대로이며, 끝나면 다시 받는다', async () => {
  const waiting: ((pull: PinnedPull) => void)[] = [];
  const h = await harness({ pulls: () => new Promise(resolve => { waiting.push(resolve); }), bases: async () => BASE });
  const side = await agreedSide(h);
  for (let i = 0; i <= LINK_LIMITS.pullLookups; i++) side.send('pull_lookup', ASKED_PULL);
  side.send('base_lookup', LOOKUP);
  await waitFor(() => answersOf(side).length === 1);
  assert.equal(waiting.length, LINK_LIMITS.pullLookups);
  assert.deepEqual(h.logs.filter(l => l.event === 'olive_link_pull').map(l => l.fields), [{ result: 'busy' }]);
  assert.equal(pullAnswersOf(side).length, 0);
  for (const resolve of waiting.splice(0)) resolve(PULL);
  await waitFor(() => pullAnswersOf(side).length === LINK_LIMITS.pullLookups);
  side.send('pull_lookup', ASKED_PULL);
  await waitFor(() => waiting.length === 1);
  waiting[0]!(PULL);
  await waitFor(() => pullAnswersOf(side).length === LINK_LIMITS.pullLookups + 1);
});

test('PR 고정 조회: 연결이 닫히면 읽는 쪽에 알리고, 던지거나 없으면 답하지 않으며, 정책이 어긋난 연결의 물음은 읽지 않는다', async () => {
  let closed: AbortSignal | undefined;
  const cut = await harness({ pulls: (_repository, _number, signal) => { closed = signal; return new Promise(() => {}); } });
  const first = await agreedSide(cut);
  first.send('pull_lookup', ASKED_PULL);
  await waitFor(() => closed !== undefined);
  assert.equal(closed!.aborted, false);
  first.socket.destroy();
  await waitFor(() => closed!.aborted);
  const throwing = await harness({ pulls: async () => { throw new Error('policy_unavailable'); } });
  const without = await harness();
  for (const h of [throwing, without]) {
    const side = await agreedSide(h);
    side.send('pull_lookup', ASKED_PULL);
    side.send('stop_record_lookup', {});
    await waitFor(() => side.actions().includes('stop_record'));
    await settle();
    assert.equal(pullAnswersOf(side).length, 0);
    assert.equal(h.link.state(), 'agreed');
  }
  assert.ok(throwing.logs.some(l => l.event === 'olive_link_receive_failed'));
  assert.deepEqual(without.logs.filter(l => l.event === 'olive_link_unhandled').map(l => l.fields), [{ action: 'pull_lookup' }]);
  let reads = 0;
  const mismatch = await harness({ pulls: async () => { reads++; return PULL; } });
  const side = await mismatch.side(0);
  side.replyHandshake('policy-8');
  await waitFor(() => mismatch.link.state() === 'policy_mismatch');
  side.send('pull_lookup', ASKED_PULL);
  await waitFor(() => mismatch.logs.some(l => l.event === 'olive_link_rejected' && l.fields.reason === 'policy_mismatch'));
  assert.equal(reads, 0);
});

const FETCH = { commit: null, offset: 0 };
const PIECE = { state: 'chunk', commit: '3c'.repeat(20), bundle_digest: 'd'.repeat(64), total: 2, chunk_b64url: Buffer.from('{}').toString('base64url') } as const;
const knowledgeAnswersOf = (side: SupervisorSide) => side.frames.map((frame, i) => ({ frame, i })).filter(({ frame }) => (frame.header as { action: string }).action === 'knowledge_chunk');

test('지식 글 조회: 물은 커밋과 위치를 되풀이해 답하고 감독의 검증기가 받는다. 동시에 하나만 처리하고, 끝나면 다시 받는다', async () => {
  const waiting: (() => void)[] = [];
  const h = await harness({ knowledge: () => new Promise(resolve => { waiting.push(() => { resolve(PIECE); }); }) });
  const side = await agreedSide(h);
  const id = side.send('knowledge_fetch', FETCH);
  await waitFor(() => waiting.length === 1);
  side.send('knowledge_fetch', FETCH);
  await waitFor(() => h.logs.some(l => l.event === 'olive_link_knowledge' && l.fields.result === 'busy'));
  assert.equal(waiting.length, LINK_LIMITS.knowledgeFetches);
  waiting[0]!();
  await waitFor(() => knowledgeAnswersOf(side).length === 1);
  const { frame, i } = knowledgeAnswersOf(side)[0]!;
  assert.deepEqual(bodyOf(frame), { in_reply_to: id, asked_commit: null, offset: 0, piece: PIECE });
  assert.ok(side.check(i).ok);
  const next = side.send('knowledge_fetch', { commit: PIECE.commit, offset: 1 });
  await waitFor(() => waiting.length === 2);
  waiting[1]!();
  // 끝(2)을 넘는 조각이라 싣기 전의 검사가 막는다. 틀린 조각은 답하지 않은 것이 된다.
  await waitFor(() => h.logs.some(l => l.event === 'olive_link_receive_failed'));
  assert.equal(knowledgeAnswersOf(side).some(({ frame: answer }) => bodyOf(answer).in_reply_to === next), false);
});

test('지식 글 조회: 연결이 닫히면 읽는 쪽에 알리고, 읽는 쪽이 없으면 답하지 않으며, 정책이 어긋난 연결의 물음은 읽지 않는다', async () => {
  let closed: AbortSignal | undefined;
  const cut = await harness({ knowledge: (_asked, signal) => { closed = signal; return new Promise(() => {}); } });
  const first = await agreedSide(cut);
  first.send('knowledge_fetch', FETCH);
  await waitFor(() => closed !== undefined);
  assert.equal(closed!.aborted, false);
  first.socket.destroy();
  await waitFor(() => closed!.aborted);
  const without = await harness();
  const bare = await agreedSide(without);
  bare.send('knowledge_fetch', FETCH);
  await waitFor(() => without.logs.some(l => l.event === 'olive_link_unhandled'));
  assert.equal(without.link.state(), 'agreed');
  let reads = 0;
  const mismatch = await harness({ knowledge: async () => { reads++; return PIECE; } });
  const side = await mismatch.side(0);
  side.replyHandshake('policy-8');
  await waitFor(() => mismatch.link.state() === 'policy_mismatch');
  side.send('knowledge_fetch', FETCH);
  await waitFor(() => mismatch.logs.some(l => l.event === 'olive_link_rejected' && l.fields.reason === 'policy_mismatch'));
  assert.equal(reads, 0);
});

test('지식 글 조회: 물음에 저장소, 브랜치, 경로, 토큰을 넣은 감독의 표본은 계약에서 거절되고 GitHub 요청이 없다. 바른 표본은 읽으러 간다', async () => {
  const reply = fixture('handshake-reply.json');
  const awaited = Object.keys(reply.fx.context.awaiting)[0]!;
  let n = 0;
  const requests: string[] = [];
  const h = await harness({ now: () => reply.fx.context.now, from: reply.fx.context.now - 3_600_000, policy: reply.fx.context.own_policy_revision,
    supervisorPublic: createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: reply.fx.keys.supervisor }, format: 'jwk' }),
    ids: () => ({ requestId: n++ === 0 ? awaited : freshIds().requestId, nonce: freshIds().nonce }),
    knowledge: repositoryKnowledgeReader({ source: { app: { appId: '1', privateKey: FAKE_APP_KEY }, repositoryId: 5150 }, log: () => {},
      send: (async (url: string) => { requests.push(url); return new Response('{}', { status: 404 }); }) as typeof fetch }).ask });
  const side = await h.side(0);
  side.raw(reply.bytes);
  await waitFor(() => h.link.state() === 'agreed');
  const rejected = () => h.logs.filter(l => l.event === 'olive_link_rejected').map(l => l.fields.reason);
  const names = ['repository', 'branch', 'path', 'token'];
  for (const [at, name] of names.entries()) {
    side.raw(fixture(`../reject/knowledge-fetch-${name}-field.json`).bytes);
    await waitFor(() => rejected().length === at + 1);
  }
  assert.deepEqual(rejected(), ['unknown_field', 'unknown_field', 'unknown_field', 'forbidden_field']);
  assert.deepEqual(requests, []);
  side.raw(fixture('knowledge-fetch.json').bytes);
  await waitFor(() => knowledgeAnswersOf(side).length === 1);
  assert.deepEqual(bodyOf(knowledgeAnswersOf(side)[0]!.frame).piece, { state: 'unavailable', reason: 'read_failed' });
  assert.equal(requests.length, 1);
});

// 지식 저장소의 가짜 응답. 글 하나이고, 글과 경로와 오류 글에 표식이 있다.
const KNOWLEDGE = '/repos/ukyi-app/olive-knowledge';
function knowledgeGitHub(mark: string, fail: () => boolean) {
  const text = Buffer.from(`# ${mark}`);
  const blob = createHash('sha1').update(`blob ${text.length}\0`).update(text).digest('hex');
  const head = '3c'.repeat(20);
  const answers: Record<string, unknown> = {
    [`${KNOWLEDGE}/installation`]: { id: 900 },
    '/app/installations/900/access_tokens': { token: 'ghs_fixture', expires_at: new Date(Date.now() + 3_600_000).toISOString(), permissions: { contents: 'read', metadata: 'read' }, repositories: [{ id: 5150, full_name: 'ukyi-app/olive-knowledge' }] },
    [KNOWLEDGE]: { id: 5150, full_name: 'ukyi-app/olive-knowledge', private: true, visibility: 'private', description: mark },
    [`${KNOWLEDGE}/git/ref/heads/main`]: { ref: 'refs/heads/main', object: { type: 'commit', sha: head } },
    [`${KNOWLEDGE}/git/trees/${head}`]: { sha: head, truncated: false, tree: [{ path: `lessons/${mark}.md`, mode: '100644', type: 'blob', sha: blob, size: text.length }] },
    [`${KNOWLEDGE}/git/blobs/${blob}`]: { sha: blob, size: text.length, encoding: 'base64', content: text.toString('base64') },
  };
  return (pathname: string) => fail() && pathname.includes('/git/ref/') ? new Response(JSON.stringify({ message: mark }), { status: 500 })
    : pathname in answers ? new Response(JSON.stringify(answers[pathname])) : new Response(JSON.stringify({ message: mark }), { status: 404 });
}

// ---- 배운 문장 조회: 봇이 묻고 감독이 답한다.
const idAt = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const SENTENCE = '온실의 창은 낮에만 연다.';
const learnedBundle = (over: Record<string, unknown> = {}) => ({ v: 1, ledger: '5e'.repeat(32), notes: [{ note_id: idAt(1), input_job_ids: [idAt(9)], said_at: 1, expires_at: 2_592_000_001, kind: 'rule', grade: 'said', replaces: null, sentence: SENTENCE }],
  erase: [] as string[], ...over });
const learnedAsks = (side: SupervisorSide) => side.frames.flatMap((frame, i) => (frame.header as { action: string }).action === 'learned_fetch' ? [{ i, id: (frame.header as { request_id: string }).request_id, body: bodyOf(frame) }] : []);
function answerLearned(side: SupervisorSide, id: string, bundle: unknown, digest?: string): void {
  const bytes = Buffer.from(JSON.stringify(bundle));
  side.send('learned_chunk', { in_reply_to: id, piece: { state: 'chunk', bundle_digest: digest ?? createHash('sha256').update(bytes).digest('hex'), chunk_b64url: bytes.toString('base64url') } });
}

test('배운 문장 묻기: 번호를 차례대로 한 번씩 실어 감독의 검증기가 받고, 묶음과 held를 가른다. 어긋난 묶음은 통째로 모름이고 글은 기록에 없다', async () => {
  const h = await harness();
  const side = await agreedSide(h);
  const ask = async (asked: { rejected: string[]; ask: string[] }, answer: (id: string) => void) => {
    const before = learnedAsks(side).length;
    const read = h.link.learnedFetch(asked);
    await waitFor(() => learnedAsks(side).length === before + 1);
    answer(learnedAsks(side).at(-1)!.id);
    return await read;
  };
  const got = await ask({ rejected: [idAt(7)], ask: [idAt(5), idAt(4), idAt(5)] }, id => { answerLearned(side, id, learnedBundle({ erase: [idAt(4)] })); });
  const [first] = learnedAsks(side);
  assert.deepEqual(first!.body, { rejected: [idAt(7)], ask: [idAt(4), idAt(5)] });
  assert.ok(side.check(first!.i).ok);
  assert.deepEqual(got, { kind: 'bundle', bundle: learnedBundle({ erase: [idAt(4)] }) });
  assert.deepEqual(await ask({ rejected: [], ask: [] }, id => { side.send('learned_chunk', { in_reply_to: id, piece: { state: 'unavailable', reason: 'held' } }); }), { kind: 'held' });
  assert.deepEqual(await ask({ rejected: [], ask: [] }, id => { answerLearned(side, id, learnedBundle(), 'a'.repeat(64)); }), { kind: 'unknown' }, '지문이 다르다');
  assert.deepEqual(await ask({ rejected: [], ask: [idAt(4)] }, id => { answerLearned(side, id, learnedBundle({ erase: [idAt(6)] })); }), { kind: 'unknown' }, '묻지 않은 번호다');
  assert.deepEqual(h.logs.filter(l => l.event === 'olive_link_learned').map(l => l.fields), [{ result: 'dropped', cause: 'digest' }, { result: 'dropped', cause: 'not_asked' }]);
  // 계약에 없는 번호는 싣지 못한다. 그래도 던지지 않고 연결은 그대로다.
  const sent = learnedAsks(side).length;
  assert.deepEqual(await h.link.learnedFetch({ rejected: [], ask: ['온실'] }), { kind: 'unknown' });
  assert.deepEqual(await h.link.learnedFetch({ rejected: [], ask: Array.from({ length: 41 }, (_, at) => idAt(at)) }), { kind: 'unknown' });
  assert.equal(learnedAsks(side).length, sent);
  assert.equal(h.link.state(), 'agreed');
  for (const text of [JSON.stringify(h.logs), h.link.metrics()]) assert.equal(text.includes('온실'), false);
});

test('배운 문장 묻기: 시한이 지나거나 연결이 닫히면 모름이고, 시한은 연결을 닫지 않는다. 늦은 답과 묻지 않은 답은 버린다', async () => {
  let clock = Date.now();
  const h = await harness({ now: () => clock });
  const side = await agreedSide(h);
  // 인사 뒤 링크가 스스로 묻는 실행 세대도 같은 시한에 끝난다.
  const late = h.link.learnedFetch({ rejected: [], ask: [] });
  await waitFor(() => learnedAsks(side).length === 1);
  clock += PERIODS.requestTimeoutMs;
  assert.deepEqual(await late, { kind: 'unknown' });
  assert.equal(closedWith(h.logs), undefined);
  answerLearned(side, learnedAsks(side)[0]!.id, learnedBundle());
  await waitFor(() => h.logs.some(l => l.event === 'olive_link_rejected' && l.fields.reason === 'reply_mismatch'));
  const cut = h.link.learnedFetch({ rejected: [], ask: [] });
  await waitFor(() => learnedAsks(side).length === 2);
  side.socket.destroy();
  assert.deepEqual(await cut, { kind: 'unknown' });
  // 새 연결은 앞 연결의 물음을 이어받지 않는다.
  const next = await agreedSide(h, 1);
  answerLearned(next, learnedAsks(side)[1]!.id, learnedBundle());
  await waitFor(() => h.logs.filter(l => l.event === 'olive_link_rejected').length === 2);
  assert.deepEqual(learnedAsks(next), []);
});

test('배운 문장 묻기: 인사를 마치기 전, 정책이 어긋난 연결, 멈춘 링크에서는 묻지 않는다', async () => {
  const h = await harness();
  const side = await h.side(0);
  assert.deepEqual(await h.link.learnedFetch({ rejected: [], ask: [] }), { kind: 'unknown' });
  side.replyHandshake('policy-8');
  await waitFor(() => h.link.state() === 'policy_mismatch');
  assert.deepEqual(await h.link.learnedFetch({ rejected: [], ask: [] }), { kind: 'unknown' });
  assert.deepEqual(learnedAsks(side), []);
  await h.link.stop(500);
  assert.deepEqual(await h.link.learnedFetch({ rejected: [], ask: [] }), { kind: 'unknown' });
});

test('배운 문장 묻기: 60초에 여덟 번까지만 싣고, 연결을 바꿔도 이어서 센다', async () => {
  let at = 0;
  const h = await harness({ monotonic: () => at });
  const side = await agreedSide(h);
  const waiting = Array.from({ length: LEARNED_ASK_RATE.count }, () => h.link.learnedFetch({ rejected: [], ask: [] }));
  await waitFor(() => learnedAsks(side).length === 8);
  // 상한에 걸린 물음은 답을 기다리지 않고 바로 모름이다.
  const atOnce = () => Promise.race([h.link.learnedFetch({ rejected: [], ask: [] }), settle(500).then(() => 'waiting')]);
  assert.deepEqual(await atOnce(), { kind: 'unknown' });
  assert.deepEqual(h.logs.filter(l => l.event === 'olive_link_learned').map(l => l.fields), [{ result: 'busy' }]);
  side.socket.destroy();
  await Promise.all(waiting);
  const next = await agreedSide(h, 1);
  at = 59_999;
  assert.deepEqual(await atOnce(), { kind: 'unknown' });
  assert.deepEqual(learnedAsks(next), []);
  at = 60_000;
  const again = h.link.learnedFetch({ rejected: [], ask: [] });
  await waitFor(() => learnedAsks(next).length === 1);
  answerLearned(next, learnedAsks(next)[0]!.id, learnedBundle({ notes: [] }));
  assert.deepEqual(await again, { kind: 'bundle', bundle: learnedBundle({ notes: [] }) });
});

test('배운 문장 묻기(조립): 배움 표시와 아침 PR이 이 링크로 묻고 60초에 여덟 번을 함께 쓴다. 상한에 걸린 아침은 쓰지 않고, 풀리면 감독이 준 문장을 올린다', async () => {
  let at = 0;
  const h = await harness({ monotonic: () => at });
  const side = await agreedSide(h);
  const local = await localDatabase();
  const f = await botFixture(local.db, { start: Date.UTC(2027, 0, 10, 22) });
  const github = new Knowledge();
  github.refs.set('heads/main', github.commitFiles({ 'INDEX.md': '# 색인\n', [LEARNED_PATH]: LEARNED_TOP }).sha);
  const notes = [{ note_id: idAt(1), input_job_ids: [idAt(9)], said_at: f.now(), expires_at: f.now() + 2_592_000_000, kind: 'rule', grade: 'said', replaces: null, sentence: SENTENCE }];
  const answered = new Set<string>();
  const serving = setInterval(() => { for (const { id } of learnedAsks(side)) if (!answered.has(id)) { answered.add(id); answerLearned(side, id, learnedBundle({ notes })); } }, 5);
  running.push(async () => { clearInterval(serving); await local.pg.close(); });
  const results: unknown[] = [];
  const learn = createFrontLearn({ db: local.db, store: f.store, gate: f.gate, link: h.link, discord: () => undefined, now: f.now, send: github.fetch, shutdown: new AbortController().signal,
    pull: { source: { app: { appId: '1', privateKey: FAKE_APP_KEY }, repositoryId: REPO.id }, briefing: { time: '08:50', timezone: 'Asia/Seoul' } },
    log: (event, fields) => { if (event === 'front_learn_pull') results.push(fields?.result); } });
  const turn = async (name: string, later: number) => {
    f.advance(later);
    f.policy.confirmedAt = f.now();
    github.clock = f.now();
    await learn.loops.find(loop => loop.name === name)!.step();
  };
  // 한국 시각 7시 10분부터 8시 10분까지 표시가 일곱 번 묻는다. 8시 40분의 아침은 처음과 첫 blob 직전에 한 번씩 물어야 한다.
  for (let i = 0; i < LEARNED_ASK_RATE.count - 1; i++) await turn('front_learn_mark', 600_000);
  assert.equal(learnedAsks(side).length, 7);
  await turn('front_learn_pull', 1_800_000);
  assert.deepEqual([learnedAsks(side).length, results, github.writes], [8, ['failed'], []]);
  at = LEARNED_ASK_RATE.windowMs;
  await turn('front_learn_pull', 180_000);
  assert.deepEqual([results.at(-1), github.open.map(pull => github.files(pull.head.ref)[LEARNED_PATH]!.includes(SENTENCE))], ['opened', [true]]);
});

// ---- 진입점: 환경변수로 읽은 설정으로 게시 서버를 띄우고, 가짜 감독이 링크로 묻는다. GitHub는 요청을 적는 가짜다.
// 두 App의 자격은 운영처럼 넣어 둔다. 자격이 있어도 스위치가 그것을 쓰지 않아야 한다.
async function bootLinked(switches: Record<string, string>, options: { repository?: Parameters<typeof repositoryPolicy>[0]; confirmedAt?: number; gateway?: boolean; github?: (pathname: string, signal: AbortSignal) => Response | Promise<Response>; discord?: (call: string, body: unknown) => unknown } = {}) {
  const local = await localDatabase();
  const pki = makePki();
  const fake = new FakeSupervisor(pki, pki.supervisor(), Date.now);
  const leaf = pki.frontDoor();
  const files: Record<string, string> = { '/t/ca': pki.ca.pem, '/t/crt': leaf.pem, '/t/key': leaf.keyPem, '/v/sign': pem(frontKeys.privateKey, 'pkcs8'), '/v/sup': pem(supervisorKeys.publicKey, 'spki') };
  const config = loadPublisherConfig({ DATABASE_URL: 'postgresql://u:p@db/x', DISCORD_BOT_TOKEN: 't', GRAFANA_READER_TOKEN: 't', HEALTHCHECKS_PING_URL: 'https://hc.example/x', GITHUB_REVIEW_WEBHOOK_SECRET: 'fixture-webhook-secret',
    WORKER_URL: 'http://worker:8080/', GRAFANA_URL: 'http://grafana/', KUBERNETES_API_URL: 'https://k8s/', WORKER_CONTROL_PRIVATE_KEY: pem(generateKeyPairSync('ed25519').privateKey, 'pkcs8'),
    GITHUB_REVIEW_APP_ID: '1', GITHUB_REVIEW_APP_PRIVATE_KEY: pem(FAKE_APP_KEY, 'pkcs8'), GITHUB_WRITER_APP_ID: '2', GITHUB_WRITER_APP_PRIVATE_KEY: pem(FAKE_APP_KEY, 'pkcs8'),
    RUNTIME_POLICIES: JSON.stringify({ revision: 'r1', owner: '100000000000000001', guild: '100000000000000002', conversationChannel: '100000000000000003', notificationChannel: '100000000000000004', dmEnabled: false, services: ['homelab-bot'],
      change: { repositories: [repositoryPolicy(options.repository)] } }),
    OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm', OLIVE_LINK_SUPERVISOR_HOST: SUPERVISOR_DNS, OLIVE_LINK_SUPERVISOR_PORT: '8443', OLIVE_LINK_SUPERVISOR_NAMESPACE: SUPERVISOR_NS, OLIVE_LINK_SUPERVISOR_DNS_NAME: SUPERVISOR_DNS,
    OLIVE_LINK_FRONT_DOOR_NAMESPACE: FRONT_DOOR_NS, OLIVE_LINK_POLICY_REVISION: POLICY, OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt', OLIVE_LINK_TLS_KEY_FILE: '/t/key',
    OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup', ...switches }, Date.now());
  // 설정이 거절되면 여기까지 오지 않는다. 먼저 열면 닫을 곳이 없는 서버가 남아 시험 프로세스가 끝나지 않는다.
  await fake.start();
  const github: string[] = [];
  const send = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.hostname !== 'api.github.com') return new Response('OK');
    github.push(`${init.method ?? 'GET'} ${url.pathname} ${new Headers(init.headers).get('authorization') ?? '자격 없음'}`);
    if (options.github) return options.github(url.pathname, init.signal!);
    return new Response(JSON.stringify(url.pathname.includes('/branches/') ? { name: 'main', commit: { sha: '1a'.repeat(20), commit: { tree: { sha: '2b'.repeat(20) } } } }
      : { id: REPO.id, full_name: REPO.fullName, default_branch: 'main' }));
  }) as typeof fetch;
  const logs: LogLine[] = [];
  // 명령 처리기는 첫 READY에서 조립된다. 그것을 보는 시험만 Discord를 붙인다.
  const gw = options.gateway ? new FakeGateway() : undefined;
  await gw?.start();
  const discord = gw && { discord: { request: async (method: string, path: string, body?: unknown) => options.discord?.(`${method} ${path}`, body) ?? [] }, allowGatewayUrl: (url: URL) => url.hostname === '127.0.0.1', identifySpacingMs: 0 };
  const publisher = await startPublisher(options.confirmedAt === undefined ? config : { ...config, policy: { ...config.policy, confirmedAt: options.confirmedAt } }, { db: local.db, send, ...discord, gatewayUrl: gw ? async () => ({ url: gw.url }) : () => new Promise(() => {}), ports: { app: 0, alerts: 0 }, serviceAccount: { tokenFile: '/nonexistent', caFile: null }, idleMs: 20, stopTimeoutMs: 3000,
    log: (event, fields = {}) => { logs.push({ event, fields }); },
    oliveLink: { readFile: path => files[path]!, connect: options => tls.connect({ ...options, host: '127.0.0.1', port: fake.port }) } });
  running.push(async () => { await publisher.stop(); await gw?.close(); await fake.close(); await local.pg.close(); });
  if (gw) await waitFor(() => publisher.handlers() !== undefined);
  await waitFor(() => (fake.sides[0]?.frames.length ?? 0) > 0);
  const side = fake.sides[0]!;
  side.replyHandshake();
  await waitFor(() => side.actions().includes('execution_generation_lookup'));
  side.send('execution_generation_reply', { in_reply_to: (side.frames[side.actions().indexOf('execution_generation_lookup')]!.header as { request_id: string }).request_id, generation: 1 });
  const ask = async (action: string, body: unknown) => {
    const id = side.send(action, body);
    const answer = () => side.frames.find(frame => bodyOf(frame).in_reply_to === id);
    await waitFor(() => answer() !== undefined);
    return bodyOf(answer()!);
  };
  return { ask, side, github, logs, db: local.db, port: publisher.ports.app, handlers: () => publisher.handlers(), gw };
}
test('배운 문장(진입점): FRONT_LEARN을 켠 봇만 감독에 묻고 근거가 된 말에 표시를 단다. 끈 봇은 답이 나가도 묻지 않고, 어느 쪽에도 문장이 남지 않는다', async () => {
  const ADMIN = '100000000000000001', CHANNEL = '100000000000000003';
  const boot = async (switches: Record<string, string>) => {
    const discord: string[] = [];
    const h = await bootLinked(switches, { gateway: true, discord: call => { if (call.includes('/reactions/')) discord.push(decodeURIComponent(call)); } });
    const at = Date.now();
    await insertInput(h.db, { messageId: '7501', scope: { kind: 'channel', guild: '100000000000000002', channel: CHANNEL, parent: null }, actorId: ADMIN, sourceRef: `front-raw/${randomUUID()}`,
      sourceDigest: 'e'.repeat(64), receivedAt: at, stopGeneration: 0 }, at);
    const input = (await inputByMessage(h.db, '7501'))!;
    await settleJob(h.db, 'front_input_jobs', input.jobId, 'queued', at);
    const job = randomUUID();
    await h.db.query('INSERT INTO front_output_jobs(job_id,action,request_digest,input_job_id,candidate_digest,purpose,stop_generation,execution_generation,received_at,deadline_at,next_attempt_at,page_count,state)'
      + " VALUES ($1,'reply_candidate',$2,$3,$2,'answer',0,1,$4,$5,$5,1,'open')", [job, 'b'.repeat(64), input.jobId, at, at + 3_600_000]);
    await h.db.query("UPDATE front_output_jobs SET state = 'confirmed', outcome = 'posted', settled_at = $2 WHERE job_id = $1", [job, at]);
    return { ...h, discord, job: input.jobId };
  };
  // 둘의 차이는 FRONT_LEARN 하나다. 전제인 지식 조회만으로는 배우기가 켜지지 않는다.
  const knowledge = { FRONT_KNOWLEDGE_LOOKUP: 'on', FRONT_KNOWLEDGE_REPOSITORY_ID: '4242' };
  const off = await boot(knowledge);
  const on = await boot({ ...knowledge, FRONT_LEARN: 'on' });
  await waitFor(() => learnedAsks(on.side).length > 0, 40_000);
  const now = Date.now();
  answerLearned(on.side, learnedAsks(on.side)[0]!.id, learnedBundle({ notes: [{ note_id: idAt(1), input_job_ids: [on.job], said_at: now, expires_at: now + 2_592_000_000, kind: 'rule', grade: 'said', replaces: null, sentence: SENTENCE }] }));
  await waitFor(() => on.discord.length > 0);
  assert.deepEqual(on.discord, [`PUT /channels/${CHANNEL}/messages/7501/reactions/\u{1F4DD}/@me`]);
  assert.deepEqual([learnedAsks(off.side), off.discord], [[], []]);
  for (const h of [on, off]) {
    const controls = JSON.stringify((await h.db.query('SELECT key, value FROM controls')).rows);
    const metrics = await (await fetch(`http://127.0.0.1:${h.port}/metrics`)).text();
    assert.deepEqual([controls.includes('front-learn'), metrics.includes('homelab_bot_learn_'), h.logs.some(l => l.event.startsWith('front_learn'))], h === on ? [true, true, true] : [false, false, false]);
    for (const text of [controls, metrics, JSON.stringify(h.logs)]) assert.equal(text.includes('온실'), false);
  }
});

test('의견(진입점): FRONT_FEEDBACK을 켠 봇만 결과에 버튼을 달고 누름을 받으며 물음에 단 답장을 듣는다. 누름은 감독에 아무것도 보내지 않고, 끈 봇은 지표도 없다', async () => {
  const ADMIN = '100000000000000001', GUILD = '100000000000000002', CHANNEL = '100000000000000003';
  type Post = { id: string; content: string; components?: { components: { custom_id: string }[] }[]; message_reference?: { message_id: string } };
  for (const on of [true, false]) {
    const callbacks: unknown[] = [], posts: Post[] = [];
    const h = await bootLinked(on ? { FRONT_FEEDBACK: 'on' } : {}, { gateway: true, discord: (call, body) => {
      if (call.includes('/interactions/')) callbacks.push(wireBody(body));
      if (call !== `POST /channels/${CHANNEL}/messages`) return undefined;
      const post = { ...wireBody(body) as Omit<Post, 'id'>, id: String(910_000_000_000_000_000n + BigInt(posts.length)) };
      posts.push(post);
      return { id: post.id };
    } });
    let seq = 1;
    const press = async (custom_id: string, message: string) => {
      const [envelopes, before] = [h.side.frames.length, callbacks.length];
      h.gw!.dispatch(h.gw!.latest, ++seq, 'INTERACTION_CREATE', { id: '9100', token: 'Fixture-Interaction-Token', type: 3, channel_id: CHANNEL, guild_id: GUILD, member: { user: { id: ADMIN } }, message: { id: message }, data: { custom_id, component_type: 2 } });
      if (on) await waitFor(() => callbacks.length > before);
      await settle(200);
      assert.deepEqual(callbacks.slice(before), on ? [{ type: 7, data: { components: [{ type: 1, components: [{ type: 2, style: 2, label: '고마워요', custom_id: 'olive-done', disabled: true }] }] } }] : []);
      assert.equal(h.side.frames.length, envelopes);
    };
    const reply = async (inputJobId: string, purpose: string, text: string) => {
      const bytes = Buffer.from(JSON.stringify({ v: 1, text })), digest = sha256(bytes), job = randomUUID();
      const [asked, sent] = [h.side.frames.length, posts.length];
      assert.deepEqual(await h.ask('reply_candidate', { job_id: job, input_job_id: inputJobId, purpose, candidate_digest: digest, stop_generation: 0, execution_generation: 1 }).then(answer => answer.status), { state: 'pending' });
      const fetched = () => h.side.frames.slice(asked).find(frame => (frame.header as { action: string }).action === 'candidate_fetch');
      await waitFor(() => fetched() !== undefined);
      h.side.send('candidate_chunk', { in_reply_to: (fetched()!.header as { request_id: string }).request_id, candidate_digest: digest, offset: 0, piece: { state: 'chunk', total: bytes.length, chunk_b64url: bytes.toString('base64url') } });
      await waitFor(() => posts.length > sent);
      return { job, post: posts.at(-1)! };
    };
    // 부탁 하나의 시작 글과 결과. 결과에만 버튼이 있다.
    const result = async (messageId: string) => {
      const at = Date.now();
      await insertInput(h.db, { messageId, scope: { kind: 'channel', guild: GUILD, channel: CHANNEL, parent: null }, actorId: ADMIN, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'e'.repeat(64), receivedAt: at, stopGeneration: 0 }, at);
      const input = (await inputByMessage(h.db, messageId))!;
      await settleJob(h.db, 'front_input_jobs', input.jobId, 'queued', at);
      assert.equal((await reply(input.jobId, 'start', '조사를 시작했습니다. 보통 5분 안에 끝나요.')).post.components, undefined);
      const { job, post } = await reply(input.jobId, 'answer', '메모리 상한에 걸려 다시 떴어요.\n본 곳: fixture-api, 최근 1시간');
      assert.deepEqual(post.components?.map(line => line.components.map(button => button.custom_id)), on ? [[`olive-good:${job}`, `olive-bad:${job}`]] : undefined);
      // 글은 보냈고 그 번호를 적기 전이면 누름이 맞는 글인지 알 수 없다.
      await settle(200);
      return { job, post };
    };
    const good = await result('7501');
    await press(`olive-good:${good.job}`, good.post.id);
    const counts = async () => (await h.db.query('SELECT (SELECT count(*)::int FROM front_input_jobs) AS inputs, (SELECT count(*)::int FROM outbox) AS outbox')).rows[0];
    assert.deepEqual(await counts(), { inputs: 1, outbox: 0 });
    const bad = await result('7502'), sent = posts.length;
    await press(`olive-bad:${bad.job}`, bad.post.id);
    if (on) await waitFor(() => posts.length > sent);
    assert.deepEqual(posts.slice(sent).map(post => [post.content.split('\n')[0], post.message_reference?.message_id]), on ? [['앗, 어떤 점이 아쉬웠어요? 이 글에 답장으로 편하게 말해 주세요.', '7502']] : []);
    await settle(200);
    // 부르지 않고 물음에 답장한다. 원문 보관소가 없는 봇이라 받은 말에는 지금 받을 수 없다고 답한다.
    const target = posts.at(-1)!.id;
    h.gw!.dispatch(h.gw!.latest, ++seq, 'MESSAGE_CREATE', { id: '7503', type: 19, channel_id: CHANNEL, guild_id: GUILD, author: { id: ADMIN }, content: '원인을 더 짧게 써 줘', mentions: [], message_reference: { message_id: target }, referenced_message: { id: target, author: { id: 'fixture-bot' } } });
    if (on) await waitFor(() => posts.at(-1)!.message_reference?.message_id === '7503');
    await settle(200);
    assert.equal(posts.filter(post => post.message_reference?.message_id === '7503').length, on ? 1 : 0);
    assert.deepEqual((await h.db.query('SELECT verdict FROM front_feedback ORDER BY pressed_at')).rows, on ? [{ verdict: 'good' }, { verdict: 'bad' }] : []);
    const metrics = await (await fetch(`http://127.0.0.1:${h.port}/metrics`)).text();
    // 뜨자마자 센 값이다. 누름은 다음에 셀 때 든다.
    assert.deepEqual(metrics.match(/^homelab_bot_front_feedback.*$/gm), on ? ['homelab_bot_front_feedback_total{verdict="good"} 0', 'homelab_bot_front_feedback_total{verdict="bad"} 0'] : null);
    await running.pop()!();
  }
});

// 감독이 큐에 넣은 입력에 후보를 낸다. 모르는 입력의 후보는 게시가 켜져 있어도 not_posted라 닫힌 것을 보이지 못한다.
async function offering(h: Awaited<ReturnType<typeof bootLinked>>) {
  const at = Date.now();
  await insertInput(h.db, { messageId: '7401', scope: { kind: 'channel', guild: '100000000000000002', channel: '100000000000000003', parent: null }, actorId: '100000000000000001', sourceRef: `front-raw/${randomUUID()}`,
    sourceDigest: 'e'.repeat(64), receivedAt: at, stopGeneration: 0 }, at);
  const input = (await inputByMessage(h.db, '7401'))!;
  await settleJob(h.db, 'front_input_jobs', input.jobId, 'queued', at);
  return async (action: string, extra: Record<string, unknown>) =>
    (await h.ask(action, { job_id: randomUUID(), candidate_digest: 'a'.repeat(64), input_job_id: input.jobId, stop_generation: 0, execution_generation: 1, ...extra })).status;
}
const gateOf = (logs: LogLine[], event: string) => logs.filter(l => l.event === event).map(l => l.fields);

test('저장소 기준 조회(진입점): 옛 변경 기능이 꺼져 있어도 FRONT_BASE_LOOKUP=on이면 답하고, 없거나 off면 GitHub를 읽지 않고 not_configured다', async () => {
  const on = await bootLinked({ FRONT_BASE_LOOKUP: 'on' });
  assert.deepEqual((await on.ask('base_lookup', { repository: REPO.fullName })).base, { ...BASE, repository_id: REPO.id });
  assert.deepEqual(on.github, [`GET /repos/${REPO.fullName} 자격 없음`, `GET /repos/${REPO.fullName}/branches/main 자격 없음`, `GET /repos/${REPO.fullName} 자격 없음`]);
  assert.deepEqual((await on.ask('base_lookup', { repository: 'fixture-org/other' })).base, { state: 'unavailable', reason: 'repository_not_allowed' });
  assert.equal(on.github.length, 3);
  for (const switches of [{}, { FRONT_BASE_LOOKUP: 'off' }] as Record<string, string>[]) {
    const off = await bootLinked(switches);
    assert.deepEqual((await off.ask('base_lookup', { repository: REPO.fullName })).base, { state: 'unavailable', reason: 'not_configured' });
    assert.deepEqual(off.github, []);
  }
});

test('지식 글 조회(진입점): 켜면 리뷰 App으로 읽어 답하고, 없거나 off면 GitHub 요청 0건에 not_configured다. 글과 경로와 오류 글은 로그, 지표, DB에 없다', async () => {
  const MARK = 'MARKER-KNOWLEDGE-TEXT';
  let broken = false;
  const on = await bootLinked({ FRONT_KNOWLEDGE_LOOKUP: 'on', FRONT_KNOWLEDGE_REPOSITORY_ID: '5150' }, { github: knowledgeGitHub(MARK, () => broken) });
  const lines = (h: { logs: LogLine[] }) => h.logs.filter(l => l.event.startsWith('olive_link_knowledge'));
  await waitFor(() => lines(on).length > 0);
  const preread = on.github.length;
  const answer = await on.ask('knowledge_fetch', FETCH) as { piece: { chunk_b64url: string } };
  assert.deepEqual(on.github.slice(preread).map(line => line.split(' ')[1]), [KNOWLEDGE, `${KNOWLEDGE}/git/ref/heads/main`, KNOWLEDGE], '뜰 때 미리 읽은 묶음으로 답한다');
  assert.ok(Buffer.from(answer.piece.chunk_b64url, 'base64url').toString('utf8').includes(MARK), '표식이 든 글을 실제로 읽었다');
  assert.equal((JSON.parse(Buffer.from(on.github[0]!.split(' ')[3]!.split('.')[1]!, 'base64url').toString()) as { iss: string }).iss, '1', '쓰기 App이 아니라 리뷰 App의 자격이다');
  broken = true;
  assert.deepEqual((await on.ask('knowledge_fetch', FETCH)).piece, { state: 'unavailable', reason: 'read_failed' });
  assert.deepEqual(lines(on).map(l => [l.event, Object.keys(l.fields)]), [
    ['olive_link_knowledge_preread', ['result', 'files', 'left_out', 'bytes', 'total_ms', 'installation_ms', 'head_ms', 'bundle_ms']],
    ['olive_link_knowledge', ['result', 'files', 'left_out', 'bytes', 'bundle', 'total_ms', 'head_ms', 'confirm_ms']],
    ['olive_link_knowledge', ['result', 'cause', 'total_ms', 'head_ms']]]);
  const metrics = await (await fetch(`http://127.0.0.1:${on.port}/metrics`)).text();
  assert.match(metrics, /homelab_bot_olive_link_agreed 1/);
  const tables = (await on.db.query<{ name: string }>("SELECT table_name AS name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'")).rows;
  assert.ok(tables.length > 10);
  const rows: unknown[] = [];
  for (const { name } of tables) rows.push((await on.db.query(`SELECT t::text AS row FROM "${name}" t`)).rows);
  for (const [where, text] of [['로그', JSON.stringify(on.logs)], ['지표', metrics], ['DB', JSON.stringify(rows)]] as const) assert.equal(text.includes(MARK), false, where);
  // 한 파일이 열어 둘 수 있는 시험 DB의 수에 한도가 있어 바로 닫는다.
  await running.pop()!();
  for (const switches of [{}, { FRONT_KNOWLEDGE_LOOKUP: 'off', FRONT_KNOWLEDGE_REPOSITORY_ID: '5150' }] as Record<string, string>[]) {
    const off = await bootLinked(switches, { github: knowledgeGitHub(MARK, () => false) });
    assert.deepEqual(lines(off), []);
    assert.deepEqual((await off.ask('knowledge_fetch', FETCH)).piece, { state: 'unavailable', reason: 'not_configured' });
    assert.deepEqual(off.github, []);
    await running.pop()!();
  }
});

test('지식 글 미리 읽기(진입점): 뜰 때 GitHub이 매달리거나 실패해도 봇은 뜨고 감독과 이어지며, 첫 물음이 읽어 답한다', async () => {
  for (const mode of ['hang', 'fail'] as const) {
    let booting = true;
    const answer = knowledgeGitHub('MARKER-KNOWLEDGE-TEXT', () => booting);
    const h = await bootLinked({ FRONT_KNOWLEDGE_LOOKUP: 'on', FRONT_KNOWLEDGE_REPOSITORY_ID: '5150' }, { github: (pathname, signal) => mode === 'hang' && booting
      ? new Promise((_resolve, reject) => { signal.addEventListener('abort', () => { reject(signal.reason as Error); }); }) : answer(pathname) });
    const lines = () => h.logs.filter(l => l.event.startsWith('olive_link_knowledge')).map(l => [l.event, l.fields.result, l.fields.cause]);
    await waitFor(() => mode === 'hang' ? h.github.length > 0 : lines().length > 0);
    assert.deepEqual(lines(), mode === 'hang' ? [] : [['olive_link_knowledge_preread', 'read_failed', 'http_5xx']]);
    booting = false;
    assert.equal(((await h.ask('knowledge_fetch', FETCH)).piece as { state: string }).state, 'chunk', mode);
    assert.deepEqual(lines(), [['olive_link_knowledge_preread', ...(mode === 'hang' ? ['gave_way', undefined] : ['read_failed', 'http_5xx'])], ['olive_link_knowledge', 'chunk', undefined]]);
    await running.pop()!();
  }
});

test('첫 물음 전에 봇이 멈추면 미리 읽기를 끊는다', async () => {
  let pending: AbortSignal | undefined;
  const h = await bootLinked({ FRONT_KNOWLEDGE_LOOKUP: 'on', FRONT_KNOWLEDGE_REPOSITORY_ID: '5150' }, {
    github: (_, signal) => new Promise<Response>((_resolve, reject) => {
      pending = signal;
      signal.addEventListener('abort', () => { reject(signal.reason as Error); });
    }),
  });
  await waitFor(() => pending !== undefined);
  await running.pop()!();
  assert.equal(pending?.aborted, true);
  assert.deepEqual(gateOf(h.logs, 'olive_link_knowledge_preread').map(f => [f.result, f.cause]), [['read_failed', 'closed']]);
});

test('FRONT_BASE_LOOKUP만 켠 봇(진입점)은 쓰는 길을 열지 않는다: 게시·리뷰·카드 후보를 받자마자 닫고 GitHub에 요청하지 않으며, 옛 기능의 문도 스위치로 닫혀 있다', async () => {
  const h = await bootLinked({ FRONT_BASE_LOOKUP: 'on' });
  const offer = await offering(h);
  const closed = (outcome: string) => ({ state: 'confirmed', result: { outcome } });
  for (const kind of ['pull_request', 'pull_request_review', 'knowledge_pull_request']) assert.deepEqual(await offer('publication_candidate', { kind, run_id: randomUUID() }), closed('not_posted'), kind);
  assert.deepEqual(await offer('approval_card_request', {}), closed('refused'));
  assert.deepEqual((await h.ask('pull_lookup', { repository: REPO.fullName, number: 1 })).pull, { state: 'unavailable', reason: 'not_configured' });
  await settle();
  assert.deepEqual(h.github, []);
  for (const gate of ['change_gate', 'task_gate', 'review_gate']) assert.deepEqual(gateOf(h.logs, gate), [{ state: 'closed', reason: 'switch_off' }], gate);
  assert.deepEqual(gateOf(h.logs, 'front_review_gate'), []);
});

test('게시의 기동 기록(진입점): 올릴 수 있는 저장소가 없거나 정책을 읽지 못하면 그렇다고 한 줄을 내고, 봇은 그대로 뜬다', async () => {
  const [repoId, fullName] = [...PUBLICATION_REPOSITORIES][0]!;
  const cases: [name: string, options: Parameters<typeof bootLinked>[1], line: Record<string, unknown>][] = [
    ['쓰기를 확인하지 않음', { repository: { repoId, fullName, writerAccepted: false } }, { state: 'closed', known: PUBLICATION_REPOSITORIES.size, accepted: 0 }],
    // 읽은 시각이 지금보다 뒤인 정책은 PolicyGate가 읽지 못한 것으로 본다.
    ['정책 읽기 실패', { repository: { repoId, fullName }, confirmedAt: Date.now() + 3_600_000 }, { state: 'unknown', reason: 'policy_unavailable' }],
  ];
  for (const [name, options, line] of cases) {
    // bootLinked는 봇이 떠서 감독과 인사를 나눈 뒤에 돌아온다.
    const h = await bootLinked({ FRONT_PUBLICATION: 'on' }, options);
    assert.deepEqual(gateOf(h.logs, 'front_publication_gate'), [line], name);
    assert.equal(JSON.stringify(h.logs).includes(fullName), false, name);
    // 한 파일이 열어 둘 수 있는 시험 DB의 수에 한도가 있어 바로 닫는다.
    await running.pop()!();
  }
});

test('게시와 옛 변경의 스위치(진입점): 게시만 켠 봇은 쓰기 App으로 후보를 올리러 가고 옛 변경 처리기가 없다. 옛 변경만 켠 봇과 둘 다 끈 봇에는 게시기가 없다', async () => {
  const [repoId, fullName] = [...PUBLICATION_REPOSITORIES][0]!;
  const bytes = bundleOf(new FakeGitHub().commitFiles(BASE_FILES), CHANGES, { repository: repoId });
  const digest = sha256(bytes);
  for (const [publication, change] of [[true, false], [false, true], [true, true], [false, false]] as const) {
    const name = JSON.stringify({ publication, change });
    const h = await bootLinked({ ...(publication ? { FRONT_PUBLICATION: 'on' } : {}), ...(change ? { CHANGE_PR_ENABLED: 'true' } : {}) }, { repository: { repoId, fullName }, gateway: true });
    assert.equal(h.handlers()!.changes !== undefined, change, name);
    assert.deepEqual(gateOf(h.logs, 'change_gate'), [{ state: 'closed', reason: change ? 'task_lane_closed' : 'switch_off' }], name);
    assert.deepEqual(gateOf(h.logs, 'front_publication_gate'), publication ? [{ state: 'open', known: PUBLICATION_REPOSITORIES.size, accepted: 1 }] : [], name);
    assert.equal(JSON.stringify(h.logs).includes(fullName), false, name);
    // 게시를 켜도 기준 조회는 자기 스위치대로다.
    assert.deepEqual((await h.ask('base_lookup', { repository: fullName })).base, { state: 'unavailable', reason: 'not_configured' }, name);
    const offer = await offering(h);
    assert.deepEqual(await offer('publication_candidate', { kind: 'pull_request', run_id: randomUUID(), candidate_digest: digest }), publication ? { state: 'pending' } : { state: 'confirmed', result: { outcome: 'not_posted' } }, name);
    if (publication) {
      await waitFor(() => h.side.actions().includes('candidate_fetch'));
      const asked = h.side.frames[h.side.actions().indexOf('candidate_fetch')]!;
      assert.deepEqual(bodyOf(asked), { candidate_digest: digest, offset: 0 }, name);
      h.side.send('candidate_chunk', { in_reply_to: (asked.header as { request_id: string }).request_id, candidate_digest: digest, offset: 0, piece: { state: 'chunk', total: bytes.length, chunk_b64url: bytes.toString('base64url') } });
      await waitFor(() => h.github.length > 0);
      const [method, path, , jwt] = h.github[0]!.split(' ');
      assert.deepEqual([method, path], ['POST', `/app/installations/${REPO.installationId}/access_tokens`], name);
      assert.equal((JSON.parse(Buffer.from(jwt!.split('.')[1]!, 'base64url').toString()) as { iss: string }).iss, '2', '리뷰 App이 아니라 쓰기 App의 자격이다');
    } else {
      await settle();
      assert.deepEqual([h.side.actions().includes('candidate_fetch'), h.github], [false, []], name);
    }
    // 한 파일이 열어 둘 수 있는 시험 DB의 수에 한도가 있어 바로 닫는다.
    await running.pop()!();
  }
});
