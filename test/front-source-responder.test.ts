import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import type { Scope } from '../src/contracts.js';
import type { Database } from '../src/database.js';
import { migrate } from '../src/database.js';
import { recordForget } from '../src/front-forgets.js';
import { inputByMessage, insertCancel, insertInput, settleJob } from '../src/front-input-jobs.js';
import type { InputJob, InputOutcome } from '../src/front-input-jobs.js';
import { FRONT_RAW_MARKER_FILE, FRONT_RAW_MARKER_FORMAT, FRONT_RAW_MARKER_VERSION, FRONT_RAW_RETENTION_MS, FrontRawError, FrontRawStore }
  from '../src/front-raw-store.js';
import type { FrontRawRecord } from '../src/front-raw-store.js';
import { FrontSourceResponder } from '../src/front-source-responder.js';
import type { SourceChannel, SourceReader } from '../src/front-source-responder.js';
import { parseSourceChunk } from '../src/olive-control-sources.js';
import { SOURCE_CHUNK_MAX_BYTES, SOURCE_MAX_BYTES } from '../src/olive-control-limits.js';
import { PolicyGate } from '../src/policy.js';
import { Store } from '../src/store.js';
import { fixture, localDatabase, thread } from './helpers.js';
import { dropDatabase } from './drop-database.js';

// O08 F10b-1 원문 조회 응답기: 발행 기록(033)·접수 확정·취소·권한·대화·정지·만료·보관소 읽기·조각·읽은 뒤 재확인·바이트 지우기.
// 연결은 채널 흉내다. 실제 TLS 위의 링크 갈래(받기 줄 밖, 동시 처리 상한)는 olive-link-loopback 시험이 본다.

const OWNER = 'fixture-owner';
const chat: Scope = { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-chat', parent: null };
const VECTOR = JSON.parse(readFileSync(new URL('../../test/fixtures/olive-control-v2/content/b-f05-input-v1.json', import.meta.url), 'utf8')) as
  { value: { request: string; quoted: string[] }; bytes_b64url: string; byte_length: number; sha256: string };
const VECTOR_BYTES = Buffer.from(VECTOR.bytes_b64url, 'base64url');
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const opened: { pg: PGlite }[] = [];
const realStores: { store: FrontRawStore; root: string }[] = [];
// PGlite 하나가 수백 MB를 잡는다. 파일 끝까지 모아 두면 시험 수만큼 쌓이므로 시험마다 닫는다.
afterEach(async () => { for (const d of opened.splice(0)) await d.pg.close(); });
after(async () => {
  for (const r of realStores) { await r.store.close().catch(() => {}); await rm(r.root, { recursive: true, force: true }); }
});

type Body = Record<string, unknown> & { piece: { state: string; total?: number; chunk_b64url?: string } };
// 보관소 흉내. 읽을 때마다 새 버퍼를 준다(응답기는 보낸 뒤 받은 버퍼를 지운다). 만료 정각부터 null(실제 보관소와 같은 가림).
function fakeRaw(now: () => number) {
  const state = { files: new Map<string, FrontRawRecord>(), ready: true, fail: null as Error | null, onRead: null as (() => Promise<void>) | null,
    reads: 0, handed: [] as Buffer[] };
  const reader: SourceReader = {
    read: async ref => {
      state.reads++;
      if (state.fail) throw state.fail;
      const record = state.files.get(ref);
      const result = record && now() < record.expiresAt ? { ...record, bytes: Buffer.from(record.bytes) } : null;
      await state.onRead?.();
      if (result) state.handed.push(result.bytes);
      return result;
    },
  };
  return { state, reader };
}

// 실제 보관소(임시 두 폴더). 시계는 표본마다 픽스처 시계를 1ms 밀어, 보관소가 본 시각이 그 전에 응답기가 본 시각보다 늘 늦다(운영의 실제 시계와 같은 순서).
// 임시 폴더 둘은 한 파일 시스템이라 같은 inode일 때만 같은 장치로 본다.
async function realStore(f: { now: () => number; advance: (ms: number) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'front-source-'));
  const dirs = { primary: join(root, 'primary'), copy: join(root, 'copy') };
  for (const [role, path] of Object.entries(dirs)) {
    await mkdir(path);
    await chmod(path, 0o700);
    await writeFile(join(path, FRONT_RAW_MARKER_FILE), `${JSON.stringify({ format: FRONT_RAW_MARKER_FORMAT, version: FRONT_RAW_MARKER_VERSION, role,
      generation: randomUUID(), initializedAt: '2026-12-01T00:00:00Z' })}\n`);
    await chmod(join(path, FRONT_RAW_MARKER_FILE), 0o600);
  }
  const logs: { event: string }[] = [];
  const store = new FrontRawStore({ dir: dirs.primary, copyDir: dirs.copy, now: () => { f.advance(1); return f.now(); },
    sameDevice: (a, b) => a.dev === b.dev && a.ino === b.ino, uptime: () => ({ boot: randomUUID(), ms: 2 ** 52 }), log: event => { logs.push({ event }); } });
  realStores.push({ store, root });
  // 응답기가 넘긴 인자를 그대로 보관소에 넘긴다. beforeRead는 그 앞에 끼울 일(다른 연산을 줄에 세우기, 겹침 맞추기)이다.
  const hooks = { beforeRead: null as (() => Promise<void>) | null };
  const reader: SourceReader = { read: async (...args) => { await hooks.beforeRead?.(); return store.read(...args); } };
  return { store, logs, hooks, reader };
}

