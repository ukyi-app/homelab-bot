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
// 지키는 불변식: 어느 디스크의 어느 파일도 자기 절대 만료(expiresAt)를 넘겨 남지 않는다(정리 주기만큼의 늦음은 첫 그물인 정리 작업이 메운다).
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
export function frontRawSendable(expiresAt: number, now: number, marginMs: number = FRONT_RAW_SEND_MARGIN_MS): boolean {
  return Number.isSafeInteger(now) && Number.isSafeInteger(expiresAt) && expiresAt - now > marginMs;
}
// 정리 주기 권장값. 다른 원문 정리(raw-text-retention.ts)와 같은 1시간이다. 첫 그물은 봇 밖의 정리 작업이고 이것은 둘째 그물이다.
export const FRONT_RAW_PURGE_EVERY_MS = 3_600_000;
// 임시 파일과 머리가 없거나 깨진 파일을 지우는 나이 문턱. 진행 중인 올리기는 몇 초 안에 끝나므로 이보다 어린 파일은 건드리지 않는다.
// 머리가 온전하기 전에는 원문 바이트가 없다(머리와 원문을 한 번에 쓰고 머리가 앞이다).
export const FRONT_RAW_ORPHAN_AGE_MS = 3_600_000;
// 한 번 올리기의 상한(원문 바이트). 넘으면 쓰지 않는다. 로컬 PV의 표기 용량은 실제 상한이 아니라서 크기를 여기서 묶는다.
export const FRONT_RAW_MAX_BYTES = 65_536;

// 표식 계약 v1. 두 폴더에 각각 하나, 역할(primary|copy)이 그 폴더와 맞아야 한다. 셸(호스트 설치기)이 같은 바이트를 쓴다.
export const FRONT_RAW_MARKER_FILE = 'front-raw.json';
export const FRONT_RAW_MARKER_FORMAT = 'homelab-bot-front-raw';
export const FRONT_RAW_MARKER_VERSION = 1;

export type FrontRawDir = 'primary' | 'copy';
export type FrontRawStage = 'config' | 'input' | 'clock' | 'verify' | 'write' | 'fsync' | 'link' | 'unlink' | 'dirsync' | 'read' | 'list';
export type FrontRawReason = 'invalid_path' | 'missing' | 'symlink' | 'not_directory' | 'not_regular_file' | 'owner_mismatch'
  | 'permissions_too_open' | 'marker_invalid' | 'marker_role' | 'same_device' | 'invalid_ref' | 'invalid_time' | 'too_large' | 'empty'
  | 'expired' | 'corrupt' | 'clock_unknown' | 'clock_regressed' | 'exists' | 'no_space' | 'io';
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
// purged: 두 폴더에서 지운 파일 수. overdue: 지울 때가 됐는데 지우지 못하고 남은 파일 수.
export interface FrontRawPurge { purged: number; overdue: number }
interface OpenDir { role: FrontRawDir; path: string; handle: FileHandle; stat: BigIntStats }

const digestOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const sameDev = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev;

export class FrontRawStore {
  private readonly io: FrontRawIo;
  private readonly now: Clock;
  private readonly log: Log;
  // 마지막으로 확인한 폴더 상태. 확인 전이면 null이고 지표는 0이다.
  private readonly ready: Record<FrontRawDir, boolean | null> = { primary: null, copy: null };
  // 이 프로세스가 본 가장 늦은 시각. 시계가 이보다 뒤로 가면 읽기를 닫는다(되감긴 시계로 만료된 원문이 다시 열리지 않게).
  private highWater = -Infinity;
  private purgedTotal = 0;
  private overdue = 0;
  private lastSuccess: number | null = null;
  constructor(private readonly options: FrontRawStoreOptions) {
    if (frontRawPathProblem(options.dir, options.copyDir)) throw new FrontRawError('invalid_path', 'config');
    this.io = options.io ?? DEFAULT_IO;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? jsonLog;
  }

