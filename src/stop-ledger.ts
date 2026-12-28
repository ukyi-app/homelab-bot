import { CommitWithdrawn, withLockWait } from './database.js';
import type { Database, TransactionDeadline } from './database.js';
import { stopRecordReply } from './olive-control-stop.js';
import type { StopLedgerRead, StopRecordBody } from './olive-control-stop.js';
import type { Store } from './store.js';

// 현관 정지 원장(migrations/031_front_stop_ledger.sql)의 읽기와 단계 쓰기. 정지 기록의 유일한 권위다(D-76).
// 단계 쓰기는 관리 진입점(admin.ts)이 부른다. 링크가 켜진 배치에서는 released 한 단계를 링크(olive-link-stop.ts)도 쓴다: 감독이 풀기 확정을
// released로 확인한 뒤이고, 시작하는 길은 여전히 CLI뿐이다. Discord 입구는 읽기만 한다(D-21: 걸기·풀기는 CLI 전용).
// 단계마다 트랜잭션 하나다. 감독에 보내는 정지·풀기 메시지는 링크가 원장 마지막 행을 따라 보낸다(원장 행 뒤에 메시지).

export const STOP_PHASES = Object.freeze(['stop_prepared', 'stopped', 'release_prepared', 'released'] as const);
export type StopPhase = typeof STOP_PHASES[number];
export type StopLedgerState =
  | { state: 'recorded'; generation: number; phase: StopPhase }
  | { state: 'absent' }
  | { state: 'unreadable' };

// 원장 읽기 한 번의 예산. 넘기면 unreadable이다(늦은 읽기를 "기록 없음"으로 보지 않는다).
export const STOP_LEDGER_READ_MS = 2000;
// 원장 표의 잠금을 쥐는 트랜잭션의 총시한(시작하려는 때부터). 쥐는 쪽은 자기 시한을 여기서 가져간다: 정지가 기다리는 시간이 이 값들에서 나온다.
// permit: GitHub에 쓰기 직전의 허가(front-publication.ts, front-review.ts). link: 감독 링크(olive-link-stop.ts의 LINK_LOCK_HOLD_MS).
export const LEDGER_HOLD_MS = Object.freeze({ permit: 3_000, link: 5_000 });
// 정지를 거는 단계가 원장 표의 잠금을 기다리는 시간. 먼저 줄 선 것은 자기 총시한 안에 끝나고 뒤에 온 것은 정지 뒤에 서므로, 가장 긴 총시한만
// 기다리면 차례가 온다. 1초는 서버가 시한을 늦게 받는 몫이다. 걸기 한 번이 두 번 기다리므로(준비, 확정) 두 배가 homelab CLI의 kubectl 요청
// 시한(20초)보다 짧아야 한다. 함정: 관리 명령의 풀기는 총시한 없이 잠금을 쥔다. 그 연결이 멈추면 정지는 이만큼 기다린 뒤 실패로 답한다.
export const STOP_LOCK_WAIT_MS = Math.max(...Object.values(LEDGER_HOLD_MS)) + 1_000;
// bigint는 드라이버마다 문자열·수로 달라 문자열로 받아 직접 본다. 1 이상, JS 안전 정수 이하만 받는다.
const GENERATION = /^[1-9][0-9]{0,15}$/;

// 원장의 마지막 행. 질의 실패·시간 초과·꼴이 틀린 행은 unreadable이고, absent는 질의가 성공해 행이 0개일 때뿐이다.
export async function readStopLedger(db: Pick<Database, 'query'>, timeoutMs = STOP_LEDGER_READ_MS): Promise<StopLedgerState> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), timeoutMs); });
  const query = db.query<Record<string, unknown>>(
    'SELECT generation::text AS generation, phase FROM front_stop_ledger ORDER BY seq DESC LIMIT 1');
  // 시간 초과 뒤에 끝난 질의의 실패를 받을 곳이 없다.
  query.catch(() => {});
  try {
    const result = await Promise.race([query, late]);
    if (result === 'late') return { state: 'unreadable' };
    return stateOf(result.rows);
  } catch {
    return { state: 'unreadable' };
  } finally { clearTimeout(timer); }
}

function stateOf(rows: unknown): StopLedgerState {
  if (!Array.isArray(rows) || rows.length > 1) return { state: 'unreadable' };
  if (rows.length === 0) return { state: 'absent' };
  const row: unknown = rows[0];
  if (typeof row !== 'object' || row === null) return { state: 'unreadable' };
  const { generation, phase } = row as Record<string, unknown>;
  if (typeof generation !== 'string' || !GENERATION.test(generation)) return { state: 'unreadable' };
  const value = Number(generation);
  if (!Number.isSafeInteger(value)) return { state: 'unreadable' };
  if (typeof phase !== 'string' || !(STOP_PHASES as readonly string[]).includes(phase)) return { state: 'unreadable' };
  return { state: 'recorded', generation: value, phase: phase as StopPhase };
}

