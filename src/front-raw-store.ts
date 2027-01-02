// 현관이 받은 말의 원문 보관소(D-201). 원문은 DB가 아니라 주 폴더(서버 루트 디스크)와 사본 폴더(둘째 SSD)에만 두고,
// 두 곳 모두 받은 때부터 같은 기한에 지운다(D-22: 168시간, 만료 즉시 가림). DB를 거치면 WAL·base backup으로 기한 뒤에도 남기 때문이다.
// 보관소는 바이트만 받는다. 바이트 꼴은 front-raw-bytes.ts가 정하고 여기서는 모른다.
// 두 폴더와 표식은 보관소를 열기 전에 사람이 호스트 설치기로 만든다. 봇은 폴더·표식을 만들지 않고, 표식이 없거나 소유·권한·역할이 다르면 쓰지 않는다.
// SSD가 빠져 마운트 지점만 남으면 그 자리는 루트 디스크라, 표식 없이 쓰면 사본이 루트 디스크로 샌다(삭제 원장과 같은 규칙).
//
// 파일 한 개 = 머리 한 줄 + 원문 바이트. 머리는 저장용 메타데이터이고 digest 입력이 아니다:
//   {"v":1,"id":<UUID>,"receivedAt":<ms>,"expiresAt":<ms>,"sha256":<원문 바이트의 SHA-256>,"size":<원문 바이트 수>}\n
// 각 디스크의 파일이 자기 기한을 스스로 들고 있어, 봇 밖의 정리 작업이나 주 디스크를 잃은 뒤 사본 복원도 그 디스크만으로 기한을 안다.
// 기한은 머리에서만 읽는다. 수정 시각·복사 시각으로 다시 세면 복원한 옛 원문이 다시 열린다.
// 머리나 하한 파일의 꼴을 바꾸면 표식 판(FRONT_RAW_MARKER_VERSION)도 올린다. 봇 밖 정리 작업은 봇과 다른 이미지로 돌 수 있고,
// 모르는 꼴의 파일은 판정하지 못한 것으로 남겼다가 FRONT_RAW_UNREADABLE_KEEP_MS가 지나면 지우므로 옛 이미지가 새 꼴의 파일을 지울 수 있다.
// 판이 다르면 옛 이미지는 표식을 marker_invalid로 거절해 폴더를 열지 않는다(지우지 않고 실패로 끝난다).
// 읽기 가림은 만료 정각부터 즉시다. 물리 삭제는 정리(purgeExpired 또는 봇 밖 정리 작업)가 돌아 성공해야 일어난다:
// 정리가 돌지 않거나 실패하는 동안 만료 파일은 디스크에 남고, 그 수는 overdue·unreadable 지표로 드러난다.
//
// 전제(깨지면 보관소가 지켜 주지 못한다. 하한을 낮은 값으로 덮거나, 쓰는 중인 임시 파일을 정리가 지울 수 있다):
// 1. 한 폴더 쌍은 보관소 하나만 연다. 프로세스 사이(봇 밖 정리 작업, 겹친 두 봇 파드, worker thread 포함)는 두 폴더 디렉터리 자체에
//    거는 배타 flock이 막는다: 첫 연산이 주 → 사본 순서로 기다리지 않고 잡아 close()까지 쥐고, 하나라도 못 잡으면 잡은 것을 놓고
//    어느 폴더도 열지 않은 채 in_use(단계 lock)다. 잠금 파일은 만들지 않는다(전제 2). 잠금은 같은 커널 안에서만 통한다(두 폴더는
//    한 노드의 로컬 디스크다). 한 모듈 인스턴스 안에서는 점유 표가 먼저 막는다: 첫 연산이 두 경로를 한 번에(동기로) 잡고,
//    둘째 보관소는 어느 폴더에도 손대기 전에 in_use다. 앞의 것을 close()한 뒤에 연다. 한 보관소의 연산(쓰기·읽기·정리·잊기·닫기)은
//    한 줄로 차례로 돈다.
// 2. 두 폴더·표식과 그 위 경로는 설치기가 보관소를 열기 전에 준비하고, 보관소는 그것들을 만들거나 지우지 않는다(하한 파일과 원문만 쓴다).
//    운영 조건: 보관소가 열린 동안(첫 연산부터 close()까지) 아무도 두 폴더와 그 위 경로를 옮기거나 바꿔치지 않는다. 경로 대조(confirm)는
//    보이는 교체만 잡고, 마지막 대조 뒤(참조를 돌려주기 직전) 교체나 같은 폴더를 다른 경로로 여는 것(bind mount 등)은 보지 못한다.
// 3. 봇은 replicas 1·배포 전략 Recreate이고 두 PVC는 한 노드 RWO다. Recreate가 옛 파드의 종료를 기다리는 것은 배포 롤아웃뿐이라,
//    관리자가 파드를 직접 지우거나 파드가 축출되면 옛 파드가 끝나기 전에 새 파드가 뜰 수 있다. 그 겹침 동안 새 파드의 보관소는
//    옛 파드가 끝나 잠금이 풀릴 때까지 in_use다. 봇 밖의 정리 작업(front-raw-purge.ts)도 같은 잠금을 잡으므로, 봇이 보관소를
//    쥔 동안에는 아무것도 열지 않고 건너뛴다.
//
// 짝 기록: 봇이 두 폴더를 정상으로 연 정리에서 두 표식의 세대를 함께 적은 파일(front-raw-pair.json)을 두 폴더에 하나씩 둔다. 다음부터 기록과
// 실제 세대가 다르면 다른 보관소의 폴더가 붙은 것이라 읽기·쓰기·정리를 모두 닫는다(pair_mismatch). 기록이 하나도 없으면 봇의 정리가 적는다.
// 이미 원문이 든 두 폴더에 같은 이름이 하나도 없으면 적지 않고 닫는다. 봇 밖 정리 작업은 짝을 정하지 않는다: 기록이 없으면 지우지 않고
// pair_missing이다. 폴더 하나를 새로 만들어 바꿨으면(디스크 교체) 사람이 남은 폴더의 짝 기록을 지워야 다시 짝을 적는다.
//
// 시계 확인: 하한은 낮추지 않으므로 앞으로 튄 시계를 한 번 남기면 기한 전 원문을 지우고, 시계를 고친 뒤에도 보관소가 막힌다. 그래서 하한을
// 올리거나 지우기 전에 그 시각을 커널 가동 시간(시계를 바꿔도 튀지 않는다)과 견준다(trusts). 기준은 정리가 마지막으로 믿은 (부팅, 가동 시간, 시각)을
// 주 폴더에 적은 파일(front-raw-anchor.json)이다. 봇이 꺼져 있어도 장비가 켜져 있으면 가동 시간이 함께 흘러, 며칠 뒤의 시각도 맞는지 안다.
// 가르지 못하면(장비가 오래 꺼져 있었거나 시계가 튐) clock_unconfirmed다: 하한을 올리지 않고 지우지도 않으며 정리는 미완료로 알린다.
// 읽기·쓰기는 그대로 열어 둔다. 그 시계가 FRONT_RAW_CLOCK_SETTLE_MS 동안 가동 시간과 나란히 가면 맞는 시계로 보고 다시 올리고 지운다.
//
// 시각 하한: 두 폴더에 각각 하한 파일(front-raw-clock.json)을 두고, 쓰기·읽기·정리 때 그때의 시각으로 올린다(낮추지 않는다).
// 하한은 임시 이름에 쓰고 fsync한 뒤 rename하고 디렉터리를 fsync한다. 그래서 하한 이름이 가리키는 파일은 언제나 완성된 한 줄이고,
// 비었거나 꼴이 틀리면 손상으로 닫는다. 파일·디렉터리 fsync를 이 프로세스가 확인한 값만 내구 값으로 믿는다. 확인하지 않은 값
// (fsync가 실패한 뒤 보이는 값, 재시작 뒤 처음 보는 값)은 읽을 때 파일과 디렉터리를 다시 fsync하고, 성공해야 연산을 연다.
// 읽기·쓰기·지난 입력은 두 하한의 최댓값보다 이른 시계면 닫는다(다시 재지 않는다). 이번에 읽지 못한 하한은 이 프로세스가 전에
// 내구성을 확인한 값으로 센다. 거절한 표본은 다음 연산·close()도 하한에 쓰지 않는다.
// 그래서 재시작한 새 인스턴스의 시계가 되감겨도, 한 번 만료를 본 원문은 다시 열리지 않는다.
// 모르면 닫는다:
// - 원문을 내주는 근거는 그 연산이 실제로 본 시계뿐이다. 시작과 끝(마지막 I/O 뒤) 시계가 모두 만료 전이고, 끝 시계가 시작 때 본 시계·
//   이미 있던 두 하한·이 프로세스가 믿은 시각보다 이르지 않고, 시작 시계가 받은 때보다 이르지 않아야 연다. 읽기에 넘긴 시각(at)은
//   가림을 앞당기기만 하고 하한에도 믿은 시각에도 남기지 않는다.
// - 시계 값은 연 폴더의 표식 초기화 시각보다 이르지 않음을 확인한 뒤에야 믿는다. 모르거나 되감긴 시계로는 하한을 올리지 않는다.
// - 정리가 지우는 근거는 이번 연산에서 내구성을 확인한 하한뿐이다. 메모리에만 있는 시각, 남기지 못한 시각, 믿지 못할 시계로는 지우지 않는다.
// - 정리는 두 폴더의 표식·장치·짝·두 하한·시계를 모두 확인한 뒤에만 어느 쪽이든 지우기 시작한다.
// - 하한은 두 폴더의 장치가 다름을 확인한 쌍에만 쓴다. 같은 장치이거나 한쪽 표식을 읽지 못해 비교하지 못하면 쓰지 않는다.
// - 닫기(close(2))를 포함해 어느 호출이든 오류를 알리면 그 연산은 성공을 알리지 않는다(참조·원문·null·잊기 완료·정리 완료·expired 없음).
//   닫기 오류를 알린 임시 하한 파일은 하한 이름으로 올리지 않는다.
// 이 인스턴스가 본 실제 시계 표본(시작·끝·정리)은 확인하지 못한 시계의 것을 빼고 모두 기억한다. 다음 표본은 그보다 이르면 되감긴 것이고, 본 시각은 다음 연산(잊기 포함)과
// close()가 두 하한에 따로 남긴다(한쪽이 실패해도 다른 쪽을 시도한다). 만료를 본 시각(읽기 끝, 쓰기 끝, 지난 입력)은 그 연산이 바로 남기고,
// 표식 대조나 기록 하나라도 실패하면 expired·null 대신 그 오류를 돌려준다(시각은 메모리에 남는다).
// close()는 본 시각이 한쪽 하한에만 있어도 다른 쪽을 한 번 더 시도하고, 한쪽 이상에 있으면 성공한다. 어느 쪽에도 못 남기면 실패하고
// 같은 경로 쌍의 다음 보관소가 그 시각을 넘겨받는다. 경로 하나만 겹치는 쌍은 그 시각으로 시계를 막기만 한다.
// 한계: 한쪽 하한만 최신인 채 닫혔으면 다른 쪽 디스크만 남았을 때 최신 하한이 없을 수 있다. 그때는 밖의 믿을 시각을 확인한 뒤 연다.
// 한계: 두 하한 모두에 남기지 못한 채 프로세스가 사라지면 그 시각을 잃는다. 재시작한 인스턴스의 시계가 그보다 되감겨 있으면
// 그 사이 만료를 본 원문이 다시 열릴 수 있다(밖의 믿을 시각이 있어야 막는다).
// 한계: 두 디스크를 함께 옛 상태로 되돌린 복원(하한 파일까지 옛 값)은 막지 못한다. 복원 절차가 반입 전에 머리의 기한을 확인해야 한다.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { link, lstat, open, readdir, rename, unlink } from 'node:fs/promises';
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
// 정리 주기 권장값. 다른 원문 정리(raw-text-retention.ts)와 같은 1시간이다. 봇이 보관소를 쥔 동안에는 봇 밖의 정리 작업이
// 잠금을 못 잡아 건너뛰므로, 그때의 정리는 이 주기다.
export const FRONT_RAW_PURGE_EVERY_MS = 3_600_000;
// 머리가 온전하지 않은 임시 파일을 지우는 나이 문턱. 머리와 원문을 한 번에 쓰고 머리가 앞이라, 머리가 온전하기 전에는 원문 바이트가 없다.
// 머리가 온전한 임시 파일과 최종 파일에는 쓰지 않는다(due 참고).
export const FRONT_RAW_ORPHAN_AGE_MS = 3_600_000;
// 머리를 읽지 못했거나 규격·판이 다른 최종 파일을 남겨 두는 기간(수정 시각부터). 기한을 모르니 가장 긴 기한의 두 배까지 두고, 그동안 정리는
// 미완료로 알린다. 끝을 두는 이유는 기한을 모르는 원문이 끝없이 쌓이지 않게 하려는 것이다.
export const FRONT_RAW_UNREADABLE_KEEP_MS = 2 * FRONT_RAW_RETENTION_MS;
// 시계 확인의 폭. SLACK: 같은 부팅에서 가동 시간보다 이만큼까지 앞선 시계는 시각 맞춤으로 본다. 하한이 시계보다 이만큼까지 늦은 것도 같다.
// BOOT_GAP: 다시 부팅했으면 꺼져 있던 시간을 잴 수 없다. 정리 주기 한 번과 보통의 재부팅이 드는 만큼만 받아들인다.
// SETTLE: 확인하지 못한 시계를 맞는 시계로 보기까지 가동 시간과 나란히 가야 하는 시간. 그 사이 경보를 본 사람이 시계를 고칠 수 있다.
export const FRONT_RAW_CLOCK_SLACK_MS = 600_000;
export const FRONT_RAW_CLOCK_BOOT_GAP_MS = 3 * 3_600_000;
export const FRONT_RAW_CLOCK_SETTLE_MS = 24 * 3_600_000;
// 한 번 올리기의 상한(원문 바이트). 넘으면 쓰지 않는다. 로컬 PV의 표기 용량은 실제 상한이 아니라서 크기를 여기서 묶는다.
export const FRONT_RAW_MAX_BYTES = 65_536;