  // 순서: 두 폴더 표식·장치 확인 → 주 폴더 임시 파일(배타 생성) 쓰기·fsync → 최종 이름 링크(있으면 실패, 덮어쓰지 않음)
  // → 임시 이름 지움 → 디렉터리 fsync → 사본 폴더 같은 순서. 둘 다 끝나야 참조를 돌려준다.
  // 하나라도 실패하면 이번에 만든 파일을 두 폴더에서 지우고 실패한다(접수는 unavailable). 지우기까지 끝냈는지는 error.discarded.
  // 그 사이 프로세스가 죽으면 남은 파일은 참조가 나가지 않은 채 자기 머리의 기한(또는 임시 파일의 나이 문턱)에 정리된다.
  async put(bytes: Uint8Array, receivedAt: number): Promise<FrontRawStored> {
    const opened: OpenDir[] = [];
    const created: { dir: OpenDir; path: string }[] = [];
    try {
      if (!bytes.length) throw new FrontRawError('empty', 'input');
      if (bytes.length > FRONT_RAW_MAX_BYTES) throw new FrontRawError('too_large', 'input');
      const now = this.clock();
      if (!Number.isSafeInteger(receivedAt) || receivedAt < 0 || receivedAt > now) throw new FrontRawError('invalid_time', 'input');
      const expiresAt = frontRawExpiresAt(receivedAt);
      if (expiresAt <= now) throw new FrontRawError('expired', 'input');
      const id = randomUUID();
      const digest = digestOf(bytes);
      const content = Buffer.concat([headerBytes({ id, receivedAt, expiresAt, sha256: digest, size: bytes.length }), bytes]);
      opened.push(await this.verify('primary', now));
      opened.push(await this.verify('copy', now));
      if ((this.options.sameDevice ?? sameDev)(opened[0]!.stat, opened[1]!.stat)) throw new FrontRawError('same_device', 'verify', 'copy');
      for (const dir of opened) await this.writeOne(dir, id, content, created);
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
  // 머리가 없거나 깨졌거나 원문과 맞지 않으면, 또는 시계를 모르거나 뒤로 갔으면 읽기를 닫는다(FrontRawError).
  // 읽기는 주 폴더만 본다. 사본은 주 디스크를 잃었을 때 사람이 되살리는 몫이다.
  async read(ref: string, at?: number): Promise<FrontRawRecord | null> {
    let dir: OpenDir | undefined;
    try {
      const id = this.idOf(ref);
      const now = this.clock(at);
      dir = await this.verify('primary', now);
      let handle: FileHandle;
      try { handle = await this.io.open(join(dir.path, id), READ_ONLY); } catch (error) {
        if (errnoCode(error) === 'ENOENT') return null;
        throw this.asError(error, 'read', 'primary');
      }
      try {
        this.check(await handle.stat({ bigint: true }), 'file', 'primary');
        const data = await this.readAll(handle, FRONT_RAW_MAX_BYTES + HEADER_LIMIT, 'primary');
        const head = parseHeader(data);
        const bytes = head ? Buffer.from(data.subarray(head.offset)) : undefined;
        if (!head || !bytes || head.id !== id || bytes.length !== head.size || digestOf(bytes) !== head.sha256) throw new FrontRawError('corrupt', 'read', 'primary');
        if (head.receivedAt > now) throw new FrontRawError('clock_regressed', 'clock', 'primary');
        if (now >= head.expiresAt) return null;
        return { bytes, digest: head.sha256, receivedAt: head.receivedAt, expiresAt: head.expiresAt };
      } finally { await handle.close().catch(() => {}); }
    } catch (error) {
      const failure = this.asError(error, 'read', 'primary');
      this.report('front_raw_read_failed', failure);
      throw failure;
    } finally { await dir?.handle.close().catch(() => {}); }
  }

  // 두 폴더에서 지운다. 주 폴더를 먼저 지워 읽기에서 바로 사라지게 한다. 두 폴더 모두 unlink와 디렉터리 fsync가 끝나야
  // 완료로 돌아온다(지운 파일이 있었으면 true). 한쪽이라도 못 하면 다른 쪽은 지운 뒤 실패를 던진다(완료가 아니다).
  async forget(ref: string): Promise<boolean> {
    const id = this.idOf(ref);
    let removed = false;
    let failure: FrontRawError | undefined;
    for (const role of ['primary', 'copy'] as const) {
      let dir: OpenDir | undefined;
      try {
        dir = await this.verify(role, this.deletionClock());
        try { await this.io.unlink(join(dir.path, id)); removed = true; } catch (error) {
          if (errnoCode(error) !== 'ENOENT') throw new FrontRawError('io', 'unlink', role, errnoCode(error));
        }
        await this.syncDir(dir);
      } catch (error) {
        failure ??= this.asError(error, 'unlink', role);
      } finally { await dir?.handle.close().catch(() => {}); }
    }
    if (failure) { this.report('front_raw_forget_failed', failure); throw failure; }
    return removed;
  }

  // 두 폴더를 따로 훑는다. 최종 파일은 머리의 기한으로만 지우고, 짝(다른 폴더의 같은 이름)이 없다는 이유로는 지우지 않는다:
  // 사본에만 남은 파일은 주 디스크를 잃었을 때 복구의 출발점이다. 임시 파일은 머리의 기한이나 나이 문턱 중 이른 쪽에,
  // 머리가 없거나 깨진 최종 파일은 나이 문턱(수정 시각 기준)에 지운다. 머리가 온전하기 전에는 원문 바이트가 없어 수정 시각으로 재도 된다.
  // 시계가 뒤로 갔으면 본 가장 늦은 시각으로 판정한다. 표식을 확인하지 못한 폴더는 건드리지 않는다.
  // 마지막 성공 시각은 두 폴더를 모두 보고 지울 것이 남지 않았을 때만 바꾼다.
  async purgeExpired(at?: number): Promise<FrontRawPurge> {
    let purged = 0;
    let overdue = 0;
    let failed = false;
    let now: number;
    try { now = this.deletionClock(at); } catch (error) {
      this.report('front_raw_purge_failed', this.asError(error, 'clock'));
      return { purged, overdue };
    }
    for (const role of ['primary', 'copy'] as const) {
      let dir: OpenDir;
      try { dir = await this.verify(role, now); } catch (error) {
        failed = true;
        this.report('front_raw_purge_failed', this.asError(error, 'verify', role));
        continue;
      }
      try {
        let names: string[];
        try { names = await this.io.readdir(dir.path); } catch (error) { throw new FrontRawError('io', 'list', role, errnoCode(error)); }
        let removed = 0;
        for (const name of names) {
          const final = UUID_V4.test(name);
          if (!final && !TEMP_NAME.test(name)) continue;
          if (!await this.due(dir, name, final, now)) continue;
          try {
            await this.io.unlink(join(dir.path, name));
            removed++;
          } catch (error) {
            if (errnoCode(error) === 'ENOENT') continue;
            overdue++;
            failed = true;
            this.report('front_raw_purge_failed', new FrontRawError('io', 'unlink', role, errnoCode(error)));
          }
        }
        purged += removed;
        if (removed) await this.syncDir(dir);
      } catch (error) {
        failed = true;
        this.report('front_raw_purge_failed', this.asError(error, 'list', role));
      } finally { await dir.handle.close().catch(() => {}); }
    }
    this.purgedTotal += purged;
    this.overdue = overdue;
    if (!failed) this.lastSuccess = now;
    return { purged, overdue };
  }

  // 라벨은 고정 이름(dir=primary|copy)뿐이다. 원문·참조·digest는 싣지 않는다.
  metrics(): string {
    const ready = (role: FrontRawDir) => `homelab_bot_front_raw_dir_ready{dir="${role}"} ${this.ready[role] ? 1 : 0}\n`;
    return ready('primary') + ready('copy')
      + `homelab_bot_front_raw_purged_total ${this.purgedTotal}\n`
      + `homelab_bot_front_raw_overdue ${this.overdue}\n`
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
  // 지우는 쪽(잊기·정리)은 시계가 뒤로 가도 멈추지 않고 본 가장 늦은 시각으로 판정한다(일찍 지우는 쪽으로만 기운다).
  private deletionClock(at?: number): number {
    const now = at ?? this.now();
    if (Number.isSafeInteger(now) && now >= 0) this.highWater = Math.max(this.highWater, now);
    if (!Number.isFinite(this.highWater)) throw new FrontRawError('clock_unknown', 'clock');
    return this.highWater;
  }
  private idOf(ref: string): string {
    const id = typeof ref === 'string' ? FRONT_RAW_REF.exec(ref)?.[1] : undefined;
    if (!id) throw new FrontRawError('invalid_ref', 'input');
    return id;
  }
  // 심링크 디렉터리·표식은 따라가지 않는다. 없으면 만들지 않고 실패한다. 표식이 시계보다 늦게 만들어졌으면 시계가 뒤로 간 것이다.
  private async verify(role: FrontRawDir, now: number): Promise<OpenDir> {
    const path = role === 'primary' ? this.options.dir : this.options.copyDir;
    let handle: FileHandle | undefined;
    try {
      try { handle = await this.io.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); } catch (error) {
        const code = errnoCode(error);
        // O_DIRECTORY|O_NOFOLLOW는 심링크에 ELOOP 대신 ENOTDIR을 준다.
        if (code === 'ENOTDIR' && (await this.io.lstat(path).catch(() => undefined))?.isSymbolicLink()) throw new FrontRawError('symlink', 'verify', role, code);
        throw this.asError(error, 'verify', role);
      }
      const stat = this.check(await handle.stat({ bigint: true }), 'directory', role);
      const markerHandle = await this.io.open(join(path, FRONT_RAW_MARKER_FILE), READ_ONLY).catch((error: unknown) => { throw this.asError(error, 'verify', role); });
      let marker: FrontRawMarker;
      try {
        this.check(await markerHandle.stat({ bigint: true }), 'file', role);
        marker = parseFrontRawMarker((await this.readAll(markerHandle, 4096, role)).toString('utf8'));
      } catch (error) {
        throw error instanceof FrontRawError && error.reason === 'marker_invalid' ? new FrontRawError('marker_invalid', 'verify', role) : error;
      } finally { await markerHandle.close().catch(() => {}); }
      if (marker.role !== role) throw new FrontRawError('marker_role', 'verify', role);
      if (marker.initializedAt > now) throw new FrontRawError('clock_regressed', 'clock', role);
      this.ready[role] = true;
      return { role, path, handle, stat };
    } catch (error) {
      await handle?.close().catch(() => {});
      this.ready[role] = false;
      throw this.asError(error, 'verify', role);
    }
  }
  // 소유자는 이 프로세스 uid, group·other 권한 없음(디렉터리 0700, 파일 0600). 원문이라 읽기 권한도 막는다.
  private check(stat: BigIntStats, kind: 'directory' | 'file', role: FrontRawDir): BigIntStats {
    if (kind === 'directory' ? !stat.isDirectory() : !stat.isFile()) throw new FrontRawError(kind === 'directory' ? 'not_directory' : 'not_regular_file', 'verify', role);
    if (stat.uid !== BigInt(this.io.uid())) throw new FrontRawError('owner_mismatch', 'verify', role);
    if (stat.mode & 0o077n) throw new FrontRawError('permissions_too_open', 'verify', role);
    return stat;
  }
  private async writeOne(dir: OpenDir, id: string, content: Buffer, created: { dir: OpenDir; path: string }[]): Promise<void> {
    const temp = join(dir.path, `.${id}.tmp`);
    const target = join(dir.path, id);
    const handle = await this.io.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      .catch((error: unknown) => { throw this.ioError(error, 'write', dir.role); });
    created.push({ dir, path: temp });
    try {
      try {
        let offset = 0;
        while (offset < content.length) offset += (await handle.write(content, offset, content.length - offset, null)).bytesWritten;
      } catch (error) { throw this.ioError(error, 'write', dir.role); }
      try { await handle.sync(); } catch (error) { throw this.ioError(error, 'fsync', dir.role); }
    } finally { await handle.close().catch(() => {}); }
    // link는 대상 이름이 있으면 EEXIST로 실패한다. rename과 달리 남의 파일을 덮어쓰지 않는다.
    try { await this.io.link(temp, target); } catch (error) { throw this.ioError(error, 'link', dir.role); }
    created.push({ dir, path: target });
    try { await this.io.unlink(temp); } catch (error) { throw this.ioError(error, 'unlink', dir.role); }
    await this.syncDir(dir);
  }
  // 실패한 올리기의 흔적을 지운다. 모두 지우고 디렉터리 fsync까지 끝났으면 true. 못 지운 파일은 정리가 지운다.
  private async discard(created: { dir: OpenDir; path: string }[]): Promise<boolean> {
    let complete = true;
    const touched = new Set<OpenDir>();
    for (const { dir, path } of created) {
      try { await this.io.unlink(path); touched.add(dir); } catch (error) {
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
    try { await dir.handle.sync(); } catch (error) { throw new FrontRawError('io', 'dirsync', dir.role, errnoCode(error)); }
  }
  // 지울 때가 됐는지. 머리가 온전한 최종 파일은 기한으로만, 그 밖은 나이 문턱(임시 파일은 기한과 나이 중 이른 쪽)으로 본다.
  private async due(dir: OpenDir, name: string, final: boolean, now: number): Promise<boolean> {
    let handle: FileHandle;
    try { handle = await this.io.open(join(dir.path, name), READ_ONLY); } catch (error) {
      if (errnoCode(error) === 'ENOENT') return false;
      throw new FrontRawError('io', 'read', dir.role, errnoCode(error));
    }
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile()) return false;
      const buffer = Buffer.alloc(HEADER_LIMIT);
      const { bytesRead } = await handle.read(buffer, 0, HEADER_LIMIT, 0);
      const head = parseHeader(buffer.subarray(0, bytesRead));
      const valid = head !== null && head.id === (final ? name : TEMP_NAME.exec(name)?.[1]);
      if (valid && head.expiresAt <= now) return true;
      if (final && valid) return false;
      return now - Number(stat.mtimeMs) >= FRONT_RAW_ORPHAN_AGE_MS;
    } catch (error) { throw new FrontRawError('io', 'read', dir.role, errnoCode(error)); }
    finally { await handle.close().catch(() => {}); }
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
