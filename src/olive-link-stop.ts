// 현관 링크의 정지 효과 따라잡기(연결 하나에 하나). 정지 원장의 마지막 행만 따라가 감독에 정지·풀기 효과를 한 번에 하나씩 보낸다.
// 보내기 전에 작업 행(front_link_jobs, 고정 job_id)을 적고, 결과는 감독의 job_status로만 확정한다. 시간 초과는 효과가 없었다는 뜻이 아니라서
// 같은 job_id의 job_lookup으로 묻는다. 그 조회에도 답이 없으면 링크가 연결을 닫는다(반쯤 열린 연결 감지를 겸한다).
// 원장에 쓰는 것은 하나다: 지금 연결에서 지금 감독이 그 release_commit을 released로 확정해 준 것을 이 연결이 받은 뒤에만 released를 적는다
// (#commitRelease, 현관 접수는 그 뒤에 열린다).
// 함정: 받은 봉투는 연결의 받기 줄 하나에서 차례로 처리된다. 감독의 답(job_status)도 그 줄로 오므로, 이 모듈의 기다림은 모두 받기 줄 밖에서
// 돈다. stop_record_lookup 처리(줄 안)가 재대조의 답을 기다리면 그 답이 줄 뒤에 막혀 늘 시간 초과다(교착).
import type { Database } from './database.js';
import { findJob, insertLinkJob, LINK_ENVELOPE_TTL_MS, lastReleaseAttempt, readLinkJobs, releaseAttemptToOpen, stepBody } from './front-link-jobs.js';
import type { LinkJob, LinkStep } from './front-link-jobs.js';
import type { Log } from './log.js';
import type { Job } from './olive-control.js';
import { stopRecordReply } from './olive-control-stop.js';
import { authorityRead, commitRelease, lockStopLedger, readStopLedger, StopLedgerUnreadable, stopRecordAnswer } from './stop-ledger.js';
import type { StopLedgerState } from './stop-ledger.js';
import type { Store } from './store.js';

// 원장 행과 작업 행의 행위자 이름(031 actor 꼴, 032 created_by 목록과 같다).
export const LINK_ACTOR = 'olive_link';
// 풀기 준비 조회가 연달아 이만큼 unknown이어야 olive_link_release_prepare_unconfirmed를 적는다(#checkPrepare).
export const PREPARE_UNCONFIRMED_AFTER = 2;
// 표는 released인데 지금 감독에 적용되지 않은 release_commit을 같은 job_id·본문으로 다시 싣는 상한(링크 하나에서 작업마다, #redeliver).
// 넘으면 olive_link_release_redeliver_exhausted를 한 번 적고 더 싣지 않는다(접수는 닫힌 채 관리자가 본다).
export const RELEASE_REDELIVER_LIMIT = 3;

export type StopPlan =
  | { kind: 'idle'; why: string }
  | { kind: 'send'; action: LinkStep; attempt: number; executionGeneration: number | null; job: LinkJob | undefined }
  | { kind: 'commit_release'; generation: number; job: LinkJob }
  | { kind: 'check_prepare'; job: LinkJob };

// 다시 실을 release_commit(commits)과 이 연결에서 지금 감독이 표와 같은 쌍으로 확인한 release_prepare(prepared). planStop의 redeliver.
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
// redeliver: 표는 released인데 이 연결의 감독에 적용되지 않았다고 확인한 release_commit(#reconcile). 새 시도가 아니라 같은 job_id·본문의
// 재전달이다(D-230 밖). 그 시도의 준비를 이 연결에서 같은 쌍으로 확인한 뒤에만 싣는다.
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
// job_lookup의 시한이 지나면 링크가 그 연결을 닫는다.
export interface StopChannel {
  readonly id: number;
  closed(): boolean;
  agreed(): boolean;
  request(action: LinkStep | 'job_lookup', body: Record<string, unknown>, job: Job, issuedAt?: number): Promise<Record<string, unknown> | null | 'lost'>;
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
  // 준비 결과가 감독의 답과 어긋난 release_prepare의 job_id(planStop의 held). 링크에 하나라 새 연결도 그 감독이 같은 쌍을 답할 때까지 막힌다.
  prepareConflicts?: Set<string>;
  // 확정 결과가 감독의 답과 어긋난 release_commit의 job_id. 표가 refused여도 여기 있으면 stop_record_lookup마다 지금 감독에 다시 묻는다.
  commitConflicts?: Set<string>;
  // 두 막힘은 지금 연결이 받은 일치 답으로만 풀린다(#confirmed). 닫힌 연결의 늦은 쓰기 반환은 풀지 못한다.
  // release_commit마다 같은 job_id로 다시 실은 횟수(#redeliver). 연결이 바뀌어도 이어 센다.
  redeliveries?: Map<string, number>;
  // 진행 중인 원장 released 쓰기(#commitRelease). 새 연결의 권위 답과 따라잡기는 이것이 끝난 뒤의 원장으로 한다(#afterWrites).
  releaseWrites?: Set<Promise<unknown>>;
}

