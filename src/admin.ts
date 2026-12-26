import type { PolicyGate } from './policy.js';
import type { Store } from './store.js';
import type { ReleaseOutcome, TaskBridge } from './task-bridge.js';
import type { ExecutionLaneClosedReason } from './task-contracts.js';
import { ACCOUNT_METHODS, ACCOUNT_NAME, isoSeconds, listAccounts, recordAccount, switchAccount } from './model-accounts.js';
import type { AccountMethod, AccountView, PausedCounts } from './model-accounts.js';
import { ALERT_DIAGNOSIS_PAUSE, pauseDiagnosis, pauseDuration, pausedUntil, resumeDiagnosis } from './alert-diagnosis-pause.js';
import type { AlertThreadsMode } from './alert-switch.js';
import { StopLedgerUnreadable, commitRelease, commitStop, lockStopLedger, prepareRelease, prepareStop, readStopLedger } from './stop-ledger.js';
import { insertLinkJob, linkView, readLinkJobs, releaseAttemptToOpen } from './front-link-jobs.js';
import type { LinkView } from './front-link-jobs.js';
import type { StopLedgerState, StopPhase } from './stop-ledger.js';

// 관리 기능 진입점의 명령 처리(명세 §4.8, DECISIONS "동료 봇 전환" 3). owner가 클러스터 접근 권한으로 `homelab bot`을 실행하면
// CLI가 게시 서버 파드 안에서 admin-main을 부른다. 권한의 근거는 클러스터 접근이지 Discord owner ID가 아니다.
// 모델을 부르지 않는다. 작업자는 unknown 해제의 소멸 확인에만 부른다. 차단·해제·재개는 '/' 경로와 같은 안전 검사를 거치되
// owner·대화를 대조하지 않는 관리용 메서드(PolicyGate.deny, TaskBridge.adminRelease, Store.adminResumeJob)를 쓴다.
// 출력은 고정 결과 이름과 상태 값뿐이다(저장소의 안내 문구는 '/' 이름을 담아 싣지 않는다).
export const ADMIN_ACTOR = 'cli';
// Store.control의 대화 자리. scopeId(`종류:guild:채널`)와 모양이 달라 실제 대화 행과 겹치지 않는다.
// 대화 행이 없으니 owner 대조를 거치지 않고, 대화에 묶인 값(대기 작업 목록)은 비어 나온다.
export const ADMIN_CONVERSATION = 'admin:cli';
export const ADMIN_SCHEMA = 'homelab-bot-admin/v1';
export const ADMIN_EXIT = { ok: 0, failed: 1, refused: 3, unsupported: 4, usage: 64 } as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Discord 사용자 ID(snowflake). 차단 대상 형식만 본다.
const SNOWFLAKE = /^[1-9][0-9]{16,19}$/;

export type AdminCommand =
  | { name: 'emergency-stop' }
  | { name: 'resume'; target: 'emergency-stop' }
  | { name: 'resume'; target: 'job'; job: string }
  | { name: 'status' }
  | { name: 'block'; user: string }
  | { name: 'release'; job: string }
  | { name: 'account'; action: 'record' | 'use'; account: string; method: AccountMethod }
  | { name: 'account'; action: 'list' }
  | { name: 'olive-stop'; action: 'on' | 'off' | 'status' }
  | { name: 'auto-diagnosis'; action: 'status' | 'on' }
  | { name: 'auto-diagnosis'; action: 'off'; durationMs: number };

export type AdminState = { emergency: boolean; paused: boolean; executionPending: boolean; taskLaneClosed: ExecutionLaneClosedReason | null };
// homelab CLI(cli/src/core/podops.ts BOT_RESULTS)가 받는 이름과 같아야 한다. 이름을 더하면 그쪽 집합도 넓힌다.
export type AdminResult = 'stopped' | 'already_stopped' | 'released' | 'not_stopped' | 'running_jobs' | 'status' | 'unsupported' | 'usage' | 'failed'
  | 'blocked' | 'already_blocked' | 'not_releasable' | 'resumed' | 'not_waiting' | 'emergency_stopped' | 'queue_full'
  | 'recorded' | 'accounts' | 'switched' | 'unknown_account'
  | 'stop_status' | 'stop_pending' | 'unreadable' | 'release_pending'
  | 'diagnosis_status' | 'diagnosis_paused' | 'diagnosis_resumed' | 'diagnosis_not_paused';
