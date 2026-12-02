import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, open, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FRONT_RAW_CLOCK_FILE, FRONT_RAW_MARKER_FILE, FRONT_RAW_RETENTION_MS, FrontRawError, FrontRawStore } from '../src/front-raw-store.js';
import type { FrontRawDir, FrontRawIo } from '../src/front-raw-store.js';

// 단일 장애 전수 주입. 대표 상태마다 공개 연산 하나를 돌리며, 그 연산의 k번째 파일 시스템 호출(경로 호출과 핸들의 stat·read·write·sync·close)을
// EIO로(쓰기류는 EDQUOT로도) 실패시키거나 k번째 시계 표본을 바꾸고(후퇴·NaN·만료 정각으로 건너뜀), k를 0부터 그 연산의 호출·표본 수 끝까지 모두 돈다.
// 장애는 실행마다 하나다. 각 실행 뒤 다음 불변식을 본다.
// I1 원문을 내준 읽기는 그 연산의 모든 시계 표본이 유효하고 줄지 않으며, 받은 때 이상·기한 전·연산 시작 때의 내구 하한 이상이다.
// I2 정리·쓰기·읽기가 원문을 지우는 순간, 두 폴더의 내구 하한 중 늦은 것이 그 파일의 기한 이상이다(명시적 잊기는 제외).
// I3 close()가 성공하면 한 폴더 이상의 내구 하한이 이 실행에서 본 가장 늦은 시계 이상이다. 성공·실패와 무관하게 다시 연 보관소는
//    그보다 1ms 이른 시계를 clock_regressed로 거절한다(실패했으면 경로를 하나씩 겹치는 두 쌍을 차례로 열고 닫은 뒤에도).
// I4 장애가 난 연산은 성공을 알리지 않는다: 참조·원문·null·잊기 완료·정리 완료·expired가 없다.
// I5 앞 연산까지 본 시계보다 이른 표본으로는 원문을 내주지 않는다(I1과 함께 본다).
// 장애 없는 실행은 기준 결과를 내야 한다(다른 장치 쌍이면 성공·정리 완료, 같은 장치면 same_device). 지나치게 닫는 구현을 잡는다.
// 내구 하한은 이 시험의 I/O 층이 따로 센다: 하한 파일 내용이 fsync되고(임시 파일이면 닫기까지 성공한 뒤 rename) 그 폴더의 디렉터리 fsync가
// 성공해야 내구다. 실행 시간 때문에 실제 fsync는 부르지 않는다.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MARKER_AT = '2026-12-01T00:00:00Z';
// 경로를 하나씩 겹치는 쌍에 쓰는 표식. 이 시험의 어느 시계보다 늦다(그 쌍은 앞 쌍의 시각을 믿지 못한다).
const LATE_MARKER_AT = '2027-06-01T00:00:00Z';
const S0 = Date.UTC(2026, 11, 11);
const BYTES = Buffer.from('{"v":1,"request":"전수 주입 원문","quoted":[]}');
const QUOTA_KINDS = new Set<CallKind>(['create', 'link', 'rename', 'write', 'sync', 'close']);
const OPS = ['put', 'put-expired', 'read', 'read-at', 'purge', 'forget', 'close', 'reopen'] as const;
type Op = typeof OPS[number];
type CallKind = 'lstat' | 'open' | 'create' | 'link' | 'rename' | 'unlink' | 'readdir' | 'stat' | 'read' | 'write' | 'sync' | 'close';
type Fault = { kind: 'none' } | { kind: 'io'; k: number; code: 'EIO' | 'EDQUOT' } | { kind: 'clock'; k: number; lie: 'regress' | 'nan' | 'exact' };
interface State { name: string; start: number; warm: boolean; same: boolean; markerAt: string; files: number[]; floors: [number | null, number | null] }