// 감독에 답할 권위 기록. 풀기 준비 중은 아직 정지다(풀림은 확정 뒤). 정지 준비 중은 확정된 기록이 아니라 답하지 않는다:
// 앞 세대의 "정지 아님"을 답하면 감독이 정지 중에 일을 열고, 아직 적지 않은 정지를 확정으로 답하면 stop_commit의 뜻(원장에 적힘)과
// 어긋난다. 답이 없으면 감독은 모름으로 닫힌 채 기다리고(D-76), 관리자가 정지를 다시 걸면 확정된다.
export function authorityRead(state: StopLedgerState): StopLedgerRead {
  if (state.state !== 'recorded') return state.state === 'absent' ? { state: 'absent' } : { state: 'unreadable' };
  if (state.phase === 'stop_prepared') return { state: 'unreadable' };
  return { state: 'recorded', generation: state.generation, stopped: state.phase !== 'released' };
}

// 현관 접수가 열려 있는가. 기록이 없거나 마지막 정지가 풀렸을 때만 열린다. 읽지 못하면 닫는다.
export const intakeOpen = (state: StopLedgerState) =>
  state.state === 'absent' || (state.state === 'recorded' && state.phase === 'released');

// stop_record_lookup의 답 본문. 원장을 읽지 못했거나 정지 준비 중이면 null이고 현관은 답하지 않는다.
export async function stopRecordAnswer(inReplyTo: string, db: Pick<Database, 'query'>, timeoutMs?: number): Promise<StopRecordBody | null> {
  return stopRecordReply(inReplyTo, authorityRead(await readStopLedger(db, timeoutMs)));
}

// 단계 쓰기의 결과. changed: 이번에 행을 더함. stale: 원장이 그 단계를 받을 상태가 아님(아무것도 쓰지 않음).
// withheld: 부른 쪽이 준 확인(current)이 원장 잠금 안에서 거짓이었다(아무것도 쓰지 않음).
export type StopStep = { outcome: 'changed' | 'stale' | 'withheld'; ledger: StopLedgerState };

// 트랜잭션 안에서만 부른다. 표를 잠그고 마지막 행을 읽는다: 동시에 온 두 관리 명령이 같은 세대를 고르지 않게 한다.
// 읽지 못하면 던져 트랜잭션을 되돌린다. waitMs가 없으면 트랜잭션의 잠금 시한(LOCK_WAIT_MS)만 기다린다.
export async function lockStopLedger(s: Store, waitMs?: number): Promise<Exclude<StopLedgerState, { state: 'unreadable' }>> {
  const lock = () => s.db.query('LOCK TABLE front_stop_ledger IN SHARE ROW EXCLUSIVE MODE');
  await (waitMs === undefined ? lock() : withLockWait(s.db, waitMs, lock));
  const now = await readStopLedger(s.db);
  if (now.state === 'unreadable') throw new StopLedgerUnreadable();
  return now;
}
async function locked(store: Store, step: (s: Store, now: StopLedgerState) => Promise<StopStep>, deadline?: TransactionDeadline): Promise<StopStep> {
  return store.atomic(async s => step(s, await lockStopLedger(s)), deadline);
}
// 정지를 거는 단계만 쓴다. 풀기는 기다리지 못하면 실패해도 닫힌 채라 다시 내면 된다.
const lockedForStop = (store: Store, step: (s: Store, now: StopLedgerState) => Promise<StopStep>): Promise<StopStep> =>
  store.atomic(async s => step(s, await lockStopLedger(s, STOP_LOCK_WAIT_MS)));
async function append(s: Store, generation: number, phase: StopPhase, actor: string): Promise<StopStep> {
  await s.db.query('INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES ($1,$2,$3,$4)', [generation, phase, actor, s.now()]);
  return { outcome: 'changed', ledger: { state: 'recorded', generation, phase } };
}
export class StopLedgerUnreadable extends Error {
  constructor() { super('stop_ledger_unreadable'); }
}