// 계정 전환 뒤 해제의 결과. resumed는 다시 큐에 넣은 작업 수, waiting은 아직 모델 멈춤으로 기다리는 수,
// held는 비상 정지로 해제를 못 했으면 그 이유, 아니면 null. 대기열 상한은 해제를 막지 않는다(Store.resumeWaiting).
// 결과 이름 queue_full은 homelab CLI 집합과 맞추려고 AdminResult에 남아 있고 지금은 내지 않는다.
export type AccountSwitch = { resumed: number; waiting: number; held: 'emergency_stopped' | null };
// 현관 정지 원장의 지금 상태(olive-stop 명령만 싣는다). stopped는 감독에 답하는 권위 값과 같은 뜻이다(풀기 준비 중은 아직 정지).
export type StopView = { state: 'absent' } | { state: 'recorded'; generation: number; phase: StopPhase; stopped: boolean };
// 심각 경보 자동 진단의 지금 상태(auto-diagnosis 명령만 싣는다). mode는 배포 스위치 ALERT_THREADS의 값이고, diagnose가 아니면 끄지 않아도 돌지 않는다.
// until은 저절로 다시 켜지는 시각(UTC, 초)이고, 꺼 두지 않았으면 null이다.
export type DiagnosisView = { mode: AlertThreadsMode; paused: boolean; until: string | null };
export type AdminReport = { schema: typeof ADMIN_SCHEMA; command: string; result: AdminResult; state?: AdminState;
  accounts?: AccountView[]; paused?: PausedCounts; switch?: AccountSwitch; stop?: StopView; link?: LinkView; diagnosis?: DiagnosisView };

export class AdminUsage extends Error {
  constructor() { super('admin_usage'); }
}

// 입력은 고정 명령 단어와 형식 검사를 거친 ID뿐이다. 그 밖은 사용법 오류로 아무것도 하지 않는다.
export function parseAdminArgs(argv: readonly string[]): AdminCommand {
  const [name, a, b, ...rest] = argv;
  if (name === 'account') return parseAccount(argv.slice(1));
  if (name === 'olive-stop' && (a === 'on' || a === 'off' || a === 'status') && b === undefined && !rest.length) return { name, action: a };
  if (rest.length) throw new AdminUsage();
  if (name === 'auto-diagnosis' && (a === 'status' || a === 'on') && b === undefined) return { name, action: a };
  if (name === 'auto-diagnosis' && a === 'off') {
    const durationMs = b === undefined ? ALERT_DIAGNOSIS_PAUSE.defaultMs : pauseDuration(b);
    if (durationMs !== undefined) return { name, action: a, durationMs };
  }
  if (name === 'emergency-stop' && a === undefined) return { name };
  if (name === 'status' && a === undefined) return { name };
  if (name === 'resume' && a === 'emergency-stop' && b === undefined) return { name, target: 'emergency-stop' };
  if (name === 'resume' && a === 'job' && b !== undefined && UUID.test(b)) return { name, target: 'job', job: b };
  if (name === 'block' && a !== undefined && b === undefined && SNOWFLAKE.test(a)) return { name, user: a };
  if (name === 'release' && a !== undefined && b === undefined && UUID.test(a)) return { name, job: a };
  throw new AdminUsage();
}
// 계정 동작은 `account list`와 `account record|use <이름> subscription|api`뿐이다(api는 API 크레딧 방식).
function parseAccount([action, account, method, ...rest]: readonly string[]): AdminCommand {
  if (action === 'list' && account === undefined) return { name: 'account', action };
  if ((action === 'record' || action === 'use') && account !== undefined && ACCOUNT_NAME.test(account)
    && (ACCOUNT_METHODS as readonly (string | undefined)[]).includes(method) && !rest.length)
    return { name: 'account', action, account, method: method as AccountMethod };
  throw new AdminUsage();
}

const label = (command: AdminCommand) => command.name === 'resume' ? `resume ${command.target}`
  : command.name === 'account' || command.name === 'olive-stop' || command.name === 'auto-diagnosis' ? `${command.name} ${command.action}` : command.name;
type ModelStatus = { paused: boolean; emergency: boolean; executionPending: boolean; taskLaneClosed: ExecutionLaneClosedReason | null };
const stateOf = (status: ModelStatus): AdminState =>
  ({ emergency: status.emergency, paused: status.paused, executionPending: status.executionPending, taskLaneClosed: status.taskLaneClosed });

