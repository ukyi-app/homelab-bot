import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, open, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FRONT_RAW_ANCHOR_FILE, FRONT_RAW_CLOCK_FILE, FRONT_RAW_MARKER_FILE, FRONT_RAW_PAIR_FILE, FRONT_RAW_RETENTION_MS, FrontRawError, FrontRawStore } from '../src/front-raw-store.js';
import type { FrontRawDir, FrontRawIo, FrontRawRecord } from '../src/front-raw-store.js';

// 단일 장애 전수 주입. 대표 상태마다 공개 연산 하나를 돌리며, 그 연산의 k번째 파일 시스템 호출(경로 호출과 핸들의 stat·read·write·sync·close)을
// EIO로(쓰기류는 EDQUOT로도) 실패시키거나 k번째 시계 표본 하나를 바꾸고, k를 0부터 장애 없는 기준 실행의 호출·표본 수 끝까지 모두 돈다.
// 시계 변이는 세 종류를 따로 만든다: 그 앞의 가장 늦은 실제 표본보다 1ms 이른 유효한 과거 시각(앞선 표본이 없거나 음수가 되면 만들지 않는다),
// NaN, 그 연산 입력의 정확한 기한으로 건너뛰기(기준 표본이 이미 기한 이상이면 만들지 않는다). 만들지 않은 수는 따로 센다.
// 각 실행은 먼저 예약과 실제를 대조한다: 실제로 실패한 호출의 순번·종류·errno, 실제로 돌려준 시계 표본의 순번·값과 주입 횟수가
// 예약과 같고 정확히 한 번이어야 한다. 주입 지점이 기록하는 값이 아니라 호출자가 받은 결과로 본다(예약값만 적고 다른 값을 돌려주면 위반).
// 표의 실행 수는 실제로 끝난 실행으로 세고, 예약한 장애마다 그것을 실제로 일으킨 실행이 끝났는지 대조한다(빠진 종류가 있으면 위반).
// 그 뒤 불변식을 본다. 시험 자료(상태가 만든 파일의 받은 때·기한, 넘긴 시각)로 판정하고 반환 객체의 시각은 믿지 않는다.
// I1 성공한 읽기·쓰기는 I/O와 시계 표본을 한 순서로 적은 기록에서 첫 I/O 앞에 시작 표본, 마지막 I/O 뒤에 끝 표본이 각각 있다.
//    원문(참조)을 낸 연산은 모든 표본이 유효·비감소이며 표식 이상·받은 때 이상·기한 전·연산 시작 때의 내구 하한과 앞서 본 시계 이상이다.
//    원문 바이트는 넣은 그대로다.
// I2 원문·임시 파일을 지우는 순간, 그 경로가 명시적 잊기의 대상이나 이 실행에서 보관소가 실제로 만든 경로(생성 열기·link가 성공했고
//    그 전에는 없던 것)가 아니면, 미리 둔 파일이고 두 폴더의 내구 하한 중 늦은 것이 그 기한 이상이다(유효한 임시 파일·잊기 대상 밖의
//    형제 파일, 배타 생성이 EEXIST로 실패한 기존 이름도 본다).
// I3 close()나 다음 연산(잊기)이 성공하면 한 폴더 이상의 내구 하한이 이 실행에서 본 가장 늦은 검증된 시계(표식 이상인 실제 표본) 이상이다.
//    성공·실패와 무관하게 다시 연 보관소는 그보다 1ms 이른 시계를 clock_regressed로 거절한다(실패했으면 경로를 하나씩 겹치는 두 쌍을 거친 뒤에도).
// I4 장애가 난 연산은 성공을 알리지 않는다(참조·원문·null·잊기 완료·정리 완료·expired 없음). 주입한 errno를 그대로 알린 오류의 사유는
//    EDQUOT면 no_space, EIO면 io다. expired·expired_during_write·끝에 만료를 본 null을 돌려주는 순간 두 표식을 읽어 닫기까지 마쳤고
//    두 내구 하한이 모두 그 연산에서 본 시계 이상이다. 하한 쓰기 시도(임시 하한 파일 생성 열기)는 실행 내내, 두 표식을 마지막으로 읽은
//    뒤의 장치 비교가 "다름"일 때만 있다. 같은 장치이거나 한쪽 표식을 읽지 못해 비교하지 못한 연산은 시도 0회다.
// I5 성공한 연산 바로 뒤 같은 인스턴스에 그 연산의 끝 표본보다 1ms 이른 시계를 주면 clock_regressed다.
// 장애 없는 실행은 시험 자료로 정한 기준 결과를 낸다: 사유, 원문 바이트(또는 null)·참조·잊기 반환값·정리 완료 여부와 삭제 수, 연산 뒤
// 두 폴더에 남은 이름(정리는 완료할 수 있을 때만 만료된 파일을 지우고 나머지를 남긴다). 지나치게 닫는 구현과 아무것도 하지 않는 구현을 함께 잡는다.
// 내구 하한은 이 시험의 I/O 층이 따로 센다: 하한 파일 내용이 fsync되고(임시 파일이면 닫기까지 성공한 뒤 rename) 그 폴더의 디렉터리 fsync가
// 성공해야 내구다. 실행 시간 때문에 실제 fsync는 부르지 않는다.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MARKER_AT = '2026-12-01T00:00:00Z';
// 경로를 하나씩 겹치는 쌍에 쓰는 표식. 이 시험의 어느 시계보다 늦다(그 쌍은 앞 쌍의 시각을 믿지 못한다).
const LATE_MARKER_AT = '2027-06-01T00:00:00Z';
const S0 = Date.UTC(2026, 11, 11);
// 시작 시계보다 하루 늦은 표식(설치 뒤 시계가 되감긴 경우).
const FUTURE_MARKER_AT = '2026-12-12T00:00:00Z';
const BYTES = Buffer.from('{"v":1,"request":"전수 주입 원문","quoted":[]}');
const QUOTA_KINDS = new Set<CallKind>(['create', 'link', 'rename', 'write', 'sync', 'close']);
const OPS = ['put', 'put-expired', 'read', 'read-at', 'read-early-at', 'held', 'purge', 'forget', 'close', 'reopen'] as const;
const READS = new Set<Op>(['read', 'read-at', 'read-early-at', 'held', 'reopen']);
const PROBED = new Set<Op>(['put', 'read', 'read-at', 'read-early-at', 'held', 'reopen', 'purge']);
const ROLES = ['primary', 'copy'] as const;
type Op = typeof OPS[number];
type CallKind = 'lstat' | 'open' | 'create' | 'link' | 'rename' | 'unlink' | 'readdir' | 'stat' | 'read' | 'write' | 'sync' | 'close';
type Lie = 'past' | 'nan' | 'exact';
type Fault = { kind: 'none' } | { kind: 'io'; k: number; call: CallKind; code: 'EIO' | 'EDQUOT' } | { kind: 'clock'; k: number; lie: Lie; value: number };
// 검사 대상 연산의 순서 기록. io는 그 호출의 순번과 실제로 던진 errno, clock은 표본 순번·호출자가 받은 값·주입 여부다.
type Event = { t: 'io'; index: number; kind: CallKind; failed?: string } | { t: 'clock'; index: number; value: number; injected: boolean; lie: boolean };
// 실행 전체의 표식·장치·하한 쓰기 기록(원칙 4 판정용). marker는 표식을 읽고 닫기까지 성공한 때다.
type Trail = { t: 'marker'; role: FrontRawDir } | { t: 'device'; same: boolean } | { t: 'floor-write'; role: FrontRawDir };
// files[0]이 읽기·잊기 대상이고 나머지는 형제 파일이다. temps는 머리가 온전한 임시 파일의 기한이다.
interface State { name: string; start: number; warm: boolean; same: boolean; markerAt: string; files: number[]; temps: number[]; floors: [number | null, number | null] }