// 표식 계약 v1. 두 폴더에 각각 하나, 역할(primary|copy)이 그 폴더와 맞아야 한다. 셸(호스트 설치기)이 같은 바이트를 쓴다.
export const FRONT_RAW_MARKER_FILE = 'front-raw.json';
export const FRONT_RAW_MARKER_FORMAT = 'homelab-bot-front-raw';
export const FRONT_RAW_MARKER_VERSION = 1;
// 시각 하한 파일. 봇이 처음 필요할 때 만든다. 한 줄 고정 길이다:
//   {"format":"homelab-bot-front-raw-clock","version":1,"seenAt":"<16자리 0 채움 ms>"}\n
export const FRONT_RAW_CLOCK_FILE = 'front-raw-clock.json';
// 보관소가 쓰는 관리 파일(하한·짝·기준점)의 임시 이름. 고정 이름이라 중단으로 남아도 다음 쓰기가 덮는다(한 프로세스만 연다는 전제).
// 정리의 대상 이름 꼴과 겹치지 않는다.
const tempOf = (name: string) => `${name}.tmp`;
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

// 짝 기록. 두 폴더에 같은 바이트로 둔다: {"format":"homelab-bot-front-raw-pair","version":1,"primary":<세대>,"copy":<세대>}\n
// 짝 기록과 기준점은 표식 판에 묶이지 않는다. 이 파일들을 모르는 봇은 이름 꼴이 달라 읽지도 지우지도 않는다(scan).
export const FRONT_RAW_PAIR_FILE = 'front-raw-pair.json';
interface Pair { primary: string; copy: string }
const pairBytes = (pair: Pair) => Buffer.from(`${JSON.stringify({ format: 'homelab-bot-front-raw-pair', version: 1, primary: pair.primary, copy: pair.copy })}\n`);
function parsePair(data: Buffer): Pair | null {
  try {
    const { primary, copy } = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
    if (typeof primary !== 'string' || typeof copy !== 'string') return null;
    return pairBytes({ primary, copy }).equals(data) ? { primary, copy } : null;
  } catch { return null; }
}
// 시계 기준점. trusted는 정리가 마지막으로 믿은 시각, suspect는 확인하지 못한 시계를 처음 본 때다. 주 폴더에만 둔다.
export const FRONT_RAW_ANCHOR_FILE = 'front-raw-anchor.json';
// 부팅 식별자와 그 부팅의 가동 시간(ms).
export interface FrontRawUptime { boot: string; ms: number }
interface Mark extends FrontRawUptime { at: number }
interface Anchor { trusted: Mark | null; suspect: Mark | null }
const markOf = (mark: Mark | null) => mark && { boot: mark.boot, ms: mark.ms, at: mark.at };
const anchorBytes = (anchor: Anchor) => Buffer.from(`${JSON.stringify({ format: 'homelab-bot-front-raw-anchor', version: 1,
  trusted: markOf(anchor.trusted), suspect: markOf(anchor.suspect) })}\n`);
function parseAnchor(data: Buffer): Anchor | null {
  const valid = (mark: Mark | null) => mark === null || (typeof mark.boot === 'string' && msValue(mark.ms) && msValue(mark.at));
  try {
    const { trusted, suspect } = JSON.parse(data.toString('utf8')) as Anchor;
    return valid(trusted) && valid(suspect) && anchorBytes({ trusted, suspect }).equals(data) ? { trusted, suspect } : null;
  } catch { return null; }
}
// /proc/uptime은 절전 시간까지 세고(CLOCK_BOOTTIME) 컨테이너 안에서도 노드의 값이라, 봇과 봇 밖 정리 작업이 같은 값을 본다.
function systemUptime(): FrontRawUptime | null {
  try {
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const ms = Math.round(Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]) * 1000);
    return boot && msValue(ms) ? { boot, ms } : null;
  } catch { return null; }
}

export type FrontRawDir = 'primary' | 'copy';
export type FrontRawStage = 'config' | 'input' | 'lock' | 'clock' | 'verify' | 'write' | 'fsync' | 'link' | 'unlink' | 'dirsync' | 'read' | 'list';
export type FrontRawReason = 'invalid_path' | 'missing' | 'symlink' | 'not_directory' | 'not_regular_file' | 'owner_mismatch'
  | 'permissions_too_open' | 'permissions_mismatch' | 'marker_invalid' | 'marker_role' | 'same_device' | 'replaced' | 'invalid_ref'
  | 'invalid_time' | 'too_large' | 'empty' | 'expired' | 'expired_during_write' | 'corrupt' | 'clock_unknown' | 'clock_regressed'
  | 'clock_unconfirmed' | 'pair_missing' | 'pair_mismatch' | 'exists' | 'no_space' | 'io' | 'in_use' | 'unlocked' | 'closed';