// 빈 쌍·정상 쌍·만료 직전(끝 표본에 만료)·만료 정각(시작 표본이 기한)·하한 한쪽만 최신·같은 장치, 그리고 0ms 시계.
// 앞의 둘과 만료 직전은 연산 전에 같은 인스턴스가 읽기 한 번을 마친 상태다(끝 표본을 기억하는지 본다).
const STATES: State[] = [
  { name: '빈 쌍', start: S0, warm: true, same: false, markerAt: MARKER_AT, files: [], floors: [null, null] },
  { name: '정상 쌍', start: S0, warm: true, same: false, markerAt: MARKER_AT, files: [S0 + DAY], floors: [S0 - HOUR, S0 - HOUR] },
  { name: '만료 직전', start: S0, warm: true, same: false, markerAt: MARKER_AT, files: [S0 + 1], floors: [S0 - HOUR, S0 - HOUR] },
  { name: '만료 정각', start: S0, warm: false, same: false, markerAt: MARKER_AT, files: [S0], floors: [S0 - HOUR, S0 - HOUR] },
  { name: '하한 한쪽만 최신', start: S0, warm: false, same: false, markerAt: MARKER_AT, files: [S0 + DAY], floors: [S0 - 7 * DAY, S0 - HOUR] },
  { name: '같은 장치', start: S0, warm: false, same: true, markerAt: MARKER_AT, files: [S0 + DAY], floors: [S0 - HOUR, S0 - HOUR] },
  { name: '0ms 시계', start: 0, warm: false, same: false, markerAt: '1970-01-01T00:00:00Z', files: [], floors: [null, null] },
];

const errno = (code: string) => Object.assign(new Error(code), { code });
const sameInode = (a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }) => a.dev === b.dev && a.ino === b.ino;
const within = <T>(promise: Promise<T>, ms: number): Promise<T> => Promise.race([promise, new Promise<never>((_resolve, reject) => {
  setTimeout(() => reject(new Error(`timeout ${ms}ms`)), ms).unref();
})]);
const clockText = (seenAt: number) =>
  `${JSON.stringify({ format: 'homelab-bot-front-raw-clock', version: 1, seenAt: String(seenAt).padStart(16, '0') })}\n`;
const markerText = (role: FrontRawDir, initializedAt: string) =>
  `${JSON.stringify({ format: 'homelab-bot-front-raw', version: 1, role, generation: randomUUID(), initializedAt })}\n`;
const rawFile = (id: string, expiresAt: number) => {
  const receivedAt = expiresAt - FRONT_RAW_RETENTION_MS;
  const sha256 = createHash('sha256').update(BYTES).digest('hex');
  return Buffer.concat([Buffer.from(`${JSON.stringify({ v: 1, id, receivedAt, expiresAt, sha256, size: BYTES.length })}\n`), BYTES]);
};
async function folder(path: string, role: FrontRawDir, markerAt: string): Promise<void> {
  await mkdir(path);
  await chmod(path, 0o700);
  await writeFile(join(path, FRONT_RAW_MARKER_FILE), markerText(role, markerAt), { mode: 0o600 });
}

// 실제 파일 시스템 위의 호출 계수·장애 주입·내구 하한 모형. active인 동안(검사 대상 연산)만 세고 바꾼다.
class Rig {
  active = false;
  readonly calls: CallKind[] = [];
  readonly samples: { value: number; lie: boolean }[] = [];
  fired = false;
  lied = false;
  cursor = 0;
  maxTrue = -Infinity;
  jumpTo = 0;
  readonly durable: Record<FrontRawDir, number> = { primary: -Infinity, copy: -Infinity };
  private readonly synced: Record<FrontRawDir, boolean> = { primary: true, copy: true };
  private readonly temp: Record<FrontRawDir, { synced: boolean; closed: boolean }> = { primary: { synced: false, closed: false }, copy: { synced: false, closed: false } };
  constructor(readonly paths: Record<FrontRawDir, string>, readonly fault: Fault, readonly onUnlink: (path: string) => void) {}