// 빈 쌍·정상 쌍(형제·만료·유효 임시 파일 포함)·만료 직전(끝 표본에 만료)·만료 정각(시작 표본이 기한)·하한 한쪽만 최신·
// 두 하한 사이의 시계(늦은 하한보다 이르다)·표식보다 이른 시계·같은 장치, 그리고 0ms 시계.
// 빈 쌍·정상 쌍·만료 직전은 연산 전에 같은 인스턴스가 읽기 한 번을 마친 상태다(끝 표본을 기억하는지 본다).
const STATES: State[] = [
  { name: '빈 쌍', start: S0, warm: true, same: false, markerAt: MARKER_AT, files: [], temps: [], floors: [null, null] },
  { name: '정상 쌍', start: S0, warm: true, same: false, markerAt: MARKER_AT, files: [S0 + DAY, S0 + 2 * DAY, S0 - HOUR], temps: [S0 + DAY], floors: [S0 - HOUR, S0 - HOUR] },
  { name: '만료 직전', start: S0, warm: true, same: false, markerAt: MARKER_AT, files: [S0 + 1], temps: [], floors: [S0 - HOUR, S0 - HOUR] },
  { name: '만료 정각', start: S0, warm: false, same: false, markerAt: MARKER_AT, files: [S0], temps: [], floors: [S0 - HOUR, S0 - HOUR] },
  { name: '하한 한쪽만 최신', start: S0, warm: false, same: false, markerAt: MARKER_AT, files: [S0 + DAY], temps: [], floors: [S0 - 7 * DAY, S0 - HOUR] },
  { name: '하한 사이 시계', start: S0, warm: false, same: false, markerAt: MARKER_AT, files: [S0 + DAY], temps: [], floors: [S0 - HOUR, S0 + HOUR] },
  { name: '표식보다 이른 시계', start: S0, warm: false, same: false, markerAt: FUTURE_MARKER_AT, files: [S0 + DAY], temps: [], floors: [S0 - HOUR, S0 - HOUR] },
  { name: '같은 장치', start: S0, warm: false, same: true, markerAt: MARKER_AT, files: [S0 + DAY], temps: [], floors: [S0 - HOUR, S0 - HOUR] },
  { name: '0ms 시계', start: 0, warm: false, same: false, markerAt: '1970-01-01T00:00:00Z', files: [], temps: [], floors: [null, null] },
];
// 미리 둘 파일 이름은 상태마다 고정한다. 목록(readdir) 순서가 이름에 따라 달라, 실행마다 이름이 바뀌면 같은 k가 다른 호출에 맞는다.
const NAMES = new Map(STATES.map(state => [state.name, { files: state.files.map(() => randomUUID()), temps: state.temps.map(() => randomUUID()) }]));
const putAtOf = (state: State) => Math.max(0, state.start - HOUR);
const earlyAtOf = (state: State) => Math.max(0, state.start - 1);
// 그 연산 입력의 기한. 쓰기는 이번 입력, 읽기·정리는 대상 파일이다. 지난 입력은 시작 표본이 이미 기한이라 건너뛸 곳이 없다.
const deadlineOf = (state: State, op: Op): number | undefined =>
  op === 'put' ? putAtOf(state) + FRONT_RAW_RETENTION_MS : READS.has(op) || op === 'purge' ? state.files[0] : undefined;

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
const nameOf = (path: string) => path.split('/').pop()!;
const META = new Set([FRONT_RAW_MARKER_FILE, ...[FRONT_RAW_CLOCK_FILE, FRONT_RAW_PAIR_FILE, FRONT_RAW_ANCHOR_FILE].flatMap(name => [name, `${name}.tmp`])]);
// 커널 가동 시간의 가짜. 부를 때마다 새 부팅에 아주 긴 가동 시간이라 어느 시계도 의심하지 않는다. 시계 확인 자체는 front-raw-safety 시험이 본다.
const anyClock = () => ({ boot: randomUUID(), ms: 2 ** 52 });

