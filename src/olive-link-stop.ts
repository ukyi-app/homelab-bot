// 현관 링크의 정지 효과 따라잡기(연결 하나에 하나). 정지 원장의 마지막 행만 따라가 감독에 정지·풀기 효과를 한 번에 하나씩 보낸다.
// 보내기 전에 작업 행(front_link_jobs, 고정 job_id)을 적고, 결과는 감독의 job_status로만 확정한다. 시간 초과는 효과가 없었다는 뜻이 아니라서
// 같은 job_id의 job_lookup으로 묻는다. 그 조회에도 답이 없으면 링크가 연결을 닫는다(반쯤 열린 연결 감지를 겸한다).
// 원장에 쓰는 것은 하나다: 지금 연결에서 지금 감독이 그 release_commit을 released로 확정해 준 것을 이 연결이 받은 뒤에만 released를 적는다
// (#commitRelease, 현관 접수는 그 뒤에 열린다).
// 순서의 권위는 DB 하나다: 감독에게 주는 권위 답(stop_record 답, 따라잡기의 판단, 정지·풀기 효과 송신)은 원장 쓰기와 충돌하는 원장 표
// 잠금(SHARE ROW EXCLUSIVE)을 쥔 트랜잭션 안에서 원장·작업 표를 새로 읽고, 그 잠금을 쥔 채로 보낸다(#locked). 그래서 DB가 받은 원장
// 쓰기(앞 프로세스·닫힌 연결의 것 포함)는 커밋이 끝나기 전이면 그 답보다 늦게 잠금을 얻고, 끝났으면 그 답이 그 결과를 읽는다. 프로세스 안의
// 약속(진행 중 쓰기 집합 등)으로 순서를 맞추지 않는다: 재시작하면 비고, 이미 커밋된 쓰기의 늦은 응답을 기다리게 된다.
// 연결·프로세스에 남는 상태는 순서가 아니라 "지금 연결의 감독이 확인했다"는 근거뿐이고, 새 연결은 그 근거를 표와 지금 감독의 답으로 다시 만든다.
// 함정: 받은 봉투는 연결의 받기 줄 하나에서 차례로 처리된다. 감독의 답(job_status)도 그 줄로 오므로, 이 모듈의 기다림은 모두 받기 줄 밖에서
// 돈다. stop_record_lookup도 링크가 줄 밖으로 넘긴다: 줄 안에서 DB 응답을 기다리면 그 응답 하나가 늦을 때 같은 연결의 다음 물음과 감독의
// 답이 모두 그 뒤에 막힌다.
// 잠금 보유 총시한: 원장 표 잠금을 쥐는 트랜잭션마다 LINK_LOCK_HOLD_MS다(#bounded). 서버 시한과 연결 버림으로 잠금을 놓고, 기한 뒤에 돌아온
// 읽기는 아무것도 싣지 않는다.
import { DeadlineExceeded } from './database.js';
import type { Database, TransactionDeadline } from './database.js';
import { findJob, insertLinkJob, LINK_ENVELOPE_TTL_MS, lastReleaseAttempt, readLinkJobs, releaseAttemptToOpen, stepBody } from './front-link-jobs.js';
import type { LinkJob, LinkStep } from './front-link-jobs.js';
import type { Log } from './log.js';
import type { Job } from './olive-control.js';
import { stopRecordReply } from './olive-control-stop.js';
import { authorityRead, commitRelease, LEDGER_HOLD_MS, lockStopLedger, StopLedgerUnreadable } from './stop-ledger.js';
import type { StopLedgerState } from './stop-ledger.js';
import type { Store } from './store.js';

// 원장 행과 작업 행의 행위자 이름(031 actor 꼴, 032 created_by 목록과 같다).
export const LINK_ACTOR = 'olive_link';
// 풀기 준비 조회가 연달아 이만큼 unknown이어야 olive_link_release_prepare_unconfirmed를 적는다(#checkPrepare).
export const PREPARE_UNCONFIRMED_AFTER = 2;
// 표는 released인데 지금 감독에 적용되지 않은 release_commit을 같은 job_id·본문으로 다시 싣는 상한(프로세스 하나에서 작업마다).
// 세는 기준은 실제 제출이다(#sendIfDue): 전송 포트가 소켓 쓰기에 넘기지 못하고 거부한 송신은 세지 않고, 넘긴 송신은 그 뒤 COMMIT이나
// 감독의 답을 잃어도 센다. 재전달은 늘 같은 job_id·본문·request_digest라 감독 장부에서 멱등이다(이미 확정한 같은 작업이면 저장된 결과를
// 돌려주고 실행 세대를 다시 올리지 않는다). 그래서 이 상한은 안전 장치가 아니라 소음 상한이다. 넘으면
// olive_link_release_redeliver_exhausted를 한 번 적고 더 싣지 않는다(접수는 닫힌 채 관리자가 본다). 세는 칸이 032에 없어 봇이 다시 뜨면 새로 센다.
export const RELEASE_REDELIVER_LIMIT = 3;
// 원장 표 잠금을 쥐는 링크 트랜잭션 하나의 총시한(봇 단조 시계, 트랜잭션을 시작하려는 때부터). 감독은 물음 하나를 25초 기다리고, 답이 없으면
// 다음 주기에 다시 묻는다. 정상 트랜잭션은 잠금 대기(lock_timeout 1초)와 짧은 질의 몇 개라 1초 안팎이다. 같은 잠금을 관리 명령과 다른 연결의
// 답도 쓰므로, 한 트랜잭션이 감독 시한의 1/5을 넘기면 끊어 그 물음은 보류하고 다음 물음이 시한 안에 답을 받을 여유를 남긴다.
// 넘으면 서버(transaction_timeout·idle_in_transaction_session_timeout)와 봇(그 DB 연결 버림)이 함께 끊는다.
export const LINK_LOCK_HOLD_MS = LEDGER_HOLD_MS.link;
// 정지 기록 물음을 받은 때부터 답을 내도 되는 기한(봇 단조 시계). 감독은 물음을 보낸 뒤 25초가 지나면 그 요청 ID를 지우고 늦은 답을 버린다.
// 전송과 감독 쪽 처리 지연에 5초를 남긴다.
export const STOP_RECORD_REPLY_MS = 20_000;

export type StopPlan =
  | { kind: 'idle'; why: string }
  | { kind: 'send'; action: LinkStep; attempt: number; executionGeneration: number | null; job: LinkJob | undefined }
  | { kind: 'commit_release'; generation: number; job: LinkJob }
  | { kind: 'check_prepare'; job: LinkJob };

// 이번 박자에서 다시 실을 release_commit(commits)과 이 연결에서 지금 감독이 표와 같은 쌍으로 확인한 release_prepare(prepared). planStop의 redeliver.
export interface Redeliver { commits: ReadonlySet<string>; prepared: ReadonlySet<string> }

const idle = (why: string): StopPlan => ({ kind: 'idle', why });
const NONE: ReadonlySet<string> = new Set();
const NO_REDELIVER: Redeliver = { commits: NONE, prepared: NONE };
const refOf = (job: LinkJob): Job => ({ job_id: job.jobId, action: job.action, request_digest: job.requestDigest });
const want = (jobs: readonly LinkJob[], action: LinkStep, attempt = 1, executionGeneration: number | null = null): StopPlan =>
  ({ kind: 'send', action, attempt, executionGeneration, job: findJob(jobs, action, attempt) });