  readonly now = (): number => {
    let value = this.cursor++;
    if (this.active) {
      const fault = this.fault;
      if (fault.kind === 'clock' && fault.k === this.samples.length) {
        if (fault.lie !== 'exact') {
          const lie = fault.lie === 'nan' ? Number.NaN : this.maxTrue - 1;
          this.lied = true;
          this.samples.push({ value: lie, lie: true });
          return lie;
        }
        // 시계가 그 순간 기한에 닿는다(이후 표본도 거기서 이어진다). 거짓 표본이 아니다.
        this.cursor = Math.max(this.cursor, this.jumpTo);
        value = this.cursor++;
      }
      this.samples.push({ value, lie: false });
    }
    this.maxTrue = Math.max(this.maxTrue, value);
    return value;
  };
  private role(path: string): FrontRawDir | undefined {
    for (const role of ['primary', 'copy'] as const) if (path === this.paths[role] || path.startsWith(`${this.paths[role]}/`)) return role;
    return undefined;
  }
  private floorOnDisk(role: FrontRawDir): number {
    try {
      return Number((JSON.parse(readFileSync(join(this.paths[role], FRONT_RAW_CLOCK_FILE), 'utf8')) as { seenAt: string }).seenAt);
    } catch { return -Infinity; }
  }
  private async step<T>(kind: CallKind, run: () => Promise<T>, release?: () => Promise<unknown>): Promise<T> {
    if (!this.active) return run();
    const index = this.calls.length;
    this.calls.push(kind);
    const fault = this.fault;
    if (fault.kind !== 'io' || fault.k !== index) return run();
    this.fired = true;
    // close(2)는 오류를 알려도 fd를 푼다. 닫기 장애는 실제로 닫은 뒤 오류를 낸다.
    if (release) await release().catch(() => {});
    throw errno(fault.code);
  }
  private wrap(handle: FileHandle, path: string): FileHandle {
    const role = this.role(path);
    const name = path.split('/').pop();
    const isTemp = name === `${FRONT_RAW_CLOCK_FILE}.tmp`;
    const isClock = name === FRONT_RAW_CLOCK_FILE;
    const isDir = role !== undefined && path === this.paths[role];
    if (isTemp && role) this.temp[role] = { synced: false, closed: false };
    const call = <K extends 'stat' | 'read' | 'write' | 'close'>(key: K) => (handle[key] as (...args: unknown[]) => Promise<unknown>).bind(handle);
    const real = { stat: call('stat'), read: call('read'), write: call('write'), close: call('close') };
    const target = handle as unknown as Record<string, unknown>;
    target.stat = (...args: unknown[]) => this.step('stat', () => real.stat(...args));
    target.read = (...args: unknown[]) => this.step('read', () => real.read(...args));
    target.write = (...args: unknown[]) => this.step('write', () => {
      if (isTemp && role) this.temp[role].synced = false;
      return real.write(...args);
    });
    target.sync = () => this.step('sync', async () => {
      if (!role) return;
      if (isTemp) this.temp[role].synced = true;
      else if (isClock) this.synced[role] = true;
      else if (isDir && this.synced[role]) this.durable[role] = this.floorOnDisk(role);
    });
    target.close = () => this.step('close', async () => {
      await real.close();
      if (isTemp && role) this.temp[role].closed = true;
    }, () => real.close());
    return handle;
  }
  readonly io: FrontRawIo = {
    open: (path, flags, mode) => this.step(flags & constants.O_CREAT ? 'create' : 'open', async () => this.wrap(await open(path, flags, mode), path)),
    link: (from, to) => this.step('link', () => link(from, to)),
    rename: (from, to) => this.step('rename', async () => {
      await rename(from, to);
      const role = this.role(to);
      if (role && to.endsWith(FRONT_RAW_CLOCK_FILE)) this.synced[role] = this.temp[role].synced && this.temp[role].closed;
    }),
    unlink: path => this.step('unlink', async () => { this.onUnlink(path); await unlink(path); }),
    readdir: path => this.step('readdir', () => readdir(path)),
    lstat: path => this.step('lstat', () => lstat(path, { bigint: true })),
    uid: () => process.getuid!(),
  };
  setFloor(role: FrontRawDir, value: number): void { this.durable[role] = value; }
}

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };
const settle = async (run: () => Promise<unknown>): Promise<Outcome> => {
  try { return { ok: true, value: await run() }; } catch (error) { return { ok: false, error }; }
};
const reasonOf = (outcome: Outcome) => (!outcome.ok && outcome.error instanceof FrontRawError ? outcome.error.reason : outcome.ok ? 'ok' : String(outcome.error));
const shape = (value: unknown) => value === null ? 'null' : typeof value !== 'object' ? String(value) : 'ref' in value ? '참조' : 'bytes' in value ? '원문' : 'object';
const describe = (fault: Fault) => fault.kind === 'none' ? '장애 없음' : fault.kind === 'io' ? `호출 ${fault.k} ${fault.code}` : `표본 ${fault.k} ${fault.lie}`;

