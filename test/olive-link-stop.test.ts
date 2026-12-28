import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import pg from 'pg';
import type { KeyObject } from 'node:crypto';
import * as tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { parseAdminArgs, runAdmin } from '../src/admin.js';
import { migrate, Postgres } from '../src/database.js';
import type { Database } from '../src/database.js';
import { insertLinkJob, readLinkJobs, releaseAttemptToOpen } from '../src/front-link-jobs.js';
import type { LinkJob } from '../src/front-link-jobs.js';
import { freshIds, NonceBook, seal, verify } from '../src/olive-control.js';
import type { AwaitedRequest, Generations, HandshakeState } from '../src/olive-control.js';
import { CLOCK_SKEW_MS } from '../src/olive-control-limits.js';
import { encodeFrame, FrameDecoder } from '../src/olive-framing.js';
import { OliveLink } from '../src/olive-link.js';
import type { LinkPeriods } from '../src/olive-link.js';
import { loadOliveLinkMaterial } from '../src/olive-link-config.js';
import type { OliveLinkSettings } from '../src/olive-link-config.js';
import { planStop, PREPARE_UNCONFIRMED_AFTER, RELEASE_REDELIVER_LIMIT, StopFollower } from '../src/olive-link-stop.js';
import type { StopChannel, StopCounts } from '../src/olive-link-stop.js';
import { intakeOpen, readStopLedger } from '../src/stop-ledger.js';
import { Store } from '../src/store.js';
import { localDatabase } from './helpers.js';
import { FRONT_DOOR_NS, makePki, SUPERVISOR_DNS, SUPERVISOR_NS } from './olive-link-certs.js';
import type { Pki } from './olive-link-certs.js';
import { dropDatabase } from './drop-database.js';

// O08 F3b 링크의 정지·풀기 효과: 루프백 임시 포트의 실제 TLS 1.3 위에 감독 장부의 정지 규칙(세대·준비 칸·작업 기록·답 없는 거절)을 흉내 낸
// 가짜 감독을 두고, 관리 진입점(링크 켜짐)과 링크가 같은 PGlite 원장·작업 표를 쓴다. 키는 시험이 만든 키로 직접 봉한다(공유 표본에 기대지 않는다).
// 한계: 가짜 감독이 이 저장소의 seal·verify를 쓰므로 같은 오해가 양쪽에서 통과할 수 있다. 실제 감독과의 루프백은 VM 확인의 몫이다.

const POLICY = 'policy-7';
const PERIODS: Partial<LinkPeriods> = { reconnectMinMs: 20, reconnectMaxMs: 40, requestTimeoutMs: 300, tickMs: 15, resendMinMs: 30, resendMaxMs: 120 };
const frontKeys = generateKeyPairSync('ed25519');
const supervisorKeys = generateKeyPairSync('ed25519');
const pem = (key: KeyObject, type: 'pkcs8' | 'spki') => key.export({ type, format: 'pem' }).toString();

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > until) throw new Error('waitFor timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Frame = { header: { action: string; request_id: string }; body: Record<string, unknown> };
type Recorded = { action: string; digest: string; result: Record<string, unknown> };

// 감독 장부의 정지 묶음만 흉내 낸다. 계약 거절(세대·정책)은 답하지 않고, 같은 (현관, job_id)·digest는 기록된 결과를 준다.
class Model {
  known = true;
  current = 0;
  prepared: { kind: 'stop' | 'release'; generation: number } | null = null;
  execution = 1;
  readonly book = new Map<string, Recorded>();
  applied: string[] = [];
  refuseRelease = false;
  // 이 동작은 적용하지 않고 답하지 않는다(받지 못한 것과 같다).
  readonly ignore = new Set<string>();
  // 이 동작의 바로 답을 한 번 버린다(적용은 한다).
  readonly dropReplyOnce = new Set<string>();
  // 아무 봉투에도 답하지 않는다(죽은 감독).
  silent = false;
  // false면 실행 세대 조회에 답하지 않는다(장부를 읽지 못한 감독).
  answersGeneration = true;
  generations(): Generations {
    const p = this.prepared;
    const prepared = p && ((p.kind === 'stop' && p.generation > this.current) || (p.kind === 'release' && p.generation === this.current)) ? p.generation : null;
    return { stop: this.known ? { known: true, current: this.current, prepared } : { known: false }, execution: { known: true, current: this.execution, prepared: null } };
  }
  apply(action: string, body: Record<string, unknown>): Record<string, unknown> {
    const g = body.stop_generation as number;
    this.applied.push(action);
    if (action === 'stop_prepare') { this.prepared = { kind: 'stop', generation: g }; return { outcome: 'prepared' }; }
    if (action === 'stop_commit') { this.current = g; this.prepared = null; return { outcome: 'stopped' }; }
    if (action === 'release_prepare') {
      if (this.refuseRelease) return { outcome: 'refused' };
      this.prepared = { kind: 'release', generation: g };
      return { outcome: 'prepared', execution_generation: this.execution + 1 };
    }
    this.execution = body.execution_generation as number;
    this.prepared = null;
    return { outcome: 'released' };
  }
}

class Side {
  readonly decoder = new FrameDecoder();
  readonly frames: Frame[] = [];
  readonly awaiting = new Map<string, AwaitedRequest>();
  readonly records: Record<string, unknown>[] = [];
  handshake: HandshakeState = 'none';
  constructor(readonly socket: tls.TLSSocket, readonly sup: FakeSupervisor) {
    socket.on('data', chunk => { for (const e of this.decoder.push(chunk).envelopes) this.receive(e.value as Frame); });
    socket.on('error', () => {});
  }
  send(action: string, body: unknown): string {
    const { requestId, nonce } = freshIds();
    const envelope = seal({ sender: 'supervisor', recipient: 'front-door', action, requestId, nonce, issuedAt: Date.now(), body }, supervisorKeys.privateKey);
    if (action === 'stop_record_lookup') this.awaiting.set(requestId, { action, job: null });
    const r = encodeFrame(Buffer.from(JSON.stringify(envelope)));
    if (r.ok && !this.socket.destroyed) this.socket.write(r.frame);
    return requestId;
  }
  receive(frame: Frame): void {
    this.frames.push(frame);
    const m = this.sup.model;
    if (m.silent) return;
    const v = verify(frame, { now: Date.now(), expectedRecipient: 'supervisor', publicKeyFor: s => s === 'front-door' ? frontKeys.publicKey : undefined,
      handshake: this.handshake, intakeOpen: false, generations: m.generations(), awaiting: id => this.awaiting.get(id), nonces: this.sup.nonces });
    if (!v.ok) { this.sup.rejected.push(`${frame.header.action}:${v.reason}`); return; }
    const body = v.body as Record<string, unknown>;
    if (v.action === 'handshake') {
      this.handshake = this.sup.policy === POLICY ? 'agreed' : 'policy_mismatch';
      this.send('handshake_reply', { in_reply_to: v.header.request_id, policy_revision: this.sup.policy });
      // 다시 뜬 감독은 인사가 끝나자마자 정지 기록을 묻고, 답을 받아야 복원 1단계를 마친다.
      if (this.sup.restoring) this.send('stop_record_lookup', {});
      if (this.sup.onAgreed) this.sup.onAgreed(this);
      return;
    }
    if (v.action === 'stop_record') {
      this.awaiting.delete(body.in_reply_to as string);
      this.records.push(body.record as Record<string, unknown>);
      // 복원 1단계: 권위 정지 기록을 합친 뒤에야 정지 세대를 안다(그 전의 효과는 generation_unknown으로 답 없이 거절된다).
      if (this.sup.restoring) {
        const record = body.record as { state: string; generation?: number };
        if (record.state === 'recorded' && (record.generation as number) > m.current) m.current = record.generation as number;
        m.known = true;
        this.sup.restoring = false;
      }
      return;
    }
    if (v.action === 'job_lookup') {
      const reply = () => {
        const seen = m.book.get(body.job_id as string);
        const status = seen && seen.action === body.action && seen.digest === body.request_digest ? { state: 'confirmed', result: seen.result } : { state: 'unknown' };
        this.send('job_status', { in_reply_to: v.header.request_id, job_id: body.job_id, action: body.action, request_digest: body.request_digest, status });
      };
      // 문이 닫혀 있으면 조회의 답을 문이 열릴 때까지 붙잡는다(답은 그때의 장부로 만든다).
      if (this.sup.lookupGate) void this.sup.lookupGate.then(reply);
      else reply();
      return;
    }
    if (v.action === 'execution_generation_lookup') {
      if (m.answersGeneration) this.send('execution_generation_reply', { in_reply_to: v.header.request_id, generation: m.execution });
      return;
    }
    if (v.class !== 'effect' || !v.job) return;
    if (m.ignore.has(v.action)) return;
    // 이 효과를 적용하기 전에 감독이 재시작한다. 장부는 기록·적용·확정이 한 트랜잭션이라 그 작업의 줄이 남지 않고(job_lookup은 unknown),
    // 다시 뜬 감독은 복원 1단계를 마칠 때까지 정지 세대를 모른다.
    if (this.sup.crashBefore.delete(v.action)) {
      m.known = false;
      this.sup.restoring = true;
      this.socket.destroy();
      return;
    }
    const seen = m.book.get(v.job.job_id);
    const result = seen ? seen.result : m.apply(v.action, frame.body);
    if (!seen) m.book.set(v.job.job_id, { action: v.action, digest: v.job.request_digest, result });
    // 감독은 풀기 확정 뒤 다시 열려고 재시작한다(연결이 끊긴다). 바로 답을 잃는 경우와 함께 쓴다.
    if (v.action === 'release_commit' && this.sup.restartOnRelease) setTimeout(() => this.socket.destroy(), 5);
    if (m.dropReplyOnce.delete(v.action)) return;
    this.send('job_status', { in_reply_to: v.header.request_id, ...v.job, status: { state: 'confirmed', result } });
  }
  actions(): string[] { return this.frames.map(f => f.header.action); }
}

class FakeSupervisor {
  readonly sides: Side[] = [];
  readonly model = new Model();
  readonly nonces = new NonceBook(Date.now);
  readonly rejected: string[] = [];
  policy = POLICY;
  restartOnRelease = false;
  // 이 동작을 적용하기 전에 한 번 재시작한다(아래 restoring).
  readonly crashBefore = new Set<string>();
  // 재시작 뒤 복원 1단계 중이다. 정지 기록을 받으면 끝난다.
  restoring = false;
  onAgreed?: (side: Side) => void;
  // 이 약속이 풀릴 때까지 job_lookup의 답을 붙잡는다.
  lookupGate: Promise<void> | null = null;
  server!: tls.Server;
  // listen이 실제로 고른 주소와 포트. 클라이언트가 같은 이름을 다시 해석하면 서버와 다른 루프백 계열을 고를 수 있어(이름이 두 계열에 모두
  // 등록되고 클라이언트만 ADDRCONFIG로 거르는 환경) 이 주소로 바로 접속한다. 인증서 검증은 supervisorDnsName으로 따로 한다.
  host = '';
  port = 0;
  constructor(readonly pki: Pki) {}
  async start(): Promise<void> {
    const cert = this.pki.supervisor();
    this.server = tls.createServer({ cert: cert.pem, key: cert.keyPem, ca: this.pki.ca.pem, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3' },
      socket => { this.sides.push(new Side(socket, this)); });
    this.server.on('tlsClientError', () => {});
    await new Promise<void>(resolve => this.server.listen(0, 'localhost', resolve));
    const bound = this.server.address() as AddressInfo;
    this.host = bound.address;
    this.port = bound.port;
  }
  async close(): Promise<void> {
    for (const side of this.sides) side.socket.destroy();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }
  // 모든 연결에서 현관이 보낸 효과·조회(인사 뺌)를 차례대로.
  sent(): Frame[] { return this.sides.flatMap(s => s.frames).filter(f => f.header.action !== 'handshake'); }
  effects(action?: string): Frame[] {
    const queries = ['job_lookup', 'stop_record', 'execution_generation_lookup'];
    return this.sent().filter(f => !queries.includes(f.header.action) && (!action || f.header.action === action));
  }
}

const cleanup: (() => Promise<void>)[] = [];
// PGlite 하나가 수백 MB를 잡아 파일 끝까지 모으면 시험 수만큼 쌓이므로 시험마다 닫는다. 링크·가짜 감독이 DB를 쓰므로 넣은 역순으로 돌려
// 그것들을 DB보다 먼저 멈춘다. 최상위 afterEach는 하위 시험(t.test)이 끝날 때도 돌아 부모 시험이 연 DB를 닫으므로, 하위 시험을 쓰려면
// 그 시험의 정리를 그 안에서 한다.
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn().catch(() => {}); });