// 원장 마지막 행과 그 세대의 작업 행에서 다음에 할 일 하나를 고른다. 원장 이력을 되풀이하지 않고 마지막 행만 본다.
// skipped: 이 연결에서 풀기 전 정지 따라잡기가 unknown으로 끝난 작업. 감독이 복원으로 이미 그 세대를 알면 정지 준비는 계약상 거절이고
// 풀기는 통과하므로, 그 거절이 풀기를 막지 않게 건너뛴다.
// held: 준비 결과(prepared와 실행 세대의 쌍)가 감독의 답과 어긋난 release_prepare의 job_id(#settle). 감독이 표와 같은 쌍을 답할 때까지
// 그 실행 세대로 release_commit을 싣지 않고 지금 감독에 그 준비를 다시 묻는다(check_prepare).
// redeliver: 표는 released인데 이번 박자에 지금 감독이 그 확정을 모르고 실행 세대가 E-1이라고 답한 release_commit(#drive). 새 시도가 아니라
// 같은 job_id·본문의 재전달이다(D-230 밖). 그 시도의 준비를 이 연결에서 같은 쌍으로 확인한 뒤에만 싣는다.
export function planStop(ledger: StopLedgerState, jobs: readonly LinkJob[], agreed: boolean, skipped: ReadonlySet<string>, now: number,
  held: ReadonlySet<string> = NONE, redeliver: Redeliver = NO_REDELIVER): StopPlan {
  if (ledger.state !== 'recorded' || ledger.phase === 'released') return idle('not_stopped');
  const settled = (action: LinkStep) => findJob(jobs, action)?.state === 'confirmed';
  if (ledger.phase === 'stop_prepared') return settled('stop_prepare') ? idle('stop_prepare_confirmed') : want(jobs, 'stop_prepare');
  if (ledger.phase === 'stopped') {
    if (!settled('stop_prepare')) return want(jobs, 'stop_prepare');
    return settled('stop_commit') ? idle('stop_commit_confirmed') : want(jobs, 'stop_commit');
  }
  const attempt = lastReleaseAttempt(jobs);
  const prepare = findJob(jobs, 'release_prepare', attempt);
  const commit = findJob(jobs, 'release_commit', attempt);
  if (commit?.outcome === 'released') {
    if (!agreed || !redeliver.commits.has(commit.jobId) || prepare?.outcome !== 'prepared') return { kind: 'commit_release', generation: ledger.generation, job: commit };
    if (held.has(prepare.jobId) || !redeliver.prepared.has(prepare.jobId)) return { kind: 'check_prepare', job: prepare };
    return want(jobs, 'release_commit', attempt, prepare.preparedExecutionGeneration);
  }
  if (attempt === 0 || prepare?.outcome === 'refused' || commit?.outcome === 'refused') {
    const reopen = releaseAttemptToOpen(jobs, LINK_ACTOR, now);
    return reopen === null ? idle(attempt === 0 ? 'release_attempt_missing' : 'release_refused') : want(jobs, 'release_prepare', reopen);
  }
  for (const step of ['stop_prepare', 'stop_commit'] as const) {
    const job = findJob(jobs, step);
    if (job?.state === 'confirmed' || (job && skipped.has(job.jobId))) continue;
    return want(jobs, step);
  }
  // 풀기 둘은 정책이 맞는 연결에서만 보낸다. 어긋난 연결에 보내면 감독이 답 없이 거절한다(정지만의 예외).
  if (!agreed) return idle('policy_mismatch');
  if (!prepare || prepare.state === 'open') return want(jobs, 'release_prepare', attempt);
  if (commit?.state === 'confirmed') return idle('release_commit_confirmed');
  if (held.has(prepare.jobId)) return { kind: 'check_prepare', job: prepare };
  return want(jobs, 'release_commit', attempt, prepare.preparedExecutionGeneration);
}

// 연결 하나에서 링크가 이 모듈에 주는 길. request는 봉투를 싣고 job_status 본문을 기다린다: 시한이 지나면 null, 연결이 닫히면 lost다.
// request가 약속 대신 null을 돌려주면 소켓 쓰기에 넘기기 전에 거부한 것이다(닫힌 연결 등). 이 구분은 동기라 부른 쪽이 같은 동기 구간에서
// 실제 제출만 셀 수 있다(재전달 상한). job_lookup의 시한이 지나면 링크가 그 연결을 닫는다.
export interface StopChannel {
  readonly id: number;
  closed(): boolean;
  agreed(): boolean;
  request(action: LinkStep | 'job_lookup', body: Record<string, unknown>, job: Job, issuedAt?: number): Promise<Record<string, unknown> | null | 'lost'> | null;
  answer(action: 'stop_record', body: unknown): void;
  // 감독의 지금 실행 세대(execution_generation_lookup의 답). 시한이 지나거나 연결이 닫히면 null이다. 재대조의 판정에만 쓴다.
  executionGeneration(): Promise<number | null>;
}

export interface StopCounts {
  resends: number;
  lookupTimeouts: number;
  openJobs: number;
  lastConfirmedAt: number | null;
  // 풀기 준비를 다시 확인하지 못한 release_commit의 job_id와 연속 unknown 횟수(#checkPrepare). 링크에 하나라 연결이 바뀌어도 이어 세고 한 번만 적는다.
  prepareUnconfirmed?: { commit: string; misses: number; logged: boolean };
  // 준비 결과가 감독의 답과 어긋난 release_prepare의 job_id(planStop의 held). 지금 연결이 받은 일치 답으로만 풀린다(#confirmed).
  // 권위가 아니라 헛송신을 줄이는 표시다: 봇이 다시 떠 비어도, 어긋난 실행 세대의 확정은 감독이 답 없이 거절하고 그 뒤 #checkPrepare의
  // 준비 조회가 같은 충돌을 다시 잡는다.
  prepareConflicts?: Set<string>;
  // release_commit마다 같은 job_id로 다시 실은 횟수(전송 포트가 실제로 제출한 때 센다, #sendIfDue). 연결이 바뀌어도 이어 센다.
  redeliveries?: Map<string, number>;
}

export interface StopFollowerDeps {
  db: Pick<Database, 'query'>;
  // 원장 표 잠금을 쥐는 트랜잭션(권위 답·송신·released 쓰기). 필수다: 잠금 없이 읽은 원장으로 답하면 다른 세션(관리자, 앞 프로세스)의
  // 커밋 중인 쓰기보다 앞선 상태를 감독에 줄 수 있다.
  store: Store;
  log: Log;
  now: () => number;
  // 기한을 재는 단조 시계(ms). 없으면 performance.now다. now(벽시계)는 봉투 시각·작업 행에만 쓴다.
  monotonic?: () => number;
  // LINK_LOCK_HOLD_MS·STOP_RECORD_REPLY_MS를 시험에서만 줄인다.
  lockHoldMs?: number;
  replyMs?: number;
  resendMinMs: number;
  resendMaxMs: number;
  counts: StopCounts;
}

// moved: 싣기 직전에 다시 읽은 원장·작업 표에서 이 작업이 더는 보낼 차례가 아니다(새 정지 등). unreadable: 그 확인이나 작업 표에 저장된
// 결과 읽기를 하지 못했다. conflict: 이미 확정된 작업 행의 결과가 감독의 이번 답과 다르다(표가 이긴다).
type JobResult = 'confirmed' | 'pending' | 'unknown' | 'lost' | 'moved' | 'unreadable' | 'conflict';
type Settled = { result: JobResult; outcome: string | null };
type Reply = Record<string, unknown> | null | 'lost';
// 정지 기록 물음 하나: 요청 ID, 답을 내도 되는 절대 기한(단조 시계), 합류 때 원장 잠금 안에서 확인한 대조 대상, 그리고 답·보류·취소가
// 정해지고 그 판정을 낸 원장 트랜잭션이 끝났을 때 부르는 done(링크가 이 물음을 받기 상한과 멈출 때의 기다림에 세는 동안을 끝낸다).
type Ask = { id: string; expiresAt: number; target: Target | null; done: () => void };
// 정지 기록 답보다 먼저 대조할 release_commit과 그것을 고른 원장의 세대·마지막 시도.
type Target = { commit: LinkJob; generation: number; attempt: number };
const EXPIRED: unique symbol = Symbol('lock_hold_expired');
const sameTarget = (a: Target | null, b: Target) => a !== null && a.generation === b.generation && a.attempt === b.attempt && a.commit.jobId === b.commit.jobId;