async function setup(options: { db?: { db: Database; pg?: PGlite }; real?: boolean } = {}) {
  const d = options.db ?? await localDatabase();
  if (!options.db) opened.push(d as { pg: PGlite });
  const f = await fixture(d.db);
  const raw = fakeRaw(f.now);
  const real = options.real ? await realStore(f) : null;
  const owners = new Map<string, string>();
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const responder = new FrontSourceResponder({ db: d.db, gate: f.gate, conversation: async scope => {
    const owner = owners.get(scope.channel);
    return owner === undefined ? undefined : { owner_id: owner };
  }, raw: () => real ? real.reader : raw.state.ready ? raw.reader : null, now: f.now, log: (event, fields = {}) => { logs.push({ event, fields }); } });
  const link = { open: true, agreed: true, sent: [] as Body[] };
  const channel: SourceChannel = { closed: () => !link.open, agreed: () => link.agreed,
    reply: body => { if (!link.open) return false; link.sent.push(body as Body); return true; } };
  let messages = 8000;
  // 원문 하나를 보관소에 넣고 그 입력 행을 배정한다. outcome이 있으면 감독 접수 확정까지 적는다.
  const input = async (bytes: Buffer = VECTOR_BYTES, spec: { scope?: Scope; outcome?: InputOutcome | null; actorId?: string } = {}): Promise<InputJob> => {
    const receivedAt = f.now();
    let ref = `front-raw/${randomUUID()}`;
    if (real) ref = (await real.store.put(bytes, receivedAt)).ref;
    else raw.state.files.set(ref, { bytes: Buffer.from(bytes), digest: sha(bytes), receivedAt, expiresAt: receivedAt + FRONT_RAW_RETENTION_MS });
    const messageId = String(messages++);
    await insertInput(d.db, { messageId, scope: spec.scope ?? chat, actorId: spec.actorId ?? OWNER, sourceRef: ref, sourceDigest: sha(bytes), receivedAt,
      stopGeneration: 0 }, receivedAt);
    const job = (await inputByMessage(d.db, messageId))!;
    const outcome = spec.outcome === undefined ? 'queued' : spec.outcome;
    if (outcome) await settleJob(d.db, 'front_input_jobs', job.jobId, outcome, receivedAt);
    return (await inputByMessage(d.db, messageId))!;
  };
  const fetchOf = (job: InputJob, offset = 0) => ({ input_job_id: job.jobId, source_ref: job.sourceRef, source_digest: job.sourceDigest, offset });
  // 물음 하나를 처리하고 그 답(없으면 null)을 돌려준다.
  const ask = async (fetch: { input_job_id: string; source_ref: string; source_digest: string; offset: number }): Promise<Body | null> => {
    const before = link.sent.length;
    await responder.respond(fetch, randomUUID(), channel);
    assert.ok(link.sent.length - before <= 1);
    return link.sent.length > before ? link.sent.at(-1)! : null;
  };
  const stop = (phase: string, generation = 1) =>
    d.db.query('INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES ($1,$2,$3,$4)', [generation, phase, 'cli', f.now()]);
  return { d, f, raw, real, owners, logs, responder, link, channel, input, fetchOf, ask, stop };
}
const unanswered = (h: { logs: { event: string; fields: Record<string, unknown> }[] }) =>
  h.logs.filter(l => l.event === 'olive_link_source_unanswered').map(l => l.fields.reason);