// 실제 파일 시스템 위의 호출 계수·장애 주입·내구 하한 모형. active인 동안(검사 대상 연산)만 세고 바꾸며, I/O와 시계 표본을 한 순서로 적는다.
class Rig {
  active = false;
  readonly calls: CallKind[] = [];
  readonly events: Event[] = [];
  // 검사 대상 연산이 받은 표본(바꾼 값 포함).
  readonly samples: number[] = [];
  // 실행 전체에서 시계가 실제로 낸 값(바꾼 값과 시험이 따로 넣은 값 제외).
  readonly truth: number[] = [];
  readonly trail: Trail[] = [];
  readonly breaches: string[] = [];
  // 주입 지점을 지난 횟수(I/O·시계). 예약 대조는 이것과 순서 기록의 실제 결과를 함께 본다.
  injections = 0;
  cursor = 0;
  // 다음 표본 하나를 이 값으로 준다(성공 직후의 끝−1ms 확인). 실제 시계가 아니다.
  probe: number | undefined;
  floorWrites = 0;
  forgetTarget: string | undefined;
  readonly created = new Set<string>();
  readonly markersClosed: Record<FrontRawDir, number> = { primary: 0, copy: 0 };
  readonly durable: Record<FrontRawDir, number> = { primary: -Infinity, copy: -Infinity };
  private readonly synced: Record<FrontRawDir, boolean> = { primary: true, copy: true };
  private readonly temp: Record<FrontRawDir, { synced: boolean; closed: boolean }> = { primary: { synced: false, closed: false }, copy: { synced: false, closed: false } };
  constructor(readonly paths: Record<FrontRawDir, string>, readonly fault: Fault, readonly onUnlink: (path: string) => void) {}

  // 기록은 주입 지점 밖에서 호출자가 받을 값으로 한다. 주입 지점이 무엇을 적든 실제로 돌려준 값이 대조 대상이다.
  readonly now = (): number => {
    if (this.probe !== undefined) {
      const value = this.probe;
      this.probe = undefined;
      return value;
    }
    const index = this.samples.length;
    const { value, injected, lie } = this.sample(index);
    if (this.active) {
      this.samples.push(value);
      this.events.push({ t: 'clock', index, value, injected, lie });
    }
    if (!lie) this.truth.push(value);
    return value;
  };
  private sample(index: number): { value: number; injected: boolean; lie: boolean } {
    const value = this.cursor++;
    const fault = this.fault;
    if (!this.active || fault.kind !== 'clock' || fault.k !== index) return { value, injected: false, lie: false };
    this.injections++;
    if (fault.lie !== 'exact') return { value: fault.value, injected: true, lie: true };
    // 시계가 그 순간 기한에 닿는다(이후 표본도 거기서 이어진다). 거짓 표본이 아니다.
    this.cursor = fault.value + 1;
    return { value: fault.value, injected: true, lie: false };
  }
  private role(path: string): FrontRawDir | undefined {
    for (const role of ROLES) if (path === this.paths[role] || path.startsWith(`${this.paths[role]}/`)) return role;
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
    const event: Event = { t: 'io', index, kind };
    this.events.push(event);
    const fault = this.fault;
    if (fault.kind !== 'io' || fault.k !== index) return run();
    this.injections++;
    event.failed = fault.code;
    // close(2)는 오류를 알려도 fd를 푼다. 닫기 장애는 실제로 닫은 뒤 오류를 낸다.
    if (release) await release().catch(() => {});
    throw errno(fault.code);
  }
  private wrap(handle: FileHandle, path: string): FileHandle {
    const role = this.role(path);
    const name = nameOf(path);
    const isTemp = name === `${FRONT_RAW_CLOCK_FILE}.tmp`;
    const isClock = name === FRONT_RAW_CLOCK_FILE;
    const isMarker = name === FRONT_RAW_MARKER_FILE;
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
      if (isMarker && role) {
        this.trail.push({ t: 'marker', role });
        if (this.active) this.markersClosed[role]++;
      }
    }, () => real.close());
    return handle;
  }
  readonly io: FrontRawIo = {
    open: async (path, flags, mode) => {
      const creating = (flags & constants.O_CREAT) !== 0;
      if (creating && nameOf(path) === `${FRONT_RAW_CLOCK_FILE}.tmp`) this.floorWrite(path);
      // 배타 생성이 아니면 이미 있던 파일을 여는 것일 수 있다. 그 경로는 이번에 만든 것이 아니다.
      const existed = creating && !(flags & constants.O_EXCL) && await lstat(path).then(() => true, () => false);
      const handle = await this.step(creating ? 'create' : 'open', async () => this.wrap(await open(path, flags, mode), path));
      // 폐기 예외는 생성이 성공한 뒤에만 준다(EEXIST로 실패한 기존 이름은 보관소가 만든 것이 아니다).
      if (creating && !existed) this.created.add(path);
      return handle;
    },
    link: async (from, to) => {
      await this.step('link', () => link(from, to));
      this.created.add(to);
    },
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
  // 보관소에 주는 장치 판정. 판정할 때마다 결과를 기록한다(두 폴더를 모두 열었을 때만 불린다).
  device(base: (primary: BigIntStats, copy: BigIntStats) => boolean): (primary: BigIntStats, copy: BigIntStats) => boolean {
    return (primary, copy) => {
      const same = base(primary, copy);
      this.trail.push({ t: 'device', same });
      return same;
    };
  }
  // 하한 쓰기 시도. 두 표식을 마지막으로 읽은 뒤에 장치가 다르다고 판정했어야 한다(원칙 4).
  private floorWrite(path: string): void {
    this.floorWrites++;
    const role = this.role(path) ?? 'primary';
    const last = (match: (entry: Trail) => boolean) => this.trail.findLastIndex(match);
    const device = last(entry => entry.t === 'device');
    const markers = ROLES.map(r => last(entry => entry.t === 'marker' && entry.role === r));
    const verdict = this.trail[device];
    if (device < 0 || markers.some(index => index < 0 || index > device) || verdict?.t !== 'device' || verdict.same) {
      this.breaches.push(`I4 장치가 다름을 확인하기 전 ${role} 하한 쓰기 시도(${device < 0 ? '비교 없음' : verdict?.t === 'device' && verdict.same ? '같은 장치' : '비교 뒤 표식을 다시 읽고 비교하지 못함'})`);
    }
    this.trail.push({ t: 'floor-write', role });
  }
}

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };
const settle = async (run: () => Promise<unknown>): Promise<Outcome> => {
  try { return { ok: true, value: await run() }; } catch (error) { return { ok: false, error }; }
};
const reasonOf = (outcome: Outcome) => (!outcome.ok && outcome.error instanceof FrontRawError ? outcome.error.reason : outcome.ok ? 'ok' : String(outcome.error));
const isRecord = (value: unknown): value is FrontRawRecord => typeof value === 'object' && value !== null && 'bytes' in value;
const shape = (value: unknown) => value === null ? 'null' : typeof value !== 'object' ? String(value) : 'ref' in value ? '참조' : 'bytes' in value ? '원문' : 'object';
const describe = (fault: Fault) => fault.kind === 'none' ? '장애 없음' : fault.kind === 'io' ? `호출 ${fault.k} ${fault.call} ${fault.code}` : `표본 ${fault.k} ${fault.lie} ${fault.value}`;