export class StopFollower {
  readonly #deps: StopFollowerDeps;
  readonly #channel: StopChannel;
  // 이 연결에서 이미 실었거나 물은 작업. 앞 연결·앞 프로세스에서 실은 작업은 이 연결에서 처음 다룰 때 같은 job_id로 먼저 묻는다.
  readonly #looked = new Set<string>();
  readonly #skipped = new Set<string>();
  #driving = false;
  #retryAt = 0;
  #delay: number;
  #reconciling = false;
  // 고리가 도는 동안 바로 다시 실으라는 요청이 왔다. 끝나면 기다림 없이 한 번 더 돈다.
  #again = false;
  #asks: Ask[] = [];
  // 지금 도는 따라잡기 고리(kick). 링크가 연결을 닫을 때 그 끝을 기다린다(settled).
  #driveRun: Promise<void> = Promise.resolve();
  // 이 연결에서 감독이 released로 확정해 준 release_commit의 job_id(#settle만 채운다). 원장 올림의 근거는 이것뿐이다(#commitRelease).
  readonly #releasedHere = new Set<string>();
  // 이 연결에서 이미 적은 olive_link_job_conflict(작업·답). 같은 충돌을 박자마다 다시 적지 않는다.
  readonly #conflictsLogged = new Set<string>();
  // 이 연결에서 지금 감독이 표와 같은 쌍으로 확인한 release_prepare(#confirmed).
  readonly #preparedHere = new Set<string>();
  // 이 연결에서 지금 감독이 표와 같은 refused로 확인한 release_commit(#confirmed). 저장된 refused는 여기 있을 때만 그대로 정지 답의 근거가 된다
  // (stopRecordLookup). 연결마다 비어 시작하므로 새 연결·새 프로세스는 처음 쓰기 전에 지금 감독에 다시 묻는다.
  readonly #refusedHere = new Set<string>();
  // 이번 박자(#drive 한 번)에서 다시 실을 release_commit. 박자를 시작할 때 비우고 표와 지금 감독의 답으로 다시 판정한다.
  #beat = new Set<string>();
  // 이 연결의 감독이 표와 다른 확정 결과를 답한 release_commit(#settle). 이 연결에서는 그 작업을 다시 싣지 않는다: 감독이 그 확정을
  // refused로 답했다면 같은 작업을 다시 싣는 것은 거절된 풀기의 재시도이고, 그것은 관리자 off만 연다(D-230). 새 연결은 다시 묻는다.
  readonly #conflictHere = new Set<string>();

  readonly #clock: () => number;

  constructor(deps: StopFollowerDeps, channel: StopChannel) {
    this.#deps = deps;
    this.#channel = channel;
    this.#delay = deps.resendMinMs;
    this.#clock = deps.monotonic ?? (() => performance.now());
  }

  // 인사 직후와 박자마다 부른다. 이미 돌고 있거나 다시 보낼 때가 아니면 아무것도 하지 않는다. 받기 줄 밖에서 돈다.
  kick(): void {
    if (this.#driving || this.#channel.closed() || this.#deps.now() < this.#retryAt) return;
    this.#driving = true;
    this.#driveRun = this.#drive().catch(error => {
      this.#deps.log('olive_link_stop_failed', { connection: this.#channel.id, error: error instanceof Error ? error.name : 'unknown' });
      this.#later();
    }).finally(() => {
      this.#driving = false;
      if (this.#again) { this.#again = false; this.#retryAt = 0; this.kick(); }
    });
  }