const piecesOf = (body: Body | null) => body && body.piece;

test('B-F05 벡터(53바이트): 접수 확정된 입력의 원문 조각이 벡터 바이트와 같고, 답은 물은 네 칸을 되풀이하며 계약 해석기를 지난다', async () => {
  const h = await setup();
  const job = await h.input();
  const fetch = h.fetchOf(job);
  const inReplyTo = randomUUID();
  await h.responder.respond(fetch, inReplyTo, h.channel);
  const [body] = h.link.sent;
  assert.deepEqual(body, { in_reply_to: inReplyTo, ...fetch, piece: { state: 'chunk', total: 53, chunk_b64url: VECTOR.bytes_b64url } });
  assert.deepEqual(parseSourceChunk(body), body);
  assert.equal(VECTOR_BYTES.length, VECTOR.byte_length);
  assert.equal(job.sourceDigest, VECTOR.sha256);
  // 보낸 뒤 보관소가 준 버퍼는 0으로 지워졌다.
  assert.equal(h.raw.state.handed.length, 1);
  assert.ok(h.raw.state.handed[0]!.every(byte => byte === 0));
  assert.match(h.responder.metrics(), /homelab_bot_olive_link_source_fetch_total\{result="chunk"\} 1\n/);
});

test('65,536바이트 원문: offset 0은 꽉 찬 32,768바이트 첫 조각, 32,768은 끝 조각이고 합치면 원문이다. offset ≥ total은 unavailable', async () => {
  const h = await setup();
  const big = Buffer.alloc(SOURCE_MAX_BYTES);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) % 251;
  const job = await h.input(big);
  const first = (await h.ask(h.fetchOf(job, 0)))!;
  const last = (await h.ask(h.fetchOf(job, SOURCE_CHUNK_MAX_BYTES)))!;
  for (const body of [first, last]) assert.deepEqual(parseSourceChunk(body), body);
  assert.equal(first.piece.total, SOURCE_MAX_BYTES);
  const a = Buffer.from(first.piece.chunk_b64url!, 'base64url');
  const b = Buffer.from(last.piece.chunk_b64url!, 'base64url');
  assert.equal(a.length, SOURCE_CHUNK_MAX_BYTES);
  assert.equal(b.length, SOURCE_CHUNK_MAX_BYTES);
  assert.deepEqual(Buffer.concat([a, b]), big);
  // 짧은 원문의 끝 위치와 그 뒤(계약 범위 안)는 줄 수 없음이다.
  const small = await h.input();
  for (const offset of [53, 54, SOURCE_MAX_BYTES - 1]) assert.deepEqual(piecesOf(await h.ask(h.fetchOf(small, offset))), { state: 'unavailable' }, String(offset));
  assert.deepEqual(piecesOf(await h.ask(h.fetchOf(small, 52))), { state: 'chunk', total: 53, chunk_b64url: VECTOR_BYTES.subarray(52).toString('base64url') });
});