async function harness(options: { policy?: string; db?: Awaited<ReturnType<typeof localDatabase>>; periods?: Partial<LinkPeriods>; monotonic?: () => number } = {}) {
  const local = options.db ?? await localDatabase();
  if (!options.db) cleanup.push(() => local.pg.close());
  const pki = makePki('olive-test-ca');
  const sup = new FakeSupervisor(pki);
  if (options.policy) sup.policy = options.policy;
  await sup.start();
  const store = new Store(local.db, Date.now);
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const start = () => {
    const leaf = pki.frontDoor();
    const settings: OliveLinkSettings = { supervisorHost: sup.host, supervisorPort: sup.port, supervisorNamespace: SUPERVISOR_NS, supervisorDnsName: SUPERVISOR_DNS,
      frontDoorNamespace: FRONT_DOOR_NS, policyRevision: POLICY, files: { OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt',
        OLIVE_LINK_TLS_KEY_FILE: '/t/key', OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' } };
    const files: Record<string, string> = { '/t/ca': pki.ca.pem, '/t/crt': leaf.pem, '/t/key': leaf.keyPem, '/v/sign': pem(frontKeys.privateKey, 'pkcs8'),
      '/v/sup': pem(supervisorKeys.publicKey, 'spki') };
    const link = new OliveLink(settings, loadOliveLinkMaterial(settings, path => files[path]!, Date.now()), {
      db: local.db, store, log: (event, fields = {}) => { logs.push({ event, fields }); }, now: Date.now, monotonic: options.monotonic,
      periods: { ...PERIODS, ...options.periods } });
    link.start();
    return link;
  };
  let link = start();
  cleanup.push(async () => { await link.stop(300); await sup.close(); });
  const admin = (action: 'on' | 'off' | 'status') => runAdmin(store, parseAdminArgs(['olive-stop', action]), { oliveLink: true });
  const jobs = async (generation: number): Promise<LinkJob[]> => (await readLinkJobs(local.db, generation))!;
  const ledger = async () => readStopLedger(local.db);
  const phase = async () => { const l = await ledger(); return l.state === 'recorded' ? `${l.phase}:${l.generation}` : l.state; };
  const restartLink = async () => { await link.stop(300); link = start(); };
  return { sup, link: () => link, logs, admin, jobs, ledger, phase, db: local.db, local, restartLink };
}
const confirmed = (jobs: LinkJob[], action: string, attempt = 1) => jobs.find(j => j.action === action && j.attempt === attempt)?.state === 'confirmed';
const linkOf = (r: Awaited<ReturnType<typeof runAdmin>>) => r.report.link;

test('정지 한 바퀴: on은 F2와 같은 결과·exit에 link 칸이고, 링크가 stop_prepare → stop_commit을 보내 감독 확인을 작업 표에 적는다', async () => {
  const h = await harness();
  const on = await h.admin('on');
  assert.deepEqual([on.code, on.report.result, on.report.stop], [0, 'stopped', { state: 'recorded', generation: 1, phase: 'stopped', stopped: true }]);
  assert.ok(on.report.link && on.report.link.step === 'stop_commit');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  assert.deepEqual(h.sup.effects().map(f => [f.header.action, f.body.stop_generation]), [['stop_prepare', 1], ['stop_commit', 1]]);
  assert.deepEqual([h.sup.model.current, h.sup.model.applied], [1, ['stop_prepare', 'stop_commit']]);
  assert.deepEqual(linkOf(await h.admin('status')), { step: 'stop_commit', status: 'confirmed' });
  // 다시 걸기(D-220 ㄷ): 결과 이름은 그대로, link 칸이 확인 상태를 싣고 새 효과는 없다.
  const again = await h.admin('on');
  assert.deepEqual([again.code, again.report.result, linkOf(again)], [0, 'already_stopped', { step: 'stop_commit', status: 'confirmed' }]);
  await settle(150);
  assert.equal(h.sup.effects().length, 2);
  const rows = await h.jobs(1);
  assert.ok(rows.every(j => j.createdBy === 'olive_link' && j.lastExpiresAt !== null));
});

test('풀기 한 바퀴와 D-224(풀기 → 다시 걸기 → 풀기): off는 release_pending(3)이고 감독 released 뒤 링크가 원장에 released를 적어 접수가 열린다', async () => {
  const h = await harness();
  await h.admin('on');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  const off = await h.admin('off');
  assert.deepEqual([off.code, off.report.result, off.report.stop, linkOf(off)], [3, 'release_pending',
    { state: 'recorded', generation: 1, phase: 'release_prepared', stopped: true }, { step: 'release_prepare', status: 'pending' }]);
  assert.equal((await h.jobs(1)).find(j => j.action === 'release_prepare')?.createdBy, 'cli');
  await waitFor(async () => (await h.phase()) === 'released:1');
  assert.deepEqual(h.sup.effects().slice(2).map(f => [f.header.action, f.body.stop_generation, f.body.execution_generation]),
    [['release_prepare', 1, undefined], ['release_commit', 1, 2]]);
  assert.equal(h.sup.model.execution, 2);
  const actors = (await h.db.query<{ actor: string; phase: string }>('SELECT actor, phase FROM front_stop_ledger ORDER BY seq')).rows.map(r => `${r.phase}:${r.actor}`);
  assert.deepEqual(actors, ['stop_prepared:cli', 'stopped:cli', 'release_prepared:cli', 'released:olive_link']);
  assert.equal(intakeOpen(await h.ledger()), true);
  const status = await h.admin('status');
  assert.deepEqual([status.report.stop, linkOf(status)], [{ state: 'recorded', generation: 1, phase: 'released', stopped: false }, { step: 'release_commit', status: 'confirmed' }]);
  // 다시 걸고 다시 푼다: 새 세대 2에서 같은 차례가 선다.
  assert.equal((await h.admin('on')).report.result, 'stopped');
  await waitFor(async () => confirmed(await h.jobs(2), 'stop_commit'));
  assert.equal((await h.admin('off')).report.result, 'release_pending');
  await waitFor(async () => (await h.phase()) === 'released:2');
  assert.deepEqual([h.sup.model.current, h.sup.model.execution], [2, 3]);
});

test('풀기 refused: 원장은 release_prepared에 머물고 link는 refused, 링크는 스스로 다시 시도하지 않으며 off 재실행이 새 시도를 연다', async () => {
  const h = await harness();
  h.sup.model.refuseRelease = true;
  await h.admin('on');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  await h.admin('off');
  await waitFor(async () => confirmed(await h.jobs(1), 'release_prepare'));
  await settle(400);
  assert.equal(h.sup.effects('release_prepare').length, 1);
  assert.equal(await h.phase(), 'release_prepared:1');
  const status = await h.admin('status');
  assert.deepEqual([status.code, linkOf(status)], [0, { step: 'release_prepare', status: 'refused' }]);
  // 앞 시도의 봉투 시한(30초)이 지나기 전에는 새 시도를 열지 않는다.
  const early = await h.admin('off');
  assert.deepEqual([early.code, early.report.result], [3, 'release_pending']);
  assert.equal((await h.jobs(1)).filter(j => j.action === 'release_prepare').length, 1);
  // 시한이 지난 때의 판정: 관리자(cli)만 시도 2를 열고 링크는 열지 않는다.
  const jobs = await h.jobs(1);
  assert.equal(releaseAttemptToOpen(jobs, 'cli', Date.now() + 31_000), 2);
  assert.equal(releaseAttemptToOpen(jobs, 'olive_link', Date.now() + 31_000), null);
});

test('풀기 refused 뒤 관리자 off 재실행: 시한이 지난 뒤 낸 off가 시도 2를 열고 감독이 받으면 풀린다', async () => {
  const h = await harness();
  h.sup.model.refuseRelease = true;
  await h.admin('on');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  await h.admin('off');
  await waitFor(async () => confirmed(await h.jobs(1), 'release_prepare'));
  h.sup.model.refuseRelease = false;
  // 관리 진입점의 시계만 31초 앞으로 둔다(앞 시도의 봉투 시한이 지난 때).
  const future = new Store(h.db, () => Date.now() + 31_000);
  const again = await runAdmin(future, parseAdminArgs(['olive-stop', 'off']), { oliveLink: true });
  assert.deepEqual([again.code, again.report.result], [3, 'release_pending']);
  assert.deepEqual((await h.jobs(1)).filter(j => j.action === 'release_prepare').map(j => [j.attempt, j.createdBy]), [[1, 'cli'], [2, 'cli']]);
  await waitFor(async () => (await h.phase()) === 'released:1');
  assert.deepEqual(h.sup.effects().filter(f => f.header.action.startsWith('release')).map(f => f.header.action), ['release_prepare', 'release_prepare', 'release_commit']);
});

test('감독 복원 전(세대 모름): 효과는 답 없이 거절되고, 시한 뒤 같은 job_id의 job_lookup이 unknown이면 같은 본문을 새 봉투로 다시 보낸다', async () => {
  const h = await harness();
  h.sup.model.known = false;
  await h.admin('on');
  await waitFor(() => h.sup.sent().filter(f => f.header.action === 'stop_prepare').length >= 2);
  const sent = h.sup.sent();
  const first = sent.findIndex(f => f.header.action === 'stop_prepare');
  assert.equal(sent[first + 1]?.header.action, 'job_lookup');
  const prepares = sent.filter(f => f.header.action === 'stop_prepare');
  assert.equal(prepares[0]!.body.job_id, sent[first + 1]!.body.job_id);
  assert.equal(prepares[1]!.body.job_id, prepares[0]!.body.job_id);
  assert.notEqual(prepares[1]!.header.request_id, prepares[0]!.header.request_id);
  assert.ok(h.sup.rejected.some(r => r === 'stop_prepare:generation_unknown'));
  // 연결은 살아 있다(조회에는 답이 왔다).
  assert.equal(h.logs.filter(l => l.event === 'olive_link_closed').length, 0);
  h.sup.model.known = true;
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  assert.equal((await h.jobs(1)).length, 2);
  assert.match(h.link().metrics(), /homelab_bot_olive_link_stop_resends_total [1-9]/);
});

test('정책 어긋남: 정지 둘은 보내 확정하고 풀기 둘은 보내지 않는다(작업 행만 남고 원장은 release_prepared)', async () => {
  const h = await harness({ policy: 'policy-8' });
  await h.admin('on');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  assert.equal(h.link().state(), 'policy_mismatch');
  await h.admin('off');
  await settle(500);
  assert.equal(h.sup.effects('release_prepare').length, 0);
  assert.equal(await h.phase(), 'release_prepared:1');
  assert.deepEqual(linkOf(await h.admin('status')), { step: 'release_prepare', status: 'pending' });
});

test('stop_record 재대조: release_commit 답을 잃고 감독이 재시작해 정지 기록을 물으면, 답하기 전에 같은 job_id로 확정해 stopped:false로 답한다', async () => {
  const h = await harness();
  await h.admin('on');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  h.sup.model.dropReplyOnce.add('release_commit');
  h.sup.restartOnRelease = true;
  // 재시작한 감독은 인사가 끝나자마자 정지 기록을 묻는다(복원 1단계).
  h.sup.onAgreed = side => { if (h.sup.sides.indexOf(side) > 0) side.send('stop_record_lookup', {}); };
  await h.admin('off');
  await waitFor(() => h.sup.sides.length >= 2 && h.sup.sides[1]!.records.length > 0, 8000);
  assert.deepEqual(h.sup.sides[1]!.records, [{ state: 'recorded', generation: 1, stopped: false }]);
  assert.equal(await h.phase(), 'released:1');
  assert.equal(h.sup.model.applied.filter(a => a === 'release_commit').length, 1);
  // 답은 재대조 길에서 나왔고(받기 줄 밖의 job_lookup), 그 조회는 시간 초과로 끊기지 않았다.
  assert.deepEqual(h.logs.filter(l => l.event === 'olive_link_stop_record_reconciled').map(l => l.fields.outcome), ['released']);
  assert.equal(h.logs.filter(l => l.event === 'olive_link_closed' && l.fields.reason === 'stale').length, 0);
});

test('stop_record 재대조 (가): 감독이 release_commit을 모르고(unknown) 실행 세대가 E-1이면 적용 안 됨으로 보고 원장대로 정지 중으로 답하고, 같은 job_id로 다시 싣는다', async () => {
  const h = await harness();
  await h.admin('on');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  h.sup.model.ignore.add('release_commit');
  await h.admin('off');
  await waitFor(() => h.sup.effects('release_commit').length >= 1);
  const side = h.sup.sides.at(-1)!;
  // 인사 뒤 링크가 스스로 묻는 실행 세대 조회(olive-link-input)가 나간 뒤에 재대조를 시작한다. 그래야 그 뒤의 조회는 재대조의 것이다.
  await waitFor(() => side.actions().includes('execution_generation_lookup'));
  const before = side.actions().length;
  side.send('stop_record_lookup', {});
  await waitFor(() => side.records.length > 0, 8000);
  const answeredAt = h.sup.effects('release_commit').length;
  assert.deepEqual(h.sup.sides.flatMap(s => s.records), [{ state: 'recorded', generation: 1, stopped: true }]);
  // job_lookup의 unknown 뒤 실행 세대를 묻고(답 1 = E-1), 그 뒤에 답했다.
  const actions = side.actions().slice(before);
  assert.equal(actions.filter(a => a === 'execution_generation_lookup').length, 1);
  assert.ok(actions.includes('job_lookup') && actions.indexOf('job_lookup') < actions.indexOf('execution_generation_lookup'));
  assert.ok(actions.indexOf('execution_generation_lookup') < actions.indexOf('stop_record'));
  assert.equal(await h.phase(), 'release_prepared:1');
  assert.deepEqual(h.logs.filter(l => l.event === 'olive_link_stop_record_reconciled').map(l => l.fields.outcome), ['not_applied']);
  assert.equal(h.logs.filter(l => l.event === 'olive_link_stop_record_withheld').length, 0);
  await waitFor(() => h.sup.effects('release_commit').length > answeredAt);
  const commitJob = (await h.jobs(1)).find(j => j.action === 'release_commit')!.jobId;
  assert.ok(h.sup.effects('release_commit').every(f => f.body.job_id === commitJob));
  assert.equal((await h.jobs(1)).filter(j => j.action === 'release_commit').length, 1);
});

test('stop_record 재대조: 같은 job_id의 job_lookup에 답이 없으면(시간 초과·끊김) 결과를 모르는 것이라 지금처럼 정지 기록에 답하지 않는다', async () => {
  const h = await harness();
  await h.admin('on');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  h.sup.model.ignore.add('release_commit');
  await h.admin('off');
  await waitFor(() => h.sup.effects('release_commit').length >= 1);
  const side = h.sup.sides.at(-1)!;
  h.sup.model.silent = true;
  side.send('stop_record_lookup', {});
  await waitFor(() => h.logs.some(l => l.event === 'olive_link_stop_record_withheld' && l.fields.reason === 'release_unsettled'), 8000);
  await settle(100);
  assert.equal(h.sup.sides.flatMap(s => s.frames).filter(f => f.header.action === 'stop_record').length, 0);
  assert.equal(h.logs.filter(l => l.event === 'olive_link_stop_record_reconciled').length, 0);
  assert.equal(await h.phase(), 'release_prepared:1');
});

// 감독이 release_commit을 받지 않은 채(job_lookup은 unknown) 정지 기록을 묻는다. 다시 싣기 간격을 길게 두어, 재대조가 곧바로 다시 싣는지만
// 보이게 한다. setup은 물음 직전의 감독 장부를 바꾼다(풀기 확정의 실행 세대 E = 2).
async function unknownCommitAsk(setup: (m: Model) => void) {
  const h = await harness({ periods: { resendMinMs: 4000, resendMaxMs: 8000 } });
  await h.admin('on');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  h.sup.model.ignore.add('release_commit');
  await h.admin('off');
  await waitFor(() => h.sup.effects('release_commit').length >= 1);
  assert.equal((await h.jobs(1)).find(j => j.action === 'release_commit')!.executionGeneration, 2);
  setup(h.sup.model);
  const side = h.sup.sides.at(-1)!;
  side.send('stop_record_lookup', {});
  return { h, side };
}

// 답하지 않았고(정지 기록 0건, 재대조 기록 0건), 곧바로 다시 싣지 않았고, 원장은 풀기 준비에 머문다.
async function assertWithheld(h: Awaited<ReturnType<typeof harness>>, side: Side, reason: string) {
  await waitFor(() => h.logs.some(l => l.event === 'olive_link_stop_record_withheld' && l.fields.reason === reason), 5000);
  const commitsAt = h.sup.effects('release_commit').length;
  await settle(1000);
  assert.equal(h.sup.sides.flatMap(s => s.frames).filter(f => f.header.action === 'stop_record').length, 0);
  assert.equal(h.logs.filter(l => l.event === 'olive_link_stop_record_reconciled').length, 0);
  assert.deepEqual(h.logs.filter(l => l.event === 'olive_link_stop_record_withheld').map(l => l.fields.reason), [reason]);
  assert.equal(h.sup.effects('release_commit').length, commitsAt);
  assert.equal(await h.phase(), 'release_prepared:1');
  assert.ok(side.actions().includes('execution_generation_lookup'));
  assert.equal(h.logs.filter(l => l.event === 'olive_link_closed' && l.fields.reason === 'stale').length, 0);
}

test('stop_record 재대조 (나): unknown이어도 실행 세대가 E면(적용됐는데 감독이 기록을 읽지 못함) 답하지 않고 다시 싣지 않는다', async () => {
  const { h, side } = await unknownCommitAsk(m => { m.execution = 2; });
  await assertWithheld(h, side, 'release_applied_unrecorded');
});

test('stop_record 재대조 (다): unknown이고 실행 세대 조회에 답이 없으면(시간 초과) 답하지 않고 연결도 닫지 않는다', async () => {
  const { h, side } = await unknownCommitAsk(m => { m.answersGeneration = false; });
  await assertWithheld(h, side, 'release_unsettled');
  assert.ok(h.logs.some(l => l.event === 'olive_link_request_timeout' && l.fields.action === 'execution_generation_lookup'));
});

test('stop_record 재대조 (라): unknown이고 실행 세대가 E보다 크면 답하지 않는다', async () => {
  const { h, side } = await unknownCommitAsk(m => { m.execution = 3; });
  await assertWithheld(h, side, 'release_applied_unrecorded');
});

test('상호 대기 풀림: release_commit을 적용하기 전에 재시작한 감독이 복원 1단계에서 정지 기록을 물으면, 정지 중으로 답하고 다시 실어 released까지 간다', async () => {
  // 다시 보내기 간격을 길게 둔다: 답한 뒤 곧바로 다시 싣지 않으면 아래 시한 안에 풀리지 않는다.
  const h = await harness({ periods: { resendMinMs: 4000, resendMaxMs: 8000 } });
  await h.admin('on');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  h.sup.crashBefore.add('release_commit');
  await h.admin('off');
  await waitFor(() => h.sup.sides.length >= 2 && h.sup.sides[1]!.records.length > 0, 8000);
  const restarted = h.sup.sides[1]!;
  assert.deepEqual(restarted.records, [{ state: 'recorded', generation: 1, stopped: true }]);
  const commitJob = (await h.jobs(1)).find(j => j.action === 'release_commit')!.jobId;
  // 답하기 전에 같은 job_id로 물었고, 감독은 그 작업을 몰랐다.
  const actions = restarted.actions();
  const asked = actions.findIndex((a, i) => a === 'job_lookup' && restarted.frames[i]!.body.job_id === commitJob);
  assert.ok(asked >= 0 && asked < actions.indexOf('execution_generation_lookup'));
  assert.ok(actions.indexOf('execution_generation_lookup') < actions.indexOf('stop_record'));
  await waitFor(async () => (await h.phase()) === 'released:1', 3000);
  assert.deepEqual([h.sup.model.known, h.sup.restoring], [true, false]);
  assert.equal(h.sup.model.applied.filter(a => a === 'release_commit').length, 1);
  const commits = h.sup.effects('release_commit');
  assert.ok(commits.length >= 2 && commits.every(f => f.body.job_id === commitJob));
  assert.deepEqual(h.logs.filter(l => l.event === 'olive_link_stop_record_reconciled').map(l => l.fields.outcome), ['not_applied']);
  assert.equal(h.logs.filter(l => l.event === 'olive_link_stop_record_withheld').length, 0);
  assert.equal(intakeOpen(await h.ledger()), true);
});

test('재대조가 답하는 사이 온 stop_record_lookup도 같은 고리에서 답한다(다음 물음을 기다리지 않는다)', async () => {
  const local = await localDatabase();
  cleanup.push(() => local.pg.close());
  for (const phase of ['stop_prepared', 'stopped', 'release_prepared']) {
    await local.db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,$1,'cli',1)", [phase]);
  }
  await insertLinkJob(local.db, { action: 'release_prepare', stopGeneration: 1, attempt: 1, executionGeneration: null, createdBy: 'cli' }, 1);
  await local.db.query("UPDATE front_link_jobs SET state='confirmed', outcome='prepared', prepared_execution_generation=2, settled_at=1 WHERE action='release_prepare'");
  await insertLinkJob(local.db, { action: 'release_commit', stopGeneration: 1, attempt: 1, executionGeneration: 2, createdBy: 'olive_link' }, 1);
  // 원장 읽기 차례: 1) 첫 물음을 맡을지 볼 때 2) 재대조가 첫 물음의 답을 만들 때. 2)를 붙잡아 둔 사이 둘째 물음을 넣는다.
  let ledgerReads = 0;
  let reached!: () => void;
  const atAnswer = new Promise<void>(resolve => { reached = resolve; });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const hold = async (sql: string) => {
    if (sql.includes('FROM front_stop_ledger ORDER BY seq DESC') && ++ledgerReads === 2) { reached(); await held; }
  };
  // 권위 답의 원장 읽기는 Store 트랜잭션 안에서 나가므로 트랜잭션 안의 질의도 같은 자리에서 붙든다.
  const db: Database = {
    query: async <R>(sql: string, params?: unknown[]) => { await hold(sql); return local.db.query<R>(sql, params); },
    transaction: (fn, deadline) => local.db.transaction(tx => fn({ query: async <R>(sql: string, params?: unknown[]) => { await hold(sql); return tx.query<R>(sql, params); },
      transaction: () => { throw new Error('nested'); } }), deadline),
  };
  const answers: Record<string, unknown>[] = [];
  let closed = false;
  const channel: StopChannel = {
    id: 1, closed: () => closed, agreed: () => true,
    request: async (action, body) => action === 'job_lookup' ? { ...body, status: { state: 'unknown' } } : null,
    answer: (_action, body) => { answers.push(body as Record<string, unknown>); },
    // 풀기 확정의 실행 세대 2의 바로 앞 값: 적용 안 됨.
    executionGeneration: async () => 1,
  };
  const follower = new StopFollower({ db, store: new Store(db, Date.now), log: () => {}, now: Date.now, resendMinMs: 60_000, resendMaxMs: 60_000,
    counts: { resends: 0, lookupTimeouts: 0, openJobs: 0, lastConfirmedAt: null } }, channel);
  try {
    const first = follower.stopRecordLookup('00000000-0000-4000-8000-000000000001');
    // 재대조가 답을 만드는 자리에 닿지 못하면 시한 뒤 실패로 끝낸다(시한 없이 기다리지 않는다).
    let reachedAnswer = false;
    void atAnswer.then(() => { reachedAnswer = true; });
    await waitFor(() => reachedAnswer, 2000);
    // 둘째 물음의 판단도 원장 잠금을 쥔다. 첫 답의 트랜잭션이 잠금을 쥔 동안에는 기다리므로, 붙든 읽기를 놓은 뒤에 끝을 기다린다.
    const second = follower.stopRecordLookup('00000000-0000-4000-8000-000000000002');
    release();
    await bounded(Promise.all([first, second]), 2000, '두 물음의 답');
    assert.deepEqual(answers.map(a => [a.in_reply_to, a.record]), [
      ['00000000-0000-4000-8000-000000000001', { state: 'recorded', generation: 1, stopped: true }],
      ['00000000-0000-4000-8000-000000000002', { state: 'recorded', generation: 1, stopped: true }]]);
  } finally {
    release();
    closed = true;
    await settle(100);
  }
});

// 재대조 단위 시험의 원장·작업 표: 원장 release_prepared(1), 풀기 준비 prepared(E=2) 확정, release_commit(1, 2) 열림(앞서 실음).
async function reconcileFixture() {
  const local = await localDatabase();
  cleanup.push(() => local.pg.close());
  for (const phase of ['stop_prepared', 'stopped', 'release_prepared']) {
    await local.db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,$1,'cli',1)", [phase]);
  }
  await insertLinkJob(local.db, { action: 'release_prepare', stopGeneration: 1, attempt: 1, executionGeneration: null, createdBy: 'cli' }, 1);
  await local.db.query("UPDATE front_link_jobs SET state='confirmed', outcome='prepared', prepared_execution_generation=2, settled_at=1 WHERE action='release_prepare'");
  await insertLinkJob(local.db, { action: 'release_commit', stopGeneration: 1, attempt: 1, executionGeneration: 2, createdBy: 'olive_link' }, 1);
  await local.db.query("UPDATE front_link_jobs SET last_expires_at=2 WHERE action='release_commit'");
  return local;
}
// 감독 대신 답하는 연결. job_lookup에는 status()로 답하고, 실은 것과 답한 정지 기록을 모은다.
function fakeChannel(status: () => Record<string, unknown>, epoch: number | null) {
  const answers: Record<string, unknown>[] = [];
  const requests: string[] = [];
  let closed = false;
  const channel: StopChannel = {
    id: 1, closed: () => closed, agreed: () => true,
    request: async (action, body) => { requests.push(action); return action === 'job_lookup' ? { ...body, status: status() } : null; },
    answer: (_action, body) => { answers.push(body as Record<string, unknown>); },
    executionGeneration: async () => { requests.push('execution_generation_lookup'); return epoch; },
  };
  return { channel, answers, requests, close: () => { closed = true; } };
}
function unitFollower(db: Database, channel: StopChannel, logs: { event: string; fields: Record<string, unknown> }[]) {
  return new StopFollower({ db, store: new Store(db, Date.now), log: (event, fields = {}) => { logs.push({ event, fields }); }, now: Date.now,
    resendMinMs: 60_000, resendMaxMs: 60_000, counts: { resends: 0, lookupTimeouts: 0, openJobs: 0, lastConfirmedAt: null } }, channel);
}
const ASK_1 = '00000000-0000-4000-8000-00000000a001';
const ASK_2 = '00000000-0000-4000-8000-00000000a002';
const ledgerPhase = async (db: Pick<Database, 'query'>) => { const l = await readStopLedger(db); return l.state === 'recorded' ? `${l.phase}:${l.generation}` : l.state; };

test('재대조: 조회로 released를 확인해 작업 표에 적은 직후 작업 표 읽기가 한 번 실패해도, 원장에 released를 적기 전에 같은 세대의 stopped:true를 답하지 않는다', async () => {
  const local = await reconcileFixture();
  // 확정 UPDATE 바로 뒤의 작업 표 SELECT 하나만 실패시킨다.
  let failNext = false;
  const db: Database = {
    query: async <R>(sql: string, params?: unknown[]) => {
      if (failNext && sql.includes('FROM front_link_jobs')) { failNext = false; throw new Error('injected_read_failure'); }
      const result = await local.db.query<R>(sql, params);
      if (sql.startsWith("UPDATE front_link_jobs SET state = 'confirmed'")) failNext = true;
      return result;
    },
    transaction: (fn, deadline) => local.db.transaction(fn, deadline),
  };
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const t = fakeChannel(() => ({ state: 'confirmed', result: { outcome: 'released' } }), 2);
  const follower = unitFollower(db, t.channel, logs);
  try {
    await follower.stopRecordLookup(ASK_1);
    await waitFor(() => t.answers.length > 0 || logs.some(l => l.event === 'olive_link_stop_failed' || l.event === 'olive_link_stop_record_withheld'), 2000);
    assert.deepEqual(t.answers.map(a => [a.in_reply_to, a.record]), [[ASK_1, { state: 'recorded', generation: 1, stopped: false }]]);
    assert.equal(await ledgerPhase(local.db), 'released:1');
    assert.deepEqual(t.requests, ['job_lookup']);
  } finally {
    t.close();
  }
});

test('재대조: 조회의 released를 작업 표에 적지 못했고(다른 연결이 먼저 확정) 저장된 결과가 다르거나 읽지 못하면 원장 확정도 답도 보류한다', async () => {
  for (const kase of ['conflict', 'unreadable'] as const) {
    const local = await reconcileFixture();
    let failStoredRead = false;
    const db: Database = {
      query: async <R>(sql: string, params?: unknown[]) => {
        if (sql.startsWith("UPDATE front_link_jobs SET state = 'confirmed'")) {
          // 이 답을 적기 직전에 다른 연결이 같은 작업을 refused로 확정했다.
          await local.db.query("UPDATE front_link_jobs SET state='confirmed', outcome='refused', settled_at=3 WHERE action='release_commit'");
          failStoredRead = kase === 'unreadable';
        }
        if (failStoredRead && sql.includes('FROM front_link_jobs WHERE job_id')) throw new Error('injected_read_failure');
        return local.db.query<R>(sql, params);
      },
      transaction: (fn, deadline) => local.db.transaction(fn, deadline),
    };
    const logs: { event: string; fields: Record<string, unknown> }[] = [];
    const t = fakeChannel(() => ({ state: 'confirmed', result: { outcome: 'released' } }), 2);
    const follower = unitFollower(db, t.channel, logs);
    try {
      await follower.stopRecordLookup(ASK_1);
      await waitFor(() => t.answers.length > 0 || logs.some(l => l.event === 'olive_link_stop_record_withheld'), 2000);
      await settle(50);
      assert.deepEqual(t.answers, [], kase);
      assert.equal(await ledgerPhase(local.db), 'release_prepared:1', kase);
      assert.deepEqual(logs.filter(l => l.event === 'olive_link_stop_record_withheld').map(l => l.fields.reason),
        [kase === 'conflict' ? 'job_conflict' : 'jobs_unreadable']);
      assert.ok(logs.some(l => l.event === (kase === 'conflict' ? 'olive_link_job_conflict' : 'olive_link_job_unreadable')), kase);
    } finally {
      t.close();
    }
  }
});

test('재대조: 조회의 released를 작업 표에 적은 뒤 원장에 적기 전에 그 연결이 닫히면 원장을 바꾸지 않고, 다음 연결의 따라잡기가 표의 released로 적는다', async () => {
  const local = await reconcileFixture();
  let t!: ReturnType<typeof fakeChannel>;
  const db: Database = {
    query: async <R>(sql: string, params?: unknown[]) => {
      const result = await local.db.query<R>(sql, params);
      if (sql.startsWith("UPDATE front_link_jobs SET state = 'confirmed'")) t.close();
      return result;
    },
    transaction: (fn, deadline) => local.db.transaction(fn, deadline),
  };
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  t = fakeChannel(() => ({ state: 'confirmed', result: { outcome: 'released' } }), 2);
  const follower = unitFollower(db, t.channel, logs);
  await follower.stopRecordLookup(ASK_1);
  await waitFor(() => logs.some(l => l.event === 'olive_link_release_unrecorded' || l.event === 'olive_link_released'), 2000);
  assert.deepEqual(logs.filter(l => l.event === 'olive_link_release_unrecorded').map(l => l.fields.reason), ['connection_closed']);
  assert.deepEqual([t.answers, await ledgerPhase(local.db)], [[], 'release_prepared:1']);
  assert.equal((await readLinkJobs(local.db, 1))!.find(j => j.action === 'release_commit')?.outcome, 'released');
  const next = fakeChannel(() => ({ state: 'confirmed', result: { outcome: 'released' } }), 2);
  try {
    unitFollower(db, next.channel, logs).kick();
    await waitFor(async () => (await ledgerPhase(local.db)) === 'released:1', 2000);
  } finally {
    next.close();
  }
});

test('재대조: 정지 기록 물음의 첫 원장 읽기만 실패하면 답하지 않고(다시 읽어 일반 답으로 넘어가지 않는다), 다음 물음에서 열린 release_commit을 정상 재대조한다', async () => {
  const local = await reconcileFixture();
  let ledgerReads = 0;
  // 권위 답의 원장 읽기는 잠금 안(트랜잭션)에서 하므로 트랜잭션 안의 읽기에도 같은 실패를 넣는다.
  const failFirst = (run: <R>(sql: string, params?: unknown[]) => Promise<{ rows: R[] }>) => async <R>(sql: string, params?: unknown[]) => {
    if (sql.includes('FROM front_stop_ledger ORDER BY seq DESC') && ++ledgerReads === 1) throw new Error('injected_read_failure');
    return run<R>(sql, params);
  };
  const db: Database = {
    query: failFirst((sql, params) => local.db.query(sql, params)),
    transaction: (fn, deadline) => local.db.transaction(tx => fn({ query: failFirst((sql, params) => tx.query(sql, params)),
      transaction: (inner, d) => tx.transaction(inner, d) }), deadline),
  };
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  // 감독은 그 확정을 적용했고 바로 답만 잃었다(조회하면 released).
  const t = fakeChannel(() => ({ state: 'confirmed', result: { outcome: 'released' } }), 2);
  const follower = unitFollower(db, t.channel, logs);
  try {
    await follower.stopRecordLookup(ASK_1);
    await settle(100);
    assert.deepEqual([t.answers, t.requests], [[], []]);
    assert.deepEqual(logs.filter(l => l.event === 'olive_link_stop_record_withheld').map(l => l.fields.reason), ['ledger_unreadable']);
    assert.equal(await ledgerPhase(local.db), 'release_prepared:1');
    await follower.stopRecordLookup(ASK_2);
    await waitFor(() => t.answers.length > 0, 2000);
    assert.deepEqual(t.answers.map(a => [a.in_reply_to, a.record]), [[ASK_2, { state: 'recorded', generation: 1, stopped: false }]]);
    assert.deepEqual(t.requests, ['job_lookup']);
    assert.equal(await ledgerPhase(local.db), 'released:1');
  } finally {
    t.close();
  }
});

test('재연결 조회를 기다리는 사이 새 정지: release_commit(1)의 job_lookup 답을 붙잡은 채 on이 G=2를 확정하면, 조회가 unknown이어도 release_commit(1)을 다시 싣지 않고 G=2부터 보낸다', async () => {
  // 효과 시한을 길게 둔다: 조회 답을 붙잡은 동안 링크가 조회 시한으로 연결을 닫지 않게.
  const h = await harness({ periods: { requestTimeoutMs: 3000 } });
  await h.admin('on');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  h.sup.model.ignore.add('release_commit');
  await h.admin('off');
  await waitFor(async () => h.sup.effects('release_commit').length >= 1
    && (await h.jobs(1)).find(j => j.action === 'release_commit')?.lastExpiresAt !== null);
  const commitJob = (await h.jobs(1)).find(j => j.action === 'release_commit')!.jobId;
  let open!: () => void;
  h.sup.lookupGate = new Promise<void>(resolve => { open = resolve; });
  try {
    // 연결이 끊기고 다시 붙은 링크는 앞서 실은 release_commit(1)을 같은 job_id로 먼저 묻는다. 그 답을 붙잡는다.
    const before = h.sup.sides.length;
    h.sup.sides.at(-1)!.socket.destroy();
    await waitFor(() => h.sup.sides.length > before && h.sup.sides.at(-1)!.frames.some(f => f.header.action === 'job_lookup' && f.body.job_id === commitJob), 5000);
    const side = h.sup.sides.at(-1)!;
    const won = await h.admin('on');
    assert.deepEqual([won.report.result, won.report.stop?.state === 'recorded' && won.report.stop.generation], ['stopped', 2]);
    // 옛 풀기가 실리면 감독이 받아 실행 세대를 올리게 둔다(감독에는 아직 G=1 풀기 준비가 있다).
    h.sup.model.ignore.clear();
    h.sup.lookupGate = null;
    open();
    await waitFor(async () => confirmed(await h.jobs(2), 'stop_commit'), 5000);
    // 인사 뒤 실행 세대 조회는 정지 따라잡기와 따로 돈다(olive-link-input 시험이 본다).
    assert.deepEqual(side.actions().filter(a => a !== 'handshake' && a !== 'execution_generation_lookup'), ['job_lookup', 'stop_prepare', 'stop_commit']);
    assert.deepEqual([h.sup.model.execution, h.sup.model.current, await h.phase()], [1, 2, 'stopped:2']);
    assert.equal(h.sup.model.applied.filter(a => a === 'release_commit').length, 0);
    assert.ok(h.logs.some(l => l.event === 'olive_link_send_moved' && l.fields.action === 'release_commit'));
  } finally {
    h.sup.lookupGate = null;
    open();
  }
});