// 장애 없는 기준 결과. 시험 자료(상태·연산·기준 실행의 표본)만으로 정한다.
type Expected = { reason: string; value?: 'ref' | 'bytes' | 'held' | 'null' | boolean };
function expected(state: State, op: Op, samples: number[]): Expected {
  const markerLate = Date.parse(state.markerAt) > state.start;
  const floorAhead = state.floors.some(floor => floor !== null && floor > state.start);
  const has = state.files.length > 0;
  if (op === 'close') return { reason: 'ok' };
  if (op === 'forget') return state.same ? { reason: 'same_device' } : { reason: 'ok', value: has };
  if (op === 'purge') return { reason: 'ok', value: !state.same && !markerLate && !floorAhead };
  if (state.same) return { reason: 'same_device' };
  if (markerLate || floorAhead) return { reason: 'clock_regressed' };
  if (op === 'put') return { reason: 'ok', value: 'ref' };
  if (op === 'put-expired') return { reason: 'expired' };
  const visible = has && op !== 'read-at' && Math.max(...samples) < state.files[0]!;
  return { reason: 'ok', value: !visible ? 'null' : op === 'held' ? 'held' : 'bytes' };
}

// observed: 이 실행에서 실제로 일어난 주입(describe와 같은 꼴). 끝나지 못한 실행은 비어 있다.
interface Result { calls: CallKind[]; samples: number[]; before: number; violations: string[]; observed: string[] }
async function run(state: State, op: Op, fault: Fault): Promise<Result> {
  const root = await mkdtemp(join(tmpdir(), 'front-raw-fault-'));
  const paths = { primary: join(root, 'primary'), copy: join(root, 'copy') };
  const violations: string[] = [];
  const bad = (message: string) => violations.push(`${state.name} / ${op} / ${describe(fault)}: ${message}`);
  const markerTime = Date.parse(state.markerAt);
  // 미리 둔 이름(최종·임시)과 그 기한.
  const kept = new Map<string, number>();
  const rig = new Rig(paths, fault, path => {
    const name = nameOf(path);
    if (name === rig.forgetTarget || rig.created.has(path)) return;
    const expiresAt = kept.get(name);
    if (expiresAt === undefined) return bad(`I2 보존 대상 밖의 이름 ${name.startsWith('.') ? '임시' : '최종'} 파일을 지움`);
    const floor = Math.max(rig.durable.primary, rig.durable.copy);
    if (expiresAt > floor) bad(`I2 기한 ${expiresAt}인 ${name.startsWith('.') ? '임시' : '최종'} 파일을 내구 하한 ${floor}에서 지움`);
  });
  const plainDevice = state.same ? () => true : sameInode;
  // 장치 판정 기록은 이 실행의 I/O 층을 쓰는 보관소에만 단다(표식 읽기도 그 층에서만 보인다).
  const make = (now: () => number = rig.now, io: FrontRawIo | undefined = rig.io) =>
    new FrontRawStore({ dir: paths.primary, copyDir: paths.copy, now, io, sameDevice: io === rig.io ? rig.device(plainDevice) : plainDevice, uptime: anyClock, log: () => {} });
  const listing = async () => {
    const names: Record<FrontRawDir, string[]> = { primary: [], copy: [] };
    for (const role of ROLES) names[role] = (await readdir(paths[role])).filter(name => !META.has(name)).sort();
    return names;
  };
  const opened: FrontRawStore[] = [];
  try {
    for (const role of ROLES) await folder(paths[role], role, state.markerAt);
    const { files: ids, temps } = NAMES.get(state.name)!;
    const seeded: [string, string, number][] = [
      ...state.files.map((expiresAt, index) => [ids[index]!, ids[index]!, expiresAt] as [string, string, number]),
      ...state.temps.map((expiresAt, index) => [`.${temps[index]!}.tmp`, temps[index]!, expiresAt] as [string, string, number]),
    ];
    for (const [name, id, expiresAt] of seeded) {
      kept.set(name, expiresAt);
      for (const role of ROLES) await writeFile(join(paths[role], name), rawFile(id, expiresAt), { mode: 0o600 });
    }
    for (const [index, role] of ROLES.entries()) {
      const floor = state.floors[index];
      if (floor === null || floor === undefined) continue;
      await writeFile(join(paths[role], FRONT_RAW_CLOCK_FILE), clockText(floor), { mode: 0o600 });
      rig.setFloor(role, floor);
    }
    const target = ids[0] ?? randomUUID();
    const ref = `front-raw/${target}`;
    const targetExpiry = state.files[0];
    const putAt = putAtOf(state);
    const maskAt = targetExpiry ?? state.start + DAY;
    const earlyAt = earlyAtOf(state);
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
      if (!closed.ok) bad(`준비 닫기 실패 ${reasonOf(closed)}`);
      store = make();
      opened.push(store);
    }
    const before = Math.max(-Infinity, ...rig.truth);
    const lower = Math.max(rig.durable.primary, rig.durable.copy, before);
    const namesBefore = await listing();
    rig.active = true;
    if (op === 'forget') rig.forgetTarget = target;
    const outcome = await settle(() => {
      switch (op) {
        case 'put': return store.put(BYTES, putAt);
        case 'put-expired': return store.put(BYTES, state.start - FRONT_RAW_RETENTION_MS);
        case 'read': case 'reopen': return store.read(ref);
        case 'read-at': return store.read(ref, maskAt);
        case 'read-early-at': return store.read(ref, earlyAt);
        // 없음은 읽기의 null과 같은 자리에서 본다.
        case 'held': return store.held(ref, targetExpiry ?? state.start + DAY).then(held => held ? 'held' : null);
        case 'purge': return store.purgeExpired();
        case 'forget': return store.forget(ref);
        case 'close': return store.close();
      }
    });
    rig.active = false;
    rig.forgetTarget = undefined;
    const calls = [...rig.calls];
    const samples = [...rig.samples];
    const events = [...rig.events];
    const proof = { ...rig.durable };
    const markers = { ...rig.markersClosed };
    const reason = reasonOf(outcome);
    // 이 연산에서 표식 이상인 실제 표본 중 가장 늦은 것.
    const opSeen = Math.max(-Infinity, ...events.flatMap(event => event.t === 'clock' && !event.lie && event.value >= markerTime ? [event.value] : []));

    // 예약과 실제 대조: 실제로 실패한 호출(순번·종류·errno)과 실제로 돌려준 주입 표본(순번·값), 주입 횟수.
    const failedCalls = events.flatMap(event => event.t === 'io' && event.failed !== undefined ? [event] : []);
    const injectedSamples = events.flatMap(event => event.t === 'clock' && event.injected ? [event] : []);
    const injections = rig.injections;
    const observed = [...failedCalls.map(event => `호출 ${event.index} ${event.kind} ${event.failed}`),
      ...injectedSamples.map(event => `표본 ${event.index} ${fault.kind === 'clock' ? fault.lie : '?'} ${event.value}`)];
    if (fault.kind === 'none') {
      if (observed.length || injections) bad(`주입 예약 없는 실행에서 ${observed.join(', ') || `주입 ${injections}회`}`);
    } else if (injections !== 1 || observed.length !== 1) {
      bad(`주입 예약 1회, 실제 주입 ${injections}회·실제 결과 ${observed.length}건(${observed.join(', ') || '없음'})`);
    } else if (fault.kind === 'io') {
      const [call] = failedCalls;
      if (!call || call.index !== fault.k || call.kind !== fault.call || call.failed !== fault.code) {
        bad(`주입 실제 실패 ${observed[0]}, 예약 ${describe(fault)}`);
      }
    } else {
      const [sample] = injectedSamples;
      if (!sample || sample.index !== fault.k || !Object.is(sample.value, fault.value)) bad(`주입 실제 표본 ${observed[0]}, 예약 ${describe(fault)}`);
    }

    // 끝 표본에서 만료를 보고 낸 null. 그 뒤의 I/O는 본 시각을 하한에 남기는 기록이라 아래 I4가 따로 본다.
    const expiryNull = outcome.ok && outcome.value === null && READS.has(op) && targetExpiry !== undefined && opSeen >= targetExpiry;
    // I1: 성공한 읽기·쓰기의 순서 기록에 시작 표본(첫 I/O 앞)과 끝 표본(마지막 I/O 뒤, 끝에 만료를 본 null이면 첫 I/O 뒤)이 각각 있다.
    if (outcome.ok && (op === 'put' || READS.has(op))) {
      const kinds = events.map(event => event.t);
      const firstIo = kinds.indexOf('io');
      const lastIo = kinds.lastIndexOf('io');
      if (firstIo < 0) bad('I1 I/O 없이 성공');
      else {
        if (!kinds.slice(0, firstIo).includes('clock')) bad(`I1 ${shape(outcome.value)}을 낸 연산의 첫 I/O 앞 시작 표본 없음`);
        if (!kinds.slice((expiryNull ? firstIo : lastIo) + 1).includes('clock')) bad(`I1 ${shape(outcome.value)}을 낸 연산의 ${expiryNull ? '첫' : '마지막'} I/O 뒤 끝 표본 없음`);
      }
    }
    // I1: 시험 자료의 받은 때·기한과 순서 기록으로 본다.
    const unusable = (receivedAt: number, expiresAt: number, at?: number): string | undefined => {
      const clocks = events.flatMap(event => event.t === 'clock' ? [event] : []);
      if (!clocks.length) return '표본 없음';
      let previous = -Infinity;
      for (const event of clocks) {
        const { value } = event;
        if (event.lie || !Number.isSafeInteger(value) || value < 0) return `믿지 못할 표본 ${value}`;
        if (value < previous) return `표본 후퇴 ${value} < ${previous}`;
        if (value < lower) return `표본 ${value}이 시작 때 하한·앞서 본 시계 ${lower}보다 이름`;
        if (value < markerTime) return `표본 ${value}이 표식 ${markerTime}보다 이름`;
        if (value < receivedAt) return `표본 ${value}이 받은 때 ${receivedAt}보다 이름`;
        if (value >= expiresAt) return `표본 ${value}이 기한 ${expiresAt} 이후`;
        previous = value;
      }
      if (at !== undefined && at >= expiresAt) return '넘긴 시각으로 가린 원문을 냄';
      return undefined;
    };
    if (outcome.ok && isRecord(outcome.value)) {
      const at = op === 'read-at' ? maskAt : op === 'read-early-at' ? earlyAt : undefined;
      const problem = targetExpiry === undefined ? '없는 파일'
        : !BYTES.equals(outcome.value.bytes) ? '원문 바이트가 다름'
        : unusable(targetExpiry - FRONT_RAW_RETENTION_MS, targetExpiry, at);
      if (problem) bad(`I1 원문을 냄: ${problem}`);
    }
    if (outcome.ok && outcome.value === 'held') {
      const problem = targetExpiry === undefined ? '없는 파일' : unusable(targetExpiry - FRONT_RAW_RETENTION_MS, targetExpiry);
      if (problem) bad(`I1 남아 있다고 함: ${problem}`);
    }
    if (outcome.ok && op === 'put') {
      const problem = unusable(putAt, putAt + FRONT_RAW_RETENTION_MS);
      if (problem) bad(`I1 참조를 냄: ${problem}`);
    }
    // I4: 장애가 난 연산은 성공을 알리지 않고, 주입한 errno는 그 사유로 알린다.
    const faulted = (fault.kind === 'io' && failedCalls.length > 0) || (fault.kind === 'clock' && fault.lie !== 'exact');
    if (faulted) {
      if (outcome.ok && op !== 'close' && op !== 'purge') bad(`I4 장애 뒤 성공(${shape(outcome.value)})`);
      if (outcome.ok && op === 'purge' && (outcome.value as { complete: boolean }).complete) bad('I4 장애 뒤 정리 완료');
      if (reason === 'expired') bad('I4 장애 뒤 expired');
    }
    if (fault.kind === 'io' && !outcome.ok && outcome.error instanceof FrontRawError && outcome.error.code === fault.code) {
      const want = fault.code === 'EDQUOT' ? 'no_space' : 'io';
      if (reason !== want) bad(`I4 ${fault.code}를 ${reason}로 알림(기대 ${want})`);
    }
    // I4: 만료를 알리는 순간의 근거.
    if (reason === 'expired' || reason === 'expired_during_write' || expiryNull) {
      const label = expiryNull ? '끝 만료 null' : reason;
      if (!Number.isFinite(opSeen)) bad(`I4 검증한 표본 없이 ${label}`);
      for (const role of ROLES) {
        if (!markers[role]) bad(`I4 ${role} 표식을 읽지 않고 ${label}`);
        if (proof[role] < opSeen) bad(`I4 ${label}인데 ${role} 내구 하한 ${proof[role]} < 본 시각 ${opSeen}`);
      }
    }
    // I3(같은 연산): 두 표식을 읽은 뒤 지우기 단계에서 실패한 잊기도, 돌아오기 전에 그때까지 본 시각을 두 하한에 따로 남긴다.
    if (op === 'forget' && !outcome.ok && outcome.error instanceof FrontRawError && ['unlink', 'dirsync'].includes(outcome.error.stage)
      && markers.primary && markers.copy) {
      const seen = Math.max(-Infinity, ...rig.truth.filter(value => value >= markerTime));
      for (const role of ROLES) if (proof[role] < seen) bad(`I3 지우기에서 실패한 잊기 뒤 ${role} 내구 하한 ${proof[role]} < 본 시각 ${seen}`);
    }
    // 폐기를 마쳤다고 알린 쓰기는 두 폴더에 이번에 만든 이름을 남기지 않는다.
    if (op === 'put' && !outcome.ok && outcome.error instanceof FrontRawError && outcome.error.discarded) {
      const after = await listing();
      for (const role of ROLES) {
        if (after[role].some(name => !namesBefore[role].includes(name))) bad(`I4 discarded인데 ${role}에 만든 이름이 남음`);
      }
    }
    // 장애 없는 기준 결과: 사유·값·연산 뒤 두 폴더의 이름.
    if (fault.kind === 'none') {
      const want = expected(state, op, samples);
      if (reason !== want.reason) bad(`기준 결과 ${reason}, 기대 ${want.reason}`);
      else if (outcome.ok && want.value !== undefined) {
        const value = outcome.value;
        const got = op === 'purge' ? (value as { complete: boolean }).complete : op === 'forget' ? value
          : value === null ? 'null' : isRecord(value) ? (BYTES.equals(value.bytes) ? 'bytes' : '다른 바이트') : shape(value) === '참조' ? 'ref' : shape(value);
        if (got !== want.value) bad(`기준 값 ${String(got)}, 기대 ${String(want.value)}`);
      }
      const gone = new Set<string>();
      if (op === 'forget') gone.add(target);
      if (op === 'purge' && outcome.ok) {
        // 장치·표식·하한과 시계가 모두 맞을 때만 지운다. 하나라도 어긋나면 기한이 지난 것도 남긴다.
        const cut = want.value === true ? samples[0]! : -Infinity;
        for (const [name, expiresAt] of kept) if (expiresAt <= cut) gone.add(name);
        // 반환한 삭제 수는 두 폴더에서 기대한 삭제의 합이다.
        const purged = ROLES.reduce((sum, role) => sum + namesBefore[role].filter(name => gone.has(name)).length, 0);
        const got = (outcome.value as { purged: number }).purged;
        if (got !== purged) bad(`기준 삭제 수 ${got}, 기대 ${purged}`);
      }
      const added = op === 'put' && outcome.ok ? [(outcome.value as { ref: string }).ref.split('/')[1]!] : [];
      const after = await listing();
      for (const role of ROLES) {
        const want = [...namesBefore[role].filter(name => !gone.has(name)), ...added].sort();
        if (JSON.stringify(after[role]) !== JSON.stringify(want)) bad(`기준 ${role} 이름 ${after[role].length}개가 기대 ${want.length}개와 다름`);
      }
    }
    // I5: 성공 직후 같은 인스턴스에 끝 표본보다 1ms 이른 시계.
    if (outcome.ok && PROBED.has(op) && Number.isFinite(opSeen) && opSeen >= 1) {
      rig.probe = opSeen - 1;
      const probe = await settle(() => store.read(`front-raw/${randomUUID()}`));
      if (rig.probe !== undefined) {
        rig.probe = undefined;
        bad('I5 끝−1ms 시계를 보지 않음');
      }
      if (reasonOf(probe) !== 'clock_regressed') bad(`I5 끝 표본 ${opSeen}보다 1ms 이른 시계에 ${reasonOf(probe)}`);
    }
    // 이 실행에서 본 검증된 시계(표식 이상인 실제 표본) 중 가장 늦은 것.
    const seenNow = () => Math.max(-Infinity, ...rig.truth.filter(value => value >= markerTime));
    // I3(다음 연산): 장애 뒤의 다음 연산이 성공하면, close()를 기다리지 않고 그때까지 본 시각을 한 하한 이상에 남겼다.
    // 시계를 보지 않는 잊기로 본다(시계를 보는 연산은 자기 표본으로 하한을 올려 이 검사를 가린다).
    if (op !== 'close') {
      const unused = randomUUID();
      rig.forgetTarget = unused;
      const next = await settle(() => store.forget(`front-raw/${unused}`));
      rig.forgetTarget = undefined;
      const seen = seenNow();
      if (next.ok && Number.isFinite(seen) && Math.max(rig.durable.primary, rig.durable.copy) < seen) {
        bad(`I3 다음 연산(잊기) 성공인데 내구 하한 ${Math.max(rig.durable.primary, rig.durable.copy)} < 본 시각 ${seen}`);
      }
    }
    // I3: 닫기와 다시 열기.
    const closed = op === 'close' ? outcome : await settle(() => store.close());
    const seen = seenNow();
    if (closed.ok && Number.isFinite(seen) && Math.max(rig.durable.primary, rig.durable.copy) < seen) {
      bad(`I3 닫기 성공인데 내구 하한 ${Math.max(rig.durable.primary, rig.durable.copy)} < 본 시각 ${seen}`);
    }
    if (state.same && rig.floorWrites) bad(`I4 같은 장치 쌍에 하한 쓰기 ${rig.floorWrites}회`);
    for (const breach of rig.breaches) bad(breach);
    if (Number.isFinite(seen) && seen >= 1) {
      if (!closed.ok) {
        // 원래 쌍과 경로를 하나씩 겹치는 두 쌍을 차례로 열고 닫는다(그 쌍들의 표식은 본 시각보다 늦다).
        const late = { primary: join(root, 'late-primary'), copy: join(root, 'late-copy') };
        await folder(late.primary, 'primary', LATE_MARKER_AT);
        await folder(late.copy, 'copy', LATE_MARKER_AT);
        for (const [dir, copyDir] of [[paths.primary, late.copy], [late.primary, paths.copy]] as const) {
          const other = new FrontRawStore({ dir, copyDir, now: () => seen - 1, sameDevice: sameInode, uptime: anyClock, log: () => {} });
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
    return { calls, samples, before, violations, observed };
  } finally {
    rig.active = false;
    for (const store of opened) await store.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

// 시간 초과로 끝난 시험이 남은 경우를 계속 꺼내면 다음 상태 시험과 flock 자식 프로세스가 겹쳐 그 시험까지 느려진다.
// 중단 신호를 받으면 돌던 실행만 마치고 새 경우는 꺼내지 않는다.
async function pool<T>(items: T[], size: number, signal: AbortSignal, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length && !signal.aborted) await work(items[next++]!);
  }));
}