// 정지 준비: 지금 세대 + 1(기록이 없으면 1)을 낸다. 접수는 이 행부터 닫힌다. 이미 정지(확정)거나 정지 준비가 있으면 쓰지 않는다.
// 풀기 준비 중에도 새 정지를 낸다(정지가 이긴다: 감독 쪽에서도 새 정지 준비가 풀기 준비를 덮는다).
export const prepareStop = (store: Store, actor: string) => lockedForStop(store, async (s, now) => {
  if (now.state === 'recorded' && (now.phase === 'stopped' || now.phase === 'stop_prepared')) return { outcome: 'stale', ledger: now };
  return append(s, now.state === 'recorded' ? now.generation + 1 : 1, 'stop_prepared', actor);
});
// 정지 확정: 준비된 그 세대만 정지로 적는다.
export const commitStop = (store: Store, generation: number, actor: string) => lockedForStop(store, async (s, now) =>
  now.state === 'recorded' && now.phase === 'stop_prepared' && now.generation === generation
    ? append(s, generation, 'stopped', actor) : { outcome: 'stale', ledger: now });
// 풀기 준비: 지금 세대가 정지(확정)일 때만. 세대는 그대로다.
export const prepareRelease = (store: Store, generation: number, actor: string) => locked(store, async (s, now) =>
  now.state === 'recorded' && now.phase === 'stopped' && now.generation === generation
    ? append(s, generation, 'release_prepared', actor) : { outcome: 'stale', ledger: now });
// 풀기 확정: 풀기 준비가 지금 세대에 남아 있을 때만. 그 사이 새 정지가 왔으면 stale이다.
// current: 원장 잠금을 쥔 뒤 같은 트랜잭션(s)으로 묻는다. 거짓이면 쓰지 않고 withheld다(링크: 지금 연결에서 지금 감독이 그 확정을
// released로 확인하지 않았다. olive-link-stop.ts의 #commitRelease).
// live: INSERT를 내는 바로 그 동기 구간, INSERT가 돌아온 직후, 그리고 COMMIT을 내는 동기 구간(deadline.commitIf)에 부르는 동기 확인이다.
// 잠금·원장 읽기·current 안의 질의, INSERT 뒤 COMMIT 앞의 기한 설정 응답을 기다리는 사이 부른 쪽의 근거가 사라질 수 있어서다(링크: 그 연결이
// 닫히고 새 연결이 붙음). INSERT 전에 거짓이면 쓰지 않고, INSERT 뒤나 COMMIT 직전에 거짓이면 트랜잭션을 되돌린다. 모두 withheld다.
// COMMIT 직전 확인은 deadline이 있을 때만 걸린다(링크는 늘 넘긴다).
// deadline: 링크가 넘기는 잠금 보유 총시한(olive-link-stop.ts의 LINK_LOCK_HOLD_MS).
// 커밋을 기다리는 사이에도 이 트랜잭션이 표 잠금을 쥐고 있다. 그래서 같은 잠금 안에서 원장을 읽어 답하는 쪽(링크의 권위 답)은 이 쓰기가
// 커밋되면 그 원장을, 되돌려지면 앞 원장을 본다. 잠금 없이 읽은 원장으로 답하면 이 보장이 없다.
export const commitRelease = async (store: Store, generation: number, actor: string, current?: (s: Store) => boolean | Promise<boolean>,
  live?: () => boolean, deadline?: TransactionDeadline): Promise<StopStep> => {
  let wrote: StopLedgerState | undefined;
  const guarded = deadline && live ? { ...deadline, commitIf: () => wrote === undefined || live() } : deadline;
  try {
    return await locked(store, async (s, now) => {
      if (!(now.state === 'recorded' && now.phase === 'release_prepared' && now.generation === generation)) return { outcome: 'stale', ledger: now };
      if (current && !(await current(s))) return { outcome: 'withheld', ledger: now };
      // 아래 append는 첫 문장에서 INSERT를 내므로 이 확인과 INSERT 사이에 다른 일이 끼지 않는다.
      if (live && !live()) return { outcome: 'withheld', ledger: now };
      wrote = now;
      const step = await append(s, generation, 'released', actor);
      if (live && !live()) throw new ReleaseWithdrawn(now);
      return step;
    }, guarded);
  } catch (error) {
    if (error instanceof ReleaseWithdrawn) return { outcome: 'withheld', ledger: error.ledger };
    if (error instanceof CommitWithdrawn && wrote !== undefined) return { outcome: 'withheld', ledger: wrote };
    throw error;
  }
};
// 트랜잭션을 되돌리려고 던진다(commitRelease 안에서만).
class ReleaseWithdrawn extends Error {
  constructor(readonly ledger: StopLedgerState) { super('release_withdrawn'); }
}