// 차단·unknown 해제에만 쓰는 의존. 진입점은 이 동작일 때만 정책·작업자 설정을 읽어 만든다.
// 그래서 정책을 읽지 못해도 비상 정지·해제·상태 보기·멈춘 작업 재개는 DATABASE_URL만으로 된다.
export interface AdminPorts {
  gate?: Pick<PolicyGate, 'withDatabase'>;
  // 게시 서버가 조립하는 작업 브리지. 앞에서부터 묻고, 다른 실행기의 세션(foreign)이면 다음 브리지에 넘긴다.
  releasers?: readonly Pick<TaskBridge, 'adminRelease'>[];
  // 현관 링크 스위치가 켜졌는가(진입점이 게시 서버와 같은 env로 판정한다). 켜졌을 때만 olive-stop이 link 칸을 싣고 풀기를 감독 확인에 맡긴다.
  oliveLink?: boolean;
  // 경보 스위치의 값(진입점이 게시 서버와 같은 env로 판정한다). auto-diagnosis만 쓴다.
  alertThreads?: AlertThreadsMode;
}
// 소멸을 확인하지 못했거나 확인 사이 상태가 넘어갔으면 '/task-release'처럼 나중에 다시 시도할 일이다.
const releaseResult = (outcome: ReleaseOutcome): AdminResult =>
  outcome === 'released' ? 'released' : outcome === 'worker_alive' || outcome === 'state_changed' ? 'running_jobs' : 'not_releasable';

export async function runAdmin(store: Store, command: AdminCommand, ports: AdminPorts = {}): Promise<{ code: number; report: AdminReport }> {
  if (command.name === 'olive-stop') return ports.oliveLink === true ? runLinkedOliveStop(store, command.action) : runOliveStop(store, command.action);
  if (command.name === 'auto-diagnosis') {
    if (!ports.alertThreads) throw new Error('admin_alert_threads_unavailable');
    return runAutoDiagnosis(store, command, ports.alertThreads);
  }
  const report = (result: AdminResult, state?: AdminState): AdminReport => ({ schema: ADMIN_SCHEMA, command: label(command), result, ...(state ? { state } : {}) });
  const target = command.name === 'account' && command.action !== 'list' ? { account: command.account, method: command.method } : {};
  const audit = (s: Store, result: AdminResult) => s.audit('admin_command', label(command), { actor: ADMIN_ACTOR, result, ...target });
  const status = (s: Store) => s.control(ADMIN_ACTOR, ADMIN_CONVERSATION, 'model-status') as Promise<ModelStatus>;
  if (command.name === 'release') {
    // 작업자 소멸 확인은 HTTP 호출이라 트랜잭션 밖에서 한다. 상태 확인과 바꾸기는 브리지의 해제 CAS가 한 트랜잭션에서 한다.
    if (!ports.releasers?.length) throw new Error('admin_task_lane_unavailable');
    let outcome: ReleaseOutcome = 'foreign';
    for (const releaser of ports.releasers) {
      outcome = await releaser.adminRelease(command.job, ADMIN_ACTOR);
      if (outcome !== 'foreign') break;
    }
    const result = releaseResult(outcome);
    await audit(store, result);
    return { code: result === 'released' ? ADMIN_EXIT.ok : ADMIN_EXIT.refused, report: report(result, stateOf(await status(store))) };
  }
  // 상태 확인과 바꾸기를 한 트랜잭션에서 한다. Store.atomic은 안쪽 control의 atomic을 같은 트랜잭션으로 합친다.
  return store.atomic(async s => {
    if (command.name === 'account') {
      if (command.action === 'list') return { code: ADMIN_EXIT.ok, report: { ...report('accounts'), ...await listAccounts(s.db) } };
      if (command.action === 'record') {
        await recordAccount(s.db, command.account, command.method, s.now());
        await audit(s, 'recorded');
        return { code: ADMIN_EXIT.ok, report: report('recorded') };
      }
      const outcome = await switchAccount(s, command.account, command.method, ADMIN_ACTOR, ADMIN_CONVERSATION);
      await audit(s, outcome.result);
      if (outcome.result === 'unknown_account') return { code: ADMIN_EXIT.refused, report: report('unknown_account') };
      const { resumed, waiting, held } = outcome;
      return { code: ADMIN_EXIT.ok, report: { ...report('switched', stateOf(await status(s))), switch: { resumed, waiting, held } } };
    }
    if (command.name === 'block') {
      if (!ports.gate) throw new Error('admin_policy_unavailable');
      const result = await ports.gate.withDatabase(s.db).deny(command.user) ? 'blocked' : 'already_blocked';
      await audit(s, result);
      return { code: ADMIN_EXIT.ok, report: report(result) };
    }
    const before = await status(s);
    if (command.name === 'status') return { code: ADMIN_EXIT.ok, report: report('status', stateOf(before)) };
    if (command.name === 'emergency-stop') {
      await s.control(ADMIN_ACTOR, ADMIN_CONVERSATION, 'emergency-stop');
      const result = before.emergency ? 'already_stopped' : 'stopped';
      await audit(s, result);
      return { code: ADMIN_EXIT.ok, report: report(result, stateOf(await status(s))) };
    }
    if (command.target === 'job') {
      const result = await s.adminResumeJob(command.job, ADMIN_ACTOR);
      await audit(s, result);
      return { code: result === 'resumed' ? ADMIN_EXIT.ok : ADMIN_EXIT.refused, report: report(result, stateOf(await status(s))) };
    }
    // 비상 정지가 없으면 바꾸지 않는다. '/resume-model target:emergency-stop'은 이때도 다른 대기의 일시 중지를 풀지만,
    // 관리 기능의 재실행은 상태를 바꾸지 않아야 한다(재실행 안전).
    if (!before.emergency) return { code: ADMIN_EXIT.ok, report: report('not_stopped', stateOf(before)) };
    const resumed = await s.control(ADMIN_ACTOR, ADMIN_CONVERSATION, 'resume-model', 'emergency-stop') as { ok: boolean };
    const result = resumed.ok ? 'released' : 'running_jobs';
    await audit(s, result);
    return { code: resumed.ok ? ADMIN_EXIT.ok : ADMIN_EXIT.refused, report: report(result, stateOf(await status(s))) };
  });
}