// 메시지·필드에는 원문·digest·참조를 넣지 않는다. code는 errno 이름이거나, 잠금 도구를 돌리지 못했을 때의 고정 이름
// (flock_spawn 실행 못 함, flock_failed 이상 종료, flock_timeout 시한)이다. 경로·메시지는 싣지 않는다.
// unlocked: 잠금 핸들을 열지 못해(없음·디렉터리 아님·심링크·권한) 잠금을 건너뛴 폴더를 verify가 연 경우다. code는 그때 열기의 errno 이름이다.
// 잠근 뒤 폴더가 바뀐 replaced와 가르는 이유: 기동 직후 늦게 생긴 폴더를 바꿔치기로 읽지 않게.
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
// 머리를 바이트까지 같은 꼴로만 받는다. 기한이 받은 때 + 168시간이 아니면, 크기가 올리기가 받는 범위(1~상한)가 아니면 깨진 것으로 본다.
function parseHeader(data: Buffer): (Header & { offset: number }) | null {
  const end = data.subarray(0, HEADER_LIMIT).indexOf(0x0a);
  if (end < 0) return null;
  try {
    const { id, receivedAt, expiresAt, sha256, size } = JSON.parse(data.subarray(0, end).toString('utf8')) as Record<string, unknown>;
    if (typeof id !== 'string' || !UUID_V4.test(id) || !Number.isSafeInteger(receivedAt) || expiresAt !== frontRawExpiresAt(receivedAt as number)
      || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isSafeInteger(size)
      || (size as number) < 1 || (size as number) > FRONT_RAW_MAX_BYTES) return null;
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
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
  readdir(path: string): Promise<string[]>;
  lstat(path: string): Promise<BigIntStats>;
  uid(): number;
}
const DEFAULT_IO: FrontRawIo = {
  open: (path, flags, mode) => open(path, flags, mode), link: (from, to) => link(from, to), rename: (from, to) => rename(from, to),
  unlink: path => unlink(path),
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
  // 잠금 도구 경로와 시한. 시험만 바꾼다(도구 실행 실패를 일으키려고).
  flock?: FrontRawFlock;
  // 커널 가동 시간. 모르면 null이고 그때는 어느 시계도 확인하지 못한다. 시험만 바꾼다.
  uptime?: () => FrontRawUptime | null;
  // 짝 기록이 없을 때 적을지(establish, 봇) 닫을지(require, 봇 밖 정리 작업).
  pairing?: 'establish' | 'require';
}
export interface FrontRawFlock { path: string; timeoutMs: number }
export interface FrontRawStored { ref: string; digest: string; expiresAt: number }
export interface FrontRawRecord { bytes: Buffer; digest: string; receivedAt: number; expiresAt: number }
// purged: 이번에 지우고 디렉터리 fsync까지 확인한 파일 수. overdue: 지울 때가 됐는데 지우지 못했거나 지운 것의 fsync를 확인하지 못한 수
// (fsync를 못 한 삭제는 그 디렉터리를 fsync할 때까지 계속 센다. 그 디렉터리가 바뀌었으면 재시작 전까지 남는다).
// unreadable: 열거나 읽지 못했거나 머리가 규격·판과 달라 지울 때인지 판정하지 못한 항목 수. complete: 두 폴더를 모두 끝까지 보고 남은 일이 없을 때만 true.
// overdue 0이라도 complete가 false면 "확인된 0건"이 아니다.
// usable: 미완료의 까닭이 규격과 다른 머리를 남긴 것이나 확인하지 못한 시계뿐이라 읽기·쓰기는 받아도 될 때만 있다.
export interface FrontRawPurge { purged: number; overdue: number; unreadable: number; complete: boolean; usable?: true }
interface OpenDir { role: FrontRawDir; path: string; handle: FileHandle; stat: BigIntStats; generation: string; initializedAt: number; closed?: boolean }
// failed는 정리를 믿을 수 없는 실패, waiting은 일부러 남긴 것(규격과 다른 머리, 확인하지 못한 시계)이다.
interface Tally { purged: number; overdue: number; unreadable: number; unscanned: number; failed: boolean; waiting: boolean }
// 실패한 올리기가 만든 이름. file은 만든 파일, parent는 만든 직후 그 경로에 있던 디렉터리의 (dev, ino)이고 열어 둔 폴더와 같을 때만 있다
// (폐기를 이 실체에 묶는다).
interface Created { dir: OpenDir; path: string; file?: BigIntStats; parent?: BigIntStats }

const digestOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const sameDev = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev;
const sameNode = (a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }) => a.dev === b.dev && a.ino === b.ino;
const nodeKey = (stat: { dev: bigint; ino: bigint }) => `${stat.dev}:${stat.ino}`;
// signal이 오면 look의 결과를 기다리지 않고 signal.reason으로 실패한다. look은 뒤에서 계속 돌므로 아무것도 바꾸지 않는 읽기에만 쓴다.
async function unlessAborted<T>(signal: AbortSignal | undefined, look: () => Promise<T>): Promise<T> {
  if (!signal) return look();
  signal.throwIfAborted();
  let stop = () => {};
  const aborted = new Promise<never>((_resolve, reject) => { stop = () => { reject(signal.reason); }; });
  signal.addEventListener('abort', stop, { once: true });
  try { return await Promise.race([look(), aborted]); } finally { signal.removeEventListener('abort', stop); }
}
const ROLES = ['primary', 'copy'] as const;
// 이 프로세스에서 폴더 경로를 잡은 보관소(전제 1·2). 같은 폴더를 두 보관소가 열면 서로의 하한·쓰기 상태를 모른 채 겹친다.
const CLAIMS = new Map<string, FrontRawStore>();
// close()까지 어느 하한에도 남기지 못한 시각. 키는 그 보관소의 경로 쌍이다. 같은 쌍을 다시 잡는 보관소가 자기 관측으로 넘겨받아 남기고,
// 경로 하나만 겹치는 보관소는 그보다 이른 시계를 막는 데만 쓰고 넘겨받지 않는다(그 쌍의 표식과 대조해 버리면 원래 쌍에 남길 시각이 사라진다).
const UNRECORDED = new Map<string, { paths: Record<FrontRawDir, string>; at: number }>();
const pairKey = (paths: Record<FrontRawDir, string>) => JSON.stringify([paths.primary, paths.copy]);
// 연 폴더 핸들을 모두 닫고 첫 닫기 오류를 돌려준다. close(2)는 앞선 쓰기의 오류(EIO·EDQUOT)를 늦게 알릴 수 있어, 닫기 오류는 그 핸들로 한 일을
// 확인하지 못한 것으로 본다. 오류가 나도 fd는 풀리니 다시 닫지 않는다.
const closeDirs = async (dirs: OpenDir[]): Promise<{ error: unknown; role: FrontRawDir } | undefined> => {
  let failure: { error: unknown; role: FrontRawDir } | undefined;
  for (const dir of dirs) {
    if (dir.closed) continue;
    dir.closed = true;
    try { await dir.handle.close(); } catch (error) { failure ??= { error, role: dir.role }; }
  }
  return failure;
};
// 폴더 잠금. Node에는 flock(2) API가 없어 util-linux flock에 디렉터리 fd를 자식의 fd 3으로 넘겨 비차단으로 잡는다.
// flock(2) 잠금은 열린 파일 설명에 붙으므로 자식이 끝나도 이 프로세스가 같은 설명의 fd를 쥔 동안 남는다. 놓을 때는 -u로 먼저 풀고
// 닫는다(unlock 참고). 프로세스가 죽으면 커널이 푼다. Node가 여는 fd는 O_CLOEXEC라 봇이 띄우는 다른 자식은 exec 뒤에는 잠금 fd를
// 쥐지 않는다(fork부터 exec까지는 사본을 쥔다). PATH를 믿지 않고 이미지가 빌드 때 확인하는 절대 경로를 쓴다(Dockerfile).
const FLOCK = '/usr/bin/flock';
const FLOCK_BUSY = 75;
// 폴더 잠금 핸들을 열지 못했을 때 잠금 실패로 보지 않는 errno. verify가 같은 경로를 열어 없음·심링크·권한으로 알린다.
const VERIFY_EXPLAINS = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES']);
// -n이 있어 기다리지 않지만, 자식이 멈추면 연산 줄 전체가 멈추므로 시한을 둔다. 시한에 걸리면 잠금 실패(io, flock_timeout)로 본다.
const DEFAULT_FLOCK: FrontRawFlock = { path: FLOCK, timeoutMs: 10_000 };
// 도구가 끝난 모양: 종료 코드, 신호로 끝남, 띄우지 못함, 시한에 죽임.
type FlockExit = number | 'signal' | 'spawn' | 'timeout';
// 디렉터리 fd를 자식의 fd 3으로 넘겨 도구를 돌린다. 시한에 죽인 자식은 신호로 끝나 이상 종료와 모양이 같으므로 표시로 가른다.
function runFlock(fd: number, args: string[], flock: FrontRawFlock): Promise<FlockExit> {
  return new Promise(resolve => {
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (exit: FlockExit) => { if (!settled) { settled = true; clearTimeout(timer); resolve(exit); } };
    const child = spawn(flock.path, [...args, '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], env: {} });
    timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, flock.timeoutMs);
    child.once('error', () => settle(timedOut ? 'timeout' : 'spawn'));
    child.once('exit', code => settle(timedOut ? 'timeout' : code ?? 'signal'));
  });
}
// 잡았으면 true, 다른 열린 파일 설명이 쥐고 있으면 false. 도구를 돌리지 못하면 그 폴더의 io(lock)로 실패하고 code에 고정 이름을 싣는다:
// spawn 오류의 errno(ENOENT 등)를 그대로 실으면 폴더를 열지 못한 것과 구별되지 않는다.
async function flockNow(fd: number, role: FrontRawDir, flock: FrontRawFlock): Promise<boolean> {
  const exit = await runFlock(fd, ['-n', '-E', String(FLOCK_BUSY)], flock);
  if (exit === 0) return true;
  if (exit === FLOCK_BUSY) return false;
  throw new FrontRawError('io', 'lock', role, exit === 'spawn' ? 'flock_spawn' : exit === 'timeout' ? 'flock_timeout' : 'flock_failed');
}
// run이 끝나면 핸들을 닫는다. run이 실패하면 그 오류를, 닫기만 실패하면 닫기 오류를 던진다(닫기 오류를 삼키지 않는다).
async function closing<T>(handle: FileHandle, run: () => Promise<T>, onClose: (error: unknown) => unknown): Promise<T> {
  let result: T;
  try { result = await run(); } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
  try { await handle.close(); } catch (error) { throw onClose(error); }
  return result;
}

export class FrontRawStore {
  private readonly io: FrontRawIo;
  private readonly now: Clock;
  private readonly log: Log;
  // 마지막으로 확인한 폴더 상태. 확인 전이면 null이고 지표는 0이다. 사본은 주 폴더와 장치를 비교해 통과해야 1이다.
  private readonly ready: Record<FrontRawDir, boolean | null> = { primary: null, copy: null };
  // 이 프로세스가 믿은 가장 늦은 시각(표식과 대조한 실제 시계, 하한에서 읽은 값). 되감긴 시계로 만료된 원문이 다시 열리지 않게
  // 시계를 막는 데만 쓰고, 지우는 근거로는 쓰지 않는다(정리는 내구성을 확인한 하한으로만 지운다).
  private highWater = -Infinity;
  // 표식과 아직 대조하지 못한 관측(표식을 읽지 못한 때 본 만료, 앞 보관소가 남기지 못한 시각). 두 표식과 대조해 믿거나 하한에 남길 때까지
  // 시계를 막고 close()가 남겨 본다. 표식보다 이르면 되감긴 시계였으니 버린다.
  private pending = -Infinity;
  // 경로 하나만 겹치는 다른 쌍이 남기지 못한 시각. 시계를 막는 데만 쓰고 이 보관소가 남길 몫은 아니다(그 쌍을 다시 열 때 남긴다).
  private inherited = -Infinity;
  private readonly paths: Record<FrontRawDir, string>;
  private readonly key: string;
  private readonly sameDevice: (primary: BigIntStats, copy: BigIntStats) => boolean;
  // 폴더마다 파일·디렉터리 fsync까지 확인한 하한: 그 폴더 (dev, ino), 하한 파일 inode, 값 한 쌍만 둔다.
  private readonly durable: Partial<Record<FrontRawDir, { dir: string; ino: bigint; value: number }>> = {};
  // 폴더마다 close()까지 쥐는 잠금 핸들과 잡을 때의 (dev, ino). 연산마다 verify가 연 디렉터리와 견준다.
  private readonly locks: Partial<Record<FrontRawDir, { handle: FileHandle; stat: BigIntStats }>> = {};
  // 이번 잠금 시도에서 핸들을 열지 못해 건너뛴 폴더와 그 errno 이름. verify가 unlocked로 닫을 때 싣는다.
  private readonly skipped: Partial<Record<FrontRawDir, string>> = {};
  private readonly flock: FrontRawFlock;
  private readonly uptime: () => FrontRawUptime | null;
  private readonly pairing: 'establish' | 'require';
  // 짝을 확인한 두 폴더(장치·inode·세대). 같은 쌍이면 짝 기록을 다시 읽지 않는다.
  private paired: string | null = null;
  // 겹치는 원문이 없어 짝을 적지 않은 두 폴더. 닫기까지 이 쌍에는 하한도 쓰지 않는다. 폴더를 바꾸면(장치·inode·세대) 다시 본다.
  private foreign: string | null = null;
  // 읽어 둔 기준점과 그 폴더의 (dev, ino). 잠금을 쥔 동안 이 보관소만 쓴다. null이면 파일이 깨져 견줄 기준이 없다.
  private anchor: { dir: string; value: Anchor | null } | null = null;
  // 마지막 판정이 확인하지 못한 시계였는지. 그동안의 끝 표본은 기억하지 않는다: 시계를 고친 뒤 이 인스턴스가 스스로 막히지 않게.
  private unconfirmed = false;
  // unlink는 됐지만 디렉터리 fsync를 아직 확인하지 못한 수. 키는 그 디렉터리의 (dev, ino)라, 다른 디렉터리의 fsync로는 확정하지 않는다.
  private readonly unsynced = new Map<string, number>();
  // 연산을 한 줄로 세운다. 겹친 연산이 서로의 하한·정리 판정·쓰는 중인 임시 파일을 덮지 않게.
  private queue: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private claimed = false;
  private closed = false;
  private closing?: Promise<void>;
  private purgedTotal = 0;
  private overdue = 0;
  private unreadable = 0;
  private unscanned = 0;
  private lastComplete = false;
  private lastSuccess: number | null = null;
  constructor(options: FrontRawStoreOptions) {
    // 설정은 여기서 한 번만 읽는다. 호출자가 뒤에 설정 객체를 고쳐도 검증·점유·해제는 검증한 그 두 경로로 한다.
    const paths = { primary: options.dir, copy: options.copyDir };
    if (frontRawPathProblem(paths.primary, paths.copy)) throw new FrontRawError('invalid_path', 'config');
    this.paths = paths;
    this.key = pairKey(paths);
    this.io = options.io ?? DEFAULT_IO;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? jsonLog;
    this.sameDevice = options.sameDevice ?? sameDev;
    this.flock = options.flock ?? DEFAULT_FLOCK;
    this.uptime = options.uptime ?? systemUptime;
    this.pairing = options.pairing ?? 'establish';
  }

  // 잡은 폴더를 놓는다. 줄에 선 연산이 끝난 뒤에 놓고, 그 뒤의 연산은 closed로 실패한다. 같은 폴더를 새 보관소로 열려면 먼저 닫는다.
  // 이 인스턴스가 본 시각(시계 표본·만료 관측) 중 어느 한 하한에라도 없는 것이 있으면 놓기 전에 두 하한에 남겨 본다. 한쪽에만 있어도
  // 다른 쪽을 한 번 더 시도한다(그 디스크만 남았을 때를 위해). 성공 조건은 한쪽 이상에 남는 것이다. 어느 쪽에도 못 남기면 폴더는 놓되
  // 그 시각을 같은 경로 쌍의 다음 보관소에 넘기고 실패한다.
  close(): Promise<void> {
    this.closed = true;
    if (!this.closing) {
      if (this.queued === 0 && !this.lagging()) this.closing = this.unlock().then(() => this.release());
      else this.closing = this.enqueue(() => this.closeOnce());
    }
    return this.closing;
  }
  private async closeOnce(): Promise<void> {
    try {
      if (this.lagging()) await this.record();
    } catch (error) {
      // 표식보다 이른 관측을 버린 것뿐이거나 한쪽에는 남았으면 실패가 아니다. 어느 하한에도 없는 시각이 남았을 때만 실패하고 넘긴다.
      if (this.unrecorded()) {
        const held = UNRECORDED.get(this.key)?.at ?? -Infinity;
        UNRECORDED.set(this.key, { paths: this.paths, at: Math.max(held, this.observed()) });
        throw error;
      }
    } finally {
      await this.unlock();
      this.release();
    }
  }

  // 순서: (첫 연산이면 두 폴더 잠금) → 두 폴더 표식·장치 확인 → 두 하한을 지금으로 올림 → 주 폴더 임시 파일(배타 생성) 쓰기·fsync → 최종 이름 링크(있으면 실패,
  // 덮어쓰지 않음) → 임시 이름 지움 → 디렉터리 fsync → 사본 폴더 같은 순서 → 폴더 핸들 닫기 → 두 폴더가 그대로인지 확인 → 시각 다시 확인.
  // 둘 다 끝나야 참조를 돌려준다. 마지막 I/O 뒤에 만료면 그 시각을 두 하한에 남기고 참조 대신 expired_during_write로(못 남기면 그 오류로),
  // 시계가 시작 때 믿은 시각보다 되감겼으면 clock_regressed로 실패한다. 원문·폴더 핸들의 닫기 오류도 실패다.
  // 크기 검사를 지난 바이트는 부른 때 복사한다. 줄에서 기다리는 동안 호출자가 버퍼를 다시 써도 이 요청의 원문은 바뀌지 않는다.
  // 하나라도 실패하면 이번에 만든 파일을 두 폴더에서 지우고 실패한다(접수는 unavailable). 지우기까지 끝냈는지는 error.discarded.
  // 그 사이 프로세스가 죽으면 남은 파일은 참조가 나가지 않은 채 자기 머리의 기한(머리가 깨진 임시 파일은 나이 문턱)에 정리된다.
  put(bytes: Uint8Array, receivedAt: number): Promise<FrontRawStored> {
    const size = bytes instanceof Uint8Array ? bytes.length : 0;
    const input = size > 0 && size <= FRONT_RAW_MAX_BYTES ? Buffer.from(bytes) : size;
    return this.track(() => this.putOnce(input, receivedAt));
  }
  private async putOnce(input: Buffer | number, receivedAt: number): Promise<FrontRawStored> {
    const opened: OpenDir[] = [];
    const created: Created[] = [];
    try {
      this.claim();
      if (typeof input === 'number') throw new FrontRawError(input ? 'too_large' : 'empty', 'input');
      const bytes = input;
      const now = this.clock();
      if (!Number.isSafeInteger(receivedAt) || receivedAt < 0 || receivedAt > now) throw new FrontRawError('invalid_time', 'input');
      const expiresAt = frontRawExpiresAt(receivedAt);
      if (expiresAt <= now) {
        // 지난 입력을 본 시각도 만료를 본 시각이다(clock()이 미확인 관측으로 기억했다). 두 표식과 대조하고 두 하한에 남긴 뒤에만 expired다.
        // 표식을 읽지 못했거나, 하한 하나라도 남기지 못했거나, 표식이나 두 하한 중 늦은 것보다 이른 시계였으면 그 오류로 거절한다(expired로 덮지 않는다).
        // 남기지 못한 시각은 메모리에 남아 다음 연산·close()가 다시 남긴다.
        await this.record();
        throw new FrontRawError('expired', 'input');
      }
      const id = randomUUID();
      const digest = digestOf(bytes);
      const content = Buffer.concat([headerBytes({ id, receivedAt, expiresAt, sha256: digest, size: bytes.length }), bytes]);
      await this.openPair(now, opened);
      const floor = await this.raiseFloors(opened, now);
      for (const dir of opened) await this.writeOne(dir, id, content, created);
      // 핸들 닫기까지 끝낸 뒤 경로를 대조하고 시각으로 발행을 정한다. D-22의 경계는 호출자가 참조를 받는 때에도 적용한다.
      const closed = await closeDirs(opened);
      if (closed) throw this.ioError(closed.error, 'write', closed.role);
      for (const dir of opened) await this.confirm(dir, 'write');
      const end = this.endClock(Math.max(now, floor));
      if (end >= expiresAt) {
        // 마지막 I/O 뒤의 만료도 만료 관측이다(endClock이 기억했다). 두 하한에 남기지 못하면 그 오류로 실패한다(참조는 어느 쪽이든 없다).
        await this.record();
        throw new FrontRawError('expired_during_write', 'write');
      }
      return { ref: `${FRONT_RAW_STORE_NAME}/${id}`, digest, expiresAt };
    } catch (error) {
      const failure = this.asError(error, 'write');
      failure.discarded = await this.discard(created);
      this.report('front_raw_put_failed', failure);
      throw failure;
    } finally {
      await closeDirs(opened);
    }
  }

  // 만료 정각(expiresAt)부터는 파일이 남아 있어도 돌려주지 않는다(null). 없으면 null.
  // 머리가 없거나 깨졌거나 원문과 맞지 않으면, 또는 시계를 모르거나 두 폴더의 하한·이 프로세스가 믿은 시각·받은 때보다 이르면 읽기를 닫는다(FrontRawError).
  // 원문은 주 폴더에서만 읽는다. 사본 폴더는 하한을 읽고 올리려고 함께 연다(주 디스크를 잃고 사본에서 되살려도 하한이 남게).
  // 시작 판정·표식 대조·하한 올리기·받은 때 대조는 처음 본 실제 시계 한 표본으로 한다(하한이 더 늦으면 다시 재지 않고 닫는다).
  // at는 그보다 늦을 때 가림을 앞당기기만 하고 하한에 남기지 않으며, at가 이 연산 전에 본 시각보다 이르면 clock_regressed다.
  // 끝 판정은 파일·핸들을 모두 닫은 뒤 시계를 다시 본 시각으로 하고, 파일이 없거나 at로 가렸어도 한다. 그 시계가 시작 표본·
  // 이미 있던 하한·믿은 시각보다 이르면 clock_regressed다. 끝 표본은 다음 연산의 후퇴 판정에 남는다. 파일이 있고 끝에 만료면
  // 그 시각을 두 하한에 남기고 null이다. 하나라도 남기지 못하면 실패를 던진다(가림은 그대로다).
  read(ref: string, at?: number): Promise<FrontRawRecord | null> {
    return this.track(() => this.lookOnce(ref, at, (dir, id, real) => this.readFile(dir, id, real)));
  }
  // 원문이 주 폴더에 남아 있고 만료 전인가. 가림·시계·하한은 read와 같게 본다. expiresAt은 그 원문을 넣을 때 돌려준 기한이다.
  // 파일을 열지 않는다: 본문 읽기가 멎으면 같은 줄의 뒤 쓰기가 모두 기다린다. 그래서 머리나 본문이 깨졌는지는 알려 주지 않는다.
  // signal이 오면 부른 쪽은 답을 버렸다. 그 뒤로 이 확인이 줄을 붙잡지 않게 한다: 차례가 왔을 때 이미 늦었으면 폴더를 열지 않고, 원문의 상태를
  // 보던 중이면 기다리지 않고 줄을 놓는다. 둘 다 signal.reason으로 실패한다.
  // 함정: 놓아도 되는 것은 아무것도 바꾸지 않는 statFile의 기다림뿐이다. 폴더 확인(잠금과 준비 상태를 바꾼다)과 하한 올리기는 시작했으면 끝까지 기다린다.
  held(ref: string, expiresAt: number, signal?: AbortSignal): Promise<boolean> {
    return this.track(async () => {
      signal?.throwIfAborted();
      return await this.lookOnce(ref, undefined, (dir, id, real) => unlessAborted(signal, () => this.statFile(dir, id, real, expiresAt)), signal) !== null;
    });
  }
  private async lookOnce<T extends { expiresAt: number }>(ref: string, at: number | undefined, look: (dir: OpenDir, id: string, real: number) => Promise<T | null>,
    signal?: AbortSignal): Promise<T | null> {
    const opened: OpenDir[] = [];
    try {
      const id = this.idOf(ref);
      this.claim();
      const before = this.gate();
      // at는 호출자가 부르기 전에 얻은 시각이라, 줄에서 기다린 만큼 이 연산의 시작 표본보다 이를 수 있다. 연산 전에 본 시각과만 견준다.
      if (at !== undefined) {
        if (!Number.isSafeInteger(at) || at < 0) throw new FrontRawError('clock_unknown', 'clock');
        if (at < before) throw new FrontRawError('clock_regressed', 'clock');
      }
      const real = this.clock();
      const limit = at ?? real;
      await this.openPair(real, opened);
      signal?.throwIfAborted();
      const floor = await this.raiseFloors(opened, real);
      const found = await look(opened[0]!, id, real);
      const closed = await closeDirs(opened);
      if (closed) throw this.ioError(closed.error, 'read', closed.role);
      // 끝 시계가 이보다 이르면 되감긴 것이다: 연산 전에 믿은 시각, 이미 있던 하한, 시작 때 실제로 본 시계.
      const end = this.endClock(Math.max(before, floor, real));
      if (!found) return null;
      if (end < found.expiresAt) return Math.max(real, limit) < found.expiresAt ? found : null;
      await this.record();
      return null;
    } catch (error) {
      // 부른 쪽이 그만둔 것은 보관소의 고장이 아니다.
      if (signal?.aborted && error === signal.reason) throw error;
      const failure = this.asError(error, 'read', 'primary');
      this.report('front_raw_read_failed', failure);
      throw failure;
    } finally {
      await closeDirs(opened);
    }
  }

  // 두 폴더에서 지운다. 주 폴더를 먼저 지워 읽기에서 바로 사라지게 한다. 두 폴더 모두 unlink와 디렉터리 fsync가 끝나야
  // 완료로 돌아온다(지운 파일이 있었으면 true). 한쪽이라도 못 하면 다른 쪽은 지운 뒤 실패를 던진다(완료가 아니다).
  // 두 폴더가 같은 장치면 지울 수 있는 것은 지우고 same_device로 실패한다(사본 구성이 틀린 것을 완료로 덮지 않는다).
  // 명시적 잊기는 나이·시계와 무관하다. 시계를 모르거나 되감겨도 표식의 꼴·역할·소유·권한 검사만 통과하면 지운다.
  // 지운 뒤(지우기가 실패했어도), 이 인스턴스가 본 시각 중 하한에 아직 없는 것이 있으면 장치가 다름을 확인한 쌍에 따로 남겨 보고,
  // 못 남기면 그 오류로 실패한다. 둘 다 실패하면 첫 오류를 돌려준다.
  forget(ref: string): Promise<boolean> {
    return this.track(() => this.forgetOnce(ref));
  }
  private async forgetOnce(ref: string): Promise<boolean> {
    const id = this.idOf(ref);
    let removed = false;
    let failure: FrontRawError | undefined;
    const opened: OpenDir[] = [];
    try {
      this.claim();
      await this.lockPair();
      for (const role of ROLES) {
        try { opened.push(await this.verify(role, null)); } catch (error) { failure ??= this.asError(error, 'verify', role); }
      }
      const device = this.settle(opened);
      if (device === 'same') failure ??= new FrontRawError('same_device', 'verify', 'copy');
      if (device === 'different') {
        try { await this.checkPair(opened); } catch (error) { failure ??= this.asError(error, 'verify'); }
      }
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
      if (device === 'different' && this.lagging()) {
        // 앞선 지우기가 실패했어도 기록은 따로 시도한다(돌려주는 것은 첫 오류다).
        const recorded = await this.persist(opened);
        failure ??= recorded;
      }
      const closed = await closeDirs(opened);
      if (closed) failure ??= this.ioError(closed.error, 'unlink', closed.role);
    } catch (error) {
      failure ??= this.asError(error, 'verify');
    } finally {
      await closeDirs(opened);
    }
    if (failure) { this.report('front_raw_forget_failed', failure); throw failure; }
    return removed;
  }

  // 두 폴더를 따로 훑는다. 최종 파일은 머리의 기한으로 지우고, 짝(다른 폴더의 같은 이름)이 없다는 이유로는 지우지 않는다:
  // 사본에만 남은 파일은 주 디스크를 잃었을 때 복구의 출발점이다. 머리가 규격과 다른 최종 파일은 남기고 센다(judge 참고).
  // 두 표식·장치·짝·두 하한을 확인하고 지금 시계(at가 있으면 그것)를 믿을 수 있을 때만 지운다. 하나라도 모르면 하한도 올리지 않고 어느 쪽도
  // 지우지 않으며 완료가 아니다. 판정 시각은 이번에 내구성을 확인한 하한 중 가장 늦은 것이다: 지금 시계·믿은 시각·두 하한 중 가장 늦은 것을
  // 두 하한에 남기고, 남긴 값으로만 판정한다. 하한이 시계보다 SLACK 넘게 늦으면 시계나 하한 중 하나가 틀린 것이라 clock_regressed다.
  // at는 부른 쪽이 믿는 시각이라 이 견줌과 가동 시간 확인을 하지 않는다. 다른 보관소(같은 프로세스의 점유, 다른 프로세스의 폴더 잠금)가
  // 잡은 폴더 쌍이면 어느 폴더도 열지 않고 결과 대신 in_use(단계 lock)를 던진다(부분 결과가 없다).
  // 한 항목을 읽지 못해도 다음 항목으로 넘어가고, 지운 것이 없어도 디렉터리를 fsync한다.
  // 마지막 성공 시각은 두 폴더를 모두 끝까지 보고 지울 것·판정 못 한 것·fsync 못 한 삭제가 남지 않았을 때만 바꾼다.
  purgeExpired(at?: number): Promise<FrontRawPurge> {
    return this.track(() => this.purgeOnce(at));
  }
  private async purgeOnce(at?: number): Promise<FrontRawPurge> {
    const tally: Tally = { purged: 0, overdue: 0, unreadable: 0, unscanned: 0, failed: false, waiting: false };
    const fail = (error: unknown, stage: FrontRawStage, role?: FrontRawDir) => {
      tally.failed = true;
      this.report('front_raw_purge_failed', this.asError(error, stage, role));
    };
    try {
      this.claim();
      await this.lockPair();
    } catch (error) {
      // 점유·잠금을 못 잡았으면 어느 폴더도 열지 않았다. 부분 결과가 없으니 결과 대신 던진다(봇 밖 정리 작업이 이것으로 건너뜀을 가른다).
      // 지표는 두 폴더를 모두 훑지 못한 정리로 남긴다.
      const failure = this.asError(error, 'lock');
      this.report('front_raw_purge_failed', failure);
      this.overdue = this.unsyncedCount();
      this.unreadable = 0;
      this.unscanned = 2;
      this.lastComplete = false;
      throw failure;
    }
    const opened: OpenDir[] = [];
    let now = 0;
    try {
      // 가동 시간은 시각보다 늦게 잰다. 그 사이만큼 시계를 덜 의심할 뿐이다.
      const local = at ?? this.now();
      for (const role of ROLES) {
        try { opened.push(await this.verify(role, null)); } catch (error) {
          tally.unscanned++;
          fail(error, 'verify', role);
        }
      }
      const device = this.settle(opened);
      if (device === 'same') fail(new FrontRawError('same_device', 'verify', 'copy'), 'verify');
      // 폴더마다 이번에 내구성을 확인한 하한. 읽기·올리기가 성공한 값만 담는다.
      const floors = new Map<FrontRawDir, number>();
      let checked = device === 'different';
      if (checked) {
        try {
          await this.checkPair(opened);
          await this.loadAnchor(opened);
        } catch (error) { checked = false; fail(error, 'verify'); }
      }
      if (checked) {
        for (const dir of opened) {
          try { floors.set(dir.role, await this.readFloor(dir)); } catch (error) { checked = false; fail(error, 'clock', dir.role); }
        }
      }
      // 앞 연산이 두고 간 표본이 튄 시계의 것이면 버린다. 두면 시계를 고친 뒤의 표본이 되감긴 것으로 보인다.
      if (checked && at === undefined && Number.isFinite(this.pending) && !this.trusts(this.pending, opened, floors.values())) this.pending = -Infinity;
      const known = Number.isSafeInteger(local) && local >= 0;
      const latest = Math.max(...floors.values());
      // 실제 시계(at 없음)가 이 인스턴스가 이미 본 시각보다 이르면 되감긴 것이다. 넘긴 시각은 부른 쪽이 믿는 시각이라 견주지 않는다.
      const regressed = known && (opened.some(dir => dir.initializedAt > local)
        || (at === undefined && (local < this.gate() || latest > local + FRONT_RAW_CLOCK_SLACK_MS)));
      if (!known) fail(new FrontRawError('clock_unknown', 'clock'), 'clock');
      if (regressed) fail(new FrontRawError('clock_regressed', 'clock'), 'clock');
      // 실제 시계 표본은 다른 연산의 표본처럼 기억한다(다음 표본의 하한, close() 전에 하한에 남긴다).
      const before = this.pending;
      if (known && !regressed && at === undefined) this.pending = Math.max(this.pending, local);
      checked &&= known && !regressed;
      if (checked && this.paired === null) {
        try { await this.writePair(opened); } catch (error) { checked = false; fail(error, 'verify'); }
      }
      if (!checked) tally.unscanned += opened.length;
      else {
        // 확인하지 못한 시계로는 -Infinity로 훑는다: 아무것도 지우지 않고 읽을 수 있는지만 본다.
        now = -Infinity;
        this.unconfirmed = at === undefined && !this.trusts(local, opened, floors.values());
        if (at === undefined) {
          try { await this.markAnchor(opened, local, !this.unconfirmed); } catch (error) { fail(error, 'clock', 'primary'); }
        }
        if (this.unconfirmed) {
          this.pending = before;
          tally.waiting = true;
          this.report('front_raw_purge_failed', new FrontRawError('clock_unconfirmed', 'clock'));
        } else {
          const stale = this.adopt(opened);
          if (stale) fail(stale, 'clock');
          const target = Math.max(this.highWater, local, latest);
          this.highWater = target;
          for (const dir of opened) {
            try { floors.set(dir.role, await this.lift(dir, target, floors.get(dir.role))); } catch (error) { fail(error, 'clock', dir.role); }
          }
          now = Math.max(...floors.values());
        }
        for (const dir of opened) {
          try { await this.scan(dir, now, tally); } catch (error) {
            tally.unscanned++;
            fail(error, 'list', dir.role);
          }
        }
      }
      const closed = await closeDirs(opened);
      if (closed) fail(closed.error, 'list', closed.role);
    } catch (error) {
      tally.unscanned = 2;
      fail(error, 'verify');
    } finally {
      await closeDirs(opened);
    }
    const pending = this.unsyncedCount();
    tally.overdue += pending;
    this.purgedTotal += tally.purged;
    this.overdue = tally.overdue;
    this.unreadable = tally.unreadable;
    this.unscanned = tally.unscanned;
    const usable = !tally.failed && opened.length === 2 && pending === 0;
    const complete = usable && !tally.waiting;
    this.lastComplete = complete;
    if (complete) this.lastSuccess = now;
    return { purged: tally.purged, overdue: tally.overdue, unreadable: tally.unreadable, complete, ...(usable && !complete ? { usable } : {}) };
  }

  // 라벨은 고정 이름(dir=primary|copy)뿐이다. 원문·참조·digest는 싣지 않는다.
  // unscanned_dirs: 최근 정리에서 표식 확인·목록 읽기·판정 시각을 얻지 못해 훑지 못한 폴더 수(0~2). last_complete: 최근 정리가 완료였는지.
  metrics(): string {
    const ready = (role: FrontRawDir) => `homelab_bot_front_raw_dir_ready{dir="${role}"} ${this.ready[role] ? 1 : 0}\n`;
    return ready('primary') + ready('copy')
      + `homelab_bot_front_raw_purged_total ${this.purgedTotal}\n`
      + `homelab_bot_front_raw_overdue ${this.overdue}\n`
      + `homelab_bot_front_raw_purge_unreadable ${this.unreadable}\n`
      + `homelab_bot_front_raw_purge_unscanned_dirs ${this.unscanned}\n`
      + `homelab_bot_front_raw_purge_last_complete ${this.lastComplete ? 1 : 0}\n`
      + `homelab_bot_front_raw_purge_last_success_seconds ${this.lastSuccess === null ? 0 : Math.floor(this.lastSuccess / 1000)}\n`;
  }

  private track<T>(run: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new FrontRawError('closed', 'config'));
    return this.enqueue(run);
  }
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    this.queued++;
    const next = this.queue.then(run).finally(() => { this.queued--; });
    this.queue = next.catch(() => {});
    return next;
  }
  private release(): void {
    for (const role of ROLES) if (CLAIMS.get(this.paths[role]) === this) CLAIMS.delete(this.paths[role]);
    this.claimed = false;
  }
  private unsyncedCount(): number {
    let count = 0;
    for (const value of this.unsynced.values()) count += value;
    return count;
  }
  // 아직 쥐지 않은 폴더 잠금을 주 → 사본 순서로 잡는다. 하나라도 다른 열린 파일 설명이 쥐고 있으면(다른 프로세스, 같은 프로세스의
  // 다른 모듈 인스턴스) 이미 잡은 잠금도 놓고 in_use로 실패한다. 기다리지 않으니 두 프로세스가 서로 반쪽씩 쥔 채 멈추지 않는다.
  // 폴더가 없거나 디렉터리가 아니거나 권한이 없어 열지 못한 폴더는 건너뛴다: 곧 verify가 같은 경로를 열어 그 사유를 알리고
  // (그새 열리면 unlocked로 닫는다), 다음 연산이 다시 잡는다. 그 밖의 열기 오류는 잠금 실패다.
  private async lockPair(): Promise<void> {
    for (const role of ROLES) {
      if (this.locks[role]) continue;
      delete this.skipped[role];
      let handle: FileHandle;
      try { handle = await this.io.open(this.paths[role], constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); } catch (error) {
        const code = errnoCode(error);
        if (code && VERIFY_EXPLAINS.has(code)) {
          this.skipped[role] = code;
          continue;
        }
        await this.unlock();
        throw this.ioError(error, 'lock', role);
      }
      try {
        const stat = await handle.stat({ bigint: true });
        // 두 경로가 같은 디렉터리(bind mount 등)면 이미 쥔 잠금을 같이 쓴다. 다시 잡으면 자기 잠금과 부딪혀 in_use가 되고
        // verify의 same_device를 가린다.
        const alias = ROLES.map(other => this.locks[other]).find(lock => lock && sameNode(lock.stat, stat));
        if (alias) {
          await handle.close().catch(() => {});
          this.locks[role] = { handle: alias.handle, stat };
          continue;
        }
        if (!(await flockNow(handle.fd, role, this.flock))) throw new FrontRawError('in_use', 'lock', role);
        this.locks[role] = { handle, stat };
      } catch (error) {
        await handle.close().catch(() => {});
        await this.unlock();
        throw this.ioError(error, 'lock', role);
      }
    }
  }
  // 잠금 핸들을 닫아 잠금을 푼다. 읽기 전용 디렉터리 핸들이라 닫기 오류가 알릴 쓰기가 없고, 오류여도 fd는 풀린다.
  private async unlock(role?: FrontRawDir): Promise<void> {
    for (const each of role ? [role] : ROLES) {
      const lock = this.locks[each];
      if (!lock) continue;
      delete this.locks[each];
      if (ROLES.some(other => this.locks[other]?.handle === lock.handle)) continue;
      // 닫기 전에 잠금을 먼저 푼다. 잠금은 열린 파일 설명에 붙어, 이 프로세스가 같은 때 띄운 다른 자식이 fork부터 exec까지 쥐는
      // fd 사본이 남으면 닫아도 풀리지 않는다. 그러면 close() 뒤 같은 쌍을 곧바로 연 보관소와 봇 밖 정리 작업이 in_use로 막힌다.
      // 풀기를 돌리지 못해도 닫기는 한다(사본이 사라지면 커널이 푼다).
      await runFlock(lock.handle.fd, ['-u'], this.flock).catch(() => {});
      await lock.handle.close().catch(() => {});
    }
  }
  // 두 경로를 이 보관소 몫으로 한 번에 잡는다. 어느 하나라도 다른 보관소가 잡았으면 아무것도 잡지 않고 in_use로 거절한다.
  // I/O 없이 동기로 끝나, 앞선 보관소의 첫 열기가 I/O를 기다리는 동안에도 둘째가 한쪽만 잡는 일이 없다.
  private claim(): void {
    if (this.claimed) return;
    for (const role of ROLES) {
      const holder = CLAIMS.get(this.paths[role]);
      if (holder && holder !== this) throw new FrontRawError('in_use', 'lock', role);
    }
    for (const role of ROLES) CLAIMS.set(this.paths[role], this);
    for (const [key, entry] of UNRECORDED) {
      if (key === this.key) {
        // 같은 쌍의 앞 보관소가 남기지 못한 시각은 이 보관소의 관측으로 받는다(표식과 다시 대조할 때까지 미확인).
        this.pending = Math.max(this.pending, entry.at);
        UNRECORDED.delete(key);
      } else if (ROLES.some(role => entry.paths.primary === this.paths[role] || entry.paths.copy === this.paths[role])) {
        this.inherited = Math.max(this.inherited, entry.at);
      }
    }
    this.claimed = true;
  }
  // 이 인스턴스가 본 시각: 믿은 시각과 미확인 관측(시계 표본·만료 관측·같은 쌍에서 넘겨받은 시각) 중 늦은 것.
  private observed(): number {
    return Math.max(this.highWater, this.pending);
  }
  // 시계가 이보다 이르면 되감긴 것이다: 본 시각과, 경로 하나가 겹치는 쌍이 남기지 못한 시각 중 늦은 것.
  private gate(): number {
    return Math.max(this.observed(), this.inherited);
  }
  private durableValue(role: FrontRawDir): number {
    return this.durable[role]?.value ?? -Infinity;
  }
  // 본 시각이 어느 하한(내구성을 확인한 값)에도 아직 없는지.
  private unrecorded(): boolean {
    return this.observed() > Math.max(this.durableValue('primary'), this.durableValue('copy'));
  }
  // 본 시각이 두 하한 중 하나에라도 아직 없는지.
  private lagging(): boolean {
    return this.observed() > Math.min(this.durableValue('primary'), this.durableValue('copy'));
  }
  // 실제 시계 표본. 모르거나(정수 ms가 아님) 본 시각보다 이르면 실패하고, 통과하면 미확인 관측으로 기억한다:
  // 이 인스턴스가 본 시계는 모두 다음 표본의 하한이 되고 close() 전에 하한에 남는다. 표식·하한과 대조하기 전이라 믿은 시각으로 삼지는 않는다.
  private clock(): number {
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0) throw new FrontRawError('clock_unknown', 'clock');
    if (now < this.gate()) throw new FrontRawError('clock_regressed', 'clock');
    this.pending = Math.max(this.pending, now);
    return now;
  }
  // 마지막 I/O 뒤의 실제 시계. 연산 전에 믿은 시각·이미 있던 하한·시작 표본(trusted)·본 시각보다 이르면 되감긴 것이라 닫는다.
  // 통과한 끝 표본도 기억한다(성공한 연산의 끝 시각보다 이른 다음 표본은 되감긴 것이다).
  private endClock(trusted: number): number {
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0) throw new FrontRawError('clock_unknown', 'clock');
    if (now < Math.max(trusted, this.gate())) throw new FrontRawError('clock_regressed', 'clock');
    if (!this.unconfirmed) this.pending = Math.max(this.pending, now);
    return now;
  }
  // 두 하한을 읽어 now가 어느 하한보다 이르면 되감긴 시계다. 다시 재지 않는다: 첫 표본이 이 연산의 판정 기준이다.
  // 이번에 읽지 못한 하한도 이 인스턴스가 전에 내구성을 확인한 값으로 판정에 넣는다. 읽기 오류 한 번으로 늦은 하한을 잊으면
  // 거절했던 표본을 다른 쪽 하한에 쓰게 된다.
  // 읽은 하한은 폴더마다 따로 now까지 올린다(한쪽 하한을 읽거나 올리지 못해도 다른 쪽은 올려 본 뒤 실패한다).
  // 확인하지 못한 시계(trusts)면 올리지 않고 그 표본도 기억하지 않는다. 연산은 이어 간다.
  // 돌려주는 값은 올리기 전 두 하한(읽은 값과 확인했던 값)의 최댓값이다(없으면 -Infinity).
  private async raiseFloors(dirs: OpenDir[], now: number): Promise<number> {
    let failure: unknown;
    const current: [OpenDir, number][] = [];
    await this.loadAnchor(dirs);
    for (const dir of dirs) {
      try { current.push([dir, await this.readFloor(dir)]); } catch (error) { failure ??= error; }
    }
    const floor = Math.max(this.durableValue('primary'), this.durableValue('copy'), ...current.map(([, value]) => value));
    if (floor > now) {
      // 첫 표본이 내구 하한보다 이르면 되감긴 시계다. 미확인 관측은 모두 이 표본 이하라 그 하한이 이미 덮는다.
      // 버려서 다음 연산·close()가 거절한 표본을 하한에 쓰지 않게 한다.
      this.pending = -Infinity;
      throw new FrontRawError('clock_regressed', 'clock');
    }
    // 한쪽 하한을 읽지 못했으면 연산은 어차피 실패한다. 읽은 하한만으로 시계를 확인한다.
    this.unconfirmed = !this.trusts(now, dirs, current.map(([, value]) => value));
    if (this.unconfirmed) {
      this.pending = -Infinity;
      if (failure !== undefined) throw failure;
      return floor;
    }
    this.highWater = Math.max(this.highWater, now);
    for (const [dir, value] of current) {
      try { await this.lift(dir, now, value); } catch (error) { failure ??= error; }
    }
    if (failure !== undefined) throw failure;
    return floor;
  }
  // 하한 파일 하나를 읽는다. 없으면 -Infinity(아직 남긴 적 없음. 0은 유효한 시각이라 부재와 구분한다). 비었거나 꼴이 틀리면 손상으로 닫는다.
  // 이 프로세스가 내구성을 확인하지 않은 값이면 그 파일과 디렉터리를 fsync하고 핸들을 닫기까지 성공한 뒤에야 믿는다. 하나라도 실패하면 연산을 닫는다.
  private async readFloor(dir: OpenDir): Promise<number> {
    let handle: FileHandle;
    try { handle = await this.io.open(join(dir.path, FRONT_RAW_CLOCK_FILE), READ_ONLY); } catch (error) {
      if (errnoCode(error) === 'ENOENT') return -Infinity;
      throw this.ioError(error, 'clock', dir.role);
    }
    const read = await closing(handle, async () => {
      try {
        const stat = this.check(await handle.stat({ bigint: true }), 'file', dir.role);
        const seenAt = parseClock(await this.readAll(handle, HEADER_LIMIT, dir.role));
        if (seenAt === null) throw new FrontRawError('corrupt', 'clock', dir.role);
        const known = this.durable[dir.role];
        const cached = known !== undefined && known.dir === nodeKey(dir.stat) && known.ino === stat.ino && known.value === seenAt;
        if (!cached) {
          await handle.sync();
          await this.syncDir(dir, 'clock');
          await this.confirm(dir, 'clock');
        }
        return { ino: stat.ino, seenAt, cached };
      } catch (error) {
        throw error instanceof FrontRawError ? error : this.ioError(error, 'clock', dir.role);
      }
    }, error => this.ioError(error, 'clock', dir.role));
    if (!read.cached) this.durable[dir.role] = { dir: nodeKey(dir.stat), ino: read.ino, value: read.seenAt };
    return read.seenAt;
  }
  // 하한을 value까지 올리고 내구성을 확인한 그 하한 값을 돌려준다. 낮추지 않는다. 이 폴더를 여는 보관소는 이것 하나이고(전제)
  // 연산이 한 줄로 돌아, 읽고 쓰는 사이에 끼어드는 쓰기가 없다. 그 값이 미확인 관측 이상이면 관측은 남긴 것이다.
  // current는 이 연산이 방금 readFloor로 확인한 값이다(없으면 다시 읽는다).
  private async lift(dir: OpenDir, value: number, current?: number): Promise<number> {
    current ??= await this.readFloor(dir);
    if (current < value) await this.writeFloor(dir, value);
    const durable = Math.max(current, value);
    if (durable >= this.pending) this.pending = -Infinity;
    return durable;
  }
  // 파일·디렉터리 fsync까지 모두 끝나야 그 값을 내구 값으로 적는다.
  private async writeFloor(dir: OpenDir, value: number): Promise<void> {
    const ino = await this.writeWhole(dir, FRONT_RAW_CLOCK_FILE, clockBytes(value), 'clock');
    this.durable[dir.role] = { dir: nodeKey(dir.stat), ino, value };
  }
  // 관리 파일 하나를 통째로 바꾼다: 임시 이름에 쓰고 fsync한 뒤 그 이름으로 rename하고 디렉터리를 fsync한다. 새 파일의 inode를 돌려준다.
  private async writeWhole(dir: OpenDir, name: string, data: Buffer, stage: FrontRawStage): Promise<bigint> {
    const temp = join(dir.path, tempOf(name));
    let handle: FileHandle;
    try {
      handle = await this.io.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
    } catch (error) { throw this.ioError(error, stage, dir.role); }
    // 닫기가 오류를 알린 임시 파일은 제 이름으로 올리지 않는다(쓰기·fsync 오류처럼 던진다).
    const written = await closing(handle, async () => {
      try {
        const stat = this.check(await handle.stat({ bigint: true }), 'file', dir.role);
        let offset = 0;
        while (offset < data.length) offset += (await handle.write(data, offset, data.length - offset, offset)).bytesWritten;
        await handle.sync();
        return stat;
      } catch (error) {
        throw error instanceof FrontRawError ? error : this.ioError(error, stage, dir.role);
      }
    }, error => this.ioError(error, stage, dir.role));
    await this.confirm(dir, stage);
    try { await this.io.rename(temp, join(dir.path, name)); } catch (error) { throw this.ioError(error, stage, dir.role); }
    await this.syncDir(dir, stage);
    await this.confirm(dir, stage);
    return written.ino;
  }
  // 믿은 시각과 미확인 관측을 두 하한에 남긴다. 한쪽이 실패해도 다른 쪽을 시도하고, 하나라도 못 남기면 기록하고 실패를 던진다
  // (시각은 메모리에 남아 다음 연산·close()가 다시 남긴다). 미확인 관측은 두 표식과 대조한 뒤에야 믿는다(adopt).
  // 하한은 장치가 다름을 확인한 쌍에만 쓴다. 같은 장치면 same_device, 한쪽 표식을 읽지 못해 비교하지 못하면 그 오류로 실패하고 쓰지 않는다.
  private async record(): Promise<void> {
    const opened: OpenDir[] = [];
    let failure: FrontRawError | undefined;
    try {
      await this.lockPair();
      for (const role of ROLES) {
        try { opened.push(await this.verify(role, null)); } catch (error) { failure ??= this.asError(error, 'clock', role); }
      }
      const device = this.settle(opened);
      if (device === 'same') failure = new FrontRawError('same_device', 'verify', 'copy');
      else if (device === 'different') failure = await this.persist(opened);
      const closed = await closeDirs(opened);
      if (closed) failure ??= this.ioError(closed.error, 'clock', closed.role);
    } catch (error) {
      failure ??= this.asError(error, 'clock');
    } finally {
      await closeDirs(opened);
    }
    if (failure) {
      this.report('front_raw_clock_failed', failure);
      throw failure;
    }
  }
  // 장치가 다름을 확인한 쌍에서만 부른다. 먼저 두 하한을 읽어, 미확인 관측이 그중 늦은 하한보다 이르면 되감긴 시계였으니 버리고
  // clock_regressed를 돌려준다(늦은 하한이 이미 그 시각을 덮으니 어느 하한에도 쓰지 않는다). 한쪽 하한을 읽지 못하면 읽은 하한과
  // 이 프로세스가 내구성을 확인했던 값으로 판정한다. 그다음 두 표식과 대조하고(adopt) 믿은 시각을 읽은 폴더마다 따로 남기며 첫 오류를 돌려준다.
  // 표식 대조와 기록은 앞선 오류와 무관하게 돈다. 한쪽 하한 읽기 오류로 대조를 건너뛰면 다른 쪽 정상 디스크에도 관측이 남지 않는다.
  // 표식보다 이른 관측을 버린 것도 오류다(clock_regressed): 그 연산의 판정 근거를 확인하지 못했다.
  // 짝이 다르거나 기준점을 읽지 못하면 어느 하한에도 쓰지 않고 그 오류를 돌려준다. 미확인 관측이 확인하지 못한 시계(trusts)의 것이면
  // 실패 없이 버린다: 남기면 튄 시각이 하한이 된다.
  private async persist(opened: OpenDir[]): Promise<FrontRawError | undefined> {
    try {
      await this.checkPair(opened);
      await this.loadAnchor(opened);
    } catch (error) { return this.asError(error, 'verify'); }
    let failure: FrontRawError | undefined;
    const current = new Map<OpenDir, number>();
    for (const dir of opened) {
      try { current.set(dir, await this.readFloor(dir)); } catch (error) { failure ??= this.asError(error, 'clock', dir.role); }
    }
    const latest = Math.max(this.durableValue('primary'), this.durableValue('copy'), ...current.values());
    if (Number.isFinite(this.pending) && this.pending < latest) {
      this.pending = -Infinity;
      failure ??= new FrontRawError('clock_regressed', 'clock');
    }
    if (Number.isFinite(this.pending) && !this.trusts(this.pending, opened, current.values())) this.pending = -Infinity;
    const stale = this.adopt(opened);
    failure ??= stale;
    const target = this.highWater;
    if (Number.isFinite(target)) {
      for (const [dir, value] of current) {
        try { await this.lift(dir, target, value); } catch (error) { failure ??= this.asError(error, 'clock', dir.role); }
      }
    }
    return failure;
  }
  private idOf(ref: string): string {
    const id = typeof ref === 'string' ? FRONT_RAW_REF.exec(ref)?.[1] : undefined;
    if (!id) throw new FrontRawError('invalid_ref', 'input');
    return id;
  }
  // 미확인 관측을 연 폴더의 표식과 대조한다. 어느 표식보다 이르면 되감긴 시계였으니 버리고 clock_regressed를 돌려준다.
  // 두 표식과 모두 대조했을 때만 믿은 시각으로 옮긴다(한쪽만 읽었으면 미확인으로 둔다).
  private adopt(opened: OpenDir[]): FrontRawError | undefined {
    if (this.pending === -Infinity) return undefined;
    const later = opened.find(dir => dir.initializedAt > this.pending);
    if (later) {
      this.pending = -Infinity;
      return new FrontRawError('clock_regressed', 'clock', later.role);
    }
    if (opened.length === 2) {
      this.highWater = Math.max(this.highWater, this.pending);
      this.pending = -Infinity;
    }
    return undefined;
  }
  // 두 폴더를 확인하고 장치까지 다름을 확인해야 둘 다 준비로 본다.
  private async openPair(now: number, opened: OpenDir[]): Promise<void> {
    await this.lockPair();
    for (const role of ROLES) opened.push(await this.verify(role, now));
    if (this.settle(opened) !== 'different') throw new FrontRawError('same_device', 'verify', 'copy');
    await this.checkPair(opened);
  }
  // 두 폴더의 짝 기록을 표식의 세대와 견준다. 장치가 다름을 확인한 쌍에서만 부른다. 있는 기록은 모두 맞아야 하고, 하나라도 있으면 짝으로 본다
  // (두 폴더에 차례로 적다 멈춰 한쪽에만 남을 수 있다). 기록이 하나도 없으면 봇은 지나가고(정리가 적는다) 봇 밖 정리 작업은 닫는다.
  private async checkPair(opened: OpenDir[]): Promise<void> {
    const key = this.pairOf(opened);
    if (this.paired === key) return;
    if (this.foreign === key) {
      this.ready.copy = false;
      throw new FrontRawError('pair_mismatch', 'verify', 'copy');
    }
    this.paired = null;
    let found = false;
    for (const dir of opened) {
      const data = await this.readWhole(dir, FRONT_RAW_PAIR_FILE, 'verify');
      if (!data) continue;
      const pair = parsePair(data);
      if (!pair) throw new FrontRawError('corrupt', 'verify', dir.role);
      const other = opened.find(each => pair[each.role] !== each.generation);
      if (other) {
        this.ready.copy = false;
        throw new FrontRawError('pair_mismatch', 'verify', other.role);
      }
      found = true;
    }
    if (found) this.paired = key;
    else if (this.pairing === 'require') throw new FrontRawError('pair_missing', 'verify');
  }
  // 짝 기록이 없는 쌍에 지금 두 세대를 적는다. 쓰기는 두 폴더에 같은 이름을 남기므로, 둘 다 원문이 있는데 겹치는 이름이 없으면 서로 다른
  // 보관소의 폴더로 보고 적지 않는다. 한쪽이 비었으면(새 폴더, 주 디스크를 잃은 뒤의 복원) 적는다.
  private async writePair(opened: OpenDir[]): Promise<void> {
    const key = this.pairOf(opened);
    const names: string[][] = [];
    for (const dir of opened) {
      try { names.push((await this.io.readdir(dir.path)).filter(name => UUID_V4.test(name))); } catch (error) { throw this.ioError(error, 'list', dir.role); }
    }
    const [primary = [], copy = []] = names;
    if (primary.length && copy.length && !primary.some(name => copy.includes(name))) {
      this.foreign = key;
      this.ready.copy = false;
      throw new FrontRawError('pair_mismatch', 'verify', 'copy');
    }
    const generation = (role: FrontRawDir) => opened.find(dir => dir.role === role)!.generation;
    const data = pairBytes({ primary: generation('primary'), copy: generation('copy') });
    for (const dir of opened) await this.writeWhole(dir, FRONT_RAW_PAIR_FILE, data, 'verify');
    this.paired = key;
  }
  private pairOf(opened: OpenDir[]): string {
    return JSON.stringify(opened.map(dir => [nodeKey(dir.stat), dir.generation]));
  }
  private async loadAnchor(opened: OpenDir[]): Promise<void> {
    const dir = opened.find(each => each.role === 'primary')!;
    if (this.anchor?.dir === nodeKey(dir.stat)) return;
    const data = await this.readWhole(dir, FRONT_RAW_ANCHOR_FILE, 'clock');
    this.anchor = { dir: nodeKey(dir.stat), value: data ? parseAnchor(data) : { trusted: null, suspect: null } };
  }
  // 이 시각이 커널 가동 시간으로 설명되는가. loadAnchor 뒤에만 부른다.
  // 같은 부팅의 믿은 시각이 있으면 그때부터 흐른 가동 시간만큼만 나아갈 수 있다. 없으면(재부팅, 첫 기동, 이 파일을 모르는 봇으로 되돌린 뒤)
  // 마지막으로 안 시각(앞 부팅의 믿은 시각, 두 하한 중 이른 것, 표식 초기화)에 이번 부팅의 가동 시간과 BOOT_GAP을 더한 때까지만 믿는다.
  // 하한은 이른 쪽을 쓴다: 한쪽만 튀어 있어도 그것이 근거가 되지 않게. 그 밖에는 의심한 시계가 SETTLE 동안 가동 시간과 나란히 갔을 때만 믿는다.
  private trusts(value: number, opened: OpenDir[], floors: Iterable<number>): boolean {
    const up = this.uptime();
    if (!up) return false;
    const anchor = this.anchor?.value;
    const trusted = anchor?.trusted;
    const suspect = this.suspected(value, up);
    if (trusted?.boot === up.boot) {
      if (value <= trusted.at + (up.ms - trusted.ms) + FRONT_RAW_CLOCK_SLACK_MS) return true;
    } else if (anchor && (trusted || !suspect)) {
      const known = [...floors].filter(Number.isFinite);
      const last = Math.max(trusted?.at ?? -Infinity, known.length ? Math.min(...known) : -Infinity, ...opened.map(dir => dir.initializedAt));
      if (value <= last + up.ms + FRONT_RAW_CLOCK_BOOT_GAP_MS) return true;
    }
    return suspect !== null && up.ms - suspect.ms >= FRONT_RAW_CLOCK_SETTLE_MS;
  }
  // 이 시각이 이번 부팅에서 의심한 시계와 나란히 가면 그 기록.
  private suspected(value: number, up: FrontRawUptime): Mark | null {
    const suspect = this.anchor?.value?.suspect;
    if (!suspect || suspect.boot !== up.boot) return null;
    return Math.abs(value - (suspect.at + up.ms - suspect.ms)) <= FRONT_RAW_CLOCK_SLACK_MS ? suspect : null;
  }
  // 정리의 판정을 기준점에 남긴다. 믿은 시각은 새 기준이 되고, 새로 의심한 시계는 처음 본 때를 적는다(이미 적은 시계면 그대로 둔다).
  private async markAnchor(opened: OpenDir[], at: number, trusted: boolean): Promise<void> {
    const up = this.uptime();
    if (!up || (!trusted && this.suspected(at, up))) return;
    const dir = opened.find(each => each.role === 'primary')!;
    const mark = { boot: up.boot, ms: up.ms, at };
    const value: Anchor = trusted ? { trusted: mark, suspect: null } : { trusted: this.anchor?.value?.trusted ?? null, suspect: mark };
    // 쓰기가 중간에 실패하면 디스크에 어느 값이 남았는지 모른다. 다음 연산이 다시 읽는다.
    this.anchor = null;
    await this.writeWhole(dir, FRONT_RAW_ANCHOR_FILE, anchorBytes(value), 'clock');
    this.anchor = { dir: nodeKey(dir.stat), value };
  }
  // 관리 파일 하나를 읽는다. 없으면 null.
  private async readWhole(dir: OpenDir, name: string, stage: FrontRawStage): Promise<Buffer | null> {
    let handle: FileHandle;
    try { handle = await this.io.open(join(dir.path, name), READ_ONLY); } catch (error) {
      if (errnoCode(error) === 'ENOENT') return null;
      throw this.ioError(error, stage, dir.role);
    }
    return closing(handle, async () => {
      try {
        this.check(await handle.stat({ bigint: true }), 'file', dir.role);
        return await this.readAll(handle, 4096, dir.role);
      } catch (error) { throw this.ioError(error, stage, dir.role); }
    }, error => this.ioError(error, stage, dir.role));
  }
  // 확인한 폴더를 준비로 적고 장치 판정을 돌려준다: 두 폴더를 모두 열어 비교했으면 same·different, 한쪽이라도 못 열었으면 unknown.
  // 사본은 주 폴더도 열려 장치가 다를 때만 준비다. unknown을 different로 다루지 않는다(하한·원문을 쓰지 않는다).
  private settle(opened: OpenDir[]): 'same' | 'different' | 'unknown' {
    const primary = opened.find(dir => dir.role === 'primary');
    const copy = opened.find(dir => dir.role === 'copy');
    if (primary) this.ready.primary = true;
    if (!primary || !copy) {
      if (copy) this.ready.copy = false;
      return 'unknown';
    }
    const same = this.sameDevice(primary.stat, copy.stat);
    this.ready.copy = !same;
    return same ? 'same' : 'different';
  }
  // 심링크 디렉터리·표식은 따라가지 않는다. 없으면 만들지 않고 실패한다. 표식이 시계보다 늦게 만들어졌으면 시계가 뒤로 간 것이다
  // (now가 null이면 시각을 보지 않는다: 잊기·정리). 준비 상태는 실패만 여기서 적고, 성공은 호출자가 장치까지 본 뒤 적는다.
  // 주 폴더가 실패하면 사본은 장치를 비교하지 못하니 사본도 준비가 아니다.
  private async verify(role: FrontRawDir, now: number | null): Promise<OpenDir> {
    const path = this.paths[role];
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
      // 잠근 디렉터리가 지금 연 그 디렉터리여야 한다. 잠금이 없으면(잠금 시도 때 열지 못한 폴더가 지금 열림) unlocked로 닫는다:
      // 잠그지 않은 폴더로 계속하면 다른 프로세스와 같은 쌍을 함께 연다. 다르면(잠근 뒤 폴더 바꿔치기·마운트 교체) 이 연산은 닫고,
      // 옛 실체의 잠금은 놓아 다음 연산이 지금 폴더를 다시 잠그게 한다.
      const lock = this.locks[role];
      if (!lock) throw new FrontRawError('unlocked', 'lock', role, this.skipped[role]);
      if (!sameNode(lock.stat, stat)) {
        await this.unlock(role);
        throw new FrontRawError('replaced', 'lock', role);
      }
      const markerHandle = await this.io.open(join(path, FRONT_RAW_MARKER_FILE), READ_ONLY).catch((error: unknown) => { throw this.asError(error, 'verify', role); });
      let marker: FrontRawMarker;
      try {
        marker = await closing(markerHandle, async () => {
          this.check(await markerHandle.stat({ bigint: true }), 'file', role);
          return parseFrontRawMarker((await this.readAll(markerHandle, 4096, role)).toString('utf8'));
        }, error => this.asError(error, 'verify', role));
      } catch (error) {
        throw error instanceof FrontRawError && error.reason === 'marker_invalid' ? new FrontRawError('marker_invalid', 'verify', role) : error;
      }
      if (marker.role !== role) throw new FrontRawError('marker_role', 'verify', role);
      if (now !== null && marker.initializedAt > now) throw new FrontRawError('clock_regressed', 'clock', role);
      const dir: OpenDir = { role, path, handle, stat, generation: marker.generation, initializedAt: marker.initializedAt };
      await this.confirm(dir, 'verify');
      return dir;
    } catch (error) {
      await handle?.close().catch(() => {});
      this.ready[role] = false;
      if (role === 'primary') this.ready.copy = false;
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
  // 원문 파일 하나를 읽는다. 없으면 null이고, 가림(만료) 판정은 부른 쪽이 한다. real은 그 연산이 처음 본 실제 시계이고,
  // 받은 때보다 이르면 되감긴 것이다.
  private async readFile(dir: OpenDir, id: string, real: number): Promise<FrontRawRecord | null> {
    let handle: FileHandle;
    try { handle = await this.io.open(join(dir.path, id), READ_ONLY); } catch (error) {
      if (errnoCode(error) === 'ENOENT') return null;
      throw this.asError(error, 'read', dir.role);
    }
    const { head, bytes } = await closing(handle, async () => {
      const stat = this.check(await handle.stat({ bigint: true }), 'file', dir.role);
      if (stat.dev !== dir.stat.dev) throw new FrontRawError('replaced', 'read', dir.role);
      const data = await this.readAll(handle, FRONT_RAW_MAX_BYTES + HEADER_LIMIT, dir.role);
      const parsed = parseHeader(data);
      return { head: parsed, bytes: parsed ? Buffer.from(data.subarray(parsed.offset)) : undefined };
    }, error => this.ioError(error, 'read', dir.role));
    await this.confirm(dir, 'read');
    if (!head || !bytes || head.id !== id || bytes.length !== head.size || digestOf(bytes) !== head.sha256) throw new FrontRawError('corrupt', 'read', dir.role);
    if (head.receivedAt > real) throw new FrontRawError('clock_regressed', 'clock', dir.role);
    return { bytes, digest: head.sha256, receivedAt: head.receivedAt, expiresAt: head.expiresAt };
  }
  // readFile에서 파일을 여는 일만 뺀 것. 받은 때는 기한에서 거꾸로 센다.
  private async statFile(dir: OpenDir, id: string, real: number, expiresAt: number): Promise<{ expiresAt: number } | null> {
    let stat: BigIntStats;
    try { stat = await this.io.lstat(join(dir.path, id)); } catch (error) {
      if (errnoCode(error) === 'ENOENT') return null;
      throw this.asError(error, 'read', dir.role);
    }
    if (this.check(stat, 'file', dir.role).dev !== dir.stat.dev) throw new FrontRawError('replaced', 'read', dir.role);
    await this.confirm(dir, 'read');
    if (expiresAt - FRONT_RAW_RETENTION_MS > real) throw new FrontRawError('clock_regressed', 'clock', dir.role);
    return { expiresAt };
  }
  private async writeOne(dir: OpenDir, id: string, content: Buffer, created: Created[]): Promise<void> {
    const tempName = `.${id}.tmp`;
    const temp = join(dir.path, tempName);
    const target = join(dir.path, id);
    const handle = await this.io.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      .catch((error: unknown) => { throw this.ioError(error, 'write', dir.role); });
    const item: Created = { dir, path: temp };
    created.push(item);
    // 원문 핸들의 닫기 오류는 쓰기 실패다(close(2)가 늦게 알린 쓰기 오류일 수 있어 참조를 내지 않는다).
    const written = await closing(handle, async () => {
      let stat: BigIntStats;
      try {
        stat = await handle.stat({ bigint: true });
        item.file = stat;
      } catch (error) { throw this.ioError(error, 'write', dir.role); }
      // 파일 식별자를 먼저 적어, 부모 조회가 실패해도 폐기가 방금 만든 빈 파일을 알아보고 지운다.
      item.parent = await this.parentOf(dir);
      try {
        let offset = 0;
        while (offset < content.length) offset += (await handle.write(content, offset, content.length - offset, null)).bytesWritten;
      } catch (error) { throw this.ioError(error, 'write', dir.role); }
      try { await handle.sync(); } catch (error) { throw this.ioError(error, 'fsync', dir.role); }
      return stat;
    }, error => this.ioError(error, 'write', dir.role));
    await this.confirm(dir, 'write');
    // link는 대상 이름이 있으면 EEXIST로 실패한다. rename과 달리 남의 파일을 덮어쓰지 않는다.
    try { await this.io.link(temp, target); } catch (error) { throw this.ioError(error, 'link', dir.role); }
    const linked: Created = { dir, path: target, file: written };
    created.push(linked);
    linked.parent = await this.parentOf(dir);
    // 최종 이름이 방금 쓴 그 파일이고 열어 둔 폴더 안에 있는지 본다.
    let found: BigIntStats;
    try { found = await this.io.lstat(target); } catch (error) { throw this.ioError(error, 'link', dir.role); }
    if (found.dev !== written.dev || found.ino !== written.ino || written.dev !== dir.stat.dev) throw new FrontRawError('replaced', 'link', dir.role);
    try { await this.io.unlink(temp); } catch (error) { throw this.ioError(error, 'unlink', dir.role); }
    await this.syncDir(dir);
    await this.confirm(dir, 'dirsync');
  }
  // 이름을 만든 직후 그 경로에 있는 디렉터리. 열어 둔 폴더와 같을 때만 돌려준다. 다르면 이름이 어느 폴더에 생겼는지 보증하지 못해,
  // 폐기에서 이름이 없어도 지워진 것으로 보지 않는다(폐기 미확인). 경로가 없어졌으면 뒤의 경로 대조가 replaced로 닫고,
  // 그 밖의 조회 오류는 쓰기 실패다(모르는 채 참조를 내지 않는다).
  private async parentOf(dir: OpenDir): Promise<BigIntStats | undefined> {
    const parent = await this.io.lstat(dir.path).catch((error: unknown) => {
      const code = errnoCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      throw this.ioError(error, 'write', dir.role);
    });
    return parent && sameNode(parent, dir.stat) ? parent : undefined;
  }
  // 실패한 올리기의 흔적을 지운다. 이름이 이번에 만든 그 파일(장치·inode)을 가리킬 때만 지우고, 지금 그 경로의 디렉터리를
  // fsync한 뒤 그 디렉터리가 그대로여야 확인으로 본다. 이름이 없으면 만든 직후의 디렉터리와 지금 디렉터리가 같을 때만 지워진 것으로 본다
  // (폴더를 옮기거나 마운트를 바꿨으면 원래 파일은 다른 곳에 남아 있을 수 있다). 모두 확인했으면 true. 못 지운 파일은 정리가 지운다.
  private async discard(created: Created[]): Promise<boolean> {
    let complete = true;
    for (const dir of [...new Set(created.map(item => item.dir))]) {
      try {
        if (!(await this.discardIn(dir, created.filter(item => item.dir === dir)))) complete = false;
      } catch (error) {
        complete = false;
        this.report('front_raw_discard_failed', this.asError(error, 'unlink', dir.role));
      }
    }
    return complete;
  }
  private async discardIn(dir: OpenDir, items: Created[]): Promise<boolean> {
    let current: BigIntStats;
    try { current = await this.io.lstat(dir.path); } catch (error) { throw this.asError(error, 'unlink', dir.role); }
    if (current.isSymbolicLink() || !current.isDirectory()) throw new FrontRawError('replaced', 'unlink', dir.role);
    let complete = true;
    const unconfirmed = (error: FrontRawError) => { complete = false; this.report('front_raw_discard_failed', error); };
    for (const item of items) {
      let found: BigIntStats | undefined;
      try { found = await this.io.lstat(item.path); } catch (error) {
        if (errnoCode(error) !== 'ENOENT') { unconfirmed(this.ioError(error, 'unlink', dir.role)); continue; }
      }
      if (!found) {
        if (!item.parent || !sameNode(item.parent, current)) unconfirmed(new FrontRawError('replaced', 'unlink', dir.role));
        continue;
      }
      if (!item.file || !sameNode(found, item.file)) { unconfirmed(new FrontRawError('replaced', 'unlink', dir.role)); continue; }
      try { await this.io.unlink(item.path); } catch (error) {
        if (errnoCode(error) !== 'ENOENT') unconfirmed(this.ioError(error, 'unlink', dir.role));
      }
    }
    // 연 핸들이 지금 디렉터리면 그것을, 아니면 지금 경로를 다시 열어 같은 디렉터리인지 본 뒤 fsync한다.
    // 다시 연 핸들의 닫기 오류도 폐기 미확인이다(close(2)가 fsync 뒤의 오류를 늦게 알릴 수 있다).
    const sync = async (handle: FileHandle) => {
      try { await handle.sync(); } catch (error) { throw this.ioError(error, 'dirsync', dir.role); }
    };
    if (!dir.closed && sameNode(dir.stat, current)) await sync(dir.handle);
    else {
      let handle: FileHandle;
      try { handle = await this.io.open(dir.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); } catch (error) {
        throw this.asError(error, 'dirsync', dir.role);
      }
      await closing(handle, async () => {
        if (!sameNode(await handle.stat({ bigint: true }), current)) throw new FrontRawError('replaced', 'dirsync', dir.role);
        await sync(handle);
      }, error => this.ioError(error, 'dirsync', dir.role));
    }
    let after: BigIntStats;
    try { after = await this.io.lstat(dir.path); } catch (error) { throw this.asError(error, 'dirsync', dir.role); }
    if (after.isSymbolicLink() || !sameNode(after, current)) throw new FrontRawError('replaced', 'dirsync', dir.role);
    return complete;
  }
  private async syncDir(dir: OpenDir, stage: FrontRawStage = 'dirsync'): Promise<void> {
    try { await dir.handle.sync(); } catch (error) { throw this.ioError(error, stage, dir.role); }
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
      let target: BigIntStats | 'unjudged' | null;
      try { target = await this.due(dir, name, kind, now); } catch (error) {
        tally.unreadable++;
        tally.failed = true;
        this.report('front_raw_purge_failed', this.asError(error, 'read', dir.role));
        continue;
      }
      if (!target) continue;
      if (target === 'unjudged') {
        tally.unreadable++;
        tally.waiting = true;
        this.report('front_raw_purge_failed', new FrontRawError('corrupt', 'read', dir.role));
        continue;
      }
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
    // 지운 것이 없어도 fsync한다. 앞선 정리의 unlink가 이 디렉터리의 fsync를 확인받지 못했을 수 있다.
    // 확인받지 못한 수는 디렉터리 (dev, ino)에 묶어, 그 디렉터리의 fsync가 성공할 때까지 overdue로 남긴다(purgeOnce가 더한다).
    const key = nodeKey(dir.stat);
    try {
      await this.syncDir(dir);
      await this.confirm(dir, 'dirsync');
    } catch (error) {
      if (removed) this.unsynced.set(key, (this.unsynced.get(key) ?? 0) + removed);
      tally.failed = true;
      this.report('front_raw_purge_failed', this.asError(error, 'dirsync', dir.role));
      return;
    }
    tally.purged += removed + (this.unsynced.get(key) ?? 0);
    this.unsynced.delete(key);
  }
  // 지울 때가 됐으면 그 파일의 stat, 머리로 기한을 알 수 없어 남기면 unjudged, 아니면 null.
  private async due(dir: OpenDir, name: string, kind: 'final' | 'temp', now: number): Promise<BigIntStats | 'unjudged' | null> {
    let handle: FileHandle;
    try { handle = await this.io.open(join(dir.path, name), READ_ONLY); } catch (error) {
      if (errnoCode(error) === 'ENOENT') return null;
      throw this.ioError(error, 'read', dir.role);
    }
    return closing(handle, () => this.judge(dir, handle, name, kind, now), error => this.ioError(error, 'read', dir.role));
  }
  private async judge(dir: OpenDir, handle: FileHandle, name: string, kind: 'final' | 'temp', now: number): Promise<BigIntStats | 'unjudged' | null> {
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile()) return null;
      // 한 번의 읽기가 머리 일부만 줄 수 있다. 개행·EOF·상한에 닿을 때까지 읽은 뒤에 판정한다(짧은 읽기를 손상으로 보지 않게).
      const buffer = Buffer.alloc(HEADER_LIMIT);
      let filled = 0;
      while (filled < HEADER_LIMIT && !buffer.subarray(0, filled).includes(0x0a)) {
        const { bytesRead } = await handle.read(buffer, filled, HEADER_LIMIT - filled, filled);
        if (!bytesRead) break;
        filled += bytesRead;
      }
      const head = parseHeader(buffer.subarray(0, filled));
      const valid = head !== null && head.id === (kind === 'final' ? name : TEMP_NAME.exec(name)?.[1]);
      if (valid && head.expiresAt <= now) return stat;
      const age = now - Number(stat.mtimeMs);
      // 최종 이름의 머리가 없거나 규격·판이 다르면 기한을 알 수 없는 원문이거나 이 보관소가 모르는 파일이다. 기한 전일 수 있어 바로 지우지 않고,
      // 수정 시각부터 KEEP이 지나면 지운다. 수정 시각은 복사하면 새로 시작하므로 늦어질 수는 있어도 앞당겨지지 않는다.
      // 복원은 임시 이름으로 복사한 뒤 반입 전에 머리의 기한을 확인하고 최종 이름을 붙인다.
      if (kind === 'final') return valid ? null : age >= FRONT_RAW_UNREADABLE_KEEP_MS ? stat : 'unjudged';
      // 머리가 온전한 임시 파일은 원문을 담고 있지만 쓰기가 아직 살아 있는지 알 길이 없다(이 프로세스가 재시작했을 수 있다). 머리의 기한까지 둔다.
      if (valid) return null;
      // 머리가 온전하지 않으면 원문 바이트가 없다. 같은 보관소의 쓰기는 정리와 겹치지 않으니(연산 줄) 나이 문턱에 지운다.
      return age >= FRONT_RAW_ORPHAN_AGE_MS ? stat : null;
    } catch (error) {
      throw error instanceof FrontRawError ? error : this.ioError(error, 'read', dir.role);
    }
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
  // 공간·할당량 부족은 표식·폴더 확인에서 나도 no_space다(ioError와 같다).
  private asError(error: unknown, stage: FrontRawStage, dir?: FrontRawDir): FrontRawError {
    if (error instanceof FrontRawError) return error;
    const code = errnoCode(error);
    const reason: FrontRawReason = code === 'ENOSPC' || code === 'EDQUOT' ? 'no_space' : code === 'ENOENT' ? 'missing' : code === 'ELOOP' ? 'symlink' : code === 'ENOTDIR' ? 'not_directory' : 'io';
    return new FrontRawError(reason, stage, dir, code);
  }
  private report(event: string, error: FrontRawError): void {
    this.log(event, { dir: error.dir ?? null, stage: error.stage, reason: error.reason, code: error.code ?? null,
      ...(error.discarded === undefined ? {} : { discarded: error.discarded }) });
  }
}
