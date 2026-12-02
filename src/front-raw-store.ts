// 현관이 받은 말의 원문 보관소(D-201). 원문은 DB가 아니라 주 폴더(서버 루트 디스크)와 사본 폴더(둘째 SSD)에만 두고,
// 두 곳 모두 받은 때부터 같은 기한에 지운다(D-22: 168시간, 만료 즉시 가림). DB를 거치면 WAL·base backup으로 기한 뒤에도 남기 때문이다.
// 보관소는 바이트만 받는다. 바이트 꼴은 front-raw-bytes.ts가 정하고 여기서는 모른다.
// 두 폴더와 표식은 사람이 호스트 설치기로 만든다. 봇은 폴더·표식을 만들지 않고, 표식이 없거나 소유·권한·역할이 다르면 쓰지 않는다.
// SSD가 빠져 마운트 지점만 남으면 그 자리는 루트 디스크라, 표식 없이 쓰면 사본이 루트 디스크로 샌다(삭제 원장과 같은 규칙).
//
// 파일 한 개 = 머리 한 줄 + 원문 바이트. 머리는 저장용 메타데이터이고 digest 입력이 아니다:
//   {"v":1,"id":<UUID>,"receivedAt":<ms>,"expiresAt":<ms>,"sha256":<원문 바이트의 SHA-256>,"size":<원문 바이트 수>}\n
// 각 디스크의 파일이 자기 기한을 스스로 들고 있어, 봇 밖의 정리 작업이나 주 디스크를 잃은 뒤 사본 복원도 그 디스크만으로 기한을 안다.
// 기한은 머리에서만 읽는다. 수정 시각·복사 시각으로 다시 세면 복원한 옛 원문이 다시 열린다.
// 읽기 가림은 만료 정각부터 즉시다. 물리 삭제는 정리(purgeExpired 또는 봇 밖 정리 작업)가 돌아 성공해야 일어난다:
// 정리가 돌지 않거나 실패하는 동안 만료 파일은 디스크에 남고, 그 수는 overdue·unreadable 지표로 드러난다.
//
// 시각 하한(F1): 두 폴더에 각각 하한 파일(front-raw-clock.json)을 두고, 쓰기·읽기·정리 때 그때의 시각으로 제자리에서만 올린다.
// 읽기·쓰기는 두 하한의 최댓값보다 이른 시계면 닫는다. 그래서 재시작한 새 인스턴스의 시계가 되감겨도, 한 번 만료를 본 원문은 다시 열리지 않는다.
// 한계: 두 디스크를 함께 옛 상태로 되돌린 복원(하한 파일까지 옛 값)은 막지 못한다. 복원 절차가 반입 전에 머리의 기한을 확인해야 한다.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { link, lstat, open, readdir, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type { Clock } from './contracts.js';
import { frontRawPathProblem } from './front-raw-config.js';
import { jsonLog } from './log.js';
import type { Log } from './log.js';

const UUID_V4_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const UUID_V4 = new RegExp(`^${UUID_V4_SOURCE}$`);
// 올리기 중 임시 이름. 이름 확정 전에 멈추면 이 파일이 남고 정리가 지운다. 이름에는 무작위 UUID만 쓴다(원문 조각·ID·내용 해시 없음).
const TEMP_NAME = new RegExp(`^\\.(${UUID_V4_SOURCE})\\.tmp$`);
// 계약 v2의 원문 참조(SOURCE_REF: <저장소 이름>/<UUID>)보다 좁은 꼴이다.
export const FRONT_RAW_STORE_NAME = 'front-raw';
export const FRONT_RAW_REF = new RegExp(`^front-raw/(${UUID_V4_SOURCE})$`);

// 보존 기한: 받은 때부터 정확히 168시간. 전송 여유는 여기서 빼지 않는다(frontRawSendable).
export const FRONT_RAW_RETENTION_MS = 168 * 3_600_000;
export const frontRawExpiresAt = (receivedAt: number) => receivedAt + FRONT_RAW_RETENTION_MS;
// 새 전송을 시작해도 되는 남은 시간의 문턱. 감독은 expires_at이 자기 시계의 now + 168시간보다 멀면 거절하고, 이미 지났으면 받지 않는다.
// 같은 노드 시계라도 보내고 판정하기까지의 지연과 시계 차가 0이 아니라서, 남은 시간이 이보다 짧으면 새로 보내지 않는다.
export const FRONT_RAW_SEND_MARGIN_MS = 60_000;
const msValue = (value: number) => Number.isSafeInteger(value) && value >= 0;
// 세 값 모두 음이 아닌 정수 ms여야 한다. 음수 여유가 만료 정각 뒤 전송을 열지 않게, 만료 정각은 여유와 따로 거절한다.
export function frontRawSendable(expiresAt: number, now: number, marginMs: number = FRONT_RAW_SEND_MARGIN_MS): boolean {
  if (!msValue(expiresAt) || !msValue(now) || !msValue(marginMs)) return false;
  return now < expiresAt && expiresAt - now > marginMs;
}
// 정리 주기 권장값. 다른 원문 정리(raw-text-retention.ts)와 같은 1시간이다. 첫 그물은 봇 밖의 정리 작업이고 이것은 둘째 그물이다.
export const FRONT_RAW_PURGE_EVERY_MS = 3_600_000;
// 머리가 온전하지 않은 임시 파일을 지우는 나이 문턱. 머리와 원문을 한 번에 쓰고 머리가 앞이라, 머리가 온전하기 전에는 원문 바이트가 없다.
// 머리가 온전한 임시 파일과 최종 파일에는 쓰지 않는다(due 참고).
export const FRONT_RAW_ORPHAN_AGE_MS = 3_600_000;
// 한 번 올리기의 상한(원문 바이트). 넘으면 쓰지 않는다. 로컬 PV의 표기 용량은 실제 상한이 아니라서 크기를 여기서 묶는다.
export const FRONT_RAW_MAX_BYTES = 65_536;