// 심각 경보 자동 진단의 보기·잠시 끄기·다시 켜기. 이미 접수된 진단은 거두지 않는다.
// 결과: diagnosis_status·diagnosis_paused·diagnosis_resumed·diagnosis_not_paused(0), unreadable(1, 보기만: 값을 읽지 못함. 이때 봇도 진단하지 않는다).
// 끄기와 켜기는 앞 값을 믿지 않고 새로 적으므로 읽지 못하는 값을 고치는 길이기도 하다.
async function runAutoDiagnosis(store: Store, command: Extract<AdminCommand, { name: 'auto-diagnosis' }>, mode: AlertThreadsMode): Promise<{ code: number; report: AdminReport }> {
  const answer = (result: AdminResult, until: number | null) => ({ code: ADMIN_EXIT.ok, report: { schema: ADMIN_SCHEMA, command: label(command), result,
    diagnosis: { mode, paused: until !== null, until: until === null ? null : isoSeconds(until) } } satisfies AdminReport });
  if (command.action === 'status') {
    try { return answer('diagnosis_status', await pausedUntil(store.db, store.now())); }
    catch { return { code: ADMIN_EXIT.failed, report: { schema: ADMIN_SCHEMA, command: label(command), result: 'unreadable' } }; }
  }
  return store.atomic(async s => {
    if (command.action === 'off') {
      const until = await pauseDiagnosis(s.db, command.durationMs, s.now(), ADMIN_ACTOR);
      await s.audit('admin_command', label(command), { actor: ADMIN_ACTOR, result: 'diagnosis_paused', until: isoSeconds(until) });
      return answer('diagnosis_paused', until);
    }
    const result = await resumeDiagnosis(s.db, s.now()) ? 'diagnosis_resumed' : 'diagnosis_not_paused';
    await s.audit('admin_command', label(command), { actor: ADMIN_ACTOR, result });
    return answer(result, null);
  });
}