interface Result { calls: CallKind[]; samples: number; violations: string[] }
async function run(state: State, op: Op, fault: Fault): Promise<Result> {
  const root = await mkdtemp(join(tmpdir(), 'front-raw-fault-'));
  const paths = { primary: join(root, 'primary'), copy: join(root, 'copy') };
  const violations: string[] = [];
  const bad = (message: string) => violations.push(`${state.name} / ${op} / ${describe(fault)}: ${message}`);
  const expiries = new Map<string, number>();
  let deleting = false;
  const rig = new Rig(paths, fault, path => {
    const expiresAt = expiries.get(path.split('/').pop()!);
    if (!deleting || expiresAt === undefined) return;
    const floor = Math.max(rig.durable.primary, rig.durable.copy);
    if (expiresAt > floor) bad(`I2 기한 ${expiresAt}인 원문을 내구 하한 ${floor}에서 지움`);
  });
  const sameDevice = state.same ? () => true : sameInode;
  const make = (now: () => number = rig.now, io: FrontRawIo | undefined = rig.io) =>
    new FrontRawStore({ dir: paths.primary, copyDir: paths.copy, now, io, sameDevice, log: () => {} });
  const opened: FrontRawStore[] = [];
  try {
    for (const role of ['primary', 'copy'] as const) await folder(paths[role], role, state.markerAt);
    const ids = state.files.map(() => randomUUID());
    for (const [index, expiresAt] of state.files.entries()) {
      expiries.set(ids[index]!, expiresAt);
      for (const role of ['primary', 'copy'] as const) await writeFile(join(paths[role], ids[index]!), rawFile(ids[index]!, expiresAt), { mode: 0o600 });
    }
    for (const [index, role] of (['primary', 'copy'] as const).entries()) {
      const floor = state.floors[index];
      if (floor === null || floor === undefined) continue;
      await writeFile(join(paths[role], FRONT_RAW_CLOCK_FILE), clockText(floor), { mode: 0o600 });
      rig.setFloor(role, floor);
    }
    const ref = `front-raw/${ids[0] ?? randomUUID()}`;
    const targetExpiry = state.files[0] ?? state.start + DAY;
    const putAt = Math.max(0, state.start - HOUR);
    rig.jumpTo = op === 'put' ? putAt + FRONT_RAW_RETENTION_MS : targetExpiry;
    let store = make();
    opened.push(store);
    rig.cursor = state.warm ? state.start - 100 : state.start;
    if (state.warm) {
      const warm = await settle(() => store.read(`front-raw/${randomUUID()}`));
      if (!warm.ok || warm.value !== null) bad(`준비 읽기 실패 ${reasonOf(warm)}`);
    }
    rig.cursor = Math.max(rig.cursor, state.start);
    if (op === 'reopen') {
      const closed = await settle(() => store.close());
      if (!closed.ok && !state.same) bad(`준비 닫기 실패 ${reasonOf(closed)}`);
      store = make();
      opened.push(store);
    }
    const lower = Math.max(rig.durable.primary, rig.durable.copy, rig.maxTrue);
    rig.active = true;
    deleting = op !== 'forget';
    const outcome = await settle(() => {
      switch (op) {
        case 'put': return store.put(BYTES, putAt);
        case 'put-expired': return store.put(BYTES, state.start - FRONT_RAW_RETENTION_MS);
        case 'read': case 'reopen': return store.read(ref);
        case 'read-at': return store.read(ref, targetExpiry);
        case 'purge': return store.purgeExpired();
        case 'forget': return store.forget(ref);
        case 'close': return store.close();
      }
    });
    rig.active = false;
    deleting = false;
    const calls = [...rig.calls];
    const samples = rig.samples.length;
    const faulted = rig.fired || rig.lied;
    const reason = reasonOf(outcome);

    // I1·I5: 원문(또는 참조)을 낸 연산의 표본.
    const sampleProblem = (receivedAt: number, expiresAt: number): string | undefined => {
      if (!rig.samples.length) return '표본 없음';
      let previous = -Infinity;
      for (const { value, lie } of rig.samples) {
        if (lie || !Number.isSafeInteger(value) || value < 0) return `믿지 못할 표본 ${value}`;
        if (value < previous) return `표본 후퇴 ${value} < ${previous}`;
        if (value < lower) return `표본 ${value}이 시작 때 하한·앞서 본 시계 ${lower}보다 이름`;
        if (value < receivedAt) return `표본 ${value}이 받은 때 ${receivedAt}보다 이름`;
        if (value >= expiresAt) return `표본 ${value}이 기한 ${expiresAt} 이후`;
        previous = value;
      }
      return undefined;
    };
    if (outcome.ok && outcome.value && typeof outcome.value === 'object' && 'bytes' in outcome.value) {
      const record = outcome.value as unknown as { receivedAt: number; expiresAt: number };
      const problem = sampleProblem(record.receivedAt, record.expiresAt) ?? (op === 'read-at' && targetExpiry >= record.expiresAt ? '넘긴 시각으로 가린 원문을 냄' : undefined);
      if (problem) bad(`I1 원문을 냄: ${problem}`);
    }
    if (outcome.ok && op === 'put') {
      const problem = sampleProblem(putAt, putAt + FRONT_RAW_RETENTION_MS);
      if (problem) bad(`I1 참조를 냄: ${problem}`);
    }
    // I4: 장애가 난 연산은 성공을 알리지 않는다.
    if (faulted) {
      if (outcome.ok && op !== 'close' && op !== 'purge') bad(`I4 장애 뒤 성공(${shape(outcome.value)})`);
      if (outcome.ok && op === 'purge' && (outcome.value as { complete: boolean }).complete) bad('I4 장애 뒤 정리 완료');
      if (reason === 'expired') bad('I4 장애 뒤 expired');
    }
    // 장애 없는 기준 결과.
    if (fault.kind === 'none') {
      const expected = state.same
        ? { put: 'same_device', 'put-expired': 'same_device', read: 'same_device', 'read-at': 'same_device', reopen: 'same_device', forget: 'same_device', purge: 'ok', close: 'ok' }[op]
        : op === 'put-expired' ? 'expired' : 'ok';
      if (reason !== expected) bad(`기준 결과 ${reason}, 기대 ${expected}`);
      if (op === 'purge' && outcome.ok && (outcome.value as { complete: boolean }).complete !== !state.same) bad(`기준 정리 complete=${(outcome.value as { complete: boolean }).complete}`);
    }
    // I3(다음 연산): 장애 뒤의 다음 연산이 성공하면, close()를 기다리지 않고 그때까지 본 시각을 한 하한 이상에 남겼다.
    // 시계를 보지 않는 잊기로 본다(시계를 보는 연산은 자기 표본으로 하한을 올려 이 검사를 가린다).
    if (op !== 'close') {
      const next = await settle(() => store.forget(`front-raw/${randomUUID()}`));
      if (next.ok && Number.isFinite(rig.maxTrue) && Math.max(rig.durable.primary, rig.durable.copy) < rig.maxTrue) {
        bad(`I3 다음 연산(잊기) 성공인데 내구 하한 ${Math.max(rig.durable.primary, rig.durable.copy)} < 본 시각 ${rig.maxTrue}`);
      }
    }
    // I3: 닫기와 다시 열기.
    const closed = op === 'close' ? outcome : await settle(() => store.close());
    const seen = rig.maxTrue;
    if (closed.ok && Number.isFinite(seen) && Math.max(rig.durable.primary, rig.durable.copy) < seen) {
      bad(`I3 닫기 성공인데 내구 하한 ${Math.max(rig.durable.primary, rig.durable.copy)} < 본 시각 ${seen}`);
    }
    if (Number.isFinite(seen) && seen >= 1) {
      if (!closed.ok) {
        // 원래 쌍과 경로를 하나씩 겹치는 두 쌍을 차례로 열고 닫는다(그 쌍들의 표식은 본 시각보다 늦다).
        const late = { primary: join(root, 'late-primary'), copy: join(root, 'late-copy') };
        await folder(late.primary, 'primary', LATE_MARKER_AT);
        await folder(late.copy, 'copy', LATE_MARKER_AT);
        for (const [dir, copyDir] of [[paths.primary, late.copy], [late.primary, paths.copy]] as const) {
          const other = new FrontRawStore({ dir, copyDir, now: () => seen - 1, sameDevice: sameInode, log: () => {} });
          opened.push(other);
          await settle(() => other.purgeExpired());
          await settle(() => other.close());
        }
      }
      const again = make(() => seen - 1, undefined);
      opened.push(again);
      const reopened = await settle(() => again.read(ref));
      if (reasonOf(reopened) !== 'clock_regressed') bad(`I3 다시 연 보관소가 본 시각 ${seen}보다 1ms 이른 시계에 ${reasonOf(reopened)}`);
      await settle(() => again.close());
    }
    return { calls, samples, violations };
  } finally {
    rig.active = false;
    for (const store of opened) await store.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

async function pool<T>(items: T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) await work(items[next++]!);
  }));
}