// 표식 계약 v1. 두 폴더에 각각 하나, 역할(primary|copy)이 그 폴더와 맞아야 한다. 셸(호스트 설치기)이 같은 바이트를 쓴다.
export const FRONT_RAW_MARKER_FILE = 'front-raw.json';
export const FRONT_RAW_MARKER_FORMAT = 'homelab-bot-front-raw';
export const FRONT_RAW_MARKER_VERSION = 1;
// 시각 하한 파일. 봇이 처음 필요할 때 만든다. 한 줄 고정 길이라 제자리 덮어쓰기가 한 번의 쓰기로 끝난다:
//   {"format":"homelab-bot-front-raw-clock","version":1,"seenAt":"<16자리 0 채움 ms>"}\n
export const FRONT_RAW_CLOCK_FILE = 'front-raw-clock.json';
const CLOCK_FORMAT = 'homelab-bot-front-raw-clock';
const clockBytes = (seenAt: number) =>
  Buffer.from(`${JSON.stringify({ format: CLOCK_FORMAT, version: 1, seenAt: String(seenAt).padStart(16, '0') })}\n`);
function parseClock(data: Buffer): number | null {
  try {
    const { seenAt } = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
    if (typeof seenAt !== 'string' || !/^\d{16}$/.test(seenAt)) return null;
    const value = Number(seenAt);
    return msValue(value) && clockBytes(value).equals(data) ? value : null;
  } catch { return null; }
}

export type FrontRawDir = 'primary' | 'copy';
export type FrontRawStage = 'config' | 'input' | 'clock' | 'verify' | 'write' | 'fsync' | 'link' | 'unlink' | 'dirsync' | 'read' | 'list';
export type FrontRawReason = 'invalid_path' | 'missing' | 'symlink' | 'not_directory' | 'not_regular_file' | 'owner_mismatch'
  | 'permissions_too_open' | 'permissions_mismatch' | 'marker_invalid' | 'marker_role' | 'same_device' | 'replaced' | 'invalid_ref'
  | 'invalid_time' | 'too_large' | 'empty' | 'expired' | 'expired_during_write' | 'corrupt' | 'clock_unknown' | 'clock_regressed'
  | 'exists' | 'no_space' | 'io';
// 메시지·필드에는 원문·digest·참조를 넣지 않는다. code는 errno 이름뿐이다.
// discarded: 실패한 올리기에서 이번에 만든 파일을 두 폴더에서 모두 지우고 디렉터리 fsync까지 끝냈는지(올리기 실패에만 있다).
export class FrontRawError extends Error {
  discarded?: boolean;
  constructor(readonly reason: FrontRawReason, readonly stage: FrontRawStage, readonly dir?: FrontRawDir, readonly code?: string) {
    super(`front_raw_${reason}`);
  }
}
const errnoCode = (error: unknown): string | undefined => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && /^E[A-Z0-9]+$/.test(code) ? code : undefined;
};