// 현관 정지 원장의 걸기·풀기·보기(homelab CLI의 올리브 정지 명령이 부른다). 기존 비상 정지(emergency-stop)와 다른 원장이다.
// 결과: stopped·already_stopped·released·not_stopped·stop_status(0), stop_pending(3, 거절), unreadable(1, 이 명령이 한 단계도 적기
// 전에 원장을 읽지 못함, 아무것도 쓰지 않음), failed(1). 첫 단계를 적은 뒤에 실패하면(읽기 실패 포함) failed다: 어느 단계까지
// 적혔는지 모르므로 status로 확인하고 같은 명령을 다시 내면 남은 단계부터 잇는다(재실행 안전). 그 밖의 예외는 executeAdmin이 failed로 답한다.
async function runOliveStop(store: Store, action: 'on' | 'off' | 'status'): Promise<{ code: number; report: AdminReport }> {
  const command = `olive-stop ${action}`;
  const done = async (code: number, result: AdminResult, ledger: StopLedgerState): Promise<{ code: number; report: AdminReport }> => {
    if (ledger.state === 'unreadable') return { code: ADMIN_EXIT.failed, report: { schema: ADMIN_SCHEMA, command, result: 'unreadable' } };
    if (action !== 'status') await store.audit('admin_command', command, { actor: ADMIN_ACTOR, result, ...(ledger.state === 'recorded' ? { generation: ledger.generation } : {}) });
    return { code, report: { schema: ADMIN_SCHEMA, command, result, stop: stopView(ledger) } };
  };
  // 이 명령이 원장에 행을 하나라도 더했는가. 더한 뒤의 읽기 실패를 unreadable("아무것도 쓰지 않음")로 답하지 않게 한다.
  let wrote = false;
  try {
    const now = await readStopLedger(store.db);
    if (action === 'status' || now.state === 'unreadable') return await done(ADMIN_EXIT.ok, 'stop_status', now);
    if (action === 'on') {
      if (now.state === 'recorded' && now.phase === 'stopped') return await done(ADMIN_EXIT.ok, 'already_stopped', now);
      const prepared = await prepareStop(store, ADMIN_ACTOR);
      wrote = prepared.outcome === 'changed';
      if (prepared.ledger.state !== 'recorded' || prepared.ledger.phase !== 'stop_prepared') return await done(ADMIN_EXIT.ok, 'already_stopped', prepared.ledger);
      const committed = await commitStop(store, prepared.ledger.generation, ADMIN_ACTOR);
      if (committed.outcome === 'changed') return await done(ADMIN_EXIT.ok, 'stopped', committed.ledger);
      return await done(...settledBy(committed.ledger), committed.ledger);
    }
    if (now.state !== 'recorded' || now.phase === 'released') return await done(ADMIN_EXIT.ok, 'not_stopped', now);
    // 정지 준비가 확정되지 않은 채 남았으면 풀지 않는다. olive-stop on으로 정지를 먼저 확정한다.
    if (now.phase === 'stop_prepared') return await done(ADMIN_EXIT.refused, 'stop_pending', now);
    const prepared = now.phase === 'stopped' ? await prepareRelease(store, now.generation, ADMIN_ACTOR) : { outcome: 'changed' as const, ledger: now };
    wrote = now.phase === 'stopped' && prepared.outcome === 'changed';
    const committed = prepared.outcome === 'changed' ? await commitRelease(store, now.generation, ADMIN_ACTOR) : prepared;
    if (committed.outcome === 'changed') return await done(ADMIN_EXIT.ok, 'released', committed.ledger);
    // 그 사이 다른 관리 명령이 원장을 바꿨다. 새 정지가 왔으면 풀지 않는다(정지가 이긴다).
    return await done(...settledBy(committed.ledger), committed.ledger);
  } catch (error) {
    if (!(error instanceof StopLedgerUnreadable)) throw error;
    return { code: ADMIN_EXIT.failed, report: { schema: ADMIN_SCHEMA, command, result: wrote ? 'failed' : 'unreadable' } };
  }
}
// 링크가 켜진 배치(시험 클러스터)의 olive-stop. 걸기·보기는 꺼짐과 같은 결과·exit에 link 칸을 더한다. 풀기는 감독을 기다리지 않고
// release_prepared와 풀기 시도 행을 한 트랜잭션에 적어 release_pending(3)으로 끝난다. 원장의 released는 감독의 released를 받은 뒤 링크가
// 적는다: 이 배치에서 관리 진입점은 released를 쓰지 않는다. 풀림 확인은 status를 다시 읽어 phase released를 보는 것이다.
async function runLinkedOliveStop(store: Store, action: 'on' | 'off' | 'status'): Promise<{ code: number; report: AdminReport }> {
  if (action !== 'off') return withLink(store, await runOliveStop(store, action));
  const command = 'olive-stop off';
  const done = async (code: number, result: AdminResult, ledger: Exclude<StopLedgerState, { state: 'unreadable' }>) => {
    await store.audit('admin_command', command, { actor: ADMIN_ACTOR, result, ...(ledger.state === 'recorded' ? { generation: ledger.generation } : {}) });
    return withLink(store, { code, report: { schema: ADMIN_SCHEMA, command, result, stop: stopView(ledger) } });
  };
  const now = await readStopLedger(store.db);
  if (now.state === 'unreadable') return { code: ADMIN_EXIT.failed, report: { schema: ADMIN_SCHEMA, command, result: 'unreadable' } };
  if (now.state !== 'recorded' || now.phase === 'released') return done(ADMIN_EXIT.ok, 'not_stopped', now);
  if (now.phase === 'stop_prepared') return done(ADMIN_EXIT.refused, 'stop_pending', now);
  try {
    const step = await store.atomic(async s => {
      // 잠금 밖에서 읽은 원장으로 갈래를 정하면, 그 사이 동시 on이 새 세대를 적었을 때 옛 세대의 시도 행과 낡은 보고를 낸다.
      // prepareRelease와 같은 잠금 뒤 다시 읽어 정한다. 세대가 바뀌었으면 쓰지 않는다(정지가 이긴다, F2의 풀기와 같은 결과).
      const locked = await lockStopLedger(s);
      if (locked.state !== 'recorded' || locked.generation !== now.generation || (locked.phase !== 'stopped' && locked.phase !== 'release_prepared')) {
        return { outcome: 'stale' as const, ledger: locked };
      }
      const prepared = locked.phase === 'stopped' ? await prepareRelease(s, locked.generation, ADMIN_ACTOR) : { outcome: 'changed' as const, ledger: locked };
      if (prepared.outcome !== 'changed') return prepared;
      const jobs = await readLinkJobs(s.db, locked.generation);
      if (!jobs) throw new StopLedgerUnreadable();
      const attempt = releaseAttemptToOpen(jobs, 'cli', s.now());
      if (attempt !== null) {
        await insertLinkJob(s.db, { action: 'release_prepare', stopGeneration: locked.generation, attempt, executionGeneration: null, createdBy: 'cli' }, s.now());
      }
      return prepared;
    });
    if (step.outcome !== 'changed' || step.ledger.state !== 'recorded') return done(...settledBy(step.ledger), step.ledger as Exclude<StopLedgerState, { state: 'unreadable' }>);
    return done(ADMIN_EXIT.refused, 'release_pending', step.ledger);
  } catch (error) {
    // 트랜잭션이 되돌려져 아무것도 적히지 않았다.
    if (!(error instanceof StopLedgerUnreadable)) throw error;
    return { code: ADMIN_EXIT.failed, report: { schema: ADMIN_SCHEMA, command, result: 'unreadable' } };
  }
}
// 보고에 link 칸을 더한다. 값은 보고의 stop 칸이 가리키는 원장 상태와 그 세대의 작업 행으로 정한다. 작업 표를 읽지 못하면 던져 failed다.
async function withLink(store: Store, outcome: { code: number; report: AdminReport }): Promise<{ code: number; report: AdminReport }> {
  const stop = outcome.report.stop;
  if (!stop) return outcome;
  const ledger: Exclude<StopLedgerState, { state: 'unreadable' }> = stop.state === 'absent' ? stop
    : { state: 'recorded', generation: stop.generation, phase: stop.phase };
  const jobs = ledger.state === 'recorded' ? await readLinkJobs(store.db, ledger.generation) : [];
  if (!jobs) throw new Error('front_link_jobs_unreadable');
  return { code: outcome.code, report: { ...outcome.report, link: linkView(ledger, jobs) } };
}
// 단계 쓰기가 stale일 때(다른 관리 명령과 겹침) 원장이 지금 어디에 있는지로 결과를 고른다.
const settledBy = (ledger: StopLedgerState): [number, AdminResult] => ledger.state !== 'recorded' || ledger.phase === 'released'
  ? [ADMIN_EXIT.ok, 'not_stopped'] : ledger.phase === 'stopped' ? [ADMIN_EXIT.ok, 'already_stopped'] : [ADMIN_EXIT.refused, 'stop_pending'];
const stopView = (ledger: Exclude<StopLedgerState, { state: 'unreadable' }>): StopView => ledger.state === 'absent' ? { state: 'absent' }
  : { state: 'recorded', generation: ledger.generation, phase: ledger.phase, stopped: ledger.phase !== 'released' };