type Row = { state: string; op: Op; runs: number; io: number; lies: Record<Lie, number>; skipped: number; violations: string[] };
const tag = (line: string) => /: (I\d|주입|기준|준비|시험 실패)/.exec(line)?.[1] ?? '기타';
const tally = (lines: string[]) => {
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(tag(line), (counts.get(tag(line)) ?? 0) + 1);
  return [...counts].map(([key, count]) => `${key} ${count}`).join(' · ') || '-';
};
// 모든 상태의 표. 상태별 시험이 끝날 때마다 채우고, 파일 끝에 합계를 한 번 적는다.
const table: Row[] = [];
let spent = 0;

// 상태마다 시험을 따로 둔다. 보관소 인스턴스의 첫 연산이 두 폴더 잠금마다 flock 자식 프로세스를 띄워(실행당 약 4번, 전체 약 2만 7천 번)
// 부모 프로세스를 복제하는 동안 이벤트 루프가 멈춘다. 그 시간이 시험 대부분이라 한 시험에 모으면 다른 시험 파일과 CPU를 나눌 때
// 시간 제한을 넘는다. 잠금은 가짜로 바꾸지 않는다: 보관소가 잠금 핸들을 놓지 않으면 같은 실행에서 다시 연 보관소가 실제 flock에
// 막혀 in_use로 드러나는데, 가짜 잠금이면 그대로 지나간다.
// 경우 생성과 예약 대조는 상태 × 연산 단위라 시험 경계와 무관하다.
for (const state of STATES) {
  test(`단일 장애 전수 주입(${state.name}): 공개 연산 × k(호출·시계 표본)마다 예약한 장애가 일어나고 I1~I5와 장애 없는 기준 결과를 지킨다`, { timeout: 240_000 }, async t => {
    const started = Date.now();
    const rows: Row[] = [];
    for (const op of OPS) {
      t.signal.throwIfAborted();
      if (op === 'put-expired' && state.start < FRONT_RAW_RETENTION_MS) continue;
      const base = await within(run(state, op, { kind: 'none' }), 20_000);
      const faults: Fault[] = [];
      for (const [k, call] of base.calls.entries()) {
        faults.push({ kind: 'io', k, call, code: 'EIO' });
        if (QUOTA_KINDS.has(call)) faults.push({ kind: 'io', k, call, code: 'EDQUOT' });
      }
      let skipped = 0;
      const deadline = deadlineOf(state, op);
      for (const [k, sample] of base.samples.entries()) {
        const previous = Math.max(base.before, ...base.samples.slice(0, k));
        const planned: Fault[] = [{ kind: 'clock', k, lie: 'nan', value: Number.NaN }];
        if (Number.isFinite(previous) && previous >= 1) planned.push({ kind: 'clock', k, lie: 'past', value: previous - 1 }); else skipped++;
        if (deadline !== undefined && sample < deadline) planned.push({ kind: 'clock', k, lie: 'exact', value: deadline }); else skipped++;
        faults.push(...planned);
      }
      const found = [...base.violations];
      // 실제로 끝난 실행과 그 실행이 실제로 일으킨 주입. 표와 대조는 계획 길이가 아니라 이것으로 한다.
      const done = { runs: 1, io: 0, lies: { past: 0, nan: 0, exact: 0 } as Record<Lie, number> };
      const happened = new Set<string>();
      await pool(faults, 8, t.signal, async fault => {
        let finished = true;
        const result = await within(run(state, op, fault), 20_000).catch((error: unknown): Result => {
          finished = false;
          return { calls: [], samples: [], before: 0, observed: [], violations: [`${state.name} / ${op} / ${describe(fault)}: 시험 실패 ${String(error)}`] };
        });
        found.push(...result.violations);
        if (!finished) return;
        done.runs++;
        for (const line of result.observed) happened.add(line);
        // 종류별 수는 예약한 그 주입이 실제로 일어난 실행만 센다.
        if (result.observed.length !== 1 || result.observed[0] !== describe(fault)) return;
        if (fault.kind === 'io') done.io++;
        if (fault.kind === 'clock') done.lies[fault.lie]++;
      });
      const planned = faults.map(describe);
      const missing = planned.filter(line => !happened.has(line));
      if (missing.length || happened.size !== planned.length) {
        found.push(`${state.name} / ${op}: 주입 예약 ${planned.length}건 중 실제로 일어나 끝난 것 ${planned.length - missing.length}건, 예약 밖 ${happened.size - (planned.length - missing.length)}건(빠짐 예: ${missing.slice(0, 3).join(', ') || '-'})`);
      }
      rows.push({ state: state.name, op, runs: done.runs, io: done.io, lies: done.lies, skipped, violations: found });
    }
    table.push(...rows);
    const all = rows.flatMap(row => row.violations);
    const ms = Date.now() - started;
    spent += ms;
    console.log(`전수 주입(${state.name}): 연산 ${rows.length}, 실행 ${rows.reduce((sum, row) => sum + row.runs, 0)}, 위반 ${all.length}(${tally(all)}), ${ms}ms`);
    for (const row of rows) {
      console.log(`전수 주입 | ${row.state} | ${row.op} | 실행 ${row.runs} | I/O ${row.io} · 과거 ${row.lies.past} · NaN ${row.lies.nan} · 기한 ${row.lies.exact} · 생략 ${row.skipped} | 위반 ${row.violations.length} | ${tally(row.violations)}`);
    }
    for (const line of all.slice(0, 40)) console.log(`위반 | ${line}`);
    assert.equal(all.length, 0, all.slice(0, 10).join('\n'));
    // 위반 0은 연산을 건너뛰거나 장애 실행이 하나도 끝나지 않아도 성립하므로, 돈 연산과 연산마다의 장애 실행을 따로 본다.
    const expected = OPS.filter(op => !(op === 'put-expired' && state.start < FRONT_RAW_RETENTION_MS));
    assert.deepEqual(rows.map(row => row.op), expected, `${state.name}: 돈 연산이 예상과 다르다`);
    // 한 번도 연산하지 않은 인스턴스의 close는 파일 시스템도 시계도 건드리지 않아 장애를 넣을 자리가 없다.
    for (const row of rows) {
      const idle = row.op === 'close' && !state.warm;
      assert.ok(idle ? row.runs === 1 : row.runs > 1, `${state.name} / ${row.op}: 끝난 장애 실행 ${row.runs - 1}건`);
    }
  });
}

after(() => {
  const all = table.flatMap(row => row.violations);
  const sum = (pick: (row: Row) => number) => table.reduce((total, row) => total + pick(row), 0);
  console.log(`전수 주입: 상태 ${new Set(table.map(row => row.state)).size}/${STATES.length} × 연산 ${OPS.length}(0ms 시계는 지난 입력 제외), 실행 ${sum(row => row.runs)}(기준 ${table.length} · I/O ${sum(row => row.io)} · 과거 ${sum(row => row.lies.past)} · NaN ${sum(row => row.lies.nan)} · 기한 ${sum(row => row.lies.exact)}), 만들지 않은 시계 변이 ${sum(row => row.skipped)}, 위반 ${all.length}(${tally(all)}), ${spent}ms`);
});