test('단일 장애 전수 주입: 상태 × 공개 연산 × k(호출·시계 표본)마다 I1~I5와 장애 없는 기준 결과를 지킨다', { timeout: 240_000 }, async () => {
  const started = Date.now();
  const table: { state: string; op: Op; runs: number; violations: string[] }[] = [];
  const all: string[] = [];
  for (const state of STATES) {
    for (const op of OPS) {
      if (op === 'put-expired' && state.start < FRONT_RAW_RETENTION_MS) continue;
      const base = await within(run(state, op, { kind: 'none' }), 20_000);
      const faults: Fault[] = [];
      for (const [k, kind] of base.calls.entries()) {
        faults.push({ kind: 'io', k, code: 'EIO' });
        if (QUOTA_KINDS.has(kind)) faults.push({ kind: 'io', k, code: 'EDQUOT' });
      }
      for (let k = 0; k < base.samples; k++) for (const lie of ['regress', 'nan', 'exact'] as const) faults.push({ kind: 'clock', k, lie });
      const found = [...base.violations];
      await pool(faults, 8, async fault => {
        const result = await within(run(state, op, fault), 20_000).catch((error: unknown) => ({ calls: [], samples: 0, violations: [`${state.name} / ${op} / ${describe(fault)}: 시험 실패 ${String(error)}`] }));
        found.push(...result.violations);
      });
      table.push({ state: state.name, op, runs: faults.length + 1, violations: found });
      all.push(...found);
    }
  }
  const runs = table.reduce((sum, row) => sum + row.runs, 0);
  console.log(`전수 주입: 상태 ${STATES.length} × 연산 ${OPS.length}(0ms 시계는 지난 입력 제외), 실행 ${runs}, 위반 ${all.length}, ${Date.now() - started}ms`);
  const tag = (line: string) => /: (I\d|기준|준비|시험 실패)/.exec(line)?.[1] ?? '기타';
  const tally = (lines: string[]) => {
    const counts = new Map<string, number>();
    for (const line of lines) counts.set(tag(line), (counts.get(tag(line)) ?? 0) + 1);
    return [...counts].map(([key, count]) => `${key} ${count}`).join(' · ') || '-';
  };
  console.log(`전수 주입 위반 내역: ${tally(all)}`);
  for (const row of table) console.log(`전수 주입 | ${row.state} | ${row.op} | 실행 ${row.runs} | 위반 ${row.violations.length} | ${tally(row.violations)}`);
  for (const line of all.slice(0, 40)) console.log(`위반 | ${line}`);
  assert.equal(all.length, 0, all.slice(0, 10).join('\n'));
});