test('감독만 풀기 준비 전 사본으로 복구(사본 대조·보류 해제와 복원이 끝난 감독): 같은 release_commit이 generation_mismatch로 거듭 거절되면 준비 미확인을 한 번만 적고, off는 새 시도를 열지 않으며 관리자 on → off로 새 세대에서 풀린다', async () => {
  // 재시작·재연결·거절 시한이 여러 번 이어지는 긴 흐름이라 요청 시한과 기다림을 넉넉히 둔다. 요청 시한이 이벤트 루프 정지보다 짧으면 인사부터
  // 시간 초과로 끊겨 판정과 무관하게 실패한다. 판정(거절 횟수·준비 미확인 한 번·새 세대에서 풀림)은 시한 길이와 무관하다.
  const h = await harness({ periods: { requestTimeoutMs: 1500 } });
  await h.admin('on');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  h.sup.model.ignore.add('release_commit');
  await h.admin('off');
  await waitFor(() => h.sup.effects('release_commit').length >= 1);
  const prepareJob = (await h.jobs(1)).find(j => j.action === 'release_prepare')!;
  assert.deepEqual([prepareJob.outcome, prepareJob.preparedExecutionGeneration], ['prepared', 2]);
  // 감독을 G=1 정지 뒤·풀기 준비 전의 사본으로 되돌린다: 준비 칸과 그 작업 기록이 없고 실행 세대는 1이며, 다시 떠 복원 1단계부터 한다.
  // 선행 조건: 감독 쪽 사본 대조와 보류 해제(confirmSnapshotReconciled)가 끝난 상태다. 시험 감독에는 사본 보류가 없다. 실제 감독에 보류가
  // 남아 있으면 새 세대의 release_prepare도 refused라 아래 수동 복구가 풀리지 않는다.
  const m = h.sup.model;
  m.prepared = null;
  m.book.delete(prepareJob.jobId);
  m.ignore.clear();
  m.known = false;
  h.sup.restoring = true;
  h.sup.sides.at(-1)!.socket.destroy();
  const mismatches = () => h.sup.rejected.filter(r => r === 'release_commit:generation_mismatch').length;
  await waitFor(() => mismatches() >= 3, 20_000);
  const unconfirmed = () => h.logs.filter(l => l.event === 'olive_link_release_prepare_unconfirmed').map(l => ({ ...l.fields, connection: undefined }));
  assert.deepEqual(unconfirmed(), [{ connection: undefined, generation: 1, attempt: 1, execution_generation: 2, misses: PREPARE_UNCONFIRMED_AFTER }]);
  assert.deepEqual([m.current, m.execution, m.prepared, await h.phase()], [1, 1, null, 'release_prepared:1']);
  assert.deepEqual(h.sup.effects('release_prepare').length, 1);
  // 관리자 off는 열린 시도가 있어 새 시도를 열지 않는다(링크도 스스로 열지 않는다).
  const off = await h.admin('off');
  assert.deepEqual([off.code, off.report.result], [3, 'release_pending']);
  assert.equal((await h.jobs(1)).filter(j => j.action === 'release_prepare').length, 1);
  // 수동 복구: on으로 새 세대 2를 확정하고, 링크의 정지 확정(stop_commit confirmed)을 본 뒤 off로 그 세대에서 풀고, 현관 원장이 released인지 본다.
  assert.equal((await h.admin('on')).report.result, 'stopped');
  await waitFor(async () => confirmed(await h.jobs(2), 'stop_commit'), 20_000);
  assert.deepEqual(linkOf(await h.admin('status')), { step: 'stop_commit', status: 'confirmed' });
  assert.equal((await h.admin('off')).report.result, 'release_pending');
  await waitFor(async () => (await h.phase()) === 'released:2', 20_000);
  assert.deepEqual([m.current, m.execution, intakeOpen(await h.ledger())], [2, 2, true]);
  assert.equal(unconfirmed().length, 1);
});

test('수동 복구 확인(사본 대조·보류 해제와 복원이 끝난 감독): on 직후 감독이 복원 1단계에서 권위 기록 G=2를 먼저 합치면 stop_prepare(2)가 generation_mismatch라 link는 stop_commit pending에 머물고, 감독의 같은 세대 정지 기록으로 확인한 뒤 낸 off가 released:2까지 간다', async () => {
  const h = await harness();
  await h.admin('on');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  const m = h.sup.model;
  m.ignore.add('release_commit');
  await h.admin('off');
  await waitFor(() => h.sup.effects('release_commit').length === 1);
  const prepare = (await h.jobs(1)).find(j => j.action === 'release_prepare')!;
  // 풀기 준비 전 사본(대조·보류 해제는 끝남): 준비 칸과 그 작업 기록이 없다.
  m.prepared = null;
  m.book.delete(prepare.jobId);
  m.ignore.clear();
  await waitFor(() => h.logs.some(l => l.event === 'olive_link_release_prepare_unconfirmed'), 8000);
  // 감독이 다시 떠 복원 중이라 세대를 모르는 사이 관리자가 on을 낸다.
  m.known = false;
  const won = await h.admin('on');
  assert.deepEqual([won.report.result, won.report.stop?.state === 'recorded' && won.report.stop.generation], ['stopped', 2]);
  h.sup.restoring = true;
  h.sup.sides.at(-1)!.socket.destroy();
  // 감독의 같은 세대 정지 기록: 복원 1단계가 현관의 권위 기록 G=2(정지)를 합쳤다.
  await waitFor(() => m.known && m.current === 2, 8000);
  await waitFor(() => h.sup.rejected.filter(r => r === 'stop_prepare:generation_mismatch').length >= 3, 8000);
  assert.deepEqual(linkOf(await h.admin('status')), { step: 'stop_commit', status: 'pending' });
  assert.equal((await h.jobs(2)).some(j => j.action === 'stop_commit' && j.state === 'confirmed'), false);
  // 감독의 같은 세대 정지 기록: off 직전 지금 연결이 받은 권위 기록이 G=2·정지 중이다(실제 감독은 stopped가 거짓이면 release_prepare를 거절한다).
  assert.deepEqual(h.sup.sides.at(-1)!.records.at(-1), { state: 'recorded', generation: 2, stopped: true });
  const off = await h.admin('off');
  assert.deepEqual([off.code, off.report.result], [3, 'release_pending']);
  await waitFor(async () => (await h.phase()) === 'released:2', 8000);
  assert.deepEqual([m.current, m.execution, intakeOpen(await h.ledger())], [2, 2, true]);
});

test('준비 조회 일시 실패: 확정이 답 없이 끝나고 풀기 준비 조회가 한 번만 unknown이면 준비 미확인을 적지 않고, 관리자 명령 없이 같은 시도가 풀린다', async () => {
  const h = await harness();
  await h.admin('on');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  const m = h.sup.model;
  m.ignore.add('release_commit');
  await h.admin('off');
  await waitFor(() => h.sup.effects('release_commit').length === 1);
  const prepare = (await h.jobs(1)).find(j => j.action === 'release_prepare')!;
  const entry = m.book.get(prepare.jobId);
  assert.equal(entry?.result.outcome, 'prepared');
  // 감독이 준비 기록을 한 번 읽지 못한다(실제 감독은 읽기 실패·처리기 예외도 unknown으로 답한다).
  let failedRead = 0;
  const get = m.book.get.bind(m.book);
  m.book.get = (key: string) => {
    if (key === prepare.jobId && failedRead === 0) { failedRead++; return undefined; }
    return get(key);
  };
  const prepareLookups = () => h.sup.sent().filter(f => f.header.action === 'job_lookup' && f.body.job_id === prepare.jobId).length;
  // 둘째 준비 조회가 실렸으면 첫 조회의 unknown은 이미 처리됐다.
  await waitFor(() => prepareLookups() >= 2 || h.logs.some(l => l.event === 'olive_link_release_prepare_unconfirmed'), 8000);
  assert.equal(failedRead, 1);
  assert.equal(h.logs.filter(l => l.event === 'olive_link_release_prepare_unconfirmed').length, 0);
  assert.equal(await h.phase(), 'release_prepared:1');
  m.ignore.clear();
  await waitFor(async () => (await h.phase()) === 'released:1', 8000);
  assert.deepEqual([m.execution, h.sup.effects('release_prepare').length], [2, 1]);
  assert.equal(h.logs.filter(l => l.event === 'olive_link_release_prepare_unconfirmed').length, 0);
});

test('두 연결 경합: 끊긴 연결의 늦은 released 확정 쓰기가 새 연결이 먼저 저장한 refused를 만나면 원장을 풀지 않는다(release_prepared:1, 접수 닫힘)', async () => {
  const local = await localDatabase();
  cleanup.push(() => local.pg.close());
  let allowWrite!: () => void;
  const gate = new Promise<void>(resolve => { allowWrite = resolve; });
  let waiting = 0;
  let written = 0;
  // released 확정 쓰기만 붙든다(둘째 연결의 따라잡기와 재대조).
  const db: Database = {
    query: async <R>(sql: string, params?: unknown[]) => {
      const held = sql.startsWith("UPDATE front_link_jobs SET state = 'confirmed'") && params?.[1] === 'released';
      if (held) { waiting++; await gate; }
      const result = await local.db.query<R>(sql, params);
      if (held) written++;
      return result;
    },
    transaction: (fn, deadline) => local.db.transaction(fn, deadline),
  };
  const h = await harness({ db: { pg: local.pg, db } });
  try {
    await h.admin('on');
    await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
    const m = h.sup.model;
    m.dropReplyOnce.add('release_commit');
    h.sup.restartOnRelease = true;
    h.sup.onAgreed = side => { if (h.sup.sides.indexOf(side) === 1) side.send('stop_record_lookup', {}); };
    await h.admin('off');
    await waitFor(() => waiting >= 2, 5000);
    const commit = (await h.jobs(1)).find(j => j.action === 'release_commit')!;
    assert.equal(m.book.get(commit.jobId)?.result.outcome, 'released');
    assert.equal(m.execution, 2);
    // 감독을 풀기 준비 뒤·확정 전 사본으로 되돌리고, 새 연결에 다시 온 같은 확정은 거절로 확정하게 한다(실제 감독의 사본 보류 중 확정과 같다).
    h.sup.onAgreed = undefined;
    h.sup.restartOnRelease = false;
    h.sup.restoring = true;
    m.known = false;
    m.execution = 1;
    m.prepared = { kind: 'release', generation: 1 };
    m.book.delete(commit.jobId);
    const apply = m.apply.bind(m);
    m.apply = (action, body) => action === 'release_commit' ? { outcome: 'refused' } : apply(action, body);
    h.sup.sides.at(-1)!.socket.destroy();
    await waitFor(async () => (await h.jobs(1)).find(j => j.jobId === commit.jobId)?.outcome === 'refused', 8000);
    assert.equal(m.book.get(commit.jobId)?.result.outcome, 'refused');
    assert.equal(await h.phase(), 'release_prepared:1');
    allowWrite();
    await waitFor(() => written >= 2, 3000);
    await settle(300);
    const record = (await h.jobs(1)).find(j => j.jobId === commit.jobId)!;
    assert.deepEqual([record.outcome, m.execution, await h.phase(), intakeOpen(await h.ledger())], ['refused', 1, 'release_prepared:1', false]);
  } finally {
    allowWrite();
  }
});

test('두 연결 경합(쓰기 역순): 옛 연결의 released 확정 쓰기가 새 연결의 refused보다 먼저 끝나도, 지금 감독이 거절했으면 다음 박자·재연결에서도 원장을 풀지 않는다', async () => {
  const local = await localDatabase();
  cleanup.push(() => local.pg.close());
  let allowWrite!: () => void;
  const gate = new Promise<void>(resolve => { allowWrite = resolve; });
  let allowRefusal!: () => void;
  const refusalGate = new Promise<void>(resolve => { allowRefusal = resolve; });
  let refusalWaiting = false;
  let waiting = 0;
  const db: Database = {
    query: async <R>(sql: string, params?: unknown[]) => {
      if (sql.startsWith("UPDATE front_link_jobs SET state = 'confirmed'") && params?.[1] === 'released') { waiting++; await gate; }
      if (sql.startsWith("UPDATE front_link_jobs SET state = 'confirmed'") && params?.[1] === 'refused') { refusalWaiting = true; await refusalGate; }
      return local.db.query<R>(sql, params);
    },
    transaction: (fn, deadline) => local.db.transaction(fn, deadline),
  };
  const h = await harness({ db: { pg: local.pg, db } });
  try {
    await h.admin('on');
    await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
    const m = h.sup.model;
    m.dropReplyOnce.add('release_commit');
    h.sup.restartOnRelease = true;
    h.sup.onAgreed = side => { if (h.sup.sides.indexOf(side) === 1) side.send('stop_record_lookup', {}); };
    await h.admin('off');
    await waitFor(() => waiting >= 2, 5000);
    const commit = (await h.jobs(1)).find(j => j.action === 'release_commit')!;
    // 감독을 풀기 준비 뒤·확정 전 사본으로 되돌리고, 다시 온 같은 확정은 거절로 확정하게 한다.
    h.sup.onAgreed = undefined;
    h.sup.restartOnRelease = false;
    h.sup.restoring = true;
    m.known = false;
    m.execution = 1;
    m.prepared = { kind: 'release', generation: 1 };
    m.book.delete(commit.jobId);
    const apply = m.apply.bind(m);
    m.apply = (action, body) => action === 'release_commit' ? { outcome: 'refused' } : apply(action, body);
    h.sup.sides.at(-1)!.socket.destroy();
    await waitFor(() => refusalWaiting, 8000);
    // 옛 연결의 released가 먼저 저장된다.
    allowWrite();
    await waitFor(() => h.logs.some(l => l.event === 'olive_link_release_unrecorded' && l.fields.reason === 'connection_closed'), 3000);
    assert.equal((await h.jobs(1)).find(j => j.jobId === commit.jobId)?.outcome, 'released');
    allowRefusal();
    await waitFor(() => h.logs.some(l => l.event === 'olive_link_job_conflict'), 3000);
    // 다음 박자들: 같은 연결이 표의 released를 지금 감독에 다시 묻고(refused) 원장을 올리지 않는다.
    await waitFor(() => h.logs.filter(l => l.event === 'olive_link_release_unrecorded' && l.fields.reason === 'not_confirmed_here').length >= 2, 3000);
    // 재연결 뒤 정지 기록 물음도 같은 조건이다.
    const before = h.sup.sides.length;
    h.sup.sides.at(-1)!.socket.destroy();
    await waitFor(() => h.sup.sides.length > before && h.link().state() === 'agreed', 5000);
    const side = h.sup.sides.at(-1)!;
    side.send('stop_record_lookup', {});
    await waitFor(() => h.logs.some(l => l.event === 'olive_link_stop_record_withheld' && l.fields.reason === 'job_conflict'), 5000);
    await settle(300);
    assert.deepEqual(side.records, []);
    assert.equal(h.logs.filter(l => l.event === 'olive_link_released').length, 0);
    assert.deepEqual([m.book.get(commit.jobId)?.result.outcome, m.execution, await h.phase(), intakeOpen(await h.ledger())], ['refused', 1, 'release_prepared:1', false]);
  } finally {
    allowWrite();
    allowRefusal();
  }
});

// lateReturn: 옛 연결의 E=3 쓰기가 표에 보이는 시각은 그대로 두고, 그 쓰기 호출의 반환만 지금 연결이 충돌을 적은 뒤로 미룬다.
// 닫힌 연결의 늦은 반환이 지금 감독이 잡은 충돌을 지우면 다음 박자가 E=3 확정을 싣는다.
for (const lateReturn of [false, true]) test(`준비 결과의 실행 세대 대조(옛 쓰기 반환 ${lateReturn ? '충돌 기록 뒤' : '곧바로'}): 같은 release_prepare에 표는 prepared(E=3), 지금 감독은 prepared(E=2)면 충돌로 적고 그 세대로 release_commit을 싣지 않으며, 감독이 같은 쌍을 답하면 싣는다`, async () => {
  const local = await localDatabase();
  let returnOld!: () => void;
  const returning = new Promise<void>(resolve => { returnOld = resolve; });
  let oldReturned = false;
  cleanup.push(() => local.pg.close());
  let allowOld!: () => void;
  let allowNew!: () => void;
  const oldGate = new Promise<void>(resolve => { allowOld = resolve; });
  const newGate = new Promise<void>(resolve => { allowNew = resolve; });
  let armed = false;
  let oldWaits = 0;
  let newWaits = 0;
  let newDone = false;
  const db: Database = {
    query: async <R>(sql: string, params?: unknown[]) => {
      const competing = armed && sql.startsWith("UPDATE front_link_jobs SET state = 'confirmed'") && params?.[1] === 'prepared';
      if (competing && params[2] === 3) { oldWaits++; await oldGate; }
      if (competing && params[2] === 2) { newWaits++; await newGate; }
      const result = await local.db.query<R>(sql, params);
      if (competing && params[2] === 3) { if (lateReturn) await returning; oldReturned = true; }
      if (competing && params[2] === 2) newDone = true;
      return result;
    },
    transaction: (fn, deadline) => local.db.transaction(fn, deadline),
  };
  const h = await harness({ db: { pg: local.pg, db } });
  try {
    const m = h.sup.model;
    await h.admin('on');
    await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
    // G=1 풀기 전 사본: 실행 세대 1.
    const saved = { current: m.current, execution: m.execution, book: new Map(m.book) };
    await h.admin('off');
    await waitFor(async () => (await h.phase()) === 'released:1');
    await h.admin('on');
    await waitFor(async () => confirmed(await h.jobs(2), 'stop_commit'));
    armed = true;
    await h.admin('off');
    await waitFor(() => oldWaits > 0);
    const prep = (await h.jobs(2)).find(j => j.action === 'release_prepare')!;
    const oldEntry = m.book.get(prep.jobId)!;
    assert.equal(oldEntry.result.execution_generation, 3);
    // 감독을 실행 세대 1의 사본으로 되돌린다(다시 떠 복원 1단계부터).
    m.current = saved.current;
    m.execution = saved.execution;
    m.prepared = null;
    m.book.clear();
    for (const [id, entry] of saved.book) m.book.set(id, entry);
    m.known = false;
    h.sup.restoring = true;
    h.sup.sides.at(-1)!.socket.destroy();
    await waitFor(() => newWaits > 0, 8000);
    assert.equal(m.book.get(prep.jobId)?.result.execution_generation, 2);
    allowOld();
    await waitFor(async () => confirmed(await h.jobs(2), 'release_prepare'));
    allowNew();
    await waitFor(() => newDone);
    const conflicts = () => h.logs.filter(l => l.event === 'olive_link_job_conflict' && l.fields.action === 'release_prepare');
    await waitFor(() => conflicts().length > 0, 5000);
    assert.equal(oldReturned, !lateReturn);
    returnOld();
    await waitFor(() => oldReturned);
    assert.deepEqual({ ...conflicts()[0]!.fields, connection: undefined }, { connection: undefined, action: 'release_prepare', outcome: 'prepared', stored: 'prepared',
      execution_generation: 2, stored_execution_generation: 3 });
    // 박자 여럿을 지나도(감독이 계속 E=2라 다시 물어도 충돌) 그 세대로 확정을 싣지 않는다.
    await waitFor(() => h.sup.sent().filter(f => f.header.action === 'job_lookup' && f.body.job_id === prep.jobId).length >= 3, 5000);
    assert.equal(h.sup.effects('release_commit').filter(f => f.body.stop_generation === 2).length, 0);
    assert.equal((await h.jobs(2)).some(j => j.action === 'release_commit'), false);
    assert.equal(conflicts().length, 1);
    assert.deepEqual([await h.phase(), intakeOpen(await h.ledger())], ['release_prepared:2', false]);
    // 감독이 표와 같은 쌍(E=3)을 답하게 되면 막힘이 풀리고 그 세대로 확정해 풀린다.
    m.execution = 2;
    m.prepared = { kind: 'release', generation: 2 };
    m.book.set(prep.jobId, oldEntry);
    await waitFor(async () => (await h.phase()) === 'released:2', 8000);
    assert.deepEqual(h.sup.effects('release_commit').filter(f => f.body.stop_generation === 2).map(f => f.body.execution_generation), [3]);
    assert.equal(m.execution, 3);
  } finally {
    returnOld();
    allowOld();
    allowNew();
  }
});

test('준비 조회 사이의 무응답: unknown → 무응답(조회 시한·끊김) → unknown은 연속 두 번이 아니라 준비 미확인을 적지 않는다', async () => {
  const h = await harness();
  await h.admin('on');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  const m = h.sup.model;
  m.ignore.add('release_commit');
  await h.admin('off');
  await waitFor(() => h.sup.effects('release_commit').length === 1);
  const prepare = (await h.jobs(1)).find(j => j.action === 'release_prepare')!;
  const send = Side.prototype.send;
  const seen: string[] = [];
  // 이 준비 작업의 조회 답만 차례로 바꾼다: unknown, 무응답, unknown, unknown(그 뒤는 감독 장부 그대로).
  Side.prototype.send = function (this: Side, action: string, body: unknown) {
    const b = body as Record<string, unknown>;
    if (this.sup === h.sup && action === 'job_status' && b.job_id === prepare.jobId && seen.length < 4) {
      if (seen.length === 1) { seen.push('무응답'); return 'dropped'; }
      seen.push('unknown');
      return send.call(this, action, { ...b, status: { state: 'unknown' } });
    }
    return send.call(this, action, body);
  };
  try {
    const messages = () => h.logs.filter(l => l.event === 'olive_link_release_prepare_unconfirmed');
    await waitFor(() => seen.length >= 3, 8000);
    // 셋째 답(unknown)을 처리할 시간을 준 뒤에도 기록이 없다.
    await settle(300);
    assert.deepEqual(seen.slice(0, 3), ['unknown', '무응답', 'unknown']);
    assert.equal(messages().length, 0);
    // 넷째도 unknown이면 그때 연속 두 번이라 한 번 적는다.
    await waitFor(() => messages().length > 0, 8000);
    assert.deepEqual(seen, ['unknown', '무응답', 'unknown', 'unknown']);
    assert.deepEqual(messages().map(l => l.fields.misses), [PREPARE_UNCONFIRMED_AFTER]);
  } finally {
    Side.prototype.send = send;
    m.ignore.clear();
  }
});

// 전수 순서 시험의 감독 대역. answer는 이 연결의 감독이 그 release_commit에 주는 답이다: released·refused(확정), unknown(모름: 확정은 답 없이
// 거절, 실행 세대 E-1), silent(무응답: 조회에 답이 없고 링크가 그 연결을 닫는다). 풀기 준비 조회에는 늘 표와 같은 prepared(E=2)로 답한다.
type SupAnswer = 'released' | 'refused' | 'unknown' | 'silent';
function answeringChannel(id: number, answer: SupAnswer) {
  let closed = false;
  const answers: Record<string, unknown>[] = [];
  const status = () => answer === 'released' || answer === 'refused' ? { state: 'confirmed', result: { outcome: answer } } : { state: 'unknown' };
  const channel: StopChannel = {
    id, closed: () => closed, agreed: () => true,
    request: async (action, body) => {
      if (closed) return 'lost';
      if (answer === 'silent') { if (action === 'job_lookup') closed = true; return null; }
      if (action === 'job_lookup') {
        return body.action === 'release_prepare' ? { ...body, status: { state: 'confirmed', result: { outcome: 'prepared', execution_generation: 2 } } } : { ...body, status: status() };
      }
      if (action === 'release_commit' && answer !== 'unknown') return { status: status() };
      return null;
    },
    answer: (_action, body) => { if (!closed) answers.push(body as Record<string, unknown>); },
    executionGeneration: async () => closed || answer === 'silent' ? null : answer === 'released' ? 2 : 1,
  };
  return { channel, answers, close: () => { closed = true; } };
}