// 표식은 정확히 한 줄 + 개행, 키 순서·공백까지 아래 모양과 같아야 한다.
const UTC_SECOND = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
export interface FrontRawMarker { role: FrontRawDir; generation: string; initializedAt: number }
export function parseFrontRawMarker(raw: string): FrontRawMarker {
  const invalid = () => new FrontRawError('marker_invalid', 'verify');
  let value: unknown;
  try { value = JSON.parse(raw.slice(0, -1)); } catch { throw invalid(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const { role, generation, initializedAt } = value as Record<string, unknown>;
  if ((role !== 'primary' && role !== 'copy') || typeof generation !== 'string' || !UUID_V4.test(generation)
    || typeof initializedAt !== 'string' || !UTC_SECOND.test(initializedAt)) throw invalid();
  const time = Date.parse(initializedAt);
  if (!Number.isFinite(time) || new Date(time).toISOString().replace('.000Z', 'Z') !== initializedAt) throw invalid();
  const canonical = `${JSON.stringify({ format: FRONT_RAW_MARKER_FORMAT, version: FRONT_RAW_MARKER_VERSION, role, generation, initializedAt })}\n`;
  if (canonical !== raw) throw invalid();
  return { role, generation, initializedAt: time };
}

interface Header { id: string; receivedAt: number; expiresAt: number; sha256: string; size: number }
const HEADER_LIMIT = 256;
const headerBytes = (h: Header) => Buffer.from(`${JSON.stringify({ v: 1, id: h.id, receivedAt: h.receivedAt, expiresAt: h.expiresAt, sha256: h.sha256, size: h.size })}\n`);
// 머리를 바이트까지 같은 꼴로만 받는다. 기한이 받은 때 + 168시간이 아니면 깨진 것으로 본다.
function parseHeader(data: Buffer): (Header & { offset: number }) | null {
  const end = data.subarray(0, HEADER_LIMIT).indexOf(0x0a);
  if (end < 0) return null;
  try {
    const { id, receivedAt, expiresAt, sha256, size } = JSON.parse(data.subarray(0, end).toString('utf8')) as Record<string, unknown>;
    if (typeof id !== 'string' || !UUID_V4.test(id) || !Number.isSafeInteger(receivedAt) || expiresAt !== frontRawExpiresAt(receivedAt as number)
      || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isSafeInteger(size)) return null;
    const header = { id, receivedAt: receivedAt as number, expiresAt: expiresAt as number, sha256, size: size as number };
    return headerBytes(header).equals(data.subarray(0, end + 1)) ? { ...header, offset: end + 1 } : null;
  } catch { return null; }
}

// 파일 I/O는 장애 주입 시험을 위해서만 바꾼다.
// 하위 항목은 문자열 경로로 다룬다. Node에는 openat·linkat·unlinkat이 없고, /proc/self/fd/<fd>/<이름> 경로는 procfs가 있어야 하며
// 주입 지점이 보는 경로를 fd 번호로 바꿔 버린다. 대신 열린 디렉터리 핸들의 (dev, ino)를 각 단계 전후에 경로의 lstat과 대조한다(confirm).
export interface FrontRawIo {
  open(path: string, flags: number, mode?: number): Promise<FileHandle>;
  link(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
  readdir(path: string): Promise<string[]>;
  lstat(path: string): Promise<BigIntStats>;
  uid(): number;
}
const DEFAULT_IO: FrontRawIo = {
  open: (path, flags, mode) => open(path, flags, mode), link: (from, to) => link(from, to), unlink: path => unlink(path),
  readdir: path => readdir(path), lstat: path => lstat(path, { bigint: true }), uid: () => process.getuid?.() ?? -1,
};
const READ_ONLY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export interface FrontRawStoreOptions {
  dir: string;
  copyDir: string;
  now?: Clock;
  log?: Log;
  io?: FrontRawIo;
  // 두 폴더가 같은 디스크인지. 기본은 같은 st_dev면 같다고 본다. 시험만 바꾼다(임시 폴더는 한 파일 시스템에 있다).
  sameDevice?: (primary: BigIntStats, copy: BigIntStats) => boolean;
}
export interface FrontRawStored { ref: string; digest: string; expiresAt: number }
export interface FrontRawRecord { bytes: Buffer; digest: string; receivedAt: number; expiresAt: number }
// purged: 이번에 지우고 디렉터리 fsync까지 확인한 파일 수. overdue: 지울 때가 됐는데 지우지 못했거나 지운 것의 fsync를 확인하지 못한 수.
// unreadable: 열거나 읽지 못해 지울 때인지 판정하지 못한 항목 수. complete: 두 폴더를 모두 끝까지 보고 남은 일이 없을 때만 true.
// overdue 0이라도 complete가 false면 "확인된 0건"이 아니다.
export interface FrontRawPurge { purged: number; overdue: number; unreadable: number; complete: boolean }
interface OpenDir { role: FrontRawDir; path: string; handle: FileHandle; stat: BigIntStats }
interface Tally { purged: number; overdue: number; unreadable: number; failed: boolean }

const digestOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const sameDev = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev;
// 이 프로세스에서 진행 중인 올리기의 임시 파일. 인스턴스가 여럿이어도 같은 표를 보게 모듈에 둔다. 키는 폴더의 (dev, ino)라 경로 별칭과 무관하다.
const IN_FLIGHT = new Set<string>();
const flightKey = (dir: OpenDir, name: string) => `${dir.stat.dev}:${dir.stat.ino}/${name}`;

export class FrontRawStore {
  private readonly io: FrontRawIo;
  private readonly now: Clock;
  private readonly log: Log;
  // 마지막으로 확인한 폴더 상태. 확인 전이면 null이고 지표는 0이다. 사본은 장치 조건까지 통과해야 1이다.
  private readonly ready: Record<FrontRawDir, boolean | null> = { primary: null, copy: null };
  // 이 프로세스가 본 가장 늦은 시각. 디스크의 하한 파일과 함께 쓴다(되감긴 시계로 만료된 원문이 다시 열리지 않게).
  private highWater = -Infinity;
  // 하한 파일 읽고 올리기를 이 인스턴스 안에서 한 줄로 세운다(겹친 두 연산이 서로의 값을 낮추지 않게).
  private floorChain: Promise<unknown> = Promise.resolve();
  // unlink는 됐지만 디렉터리 fsync를 아직 확인하지 못한 수. 다음 정리의 fsync가 성공해야 purged로 센다.
  private readonly unsynced: Record<FrontRawDir, number> = { primary: 0, copy: 0 };
  private purgedTotal = 0;
  private overdue = 0;
  private unreadable = 0;
  private lastSuccess: number | null = null;
  constructor(private readonly options: FrontRawStoreOptions) {
    if (frontRawPathProblem(options.dir, options.copyDir)) throw new FrontRawError('invalid_path', 'config');
    this.io = options.io ?? DEFAULT_IO;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? jsonLog;
  }

  // 순서: 두 폴더 표식·장치 확인 → 두 하한을 지금으로 올림 → 주 폴더 임시 파일(배타 생성) 쓰기·fsync → 최종 이름 링크(있으면 실패,
  // 덮어쓰지 않음) → 임시 이름 지움 → 디렉터리 fsync → 사본 폴더 같은 순서 → 시각 다시 확인 → 두 폴더가 그대로인지 확인.
  // 둘 다 끝나야 참조를 돌려준다. 쓰는 사이 만료되면 참조 대신 expired_during_write로 실패한다.
  // 하나라도 실패하면 이번에 만든 파일을 두 폴더에서 지우고 실패한다(접수는 unavailable). 지우기까지 끝냈는지는 error.discarded.
  // 그 사이 프로세스가 죽으면 남은 파일은 참조가 나가지 않은 채 자기 머리의 기한(머리가 깨진 임시 파일은 나이 문턱)에 정리된다.
  async put(bytes: Uint8Array, receivedAt: number): Promise<FrontRawStored> {
    const opened: OpenDir[] = [];
    const created: { dir: OpenDir; path: string }[] = [];
    try {
      if (!bytes.length) throw new FrontRawError('empty', 'input');
      if (bytes.length > FRONT_RAW_MAX_BYTES) throw new FrontRawError('too_large', 'input');
      let now = this.clock();
      if (!Number.isSafeInteger(receivedAt) || receivedAt < 0 || receivedAt > now) throw new FrontRawError('invalid_time', 'input');
      const expiresAt = frontRawExpiresAt(receivedAt);
      if (expiresAt <= now) throw new FrontRawError('expired', 'input');
      const id = randomUUID();
      const digest = digestOf(bytes);
      const content = Buffer.concat([headerBytes({ id, receivedAt, expiresAt, sha256: digest, size: bytes.length }), bytes]);
      await this.openPair(now, opened);
      now = await this.raiseFloors(opened, now);
      if (expiresAt <= now) throw new FrontRawError('expired', 'input');
      for (const dir of opened) await this.writeOne(dir, id, content, created);
      // 마지막 디렉터리 fsync 뒤의 시각. D-22의 경계는 호출자가 참조를 받는 때에도 적용한다.
      if (this.clock() >= expiresAt) throw new FrontRawError('expired_during_write', 'write');
      for (const dir of opened) await this.confirm(dir, 'write');
      return { ref: `${FRONT_RAW_STORE_NAME}/${id}`, digest, expiresAt };
    } catch (error) {
      const failure = this.asError(error, 'write');
      failure.discarded = await this.discard(created);
      this.report('front_raw_put_failed', failure);
      throw failure;
    } finally {
      for (const dir of opened) await dir.handle.close().catch(() => {});
    }
  }

  // 만료 정각(expiresAt)부터는 파일이 남아 있어도 돌려주지 않는다(null). 없으면 null.
  // 머리가 없거나 깨졌거나 원문과 맞지 않으면, 또는 시계를 모르거나 두 폴더의 하한·이 프로세스가 본 시각보다 이르면 읽기를 닫는다(FrontRawError).
  // 원문은 주 폴더에서만 읽는다. 사본 폴더는 하한을 읽고 올리려고 함께 연다(주 디스크를 잃고 사본에서 되살려도 하한이 남게).
  // 만료 판정은 파일·핸들을 모두 닫은 뒤의 시각으로 한 번 더 한다.
  async read(ref: string, at?: number): Promise<FrontRawRecord | null> {
    const opened: OpenDir[] = [];
    let found: FrontRawRecord | null;
    try {
      const id = this.idOf(ref);
      let now = this.clock(at);
      await this.openPair(now, opened);
      now = await this.raiseFloors(opened, now, at);
      found = await this.readFile(opened[0]!, id, now);
    } catch (error) {
      const failure = this.asError(error, 'read', 'primary');
      this.report('front_raw_read_failed', failure);
      throw failure;
    } finally {
      for (const dir of opened) await dir.handle.close().catch(() => {});
    }
    if (!found) return null;
    let end: number;
    try { end = this.clock(at); } catch (error) {
      const failure = this.asError(error, 'clock');
      this.report('front_raw_read_failed', failure);
      throw failure;
    }
    if (end < found.expiresAt) return found;
    // 만료를 본 시각을 하한에 남긴다. 못 남겨도 가림은 그대로라 결과는 null이다.
    await this.noteTime(end);
    return null;
  }

  // 두 폴더에서 지운다. 주 폴더를 먼저 지워 읽기에서 바로 사라지게 한다. 두 폴더 모두 unlink와 디렉터리 fsync가 끝나야
  // 완료로 돌아온다(지운 파일이 있었으면 true). 한쪽이라도 못 하면 다른 쪽은 지운 뒤 실패를 던진다(완료가 아니다).
  // 명시적 잊기는 나이·시계와 무관하다. 시계를 모르거나 되감겨도 표식의 꼴·역할·소유·권한 검사만 통과하면 지운다.
  async forget(ref: string): Promise<boolean> {
    const id = this.idOf(ref);
    let removed = false;
    let failure: FrontRawError | undefined;
    const opened: OpenDir[] = [];
    try {
      for (const role of ['primary', 'copy'] as const) {
        try { opened.push(await this.verify(role, null)); } catch (error) { failure ??= this.asError(error, 'verify', role); }
      }
      this.settle(opened);
      for (const dir of opened) {
        try {
          try { await this.io.unlink(join(dir.path, id)); removed = true; } catch (error) {
            if (errnoCode(error) !== 'ENOENT') throw this.ioError(error, 'unlink', dir.role);
          }
          await this.syncDir(dir);
          await this.confirm(dir, 'unlink');
        } catch (error) {
          failure ??= this.asError(error, 'unlink', dir.role);
        }
      }
    } finally {
      for (const dir of opened) await dir.handle.close().catch(() => {});
    }
    if (failure) { this.report('front_raw_forget_failed', failure); throw failure; }
    return removed;
  }

  // 두 폴더를 따로 훑는다. 최종 파일은 머리의 기한으로 지우고, 짝(다른 폴더의 같은 이름)이 없다는 이유로는 지우지 않는다:
  // 사본에만 남은 파일은 주 디스크를 잃었을 때 복구의 출발점이다. 머리가 없거나 깨진 최종 파일은 바로 지운다(due 참고).
  // 판정 시각은 이 프로세스가 본 가장 늦은 시각과 두 하한 중 가장 늦은 것이다(시계가 뒤로 가도 일찍 지우는 쪽으로만 기운다).
  // 한 항목을 읽지 못해도 다음 항목으로 넘어가고, 지운 것이 없어도 디렉터리를 fsync한다. 표식을 확인하지 못한 폴더는 건드리지 않는다.
  // 마지막 성공 시각은 두 폴더를 모두 끝까지 보고 지울 것·판정 못 한 것이 남지 않았을 때만 바꾼다.
  async purgeExpired(at?: number): Promise<FrontRawPurge> {
    const tally: Tally = { purged: 0, overdue: 0, unreadable: 0, failed: false };
    let now: number;
    try { now = this.deletionClock(at); } catch (error) {
      this.report('front_raw_purge_failed', this.asError(error, 'clock'));
      return { purged: 0, overdue: 0, unreadable: 0, complete: false };
    }
    const opened: OpenDir[] = [];
    try {
      for (const role of ['primary', 'copy'] as const) {
        try { opened.push(await this.verify(role, now)); } catch (error) {
          tally.failed = true;
          this.report('front_raw_purge_failed', this.asError(error, 'verify', role));
        }
      }
      this.settle(opened);
      now = await this.serial(async () => {
        let latest = now;
        for (const dir of opened) {
          try { latest = Math.max(latest, await this.readFloor(dir)); } catch (error) {
            tally.failed = true;
            this.report('front_raw_purge_failed', this.asError(error, 'clock', dir.role));
          }
        }
        this.highWater = Math.max(this.highWater, latest);
        for (const dir of opened) {
          try { await this.lift(dir, latest); } catch (error) {
            tally.failed = true;
            this.report('front_raw_purge_failed', this.asError(error, 'clock', dir.role));
          }
        }
        return latest;
      });
      for (const dir of opened) {
        try { await this.scan(dir, now, tally); } catch (error) {
          tally.failed = true;
          this.report('front_raw_purge_failed', this.asError(error, 'list', dir.role));
        }
      }
    } finally {
      for (const dir of opened) await dir.handle.close().catch(() => {});
    }
    this.purgedTotal += tally.purged;
    this.overdue = tally.overdue;
    this.unreadable = tally.unreadable;
    const complete = !tally.failed && opened.length === 2;
    if (complete) this.lastSuccess = now;
    return { purged: tally.purged, overdue: tally.overdue, unreadable: tally.unreadable, complete };
  }

  // 라벨은 고정 이름(dir=primary|copy)뿐이다. 원문·참조·digest는 싣지 않는다.
  metrics(): string {
    const ready = (role: FrontRawDir) => `homelab_bot_front_raw_dir_ready{dir="${role}"} ${this.ready[role] ? 1 : 0}\n`;
    return ready('primary') + ready('copy')
      + `homelab_bot_front_raw_purged_total ${this.purgedTotal}\n`
      + `homelab_bot_front_raw_overdue ${this.overdue}\n`
      + `homelab_bot_front_raw_purge_unreadable ${this.unreadable}\n`
      + `homelab_bot_front_raw_purge_last_success_seconds ${this.lastSuccess === null ? 0 : Math.floor(this.lastSuccess / 1000)}\n`;
  }

  // 시계를 모르거나(정수 ms가 아님) 본 가장 늦은 시각보다 뒤면 실패한다.
  private clock(at?: number): number {
    const now = at ?? this.now();
    if (!Number.isSafeInteger(now) || now < 0) throw new FrontRawError('clock_unknown', 'clock');
    if (now < this.highWater) throw new FrontRawError('clock_regressed', 'clock');
    this.highWater = now;
    return now;
  }
  // 정리는 시계가 뒤로 가도 멈추지 않고 본 가장 늦은 시각으로 판정한다(일찍 지우는 쪽으로만 기운다).
  private deletionClock(at?: number): number {
    const now = at ?? this.now();
    if (Number.isSafeInteger(now) && now >= 0) this.highWater = Math.max(this.highWater, now);
    if (!Number.isFinite(this.highWater)) throw new FrontRawError('clock_unknown', 'clock');
    return this.highWater;
  }
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.floorChain.then(run, run);
    this.floorChain = next.catch(() => {});
    return next;
  }
  // 두 하한의 최댓값이 now보다 늦으면 시계를 한 번 더 본다(겹친 연산이 먼저 올렸을 수 있다). 그래도 이르면 시계가 되감긴 것이다.
  // 돌려주는 값은 이 연산이 판정에 쓸 시각이다(now 이상).
  private raiseFloors(dirs: OpenDir[], now: number, at?: number): Promise<number> {
    return this.serial(async () => {
      let floor = 0;
      for (const dir of dirs) floor = Math.max(floor, await this.readFloor(dir));
      let effective = now;
      if (floor > effective) effective = this.clock(at);
      if (floor > effective) throw new FrontRawError('clock_regressed', 'clock');
      for (const dir of dirs) await this.lift(dir, effective);
      return effective;
    });
  }
  // 하한 파일 하나를 읽는다. 없거나 비었으면 0(아직 남긴 적 없음). 꼴이 틀리면 읽기를 닫는다(사람이 확인할 몫).
  private async readFloor(dir: OpenDir): Promise<number> {
    let handle: FileHandle;
    try { handle = await this.io.open(join(dir.path, FRONT_RAW_CLOCK_FILE), READ_ONLY); } catch (error) {
      if (errnoCode(error) === 'ENOENT') return 0;
      throw this.ioError(error, 'clock', dir.role);
    }
    try {
      this.check(await handle.stat({ bigint: true }), 'file', dir.role);
      const data = await this.readAll(handle, HEADER_LIMIT, dir.role);
      if (!data.length) return 0;
      const seenAt = parseClock(data);
      if (seenAt === null) throw new FrontRawError('corrupt', 'clock', dir.role);
      return seenAt;
    } catch (error) {
      throw error instanceof FrontRawError ? error : this.ioError(error, 'clock', dir.role);
    } finally { await handle.close().catch(() => {}); }
  }
  // 하한을 value까지 올린다. 낮추지는 않는다. 다른 프로세스가 읽고 쓰는 사이에 끼어 더 낮은 값을 덮었으면 다시 쓴다.
  // 그래도 두 프로세스가 같은 순간 겹치면 잠깐(ms 단위) 낮은 값이 남을 수 있다. 하한은 시계 되감김을 막는 근사이고 잠금이 아니다.
  private async lift(dir: OpenDir, value: number): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await this.readFloor(dir) >= value) return;
      await this.writeFloor(dir, value);
    }
    if (await this.readFloor(dir) < value) throw new FrontRawError('io', 'clock', dir.role);
  }
  // 고정 길이 한 줄을 제자리에 쓰고 fsync한다. 이름이 처음 생길 때만 디렉터리를 fsync한다(평소엔 디렉터리 항목이 바뀌지 않는다).
  private async writeFloor(dir: OpenDir, value: number): Promise<void> {
    const path = join(dir.path, FRONT_RAW_CLOCK_FILE);
    const data = clockBytes(value);
    const existing = constants.O_WRONLY | constants.O_NOFOLLOW;
    let handle: FileHandle;
    let created = false;
    try {
      try { handle = await this.io.open(path, existing); } catch (error) {
        if (errnoCode(error) !== 'ENOENT') throw error;
        try {
          handle = await this.io.open(path, existing | constants.O_CREAT | constants.O_EXCL, 0o600);
          created = true;
        } catch (inner) {
          if (errnoCode(inner) !== 'EEXIST') throw inner;
          handle = await this.io.open(path, existing);
        }
      }
    } catch (error) { throw this.ioError(error, 'clock', dir.role); }
    try {
      this.check(await handle.stat({ bigint: true }), 'file', dir.role);
      let offset = 0;
      while (offset < data.length) offset += (await handle.write(data, offset, data.length - offset, offset)).bytesWritten;
      await handle.sync();
    } catch (error) {
      throw error instanceof FrontRawError ? error : this.ioError(error, 'clock', dir.role);
    } finally { await handle.close().catch(() => {}); }
    if (created) await this.syncDir(dir);
    await this.confirm(dir, 'clock');
  }
  // 만료를 본 시각을 하한에 남긴다(가린 뒤라 실패해도 기록만 한다).
  private async noteTime(now: number): Promise<void> {
    const opened: OpenDir[] = [];
    try {
      for (const role of ['primary', 'copy'] as const) opened.push(await this.verify(role, now));
      await this.serial(async () => { for (const dir of opened) await this.lift(dir, now); });
    } catch (error) {
      this.report('front_raw_clock_failed', this.asError(error, 'clock'));
    } finally {
      for (const dir of opened) await dir.handle.close().catch(() => {});
    }
  }
  private idOf(ref: string): string {
    const id = typeof ref === 'string' ? FRONT_RAW_REF.exec(ref)?.[1] : undefined;
    if (!id) throw new FrontRawError('invalid_ref', 'input');
    return id;
  }
  // 두 폴더를 확인하고 장치까지 통과해야 둘 다 준비로 본다.
  private async openPair(now: number, opened: OpenDir[]): Promise<void> {
    for (const role of ['primary', 'copy'] as const) opened.push(await this.verify(role, now));
    if (this.settle(opened)) throw new FrontRawError('same_device', 'verify', 'copy');
  }
  // 확인한 폴더를 준비로 적는다. 둘 다 열렸고 같은 장치면 사본은 준비가 아니다(같은 장치면 true).
  private settle(opened: OpenDir[]): boolean {
    const same = opened.length === 2 && (this.options.sameDevice ?? sameDev)(opened[0]!.stat, opened[1]!.stat);
    for (const dir of opened) this.ready[dir.role] = !(same && dir.role === 'copy');
    return same;
  }
  // 심링크 디렉터리·표식은 따라가지 않는다. 없으면 만들지 않고 실패한다. 표식이 시계보다 늦게 만들어졌으면 시계가 뒤로 간 것이다
  // (now가 null이면 시각을 보지 않는다: 명시적 잊기). 준비 상태는 실패만 여기서 적고, 성공은 호출자가 장치까지 본 뒤 적는다.
  private async verify(role: FrontRawDir, now: number | null): Promise<OpenDir> {
    const path = role === 'primary' ? this.options.dir : this.options.copyDir;
    let handle: FileHandle | undefined;
    try {
      await this.checkAncestors(path, role);
      try { handle = await this.io.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); } catch (error) {
        const code = errnoCode(error);
        // O_DIRECTORY|O_NOFOLLOW는 심링크에 ELOOP 대신 ENOTDIR을 준다.
        if (code === 'ENOTDIR' && (await this.io.lstat(path).catch(() => undefined))?.isSymbolicLink()) throw new FrontRawError('symlink', 'verify', role, code);
        throw this.asError(error, 'verify', role);
      }
      const stat = this.check(await handle.stat({ bigint: true }), 'directory', role);
      const dir: OpenDir = { role, path, handle, stat };
      const markerHandle = await this.io.open(join(path, FRONT_RAW_MARKER_FILE), READ_ONLY).catch((error: unknown) => { throw this.asError(error, 'verify', role); });
      let marker: FrontRawMarker;
      try {
        this.check(await markerHandle.stat({ bigint: true }), 'file', role);
        marker = parseFrontRawMarker((await this.readAll(markerHandle, 4096, role)).toString('utf8'));
      } catch (error) {
        throw error instanceof FrontRawError && error.reason === 'marker_invalid' ? new FrontRawError('marker_invalid', 'verify', role) : error;
      } finally { await markerHandle.close().catch(() => {}); }
      if (marker.role !== role) throw new FrontRawError('marker_role', 'verify', role);
      if (now !== null && marker.initializedAt > now) throw new FrontRawError('clock_regressed', 'clock', role);
      await this.confirm(dir, 'verify');
      return dir;
    } catch (error) {
      await handle?.close().catch(() => {});
      this.ready[role] = false;
      throw this.asError(error, 'verify', role);
    }
  }
  // O_NOFOLLOW는 마지막 경로 요소에만 걸린다. 조상 중 심링크가 있으면 설정한 경로가 다른 장치를 가리킬 수 있어 거절한다.
  private async checkAncestors(path: string, role: FrontRawDir): Promise<void> {
    const parts = path.split('/').filter(Boolean);
    for (let i = 1; i < parts.length; i++) {
      const prefix = `/${parts.slice(0, i).join('/')}`;
      let stat: BigIntStats;
      try { stat = await this.io.lstat(prefix); } catch (error) { throw this.asError(error, 'verify', role); }
      if (stat.isSymbolicLink()) throw new FrontRawError('symlink', 'verify', role);
      if (!stat.isDirectory()) throw new FrontRawError('not_directory', 'verify', role);
    }
  }
  // 경로가 아직 열어 둔 그 디렉터리인지. 확인 뒤 폴더가 바뀌었으면(이름 바꾸기·마운트 교체·심링크) replaced로 실패한다.
  // 한계: 두 확인 사이에 바꿨다가 되돌리면 보지 못한다. 상위 폴더에 쓸 권한이 있어야 하는 일이라 호스트 관리자 몫으로 둔다.
  private async confirm(dir: OpenDir, stage: FrontRawStage): Promise<void> {
    let stat: BigIntStats;
    try { stat = await this.io.lstat(dir.path); } catch (error) {
      const code = errnoCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') throw new FrontRawError('replaced', stage, dir.role, code);
      throw this.ioError(error, stage, dir.role);
    }
    if (stat.isSymbolicLink() || stat.dev !== dir.stat.dev || stat.ino !== dir.stat.ino) throw new FrontRawError('replaced', stage, dir.role);
  }
  // 소유자는 이 프로세스 uid, 모드는 정확히 디렉터리 0700·파일 0600. group·other 비트는 permissions_too_open,
  // 그 밖의 차이(소유자 실행 비트, 소유자 권한 빠짐, setuid·setgid·sticky)는 permissions_mismatch.
  private check(stat: BigIntStats, kind: 'directory' | 'file', role: FrontRawDir): BigIntStats {
    if (kind === 'directory' ? !stat.isDirectory() : !stat.isFile()) throw new FrontRawError(kind === 'directory' ? 'not_directory' : 'not_regular_file', 'verify', role);
    if (stat.uid !== BigInt(this.io.uid())) throw new FrontRawError('owner_mismatch', 'verify', role);
    const mode = stat.mode & 0o7777n;
    if (mode & 0o077n) throw new FrontRawError('permissions_too_open', 'verify', role);
    if (mode !== (kind === 'directory' ? 0o700n : 0o600n)) throw new FrontRawError('permissions_mismatch', 'verify', role);
    return stat;
  }
  private async readFile(dir: OpenDir, id: string, now: number): Promise<FrontRawRecord | null> {
    let handle: FileHandle;
    try { handle = await this.io.open(join(dir.path, id), READ_ONLY); } catch (error) {
      if (errnoCode(error) === 'ENOENT') return null;
      throw this.asError(error, 'read', dir.role);
    }
    let head: ReturnType<typeof parseHeader>;
    let bytes: Buffer | undefined;
    try {
      const stat = this.check(await handle.stat({ bigint: true }), 'file', dir.role);
      if (stat.dev !== dir.stat.dev) throw new FrontRawError('replaced', 'read', dir.role);
      const data = await this.readAll(handle, FRONT_RAW_MAX_BYTES + HEADER_LIMIT, dir.role);
      head = parseHeader(data);
      bytes = head ? Buffer.from(data.subarray(head.offset)) : undefined;
    } finally { await handle.close().catch(() => {}); }
    await this.confirm(dir, 'read');
    if (!head || !bytes || head.id !== id || bytes.length !== head.size || digestOf(bytes) !== head.sha256) throw new FrontRawError('corrupt', 'read', dir.role);
    if (head.receivedAt > now) throw new FrontRawError('clock_regressed', 'clock', dir.role);
    if (now >= head.expiresAt) return null;
    return { bytes, digest: head.sha256, receivedAt: head.receivedAt, expiresAt: head.expiresAt };
  }
  private async writeOne(dir: OpenDir, id: string, content: Buffer, created: { dir: OpenDir; path: string }[]): Promise<void> {
    const tempName = `.${id}.tmp`;
    const temp = join(dir.path, tempName);
    const target = join(dir.path, id);
    const key = flightKey(dir, tempName);
    IN_FLIGHT.add(key);
    try {
      const handle = await this.io.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
        .catch((error: unknown) => { throw this.ioError(error, 'write', dir.role); });
      created.push({ dir, path: temp });
      let written: BigIntStats;
      try {
        try {
          written = await handle.stat({ bigint: true });
          let offset = 0;
          while (offset < content.length) offset += (await handle.write(content, offset, content.length - offset, null)).bytesWritten;
        } catch (error) { throw this.ioError(error, 'write', dir.role); }
        try { await handle.sync(); } catch (error) { throw this.ioError(error, 'fsync', dir.role); }
      } finally { await handle.close().catch(() => {}); }
      await this.confirm(dir, 'write');
      // link는 대상 이름이 있으면 EEXIST로 실패한다. rename과 달리 남의 파일을 덮어쓰지 않는다.
      try { await this.io.link(temp, target); } catch (error) { throw this.ioError(error, 'link', dir.role); }
      created.push({ dir, path: target });
      // 최종 이름이 방금 쓴 그 파일이고 열어 둔 폴더 안에 있는지 본다.
      let linked: BigIntStats;
      try { linked = await this.io.lstat(target); } catch (error) { throw this.ioError(error, 'link', dir.role); }
      if (linked.dev !== written.dev || linked.ino !== written.ino || written.dev !== dir.stat.dev) throw new FrontRawError('replaced', 'link', dir.role);
      try { await this.io.unlink(temp); } catch (error) { throw this.ioError(error, 'unlink', dir.role); }
      await this.syncDir(dir);
      await this.confirm(dir, 'dirsync');
    } finally { IN_FLIGHT.delete(key); }
  }
  // 실패한 올리기의 흔적을 지운다. 모두 지우고 디렉터리 fsync까지 끝났으면 true. 못 지운 파일은 정리가 지운다.
  // 이미 없는 이름(다른 정리가 먼저 지움)이어도 그 디렉터리는 fsync한다: 먼저 지운 쪽의 fsync가 끝났는지 여기서는 모른다.
  private async discard(created: { dir: OpenDir; path: string }[]): Promise<boolean> {
    let complete = true;
    const touched = new Set<OpenDir>();
    for (const { dir, path } of created) {
      touched.add(dir);
      try { await this.io.unlink(path); } catch (error) {
        if (errnoCode(error) === 'ENOENT') continue;
        complete = false;
        this.report('front_raw_discard_failed', new FrontRawError('io', 'unlink', dir.role, errnoCode(error)));
      }
    }
    for (const dir of touched) {
      try { await this.syncDir(dir); } catch (error) {
        complete = false;
        this.report('front_raw_discard_failed', this.asError(error, 'dirsync', dir.role));
      }
    }
    return complete;
  }
  private async syncDir(dir: OpenDir): Promise<void> {
    try { await dir.handle.sync(); } catch (error) { throw this.ioError(error, 'dirsync', dir.role); }
  }
  // 한 폴더를 훑는다. 항목 하나의 오류는 세고 넘어간다. 지운 것의 내구성은 마지막 디렉터리 fsync가 성공해야 확인된다.
  private async scan(dir: OpenDir, now: number, tally: Tally): Promise<void> {
    let names: string[];
    try { names = await this.io.readdir(dir.path); } catch (error) { throw this.ioError(error, 'list', dir.role); }
    await this.confirm(dir, 'list');
    let removed = 0;
    for (const name of names) {
      const kind = UUID_V4.test(name) ? 'final' : TEMP_NAME.test(name) ? 'temp' : null;
      if (!kind) continue;
      const path = join(dir.path, name);
      let target: BigIntStats | null;
      try { target = await this.due(dir, name, kind, now); } catch (error) {
        tally.unreadable++;
        tally.failed = true;
        this.report('front_raw_purge_failed', this.asError(error, 'read', dir.role));
        continue;
      }
      if (!target) continue;
      try {
        // 판정한 그 파일일 때만 지운다. 그 사이 이름이 다른 파일로 바뀌었으면 판정하지 못한 것으로 센다.
        const current = await this.io.lstat(path);
        if (current.dev !== target.dev || current.ino !== target.ino) {
          tally.unreadable++;
          tally.failed = true;
          continue;
        }
        await this.io.unlink(path);
        removed++;
      } catch (error) {
        if (errnoCode(error) === 'ENOENT') continue;
        tally.overdue++;
        tally.failed = true;
        this.report('front_raw_purge_failed', this.ioError(error, 'unlink', dir.role));
      }
    }
    // 지운 것이 없어도 fsync한다. 앞선 정리(이 프로세스든 다른 프로세스든)의 unlink가 디렉터리 fsync를 확인받지 못했을 수 있다.
    try {
      await this.syncDir(dir);
      await this.confirm(dir, 'dirsync');
    } catch (error) {
      this.unsynced[dir.role] += removed;
      tally.overdue += this.unsynced[dir.role];
      tally.failed = true;
      this.report('front_raw_purge_failed', this.asError(error, 'dirsync', dir.role));
      return;
    }
    tally.purged += removed + this.unsynced[dir.role];
    this.unsynced[dir.role] = 0;
  }
  // 지울 때가 됐으면 그 파일의 stat, 아니면 null.
  private async due(dir: OpenDir, name: string, kind: 'final' | 'temp', now: number): Promise<BigIntStats | null> {
    let handle: FileHandle;
    try { handle = await this.io.open(join(dir.path, name), READ_ONLY); } catch (error) {
      if (errnoCode(error) === 'ENOENT') return null;
      throw this.ioError(error, 'read', dir.role);
    }
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile()) return null;
      const buffer = Buffer.alloc(HEADER_LIMIT);
      const { bytesRead } = await handle.read(buffer, 0, HEADER_LIMIT, 0);
      const head = parseHeader(buffer.subarray(0, bytesRead));
      const valid = head !== null && head.id === (kind === 'final' ? name : TEMP_NAME.exec(name)?.[1]);
      if (valid && head.expiresAt <= now) return stat;
      // 최종 이름은 다 쓰고 fsync한 임시 파일을 link해야만 생긴다. 머리가 없거나 깨졌으면 기한을 알 수 없는 원문이라 나이 유예 없이 지운다.
      // 복원은 임시 이름으로 복사한 뒤 반입 전에 머리의 기한을 확인하고 최종 이름을 붙인다.
      if (kind === 'final') return valid ? null : stat;
      // 머리가 온전한 임시 파일은 원문을 담고 있지만 쓰기가 아직 살아 있는지(다른 프로세스일 수 있다) 알 길이 없다. 머리의 기한까지 둔다.
      if (valid) return null;
      // 머리가 온전하지 않으면 원문 바이트가 없다. 이 프로세스에서 진행 중인 쓰기가 아니면 나이 문턱에 지운다.
      if (IN_FLIGHT.has(flightKey(dir, name))) return null;
      return now - Number(stat.mtimeMs) >= FRONT_RAW_ORPHAN_AGE_MS ? stat : null;
    } catch (error) {
      throw error instanceof FrontRawError ? error : this.ioError(error, 'read', dir.role);
    } finally { await handle.close().catch(() => {}); }
  }
  private async readAll(handle: FileHandle, limit: number, role: FrontRawDir): Promise<Buffer> {
    const size = Number((await handle.stat({ bigint: true })).size);
    if (size > limit) throw new FrontRawError('corrupt', 'read', role);
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset);
  }
  // ENOSPC(공간·inode 고갈)·EDQUOT는 no_space, EEXIST는 exists로 따로 둔다. 나머지는 io.
  private ioError(error: unknown, stage: FrontRawStage, dir: FrontRawDir): FrontRawError {
    if (error instanceof FrontRawError) return error;
    const code = errnoCode(error);
    const reason: FrontRawReason = code === 'ENOSPC' || code === 'EDQUOT' ? 'no_space' : code === 'EEXIST' ? 'exists' : 'io';
    return new FrontRawError(reason, stage, dir, code);
  }
  private asError(error: unknown, stage: FrontRawStage, dir?: FrontRawDir): FrontRawError {
    if (error instanceof FrontRawError) return error;
    const code = errnoCode(error);
    const reason: FrontRawReason = code === 'ENOENT' ? 'missing' : code === 'ELOOP' ? 'symlink' : code === 'ENOTDIR' ? 'not_directory' : 'io';
    return new FrontRawError(reason, stage, dir, code);
  }
  private report(event: string, error: FrontRawError): void {
    this.log(event, { dir: error.dir ?? null, stage: error.stage, reason: error.reason, code: error.code ?? null,
      ...(error.discarded === undefined ? {} : { discarded: error.discarded }) });
  }
}
