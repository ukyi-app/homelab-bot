// 현관 링크의 정지 묶음 작업 표(migrations/032_front_link_jobs.sql)의 읽기·쓰기와, 관리 진입점과 링크가 함께 쓰는 판정.
// 관리 진입점(admin.ts)이 가져오므로 TLS·연결 코드를 가져오지 않는다.
import { randomUUID } from 'node:crypto';
import type { Database } from './database.js';
import { digestOf } from './olive-control-canonical.js';
import { CLOCK_SKEW_MS, MESSAGE_TTL_MS } from './olive-control-limits.js';
import type { StopLedgerState } from './stop-ledger.js';

export const LINK_STEPS = Object.freeze(['stop_prepare', 'stop_commit', 'release_prepare', 'release_commit'] as const);
export type LinkStep = typeof LINK_STEPS[number];
export type LinkJobCreator = 'cli' | 'olive_link';
// 감독이 확정한 결과 이름. 동작마다 받을 수 있는 이름은 032의 CHECK와 같다.
const OUTCOMES: Readonly<Record<LinkStep, readonly string[]>> = Object.freeze({
  stop_prepare: ['prepared'], stop_commit: ['stopped'], release_prepare: ['prepared', 'refused'], release_commit: ['released', 'refused'],
});
// 효과 봉투의 수명. 작업 행의 last_expires_at은 실은 봉투의 발급 시각에 이 값을 더한 것이다.
export const LINK_ENVELOPE_TTL_MS = MESSAGE_TTL_MS;

export interface LinkJob {
  jobId: string;
  action: LinkStep;
  stopGeneration: number;
  attempt: number;
  executionGeneration: number | null;
  requestDigest: string;
  state: 'open' | 'confirmed';
  outcome: string | null;
  preparedExecutionGeneration: number | null;
  lastExpiresAt: number | null;
  createdBy: LinkJobCreator;
}

// 효과 본문. 재전달은 같은 본문이라 같은 request_digest다.
export function stepBody(job: Pick<LinkJob, 'jobId' | 'action' | 'stopGeneration' | 'executionGeneration'>): Record<string, unknown> {
  return job.action === 'release_commit'
    ? { job_id: job.jobId, stop_generation: job.stopGeneration, execution_generation: job.executionGeneration }
    : { job_id: job.jobId, stop_generation: job.stopGeneration };
}

const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const BIGINT = /^(0|[1-9][0-9]{0,15})$/;
const bigint = (value: unknown, min: number): number | null | undefined => {
  if (value === null) return null;
  if (typeof value !== 'string' || !BIGINT.test(value)) return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= min ? n : undefined;
};

// 꼴이 틀린 행이 하나라도 있으면 표 전체를 읽지 못한 것으로 본다(모르는 행을 건너뛰고 판단하지 않는다).
function jobOf(row: unknown): LinkJob | undefined {
  if (typeof row !== 'object' || row === null) return undefined;
  const r = row as Record<string, unknown>;
  const action = r.action as LinkStep;
  if (typeof r.job_id !== 'string' || !UUID4.test(r.job_id) || !(LINK_STEPS as readonly unknown[]).includes(action)) return undefined;
  const stopGeneration = bigint(r.stop_generation, 1);
  const attempt = bigint(r.attempt, 1);
  const executionGeneration = bigint(r.execution_generation, 2);
  const prepared = bigint(r.prepared_execution_generation, 2);
  const lastExpiresAt = bigint(r.last_expires_at, 0);
  if (typeof stopGeneration !== 'number' || typeof attempt !== 'number' || executionGeneration === undefined || prepared === undefined
    || lastExpiresAt === undefined) return undefined;
  if (typeof r.request_digest !== 'string' || !DIGEST.test(r.request_digest)) return undefined;
  if (r.state !== 'open' && r.state !== 'confirmed') return undefined;
  if (r.created_by !== 'cli' && r.created_by !== 'olive_link') return undefined;
  const outcome = r.outcome === null ? null : typeof r.outcome === 'string' && OUTCOMES[action].includes(r.outcome) ? r.outcome : undefined;
  if (outcome === undefined || (outcome === null) !== (r.state === 'open')) return undefined;
  if ((action === 'release_commit') !== (executionGeneration !== null)) return undefined;
  return { jobId: r.job_id, action, stopGeneration, attempt, executionGeneration, requestDigest: r.request_digest, state: r.state, outcome,
    preparedExecutionGeneration: prepared, lastExpiresAt, createdBy: r.created_by };
}

const SELECT = 'SELECT job_id, action, stop_generation::text AS stop_generation, attempt::text AS attempt, execution_generation::text AS execution_generation,'
  + ' request_digest, state, outcome, prepared_execution_generation::text AS prepared_execution_generation, last_expires_at::text AS last_expires_at,'
  + ' created_by FROM front_link_jobs';