test('전수 순서(불변식): 옛·새 연결의 확정 답 4×4 × 쓰기 완료 순서·재연결 시점 3 × 새 연결의 길 2 = 96칸. 지금 감독이 released를 확인했을 때만 released·접수 열림이다', async () => {
  const local = await localDatabase();
  cleanup.push(() => local.pg.close());
  const ANSWERS: SupAnswer[] = ['released', 'refused', 'unknown', 'silent'];
  // both_old_first·both_new_first: 새 연결이 답을 받을 때 옛 연결의 확정 쓰기가 아직 끝나지 않았고(둘 다 붙들림) 그 완료 순서만 다르다.
  // after_old_write: 옛 연결의 쓰기가 끝나고 원장을 적기 전에 끊긴 뒤 새 연결이 붙는다.
  const TIMINGS = ['both_old_first', 'both_new_first', 'after_old_write'] as const;
  const PATHS = ['tick', 'stop_record_lookup'] as const;
  let clock = 1_000_000;
  const now = () => clock;
  let generation = 0;
  const failures: string[] = [];
  let cells = 0;
  const started = Date.now();
  type Gate = { armed: boolean; waiting: boolean; done: boolean; open: () => void; opened: Promise<void> };
  const gate = (): Gate => {
    let open!: () => void;
    const opened = new Promise<void>(resolve => { open = resolve; });
    return { armed: true, waiting: false, done: false, open, opened };
  };
  // 연결마다 따로 보는 DB: 그 연결의 첫 release_commit 확정 쓰기를 문이 열릴 때까지 붙들고, 트랜잭션 시작을 알린다(원장 잠금 직전).
  const gatedDb = (g: Gate, onTransaction: () => void = () => {}): Database => ({
    query: async <R>(sql: string, params?: unknown[]) => {
      lastActivity = Date.now();
      const held = g.armed && sql.startsWith("UPDATE front_link_jobs SET state = 'confirmed'") && (params?.[1] === 'released' || params?.[1] === 'refused');
      if (!held) return local.db.query<R>(sql, params);
      g.armed = false;
      g.waiting = true;
      await g.opened;
      const result = await local.db.query<R>(sql, params);
      g.done = true;
      return result;
    },
    transaction: (fn, deadline) => local.db.transaction(tx => { onTransaction(); return fn(tx); }, deadline),
  });
  const follower = (db: Database, channel: StopChannel, logs: { event: string; fields: Record<string, unknown> }[], counts: ConstructorParameters<typeof StopFollower>[0]['counts']) =>
    new StopFollower({ db, store: new Store(db, now), log: (event, fields = {}) => { logs.push({ event, fields }); }, now, resendMinMs: 1000, resendMaxMs: 1000, counts },
      { ...channel, request: (...args) => { lastActivity = Date.now(); return channel.request(...args); } });
  // 한 칸의 시한. 넘기면 그 칸은 실패로 적고 다음 칸으로 간다.
  const CELL_MS = 5000;
  const within = async <T>(work: Promise<T>, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`cell timeout: ${label}`)), CELL_MS); })]);
    } finally { clearTimeout(timer); }
  };
  const confirmedAnswer = (a: SupAnswer) => a === 'released' || a === 'refused';
  // 마지막 DB 질의·감독 요청 시각. 할 일이 없는 연결(예: 표가 이미 refused)은 기록을 남기지 않으므로 조용해진 것으로 끝을 안다.
  let lastActivity = Date.now();
  const quiet = () => Date.now() - lastActivity > 60;
  for (const oldAnswer of ANSWERS) for (const newAnswer of ANSWERS) for (const timing of TIMINGS) for (const path of PATHS) {
    const label = `old=${oldAnswer} new=${newAnswer} ${timing} ${path}`;
    cells++;
    const g = ++generation;
    const closers: (() => void)[] = [];
    const gates: Gate[] = [];
    try {
      await within((async () => {
        for (const phase of ['stop_prepared', 'stopped', 'release_prepared']) {
          await local.db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES ($1,$2,'cli',1)", [g, phase]);
        }
        for (const action of ['stop_prepare', 'stop_commit', 'release_prepare'] as const) {
          await insertLinkJob(local.db, { action, stopGeneration: g, attempt: 1, executionGeneration: null, createdBy: action === 'release_prepare' ? 'cli' : 'olive_link' }, 1);
        }
        await local.db.query("UPDATE front_link_jobs SET state='confirmed', outcome=CASE action WHEN 'stop_prepare' THEN 'prepared' WHEN 'stop_commit' THEN 'stopped' ELSE 'prepared' END,"
          + " prepared_execution_generation=CASE action WHEN 'release_prepare' THEN 2 END, settled_at=1, last_expires_at=2 WHERE stop_generation=$1", [g]);
        await insertLinkJob(local.db, { action: 'release_commit', stopGeneration: g, attempt: 1, executionGeneration: 2, createdBy: 'olive_link' }, 1);
        await local.db.query("UPDATE front_link_jobs SET last_expires_at=2 WHERE stop_generation=$1 AND action='release_commit'", [g]);
        const counts = { resends: 0, lookupTimeouts: 0, openJobs: 0, lastConfirmedAt: null };
        const logs: { event: string; fields: Record<string, unknown> }[] = [];
        const tick = () => { clock += 10_000; };
        // 정지 기록 물음을 실제로 발행하는 자리. 발행 순간의 연결·요청 ID·원장 세대를 따로 적는다(아래 기대값은 이 기록과 독립이다).
        const issued: { conn: number; id: string; generation: number | null }[] = [];
        // wait: 그 물음의 답·보류가 정해질 때까지 기다린다. 붙든 문(gate) 뒤에서 대조하는 물음은 기다리지 않고 칸 끝에서 모아 기다린다.
        const lookups: Promise<void>[] = [];
        const issue = async (conn: ReturnType<typeof answeringChannel>, each: StopFollower, id: 'b001' | 'b002' | 'b003', wait = true) => {
          const at = await readStopLedger(local.db);
          issued.push({ conn: conn.channel.id, id, generation: at.state === 'recorded' ? at.generation : null });
          const lookup = each.stopRecordLookup(`00000000-0000-4000-8000-00000000${id}`);
          lookups.push(lookup);
          if (wait) await lookup;
        };
        // 옛 연결: 앞서 실은 release_commit을 묻고 답(oldAnswer)을 받는다.
        const old = answeringChannel(1, oldAnswer);
        closers.push(old.close);
        const oldGate = gate();
        gates.push(oldGate);
        let closeOldAtTransaction = false;
        const oldFollower = follower(gatedDb(oldGate, () => { if (closeOldAtTransaction) old.close(); }), old.channel, logs, counts);
        tick();
        oldFollower.kick();
        await waitFor(() => oldGate.waiting || old.channel.closed()
          || logs.some(l => l.event === 'olive_link_job_unsettled' && l.fields.connection === 1), 2000);
        if (timing === 'after_old_write') {
          // 쓰기는 끝나고 원장 트랜잭션에 들어가는 순간 연결이 끊긴다.
          closeOldAtTransaction = true;
          oldGate.open();
          if (oldGate.waiting) await waitFor(() => oldGate.done, 2000);
          await settle(20);
        }
        old.close();
        // 새 연결(지금 감독, newAnswer).
        const fresh = answeringChannel(2, newAnswer);
        closers.push(fresh.close);
        const freshGate = gate();
        gates.push(freshGate);
        if (timing === 'after_old_write') freshGate.open();
        const freshFollower = follower(gatedDb(freshGate), fresh.channel, logs, counts);
        tick();
        if (path === 'tick') freshFollower.kick();
        else await issue(fresh, freshFollower, 'b001', false);
        await waitFor(() => freshGate.waiting || freshGate.done || fresh.channel.closed()
          || logs.some(l => l.fields.connection === 2 && ['olive_link_job_unsettled', 'olive_link_stop_record_withheld', 'olive_link_stop_record_reconciled',
            'olive_link_released', 'olive_link_release_unrecorded'].includes(l.event)) || fresh.answers.length > 0 || quiet(), 2000);
        const order = timing === 'both_new_first' ? [freshGate, oldGate] : [oldGate, freshGate];
        for (const each of order) {
          each.open();
          if (each.waiting) await waitFor(() => each.done, 2000);
          await settle(20);
        }
        await settle(30);
        // 다음 박자: 같은 새 연결이 다른 길로 다시 본다.
        tick();
        if (path === 'tick') await issue(fresh, freshFollower, 'b002');
        else freshFollower.kick();
        await settle(40);
        tick();
        freshFollower.kick();
        await settle(40);
        fresh.close();
        // 재연결: 같은 감독(newAnswer)에 셋째 연결이 붙어 두 길로 다시 본다.
        const third = answeringChannel(3, newAnswer);
        closers.push(third.close);
        const thirdFollower = follower(gatedDb({ ...gate(), armed: false }), third.channel, logs, counts);
        tick();
        thirdFollower.kick();
        await settle(40);
        tick();
        await issue(third, thirdFollower, 'b003');
        await Promise.all(lookups);
        await settle(40);
        // 표에 먼저 끝난 확정 쓰기가 남는다. 지금 감독이 released를 답했고 표도 released일 때만 풀린다(불변식).
        const writers = timing === 'both_new_first' ? [newAnswer, oldAnswer] : [oldAnswer, newAnswer];
        const stored = writers.find(confirmedAnswer) ?? null;
        const expectReleased = newAnswer === 'released' && stored === 'released';
        const ledger = await readStopLedger(local.db);
        const phase = ledger.state === 'recorded' ? `${ledger.phase}:${ledger.generation}` : ledger.state;
        const record = (await readLinkJobs(local.db, g))!.find(j => j.action === 'release_commit')!;
        // 둘째 연결은 풀림을 기대하지 않는 칸에서 stopped:false를 답하지 않는다.
        const falseRelease = !expectReleased && fresh.answers.some(a => (a.record as { stopped?: boolean }).stopped === false);
        // 발행한 정지 기록 물음마다(둘째 연결의 b001은 물음 길, b002는 박자 길, 셋째 연결의 b003은 두 길 모두) 답을 칸마다 따로 정한다.
        // 셋 다 세대 g의 원장에서 발행되고 같은 규칙이다. 풀림: 지금 감독과 표가 모두 released. 정지: 지금 감독이 unknown이고 실행 세대가
        // E-1(적용 안 됨)이거나, 지금 감독이 표와 같은 refused를 답함. 무응답(의도된 보류): 지금 감독이 표와 어긋나거나 답이 없음.
        // 저장된 refused도 연결마다 처음 쓰기 전에 지금 감독에 묻는다: 새 연결이라는 이유로 정지로 답하지 않는다.
        const expectAsk = newAnswer === 'unknown' ? 'stopped'
          : newAnswer === 'silent' || stored !== newAnswer ? 'none'
          : newAnswer === 'released' ? 'released' : 'stopped';
        // 관측: 발행 기록(issue)과, 그 물음을 발행한 연결에서 받은 답. 다른 연결에 온 같은 ID의 답은 따로 모아 비어 있어야 한다.
        const conns = new Map([[fresh.channel.id, fresh], [third.channel.id, third]]);
        const perAsk = (['b001', 'b002', 'b003'] as const).map(id => {
          const at = issued.filter(each => each.id === id);
          const reply = (c: typeof fresh) => c.answers.filter(a => a.in_reply_to === `00000000-0000-4000-8000-00000000${id}`).map(a => a.record);
          const home = at.length === 1 ? conns.get(at[0]!.conn) : undefined;
          const elsewhere = [...conns.values()].filter(c => c !== home).flatMap(reply);
          return [id, at.map(each => [each.conn, each.generation]), home ? reply(home) : [], elsewhere];
        });
        // 기대: 길(path)마다 정해진 발행 계획. b001은 물음 길, b002는 박자 길에서 둘째 연결(2)이, b003은 셋째 연결(3)이 세대 g에서 발행한다.
        const plan: Record<'b001' | 'b002' | 'b003', number | null> = { b001: path === 'tick' ? null : 2, b002: path === 'tick' ? 2 : null, b003: 3 };
        const wantAsk = (['b001', 'b002', 'b003'] as const).map(id => {
          const conn = plan[id];
          return [id, conn === null ? [] : [[conn, g]],
            conn === null || expectAsk === 'none' ? [] : [{ state: 'recorded', generation: g, stopped: expectAsk === 'stopped' }], []];
        });
        const got = [phase, intakeOpen(ledger), falseRelease, record.outcome, perAsk];
        const want = [expectReleased ? `released:${g}` : `release_prepared:${g}`, expectReleased, false, stored, wantAsk];
        if (JSON.stringify(got) !== JSON.stringify(want)) failures.push(`${label}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
      })(), label);
    } catch (error) {
      failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      for (const each of gates) each.open();
      for (const close of closers) close();
      await settle(10);
    }
  }
  console.log(`전수 순서: ${cells}칸, 실패 ${failures.length}칸, ${Date.now() - started}ms`);
  assert.equal(cells, 96);
  assert.deepEqual(failures, []);
});

// PGlite는 연결이 하나라 두 세션의 잠금 대기를 만들 수 없다(트랜잭션 하나가 끝날 때까지 다른 질의가 모두 기다려, 잠금 문장이 없어도
// 순서가 맞는다). 그래서 이 시험의 트랜잭션은 PGlite 트랜잭션 없이 질의를 바로 흘리고, front_stop_ledger의 표 잠금만 PostgreSQL 표 잠금
// 충돌표(13.2)대로 흉내 낸다: LOCK TABLE은 문장에 적힌 모드로, 그 표의 SELECT는 ACCESS SHARE, INSERT는 ROW EXCLUSIVE로 잡고, 트랜잭션
// 안에서 잡은 모드는 그 트랜잭션이 끝날 때까지 쥔다(트랜잭션 밖 질의는 문장이 끝나면 놓는다). 다른 세션이 쥔 모드와 충돌하면 기다린다.
// 그래서 잠금 문장을 빼거나 서로 충돌하지 않는 모드(ROW EXCLUSIVE 등)로 약하게 바꾸면 아래 순서 단언이 깨진다.
// 한계: 되돌리기(롤백)와 미커밋 행의 격리는 흉내 내지 않는다(쓰기는 곧바로 PGlite에 들어가 다른 세션이 커밋 전에 본다). 행 잠금, 교착 감지,
// 실제 두 연결의 대기 시간도 없다. 실제 PostgreSQL 두 연결의 대기는 운영 DB 확인의 몫이다.
const LOCK_CONFLICTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'ACCESS SHARE': ['ACCESS EXCLUSIVE'],
  'ROW SHARE': ['EXCLUSIVE', 'ACCESS EXCLUSIVE'],
  'ROW EXCLUSIVE': ['SHARE', 'SHARE ROW EXCLUSIVE', 'EXCLUSIVE', 'ACCESS EXCLUSIVE'],
  'SHARE UPDATE EXCLUSIVE': ['SHARE UPDATE EXCLUSIVE', 'SHARE', 'SHARE ROW EXCLUSIVE', 'EXCLUSIVE', 'ACCESS EXCLUSIVE'],
  'SHARE': ['ROW EXCLUSIVE', 'SHARE UPDATE EXCLUSIVE', 'SHARE ROW EXCLUSIVE', 'EXCLUSIVE', 'ACCESS EXCLUSIVE'],
  'SHARE ROW EXCLUSIVE': ['ROW EXCLUSIVE', 'SHARE UPDATE EXCLUSIVE', 'SHARE', 'SHARE ROW EXCLUSIVE', 'EXCLUSIVE', 'ACCESS EXCLUSIVE'],
  'EXCLUSIVE': ['ROW SHARE', 'ROW EXCLUSIVE', 'SHARE UPDATE EXCLUSIVE', 'SHARE', 'SHARE ROW EXCLUSIVE', 'EXCLUSIVE', 'ACCESS EXCLUSIVE'],
  'ACCESS EXCLUSIVE': ['ACCESS SHARE', 'ROW SHARE', 'ROW EXCLUSIVE', 'SHARE UPDATE EXCLUSIVE', 'SHARE', 'SHARE ROW EXCLUSIVE', 'EXCLUSIVE', 'ACCESS EXCLUSIVE'],
});
class TableLock {
  readonly #held = new Map<object, Set<string>>();
  #waiters: (() => void)[] = [];
  // LOCK TABLE 문장에 적힌 모드(차례대로).
  readonly explicit: string[] = [];
  #blocked(session: object, mode: string): boolean {
    for (const [other, modes] of this.#held) {
      if (other !== session && [...modes].some(m => LOCK_CONFLICTS[mode]!.includes(m))) return true;
    }
    return false;
  }
  async take(session: object, mode: string): Promise<void> {
    if (!LOCK_CONFLICTS[mode]) throw new Error(`unknown lock mode ${mode}`);
    while (this.#blocked(session, mode)) await new Promise<void>(resolve => { this.#waiters.push(resolve); });
    const modes = this.#held.get(session) ?? new Set<string>();
    modes.add(mode);
    this.#held.set(session, modes);
  }
  drop(session: object): void {
    if (!this.#held.delete(session)) return;
    for (const wake of this.#waiters.splice(0)) wake();
  }
}
// commit: 주면 트랜잭션 안의 원장 INSERT를 커밋 때 적는다(실제 PostgreSQL의 미커밋 행 격리). apply가 서버의 커밋(행 적기·잠금 놓기)이고,
// commit이 돌아오는 때가 클라이언트가 COMMIT 응답을 받는 때다. 시험이 둘의 시점을 따로 정한다. 실패로 끝난 트랜잭션의 INSERT는 버린다.
// firstReadDelayMs: 이 DB로 하는 첫 잠금 안 원장 읽기의 반환을 늦춘다(새 인스턴스의 첫 읽기 순서).
type LockHooks = { hold?: { reached: () => void; held: Promise<void> }; lockedRead?: () => void;
  commit?: (apply: () => Promise<void>) => Promise<void>; firstReadDelayMs?: number };
function lockingDatabase(local: Awaited<ReturnType<typeof localDatabase>>, lock: TableLock, hooks: LockHooks = {}): Database {
  let hold = hooks.hold;
  let firstRead = hooks.firstReadDelayMs;
  const run = async <R>(session: object | null, sql: string, params?: unknown[], pending?: [string, unknown[] | undefined][]) => {
    const me = session ?? {};
    try {
      const explicit = /\bLOCK TABLE front_stop_ledger IN ([A-Z ]+) MODE\b/.exec(sql);
      if (explicit) { lock.explicit.push(explicit[1]!); await lock.take(me, explicit[1]!); return { rows: [] as R[] }; }
      if (sql.startsWith('INSERT INTO front_stop_ledger')) {
        await lock.take(me, 'ROW EXCLUSIVE');
        if (pending) { pending.push([sql, params]); return { rows: [] as R[] }; }
      } else if (sql.includes('FROM front_stop_ledger')) await lock.take(me, 'ACCESS SHARE');
      const result = await local.db.query<R>(sql, params);
      // 트랜잭션 안의 원장 읽기(잠금 뒤 다시 읽기 자리).
      if (session && sql.includes('FROM front_stop_ledger ORDER BY seq DESC')) {
        if (firstRead) { const ms = firstRead; firstRead = undefined; await settle(ms); }
        hooks.lockedRead?.();
        if (hold) { const h = hold; hold = undefined; h.reached(); await h.held; }
      }
      return result;
    } finally {
      if (!session) lock.drop(me);
    }
  };
  return {
    query: (sql, params) => run(null, sql, params),
    transaction: async (fn) => {
      const session = {};
      const pending: [string, unknown[] | undefined][] | undefined = hooks.commit ? [] : undefined;
      try {
        const value = await fn({ query: (sql, params) => run(session, sql, params, pending), transaction: () => { throw new Error('nested'); } });
        if (pending && pending.length > 0) {
          let applied = false;
          const apply = async () => {
            if (applied) return;
            applied = true;
            for (const [sql, params] of pending) await local.db.query(sql, params);
            lock.drop(session);
          };
          await hooks.commit!(apply);
          await apply();
        }
        return value;
      } finally { lock.drop(session); }
    },
  };
}

test('켜짐 off와 동시 on(두 세션): on이 원장 잠금을 쥔 동안 off의 잠금 뒤 다시 읽기는 기다리고, on이 끝난 뒤 새 세대를 읽어 옛 세대 시도 행을 적지 않는다', async () => {
  const local = await localDatabase();
  cleanup.push(() => local.pg.close());
  for (const phase of ['stop_prepared', 'stopped', 'release_prepared']) {
    await local.db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,$1,'cli',1)", [phase]);
  }
  const lock = new TableLock();
  let reached = false;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  // on은 정지 준비 트랜잭션에서 잠그고 다시 읽은 바로 뒤(새 세대를 적기 전)에 멈춘다.
  const onDb = lockingDatabase(local, lock, { hold: { reached: () => { reached = true; }, held } });
  let offLockedReads = 0;
  const offDb = lockingDatabase(local, lock, { lockedRead: () => { offLockedReads++; } });
  const rows = async () => (await local.db.query<{ generation: number; phase: string }>('SELECT generation, phase FROM front_stop_ledger ORDER BY seq')).rows.map(r => `${r.phase}:${r.generation}`);
  const on = runAdmin(new Store(onDb, Date.now), parseAdminArgs(['olive-stop', 'on']), { oliveLink: true });
  try {
    await waitFor(() => reached, 2000);
    let offDone = false;
    const off = runAdmin(new Store(offDb, Date.now), parseAdminArgs(['olive-stop', 'off']), { oliveLink: true }).finally(() => { offDone = true; });
    await settle(300);
    // on이 잠금을 쥔 동안: off는 잠금 밖에서 release_prepared(1)을 읽었지만, 잠금 뒤 다시 읽기와 쓰기를 하지 못하고 기다린다.
    assert.deepEqual([offDone, offLockedReads], [false, 0]);
    assert.deepEqual(await rows(), ['stop_prepared:1', 'stopped:1', 'release_prepared:1']);
    assert.deepEqual(await readLinkJobs(local.db, 1), []);
    release();
    const [won, lost] = await Promise.all([on, off]);
    assert.equal(won.report.result, 'stopped');
    // 잠금이 풀린 뒤 다시 읽은 원장이 새 세대라 쓰지 않는다(정지가 이긴다). 그때 on의 확정이 먼저였는지에 따라 결과 이름만 다르다.
    assert.ok(offLockedReads >= 1);
    assert.ok(lost.report.stop?.state === 'recorded' && lost.report.stop.generation === 2);
    assert.ok(['stop_pending', 'already_stopped'].includes(lost.report.result));
    assert.deepEqual(await readLinkJobs(local.db, 1), []);
    assert.deepEqual(await rows(), ['stop_prepared:1', 'stopped:1', 'release_prepared:1', 'stop_prepared:2', 'stopped:2']);
    // 제품 SQL의 모드: 같은 모드끼리 충돌하고 INSERT(ROW EXCLUSIVE)와도 충돌하며 보통 SELECT와는 양립한다.
    assert.ok(lock.explicit.length >= 2);
    assert.deepEqual([...new Set(lock.explicit)], ['SHARE ROW EXCLUSIVE']);
  } finally {
    release();
  }
});

test('답 유실: stop_commit의 바로 답을 잃으면 시한 뒤 같은 job_id의 job_lookup으로 기록된 결과를 받고 감독은 한 번만 적용한다', async () => {
  const h = await harness();
  h.sup.model.dropReplyOnce.add('stop_commit');
  await h.admin('on');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  const commitJob = (await h.jobs(1)).find(j => j.action === 'stop_commit')!.jobId;
  assert.ok(h.sup.sent().some(f => f.header.action === 'job_lookup' && f.body.job_id === commitJob && f.body.action === 'stop_commit'));
  assert.deepEqual(h.sup.model.applied, ['stop_prepare', 'stop_commit']);
});

test('풀기 대기 중 새 정지: 원장 마지막 행만 따라가 stop_prepare(2)로 넘어가고 옛 풀기는 보내지 않는다', async () => {
  const h = await harness();
  h.sup.model.ignore.add('release_prepare');
  await h.admin('on');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  await h.admin('off');
  await waitFor(() => h.sup.effects('release_prepare').length >= 1);
  h.sup.model.ignore.clear();
  const winner = await h.admin('on');
  assert.deepEqual([winner.report.result, winner.report.stop?.state === 'recorded' && winner.report.stop.generation], ['stopped', 2]);
  await waitFor(async () => confirmed(await h.jobs(2), 'stop_commit'));
  assert.deepEqual([h.sup.model.current, await h.phase()], [2, 'stopped:2']);
  assert.equal(h.sup.effects('release_commit').length, 0);
});

test('D-220 (ㄴ): 정지 준비만 남은 원장은 stop_prepare만 보내고, on 재실행이 stopped를 적으면 stop_commit을 보낸다', async () => {
  const h = await harness();
  await h.db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,'stop_prepared','cli',1)");
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_prepare'));
  await settle(150);
  assert.deepEqual(h.sup.effects().map(f => f.header.action), ['stop_prepare']);
  const pending = await h.admin('status');
  assert.deepEqual(linkOf(pending), { step: 'stop_prepare', status: 'confirmed' });
  assert.equal((await h.admin('on')).report.result, 'stopped');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  assert.deepEqual(h.sup.effects().map(f => f.header.action), ['stop_prepare', 'stop_commit']);
});

test('죽은 감독: 효과 시한 뒤 job_lookup도 답이 없으면 곧바로 stale로 닫고 다시 붙어 인사부터 한다', async () => {
  const h = await harness();
  await waitFor(() => h.link().state() === 'agreed');
  h.sup.model.silent = true;
  await h.admin('on');
  await waitFor(() => h.logs.some(l => l.event === 'olive_link_closed'), 8000);
  assert.deepEqual(h.logs.find(l => l.event === 'olive_link_closed')?.fields, { connection: 1, reason: 'stale' });
  // 인사 뒤 실행 세대 조회의 답보다 감독이 먼저 조용해지면 그 조회도 시한을 넘긴다. 그 시한은 연결을 닫지 않으므로 여기서는 뺀다.
  const timeouts = h.logs.filter(l => l.event === 'olive_link_request_timeout' && l.fields.action !== 'execution_generation_lookup').map(l => l.fields.action);
  assert.deepEqual(timeouts, ['stop_prepare', 'job_lookup']);
  assert.match(h.link().metrics(), /homelab_bot_olive_link_lookup_timeouts_total 1\n/);
  h.sup.model.silent = false;
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'), 8000);
  assert.ok(h.sup.sides.length >= 2);
});

test('봇 재시작 뒤: 앞 프로세스가 실은 작업은 새 링크가 같은 job_id의 job_lookup부터 묻고 새 작업 행을 만들지 않는다', async () => {
  const h = await harness();
  h.sup.model.ignore.add('stop_prepare');
  await h.admin('on');
  await waitFor(() => h.sup.effects('stop_prepare').length >= 1);
  await waitFor(async () => (await h.jobs(1)).every(j => j.lastExpiresAt !== null));
  const before = await h.jobs(1);
  await h.restartLink();
  h.sup.model.ignore.clear();
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  const sides = h.sup.sides;
  const fresh = sides.at(-1)!.frames.filter(f => f.header.action !== 'handshake' && f.header.action !== 'execution_generation_lookup');
  assert.deepEqual([fresh[0]!.header.action, fresh[0]!.body.job_id], ['job_lookup', before[0]!.jobId]);
  assert.equal(fresh[1]!.header.action, 'stop_prepare');
  assert.equal(fresh[1]!.body.job_id, before[0]!.jobId);
  assert.equal((await h.jobs(1)).filter(j => j.action === 'stop_prepare').length, 1);
});

const job = (action: LinkJob['action'], state: 'open' | 'confirmed', outcome: string | null = null, attempt = 1, extra: Partial<LinkJob> = {}): LinkJob => ({
  jobId: `00000000-0000-4000-8000-${String(Math.floor(Math.random() * 1e12)).padStart(12, '0')}`, action, stopGeneration: 3, attempt,
  executionGeneration: action === 'release_commit' ? 5 : null, requestDigest: 'a'.repeat(64), state, outcome, preparedExecutionGeneration: null,
  lastExpiresAt: 1, createdBy: 'olive_link', ...extra });

test('계획 표: 원장 마지막 행 → 보낼 것 하나(정지 따라잡기, 건너뛰기, 정책, 확정 뒤 원장 쓰기)', () => {
  const rp = (phase: 'stop_prepared' | 'stopped' | 'release_prepared' | 'released') => ({ state: 'recorded' as const, generation: 3, phase });
  const kind = (p: ReturnType<typeof planStop>) => p.kind === 'send' ? `send:${p.action}:${p.attempt}` : p.kind === 'idle' ? `idle:${p.why}` : 'commit_release';
  const none = new Set<string>();
  assert.equal(kind(planStop({ state: 'absent' }, [], true, none, 0)), 'idle:not_stopped');
  assert.equal(kind(planStop(rp('stop_prepared'), [], true, none, 0)), 'send:stop_prepare:1');
  assert.equal(kind(planStop(rp('stop_prepared'), [job('stop_prepare', 'confirmed', 'prepared')], true, none, 0)), 'idle:stop_prepare_confirmed');
  assert.equal(kind(planStop(rp('stopped'), [job('stop_prepare', 'confirmed', 'prepared')], false, none, 0)), 'send:stop_commit:1');
  assert.equal(kind(planStop(rp('release_prepared'), [], true, none, 0)), 'idle:release_attempt_missing');
  const sp = job('stop_prepare', 'open');
  const sc = job('stop_commit', 'open');
  const prep = job('release_prepare', 'open', null, 1, { createdBy: 'cli' });
  assert.equal(kind(planStop(rp('release_prepared'), [sp, sc, prep], true, none, 0)), 'send:stop_prepare:1');
  assert.equal(kind(planStop(rp('release_prepared'), [sp, sc, prep], true, new Set([sp.jobId, sc.jobId]), 0)), 'send:release_prepare:1');
  assert.equal(kind(planStop(rp('release_prepared'), [sp, sc, prep], false, new Set([sp.jobId, sc.jobId]), 0)), 'idle:policy_mismatch');
  const prepared = job('release_prepare', 'confirmed', 'prepared', 1, { preparedExecutionGeneration: 5 });
  const done = [job('stop_prepare', 'confirmed', 'prepared'), job('stop_commit', 'confirmed', 'stopped')];
  const commit = planStop(rp('release_prepared'), [...done, prepared], true, none, 0);
  assert.ok(commit.kind === 'send' && commit.action === 'release_commit' && commit.executionGeneration === 5);
  assert.equal(kind(planStop(rp('release_prepared'), [...done, prepared, job('release_commit', 'confirmed', 'released')], true, none, 0)), 'commit_release');
  // 준비 결과가 지금 감독의 답과 어긋난 작업(held)은 그 세대로 확정을 싣지 않고 준비를 다시 묻는다.
  const check = planStop(rp('release_prepared'), [...done, prepared, job('release_commit', 'open')], true, none, 0, new Set([prepared.jobId]));
  assert.ok(check.kind === 'check_prepare' && check.job.jobId === prepared.jobId);
  assert.equal(kind(planStop(rp('release_prepared'), [...done, job('release_prepare', 'confirmed', 'refused')], true, none, 1e15)), 'idle:release_refused');
  assert.equal(kind(planStop(rp('released'), done, true, none, 0)), 'idle:not_stopped');
});

test('풀기 시도 판정(D-230): cli만 새 시도를 열고, 앞 시도가 refused로 확정되고 봉투 시한 + 시계 허용폭이 지났을 때만 연다', () => {
  // 계약의 발급 시각 허용폭과 같다. 감독 시계가 현관보다 이만큼 늦을 수 있어, 그동안은 앞 봉투가 감독에서 아직 유효하다.
  assert.equal(CLOCK_SKEW_MS, 1000);
  assert.equal(releaseAttemptToOpen([], 'cli', 0), 1);
  assert.equal(releaseAttemptToOpen([], 'olive_link', 0), null);
  const refused = [job('release_prepare', 'confirmed', 'refused', 1, { lastExpiresAt: 100 })];
  assert.equal(releaseAttemptToOpen(refused, 'cli', 100 + CLOCK_SKEW_MS), 2);
  assert.equal(releaseAttemptToOpen(refused, 'cli', 100 + CLOCK_SKEW_MS - 1), null);
  assert.equal(releaseAttemptToOpen(refused, 'cli', 100), null);
  assert.equal(releaseAttemptToOpen(refused, 'olive_link', 1e15), null);
  assert.equal(releaseAttemptToOpen([job('release_prepare', 'open', null, 1)], 'cli', 1e15), null);
  const commitRefused = [job('release_prepare', 'confirmed', 'prepared', 2, { preparedExecutionGeneration: 5, lastExpiresAt: 10 }),
    job('release_commit', 'confirmed', 'refused', 2, { lastExpiresAt: 20 })];
  assert.equal(releaseAttemptToOpen(commitRefused, 'cli', 20 + CLOCK_SKEW_MS), 3);
  assert.equal(releaseAttemptToOpen(commitRefused, 'cli', 20 + CLOCK_SKEW_MS - 1), null);
  assert.equal(releaseAttemptToOpen([job('release_prepare', 'confirmed', 'prepared', 1), job('release_commit', 'open', null, 1)], 'cli', 1e15), null);
});

// 끼어들기 축·순서 시험의 원장·작업 표: 세대 g의 정지 둘·풀기 준비 prepared(E=2) 확정, release_commit(g, 2) 열림(앞서 실음).
async function seedReleaseCommit(db: Database, g: number) {
  for (const phase of ['stop_prepared', 'stopped', 'release_prepared']) {
    await db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES ($1,$2,'cli',1)", [g, phase]);
  }
  for (const action of ['stop_prepare', 'stop_commit', 'release_prepare'] as const) {
    await insertLinkJob(db, { action, stopGeneration: g, attempt: 1, executionGeneration: null, createdBy: action === 'release_prepare' ? 'cli' : 'olive_link' }, 1);
  }
  await db.query("UPDATE front_link_jobs SET state='confirmed', outcome=CASE action WHEN 'stop_prepare' THEN 'prepared' WHEN 'stop_commit' THEN 'stopped' ELSE 'prepared' END,"
    + " prepared_execution_generation=CASE action WHEN 'release_prepare' THEN 2 END, settled_at=1, last_expires_at=2 WHERE stop_generation=$1", [g]);
  await insertLinkJob(db, { action: 'release_commit', stopGeneration: g, attempt: 1, executionGeneration: 2, createdBy: 'olive_link' }, 1);
  await db.query("UPDATE front_link_jobs SET last_expires_at=2 WHERE stop_generation=$1 AND action='release_commit'", [g]);
}
type Logged = { event: string; fields: Record<string, unknown> };
const newCounts = () => ({ resends: 0, lookupTimeouts: 0, openJobs: 0, lastConfirmedAt: null });
const ASK_3 = '00000000-0000-4000-8000-00000000a003';
const ASK_4 = '00000000-0000-4000-8000-00000000a004';
const recordsFor = (answers: Record<string, unknown>[], ask: string) => answers.filter(a => a.in_reply_to === ask).map(a => a.record);

test('끼어들기 축: 원장 잠금 안의 DB 호출(LOCK TABLE·원장 SELECT·작업 표 SELECT·INSERT)마다 반환 직전에 연결을 바꾸면, 옛 연결의 확인으로는 released를 쓰지 않고 새 연결의 지금 감독이 released를 확인할 때만 열린다(4 × 진입점 2 × 새 감독 답 3 = 24칸)', async () => {
  const local = await localDatabase();
  cleanup.push(() => local.pg.close());
  // 잠금 안에서 기다리는 DB 호출 전부. 트랜잭션 시작(BEGIN)은 잠금 전이고, 커밋을 기다리는 사이는 아래 순서 시험이 맡는다.
  const POINTS = [['lock', 'LOCK TABLE front_stop_ledger'], ['ledger', 'FROM front_stop_ledger ORDER BY'],
    ['jobs', 'FROM front_link_jobs WHERE stop_generation'], ['insert', 'INSERT INTO front_stop_ledger']] as const;
  const PATHS = ['tick', 'stop_record_lookup'] as const;
  const FRESH: SupAnswer[] = ['released', 'refused', 'unknown'];
  // 새 연결의 정지 기록 물음에 대한 답: 지금 감독이 released면 풀림, refused면 표와 충돌이라 무응답, unknown(실행 세대 E-1)이면 원장대로 정지.
  const EXPECT: Record<string, unknown[]> = {
    released: [{ state: 'recorded', generation: 0, stopped: false }],
    refused: [],
    unknown: [{ state: 'recorded', generation: 0, stopped: true }],
  };
  const failures: string[] = [];
  let cells = 0;
  let g = 0;
  const started = Date.now();
  for (const [point, marker] of POINTS) for (const path of PATHS) for (const answer of FRESH) {
    const label = point + ' ' + path + ' new=' + answer;
    cells++;
    const gen = ++g;
    const old = answeringChannel(1, 'released');
    const fresh = answeringChannel(2, answer);
    try {
      await seedReleaseCommit(local.db, gen);
      const logs: Logged[] = [];
      const counts = newCounts();
      const make = (db: Database, channel: StopChannel) => new StopFollower({ db, store: new Store(db, Date.now), log: (event, fields = {}) => { logs.push({ event, fields }); },
        now: Date.now, resendMinMs: 60_000, resendMaxMs: 60_000, counts }, channel);
      let freshFollower: StopFollower | undefined;
      let entered: Promise<void> = Promise.resolve();
      let swapped = false;
      // 끼어드는 자리는 released 쓰기 트랜잭션 안이다. 옛 연결은 감독의 released를 작업 표에 적은 뒤, 박자 길에서는 잠금 안 계획 읽기
      // 트랜잭션 하나를 거쳐(같은 LOCK·SELECT 꼴), 물음 길에서는 곧바로 쓰기 트랜잭션에 들어간다.
      let settledAnswer = false;
      let transactions = 0;
      const writeTransaction = path === 'tick' ? 2 : 1;
      // 새 연결은 옛 연결이 닫힌 뒤 곧바로 같은 진입점으로 들어온다(옛 쓰기의 트랜잭션은 아직 돌고 있다).
      const swap = () => {
        swapped = true;
        old.close();
        freshFollower = make(local.db, fresh.channel);
        if (path === 'tick') freshFollower.kick();
        else entered = freshFollower.stopRecordLookup(ASK_1);
      };
      const oldDb: Database = {
        query: async <R>(sql: string, params?: unknown[]) => {
          const result = await local.db.query<R>(sql, params);
          if (sql.startsWith("UPDATE front_link_jobs SET state = 'confirmed'")) settledAnswer = true;
          return result;
        },
        transaction: (fn, deadline) => {
          const index = settledAnswer ? ++transactions : 0;
          return local.db.transaction(tx => fn({
            query: async <R>(sql: string, params?: unknown[]) => {
              const result = await tx.query<R>(sql, params);
              if (!swapped && index === writeTransaction && sql.includes(marker)) swap();
              return result;
            },
            transaction: (inner, d) => tx.transaction(inner, d),
          }), deadline);
        },
      };
      const oldFollower = make(oldDb, old.channel);
      if (path === 'tick') oldFollower.kick();
      else await oldFollower.stopRecordLookup('00000000-0000-4000-8000-00000000c000');
      await waitFor(() => logs.some(l => l.fields.connection === 1 && ['olive_link_release_unrecorded', 'olive_link_released'].includes(l.event)), 3000);
      await entered;
      const doneTick = () => logs.some(l => l.fields.connection === 2 && ['olive_link_release_unrecorded', 'olive_link_released'].includes(l.event));
      const doneAsk = (ask: string) => fresh.answers.some(a => a.in_reply_to === ask)
        || logs.some(l => l.fields.connection === 2 && l.event === 'olive_link_stop_record_withheld');
      let ask = ASK_1;
      if (path === 'tick') {
        await waitFor(doneTick, 3000);
        ask = ASK_2;
        await freshFollower!.stopRecordLookup(ask);
      }
      await waitFor(() => doneAsk(ask), 3000);
      await settle(30);
      const ledger = await readStopLedger(local.db);
      const phase = ledger.state === 'recorded' ? ledger.phase + ':' + ledger.generation : ledger.state;
      const want = [swapped, answer === 'released' ? 'released:' + gen : 'release_prepared:' + gen, answer === 'released', 0, true,
        EXPECT[answer]!.map(r => ({ ...(r as object), generation: gen }))];
      const got = [swapped, phase, intakeOpen(ledger), logs.filter(l => l.event === 'olive_link_released' && l.fields.connection === 1).length,
        logs.some(l => l.event === 'olive_link_release_unrecorded' && l.fields.connection === 1 && l.fields.reason === 'connection_closed'),
        recordsFor(fresh.answers, ask)];
      if (JSON.stringify(got) !== JSON.stringify(want)) failures.push(label + ': got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want));
    } catch (error) {
      failures.push(label + ': ' + (error instanceof Error ? error.message : String(error)));
    } finally {
      old.close();
      fresh.close();
      await settle(10);
    }
  }
  console.log('끼어들기 축: ' + cells + '칸, 실패 ' + failures.length + '칸, ' + (Date.now() - started) + 'ms');
  assert.equal(cells, 24);
  assert.deepEqual(failures, []);
});

test('원장 쓰기와 새 연결의 순서: 옛 연결의 released 쓰기가 INSERT 뒤 커밋을 기다리는 사이 연결이 바뀌면, 새 연결의 정지 기록 답과 따라잡기는 그 쓰기가 끝난 뒤의 원장으로 한다', async () => {
  for (const path of ['stop_record_lookup', 'tick'] as const) {
    const local = await localDatabase();
    cleanup.push(() => local.pg.close());
    await seedReleaseCommit(local.db, 1);
    let reached!: () => void;
    const committing = new Promise<void>(resolve => { reached = resolve; });
    let allowCommit!: () => void;
    const commitGate = new Promise<void>(resolve => { allowCommit = resolve; });
    // PGlite는 연결이 하나라 두 세션을 흉내 낸다(TableLock). 옛 연결의 풀기 확정 트랜잭션은 원장 INSERT를 커밋 때 적고, 커밋 전에 붙든다.
    // 그동안 원장 표 잠금(SHARE ROW EXCLUSIVE)을 쥐고 있어 새 연결의 잠금 안 읽기는 기다린다. 순서는 프로세스 안 약속이 아니라 이 잠금에서 온다.
    const lock = new TableLock();
    const oldDb = lockingDatabase(local, lock, { commit: async () => { reached(); await commitGate; } });
    const freshDb = lockingDatabase(local, lock);
    const old = answeringChannel(1, 'released');
    // 새 연결의 감독은 그 확정을 모른다(사본, 실행 세대 E-1). 쓰기 전 원장으로 답하면 정지 중(stopped:true)이라 커밋된 released와 어긋난다.
    const fresh = answeringChannel(2, 'unknown');
    const requests: string[] = [];
    const logs: Logged[] = [];
    const counts = newCounts();
    const make = (db: Database, channel: StopChannel) => new StopFollower({ db, store: new Store(db, Date.now), log: (event, fields = {}) => { logs.push({ event, fields }); },
      now: Date.now, resendMinMs: 60_000, resendMaxMs: 60_000, counts }, channel);
    try {
      make(oldDb, old.channel).kick();
      await committing;
      old.close();
      const next = make(freshDb, { ...fresh.channel, request: (...args) => { requests.push(args[0]); return fresh.channel.request(...args); } });
      const entered = path === 'tick' ? (next.kick(), Promise.resolve()) : next.stopRecordLookup(ASK_1);
      await settle(150);
      // 진행 중인 쓰기를 기다린다: 감독에 묻지도 답하지도 않았다.
      assert.deepEqual([path, fresh.answers.length, requests.length, await ledgerPhase(local.db)], [path, 0, 0, 'release_prepared:1']);
      allowCommit();
      await entered;
      await waitFor(async () => (await ledgerPhase(local.db)) === 'released:1', 3000);
      await settle(100);
      // 쓰기가 끝난 원장(released)으로 답하고, 따라잡기는 할 일이 없다. 감독에 그 확정을 다시 묻지 않는다.
      assert.deepEqual([path, recordsFor(fresh.answers, ASK_1), requests],
        [path, path === 'tick' ? [] : [{ state: 'recorded', generation: 1, stopped: false }], []]);
    } finally {
      allowCommit();
      old.close();
      fresh.close();
    }
  }
});

test('표 refused·지금 감독 released 충돌: 보류한 뒤 후속 stop_record_lookup도 지금 감독을 다시 묻고 같은 세대의 stopped:true를 보류하며, 감독이 표와 같은 refused를 답하면 그때 정지로 답한다', async () => {
  const local = await reconcileFixture();
  const logs: Logged[] = [];
  let outcome = 'released';
  const t = fakeChannel(() => ({ state: 'confirmed', result: { outcome } }), 2);
  let first = true;
  // 이 연결의 released 확정 쓰기 직전에 다른 연결의 refused가 표에 먼저 남는다.
  const db: Database = {
    query: async <R>(sql: string, params?: unknown[]) => {
      if (first && sql.startsWith("UPDATE front_link_jobs SET state = 'confirmed'")) {
        first = false;
        await local.db.query("UPDATE front_link_jobs SET state='confirmed', outcome='refused', settled_at=3 WHERE action='release_commit'");
      }
      return local.db.query<R>(sql, params);
    },
    transaction: (fn, deadline) => local.db.transaction(fn, deadline),
  };
  const withheld = () => logs.filter(l => l.event === 'olive_link_stop_record_withheld' && l.fields.reason === 'job_conflict').length;
  const lookups = () => t.requests.filter(r => r === 'job_lookup').length;
  try {
    const f = unitFollower(db, t.channel, logs);
    await f.stopRecordLookup(ASK_1);
    await waitFor(() => withheld() === 1);
    await f.stopRecordLookup(ASK_2);
    await waitFor(() => withheld() === 2);
    assert.deepEqual([t.answers, lookups(), await ledgerPhase(local.db)], [[], 2, 'release_prepared:1']);
    // 지금 감독이 표와 같은 refused를 답하면 충돌이 풀리고 원장대로 정지 중이라 답한다. 그 뒤로는 묻지 않고 답한다.
    outcome = 'refused';
    await f.stopRecordLookup(ASK_3);
    await waitFor(() => t.answers.length === 1);
    await f.stopRecordLookup(ASK_4);
    await waitFor(() => t.answers.length === 2);
    assert.deepEqual([recordsFor(t.answers, ASK_3), recordsFor(t.answers, ASK_4), lookups(), await ledgerPhase(local.db)],
      [[{ state: 'recorded', generation: 1, stopped: true }], [{ state: 'recorded', generation: 1, stopped: true }], 3, 'release_prepared:1']);
  } finally { t.close(); }
});

// 가짜 시계로 박자를 넘기는 단위 따라잡기. 재전달 시험에 쓴다.
function clockFollower(db: Database, channel: StopChannel, logs: Logged[]) {
  let now = 60_000;
  const follower = new StopFollower({ db, store: new Store(db, () => now), log: (event, fields = {}) => { logs.push({ event, fields }); }, now: () => now,
    resendMinMs: 50, resendMaxMs: 50, counts: newCounts() }, channel);
  return { follower, ticks: async (n: number) => { for (let i = 0; i < n; i++) { now += 60_000; follower.kick(); await settle(40); } } };
}

test('표 released·감독은 준비 직후 사본(확정 unknown, 실행 세대 E-1): 같은 job_id·본문의 release_commit을 다시 싣고 새 released를 받으면 열린다. refused면 닫힌 채 멈추고, 답이 없으면 상한(3)까지만 싣는다', async () => {
  for (const mode of ['applies', 'refuses', 'silent'] as const) {
    const local = await reconcileFixture();
    await local.db.query("UPDATE front_link_jobs SET state='confirmed', outcome='released', settled_at=3 WHERE action='release_commit'");
    const jobs = (await readLinkJobs(local.db, 1))!;
    const commit = jobs.find(j => j.action === 'release_commit')!;
    let epoch = 1;
    let applied = false;
    const sends: Record<string, unknown>[] = [];
    const answers: Record<string, unknown>[] = [];
    const logs: Logged[] = [];
    let closed = false;
    const channel: StopChannel = {
      id: 2, closed: () => closed, agreed: () => true,
      request: async (action, body) => {
        if (action === 'job_lookup' && body.action === 'release_prepare') return { ...body, status: { state: 'confirmed', result: { outcome: 'prepared', execution_generation: 2 } } };
        if (action === 'release_commit') {
          sends.push(body);
          if (mode === 'refuses') return { ...body, status: { state: 'confirmed', result: { outcome: 'refused' } } };
          if (mode === 'applies' && body.execution_generation === 2 && epoch === 1) { applied = true; epoch = 2; }
          if (mode === 'silent') return null;
        }
        return { ...body, status: applied ? { state: 'confirmed', result: { outcome: 'released' } } : { state: 'unknown' } };
      },
      answer: (_action, body) => { answers.push(body as Record<string, unknown>); },
      executionGeneration: async () => epoch,
    };
    try {
      const { follower, ticks } = clockFollower(local.db, channel, logs);
      await follower.stopRecordLookup(ASK_1);
      await waitFor(() => answers.length > 0);
      await ticks(6);
      const phase = await ledgerPhase(local.db);
      const redelivered = logs.filter(l => l.event === 'olive_link_release_redelivered').map(l => l.fields.redeliveries);
      // 다시 실은 것은 모두 같은 job_id·본문이다(새 시도·새 ID 없음).
      assert.ok(sends.every(s => JSON.stringify(s) === JSON.stringify({ job_id: commit.jobId, stop_generation: 1, execution_generation: 2 })), mode);
      assert.equal((await readLinkJobs(local.db, 1))!.length, jobs.length);
      assert.deepEqual(recordsFor(answers, ASK_1), [{ state: 'recorded', generation: 1, stopped: true }]);
      if (mode === 'applies') assert.deepEqual([mode, sends.length, phase, epoch, redelivered], [mode, 1, 'released:1', 2, [1]]);
      if (mode === 'refuses') {
        assert.deepEqual([mode, sends.length, phase, redelivered], [mode, 1, 'release_prepared:1', [1]]);
        assert.ok(logs.some(l => l.event === 'olive_link_job_conflict' && l.fields.outcome === 'refused' && l.fields.stored === 'released'));
      }
      if (mode === 'silent') {
        assert.deepEqual([mode, sends.length, phase, redelivered], [mode, RELEASE_REDELIVER_LIMIT, 'release_prepared:1', [1, 2, 3]]);
        // 상한 뒤의 물음: 원장대로 답하되 더 싣지 않고 한 번 적는다.
        await follower.stopRecordLookup(ASK_2);
        await waitFor(() => answers.length > 1);
        await follower.stopRecordLookup(ASK_3);
        await waitFor(() => answers.length > 2);
        await ticks(3);
        assert.deepEqual([sends.length, logs.filter(l => l.event === 'olive_link_release_redeliver_exhausted').length], [RELEASE_REDELIVER_LIMIT, 1]);
      }
    } finally { closed = true; }
  }
});

test('준비 미확인 경보 뒤에도 준비 결과를 대조한다: 준비 조회가 두 번 unknown(경보 1건) 뒤 E=2를 답하면 표의 E=3과 충돌로 잡고 그 세대로 확정을 더 싣지 않는다', async () => {
  const local = await localDatabase();
  cleanup.push(() => local.pg.close());
  for (const phase of ['stop_prepared', 'stopped', 'release_prepared']) {
    await local.db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (2,$1,'cli',4)", [phase]);
  }
  for (const action of ['stop_prepare', 'stop_commit', 'release_prepare', 'release_commit'] as const) {
    await insertLinkJob(local.db, { action, stopGeneration: 2, attempt: 1, executionGeneration: action === 'release_commit' ? 3 : null, createdBy: action === 'release_prepare' ? 'cli' : 'olive_link' }, 4);
  }
  await local.db.query("UPDATE front_link_jobs SET state='confirmed', outcome=CASE WHEN action='stop_commit' THEN 'stopped' ELSE 'prepared' END,"
    + " prepared_execution_generation=CASE WHEN action='release_prepare' THEN 3 END, settled_at=4 WHERE action <> 'release_commit'");
  let commits = 0;
  let lookups = 0;
  let commitsAtConflict = -1;
  const logs: Logged[] = [];
  let closed = false;
  const channel: StopChannel = {
    id: 2, closed: () => closed, agreed: () => true, answer: () => {}, executionGeneration: async () => 1,
    request: async (action, body) => {
      if (action === 'release_commit') { commits++; return null; }
      let status: Record<string, unknown> = { state: 'unknown' };
      if (action === 'job_lookup' && body.action === 'release_prepare' && ++lookups > 2) status = { state: 'confirmed', result: { outcome: 'prepared', execution_generation: 2 } };
      return { ...body, status };
    },
  };
  try {
    const { ticks } = clockFollower(local.db, channel, logs);
    for (let i = 0; i < 8; i++) {
      await ticks(1);
      if (commitsAtConflict < 0 && logs.some(l => l.event === 'olive_link_job_conflict')) commitsAtConflict = commits;
    }
    const warnings = logs.filter(l => l.event === 'olive_link_release_prepare_unconfirmed').length;
    const conflicts = logs.filter(l => l.event === 'olive_link_job_conflict' && l.fields.action === 'release_prepare');
    assert.deepEqual([warnings, conflicts.length, conflicts[0]?.fields.execution_generation, conflicts[0]?.fields.stored_execution_generation], [1, 1, 2, 3]);
    // 충돌을 잡은 뒤로는 E=3 확정을 싣지 않는다(준비만 다시 묻는다).
    assert.ok(lookups >= 4);
    assert.equal(commits, commitsAtConflict);
    assert.equal(await ledgerPhase(local.db), 'release_prepared:2');
  } finally { closed = true; }
});

// 재시작·재대조 시험의 감독: 확정 조회의 답(commit)과 실행 세대(execution)를 시험이 바꾼다. applies면 release_commit을 받아 적용한다.
// 풀기 준비 조회에는 늘 prepared(E=prepared)로 답한다. requests는 링크가 실은 것(조회는 그 동작 이름을 붙임)을 차례대로 적는다.
type ScriptedSupervisor = { commit: SupAnswer; execution: number; applies?: boolean; prepared?: number };
function scriptedChannel(id: number, sup: ScriptedSupervisor, onRequest: (action: string) => void = () => {}) {
  let closed = false;
  const answers: Record<string, unknown>[] = [];
  const requests: string[] = [];
  const channel: StopChannel = {
    id, closed: () => closed, agreed: () => true,
    request: async (action, body) => {
      if (closed) return 'lost';
      requests.push(action === 'job_lookup' ? `job_lookup:${String(body.action)}` : action);
      onRequest(action);
      if (action === 'job_lookup') {
        if (body.action === 'release_prepare') return { ...body, status: { state: 'confirmed', result: { outcome: 'prepared', execution_generation: sup.prepared ?? 2 } } };
        if (sup.commit === 'silent') return null;
        return { ...body, status: sup.commit === 'unknown' ? { state: 'unknown' } : { state: 'confirmed', result: { outcome: sup.commit } } };
      }
      if (action === 'release_commit' && sup.applies) {
        sup.commit = 'released';
        sup.execution = body.execution_generation as number;
        return { status: { state: 'confirmed', result: { outcome: 'released' } } };
      }
      return null;
    },
    answer: (_action, body) => { if (!closed) answers.push(body as Record<string, unknown>); },
    executionGeneration: async () => closed ? null : sup.execution,
  };
  return { channel, answers, requests, close: () => { closed = true; } };
}
// seedReleaseCommit 뒤 release_commit(g)을 그 결과로 확정한다(표만, 원장은 release_prepared).
async function settleCommit(db: Database, g: number, outcome: 'released' | 'refused') {
  await db.query("UPDATE front_link_jobs SET state='confirmed', outcome=$2, settled_at=1 WHERE stop_generation=$1 AND action='release_commit'", [g, outcome]);
}

test('재시작 축: 앞 진입점의 released 쓰기가 COMMIT을 낸 뒤 프로세스(또는 연결)가 바뀌고 새 쪽이 같은 DB로 따라잡기·정지 기록 물음을 시작하면, 그 COMMIT 결과(released)보다 앞선 정지 답도 감독 조회도 내지 않는다(진입점 2 × 첫 읽기 순서 2 × COMMIT 반환 지연 2 × 새 프로세스·같은 프로세스 2 = 16칸)', async () => {
  const local = await localDatabase();
  cleanup.push(() => local.pg.close());
  const ENTRIES = ['tick', 'stop_record_lookup'] as const;
  const FIRST_READS = ['delayed', 'immediate'] as const;
  // server_busy: COMMIT을 냈고 서버가 아직 끝내지 않음(잠금을 쥔 채). reply_late: 서버는 커밋을 끝냈고(잠금 놓음) 클라이언트 응답만 오지 않음.
  const COMMITS = ['server_busy', 'reply_late'] as const;
  // new_process: 빈 메모리의 새 인스턴스(봇 재시작). same_process: 같은 인스턴스의 다음 연결(공유 상태를 물려받음).
  const INSTANCES = ['new_process', 'same_process'] as const;
  const failures: string[] = [];
  let cells = 0;
  let g = 100;
  const started = Date.now();
  for (const entry of ENTRIES) for (const first of FIRST_READS) for (const commit of COMMITS) for (const instance of INSTANCES) {
    const label = `${entry} ${first} ${commit} ${instance}`;
    cells++;
    const gen = ++g;
    const lock = new TableLock();
    let serverDone = false;
    let reached!: () => void;
    const atCommit = new Promise<void>(resolve => { reached = resolve; });
    let serverGo!: () => void;
    const serverGate = new Promise<void>(resolve => { serverGo = resolve; });
    // reply_late에서 앞 쓰기의 COMMIT 응답은 끝내 오지 않는다(앞 프로세스가 사라졌거나 응답이 늦음).
    let replyGo!: () => void;
    const replyGate = new Promise<void>(resolve => { replyGo = resolve; });
    const old = answeringChannel(1, 'released');
    try {
      await seedReleaseCommit(local.db, gen);
      const logs: Logged[] = [];
      const oldCounts = newCounts();
      const oldDb = lockingDatabase(local, lock, { commit: async apply => {
        if (commit === 'reply_late') { await apply(); serverDone = true; reached(); await replyGate; return; }
        reached();
        await serverGate;
        await apply();
        serverDone = true;
      } });
      const oldFollower = new StopFollower({ db: oldDb, store: new Store(oldDb, Date.now), log: (event, fields = {}) => { logs.push({ event, fields }); },
        now: Date.now, resendMinMs: 60_000, resendMaxMs: 60_000, counts: oldCounts }, old.channel);
      if (entry === 'tick') oldFollower.kick();
      else void oldFollower.stopRecordLookup('00000000-0000-4000-8000-00000000c000');
      await Promise.race([atCommit, settle(3000).then(() => { throw new Error('old write did not reach COMMIT'); })]);
      old.close();
      // 새 쪽의 감독은 그 확정을 적용하기 전 사본에서 복원했다(확정 unknown, 실행 세대 E-1). 커밋 전 원장으로 답하면 stopped:true다.
      const sup: ScriptedSupervisor = { commit: 'unknown', execution: 1 };
      let early = 0;
      const fresh = scriptedChannel(2, sup, () => { if (!serverDone) early++; });
      const freshDb = lockingDatabase(local, lock, { firstReadDelayMs: first === 'delayed' ? 80 : 0 });
      const next = new StopFollower({ db: freshDb, store: new Store(freshDb, Date.now), log: (event, fields = {}) => { logs.push({ event, fields }); },
        now: Date.now, resendMinMs: 60_000, resendMaxMs: 60_000, counts: instance === 'same_process' ? oldCounts : newCounts() }, fresh.channel);
      // 인사 직후 따라잡기가 먼저 돌고, 다시 뜬 감독의 정지 기록 물음이 곧바로 따로 들어온다.
      next.kick();
      const asked = next.stopRecordLookup(ASK_1);
      await settle(150);
      const before = [fresh.answers.length, fresh.requests.length];
      serverGo();
      await Promise.race([asked, settle(3000)]);
      await waitFor(() => fresh.answers.some(a => a.in_reply_to === ASK_1)
        || logs.some(l => l.fields.connection === 2 && l.event === 'olive_link_stop_record_withheld'), 3000);
      await settle(50);
      const stoppedEarly = fresh.answers.some(a => (a.record as { stopped?: boolean }).stopped === true);
      const got = [before, await ledgerPhase(local.db), recordsFor(fresh.answers, ASK_1), early, stoppedEarly];
      // server_busy는 서버 커밋 전 150ms 동안 답도 조회도 없다. reply_late는 이미 커밋돼 그 원장으로 바로 답한다(옛 응답을 기다리지 않는다).
      const want = [commit === 'server_busy' ? [0, 0] : [1, 0], `released:${gen}`, [{ state: 'recorded', generation: gen, stopped: false }], 0, false];
      if (JSON.stringify(got) !== JSON.stringify(want)) failures.push(`${label}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
      fresh.close();
    } catch (error) {
      failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      serverGo();
      replyGo();
      old.close();
      await settle(10);
    }
  }
  console.log(`재시작 축: ${cells}칸, 실패 ${failures.length}칸, ${Date.now() - started}ms`);
  assert.equal(cells, 16);
  assert.deepEqual(failures, []);
});

test('저장된 refused·지금 감독 released(봇 재시작 뒤): 빈 메모리의 새 인스턴스도 저장된 refused를 처음 쓰기 전에 지금 감독에 묻고, 어긋나면 첫 물음도 둘째 물음도 보류하며, 같은 refused를 받은 뒤에만 정지로 답한다', async () => {
  const local = await localDatabase();
  cleanup.push(() => local.pg.close());
  await seedReleaseCommit(local.db, 1);
  await settleCommit(local.db, 1, 'refused');
  const sup: ScriptedSupervisor = { commit: 'released', execution: 2 };
  const conn = scriptedChannel(1, sup);
  const logs: Logged[] = [];
  const follower = new StopFollower({ db: local.db, store: new Store(local.db, Date.now), log: (event, fields = {}) => { logs.push({ event, fields }); },
    now: Date.now, resendMinMs: 60_000, resendMaxMs: 60_000, counts: newCounts() }, conn.channel);
  const withheld = () => logs.filter(l => l.event === 'olive_link_stop_record_withheld' && l.fields.reason === 'job_conflict').length;
  await follower.stopRecordLookup(ASK_1);
  await waitFor(() => withheld() === 1, 2000);
  await follower.stopRecordLookup(ASK_2);
  await waitFor(() => withheld() === 2, 2000);
  assert.deepEqual([conn.answers, conn.requests], [[], ['job_lookup:release_commit', 'job_lookup:release_commit']]);
  // 지금 감독도 refused다(표와 같다): 그때 정지로 답하고, 같은 연결의 다음 물음은 그 확인으로 바로 답한다.
  sup.commit = 'refused';
  await follower.stopRecordLookup(ASK_3);
  await waitFor(() => recordsFor(conn.answers, ASK_3).length === 1, 2000);
  await follower.stopRecordLookup(ASK_4);
  assert.deepEqual([recordsFor(conn.answers, ASK_3), recordsFor(conn.answers, ASK_4), conn.requests.length],
    [[{ state: 'recorded', generation: 1, stopped: true }], [{ state: 'recorded', generation: 1, stopped: true }], 3]);
  assert.equal(await ledgerPhase(local.db), 'release_prepared:1');
});

test('재전달은 박자마다 다시 판정한다: 복원 조회에 정지로 답한 직후 확정을 싣기 전에 연결이 바뀌어도, 새 연결의 박자가 확정 unknown·실행 세대 E-1을 다시 확인해 같은 job_id·본문을 싣고 released까지 간다', async () => {
  const local = await localDatabase();
  cleanup.push(() => local.pg.close());
  await seedReleaseCommit(local.db, 1);
  await settleCommit(local.db, 1, 'released');
  const sup: ScriptedSupervisor = { commit: 'unknown', execution: 1 };
  const counts = newCounts();
  const logs: Logged[] = [];
  const make = (channel: StopChannel) => new StopFollower({ db: local.db, store: new Store(local.db, Date.now), log: (event, fields = {}) => { logs.push({ event, fields }); },
    now: Date.now, resendMinMs: 60_000, resendMaxMs: 60_000, counts }, channel);
  const first = scriptedChannel(1, sup);
  // 첫 연결은 정지 기록을 보낸 바로 그때 끊긴다(복원 1단계는 끝났고, 확정은 아직 싣지 않음).
  const firstFollower = make({ ...first.channel, answer: (action, body) => { first.channel.answer(action, body); first.close(); } });
  await firstFollower.stopRecordLookup(ASK_1);
  await waitFor(() => recordsFor(first.answers, ASK_1).length === 1, 2000);
  await settle(50);
  assert.deepEqual([recordsFor(first.answers, ASK_1), first.requests.includes('release_commit')], [[{ state: 'recorded', generation: 1, stopped: true }], false]);
  // 새 연결: 같은 감독이 이제 같은 확정을 받으면 적용한다. 재연결 인사만으로는 정지 기록 물음이 다시 오지 않는다.
  sup.applies = true;
  const second = scriptedChannel(2, sup);
  make(second.channel).kick();
  await waitFor(async () => (await ledgerPhase(local.db)) === 'released:1', 3000);
  assert.deepEqual(second.requests.filter(r => r === 'release_commit').length, 1);
  assert.deepEqual(logs.filter(l => l.event === 'olive_link_release_redelivered').map(l => l.fields.redeliveries), [1]);
});

test('재전달 상한은 송신과 같은 자리에서 센다: 재전달을 실은 뒤 그 트랜잭션의 커밋이 실패해도 그 송신이 횟수에 들어가, 같은 본문은 모두 3번만 나가고 소진은 한 번 적는다', async () => {
  const local = await localDatabase();
  cleanup.push(() => local.pg.close());
  await seedReleaseCommit(local.db, 1);
  await settleCommit(local.db, 1, 'released');
  const sup: ScriptedSupervisor = { commit: 'unknown', execution: 1 };
  let sentInTransaction = false;
  let failOnce = true;
  const conn = scriptedChannel(1, sup, action => { if (action === 'release_commit') sentInTransaction = true; });
  // 재전달을 실은 첫 트랜잭션만 커밋에서 실패시킨다(싣기는 이미 나갔다).
  const db: Database = {
    query: (sql, params) => local.db.query(sql, params),
    transaction: (fn, deadline) => local.db.transaction(async tx => {
      sentInTransaction = false;
      const value = await fn(tx);
      if (failOnce && sentInTransaction) { failOnce = false; throw new Error('commit_failed'); }
      return value;
    }, deadline),
  };
  const logs: Logged[] = [];
  const follower = new StopFollower({ db, store: new Store(db, Date.now), log: (event, fields = {}) => { logs.push({ event, fields }); },
    now: Date.now, resendMinMs: 5, resendMaxMs: 10, counts: newCounts() }, conn.channel);
  const exhausted = () => logs.filter(l => l.event === 'olive_link_release_redeliver_exhausted').length;
  const until = Date.now() + 5000;
  while (exhausted() === 0 && Date.now() < until) { follower.kick(); await settle(15); }
  for (let i = 0; i < 5; i++) { follower.kick(); await settle(15); }
  assert.equal(failOnce, false);
  assert.deepEqual([conn.requests.filter(r => r === 'release_commit').length,
    logs.filter(l => l.event === 'olive_link_release_redelivered').map(l => l.fields.redeliveries), exhausted(), await ledgerPhase(local.db)],
  [RELEASE_REDELIVER_LIMIT, [1, 2, 3], 1, 'release_prepared:1']);
});

test('준비 미확인 경보는 최신 공유 상태로만 갱신한다: 새 연결이 두 번째 unknown으로 경보를 적은 뒤 닫힌 연결의 준비 조회가 늦게 돌아와도 그 기록을 지우지 않아, 같은 확정의 경보는 한 번이다', async () => {
  const local = await reconcileFixture();
  let clock = 1_000_000;
  const counts: StopCounts = newCounts();
  const logs: Logged[] = [];
  const make = (channel: StopChannel) => new StopFollower({ db: local.db, store: new Store(local.db, () => clock), log: (event, fields = {}) => { logs.push({ event, fields }); },
    now: () => clock, resendMinMs: 1000, resendMaxMs: 1000, counts }, channel);
  // 확정은 답 없이 거절되고 확정 조회는 unknown이다. 준비 조회의 답은 연결마다 정한다(첫 연결은 문이 열릴 때까지 붙든다).
  const channelFor = (id: number, prepareReply: () => Promise<void>) => {
    let closed = false;
    const channel: StopChannel = {
      id, closed: () => closed, agreed: () => true,
      request: async (action, body) => {
        if (closed) return 'lost';
        if (action !== 'job_lookup') return null;
        if (body.action === 'release_prepare') await prepareReply();
        return { ...body, status: { state: 'unknown' } };
      },
      answer: () => {},
      executionGeneration: async () => 1,
    };
    return { channel, close: () => { closed = true; } };
  };
  let openOld!: () => void;
  const oldGate = new Promise<void>(resolve => { openOld = resolve; });
  let oldAsked = false;
  const old = channelFor(1, async () => { oldAsked = true; await oldGate; });
  const fresh = channelFor(2, async () => {});
  const messages = () => logs.filter(l => l.event === 'olive_link_release_prepare_unconfirmed');
  try {
    make(old.channel).kick();
    await waitFor(() => oldAsked, 2000);
    old.close();
    const next = make(fresh.channel);
    for (let beat = 0; beat < 2; beat++) {
      clock += 10_000;
      next.kick();
      await waitFor(() => counts.prepareUnconfirmed?.misses === beat + 1, 2000);
    }
    assert.deepEqual([messages().length, counts.prepareUnconfirmed?.logged], [1, true]);
    // 닫힌 연결의 준비 조회가 이제 돌아온다(unknown).
    openOld();
    await settle(50);
    assert.deepEqual([counts.prepareUnconfirmed?.logged, counts.prepareUnconfirmed?.misses], [true, 2]);
    for (let beat = 0; beat < 2; beat++) {
      clock += 10_000;
      next.kick();
      await waitFor(() => (counts.prepareUnconfirmed?.misses ?? 0) >= 3 + beat, 2000);
    }
    assert.equal(messages().length, 1);
  } finally {
    openOld();
    old.close();
    fresh.close();
  }
});

// ---- 같은 시나리오를 PGlite와 실제 PostgreSQL(HOMELAB_TEST_PG_SOCKET, 유닉스 소켓) 양쪽에서 돌린다. 실제 서버만 보여 주는 것(다른 세션의
// 잠금 대기, 서버가 세션을 끊어 잠금을 놓음, 드라이버 소켓의 응답 지연과 풀 칸 회수)은 PostgreSQL 칸에서만 단언한다.
const PG_SOCKET = process.env.HOMELAB_TEST_PG_SOCKET;
const PG_SKIP = PG_SOCKET ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)';
// 질의 하나를 감싼다. inTx: 트랜잭션(원장 표 잠금) 안의 질의인가. run은 실제 질의를 낸다.
type Hook = (sql: string, params: unknown[] | undefined, run: () => Promise<{ rows: unknown[] }>, inTx: boolean) => Promise<{ rows: unknown[] }>;
interface Backend {
  kind: 'pglite' | 'pg';
  db: Database;
  // serverOnly: 봇 쪽 연결 버림(release(오류))을 막아, 서버 쪽 시한(SET LOCAL)만으로 잠금이 풀리는지 본다(PostgreSQL만).
  hooked(hook: Hook, tag?: string, serverOnly?: boolean): Database;
  // 실제 PostgreSQL에서만: 별도 세션.
  control?: pg.Pool;
}
type Gate = { open: () => void; promise: Promise<void> };
const newGate = (): Gate => { let open!: () => void; const promise = new Promise<void>(resolve => { open = resolve; }); return { open, promise }; };
async function bounded<T>(promise: Promise<T>, ms: number, name: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(name)), ms); })]); }
  finally { clearTimeout(timer); }
}
async function pgliteBackend(run: (b: Backend) => Promise<void>): Promise<void> {
  const local = await localDatabase();
  try {
    const hooked = (hook: Hook): Database => ({
      query: (async (sql: string, params?: unknown[]) => hook(sql, params, () => local.db.query(sql, params), false)) as Database['query'],
      transaction: (fn, deadline) => local.db.transaction(tx => fn({ query: (async (sql: string, params?: unknown[]) => hook(sql, params, () => tx.query(sql, params), true)) as Database['query'],
        transaction: () => { throw new Error('nested'); } }), deadline),
    });
    await run({ kind: 'pglite', db: local.db, hooked });
  } finally { await local.pg.close(); }
}
async function pgBackend(run: (b: Backend) => Promise<void>): Promise<void> {
  assert.ok(PG_SOCKET);
  const admin = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: 'postgres', max: 1 });
  const name = `f8_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const pools: pg.Pool[] = [];
  const pool = (tag: string) => {
    const p = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: name, application_name: tag, max: 6, connectionTimeoutMillis: 5000 });
    p.on('error', () => {});
    pools.push(p);
    return p;
  };
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    const control = pool('f8-control');
    const db = new Postgres(control);
    await migrate(db);
    const version = (await db.query<{ v: string }>("SELECT current_setting('server_version') AS v, current_setting('listen_addresses') AS tcp")).rows[0];
    console.log('PostgreSQL', JSON.stringify(version));
    const hooked = (hook: Hook, tag = 'f8-hooked', serverOnly = false): Database => {
      const p = pool(tag);
      return new Postgres({
        query: (sql: string, params?: unknown[]) => hook(sql, params, () => p.query(sql, params), false),
        connect: async () => {
          const client = await p.connect();
          return { query: (sql: string, params?: unknown[]) => hook(sql, params, () => client.query(sql, params), true),
            on: (...args: Parameters<typeof client.on>) => client.on(...args), removeListener: (...args: Parameters<typeof client.removeListener>) => client.removeListener(...args),
            end: (closed: () => void) => client.end(closed), connection: client.connection,
            release: (error?: Error) => client.release(serverOnly ? undefined : error) };
        },
      } as unknown as pg.Pool);
    };
    await run({ kind: 'pg', db, hooked, control });
  } finally {
    await Promise.all(pools.map(p => bounded(p.end(), 3000, 'pool end').catch(() => {})));
    await dropDatabase(admin, name);
    await admin.end();
  }
}
// 같은 시나리오를 두 칸으로 건다. pgOnly면 PostgreSQL 칸만.
function onBoth(name: string, body: (b: Backend) => Promise<void>, pgOnly = false) {
  if (!pgOnly) test(`${name} [PGlite]`, () => pgliteBackend(body));
  test(`${name} [PostgreSQL]`, { skip: PG_SKIP }, () => pgBackend(body));
}
const passThrough: Hook = (_sql, _params, run) => run();
const peer = (b: Backend, db: Database, channel: StopChannel, logs: Logged[], extra: Partial<ConstructorParameters<typeof StopFollower>[0]> = {}) =>
  new StopFollower({ db, store: new Store(db, Date.now), log: (event, fields = {}) => { logs.push({ event, fields }); }, now: Date.now,
    resendMinMs: 60_000, resendMaxMs: 60_000, counts: newCounts(), ...extra }, channel);

onBoth('재대조 대상 재확인: G=1 작업을 대조하는 사이 원장이 G=2 풀기 준비(열린 확정)로 바뀌면, G=1의 결과로 답하지 않고 G=2 작업을 대조해 보류한다', async b => {
  await seedReleaseCommit(b.db, 1);
  const oldId = (await readLinkJobs(b.db, 1))!.find(j => j.action === 'release_commit')!.jobId;
  const first = newGate(), allow = newGate();
  const asked: string[] = [], answers: Record<string, unknown>[] = [], logs: Logged[] = [];
  let closed = false;
  const channel: StopChannel = { id: 1, closed: () => closed, agreed: () => true, executionGeneration: async () => 1,
    request: async (action, body) => {
      if (action !== 'job_lookup') return null;
      asked.push(String(body.job_id));
      if (body.job_id === oldId) { first.open(); await bounded(allow.promise, 3000, 'G=1 조회'); return { ...body, status: { state: 'confirmed', result: { outcome: 'refused' } } }; }
      return { ...body, status: { state: 'pending' } };
    },
    answer: (_action, body) => { answers.push(body as Record<string, unknown>); } };
  const f = peer(b, b.db, channel, logs);
  try {
    const asked1 = f.stopRecordLookup(ASK_1);
    await bounded(first.promise, 2000, 'G=1 대조 시작');
    await seedReleaseCommit(b.db, 2);
    const newId = (await readLinkJobs(b.db, 2))!.find(j => j.action === 'release_commit')!.jobId;
    const asked2 = f.stopRecordLookup(ASK_2);
    allow.open();
    await waitFor(() => asked.includes(newId), 2000);
    await bounded(Promise.all([asked1, asked2]), 2000, '보류로 끝남');
    await bounded(f.stopRecordLookup(ASK_3), 2000, '셋째 물음');
    assert.deepEqual(answers, []);
    assert.ok(logs.some(l => l.event === 'olive_link_stop_record_retarget' && l.fields.generation === 2));
    assert.deepEqual(logs.filter(l => l.event === 'olive_link_stop_record_withheld').map(l => l.fields.reason), ['release_unsettled', 'release_unsettled']);
  } finally { allow.open(); closed = true; }
});

onBoth('재대조 대상 재확인: 같은 세대에서 관리자 재시도로 시도 2가 열리면, 시도 1의 거절로 정지 답을 내지 않고 시도 2의 확정을 대조한다', async b => {
  await seedReleaseCommit(b.db, 1);
  const oldId = (await readLinkJobs(b.db, 1))!.find(j => j.action === 'release_commit')!.jobId;
  const first = newGate(), allow = newGate();
  const asked: string[] = [], answers: Record<string, unknown>[] = [], logs: Logged[] = [];
  let closed = false;
  const channel: StopChannel = { id: 1, closed: () => closed, agreed: () => true, executionGeneration: async () => 1,
    request: async (action, body) => {
      if (action !== 'job_lookup') return null;
      asked.push(String(body.job_id));
      if (body.job_id === oldId) { first.open(); await bounded(allow.promise, 3000, '시도 1 조회'); return { ...body, status: { state: 'confirmed', result: { outcome: 'refused' } } }; }
      return { ...body, status: { state: 'pending' } };
    },
    answer: (_action, body) => { answers.push(body as Record<string, unknown>); } };
  const f = peer(b, b.db, channel, logs);
  try {
    const asked1 = f.stopRecordLookup(ASK_1);
    await bounded(first.promise, 2000, '시도 1 대조 시작');
    await insertLinkJob(b.db, { action: 'release_prepare', stopGeneration: 1, attempt: 2, executionGeneration: null, createdBy: 'cli' }, 1);
    await b.db.query("UPDATE front_link_jobs SET state='confirmed', outcome='prepared', prepared_execution_generation=2, settled_at=1, last_expires_at=2"
      + " WHERE stop_generation=1 AND action='release_prepare' AND attempt=2");
    await insertLinkJob(b.db, { action: 'release_commit', stopGeneration: 1, attempt: 2, executionGeneration: 2, createdBy: 'olive_link' }, 1);
    const retryId = (await readLinkJobs(b.db, 1))!.find(j => j.action === 'release_commit' && j.attempt === 2)!.jobId;
    allow.open();
    await waitFor(() => asked.includes(retryId), 2000);
    await bounded(asked1, 2000, '보류로 끝남');
    assert.deepEqual(answers, []);
    assert.ok(logs.some(l => l.event === 'olive_link_stop_record_retarget' && l.fields.generation === 1 && l.fields.attempt === 2));
  } finally { allow.open(); closed = true; }
});

onBoth('잠금 보유 총시한: 원장 잠금 안 작업 표 읽기의 결과가 늦게 오면 총시한에 그 트랜잭션을 버려 다른 세션이 잠금을 얻고, 늦게 온 읽기는 답을 싣지 않는다', async b => {
  // 풀기 준비만 있고 확정 작업이 없는 원장: 작업 표 읽기 뒤 바로 정지 답을 만드는 길이다.
  for (const phase of ['stop_prepared', 'stopped', 'release_prepared']) {
    await b.db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,$1,'cli',1)", [phase]);
  }
  await insertLinkJob(b.db, { action: 'release_prepare', stopGeneration: 1, attempt: 1, executionGeneration: null, createdBy: 'cli' }, 1);
  const hold = newGate(), reached = newGate();
  let once = true;
  const db = b.hooked(async (sql, _params, run, inTx) => {
    const value = await run();
    if (once && inTx && sql.includes('FROM front_link_jobs WHERE stop_generation')) { once = false; reached.open(); await bounded(hold.promise, 8000, '붙든 읽기'); }
    return value;
  }, 'f8-held-read');
  const side = scriptedChannel(1, { commit: 'unknown', execution: 1 });
  const logs: Logged[] = [];
  const HOLD_MS = 800;
  const f = peer(b, db, side.channel, logs, { lockHoldMs: HOLD_MS });
  const started = performance.now();
  const pending = f.stopRecordLookup(ASK_1);
  try {
    await bounded(reached.promise, 2000, '작업 표 읽기');
    await bounded(pending, HOLD_MS + 1200, '총시한에 돌아옴');
    const returned = Math.round(performance.now() - started);
    let probe = 'skipped';
    let holders: unknown[] = [];
    if (b.kind === 'pg') {
      // 별도 세션이 같은 잠금을 얻는다(lock_timeout 1초). 붙든 읽기는 아직 풀지 않았다.
      probe = await new Postgres(b.control!).transaction(tx => tx.query('LOCK TABLE front_stop_ledger IN SHARE ROW EXCLUSIVE MODE')).then(() => 'ok', (e: { code?: string }) => e.code ?? 'error');
      holders = (await b.control!.query("SELECT a.state, l.mode FROM pg_locks l JOIN pg_stat_activity a USING(pid) WHERE a.application_name='f8-held-read' AND l.relation='front_stop_ledger'::regclass")).rows;
    }
    hold.open();
    await settle(150);
    console.log('LOCK-HOLD', b.kind, JSON.stringify({ returned, probe, holders, answers: side.answers.length }));
    assert.ok(returned >= HOLD_MS - 50 && returned < HOLD_MS + 1200, String(returned));
    if (b.kind === 'pg') { assert.equal(probe, 'ok'); assert.deepEqual(holders, []); }
    assert.deepEqual(side.answers, []);
    assert.ok(logs.some(l => l.event === 'olive_link_ledger_lock_expired'));
  } finally { hold.open(); side.close(); await pending.catch(() => {}); }
});

onBoth('잠금 보유 총시한(서버 시한만): 봇이 그 DB 연결을 버리지 못해도 트랜잭션 안 SET LOCAL 시한으로 서버가 세션을 끝내 잠금을 놓는다', async b => {
  // 풀기 준비만 있고 확정 작업이 없는 원장: 작업 표 읽기 뒤 바로 정지 답을 만드는 길이다.
  for (const phase of ['stop_prepared', 'stopped', 'release_prepared']) {
    await b.db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,$1,'cli',1)", [phase]);
  }
  await insertLinkJob(b.db, { action: 'release_prepare', stopGeneration: 1, attempt: 1, executionGeneration: null, createdBy: 'cli' }, 1);
  const hold = newGate(), reached = newGate();
  let once = true;
  const db = b.hooked(async (sql, _params, run, inTx) => {
    const value = await run();
    if (once && inTx && sql.includes('FROM front_link_jobs WHERE stop_generation')) { once = false; reached.open(); await bounded(hold.promise, 8000, '붙든 읽기'); }
    return value;
  }, 'f8-held-read', true);
  const side = scriptedChannel(1, { commit: 'unknown', execution: 1 });
  const logs: Logged[] = [];
  const HOLD_MS = 800;
  const f = peer(b, db, side.channel, logs, { lockHoldMs: HOLD_MS });
  const started = performance.now();
  const pending = f.stopRecordLookup(ASK_1);
  try {
    await bounded(reached.promise, 2000, '작업 표 읽기');
    await bounded(pending, HOLD_MS + 1200, '총시한에 돌아옴');
    const returned = Math.round(performance.now() - started);
    let probe = 'skipped';
    let holders: unknown[] = [];
    if (b.kind === 'pg') {
      // 별도 세션이 같은 잠금을 얻는다(lock_timeout 1초). 붙든 읽기는 아직 풀지 않았다.
      probe = await new Postgres(b.control!).transaction(tx => tx.query('LOCK TABLE front_stop_ledger IN SHARE ROW EXCLUSIVE MODE')).then(() => 'ok', (e: { code?: string }) => e.code ?? 'error');
      holders = (await b.control!.query("SELECT a.state, l.mode FROM pg_locks l JOIN pg_stat_activity a USING(pid) WHERE a.application_name='f8-held-read' AND l.relation='front_stop_ledger'::regclass")).rows;
    }
    hold.open();
    await settle(150);
    console.log('LOCK-HOLD-SERVER', b.kind, JSON.stringify({ returned, probe, holders, answers: side.answers.length }));
    assert.ok(returned >= HOLD_MS - 50 && returned < HOLD_MS + 1200, String(returned));
    if (b.kind === 'pg') { assert.equal(probe, 'ok'); assert.deepEqual(holders, []); }
    assert.deepEqual(side.answers, []);
    assert.ok(logs.some(l => l.event === 'olive_link_ledger_lock_expired'));
  } finally { hold.open(); side.close(); await pending.catch(() => {}); }
}, true);

onBoth('답 기한: 받은 때부터 정지 기록 답 기한이 지난 물음은 원장을 읽은 뒤에도 답하지 않고, 다음 물음은 답한다', async b => {
  for (const phase of ['stop_prepared', 'stopped']) {
    await b.db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,$1,'cli',1)", [phase]);
  }
  const hold = newGate(), reached = newGate();
  let once = true;
  const db = b.hooked(async (sql, _params, run, inTx) => {
    const value = await run();
    if (once && inTx && sql.includes('FROM front_stop_ledger ORDER BY seq DESC')) { once = false; reached.open(); await bounded(hold.promise, 3000, '붙든 원장 읽기'); }
    return value;
  });
  const side = scriptedChannel(1, { commit: 'unknown', execution: 1 });
  const logs: Logged[] = [];
  const f = peer(b, db, side.channel, logs, { replyMs: 300 });
  const pending = f.stopRecordLookup(ASK_1);
  try {
    await bounded(reached.promise, 2000, '원장 읽기');
    await settle(450);
    hold.open();
    await bounded(pending, 2000, '첫 물음 끝');
    await f.stopRecordLookup(ASK_2);
    assert.deepEqual([recordsFor(side.answers, ASK_1), recordsFor(side.answers, ASK_2)], [[], [{ state: 'recorded', generation: 1, stopped: true }]]);
    assert.deepEqual(logs.filter(l => l.event === 'olive_link_stop_record_withheld').map(l => l.fields.reason), ['reply_expired']);
  } finally { hold.open(); side.close(); }
});

onBoth('수신 줄 분리: 끝난 정지 기록 트랜잭션의 반환이 봇에 늦게 와도 같은 TLS 연결의 다음 물음은 그 반환을 기다리지 않고 답을 받는다', async b => {
  for (const phase of ['stop_prepared', 'stopped']) {
    await b.db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,$1,'cli',1)", [phase]);
  }
  const reached = newGate(), hold = newGate();
  let arm = true;
  const lateDb: Database = { query: (sql, params) => b.db.query(sql, params),
    transaction: async (fn, deadline) => {
      const result = await b.db.transaction(fn, deadline);
      if (arm && result === 'answered') { arm = false; reached.open(); await bounded(hold.promise, 5000, '붙든 반환'); }
      return result;
    } };
  const h = await harness({ db: { db: lateDb, pg: undefined as never }, periods: { tickMs: 1000, requestTimeoutMs: 10_000 } });
  try {
    await waitFor(() => h.sup.sides.some(s => s.handshake === 'agreed'), 3000);
    const side = h.sup.sides.at(-1)!;
    const records = (id: string) => side.frames.filter(f => f.header.action === 'stop_record' && f.body.in_reply_to === id).length;
    const first = side.send('stop_record_lookup', {});
    await bounded(reached.promise, 3000, '첫 트랜잭션 반환');
    await waitFor(() => records(first) === 1, 1000);
    const second = side.send('stop_record_lookup', {});
    // 첫 반환은 아직 붙들려 있다. 줄이 그것을 기다리면 둘째 답이 오지 않는다.
    await waitFor(() => records(second) === 1, 2000);
    assert.equal(h.sup.sides.length, 1);
    hold.open();
  } finally { hold.open(); await h.link().stop(300); }
});

onBoth('송신 횟수: 마지막 표 잠금의 반환 시점에 연결을 닫은 재전달 셋은 실제 송신이 아니라 세지 않고, 넷째 연결이 실제로 실어 released까지 간다', async b => {
  await seedReleaseCommit(b.db, 1);
  await settleCommit(b.db, 1, 'released');
  const shared: StopCounts = newCounts(), logs: Logged[] = [], sent: number[] = [];
  for (let i = 1; i <= 4; i++) {
    const sup: ScriptedSupervisor = { commit: 'unknown', execution: 1, applies: i === 4 };
    const conn = scriptedChannel(i, sup, action => { if (action === 'release_commit') sent.push(i); });
    let arm = false, closedAtLock = false;
    const db = b.hooked(async (sql, _params, run) => {
      const value = await run();
      if (sql.startsWith('UPDATE front_link_jobs SET last_expires_at')) arm = true;
      if (arm && sql.startsWith('LOCK TABLE') && i <= 3) { arm = false; closedAtLock = true; conn.close(); }
      return value;
    }, `f8-send-${i}`);
    const f = peer(b, db, conn.channel, logs, { counts: shared });
    f.kick();
    await waitFor(() => closedAtLock || sent.includes(i), 3000);
    await settle(60);
    // 넷째 연결은 원장을 released로 적을 때까지 열어 둔다(그 연결이 받은 확인이 원장 올림의 근거다).
    if (i === 4) await waitFor(async () => (await ledgerPhase(b.db)) === 'released:1', 3000).catch(error => { console.log('P2-2 logs', JSON.stringify(logs)); throw error; });
    conn.close();
  }
  assert.deepEqual(sent, [4]);
  assert.deepEqual([...shared.redeliveries!.values()], [1]);
  assert.deepEqual(logs.filter(l => l.event === 'olive_link_release_redelivered').map(l => [l.fields.connection, l.fields.redeliveries]), [[4, 1]]);
  assert.equal(logs.filter(l => l.event === 'olive_link_release_redeliver_exhausted').length, 0);
});

onBoth('송신 횟수: 전송 포트가 쓰기 전에 거부한 재전달(동기 null)은 세지 않고, 제출한 송신만 센다', async b => {
  await seedReleaseCommit(b.db, 1);
  await settleCommit(b.db, 1, 'released');
  const shared: StopCounts = newCounts(), logs: Logged[] = [], submitted: number[] = [], refused: number[] = [];
  for (let i = 1; i <= 4; i++) {
    const sup: ScriptedSupervisor = { commit: 'unknown', execution: 1, applies: i === 4 };
    const conn = scriptedChannel(i, sup);
    // 실제 링크의 #request처럼: 쓰기 전에 거부하면 약속 대신 null을 동기로 돌려준다(앞 셋은 release_commit을 거부하고 연결을 닫는다).
    const channel: StopChannel = { ...conn.channel, request: (action, body, job, issuedAt) => {
      if (action === 'release_commit' && i <= 3) { refused.push(i); conn.close(); return null; }
      if (action === 'release_commit') submitted.push(i);
      return conn.channel.request(action, body, job, issuedAt);
    } };
    const f = peer(b, b.db, channel, logs, { counts: shared });
    f.kick();
    await waitFor(() => refused.includes(i) || submitted.includes(i), 3000);
    await settle(60);
    if (i === 4) await waitFor(async () => (await ledgerPhase(b.db)) === 'released:1', 3000).catch(error => { console.log('P2-2 logs', JSON.stringify(logs)); throw error; });
    conn.close();
  }
  assert.deepEqual([refused, submitted, [...shared.redeliveries!.values()]], [[1, 2, 3], [4], [1]]);
  assert.equal(logs.filter(l => l.event === 'olive_link_release_redeliver_exhausted').length, 0);
});

onBoth('Store 필수: 다른 세션이 원장 잠금과 미커밋 released 행을 쥔 동안 정지 기록 답은 그 잠금을 기다리고, 커밋 뒤 그 원장(released)으로 답한다', async b => {
  await seedReleaseCommit(b.db, 1);
  await settleCommit(b.db, 1, 'released');
  const writer = await b.control!.connect();
  const target = scriptedChannel(2, { commit: 'unknown', execution: 1 }), logs: Logged[] = [];
  const f = peer(b, b.db, target.channel, logs);
  try {
    await writer.query('BEGIN');
    await writer.query('LOCK TABLE front_stop_ledger IN SHARE ROW EXCLUSIVE MODE');
    await writer.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,'released','olive_link',1)");
    const pending = f.stopRecordLookup(ASK_1);
    await settle(300);
    const before = target.answers.length;
    await writer.query('COMMIT');
    await bounded(pending, 2000, '잠금 뒤 답');
    assert.deepEqual([before, recordsFor(target.answers, ASK_1)], [0, [{ state: 'recorded', generation: 1, stopped: false }]]);
  } finally { await writer.query('ROLLBACK').catch(() => {}); writer.release(); target.close(); }
}, true);

onBoth('늦은 lost: 닫힌 G=1 연결의 준비 조회가 G=2 경보 뒤에 늦게 돌아와도 최신 경보 상태를 바꾸지 못해, 경보는 G=2 한 번이다', async b => {
  await seedReleaseCommit(b.db, 1);
  const counts: StopCounts = newCounts(), logs: Logged[] = [], gate = newGate(), reached = newGate();
  let paused = false, arm = false, oldClosed = false, newClosed = false, clock = Date.now();
  const oldDb = b.hooked(async (sql, _params, run, inTx) => {
    const value = await run();
    if (arm && !paused && !inTx && sql.includes('FROM front_link_jobs WHERE stop_generation')) { paused = true; reached.open(); await bounded(gate.promise, 4000, '옛 읽기'); }
    return value;
  }, 'f8-old');
  const base = (id: number, closed: () => boolean): StopChannel => ({ id, closed, agreed: () => true, executionGeneration: async () => 1, answer: () => {},
    request: async (action, body) => {
      if (closed()) return 'lost';
      if (action === 'job_lookup') { if (id === 1 && body.action === 'release_commit') arm = true; return { ...body, status: { state: 'unknown' } }; }
      return null;
    } });
  const make = (channel: StopChannel, io: Database) => new StopFollower({ db: io, store: new Store(io, () => clock), now: () => clock, resendMinMs: 1, resendMaxMs: 1, counts,
    log: (event, fields = {}) => { logs.push({ event, fields }); } }, channel);
  const alerts = () => logs.filter(l => l.event === 'olive_link_release_prepare_unconfirmed');
  try {
    make(base(1, () => oldClosed), oldDb).kick();
    await bounded(reached.promise, 2000, '옛 준비 조회');
    oldClosed = true;
    await seedReleaseCommit(b.db, 2);
    const fresh = make(base(2, () => newClosed), b.db);
    for (let i = 0; i < 2; i++) { clock += 10_000; fresh.kick(); await waitFor(() => counts.prepareUnconfirmed?.misses === i + 1, 2000); await settle(20); }
    const before = { ...counts.prepareUnconfirmed };
    gate.open();
    await settle(100);
    const after = { ...counts.prepareUnconfirmed };
    assert.deepEqual(after, before);
    assert.deepEqual(alerts().map(l => l.fields.generation), [2]);
  } finally { gate.open(); oldClosed = true; newClosed = true; await settle(30); }
});

onBoth('COMMIT 직전 연결 확인: released를 INSERT한 뒤 COMMIT 앞의 마지막 시한 설정 응답을 기다리는 사이 연결이 닫히면 COMMIT을 내지 않고 되돌려, 원장은 release_prepared이고 새 연결은 지금 감독에 다시 묻는다', async b => {
  await seedReleaseCommit(b.db, 1);
  await settleCommit(b.db, 1, 'released');
  const hold = newGate(), reached = newGate();
  let inserted = false, held = false, commitSubmitted = false;
  const oldDb = b.hooked(async (sql, params, run, inTx) => {
    if (inTx && sql.startsWith('INSERT INTO front_stop_ledger') && params?.[1] === 'released') inserted = true;
    if (inTx && inserted && sql === 'COMMIT') commitSubmitted = true;
    if (inTx && inserted && !held && sql.startsWith('SET LOCAL statement_timeout')) {
      held = true;
      const value = await run();
      reached.open();
      await bounded(hold.promise, 3000, '마지막 시한 설정');
      return value;
    }
    return run();
  }, 'f9-old-commit');
  const old = answeringChannel(1, 'released');
  const fresh = scriptedChannel(2, { commit: 'refused', execution: 1 });
  const logs: Logged[] = [];
  const first = peer(b, oldDb, old.channel, logs);
  const next = peer(b, b.db, fresh.channel, logs);
  try {
    first.kick();
    await bounded(reached.promise, 3000, 'INSERT 뒤 COMMIT 앞');
    old.close();
    const pending = next.stopRecordLookup(ASK_2);
    // 새 연결의 판단은 옛 트랜잭션의 원장 표 잠금을 기다린다.
    await waitFor(async () => (await b.control!.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'LOCK TABLE front_stop_ledger%'")).rows.length === 1, 2000);
    hold.open();
    await bounded(pending, 3000, '옛 트랜잭션 뒤의 판단');
    await settle(60);
    assert.equal(commitSubmitted, false);
    assert.equal(await ledgerPhase(b.db), 'release_prepared:1');
    assert.deepEqual(logs.filter(l => l.event === 'olive_link_released').length, 0);
    assert.deepEqual(logs.filter(l => l.event === 'olive_link_release_unrecorded').map(l => [l.fields.connection, l.fields.reason]), [[1, 'connection_closed']]);
    // 지금 감독은 refused라 표의 released와 어긋난다: 묻고 보류한다.
    assert.deepEqual([fresh.requests, fresh.answers], [['job_lookup:release_commit'], []]);
  } finally { hold.open(); old.close(); fresh.close(); }
}, true);

test('대여 직후 시한: 풀에서 빌리는 사이 버림 기한이 다 갔으면 SQL을 하나도 보내지 않고 연결을 그대로 돌려준다', async () => {
  const sent: string[] = [];
  const released: (Error | undefined)[] = [];
  const client = { query: async (sql: string) => { sent.push(sql); return { rows: [] }; }, on: () => {}, removeListener: () => {},
    release: (error?: Error) => { released.push(error); } };
  let now = 0;
  const db = new Postgres({ connect: async () => { now = 1_000; return client; } } as unknown as pg.Pool);
  await assert.rejects(db.transaction(async () => 'value', { expiresAt: 1_000, now: () => now, discard: true }), /inbox_deadline/);
  assert.deepEqual([sent, released], [[], [undefined]]);
});

// 같은 기한을 두 타이머가 따로 잰다: 총시한(StopFollower)과 DB 연결 버림(Postgres.transaction). 어느 쪽이 먼저 끝나도 기록은 lock_expired
// 하나다. 순서는 대여 직후 단조 시계를 옮겨 정한다: 앞으로 옮기면 버림 기한이 그만큼 일찍, 뒤로 옮기면 늦게 온다(총시한 타이머는 실제 시간).
for (const [order, shift] of [['버림이 먼저', 400], ['총시한이 먼저', -400]] as const) {
  onBoth(`대여 직후 시한(${order}): BEGIN의 응답이 봇에 오지 않아도 총시한에 그 DB 연결을 버려, 한 칸짜리 풀의 다음 대여가 성공하고 기록은 lock_expired 하나다`, async b => {
    const name = (await b.control!.query<{ n: string }>('SELECT current_database() AS n')).rows[0]!.n;
    const pool = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: name, application_name: 'f9-begin', max: 1, connectionTimeoutMillis: 400 });
    pool.on('error', () => {});
    const reached = newGate(), dropped = newGate();
    type Paused = { pause(): void; resume(): void };
    let stream: Paused | undefined;
    let skew = 0, started = 0, droppedAt = -1;
    const db = new Postgres({
      query: (sql: string, params?: unknown[]) => pool.query(sql, params),
      connect: async () => {
        const client = await pool.connect();
        if (skew === 0) skew = shift;
        return { on: (...args: Parameters<typeof client.on>) => client.on(...args), removeListener: (...args: Parameters<typeof client.removeListener>) => client.removeListener(...args),
          end: (closed: () => void) => client.end(closed), connection: client.connection,
          release: (error?: Error) => {
            if (error) { droppedAt = Math.round(performance.now() - started); dropped.open(); }
            client.release(error);
          },
          query: (sql: string, params?: unknown[]) => {
            if (sql === 'BEGIN' && !stream) {
              // 서버는 BEGIN에 답했지만 봇이 그 응답을 읽지 못한다(드라이버 소켓의 읽기만 멈춤).
              stream = (client as unknown as { connection: { stream: Paused } }).connection.stream;
              stream.pause();
              const value = client.query(sql, params);
              reached.open();
              return value;
            }
            return client.query(sql, params);
          } };
      },
    } as unknown as pg.Pool);
    const side = scriptedChannel(1, { commit: 'unknown', execution: 1 });
    const logs: Logged[] = [];
    const HOLD_MS = 800;
    const f = peer(b, db, side.channel, logs, { lockHoldMs: HOLD_MS, monotonic: () => performance.now() + skew });
    try {
      started = performance.now();
      const pending = f.stopRecordLookup(ASK_1);
      await bounded(reached.promise, 2000, 'BEGIN 제출');
      await bounded(pending, HOLD_MS + 1200, '총시한에 돌아옴');
      const returned = Math.round(performance.now() - started);
      await bounded(dropped.promise, HOLD_MS + 1200, 'DB 연결 버림');
      const probe = await pool.query('SELECT 1').then(() => 'ok', (error: Error) => error.message);
      console.log('EARLY-BEGIN', order, JSON.stringify({ returned, droppedAt, probe, total: pool.totalCount }));
      // 순서가 실제로 강제됐는지 본다. 버림이 먼저면 총시한 전에 버려 그 실패로 돌아오고, 총시한이 먼저면 버리기 전에 돌아온다.
      if (shift > 0) assert.ok(droppedAt < HOLD_MS - 200 && returned < HOLD_MS - 100, JSON.stringify({ returned, droppedAt }));
      else assert.ok(returned >= HOLD_MS - 50 && returned < droppedAt, JSON.stringify({ returned, droppedAt }));
      assert.equal(probe, 'ok');
      assert.deepEqual(side.answers, []);
      assert.deepEqual(logs.filter(l => l.event.startsWith('olive_link_ledger_lock_')).map(l => l.event), ['olive_link_ledger_lock_expired']);
      assert.deepEqual(logs.filter(l => l.event === 'olive_link_stop_record_withheld').map(l => l.fields.reason), ['ledger_unreadable']);
    } finally {
      stream?.resume();
      side.close();
      await bounded(pool.end(), 3000, 'pool end').catch(() => {});
    }
  }, true);
}

onBoth('기한 전 DB 실패: 원장 잠금 트랜잭션이 총시한 전에 DB 오류로 끝나면 lock_failed 하나만 남고 lock_expired는 남지 않는다', async b => {
  const db = b.hooked(async (sql, _params, run, inTx) => {
    if (inTx && sql.startsWith('LOCK TABLE front_stop_ledger')) throw new Error('connection_reset');
    return run();
  }, 'f9-db-failure');
  const side = scriptedChannel(1, { commit: 'unknown', execution: 1 });
  const logs: Logged[] = [];
  const HOLD_MS = 800;
  const f = peer(b, db, side.channel, logs, { lockHoldMs: HOLD_MS });
  try {
    const started = performance.now();
    await bounded(f.stopRecordLookup(ASK_1), HOLD_MS + 1200, '실패로 돌아옴');
    const returned = Math.round(performance.now() - started);
    // 기한 전에 돌아왔다: 총시한과 경쟁하지 않는 실패다.
    assert.ok(returned < HOLD_MS - 200, String(returned));
    assert.deepEqual(side.answers, []);
    assert.deepEqual(logs.filter(l => l.event.startsWith('olive_link_ledger_lock_')).map(l => [l.event, l.fields.error]),
      [['olive_link_ledger_lock_failed', 'Error']]);
    assert.deepEqual(logs.filter(l => l.event === 'olive_link_stop_record_withheld').map(l => l.fields.reason), ['ledger_unreadable']);
  } finally { side.close(); }
});

onBoth('받은 시각 기한: 한꺼번에 받은 정지 기록 물음은 받기 줄과 검증에서 기다린 시간도 답 기한에 들어가, 받은 때부터 기한이 지난 물음에는 답하지 않는다', async b => {
  // 기한은 시험이 움직이는 단조 시계로 잰다. 검증 문맥의 원장 읽기(트랜잭션 밖) 하나가 끝날 때마다 300ms가 흐른 것으로 치고, 실제 스케줄링
  // 지연은 판정에 들어가지 않는다. 시계는 앞 물음의 답이나 보류가 나간 뒤에 민다: 앞 물음의 판정이 다음 검증의 시계 이동과 겹치지 않는다.
  let mono = 0, slow = false, reads = 0;
  let decided = () => 0;
  const outer: Database = {
    query: (async (sql: string, params?: unknown[]) => {
      const value = await b.db.query(sql, params);
      if (slow && sql.includes('FROM front_stop_ledger ORDER BY seq DESC')) {
        const before = reads++;
        await waitFor(() => decided() >= before, 3000);
        mono += 300;
      }
      return value;
    }) as Database['query'],
    transaction: (fn, deadline) => b.db.transaction(fn, deadline),
  };
  const h = await harness({ db: { db: outer, pg: undefined as never }, periods: { tickMs: 1000, requestTimeoutMs: 10_000, stopRecordReplyMs: 750 },
    monotonic: () => mono });
  try {
    // 링크가 인사 답의 검증(원장 읽기)까지 마친 뒤에 늦춘다: 감독 쪽 인사 상태는 답을 보낼 때 바뀌어 그보다 이르다.
    await waitFor(() => h.link().state() === 'agreed', 3000);
    // 인사 뒤 실행 세대 조회의 답도 받기 줄의 원장 읽기를 한 번 거친다. 그 답을 받아 적은 뒤에 늦춘다(시계 이동에 섞이지 않게).
    for (let i = 0; i < 300 && !(await b.db.query<{ n: number }>('SELECT count(*)::int AS n FROM front_execution_generation')).rows[0]!.n; i++) await new Promise(resolve => setTimeout(resolve, 10));
    const side = h.sup.sides.at(-1)!;
    const withheld = () => h.logs.filter(l => l.event === 'olive_link_stop_record_withheld');
    const answered = (id: string) => side.frames.filter(f => f.header.action === 'stop_record' && f.body.in_reply_to === id).length;
    decided = () => withheld().length + side.frames.filter(f => f.header.action === 'stop_record').length;
    assert.equal(decided(), 0);
    slow = true;
    side.socket.cork();
    const ids = [0, 1, 2, 3].map(() => side.send('stop_record_lookup', {}));
    side.socket.uncork();
    await waitFor(() => decided() === 4, 6000);
    // 네 물음 모두 시계 0에 받았다. 검증은 300·600·900·1200에 끝난다: 앞의 둘은 기한(750) 안이라 답하고, 뒤의 둘은 받은 때부터 기한이 지나 답하지 않는다.
    assert.deepEqual(ids.map(answered), [1, 1, 0, 0]);
    assert.deepEqual(withheld().map(l => l.fields.reason), ['reply_expired', 'reply_expired']);
    assert.equal(mono, 1200);
  } finally { slow = false; await h.link().stop(300); }
});

onBoth('대상별 보류: G=1 작업 조회가 pending인 사이 G=2 원장에서 들어온 물음은 G=1의 보류에 묶이지 않고 G=2 작업을 대조해 답한다', async b => {
  await seedReleaseCommit(b.db, 1);
  const oldId = (await readLinkJobs(b.db, 1))!.find(j => j.action === 'release_commit')!.jobId;
  const gate = newGate(), reached = newGate();
  const calls: string[] = [], answers: Record<string, unknown>[] = [], logs: Logged[] = [];
  let closed = false, joined = false;
  const channel: StopChannel = { id: 1, closed: () => closed, agreed: () => true, executionGeneration: async () => 1,
    request: async (action, body) => {
      if (action !== 'job_lookup') return null;
      calls.push(String(body.job_id));
      if (body.job_id === oldId) { reached.open(); await bounded(gate.promise, 3000, 'G=1 조회'); return { ...body, status: { state: 'pending' } }; }
      return { ...body, status: { state: 'confirmed', result: { outcome: 'refused' } } };
    },
    answer: (_action, body) => { answers.push(body as Record<string, unknown>); } };
  // 둘째 물음이 원장 잠금 안에서 G=2 작업 표를 읽은 것을 본다(그 판단으로 대상이 정해진다).
  const db = b.hooked(async (sql, params, run, inTx) => {
    const value = await run();
    if (inTx && sql.includes('FROM front_link_jobs WHERE stop_generation') && Number(params?.[0]) === 2) joined = true;
    return value;
  }, 'f9-targets');
  const f = peer(b, db, channel, logs);
  try {
    const asked1 = f.stopRecordLookup(ASK_1);
    await bounded(reached.promise, 2000, 'G=1 대조 시작');
    await seedReleaseCommit(b.db, 2);
    const newId = (await readLinkJobs(b.db, 2))!.find(j => j.action === 'release_commit')!.jobId;
    const asked2 = f.stopRecordLookup(ASK_2);
    await waitFor(() => joined, 2000);
    await settle(80);
    gate.open();
    await bounded(Promise.all([asked1, asked2]), 3000, '두 물음 끝');
    assert.deepEqual([recordsFor(answers, ASK_1), recordsFor(answers, ASK_2)], [[], [{ state: 'recorded', generation: 2, stopped: true }]]);
    assert.deepEqual(calls, [oldId, newId]);
    assert.deepEqual(logs.filter(l => l.event === 'olive_link_stop_record_withheld').map(l => l.fields.reason), ['release_unsettled']);
  } finally { gate.open(); closed = true; }
});

onBoth('물음 추적: 재대조로 넘어간 정지 기록 물음은 감독의 답을 작업 표에 적기를 마칠 때까지 링크의 멈춤 기다림에 남는다', async b => {
  await seedReleaseCommit(b.db, 1);
  const commit = (await readLinkJobs(b.db, 1))!.find(j => j.action === 'release_commit')!;
  const hold = newGate();
  let held = 0;
  const outer: Database = {
    query: (async (sql: string, params?: unknown[]) => {
      if (sql.startsWith("UPDATE front_link_jobs SET state = 'confirmed'")) { held++; await bounded(hold.promise, 3000, '붙든 작업 표 쓰기'); }
      return b.db.query(sql, params);
    }) as Database['query'],
    transaction: (fn, deadline) => b.db.transaction(fn, deadline),
  };
  const h = await harness({ db: { db: outer, pg: undefined as never }, periods: { tickMs: 1000, requestTimeoutMs: 10_000 } });
  // 첫 소켓 이벤트보다 먼저 정해진다: 감독은 그 확정을 refused로 기록했다.
  h.sup.model.book.set(commit.jobId, { action: 'release_commit', digest: commit.requestDigest, result: { outcome: 'refused' } });
  try {
    await waitFor(() => h.sup.sides.some(s => s.handshake === 'agreed') && held === 1, 3000);
    h.sup.sides.at(-1)!.send('stop_record_lookup', {});
    // 따라잡기의 쓰기 하나와 물음의 재대조 쓰기 하나가 붙들려 있다.
    await waitFor(() => held === 2, 3000);
    const started = performance.now();
    const stopping = h.link().stop(2000);
    await settle(150);
    const during = (await readLinkJobs(b.db, 1))!.find(j => j.action === 'release_commit')!.state;
    hold.open();
    await stopping;
    const elapsed = Math.round(performance.now() - started);
    const stored = (await readLinkJobs(b.db, 1))!.find(j => j.action === 'release_commit')!;
    assert.ok(elapsed >= 140 && elapsed < 2000, String(elapsed));
    assert.deepEqual([during, stored.state, stored.outcome], ['open', 'confirmed', 'refused']);
  } finally { hold.open(); await h.link().stop(300); }
});

onBoth('물음 추적(상대가 먼저 닫음): 감독이 먼저 연결을 닫아도 그 연결에서 시작한 작업 표 쓰기는 링크의 멈춤 기다림에 남는다', async b => {
  await seedReleaseCommit(b.db, 1);
  const commit = (await readLinkJobs(b.db, 1))!.find(j => j.action === 'release_commit')!;
  const hold = newGate();
  let held = 0;
  const outer: Database = {
    query: (async (sql: string, params?: unknown[]) => {
      if (sql.startsWith("UPDATE front_link_jobs SET state = 'confirmed'")) { held++; await bounded(hold.promise, 3000, '붙든 작업 표 쓰기'); }
      return b.db.query(sql, params);
    }) as Database['query'],
    transaction: (fn, deadline) => b.db.transaction(fn, deadline),
  };
  // 닫힌 뒤 다시 붙지 않게 재연결 간격을 길게 둔다: 멈출 때 남은 작업은 닫힌 연결의 것뿐이다.
  const h = await harness({ db: { db: outer, pg: undefined as never },
    periods: { tickMs: 1000, requestTimeoutMs: 10_000, reconnectMinMs: 10_000, reconnectMaxMs: 10_000 } });
  h.sup.model.book.set(commit.jobId, { action: 'release_commit', digest: commit.requestDigest, result: { outcome: 'refused' } });
  try {
    await waitFor(() => h.sup.sides.some(s => s.handshake === 'agreed') && held === 1, 3000);
    const side = h.sup.sides.at(-1)!;
    side.send('stop_record_lookup', {});
    await waitFor(() => held === 2, 3000);
    side.socket.end();
    await waitFor(() => h.logs.some(l => l.event === 'olive_link_closed'), 2000);
    assert.equal(h.link().state(), 'waiting');
    const started = performance.now();
    let returned = false;
    const stopping = h.link().stop(2000).then(() => { returned = true; });
    await settle(150);
    const during = (await readLinkJobs(b.db, 1))!.find(j => j.action === 'release_commit')!.state;
    assert.equal(returned, false);
    hold.open();
    await stopping;
    const elapsed = Math.round(performance.now() - started);
    const stored = (await readLinkJobs(b.db, 1))!.find(j => j.action === 'release_commit')!;
    assert.ok(elapsed >= 140 && elapsed < 2000, String(elapsed));
    assert.deepEqual([during, stored.state, stored.outcome], ['open', 'confirmed', 'refused']);
  } finally { hold.open(); await h.link().stop(300); }
});

// 서버만 내는 두 실패(문장 시한, 다른 세션의 행 잠금을 기다리다 잠금 시한)로 G=1 확정 쓰기를 끝낸다. 운영 풀의 문장 시한은 10초지만 같은 갈래라
// 시험은 짧게 둔다.
for (const [code, limit] of [['57014', 'statement_timeout'], ['55P03', 'lock_timeout']] as const) {
  onBoth(`대상별 예외(${code}): G=1 확정 쓰기가 ${limit}로 실패해도 이미 합류한 G=2 물음은 버리지 않고 자기 기한 안에 G=2 작업을 대조해 답한다`, async b => {
    const control = b.control!;
    await seedReleaseCommit(b.db, 1);
    const jobOf = async (generation: number) => (await readLinkJobs(b.db, generation))!.find(j => j.action === 'release_commit')!.jobId;
    const oldId = await jobOf(1);
    const blocker = await control.connect(), writer = await control.connect();
    const calls: string[] = [], answers: Record<string, unknown>[] = [], logs: Logged[] = [];
    let failed: string | null = null, closed = false, joined = false;
    const observed = b.hooked(async (sql, params, run, inTx) => {
      const value = await run();
      if (inTx && sql.includes('FROM front_link_jobs WHERE stop_generation') && Number(params?.[0]) === 2) joined = true;
      return value;
    }, 'f10-targets');
    // G=1 작업의 확정 쓰기만 시한을 둔 별도 세션으로 낸다.
    const io: Database = {
      query: (async (sql: string, params?: unknown[]) => {
        if (sql.startsWith("UPDATE front_link_jobs SET state = 'confirmed'") && params?.[0] === oldId) {
          try { return await writer.query(sql, params); } catch (error) { failed = (error as { code?: string }).code ?? 'unknown'; throw error; }
        }
        return b.db.query(sql, params);
      }) as Database['query'],
      transaction: (fn, deadline) => observed.transaction(fn, deadline),
    };
    const channel: StopChannel = { id: 1, closed: () => closed, agreed: () => true, executionGeneration: async () => 1,
      request: async (action, body) => {
        if (action !== 'job_lookup') return null;
        calls.push(String(body.job_id));
        return { ...body, status: { state: 'confirmed', result: { outcome: 'refused' } } };
      },
      answer: (_action, body) => { answers.push(body as Record<string, unknown>); } };
    const f = peer(b, io, channel, logs);
    try {
      await writer.query(`SET ${limit} = '1500ms'`);
      await blocker.query('BEGIN');
      await blocker.query('SELECT job_id FROM front_link_jobs WHERE job_id = $1 FOR UPDATE', [oldId]);
      const writerPid = (writer as unknown as { processID: number }).processID;
      const asked1 = f.stopRecordLookup(ASK_1);
      await waitFor(async () => (await control.query<{ b: boolean }>('SELECT cardinality(pg_blocking_pids($1)) > 0 AS b', [writerPid])).rows[0]!.b, 2000);
      await seedReleaseCommit(b.db, 2);
      const newId = await jobOf(2);
      const asked2 = f.stopRecordLookup(ASK_2);
      await waitFor(() => joined, 1000);
      assert.equal(failed, null);
      await bounded(Promise.all([asked1, asked2]), 5000, '두 물음 끝');
      assert.equal(failed, code);
      assert.deepEqual([recordsFor(answers, ASK_1), recordsFor(answers, ASK_2)], [[], [{ state: 'recorded', generation: 2, stopped: true }]]);
      assert.deepEqual(calls, [oldId, newId]);
      assert.deepEqual(logs.filter(l => l.event === 'olive_link_stop_record_withheld').map(l => l.fields.reason), ['reconcile_failed']);
    } finally {
      closed = true;
      await blocker.query('ROLLBACK').catch(() => {});
      blocker.release();
      writer.release();
    }
  }, true);
}

// 실패한 답 트랜잭션이 판정하려던 물음만 보류된다. BEGIN의 응답만 붙들어(서버는 BEGIN을 마치고 잠금 없이 기다린다) 봇 쪽 총시한으로
// G=1의 마지막 답 트랜잭션을 끝내고, 그 사이 G=2 원장에서 합류한 물음이 자기 대상으로 대조해 답을 받는지 본다.
onBoth('답 트랜잭션 실패: G=1 마지막 답 트랜잭션의 BEGIN 응답이 늦어 총시한으로 끝나도, 그 사이 합류한 G=2 첫 물음은 버리지 않고 G=2 작업을 대조해 한 번 답한다', async b => {
  await seedReleaseCommit(b.db, 1);
  const jobOf = async (generation: number) => (await readLinkJobs(b.db, generation))!.find(j => j.action === 'release_commit')!.jobId;
  const oldId = await jobOf(1);
  const reached = newGate(), release = newGate();
  const calls: string[] = [], answers: Record<string, unknown>[] = [], logs: Logged[] = [];
  let updated = false, paused = false, joined = false, closed = false;
  const db = b.hooked(async (sql, params, run, inTx) => {
    if (inTx && sql === 'BEGIN' && updated && !paused) {
      paused = true;
      const value = await run();
      reached.open();
      await bounded(release.promise, 6000, '붙든 BEGIN 응답');
      return value;
    }
    const value = await run();
    if (!inTx && sql.startsWith("UPDATE front_link_jobs SET state = 'confirmed'") && params?.[0] === oldId) updated = true;
    if (inTx && sql.includes('FROM front_link_jobs WHERE stop_generation') && Number(params?.[0]) === 2) joined = true;
    return value;
  }, 'f11-answer-tx');
  const channel: StopChannel = { id: 1, closed: () => closed, agreed: () => true, executionGeneration: async () => 1,
    request: async (action, body) => {
      if (action !== 'job_lookup') return null;
      calls.push(String(body.job_id));
      return { ...body, status: { state: 'confirmed', result: { outcome: 'refused' } } };
    },
    answer: (_action, body) => { answers.push(body as Record<string, unknown>); } };
  const f = peer(b, db, channel, logs, { lockHoldMs: 1500 });
  try {
    const asked1 = f.stopRecordLookup(ASK_1);
    await bounded(reached.promise, 3000, 'G=1 답 트랜잭션의 BEGIN');
    await seedReleaseCommit(b.db, 2);
    const newId = await jobOf(2);
    const asked2 = f.stopRecordLookup(ASK_2);
    await waitFor(() => joined, 1000);
    await bounded(Promise.all([asked1, asked2]), 5000, '두 물음 끝');
    assert.deepEqual([recordsFor(answers, ASK_1), recordsFor(answers, ASK_2)], [[], [{ state: 'recorded', generation: 2, stopped: true }]]);
    assert.deepEqual(calls, [oldId, newId]);
    assert.ok(logs.some(l => l.event === 'olive_link_ledger_lock_expired'));
    assert.deepEqual(logs.filter(l => l.event === 'olive_link_stop_record_withheld').map(l => l.fields.reason), ['ledger_unreadable']);
  } finally { release.open(); closed = true; }
}, true);

// 감독이 먼저 닫은 연결의 두 작업을 실제 PostgreSQL 잠금 하나씩으로 붙든다. 멈춤은 붙든 작업이 끝날 때까지 기다리고, 그 잠금만 풀면 반환한다.
const drainPeriods: Partial<LinkPeriods> = { tickMs: 60_000, requestTimeoutMs: 10_000, reconnectMinMs: 10_000, reconnectMaxMs: 10_000 };
onBoth('멈춤 기다림(따라잡기): 인사 직후 따라잡기가 받은 job_status의 확정 쓰기가 다른 세션의 행 잠금을 기다리는 사이 감독이 닫아도, stop은 그 쓰기가 끝날 때 반환한다', async b => {
  const control = b.control!;
  await seedReleaseCommit(b.db, 1);
  const commit = (await readLinkJobs(b.db, 1))!.find(j => j.action === 'release_commit')!;
  const blocker = await control.connect();
  const db = b.hooked(passThrough, 'f11-drive');
  const waiting = async () => (await control.query("SELECT 1 FROM pg_stat_activity WHERE application_name = 'f11-drive' AND cardinality(pg_blocking_pids(pid)) > 0")).rowCount;
  let h: Awaited<ReturnType<typeof harness>> | undefined;
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT job_id FROM front_link_jobs WHERE job_id = $1 FOR UPDATE', [commit.jobId]);
    h = await harness({ db: { db, pg: undefined as never }, periods: drainPeriods });
    h.sup.model.book.set(commit.jobId, { action: 'release_commit', digest: commit.requestDigest, result: { outcome: 'refused' } });
    await waitFor(async () => (await waiting()) === 1, 3000);
    const side = h.sup.sides.at(-1)!;
    side.socket.end();
    await waitFor(() => h!.link().state() === 'waiting', 2000);
    const started = performance.now();
    let returned = false;
    const stopping = h.link().stop(1000).then(() => { returned = true; });
    await settle(150);
    const during = { returned, waiting: await waiting(), state: (await readLinkJobs(b.db, 1))!.find(j => j.action === 'release_commit')!.state };
    await blocker.query('ROLLBACK');
    await stopping;
    const elapsed = Math.round(performance.now() - started);
    const stored = (await readLinkJobs(b.db, 1))!.find(j => j.action === 'release_commit')!;
    assert.deepEqual(during, { returned: false, waiting: 1, state: 'open' });
    assert.ok(elapsed >= 140 && elapsed < 1000, String(elapsed));
    assert.deepEqual([stored.state, stored.outcome], ['confirmed', 'refused']);
  } finally {
    await blocker.query('ROLLBACK').catch(() => {});
    blocker.release();
    await h?.link().stop(300);
  }
}, true);

onBoth('멈춤 기다림(재대조): 재대조가 답을 보낸 뒤 그 트랜잭션이 COMMIT 전에 원장 잠금을 쥔 사이 감독이 닫아도, stop은 그 트랜잭션이 끝날 때 반환한다', async b => {
  const control = b.control!;
  const reached = newGate(), release = newGate();
  let updated = false, sawJobs = false, paused = false, pid = 0;
  const db = b.hooked(async (sql, params, run, inTx) => {
    if (inTx && sawJobs && !paused && sql.startsWith('SET LOCAL statement_timeout')) {
      // 답을 보낸 뒤 COMMIT 직전의 시한 설정이다. 서버는 이것을 마치고 원장 잠금을 쥔 채 다음 명령을 기다린다.
      paused = true;
      const value = await run();
      const holder = await control.query<{ pid: number }>("SELECT l.pid FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid"
        + " WHERE a.application_name = 'f11-final' AND l.relation = 'front_stop_ledger'::regclass AND l.mode = 'ShareRowExclusiveLock' AND l.granted");
      pid = holder.rows[0]?.pid ?? 0;
      reached.open();
      await bounded(release.promise, 4000, '붙든 COMMIT 전 설정');
      return value;
    }
    const value = await run();
    if (!inTx && sql.startsWith("UPDATE front_link_jobs SET state = 'confirmed'")) updated = true;
    if (inTx && updated && sql.includes('FROM front_link_jobs WHERE stop_generation')) sawJobs = true;
    return value;
  }, 'f11-final');
  const h = await harness({ db: { db, pg: undefined as never }, periods: drainPeriods });
  try {
    await waitFor(() => h.link().state() === 'agreed', 3000);
    await settle(100);
    await seedReleaseCommit(b.db, 1);
    const commit = (await readLinkJobs(b.db, 1))!.find(j => j.action === 'release_commit')!;
    h.sup.model.book.set(commit.jobId, { action: 'release_commit', digest: commit.requestDigest, result: { outcome: 'refused' } });
    const side = h.sup.sides.at(-1)!;
    const ask = side.send('stop_record_lookup', {});
    await bounded(reached.promise, 3000, 'COMMIT 전 설정');
    await waitFor(() => side.frames.some(f => f.header.action === 'stop_record' && f.body.in_reply_to === ask), 2000);
    side.socket.end();
    await waitFor(() => h.link().state() === 'waiting', 2000);
    const started = performance.now();
    let returned = false;
    const stopping = h.link().stop(1000).then(() => { returned = true; });
    await settle(150);
    const probe = await b.db.transaction(tx => tx.query('LOCK TABLE front_stop_ledger IN SHARE ROW EXCLUSIVE MODE NOWAIT')).then(() => 'ok', (error: { code?: string }) => error.code);
    const during = { returned, held: pid > 0, probe };
    release.open();
    await stopping;
    const elapsed = Math.round(performance.now() - started);
    const after = (await control.query("SELECT 1 FROM pg_locks WHERE pid = $1 AND relation = 'front_stop_ledger'::regclass", [pid])).rowCount;
    assert.deepEqual(during, { returned: false, held: true, probe: '55P03' });
    assert.ok(elapsed >= 140 && elapsed < 1000, String(elapsed));
    assert.equal(after, 0);
    assert.deepEqual(side.frames.find(f => f.body.in_reply_to === ask)?.body.record, { state: 'recorded', generation: 1, stopped: true });
  } finally { release.open(); await h.link().stop(300); }
}, true);

onBoth('늦은 lost: 닫힌 G=1 연결의 준비 조회가 G=2의 첫 준비 조회 도중에 먼저 돌아와도 G=2의 unknown 표본을 지우지 못해, 경보는 G=2 둘째 unknown에서 한 번이다', async b => {
  await seedReleaseCommit(b.db, 1);
  const counts: StopCounts = newCounts(), logs: Logged[] = [];
  const oldGate = newGate(), oldReached = newGate(), newGate2 = newGate(), newReached = newGate();
  let paused = false, arm = false, oldClosed = false, newClosed = false, clock = Date.now(), freshUnknown = 0;
  const oldDb = b.hooked(async (sql, _params, run, inTx) => {
    const value = await run();
    if (arm && !paused && !inTx && sql.includes('FROM front_link_jobs WHERE stop_generation')) { paused = true; oldReached.open(); await bounded(oldGate.promise, 4000, '옛 준비 읽기'); }
    return value;
  }, 'f9-old-alarm');
  const base = (id: number, closed: () => boolean): StopChannel => ({ id, closed, agreed: () => true, executionGeneration: async () => 1, answer: () => {},
    request: async (action, body) => {
      if (closed()) return 'lost';
      if (action !== 'job_lookup') return null;
      if (id === 1 && body.action === 'release_commit') arm = true;
      if (id === 2 && body.action === 'release_prepare' && ++freshUnknown === 1) { newReached.open(); await bounded(newGate2.promise, 4000, 'G=2 첫 준비 조회'); }
      return { ...body, status: { state: 'unknown' } };
    } });
  const make = (channel: StopChannel, io: Database) => new StopFollower({ db: io, store: new Store(io, () => clock), now: () => clock, resendMinMs: 1, resendMaxMs: 1, counts,
    log: (event, fields = {}) => { logs.push({ event, fields }); } }, channel);
  const alerts = () => logs.filter(l => l.event === 'olive_link_release_prepare_unconfirmed');
  try {
    make(base(1, () => oldClosed), oldDb).kick();
    await bounded(oldReached.promise, 2000, '옛 준비 조회 앞');
    oldClosed = true;
    await seedReleaseCommit(b.db, 2);
    const fresh = make(base(2, () => newClosed), b.db);
    fresh.kick();
    await bounded(newReached.promise, 2000, 'G=2 첫 준비 조회');
    oldGate.open();
    await settle(100);
    newGate2.open();
    await waitFor(() => counts.prepareUnconfirmed?.misses === 1, 2000);
    clock += 10_000;
    fresh.kick();
    await waitFor(() => freshUnknown === 2, 2000);
    await settle(80);
    assert.deepEqual(alerts().map(l => [l.fields.generation, l.fields.misses]), [[2, 2]]);
  } finally { oldGate.open(); newGate2.open(); oldClosed = true; newClosed = true; await settle(30); }
});