export interface StopFollowerDeps {
  db: Pick<Database, 'query'>;
  // 원장에 released를 적는 데 쓴다(트랜잭션). 없으면 released를 받아도 적지 못하고 기다린다.
  store?: Store;
  log: Log;
  now: () => number;
  resendMinMs: number;
  resendMaxMs: number;
  counts: StopCounts;
}

// moved: 싣기 직전에 다시 읽은 원장·작업 표에서 이 작업이 더는 보낼 차례가 아니다(새 정지 등). unreadable: 그 확인이나 작업 표에 저장된
// 결과 읽기를 하지 못했다. conflict: 이미 확정된 작업 행의 결과가 감독의 이번 답과 다르다(표가 이긴다).
type JobResult = 'confirmed' | 'pending' | 'unknown' | 'lost' | 'moved' | 'unreadable' | 'conflict';
type Settled = { result: JobResult; outcome: string | null };
type Reply = Record<string, unknown> | null | 'lost';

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
  #asks: string[] = [];
  // 이 연결에서 감독이 released로 확정해 준 release_commit의 job_id(#settle만 채운다). 원장 올림의 근거는 이것뿐이다(#commitRelease).
  readonly #releasedHere = new Set<string>();
  // 이 연결에서 이미 적은 olive_link_job_conflict(작업·답). 같은 충돌을 박자마다 다시 적지 않는다.
  readonly #conflictsLogged = new Set<string>();
  // 이 연결에서 지금 감독이 표와 같은 쌍으로 확인한 release_prepare(#confirmed)와, 이 연결의 감독에 다시 실을 release_commit(#reconcile).
  readonly #preparedHere = new Set<string>();
  readonly #redeliver = new Set<string>();

  constructor(deps: StopFollowerDeps, channel: StopChannel) {
    this.#deps = deps;
    this.#channel = channel;
    this.#delay = deps.resendMinMs;
  }

  // 인사 직후와 박자마다 부른다. 이미 돌고 있거나 다시 보낼 때가 아니면 아무것도 하지 않는다. 받기 줄 밖에서 돈다.
  kick(): void {
    if (this.#driving || this.#channel.closed() || this.#deps.now() < this.#retryAt) return;
    this.#driving = true;
    void this.#drive().catch(error => {
      this.#deps.log('olive_link_stop_failed', { connection: this.#channel.id, error: error instanceof Error ? error.name : 'unknown' });
      this.#later();
    }).finally(() => {
      this.#driving = false;
      if (this.#again) { this.#again = false; this.#retryAt = 0; this.kick(); }
    });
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
    const { db, log, now } = this.#deps;
    for (let round = 0; round < 8 && !this.#channel.closed(); round++) {
      await this.#afterWrites();
      const ledger = await readStopLedger(db);
      if (ledger.state === 'unreadable') return this.#later();
      const jobs = ledger.state === 'recorded' ? await readLinkJobs(db, ledger.generation) : [];
      if (!jobs) return this.#later();
      this.#deps.counts.openJobs = jobs.filter(job => job.state === 'open').length;
      const plan = planStop(ledger, jobs, this.#channel.agreed(), this.#skipped, now(), this.#held(), this.#redeliverView());
      if (plan.kind === 'idle') { this.#delay = this.#deps.resendMinMs; return; }
      if (plan.kind === 'commit_release') {
        if (!(await this.#commitRelease(plan.generation, plan.job))) return this.#later();
        continue;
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
    if (sending === 'moved' || sending === 'unreadable') return sending;
    if (sentBefore) this.#deps.counts.resends++;
    if (job.state === 'confirmed') this.#countRedelivery(job);
    const reply = await sending.reply;
    if (reply === 'lost') return 'lost';
    if (reply !== null) return (await this.#settle(job, reply)).result;
    // 바로 답이 없다: 감독의 거절(답 없음)·유실·죽은 연결 중 하나다. 같은 job_id로 묻는다.
    const result = await this.#lookup(job, ref);
    if (result === 'unknown' && job.action === 'release_commit') await this.#checkPrepare(job);
    return result;
  }

  // 싣기 직전의 마지막 확인. 관리 명령과 같은 원장 잠금 안에서 원장과 작업 표를 다시 읽고, 지금도 이 작업이 보낼 차례일 때만 싣는다.
  // 앞 연결에서 실은 작업의 조회 답을 기다리는 사이 olive-stop on이 새 세대를 확정했으면 옛 풀기를 싣지 않는다(moved, 새 세대부터).
  // 함정: 잠금을 쥔 채 싣는다. 확인 뒤 잠금을 풀고 실으면, 그 틈에 확정된 새 정지가 성공을 돌려준 뒤에 옛 풀기가 감독에 간다.
  // 싣기는 기다리지 않는 쓰기라 잠금을 오래 쥐지 않는다. 답은 트랜잭션 밖에서 기다린다.
  async #sendIfDue(job: LinkJob, ref: Job, issuedAt: number): Promise<'moved' | 'unreadable' | { reply: Promise<Reply> }> {
    const decide = async (db: Pick<Database, 'query'>, ledger: StopLedgerState) => {
      if (ledger.state === 'unreadable') return 'unreadable' as const;
      const jobs = ledger.state === 'recorded' ? await readLinkJobs(db, ledger.generation) : [];
      if (!jobs) return 'unreadable' as const;
      const plan = planStop(ledger, jobs, this.#channel.agreed(), this.#skipped, this.#deps.now(), this.#held(), this.#redeliverView());
      if (plan.kind !== 'send' || plan.job?.jobId !== job.jobId) {
        this.#deps.log('olive_link_send_moved', { connection: this.#channel.id, action: job.action });
        return 'moved' as const;
      }
      return { reply: this.#channel.request(job.action, stepBody(job), ref, issuedAt) };
    };
    const store = this.#deps.store;
    if (!store) return decide(this.#deps.db, await readStopLedger(this.#deps.db));
    try {
      return await store.atomic(async s => decide(s.db, await lockStopLedger(s)));
    } catch (error) {
      if (error instanceof StopLedgerUnreadable) return 'unreadable';
      throw error;
    }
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
    const seen = counts.prepareUnconfirmed?.commit === commit.jobId ? counts.prepareUnconfirmed : { commit: commit.jobId, misses: 0, logged: false };
    // 기록 뒤에도 묻기는 계속한다: 감독이 준비를 다시 읽게 되면 그 답(#settle)이 표와 다른 쌍을 잡아 그 세대로 확정을 싣지 않게 한다.
    const jobs = await readLinkJobs(this.#deps.db, commit.stopGeneration);
    const prepare = jobs ? findJob(jobs, 'release_prepare', commit.attempt) : undefined;
    if (!prepare || prepare.outcome !== 'prepared') return;
    const asked = await this.#ask(prepare, refOf(prepare));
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
    const reply = await this.#channel.request('job_lookup', { ...ref }, ref);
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
      if (job.action === 'release_commit') { this.#commitConflicts().add(job.jobId); this.#redeliver.delete(job.jobId); }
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

  // 이 연결의 감독이 표와 같은 결과로 확정해 준 작업. 원장 올림의 근거(#releasedHere)와 충돌의 풀림(held·commitConflicts)은 여기서만 바뀐다.
  // 함정: 감독의 답을 받고 작업 표 쓰기가 돌아오는 사이 연결이 바뀔 수 있다. 링크 전체의 막힘은 지금 연결일 때만 푼다: 닫힌 연결의 늦은
  // 반환이 지금 감독이 방금 잡은 충돌을 지우면 다음 박자가 어긋난 실행 세대로 확정을 싣는다.
  #confirmed(job: LinkJob, outcome: string): Settled {
    if (job.action === 'release_commit' && outcome === 'released') { this.#releasedHere.add(job.jobId); this.#redeliver.delete(job.jobId); }
    if (!this.#channel.closed()) {
      if (job.action === 'release_prepare') { this.#held().delete(job.jobId); this.#preparedHere.add(job.jobId); }
      if (job.action === 'release_commit') this.#commitConflicts().delete(job.jobId);
    }
    return { result: 'confirmed', outcome };
  }

  #held(): Set<string> {
    return this.#deps.counts.prepareConflicts ??= new Set<string>();
  }

  #commitConflicts(): Set<string> {
    return this.#deps.counts.commitConflicts ??= new Set<string>();
  }

  #redeliverView(): Redeliver {
    return { commits: this.#redeliver, prepared: this.#preparedHere };
  }

  // 표는 released인데 이 연결의 감독이 그 확정을 모르고 실행 세대가 그 앞 값이다(#reconcile). 같은 job_id·본문으로 다시 싣게 표시한다.
  // 이 연결에서만 유효하다(새 연결의 감독은 다시 판정한다). 상한을 넘었으면 표시하지 않고 한 번 적는다.
  #markRedeliver(commit: LinkJob): void {
    const counts = this.#deps.counts.redeliveries ??= new Map<string, number>();
    const sent = counts.get(commit.jobId) ?? 0;
    if (sent >= RELEASE_REDELIVER_LIMIT) {
      if (sent === RELEASE_REDELIVER_LIMIT) {
        counts.set(commit.jobId, sent + 1);
        this.#deps.log('olive_link_release_redeliver_exhausted', { connection: this.#channel.id, generation: commit.stopGeneration, attempt: commit.attempt,
          redeliveries: RELEASE_REDELIVER_LIMIT });
      }
      return;
    }
    this.#redeliver.add(commit.jobId);
    // 방금 같은 job_id로 물었다. 실을 때 앞 연결의 작업처럼 먼저 묻지 않는다(#run).
    this.#looked.add(commit.jobId);
  }

  #countRedelivery(job: LinkJob): void {
    const counts = this.#deps.counts.redeliveries ??= new Map<string, number>();
    const sent = (counts.get(job.jobId) ?? 0) + 1;
    counts.set(job.jobId, sent);
    this.#deps.log('olive_link_release_redelivered', { connection: this.#channel.id, generation: job.stopGeneration, attempt: job.attempt, redeliveries: sent });
    if (sent >= RELEASE_REDELIVER_LIMIT) this.#redeliver.delete(job.jobId);
  }

  // 진행 중인 원장 released 쓰기가 모두 끝날 때까지 기다린다(성공·실패 무관). 원장을 읽어 감독에 답하거나 따라잡기를 정하기 전에 부른다.
  // 쓰기를 맡은 연결이 커밋을 기다리는 사이 닫히고 새 연결이 붙으면, 새 연결이 쓰기 전 원장으로 답한 직후 원장이 바뀔 수 있어서다.
  async #afterWrites(): Promise<void> {
    const writes = this.#deps.counts.releaseWrites;
    if (writes && writes.size > 0) await Promise.allSettled([...writes]);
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
  async #commitRelease(generation: number, commit: LinkJob): Promise<boolean> {
    const store = this.#deps.store;
    if (!store) { this.#deps.log('olive_link_release_unrecorded', { connection: this.#channel.id }); return false; }
    // 묻기는 근거를 모으는 일일 뿐이다. 판정은 아래 잠금 안의 #confirmedHere 하나가 한다.
    if (!this.#releasedHere.has(commit.jobId) && !this.#channel.closed()) await this.#ask(commit, refOf(commit));
    // 잠금 안의 기다림(트랜잭션 시작, LOCK TABLE, 원장 SELECT, #confirmedHere의 작업 표 SELECT, INSERT, 커밋) 중 어디서든 연결이 바뀔 수
    // 있다. 그래서 INSERT를 내는 동기 구간과 INSERT 직후에 연결을 다시 본다(live). 커밋을 기다리는 동안은 이 쓰기를 releaseWrites에 두어
    // 새 연결이 그 뒤에 답하게 한다(#afterWrites). 연결은 앞 연결이 닫힌 뒤에만 생기므로, live를 지난 쓰기는 늘 이 집합에 먼저 들어 있다.
    const write = commitRelease(store, generation, LINK_ACTOR, s => this.#confirmedHere(s, generation, commit.jobId), () => !this.#channel.closed());
    const writes = this.#deps.counts.releaseWrites ??= new Set<Promise<unknown>>();
    writes.add(write);
    let step: Awaited<typeof write>;
    try { step = await write; } finally { writes.delete(write); }
    if (step.outcome === 'withheld') {
      this.#deps.log('olive_link_release_unrecorded', { connection: this.#channel.id, reason: this.#channel.closed() ? 'connection_closed' : 'not_confirmed_here' });
      return false;
    }
    this.#deps.log('olive_link_released', { connection: this.#channel.id, generation, outcome: step.outcome });
    return true;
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

  // 감독의 stop_record_lookup(받기 줄 안에서 부른다). 결과를 모르는 release_commit이 있으면 답하기 전에 그 결과를 같은 job_id로 확정한다
  // (v2 "재전달과 재대조"). 감독이 그 작업을 모르고(unknown) 실행 세대가 그 확정의 바로 앞 값일 때만 적용되지 않은 것으로 보고 원장대로
  // 답한다(#reconcile).
  // 늘 이 모듈이 맡는다(답하거나 답하지 않는다). 재대조는 받기 줄 밖에서 연결마다 하나만 돈다.
  // 재대조가 필요 없을 때의 답은 그 판단을 내린 이 원장 읽기로 만든다. 원장을 다시 읽어 답하면, 첫 읽기가 실패하고 다음 읽기가 풀기
  // 준비를 보았을 때 열린 release_commit을 묻지 않고 정지 중으로 답한다(이미 풀린 감독이 같은 세대를 다시 정지로 적는다).
  // 표가 refused여도 지금 감독이 released로 답해 충돌로 보류한 작업(commitConflicts)은 충돌이 풀릴 때까지 매번 다시 묻는다. 표대로
  // stopped:true를 주면 이미 풀린 감독이 같은 세대를 다시 정지로 적는다.
  async stopRecordLookup(requestId: string): Promise<void> {
    await this.#afterWrites();
    const ledger = await readStopLedger(this.#deps.db);
    if (ledger.state === 'unreadable') return this.#withhold('ledger_unreadable');
    if (ledger.state === 'recorded' && ledger.phase === 'release_prepared') {
      const jobs = await readLinkJobs(this.#deps.db, ledger.generation);
      if (!jobs) return this.#withhold('jobs_unreadable');
      const commit = findJob(jobs, 'release_commit', lastReleaseAttempt(jobs));
      if (commit && (commit.state === 'open' || commit.outcome === 'released' || this.#commitConflicts().has(commit.jobId))) {
        this.#asks.push(requestId);
        if (!this.#reconciling) {
          this.#reconciling = true;
          void this.#reconcile(commit, ledger.generation).catch(error => {
            this.#deps.log('olive_link_stop_failed', { connection: this.#channel.id, error: error instanceof Error ? error.name : 'unknown' });
          });
        }
        return;
      }
    }
    // 정지 준비 중이면 답하지 않는다. 감독은 모름으로 닫힌 채 다시 묻는다(D-76).
    const answer = stopRecordReply(requestId, authorityRead(ledger));
    if (answer === null) return this.#withhold('stop_prepared');
    this.#channel.answer('stop_record', answer);
  }

  #withhold(reason: string): void {
    this.#deps.log('olive_link_stop_record_withheld', { connection: this.#channel.id, reason });
  }

  // 감독의 unknown만으로는 그 확정이 적용되지 않았음을 알 수 없다: 감독은 장부를 읽지 못해도 unknown으로 답한다. 그래서 같은 연결로
  // 실행 세대를 묻고, 그 확정이 올릴 값(E)의 바로 앞(E-1)일 때만 적용되지 않은 것으로 본다. 감독은 풀기 확정을 적용할 때만 실행 세대를
  // E-1에서 E로 올리고 그 올림과 작업 기록이 한 트랜잭션이라, E-1이면 그 확정은 적용되지 않았다. 그때는 원장대로(풀기 준비 = 정지 중)
  // 답하고 같은 job_id로 다시 싣는다: 정지 기록을 묻는 감독은 복원 1단계에서 정지 세대를 몰라 그 효과를 받지 못하므로, 답을 미루면 서로
  // 기다린다. E 이상(적용됐는데 기록을 읽지 못함), 그 밖의 값, 답 없음(시간 초과·끊김), pending은 답하지 않는다: 풀린 감독에 옛 정지를
  // 주면 같은 세대를 다시 정지로 적는다. 실행 세대의 답은 이 판정에만 쓰고 현관의 실행 세대로 받지 않는다.
  // 함정: 실행 세대는 job_lookup 뒤에 묻는다. 그 사이 감독이 적용하면 E를 보고 답하지 않는 쪽으로 틀린다(앞에 물으면 옛 정지를 준다).
  // 함정: #reconciling은 이 함수의 finally에서 내린다. 남은 물음을 본 마지막 검사와 같은 동기 구간이라, 그 뒤에 온 물음은 새 재대조를 띄운다.
  async #reconcile(commit: LinkJob, generation: number): Promise<void> {
    try {
      let outcome = commit.outcome;
      let notApplied = false;
      // 표의 released도 이 연결에서 지금 감독에게 받은 것이 아니면 열린 작업처럼 같은 job_id로 묻는다(#commitRelease의 불변식).
      if (commit.state === 'open' || (commit.outcome === 'released' && !this.#releasedHere.has(commit.jobId)) || this.#commitConflicts().has(commit.jobId)) {
        const asked = await this.#ask(commit, { job_id: commit.jobId, action: commit.action, request_digest: commit.requestDigest });
        const result = asked.result;
        if (result === 'unknown') {
          const epoch = await this.#channel.executionGeneration();
          const raises = commit.executionGeneration;
          if (raises === null || epoch !== raises - 1) {
            const reason = raises !== null && epoch !== null && epoch >= raises ? 'release_applied_unrecorded' : 'release_unsettled';
            this.#deps.log('olive_link_stop_record_withheld', { connection: this.#channel.id, reason });
            this.#asks = [];
            return;
          }
          notApplied = true;
          // 원장대로 답한다. 표에 다른 연결의 released가 있어도 지금 감독이 모르는 확정으로 원장을 올리지 않는다.
          // 표가 released면 열린 작업이 아니라 그대로는 다시 싣지 않으므로, 같은 job_id·본문의 재전달로 표시한다(#markRedeliver).
          if (commit.outcome === 'released') this.#markRedeliver(commit);
          outcome = null;
        } else if (result !== 'confirmed') {
          // 답하지 않는다. 감독은 닫힌 채 같은 물음을 다시 한다.
          const reason = result === 'conflict' ? 'job_conflict' : result === 'unreadable' ? 'jobs_unreadable' : 'release_unsettled';
          this.#deps.log('olive_link_stop_record_withheld', { connection: this.#channel.id, reason });
          this.#asks = [];
          return;
        }
        // 조회로 확인하고 작업 표에 실제로 남은 결과(#settle)를 그대로 원장 쓰기까지 넘긴다. 작업 표를 다시 읽다 실패해 "결과 없음"으로 보면,
        // 감독은 이미 풀렸는데 원장을 적지 않고 같은 세대의 정지로 답한다.
        outcome = asked.outcome;
      }
      if (outcome === 'released' && !(await this.#commitRelease(generation, commit))) { this.#asks = []; return; }
      this.#deps.log('olive_link_stop_record_reconciled', { connection: this.#channel.id, outcome: notApplied ? 'not_applied' : outcome });
      // 답하는 사이 들어온 물음도 이 고리에서 답한다(비울 때까지).
      await this.#afterWrites();
      for (let ask = this.#asks.shift(); ask !== undefined; ask = this.#asks.shift()) {
        const answer = await stopRecordAnswer(ask, this.#deps.db);
        if (answer) this.#channel.answer('stop_record', answer);
        else this.#deps.log('olive_link_stop_record_withheld', { connection: this.#channel.id, reason: 'ledger' });
      }
      if (notApplied) this.#resendSoon();
    } catch (error) {
      this.#asks = [];
      throw error;
    } finally {
      this.#reconciling = false;
    }
  }
}
