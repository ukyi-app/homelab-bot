import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import * as tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { parseAdminArgs, runAdmin } from '../src/admin.js';
import type { Database } from '../src/database.js';
import { readLinkJobs, releaseAttemptToOpen } from '../src/front-link-jobs.js';
import type { LinkJob } from '../src/front-link-jobs.js';
import { freshIds, NonceBook, seal, verify } from '../src/olive-control.js';
import type { AwaitedRequest, Generations, HandshakeState } from '../src/olive-control.js';
import { encodeFrame, FrameDecoder } from '../src/olive-framing.js';
import { OliveLink } from '../src/olive-link.js';
import type { LinkPeriods } from '../src/olive-link.js';
import { loadOliveLinkMaterial } from '../src/olive-link-config.js';
import type { OliveLinkSettings } from '../src/olive-link-config.js';
import { planStop } from '../src/olive-link-stop.js';
import { intakeOpen, readStopLedger } from '../src/stop-ledger.js';
import { Store } from '../src/store.js';
import { localDatabase } from './helpers.js';
import { FRONT_DOOR_NS, makePki, SUPERVISOR_DNS, SUPERVISOR_NS } from './olive-link-certs.js';
import type { Pki } from './olive-link-certs.js';

// O08 F3b 링크의 정지·풀기 효과: 127.0.0.1 임시 포트의 실제 TLS 1.3 위에 감독 장부의 정지 규칙(세대·준비 칸·작업 기록·답 없는 거절)을 흉내 낸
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
      if (this.sup.onAgreed) this.sup.onAgreed(this);
      return;
    }
    if (v.action === 'stop_record') { this.awaiting.delete(body.in_reply_to as string); this.records.push(body.record as Record<string, unknown>); return; }
    if (v.action === 'job_lookup') {
      const seen = m.book.get(body.job_id as string);
      const status = seen && seen.action === body.action && seen.digest === body.request_digest ? { state: 'confirmed', result: seen.result } : { state: 'unknown' };
      this.send('job_status', { in_reply_to: v.header.request_id, job_id: body.job_id, action: body.action, request_digest: body.request_digest, status });
      return;
    }
    if (v.class !== 'effect' || !v.job) return;
    if (m.ignore.has(v.action)) return;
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
  onAgreed?: (side: Side) => void;
  server!: tls.Server;
  port = 0;
  constructor(readonly pki: Pki) {}
  async start(): Promise<void> {
    const cert = this.pki.supervisor();
    this.server = tls.createServer({ cert: cert.pem, key: cert.keyPem, ca: this.pki.ca.pem, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3' },
      socket => { this.sides.push(new Side(socket, this)); });
    this.server.on('tlsClientError', () => {});
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }
  async close(): Promise<void> {
    for (const side of this.sides) side.socket.destroy();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }
  // 모든 연결에서 현관이 보낸 효과·조회(인사 뺌)를 차례대로.
  sent(): Frame[] { return this.sides.flatMap(s => s.frames).filter(f => f.header.action !== 'handshake'); }
  effects(action?: string): Frame[] { return this.sent().filter(f => f.header.action !== 'job_lookup' && f.header.action !== 'stop_record' && (!action || f.header.action === action)); }
}

const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const fn of cleanup.reverse()) await fn().catch(() => {}); });

async function harness(options: { policy?: string; db?: Awaited<ReturnType<typeof localDatabase>> } = {}) {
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
    const settings: OliveLinkSettings = { supervisorHost: '127.0.0.1', supervisorPort: sup.port, supervisorNamespace: SUPERVISOR_NS, supervisorDnsName: SUPERVISOR_DNS,
      frontDoorNamespace: FRONT_DOOR_NS, policyRevision: POLICY, files: { OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt',
        OLIVE_LINK_TLS_KEY_FILE: '/t/key', OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' } };
    const files: Record<string, string> = { '/t/ca': pki.ca.pem, '/t/crt': leaf.pem, '/t/key': leaf.keyPem, '/v/sign': pem(frontKeys.privateKey, 'pkcs8'),
      '/v/sup': pem(supervisorKeys.publicKey, 'spki') };
    const link = new OliveLink(settings, loadOliveLinkMaterial(settings, path => files[path]!, Date.now()), {
      db: local.db, store, log: (event, fields = {}) => { logs.push({ event, fields }); }, now: Date.now, periods: PERIODS });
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

test('stop_record 재대조: 감독이 release_commit을 모르면(unknown) 정지 기록에 답하지 않고 원장은 release_prepared에 머문다', async () => {
  const h = await harness();
  await h.admin('on');
  await waitFor(async () => confirmed(await h.jobs(1), 'stop_commit'));
  h.sup.model.ignore.add('release_commit');
  await h.admin('off');
  await waitFor(() => h.sup.effects('release_commit').length >= 1);
  const side = h.sup.sides.at(-1)!;
  side.send('stop_record_lookup', {});
  await waitFor(() => h.logs.some(l => l.event === 'olive_link_stop_record_withheld' && l.fields.reason === 'release_unsettled'), 8000);
  await settle(100);
  assert.deepEqual(h.sup.sides.flatMap(s => s.records), []);
  assert.equal(await h.phase(), 'release_prepared:1');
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
  const timeouts = h.logs.filter(l => l.event === 'olive_link_request_timeout').map(l => l.fields.action);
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
  const fresh = sides.at(-1)!.frames.filter(f => f.header.action !== 'handshake');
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
  assert.equal(kind(planStop(rp('release_prepared'), [...done, job('release_prepare', 'confirmed', 'refused')], true, none, 1e15)), 'idle:release_refused');
  assert.equal(kind(planStop(rp('released'), done, true, none, 0)), 'idle:not_stopped');
});

test('풀기 시도 판정(관리자 답 전 추천안): cli만 새 시도를 열고, 앞 시도가 refused로 확정되고 봉투 시한이 지났을 때만 연다', () => {
  assert.equal(releaseAttemptToOpen([], 'cli', 0), 1);
  assert.equal(releaseAttemptToOpen([], 'olive_link', 0), null);
  const refused = [job('release_prepare', 'confirmed', 'refused', 1, { lastExpiresAt: 100 })];
  assert.equal(releaseAttemptToOpen(refused, 'cli', 100), 2);
  assert.equal(releaseAttemptToOpen(refused, 'cli', 99), null);
  assert.equal(releaseAttemptToOpen(refused, 'olive_link', 1e15), null);
  assert.equal(releaseAttemptToOpen([job('release_prepare', 'open', null, 1)], 'cli', 1e15), null);
  const commitRefused = [job('release_prepare', 'confirmed', 'prepared', 2, { preparedExecutionGeneration: 5, lastExpiresAt: 10 }),
    job('release_commit', 'confirmed', 'refused', 2, { lastExpiresAt: 20 })];
  assert.equal(releaseAttemptToOpen(commitRefused, 'cli', 20), 3);
  assert.equal(releaseAttemptToOpen([job('release_prepare', 'confirmed', 'prepared', 1), job('release_commit', 'open', null, 1)], 'cli', 1e15), null);
});