// 정지 세대 하나의 작업 행. 질의 실패나 꼴이 틀린 행이면 null(읽지 못함)이다.
export async function readLinkJobs(db: Pick<Database, 'query'>, stopGeneration: number): Promise<LinkJob[] | null> {
  try {
    const rows = (await db.query<Record<string, unknown>>(`${SELECT} WHERE stop_generation = $1 ORDER BY attempt, action`, [stopGeneration])).rows;
    if (!Array.isArray(rows)) return null;
    const jobs = rows.map(jobOf);
    return jobs.every((job): job is LinkJob => job !== undefined) ? jobs : null;
  } catch {
    return null;
  }
}

export const findJob = (jobs: readonly LinkJob[], action: LinkStep, attempt = 1) => jobs.find(j => j.action === action && j.attempt === attempt);
// 이 세대에서 연 풀기 시도의 가장 큰 번호. 없으면 0.
export const lastReleaseAttempt = (jobs: readonly LinkJob[]) =>
  Math.max(0, ...jobs.filter(j => j.action === 'release_prepare' || j.action === 'release_commit').map(j => j.attempt));

// 새 작업 행. 같은 (세대, 단계, 시도)가 이미 있으면 쓰지 않는다(두 쓰는 쪽이 겹쳐도 하나). 부른 쪽은 다시 읽어 실제 행을 쓴다.
export async function insertLinkJob(db: Pick<Database, 'query'>, spec: { action: LinkStep; stopGeneration: number; attempt: number;
  executionGeneration: number | null; createdBy: LinkJobCreator }, now: number, jobId: string = randomUUID()): Promise<void> {
  const requestDigest = digestOf(stepBody({ jobId, ...spec }));
  await db.query('INSERT INTO front_link_jobs(job_id,action,stop_generation,attempt,execution_generation,request_digest,state,created_by,created_at)'
    + " VALUES ($1,$2,$3,$4,$5,$6,'open',$7,$8) ON CONFLICT DO NOTHING",
    [jobId, spec.action, spec.stopGeneration, spec.attempt, spec.executionGeneration, requestDigest, spec.createdBy, now]);
}

// 풀기 시도를 새로 열 수 있으면 그 번호, 아니면 null. 관리자 결정 전(풀기 refused 뒤 다시 시도는 누가 여는가)의 추천안이다:
// 관리자가 olive-stop off를 다시 낼 때(opener cli)만 연다. 링크도 매번 이 함수를 묻고, 답이 다르게 정해지면 이 함수만 바꾼다.
// 앞 시도가 refused로 끝났고 그 시도의 행이 모두 확정이며 실은 봉투가 모두 시한을 지났을 때만 연다(v2 "같은 세대 쌍의 별개 풀기 시도").
// 시한은 감독의 시계로 판정되고, 감독은 발급 시각이 자기 시계보다 허용폭(CLOCK_SKEW_MS)까지 앞선 봉투도 받는다. 그래서 현관 시계가 그만큼
// 앞서 있을 수 있다고 보고, 시한에 허용폭을 더한 시각부터 연다(그 전에는 감독 시계로 앞 봉투가 아직 유효할 수 있다).
export function releaseAttemptToOpen(jobs: readonly LinkJob[], opener: LinkJobCreator, now: number): number | null {
  if (opener !== 'cli') return null;
  const last = lastReleaseAttempt(jobs);
  if (last === 0) return 1;
  const rows = jobs.filter(j => (j.action === 'release_prepare' || j.action === 'release_commit') && j.attempt === last);
  const refused = rows.some(j => j.outcome === 'refused');
  const settled = rows.every(j => j.state === 'confirmed');
  const expired = rows.every(j => j.lastExpiresAt === null || j.lastExpiresAt + CLOCK_SKEW_MS <= now);
  return refused && settled && expired ? last + 1 : null;
}

// 관리 보고의 link 칸(켜짐일 때만). 원장 마지막 행과 작업 표만으로 정한다: 관리 프로세스는 연결 상태를 모른다.
export type LinkView = { step: LinkStep | null; status: 'confirmed' | 'pending' | 'refused' | null };
export function linkView(ledger: Exclude<StopLedgerState, { state: 'unreadable' }>, jobs: readonly LinkJob[]): LinkView {
  if (ledger.state === 'absent') return { step: null, status: null };
  const confirmed = (job: LinkJob | undefined) => job?.state === 'confirmed' ? 'confirmed' as const : 'pending' as const;
  if (ledger.phase === 'stop_prepared') return { step: 'stop_prepare', status: confirmed(findJob(jobs, 'stop_prepare')) };
  if (ledger.phase === 'stopped') return { step: 'stop_commit', status: confirmed(findJob(jobs, 'stop_commit')) };
  if (ledger.phase === 'released') {
    const released = jobs.some(j => j.action === 'release_commit' && j.outcome === 'released');
    return { step: 'release_commit', status: released ? 'confirmed' : 'pending' };
  }
  const attempt = lastReleaseAttempt(jobs);
  const commit = findJob(jobs, 'release_commit', attempt);
  const job = commit ?? findJob(jobs, 'release_prepare', attempt);
  const status = job?.outcome === 'refused' ? 'refused' : job?.state === 'confirmed' ? 'confirmed' : 'pending';
  return { step: commit ? 'release_commit' : 'release_prepare', status };
}