  // 이 연결에서 시작한 따라잡기 고리가 끝날 때(작업 표 쓰기·원장 트랜잭션의 COMMIT까지) 끝난다. 고리 끝에서 다시 돈 고리도 기다린다.
  // 닫힌 연결에서는 새 고리가 시작되지 않으므로(kick이 closed를 본다) 닫은 뒤 부르면 유한하다.
  async settled(): Promise<void> {
    let run: Promise<void>;
    do { run = this.#driveRun; await run; } while (run !== this.#driveRun);
  }

  // 다음 박자를 기다리지 않고 곧 다시 싣는다. 고리가 돌고 있으면 그 고리가 끝난 뒤 한 번 더 돈다(그 고리의 #later가 미룬 시각을 지운다).
  #resendSoon(): void {
    this.#delay = this.#deps.resendMinMs;
    this.#retryAt = 0;
    if (this.#driving) this.#again = true;
    else this.kick();
  }

  // 한 번에 하나만 보내고, 결과가 정해지면 다음 단계로 넘어간다. 정해지지 않으면 간격을 늘려 다음 박자로 미룬다.
  async #drive(): Promise<void> {
    const { log, now } = this.#deps;
    this.#beat = new Set<string>();
    for (let round = 0; round < 8 && !this.#channel.closed(); round++) {
      // 따라잡기의 판단도 원장 잠금 안에서 읽는다: 앞 프로세스나 닫힌 연결이 낸 원장 쓰기가 커밋 중이면 그 뒤의 원장으로 정한다.
      const view = await this.#locked(async (db, ledger) => {
        const jobs = ledger.state === 'recorded' ? await readLinkJobs(db, ledger.generation) : [];
        return jobs ? { ledger, jobs } : 'unreadable' as const;
      });
      if (view === 'unreadable') return this.#later();
      const { ledger, jobs } = view;
      this.#deps.counts.openJobs = jobs.filter(job => job.state === 'open').length;
      const plan = planStop(ledger, jobs, this.#channel.agreed(), this.#skipped, now(), this.#held(), this.#redeliverView());
      if (plan.kind === 'idle') { this.#delay = this.#deps.resendMinMs; return; }
      if (plan.kind === 'commit_release') {
        const step = await this.#commitRelease(plan.generation, plan.job);
        if (step === 'released') continue;
        // 표는 released인데 지금 감독이 그 확정을 모르고 실행 세대가 E-1이다: 이번 박자에 같은 job_id·본문으로 다시 싣는다.
        // 앞 연결에서 정한 재전달을 물려받지 않고 박자마다 이렇게 다시 판정한다(연결이 바뀌어도, 감독이 복원을 이미 마쳤어도 이어진다).
        if (step === 'not_applied' && !this.#conflictHere.has(plan.job.jobId) && this.#mayRedeliver(plan.job)) {
          this.#beat.add(plan.job.jobId);
          // 방금 같은 job_id로 물었다. 실을 때 앞 연결의 작업처럼 먼저 묻지 않는다(#run).
          this.#looked.add(plan.job.jobId);
          continue;
        }
        return this.#later();
      }
      if (plan.kind === 'check_prepare') {
        const asked = await this.#ask(plan.job, refOf(plan.job));
        if (asked.result === 'lost') return;
        if (asked.result === 'confirmed') continue;
        return this.#later();
      }
      const job = plan.job ?? await this.#create(ledger.state === 'recorded' ? ledger.generation : 0, plan);
      if (!job) return this.#later();
      const result = await this.#run(job);
      if (result === 'lost') return;
      if (result === 'confirmed') { this.#delay = this.#deps.resendMinMs; continue; }
      if (result === 'moved') continue;
      // conflict: 표와 지금 감독이 어긋난다. 표를 따라 바로 다시 계획하지 않고 다음 박자에 지금 감독에게 다시 묻는다(#commitRelease·held).
      if (result === 'conflict' || result === 'unreadable') return this.#later();
      log('olive_link_job_unsettled', { connection: this.#channel.id, action: job.action, status: result });
      const catchUp = ledger.state === 'recorded' && ledger.phase === 'release_prepared' && (job.action === 'stop_prepare' || job.action === 'stop_commit');
      if (result === 'unknown' && catchUp) { this.#skipped.add(job.jobId); continue; }
      // 풀기 준비가 거절됐으면 감독이 그 세대의 정지를 모를 수 있다. 다음 차례에는 정지 따라잡기부터 다시 한다.
      if (result === 'unknown' && job.action === 'release_prepare') this.#skipped.clear();
      return this.#later();
    }
  }

  #later(): void {
    this.#retryAt = this.#deps.now() + this.#delay;
    this.#delay = Math.min(this.#deps.resendMaxMs, this.#delay * 2);
  }

  async #create(generation: number, plan: Extract<StopPlan, { kind: 'send' }>): Promise<LinkJob | undefined> {
    await insertLinkJob(this.#deps.db, { action: plan.action, stopGeneration: generation, attempt: plan.attempt,
      executionGeneration: plan.executionGeneration, createdBy: LINK_ACTOR }, this.#deps.now());
    const jobs = await readLinkJobs(this.#deps.db, generation);
    return jobs ? findJob(jobs, plan.action, plan.attempt) : undefined;
  }

  async #run(job: LinkJob): Promise<JobResult> {
    const ref = refOf(job);
    const sentBefore = job.lastExpiresAt !== null;
    if (!this.#looked.has(job.jobId)) {
      this.#looked.add(job.jobId);
      // 앞 연결이나 앞 프로세스에서 실은 작업이다. 다시 붙은 뒤에는 같은 job_id로 먼저 묻는다(v2 "작업 ID와 조회").
      if (sentBefore) {
        const asked = await this.#lookup(job, ref);
        if (asked !== 'unknown') return asked;
      }
    }
    const issuedAt = this.#deps.now();
    // 싣기 전에 봉투 시한을 적는다. 새 풀기 시도는 앞 시도의 이 시각(+ 시계 허용폭)이 지난 뒤에만 열린다. 시한은 올리기만 하므로
    // 아래 확인에서 싣지 않게 되어도 해가 없다.
    await this.#deps.db.query("UPDATE front_link_jobs SET last_expires_at = $2 WHERE job_id = $1 AND state = 'open' AND (last_expires_at IS NULL OR last_expires_at < $2)",
      [job.jobId, issuedAt + LINK_ENVELOPE_TTL_MS]);
    const sending = await this.#sendIfDue(job, ref, issuedAt);
    if (sending === 'moved' || sending === 'unreadable' || sending === 'lost') return sending;
    if (sentBefore) this.#deps.counts.resends++;
    const reply = await sending.reply;
    if (reply === 'lost') return 'lost';
    if (reply !== null) return (await this.#settle(job, reply)).result;
    // 바로 답이 없다: 감독의 거절(답 없음)·유실·죽은 연결 중 하나다. 같은 job_id로 묻는다.
    const result = await this.#lookup(job, ref);
    if (result === 'unknown' && job.action === 'release_commit') await this.#checkPrepare(job);
    return result;
  }

  // 싣기 직전의 마지막 확인. 관리 명령과 같은 원장 잠금 안에서 원장과 작업 표를 다시 읽고, 지금도 이 작업이 보낼 차례일 때만 싣는다.
  // 재전달(확정된 release_commit)은 상한을 이 자리에서 집행한다: 마지막 DB 대기 뒤 연결·잠금 기한을 다시 보고, 전송 포트가 실제로 제출한
  // 송신만 같은 동기 구간에서 센다. 거부된 송신(닫힌 연결)은 세지 않고, 제출한 송신은 그 뒤 COMMIT이나 감독의 답을 잃어도 센다.
  // 앞 연결에서 실은 작업의 조회 답을 기다리는 사이 olive-stop on이 새 세대를 확정했으면 옛 풀기를 싣지 않는다(moved, 새 세대부터).
  // 함정: 잠금을 쥔 채 싣는다. 확인 뒤 잠금을 풀고 실으면, 그 틈에 확정된 새 정지가 성공을 돌려준 뒤에 옛 풀기가 감독에 간다.
  // 싣기는 기다리지 않는 쓰기라 잠금을 오래 쥐지 않는다. 답은 트랜잭션 밖에서 기다린다.
  async #sendIfDue(job: LinkJob, ref: Job, issuedAt: number): Promise<'moved' | 'unreadable' | 'lost' | { reply: Promise<Reply> }> {
    const decide = async (db: Pick<Database, 'query'>, ledger: StopLedgerState, live: () => boolean) => {
      if (ledger.state === 'unreadable') return 'unreadable' as const;
      const jobs = ledger.state === 'recorded' ? await readLinkJobs(db, ledger.generation) : [];
      if (!jobs) return 'unreadable' as const;
      const plan = planStop(ledger, jobs, this.#channel.agreed(), this.#skipped, this.#deps.now(), this.#held(), this.#redeliverView());
      if (plan.kind !== 'send' || plan.job?.jobId !== job.jobId) {
        this.#deps.log('olive_link_send_moved', { connection: this.#channel.id, action: job.action });
        return 'moved' as const;
      }
      if (!live()) return 'unreadable' as const;
      if (this.#channel.closed()) return 'lost' as const;
      const redelivery = job.state === 'confirmed';
      if (redelivery && !this.#mayRedeliver(job)) { this.#beat.delete(job.jobId); return 'moved' as const; }
      const reply = this.#channel.request(job.action, stepBody(job), ref, issuedAt);
      if (reply === null) return 'lost' as const;
      if (redelivery) this.#countRedelivery(job);
      return { reply };
    };
    return this.#locked(decide);
  }

  // 원장 표 잠금(SHARE ROW EXCLUSIVE, 원장 쓰기와 같은 모드라 서로 충돌한다)을 쥔 트랜잭션에서 원장을 새로 읽고 fn을 부른다. fn이 보내는
  // 것은 잠금을 쥔 채 나간다. 잠금은 트랜잭션이 끝날 때 놓는다.
  // 시한: 풀 획득(실행 조립의 connectionTimeoutMillis), 잠금 대기(lock_timeout), 그리고 트랜잭션 전체의 총시한(#bounded)이다. 넘거나 DB가
  // 실패하면 unreadable이고, 부른 쪽은 답하지 않고 보류한다(감독은 시한 뒤 다시 묻는다). fn은 싣기 직전 live()를 본다: 기한 뒤에 돌아온
  // 읽기는 아무것도 싣지 않는다. 원장 쓰기 쪽은 잠금 안에서 감독 응답을 기다리지 않으므로 같은 소켓의 응답을 기다리는 순환이 생기지 않는다.
  async #locked<T>(fn: (db: Pick<Database, 'query'>, ledger: Exclude<StopLedgerState, { state: 'unreadable' }>, live: () => boolean) => Promise<T>): Promise<T | 'unreadable'> {
    try {
      const result = await this.#bounded((deadline, live) => this.#deps.store.atomic(async s => fn(s.db, await lockStopLedger(s), live), deadline));
      return result === EXPIRED ? 'unreadable' : result;
    } catch (error) {
      if (!(error instanceof StopLedgerUnreadable)) {
        this.#deps.log('olive_link_ledger_lock_failed', { connection: this.#channel.id, error: error instanceof Error ? error.name : 'unknown' });
      }
      return 'unreadable';
    }
  }

  // 원장 표 잠금을 쥐는 트랜잭션 하나에 총시한을 둔다. 서버 쪽: 트랜잭션 안 SET LOCAL transaction_timeout·idle_in_transaction_session_timeout
  // (PostgreSQL 어댑터, 운영 DB는 PostgreSQL 18이라 둘 다 받는다). 봇 쪽: 같은 단조 시계 기한에 그 DB 연결을 버리고(discard), 여기서는
  // 트랜잭션의 끝을 더 기다리지 않는다. 서버가 문장을 끝냈는데 결과가 봇에 늦게 오는 동안 서버는 다음 명령을 기다리며 잠금을 쥐므로,
  // 문장 시한(statement_timeout)과 잠금 대기 시한(lock_timeout)만으로는 보유 시간의 상한이 없다.
  // PGlite 시험 어댑터는 연결이 하나라 서버 설정이 없다: 봇 쪽 기한(여기와 Store.atomic의 질의마다 확인)만 적용된다.
  async #bounded<T>(work: (deadline: TransactionDeadline, live: () => boolean) => Promise<T>): Promise<T | typeof EXPIRED> {
    const holdMs = this.#deps.lockHoldMs ?? LINK_LOCK_HOLD_MS;
    const deadline: TransactionDeadline = { expiresAt: this.#clock() + holdMs, now: this.#clock, discard: true };
    let expired = false;
    const live = () => !expired && this.#clock() < deadline.expiresAt;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<typeof EXPIRED>(resolve => { timer = setTimeout(() => { expired = true; resolve(EXPIRED); }, holdMs); });
    const running = work(deadline, live);
    // 기한 뒤에 끝난 트랜잭션의 실패를 받을 곳이 없다.
    running.catch(() => {});
    try {
      // 버림 타이머(Postgres.transaction)와 질의마다의 기한 확인도 같은 기한을 따로 잰다. 그쪽이 먼저 끝나면 트랜잭션이 기한 오류로
      // 이 타이머보다 먼저 실패한다. 그 실패도 총시한 만료로 센다: 어느 타이머가 이겼느냐에 따라 기록이 lock_failed로 갈리지 않게.
      const result = await Promise.race([running, late]).catch((error: unknown): typeof EXPIRED => {
        if (error instanceof DeadlineExceeded) return EXPIRED;
        throw error;
      });
      if (result === EXPIRED) this.#deps.log('olive_link_ledger_lock_expired', { connection: this.#channel.id, hold_ms: holdMs });
      return result;
    } finally { clearTimeout(timer); }
  }

  // 감독이 이 풀기 확정을 답 없이 거절했고(같은 연결의 조회에는 답이 왔다) 그 작업을 모른다. 이 시도의 풀기 준비를 감독도 아는지 같은
  // job_id로 묻는다. 현관은 준비를 prepared로 확정했는데 감독이 모른다고 하면, 감독이 풀기 준비 전 사본으로 복구됐을 수 있다: 그러면 같은
  // 확정은 매번 generation_mismatch로 거절되고, 열린 시도가 있어 관리자 off도 새 시도를 열지 않는다.
  // 함정: 감독은 장부를 읽지 못하거나 조회 처리기가 던져도 unknown으로 답하고, 거절 사유는 선로에 오지 않는다. 그래서 unknown은 "준비 결과를
  // 다시 확인하지 못함"일 뿐이고 일시 실패면 같은 시도가 그대로 풀린다. 연달아 PREPARE_UNCONFIRMED_AFTER번일 때만, 같은 확정당 한 번
  // olive_link_release_prepare_unconfirmed를 적는다. 감독이 준비를 확정으로 답하거나 물음에 답이 없으면(시한·끊김) 연속이 끊겨 다시 센다:
  // 기록은 "연달아 보낸 물음이 모두 unknown"이라는 뜻이라, 사이에 낀 무응답을 unknown으로 셈하지 않는다. 이미 적은 확정은 다시 적지 않는다.
  // 감독의 답은 #settle로 대조해 준비 결과의 쌍이 어긋나면 충돌로 막는다(held). 사본 복구인지는 관리자가 감독 쪽에서 확인한다.
  // 링크는 스스로 새 시도를 열지 않는다(D-230).
  async #checkPrepare(commit: LinkJob): Promise<void> {
    const counts = this.#deps.counts;
    const before = counts.prepareUnconfirmed;
    // 기록 뒤에도 묻기는 계속한다: 감독이 준비를 다시 읽게 되면 그 답(#settle)이 표와 다른 쌍을 잡아 그 세대로 확정을 싣지 않게 한다.
    const jobs = await readLinkJobs(this.#deps.db, commit.stopGeneration);
    const prepare = jobs ? findJob(jobs, 'release_prepare', commit.attempt) : undefined;
    if (!prepare || prepare.outcome !== 'prepared') return;
    const asked = await this.#ask(prepare, refOf(prepare));
    // 함정: 공유 상태는 기다린 뒤에 읽고, 누가 갱신하는지는 연결로 가른다. 연결은 하나만 열려 있고 그 따라잡기는 이 조회를 한 번에 하나만
    // 돌리므로, 열린 연결의 결과는 지금 작업의 표본이라 늘 반영한다: 먼저 시작한 닫힌 연결의 결과가 그 사이 공유 값을 바꿨다고 버리면 지금
    // 작업의 유효한 unknown을 잃어 경보가 한 표본 늦는다. 닫힌 연결의 결과는 답이 아니라 무응답(lost: 조회 시한·끊김)일 때만, 그리고
    // 기다리는 사이 아무도 공유 값을 바꾸지 않았을 때만 반영한다: 지금 연결이 적은 기록(다른 확정, 같은 확정의 새 횟수)을 옛 결과로
    // 덮으면 최신 경보 기록이 지워져 같은 경보가 다시 난다.
    const latest = counts.prepareUnconfirmed;
    if (this.#channel.closed() && (asked.result !== 'lost' || latest !== before)) return;
    const seen = latest?.commit === commit.jobId ? latest : { commit: commit.jobId, misses: 0, logged: false };
    counts.prepareUnconfirmed = { ...seen, misses: asked.result === 'unknown' ? seen.misses + 1 : 0 };
    if (seen.logged || counts.prepareUnconfirmed.misses < PREPARE_UNCONFIRMED_AFTER) return;
    counts.prepareUnconfirmed.logged = true;
    this.#deps.log('olive_link_release_prepare_unconfirmed', { connection: this.#channel.id, generation: commit.stopGeneration, attempt: commit.attempt,
      execution_generation: commit.executionGeneration, misses: counts.prepareUnconfirmed.misses });
  }

  // 같은 job_id·action·request_digest의 job_lookup. 시한 안에 답이 없으면 링크가 연결을 닫으므로 lost다.
  async #lookup(job: LinkJob, ref: Job): Promise<JobResult> {
    return (await this.#ask(job, ref)).result;
  }

  async #ask(job: LinkJob, ref: Job): Promise<Settled> {
    const reply = await (this.#channel.request('job_lookup', { ...ref }, ref) ?? 'lost');
    if (reply === null || reply === 'lost') return { result: 'lost', outcome: null };
    return this.#settle(job, reply);
  }

  // 감독의 job_status를 작업 표에 적는다. 확정이면 작업 표에 실제로 남은 결과 이름을 돌려준다(부른 쪽이 표를 다시 읽지 않아도 되게).
  // 함정: 이 답을 기다리는 사이 다른 연결이 같은 작업을 먼저 확정했을 수 있다(감독이 사본으로 돌아가 같은 job_id를 refused로 확정한 경우 등).
  // 그때 UPDATE는 0행이고, 답의 결과를 그대로 넘기면 끊긴 연결의 늦은 released가 표의 refused를 지나 원장을 푼다. 그래서 RETURNING으로 받은
  // 행만 믿고, 0행이면 저장된 행을 읽어 같은 작업·같은 결과일 때만 확정으로 본다. 다르면 conflict, 읽지 못하면 unreadable이다.
  async #settle(job: LinkJob, reply: Record<string, unknown>): Promise<Settled> {
    const status = reply.status as { state: string; result?: { outcome: string; execution_generation?: number } };
    if (status.state !== 'confirmed' || !status.result) return { result: status.state === 'pending' ? 'pending' : 'unknown', outcome: null };
    const { outcome } = status.result;
    const prepared = job.action === 'release_prepare' && outcome === 'prepared' ? status.result.execution_generation ?? null : null;
    const now = this.#deps.now();
    const written = await this.#deps.db.query<{ outcome: string }>("UPDATE front_link_jobs SET state = 'confirmed', outcome = $2, prepared_execution_generation = $3, settled_at = $4"
      + " WHERE job_id = $1 AND state = 'open' RETURNING outcome", [job.jobId, outcome, prepared, now]);
    const mine = written.rows.length === 1 ? written.rows[0]!.outcome : null;
    if (mine !== null) {
      this.#deps.counts.lastConfirmedAt = now;
      this.#deps.log('olive_link_job_confirmed', { connection: this.#channel.id, action: job.action, outcome: mine });
      return this.#confirmed(job, mine);
    }
    const stored = await this.#storedOutcome(job);
    if (stored === undefined) {
      this.#deps.log('olive_link_job_unreadable', { connection: this.#channel.id, action: job.action });
      return { result: 'unreadable', outcome: null };
    }
    if (stored === null || stored.outcome !== outcome || stored.prepared !== prepared) {
      if (job.action === 'release_prepare') this.#held().add(job.jobId);
      if (job.action === 'release_commit') { this.#refusedHere.delete(job.jobId); this.#beat.delete(job.jobId); this.#conflictHere.add(job.jobId); }
      const key = `${job.jobId}:${outcome}:${prepared ?? ''}`;
      if (!this.#conflictsLogged.has(key)) {
        this.#conflictsLogged.add(key);
        this.#deps.log('olive_link_job_conflict', { connection: this.#channel.id, action: job.action, outcome, stored: stored?.outcome ?? null,
          ...(job.action === 'release_prepare' ? { execution_generation: prepared, stored_execution_generation: stored?.prepared ?? null } : {}) });
      }
      return { result: 'conflict', outcome: null };
    }
    return this.#confirmed(job, stored.outcome);
  }

  // 이 연결의 감독이 표와 같은 결과로 확정해 준 작업. 원장 올림의 근거(#releasedHere)·저장된 refused의 근거(#refusedHere)와 준비 충돌의
  // 풀림(held)은 여기서만 생긴다.
  // 함정: 감독의 답을 받고 작업 표 쓰기가 돌아오는 사이 연결이 바뀔 수 있다. 링크 전체의 막힘은 지금 연결일 때만 푼다: 닫힌 연결의 늦은
  // 반환이 지금 감독이 방금 잡은 충돌을 지우면 다음 박자가 어긋난 실행 세대로 확정을 싣는다.
  #confirmed(job: LinkJob, outcome: string): Settled {
    if (job.action === 'release_commit' && outcome === 'released') { this.#releasedHere.add(job.jobId); this.#beat.delete(job.jobId); }
    if (!this.#channel.closed()) {
      if (job.action === 'release_prepare') { this.#held().delete(job.jobId); this.#preparedHere.add(job.jobId); }
      if (job.action === 'release_commit') this.#conflictHere.delete(job.jobId);
      if (job.action === 'release_commit' && outcome === 'refused') this.#refusedHere.add(job.jobId);
    }
    return { result: 'confirmed', outcome };
  }

  #held(): Set<string> {
    return this.#deps.counts.prepareConflicts ??= new Set<string>();
  }

  #redeliverView(): Redeliver {
    return { commits: this.#beat, prepared: this.#preparedHere };
  }

  // 원장이 release_prepared이고 지금 시도의 release_commit이 이것일 때, 원장대로 답하기 전에 지금 감독에 그 결과를 물어야 하는가.
  // 열림·released는 늘 묻는다(released는 #commitRelease가 이 연결의 확인으로만 원장에 적는다). 저장된 refused는 이 연결의 감독이 같은
  // refused를 답했을 때만 그대로 쓴다: 감독이 그 작업을 released로 적용했다면 같은 세대의 정지 답이 풀린 감독을 다시 정지시킨다.
  #mustAsk(commit: LinkJob): boolean {
    return commit.state === 'open' || commit.outcome === 'released' || !this.#refusedHere.has(commit.jobId);
  }

  // 지금 감독이 그 release_commit을 모른다(unknown)고 답한 뒤 실행 세대를 묻는다. 그 확정이 올릴 값(E)의 바로 앞(E-1)일 때만 적용되지
  // 않았다(not_applied). 감독은 풀기 확정을 적용할 때만 실행 세대를 E-1에서 E로 올리고 그 올림과 작업 기록이 한 트랜잭션이다.
  // 함정: 실행 세대는 job_lookup 뒤에 묻는다. 그 사이 감독이 적용하면 E를 보고 보류하는 쪽으로 틀린다(앞에 물으면 옛 정지를 준다).
  async #applied(commit: LinkJob): Promise<'not_applied' | 'release_applied_unrecorded' | 'release_unsettled'> {
    const epoch = await this.#channel.executionGeneration();
    const raises = commit.executionGeneration;
    if (raises !== null && epoch === raises - 1) return 'not_applied';
    return raises !== null && epoch !== null && epoch >= raises ? 'release_applied_unrecorded' : 'release_unsettled';
  }

  // 상한 안이면 true. 다 썼으면 한 번 적고 false다(#drive가 재전달을 정하기 전에 본다).
  #mayRedeliver(commit: LinkJob): boolean {
    const counts = this.#deps.counts.redeliveries ??= new Map<string, number>();
    const sent = counts.get(commit.jobId) ?? 0;
    if (sent < RELEASE_REDELIVER_LIMIT) return true;
    if (sent === RELEASE_REDELIVER_LIMIT) {
      counts.set(commit.jobId, sent + 1);
      this.#deps.log('olive_link_release_redeliver_exhausted', { connection: this.#channel.id, generation: commit.stopGeneration, attempt: commit.attempt,
        redeliveries: RELEASE_REDELIVER_LIMIT });
    }
    return false;
  }

  // 원장 잠금 안에서 전송 포트가 제출한 바로 그 동기 구간에 부른다(#sendIfDue). 상한 확인(#mayRedeliver)은 제출 전에 한다.
  #countRedelivery(job: LinkJob): void {
    const counts = this.#deps.counts.redeliveries ??= new Map<string, number>();
    const sent = (counts.get(job.jobId) ?? 0) + 1;
    counts.set(job.jobId, sent);
    this.#deps.log('olive_link_release_redelivered', { connection: this.#channel.id, generation: job.stopGeneration, attempt: job.attempt, redeliveries: sent });
    if (sent >= RELEASE_REDELIVER_LIMIT) this.#beat.delete(job.jobId);
  }

  // 작업 표에 저장된 이 작업의 확정 결과와 준비 결과의 실행 세대. 같은 job_id·동작·request_digest의 확정 행이 아니면 null, 읽지 못하면 undefined다.
  async #storedOutcome(job: LinkJob): Promise<{ outcome: string; prepared: number | null } | null | undefined> {
    try {
      const rows = (await this.#deps.db.query<Record<string, unknown>>('SELECT action, request_digest, state, outcome,'
        + ' prepared_execution_generation::text AS prepared_execution_generation FROM front_link_jobs WHERE job_id = $1', [job.jobId])).rows;
      if (!Array.isArray(rows) || rows.length > 1) return undefined;
      const row = rows[0];
      if (!row || row.action !== job.action || row.request_digest !== job.requestDigest || row.state !== 'confirmed') return null;
      if (typeof row.outcome !== 'string') return null;
      const prepared = row.prepared_execution_generation;
      if (prepared === null || prepared === undefined) return { outcome: row.outcome, prepared: null };
      if (typeof prepared !== 'string' || !/^[1-9][0-9]{0,15}$/.test(prepared) || !Number.isSafeInteger(Number(prepared))) return undefined;
      return { outcome: row.outcome, prepared: Number(prepared) };
    } catch {
      return undefined;
    }
  }

  // 원장을 released로 올리는 유일한 자리다. 불변식: 지금 연결에서 지금 감독이 그 release_commit을 released로 확정해 준 것을 이 연결이
  // 직접 받았을 때만 올린다(#releasedHere). job_id 하나가 정지 세대·시도·실행 세대를 묶는다(같은 job_id면 같은 request_digest).
  // 작업 표의 released는 어느 연결이 적었든 확인할 거리일 뿐이다: 감독이 사본으로 돌아가 같은 작업을 refused로 확정해도, 끊긴 연결이 받은
  // 늦은 released가 표에 먼저 남을 수 있다. 그래서 이 연결에서 아직 받지 못했으면 같은 job_id로 먼저 묻고, 원장 잠금 안에서 모두 참일 때만
  // 적는다: 연결이 열려 있음, 이 연결이 받은 확인, 표의 지금 시도가 그 작업·released, 준비 결과의 실행 세대가 그 확정의 실행 세대와 같음.
  // 아니면 원장은 release_prepared 그대로이고 접수는 닫혀 있다. 감독이 거절한 뒤 새 시도는 관리자가 연다(D-230).
  // 그 사이 새 정지가 왔으면 stale이고 적지 않는다(정지가 이긴다).
  // not_applied: 물음에 지금 감독이 unknown이고 실행 세대가 E-1이었다(그 확정이 적용되지 않음). 부른 쪽이 재전달을 정한다.
  async #commitRelease(generation: number, commit: LinkJob): Promise<'released' | 'not_applied' | 'withheld'> {
    // 묻기는 근거를 모으는 일일 뿐이다. 판정은 아래 잠금 안의 #confirmedHere 하나가 한다.
    if (!this.#releasedHere.has(commit.jobId) && !this.#channel.closed()) {
      const asked = await this.#ask(commit, refOf(commit));
      if (asked.result === 'unknown' && (await this.#applied(commit)) === 'not_applied') {
        this.#deps.log('olive_link_release_unrecorded', { connection: this.#channel.id, reason: 'not_applied_here' });
        return 'not_applied';
      }
    }
    // 잠금 안의 기다림(트랜잭션 시작, LOCK TABLE, 원장 SELECT, #confirmedHere의 작업 표 SELECT, INSERT, 커밋) 중 어디서든 연결이 바뀔 수
    // 있다. 그래서 INSERT를 내는 동기 구간과 INSERT 직후에 연결을 다시 본다(live). 커밋을 기다리는 사이 붙은 새 연결의 권위 답은 같은 표
    // 잠금을 기다리므로(#locked) 이 쓰기가 커밋되면 그 원장으로, 되돌려지면 앞 원장으로 답한다. 이 프로세스가 죽어도 DB가 순서를 지킨다.
    const bounded = await this.#bounded((deadline, live) => commitRelease(this.#deps.store, generation, LINK_ACTOR,
      s => this.#confirmedHere(s, generation, commit.jobId), () => live() && !this.#channel.closed(), deadline));
    // 기한 뒤의 결과는 기다리지 않는다. 그 쓰기가 늦게 커밋됐으면 다음 박자가 원장에서 읽는다.
    if (bounded === EXPIRED) return 'withheld';
    const step = bounded;
    if (step.outcome === 'withheld') {
      this.#deps.log('olive_link_release_unrecorded', { connection: this.#channel.id, reason: this.#channel.closed() ? 'connection_closed' : 'not_confirmed_here' });
      return 'withheld';
    }
    this.#deps.log('olive_link_released', { connection: this.#channel.id, generation, outcome: step.outcome });
    return 'released';
  }

  // 원장 잠금 안(같은 트랜잭션)에서 부른다. #commitRelease의 불변식.
  async #confirmedHere(s: Store, generation: number, jobId: string): Promise<boolean> {
    if (this.#channel.closed() || !this.#releasedHere.has(jobId)) return false;
    const jobs = await readLinkJobs(s.db, generation);
    if (!jobs) return false;
    const attempt = lastReleaseAttempt(jobs);
    const commit = findJob(jobs, 'release_commit', attempt);
    const prepare = findJob(jobs, 'release_prepare', attempt);
    return commit?.jobId === jobId && commit.outcome === 'released' && prepare?.outcome === 'prepared'
      && prepare.preparedExecutionGeneration === commit.executionGeneration;
  }

  // 감독의 stop_record_lookup. 링크가 검증을 마친 물음을 받기 줄 밖에서 넘긴다(받기 줄은 다음 봉투를 받는다). 받은 때부터
  // STOP_RECORD_REPLY_MS가 이 물음의 절대 기한이고, 그 뒤에는 답하지 않는다(감독이 이미 그 요청 ID를 지웠다).
  // 결과를 모르는 release_commit이 있으면 답하기 전에 그 결과를 같은 job_id로 확정한다(v2 "재전달과 재대조"). 감독이 그 작업을 모르고(unknown)
  // 실행 세대가 그 확정의 바로 앞 값일 때만 적용되지 않은 것으로 보고 원장대로 답한다(#reconcile). 재대조는 연결마다 하나만 돈다.
  // 판단과 답은 원장 잠금을 쥔 한 트랜잭션에서 한다(#locked): 재대조가 필요 없을 때의 답은 그 판단을 내린 이 원장 읽기로 만들고, 잠금을
  // 쥔 채 보낸다. 원장을 다시 읽어 답하면, 첫 읽기가 실패하고 다음 읽기가 풀기 준비를 보았을 때 열린 release_commit을 묻지 않고 정지 중으로
  // 답한다(이미 풀린 감독이 같은 세대를 다시 정지로 적는다). 잠금을 얻지 못하면(시한·DB 실패) 답하지 않는다.
  // 동시에 여러 물음이 돌 수 있다. 원장 순서와 송신 순서는 표 잠금이 정하고, 답은 물음마다 자기 요청 ID로 나간다.
  // receivedAt: 링크가 완성된 틀을 받기 줄에 올린 때(이 모듈의 기한 시계와 같은 단조 시계). 줄에서 기다린 시간과 검증에
  // 쓴 시간도 감독의 25초 안에서 흐르므로 기한은 그 시각부터 잰다. 돌려주는 약속은 이 물음의 답·보류·취소가 정해지고 그 판정을 낸 원장
  // 트랜잭션이 COMMIT까지 끝날 때 끝난다: 재대조로 넘어간 물음도 그때까지 링크의 받기 상한과 멈출 때의 기다림에 남는다.
  async stopRecordLookup(requestId: string, receivedAt = this.#clock()): Promise<void> {
    let done!: () => void;
    const finished = new Promise<void>(resolve => { done = resolve; });
    const ask: Ask = { id: requestId, expiresAt: receivedAt + (this.#deps.replyMs ?? STOP_RECORD_REPLY_MS), target: null, done };
    if (this.#clock() >= ask.expiresAt) return this.#withhold('reply_expired');
    const step = await this.#locked((db, ledger, live) => this.#decide(db, ledger, [ask], live, null));
    if (step === 'answered') return;
    if (step === 'unreadable') return this.#withhold('ledger_unreadable');
    if (step === 'jobs_unreadable') return this.#withhold(step);
    ask.target = step;
    this.#asks.push(ask);
    if (!this.#reconciling) {
      this.#reconciling = true;
      void this.#reconcile(step).catch(error => {
        this.#deps.log('olive_link_stop_failed', { connection: this.#channel.id, error: error instanceof Error ? error.name : 'unknown' });
      });
    }
    await finished;
  }

  // 원장 잠금 안에서 부른다. 지금 원장의 풀기 준비에 먼저 대조할 release_commit이 있으면 그 대상(세대·시도·작업)을 돌려주고, 없으면 이 원장
  // 읽기로 asks에 답한다. ask.done()은 부르지 않는다: 답을 보낸 뒤에도 이 트랜잭션은 COMMIT까지 원장 잠금을 쥐므로, 부른 쪽이 트랜잭션이
  // 끝난 뒤에 부른다(그 전에 끝내면 링크의 멈춤 기다림이 잠금을 쥔 트랜잭션을 놓친다).
  // reconciled: 방금 대조를 마친 대상. 지금 원장의 대상이 그것과 세대·마지막 시도·작업 ID까지 같을 때만 그 대조를
  // 근거로 답한다. 하나라도 다르면(새 정지 세대, 관리자 재시도로 바뀐 시도) 그 대조는 다른 작업의 것이라 새 대상으로 다시 대조한다.
  async #decide(db: Pick<Database, 'query'>, ledger: Exclude<StopLedgerState, { state: 'unreadable' }>, asks: readonly Ask[], live: () => boolean,
    reconciled: Target | null): Promise<'answered' | 'jobs_unreadable' | Target> {
    if (ledger.state === 'recorded' && ledger.phase === 'release_prepared') {
      const jobs = await readLinkJobs(db, ledger.generation);
      if (!jobs) return 'jobs_unreadable';
      const attempt = lastReleaseAttempt(jobs);
      const commit = findJob(jobs, 'release_commit', attempt);
      const same = reconciled !== null && reconciled.generation === ledger.generation && reconciled.attempt === attempt
        && reconciled.commit.jobId === commit?.jobId;
      if (commit && !same && this.#mustAsk(commit)) return { commit, generation: ledger.generation, attempt };
    }
    // 마지막 DB 대기 뒤의 동기 구간에서 잠금 기한·물음 기한·연결을 보고 싣는다.
    for (const ask of asks) {
      if (!live()) this.#withhold('lock_expired');
      else if (this.#clock() >= ask.expiresAt) this.#withhold('reply_expired');
      else {
        // 정지 준비 중이면 답하지 않는다. 감독은 모름으로 닫힌 채 다시 묻는다(D-76).
        const answer = stopRecordReply(ask.id, authorityRead(ledger));
        if (answer === null) this.#withhold('stop_prepared');
        else this.#channel.answer('stop_record', answer);
      }
    }
    return 'answered';
  }

  #withhold(reason: string): void {
    this.#deps.log('olive_link_stop_record_withheld', { connection: this.#channel.id, reason });
  }

  // 감독의 unknown만으로는 그 확정이 적용되지 않았음을 알 수 없다: 감독은 장부를 읽지 못해도 unknown으로 답한다. 그래서 같은 연결로
  // 실행 세대를 묻고(#applied), E-1일 때만 원장대로(풀기 준비 = 정지 중) 답하고 곧 다시 박자를 돌린다: 정지 기록을 묻는 감독은 복원
  // 1단계에서 정지 세대를 몰라 그 효과를 받지 못하므로, 답을 미루면 서로 기다린다. 표가 released면 그 박자가 같은 판정으로 같은 job_id를
  // 다시 싣는다(#drive). 표가 refused면 다시 싣지 않는다(D-230: 거절된 풀기의 재시도는 관리자 off뿐이다). E 이상(적용됐는데 기록을 읽지
  // 못함), 그 밖의 값, 답 없음(시간 초과·끊김), pending은 답하지 않는다: 풀린 감독에 옛 정지를 주면 같은 세대를 다시 정지로 적는다.
  // 실행 세대의 답은 이 판정에만 쓰고 현관의 실행 세대로 받지 않는다.
  // 대조를 마치면 답하기 직전에 원장 잠금 안에서 대상을 다시 본다(#decide). 기다리는 사이 대상이 바뀌었으면 남은 물음을 새 대상의 대조로 넘긴다.
  // 보류는 그 대상으로 합류한(또는 넘어온) 물음에만 한다. 대조하는 사이 다른 대상(새 세대, 관리자 재시도로 바뀐 시도)을 원장 잠금 안에서
  // 본 물음은 옛 작업이 pending이라는 이유로 버리지 않고 자기 대상으로 대조한다: 그 대상은 지금 감독이 바로 답할 수 있다.
  // 한 대상의 대조가 예외로 끝나면(작업 표 쓰기의 문장·잠금 시한 등) 그 대상의 물음만 보류로 끝낸다. 다른 대상의 물음은 그 대상의 실패와
  // 무관하고 각자 기한이 남았으므로 같은 고리에서 자기 대상으로 계속 대조한다.
  // 함정: #reconciling은 이 함수의 finally에서 내린다. 남은 물음을 본 마지막 검사와 같은 동기 구간이라, 그 뒤에 온 물음은 새 재대조를 띄운다.
  async #reconcile(first: Target): Promise<void> {
    try {
      let target = first;
      for (;;) {
        const settled = await this.#settleTarget(target).catch(error => {
          this.#deps.log('olive_link_stop_record_withheld', { connection: this.#channel.id, reason: 'reconcile_failed',
            error: error instanceof Error ? error.name : 'unknown' });
          return 'withheld' as const;
        });
        let next: Target | null;
        if (settled === 'withheld') {
          const mine = this.#asks.filter(ask => sameTarget(ask.target, target));
          this.#asks = this.#asks.filter(ask => !mine.includes(ask));
          for (const ask of mine) ask.done();
          next = this.#asks[0]?.target ?? null;
          if (next === null) return;
        } else {
          next = await this.#answerAsks(target);
          if (next === null) {
            if (settled === 'not_applied') this.#resendSoon();
            return;
          }
        }
        this.#deps.log('olive_link_stop_record_retarget', { connection: this.#channel.id, generation: next.generation, attempt: next.attempt });
        target = next;
      }
    } catch (error) {
      for (const ask of this.#asks.splice(0)) ask.done();
      throw error;
    } finally {
      this.#reconciling = false;
    }
  }

  // 대상 하나의 결과를 지금 감독에게 확정한다. withheld면 답하지 않는다(감독은 닫힌 채 같은 물음을 다시 한다).
  async #settleTarget({ commit, generation }: Target): Promise<'answerable' | 'not_applied' | 'withheld'> {
    let outcome = commit.outcome;
    let notApplied = false;
    // 표의 released도 이 연결에서 지금 감독에게 받은 것이 아니면 열린 작업처럼 같은 job_id로 묻는다(#commitRelease의 불변식).
    if (commit.state === 'open' || (commit.outcome === 'released' && !this.#releasedHere.has(commit.jobId)) || !this.#refusedHere.has(commit.jobId)
      && commit.outcome === 'refused') {
      const asked = await this.#ask(commit, refOf(commit));
      const result = asked.result;
      if (result === 'unknown') {
        const applied = await this.#applied(commit);
        if (applied !== 'not_applied') {
          this.#withhold(applied);
          return 'withheld';
        }
        notApplied = true;
        // 원장대로 답한다. 표에 다른 연결의 released가 있어도 지금 감독이 모르는 확정으로 원장을 올리지 않는다.
        outcome = null;
      } else if (result !== 'confirmed') {
        this.#withhold(result === 'conflict' ? 'job_conflict' : result === 'unreadable' ? 'jobs_unreadable' : 'release_unsettled');
        return 'withheld';
      } else {
        // 조회로 확인하고 작업 표에 실제로 남은 결과(#settle)를 그대로 원장 쓰기까지 넘긴다. 작업 표를 다시 읽다 실패해 "결과 없음"으로 보면,
        // 감독은 이미 풀렸는데 원장을 적지 않고 같은 세대의 정지로 답한다.
        outcome = asked.outcome;
      }
    }
    if (outcome === 'released' && (await this.#commitRelease(generation, commit)) !== 'released') return 'withheld';
    this.#deps.log('olive_link_stop_record_reconciled', { connection: this.#channel.id, outcome: notApplied ? 'not_applied' : outcome });
    return notApplied ? 'not_applied' : 'answerable';
  }

  // 대조를 마친 대상으로 남은 물음에 답한다(비울 때까지, 답하는 사이 들어온 물음도). 답은 원장 잠금 안에서 새로 읽은 원장으로, 잠금을
  // 쥔 채 보낸다. 그 원장의 대상이 target과 다르면 답하지 않고 새 대상을 돌려준다(물음은 남긴다).
  // 답 트랜잭션이 실패하면(시한·DB 실패) 그 트랜잭션이 판정하려고 떼어 낸 물음만 보류로 끝낸다. 그 트랜잭션을 기다리는 사이 합류한 물음은
  // 그 실패와 무관하고 자기 기한이 남았으므로, 합류할 때 본 자기 대상으로 다시 대조한다(그 대상을 돌려준다).
  async #answerAsks(target: Target): Promise<Target | null> {
    while (this.#asks.length > 0) {
      const asks = this.#asks.splice(0);
      const step = await this.#locked((db, ledger, live) => this.#decide(db, ledger, asks, live, target));
      if (step === 'answered') {
        for (const ask of asks) ask.done();
        continue;
      }
      if (step === 'unreadable' || step === 'jobs_unreadable') {
        this.#withhold(step === 'unreadable' ? 'ledger_unreadable' : step);
        for (const ask of asks) ask.done();
        return this.#asks[0]?.target ?? null;
      }
      // 잠금 안에서 본 지금 원장의 대상으로 넘긴다. 그 대상의 보류는 이 물음들에도 적용된다.
      for (const ask of asks) ask.target = step;
      this.#asks.unshift(...asks);
      return step;
    }
    return null;
  }
}