test('같은 unavailable: 미발행·접수 거절·lapsed·다른 참조·다른 digest·다른 대화(정책 밖·남의 스레드)·취소(열림·확정)·잊음·삭제·정지는 선로 바이트 꼴이 같다', async () => {
  const h = await setup();
  const queued = await h.input();
  const refused = await h.input(VECTOR_BYTES, { outcome: 'refused' });
  const lapsed = await h.input(VECTOR_BYTES, { outcome: 'lapsed' });
  const outside = await h.input(VECTOR_BYTES, { scope: { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-elsewhere', parent: null } });
  const theirs = await h.input(VECTOR_BYTES, { scope: thread });
  h.owners.set(thread.channel, 'someone-else');
  const withdrawnOpen = await h.input();
  await insertCancel(h.d.db, { inputJobId: withdrawnOpen.jobId, messageId: '8900' }, h.f.now());
  const withdrawnSettled = await h.input();
  await insertCancel(h.d.db, { inputJobId: withdrawnSettled.jobId, messageId: '8901' }, h.f.now());
  await h.d.db.query("UPDATE front_input_cancels SET state='confirmed', outcome='cancelled', settled_at=1 WHERE input_job_id=$1", [withdrawnSettled.jobId]);
  const forgotten = await h.input();
  await recordForget(h.d.db, { inputJobId: forgotten.jobId, requestMessageId: '8902' }, h.f.now());
  const deleted = await h.input();
  h.raw.state.files.delete(deleted.sourceRef);
  const cases: [string, ReturnType<typeof h.fetchOf>][] = [
    ['미발행', { ...h.fetchOf(queued), input_job_id: randomUUID() }],
    ['접수 거절', h.fetchOf(refused)],
    ['lapsed', h.fetchOf(lapsed)],
    ['다른 참조', { ...h.fetchOf(queued), source_ref: `front-raw/${randomUUID()}` }],
    ['다른 digest', { ...h.fetchOf(queued), source_digest: 'f'.repeat(64) }],
    ['정책 밖 대화', h.fetchOf(outside)],
    ['남의 스레드', h.fetchOf(theirs)],
    ['취소 열림', h.fetchOf(withdrawnOpen)],
    ['취소 확정', h.fetchOf(withdrawnSettled)],
    ['잊음', h.fetchOf(forgotten)],
    ['삭제', h.fetchOf(deleted)],
  ];
  const shape = (body: Body) => JSON.stringify({ ...body, in_reply_to: 'x', input_job_id: 'x', source_ref: 'x', source_digest: 'x' });
  const shapes = new Set<string>();
  for (const [name, fetch] of cases) {
    const body = await h.ask(fetch);
    assert.ok(body, name);
    assert.deepEqual(body.piece, { state: 'unavailable' }, name);
    assert.deepEqual(parseSourceChunk(body), body, name);
    shapes.add(shape(body));
  }
  // 정지(정지 준비·정지·풀기 준비)도 같은 꼴이다.
  for (const phase of ['stop_prepared', 'stopped', 'release_prepared']) {
    await h.stop(phase);
    const body = (await h.ask(h.fetchOf(queued)))!;
    assert.deepEqual(body.piece, { state: 'unavailable' }, phase);
    shapes.add(shape(body));
  }
  assert.equal(shapes.size, 1);
  // 풀리면 다시 준다.
  await h.stop('released');
  assert.equal((await h.ask(h.fetchOf(queued)))!.piece.state, 'chunk');
  // 정지·취소·거절·대화 밖은 보관소를 읽기 전에 끝난다(읽기는 삭제와 풀린 뒤의 두 번).
  assert.equal(h.raw.state.reads, 2);
  assert.deepEqual(h.logs.filter(l => l.event === 'olive_link_source_answered' && l.fields.result === 'unavailable').map(l => l.fields.reason),
    ['unknown_input', 'not_queued', 'not_queued', 'source_mismatch', 'source_mismatch', 'denied', 'conversation', 'withdrawn', 'withdrawn', 'withdrawn', 'missing',
      'stopped', 'stopped', 'stopped']);
});

test('만료: 정각 1ms 전에는 조각, 정각에는 unavailable(보관소를 읽지 않음)', async () => {
  const h = await setup();
  const job = await h.input();
  h.f.advance(job.expiresAt - h.f.now() - 1);
  assert.equal((await h.ask(h.fetchOf(job)))!.piece.state, 'chunk');
  h.f.advance(1);
  const reads = h.raw.state.reads;
  assert.deepEqual((await h.ask(h.fetchOf(job)))!.piece, { state: 'unavailable' });
  assert.equal(h.raw.state.reads, reads);
});

test('무응답: 접수 확정 모름(open)·입력 표·정책·원장을 못 읽음·보관소 준비 안 됨·보관소 오류·digest 불일치는 조각도 unavailable도 내지 않는다', async () => {
  const h = await setup();
  const open = await h.input(VECTOR_BYTES, { outcome: null });
  assert.equal(await h.ask(h.fetchOf(open)), null);
  const job = await h.input();
  h.raw.state.ready = false;
  assert.equal(await h.ask(h.fetchOf(job)), null);
  h.raw.state.ready = true;
  h.raw.state.fail = new FrontRawError('io', 'read', 'primary', 'EIO');
  assert.equal(await h.ask(h.fetchOf(job)), null);
  h.raw.state.fail = new FrontRawError('clock_regressed', 'clock', 'copy');
  assert.equal(await h.ask(h.fetchOf(job)), null);
  h.raw.state.fail = null;
  // 보관소의 원문이 발행 기록의 digest와 다르다(파일이 바뀜). 내용 없는 경보 하나만 남긴다.
  const record = h.raw.state.files.get(job.sourceRef)!;
  h.raw.state.files.set(job.sourceRef, { ...record, bytes: Buffer.from('다른 바이트'), digest: sha(Buffer.from('다른 바이트')) });
  assert.equal(await h.ask(h.fetchOf(job)), null);
  assert.deepEqual(h.logs.filter(l => l.event === 'olive_link_source_alert').map(l => l.fields), [{ reason: 'digest_mismatch' }]);
  h.raw.state.files.set(job.sourceRef, record);
  h.f.setPolicyUnavailable(true);
  assert.equal(await h.ask(h.fetchOf(job)), null);
  h.f.setPolicyUnavailable(false);
  assert.deepEqual(unanswered(h), ['acceptance_unknown', 'not_ready', 'store_error', 'store_error', 'digest_mismatch', 'policy_unreadable']);
  // 표 읽기 실패: 입력 표, 취소 표, 원장, 대화 표.
  for (const [table, scope, code] of [['front_input_jobs', chat, 'input_unreadable'], ['front_input_cancels', chat, 'input_unreadable'],
    ['front_stop_ledger', chat, 'ledger_unreadable'], ['conversations', thread, 'policy_unreadable']] as const) {
    const s = await setup();
    const target = await s.input(VECTOR_BYTES, { scope });
    const failOver = (db: Database): Database => ({ query: (async (sql: string, params?: unknown[]) => {
      if (sql.includes(table)) throw new Error('statement timeout');
      return db.query(sql, params);
    }) as Database['query'], transaction: (fn, deadline) => db.transaction(tx => fn(failOver(tx)), deadline) });
    const failing = failOver(s.d.db);
    const responder = new FrontSourceResponder({ db: failing, gate: s.f.gate, conversation: async scope => {
      await failing.query('SELECT * FROM conversations WHERE id=$1', [scope.channel]);
      return undefined;
    }, raw: () => s.raw.reader, now: s.f.now, log: (event, fields = {}) => { s.logs.push({ event, fields }); } });
    await responder.respond(s.fetchOf(target), randomUUID(), s.channel);
    assert.deepEqual(s.link.sent, [], table);
    assert.deepEqual(unanswered(s), [code], table);
  }
  assert.match(h.responder.metrics(), /homelab_bot_olive_link_source_unanswered_total\{reason="acceptance_unknown"\} 1\n/);
  assert.match(h.responder.metrics(), /homelab_bot_olive_link_source_fetch_total\{result="unanswered"\} 6\n/);
  assert.match(h.responder.metrics(), /homelab_bot_olive_link_source_fetch_total\{result="chunk"\} 0\n/);
});

test('읽는 사이: 만료 정각·취소·정지·철회·대화 소유자 바뀜·연결 교체가 오면 조각 0이다(확인된 것은 unavailable, 연결이 닫혔으면 답 없음)', async () => {
  const cases: [string, (h: Awaited<ReturnType<typeof setup>>, job: InputJob) => Promise<void>, { state: string } | null, Scope?][] = [
    ['만료', async (h, job) => { h.f.advance(job.expiresAt - h.f.now()); }, { state: 'unavailable' }],
    ['취소', async (h, job) => { await insertCancel(h.d.db, { inputJobId: job.jobId, messageId: '8950' }, h.f.now()); }, { state: 'unavailable' }],
    ['정책 못 읽음', async h => { h.f.setPolicyUnavailable(true); }, null],
    ['취소와 정책 못 읽음', async (h, job) => {
      await insertCancel(h.d.db, { inputJobId: job.jobId, messageId: '8951' }, h.f.now());
      h.f.setPolicyUnavailable(true);
    }, { state: 'unavailable' }],
    ['정지', async h => { await h.stop('stop_prepared'); }, { state: 'unavailable' }],
    ['철회', async h => {
      await h.d.db.query('INSERT INTO denied_actors(actor_id,created_at,policy_revision,denial_id) VALUES ($1,$2,$3,$4)', [OWNER, h.f.now(), 'fixture-v1', randomUUID()]);
    }, { state: 'unavailable' }],
    // 스레드 입력: 읽기 전에는 맡은 사람이 없다가 읽는 사이 다른 관리자가 맡는다.
    ['대화 소유자', async h => { h.owners.set(thread.channel, 'someone-else'); }, { state: 'unavailable' }, thread],
    ['연결 교체', async h => { h.link.open = false; }, null],
    ['인사 어긋남', async h => { h.link.agreed = false; }, null],
  ];
  for (const [name, during, expected, scope] of cases) {
    const h = await setup();
    const job = await h.input(VECTOR_BYTES, scope ? { scope } : {});
    // 읽기 전 확인은 모두 지난다(바로 앞 물음은 조각).
    assert.equal((await h.ask(h.fetchOf(job)))!.piece.state, 'chunk', name);
    h.raw.state.onRead = () => during(h, job);
    const before = h.link.sent.length;
    await h.responder.respond(h.fetchOf(job), randomUUID(), h.channel);
    const sent = h.link.sent.slice(before);
    assert.equal(sent.filter(b => b.piece.state === 'chunk').length, 0, name);
    assert.deepEqual(sent.map(b => b.piece), expected ? [expected] : [], name);
    // 읽은 바이트는 답하지 않아도 지운다.
    assert.ok(h.raw.state.handed.at(-1)!.every(byte => byte === 0), name);
  }
});

test('송신 직전: 읽은 뒤 재확인을 지난 다음 연결을 보는 사이 만료 정각이 되면 unavailable이다(마지막 시각 판단은 보내기 바로 앞)', async () => {
  const h = await setup();
  const job = await h.input();
  // 응답기가 연결을 보는 때는 마지막 await 뒤, 보내기 바로 앞이다. 그때 시계를 만료 정각으로 민다.
  const channel: SourceChannel = { ...h.channel, closed: () => { h.f.advance(job.expiresAt - h.f.now()); return h.channel.closed(); } };
  await h.responder.respond(h.fetchOf(job), randomUUID(), channel);
  assert.deepEqual(h.link.sent.map(body => body.piece), [{ state: 'unavailable' }]);
  assert.ok(h.raw.state.handed.at(-1)!.every(byte => byte === 0));
});

test('실제 보관소(임시 두 폴더): 두 조회가 함께 읽어도, 조회와 말 입구의 put이 겹쳐도 모두 조각이고 보관소 읽기 실패 기록이 0이다', async () => {
  const h = await setup({ real: true });
  const real = h.real!;
  const a = await h.input();
  const b = await h.input();
  // 두 조회가 모두 읽기를 부른 뒤에야 보관소에 넘긴다: 둘 다 시계를 본 다음 보관소 줄에서 앞뒤로 선다.
  let arrived = 0;
  let both!: () => void;
  const met = new Promise<void>(resolve => { both = resolve; });
  real.hooks.beforeRead = async () => { if (++arrived === 2) both(); await met; };
  const asks = [[a, randomUUID()], [b, randomUUID()]] as const;
  await Promise.all(asks.map(([job, id]) => h.responder.respond(h.fetchOf(job), id, h.channel)));
  assert.equal(arrived, 2);
  for (const [job, id] of asks) {
    assert.deepEqual(h.link.sent.filter(body => body.in_reply_to === id).map(body => body.piece),
      [{ state: 'chunk', total: 53, chunk_b64url: VECTOR.bytes_b64url }], job.jobId);
  }
  // 응답기가 시계를 본 뒤, 보관소에 넘기기 직전에 새 입력의 put이 줄에 먼저 선다.
  let put: Promise<{ ref: string }> | undefined;
  real.hooks.beforeRead = async () => { put = real.store.put(Buffer.from('겹친 새 입력'), h.f.now()); };
  assert.deepEqual(piecesOf(await h.ask(h.fetchOf(a))), { state: 'chunk', total: 53, chunk_b64url: VECTOR.bytes_b64url });
  assert.match((await put!).ref, /^front-raw\//);
  assert.deepEqual(real.logs.filter(l => l.event === 'front_raw_read_failed'), []);
  assert.deepEqual(unanswered(h), []);
});

test('기록·지표: 조각을 내고 줄 수 없음·무응답을 거쳐도 기록·지표·예외에 원문 글자·base64가 0이고, 라벨은 고정 코드뿐이다', async () => {
  const h = await setup();
  const job = await h.input();
  await h.ask(h.fetchOf(job));
  await h.ask({ ...h.fetchOf(job), source_digest: '0'.repeat(64) });
  h.raw.state.fail = Object.assign(new Error(`front_raw_${VECTOR.value.request}`), { name: 'TypeError' });
  await h.ask(h.fetchOf(job));
  h.raw.state.fail = null;
  const text = JSON.stringify(h.logs) + h.responder.metrics();
  for (const needle of [VECTOR.value.request, '셋', VECTOR.value.quoted[1]!, VECTOR.bytes_b64url, VECTOR.bytes_b64url.slice(0, 12), VECTOR_BYTES.toString('base64'),
    VECTOR_BYTES.toString('hex').slice(0, 16)]) {
    assert.equal(text.includes(needle), false, needle);
  }
  const labels = [...h.responder.metrics().matchAll(/\{(?:result|reason)="([^"]*)"\}/g)].map(m => m[1]!);
  assert.ok(labels.every(label => /^[a-z_]{1,24}$/.test(label)), labels.join(','));
  // 보관소의 일반 예외는 이름만 남기고 메시지(원문이 섞일 수 있는 자리)는 남기지 않는다.
  assert.deepEqual(h.logs.filter(l => l.event === 'olive_link_source_unanswered').map(l => l.fields), [{ reason: 'store_error' }]);
});

test('정적: src에서 응답기 모듈을 가져오는 곳은 olive-link.ts(형만)와 main.ts뿐이고, 계약 해석기 밖에서 조각 칸을 짓는 곳은 응답기와 지식 글 읽는 쪽뿐이다', () => {
  const src = fileURLToPath(new URL('../../src/', import.meta.url));
  const importers = readdirSync(src).filter(name => name.endsWith('.ts') && readFileSync(src + name, 'utf8').includes("from './front-source-responder.js'")).sort();
  assert.deepEqual(importers, ['main.ts', 'olive-link.ts']);
  assert.match(readFileSync(src + 'olive-link.ts', 'utf8'), /^import type \{ FrontSourceResponder \} from '\.\/front-source-responder\.js';$/m);
  // 계약 해석기(olive-control-*.ts) 밖에서 조각 칸을 짓는(객체 칸으로 쓰는) 모듈. 답 글 발송기는 받은 조각의 길이만 읽는다.
  // 지식 글 읽는 쪽(repository-knowledge.ts)은 원문 보관소를 가져오지 않는다. 그 모듈의 시험이 가져오는 목록을 정확히 단언한다.
  const builders = readdirSync(src).filter(name => name.endsWith('.ts') && !name.startsWith('olive-control') && /chunk_b64url\s*:/.test(readFileSync(src + name, 'utf8')));
  assert.deepEqual(builders, ['front-source-responder.ts', 'repository-knowledge.ts']);
});

// ---- 실제 PostgreSQL(HOMELAB_TEST_PG_SOCKET, 유닉스 소켓). 없으면 건너뛴다.
const PG_SOCKET = process.env.HOMELAB_TEST_PG_SOCKET;
test('실제 PostgreSQL: 033 행으로 접수 확정이면 조각, 열림이면 무응답, 거절·lapsed·취소 행이면 unavailable, 다른 연결이 읽는 사이 적은 취소도 막는다', { skip: PG_SOCKET ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)' }, async () => {
  const pg = (await import('pg')).default;
  const { Postgres } = await import('../src/database.js');
  const admin = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: 'postgres', max: 1 });
  const name = `f10b1_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const pools: InstanceType<typeof pg.Pool>[] = [];
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    const pool = () => { const p = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: name, max: 4 }); p.on('error', () => {}); pools.push(p); return p; };
    const a = new Postgres(pool());
    const b = new Postgres(pool());
    assert.equal((await migrate(a)).at(-1), 41);
    assert.match((await a.query<{ v: string }>("SELECT current_setting('server_version') AS v")).rows[0]!.v, /^18\./);
    const h = await setup({ db: { db: a } });
    const queued = await h.input();
    assert.deepEqual(piecesOf(await h.ask(h.fetchOf(queued))), { state: 'chunk', total: 53, chunk_b64url: VECTOR.bytes_b64url });
    const open = await h.input(VECTOR_BYTES, { outcome: null });
    assert.equal(await h.ask(h.fetchOf(open)), null);
    for (const outcome of ['refused', 'lapsed'] as const) {
      const settled = await h.input(VECTOR_BYTES, { outcome });
      assert.deepEqual(piecesOf(await h.ask(h.fetchOf(settled))), { state: 'unavailable' }, outcome);
    }
    // 다른 연결(말 입구 쪽)이 읽는 사이 취소를 적는다. 응답기는 읽은 뒤 다시 보고 조각을 내지 않는다.
    const raced = await h.input();
    h.raw.state.onRead = async () => { await insertCancel(b, { inputJobId: raced.jobId, messageId: '8990' }, h.f.now()); };
    assert.deepEqual(piecesOf(await h.ask(h.fetchOf(raced))), { state: 'unavailable' });
    h.raw.state.onRead = null;
    assert.deepEqual(piecesOf(await h.ask(h.fetchOf(raced))), { state: 'unavailable' });
    // 실제 Store의 대화 소유자 판정도 같은 결과다.
    const store = new Store(a, h.f.now);
    const real = new FrontSourceResponder({ db: a, gate: PolicyGate.fixed(h.f.policy, a, h.f.now), conversation: scope => store.conversation(scope),
      raw: () => h.raw.reader, now: h.f.now, log: () => {} });
    const inThread = await h.input(VECTOR_BYTES, { scope: thread });
    await real.respond(h.fetchOf(inThread), randomUUID(), h.channel);
    assert.equal(h.link.sent.at(-1)!.piece.state, 'chunk');
    await a.query("INSERT INTO conversations(id,owner_id,scope,channel_id,created_at,active) VALUES ($1,'someone-else',$2,$3,1,true)",
      [store.scopeId(thread), JSON.stringify(thread), thread.channel]);
    await real.respond(h.fetchOf(inThread), randomUUID(), h.channel);
    assert.deepEqual(h.link.sent.at(-1)!.piece, { state: 'unavailable' });
  } finally {
    await Promise.all(pools.map(p => p.end().catch(() => {})));
    await dropDatabase(admin, name);
    await admin.end();
  }
});
