// 감독의 출력 효과(답 글·확인 카드·게시·진행)를 받아 적고 감독의 job_lookup에 답하는 현관 장부(migrations/034_front_output_jobs.sql).
// 링크(olive-link.ts)가 검증을 지난 효과와 job_lookup을 받기 줄 안에서 부른다: 같은 연결에서 뒤에 온 job_lookup이 앞 효과의 기록 뒤에 읽힌다.
// 받기는 행을 적고 적힌 상태를 돌려줄 뿐이다. 감독에 내용을 묻거나(candidate_fetch) Discord에 보내지 않는다. 그래서 받은 답 글은 보내는
// 쪽이 생길 때까지 open(감독에는 pending)에 머문다.
// 글·조각·입력 원문은 다루지 않는다(D-236): 표에는 digest·ID·상태만 있고, 이 모듈은 outbox·enqueue·게시자를 쓰지 않는다.
import type { Database } from './database.js';
import { inputById, inputWithdrawn } from './front-input-jobs.js';
import type { InputJob } from './front-input-jobs.js';
import type { Log } from './log.js';
import type { JobStatus } from './olive-control-common.js';
import type { Job } from './olive-control.js';
import { parseApprovalCardRequest } from './olive-control-outputs.js';
import type { ApprovalCardRequest } from './olive-control-outputs.js';

type Db = Pick<Database, 'query' | 'transaction'>;

export const OUTPUT_ACTIONS = ['reply_candidate', 'approval_card_request', 'publication_candidate', 'progress_update'] as const;
export type OutputAction = typeof OUTPUT_ACTIONS[number];
// 게시 후보를 열어 두는 시간. 지나면 못 만든 까닭을 관리자에게 말하고 끝낸다. GitHub의 한도는 한 시간 안에 풀리므로 그보다 길게 둔다.
export const PUBLICATION_WINDOW_MS = 2 * 3_600_000;
// 열린 리뷰 행의 lease_until. 변경 게시기는 후보의 종류를 모르고 이 시각이 지난 행만 고르므로, 지나지 않는 값으로 리뷰 행을 비켜 가게 한다.
// 리뷰 게시기의 선점은 039의 front_reviews에 있다.
export const REVIEW_HELD_UNTIL = Number.MAX_SAFE_INTEGER;
// 034의 page_count·page_index CHECK와 같은 값(시험이 대조한다). 넘는 답 글은 쪽 행을 쓰기 전에 refused로 확정한다.
export const MAX_REPLY_PAGES = 32;
// 입력 하나에 한 번에 열려 있을 수 있는 기한 안의 답 글 수. 넘는 후보는 받자마자 refused다. 모델이 한 말에 답을 거듭 내도 발송 줄이 끝없이 늘지 않게 둔다.
// 함정: 모든 입력을 합해 세면 밀린 다른 말의 답이나 안내가 이 말의 답을 거절하게 한다. 기한이 지난 열린 행은 보낼 수 없어 세지 않는다(정리되기 전까지 자리를 차지하지 않게).
// 올리브의 지시대로면 한 입력의 글은 맡긴 일마다의 시작 알림과 결과, 실패 안내를 모두 합해도 이보다 적다.
export const MAX_OPEN_REPLIES = 16;

// 거절의 감사 낱말(034 refusal). 선로의 확정 결과에는 싣지 않는다.
export const REFUSALS = ['unknown_input', 'input_refused', 'input_withdrawn', 'input_expired', 'open_limit', 'out_of_scope'] as const;
// erase_target: 지울 말을 고르지 못한 카드다. 위의 표는 답 글의 지표가 까닭의 라벨로 쓰므로 거기에 넣지 않는다.
type Refusal = typeof REFUSALS[number] | 'erase_target';
type Plan = { state: 'open'; deadline: number } | { state: 'confirmed'; outcome: 'refused' | 'not_posted'; refusal: Refusal; deadline: number | null }
  | { state: 'confirmed'; outcome: 'shown'; refusal: null; deadline: null };
// 받은 효과 하나의 결과. 지표·기록의 라벨로만 쓴다.
const RECEIVED = ['open', 'refused', 'not_posted', 'repeat', 'conflict'] as const;
type Received = typeof RECEIVED[number] | 'shown';

interface OutputRow { jobId: string; action: OutputAction; requestDigest: string; state: 'open' | 'confirmed'; outcome: string | null; prNumber: number | null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const OUTCOMES: Readonly<Record<OutputAction, readonly string[]>> = {
  reply_candidate: ['posted', 'refused'], approval_card_request: ['shown', 'refused'], publication_candidate: ['posted', 'not_posted'], progress_update: ['refused'],
};
const isOutputAction = (value: unknown): value is OutputAction => typeof value === 'string' && (OUTPUT_ACTIONS as readonly string[]).includes(value);

// 꼴이 틀린 행은 읽지 못한 것으로 본다(던진다). 모르는 행으로 답을 지어내지 않는다.
function rowOf(row: Record<string, unknown>): OutputRow {
  const { job_id: jobId, action, request_digest: requestDigest, state, outcome, pr_number: prNumber } = row;
  if (typeof jobId !== 'string' || !UUID.test(jobId) || !isOutputAction(action) || typeof requestDigest !== 'string' || !DIGEST.test(requestDigest)
    || (state !== 'open' && state !== 'confirmed') || (state === 'open') !== (outcome === null)
    || (outcome !== null && (typeof outcome !== 'string' || !OUTCOMES[action].includes(outcome)))
    || (prNumber !== null) !== (action === 'publication_candidate' && outcome === 'posted') || (prNumber !== null && !Number.isSafeInteger(prNumber))) throw new Error('output_row_malformed');
  return { jobId, action, requestDigest, state, outcome: outcome as string | null, prNumber: prNumber as number | null };
}
async function readRow(db: Pick<Database, 'query'>, jobId: string): Promise<OutputRow | undefined> {
  const rows = (await db.query<Record<string, unknown>>('SELECT job_id, action, request_digest, state, outcome, pr_number FROM front_output_jobs WHERE job_id = $1', [jobId])).rows;
  return rows.length ? rowOf(rows[0]!) : undefined;
}
const statusOf = (row: OutputRow): JobStatus =>
  row.state === 'open' ? { state: 'pending' } : { state: 'confirmed', result: { outcome: row.outcome, ...(row.prNumber === null ? {} : { pr_number: row.prNumber }) } };
const sameJob = (row: OutputRow, job: Job): boolean => row.action === job.action && row.requestDigest === job.request_digest;
const UNKNOWN: JobStatus = { state: 'unknown' };

// 지우기 확인을 부탁한 카드를 어떻게 할지. repeat: 같은 부탁의 확인 글이 이미 있어 더 쓰지 않는다. refused: 지우기 확인이 아니거나(out_of_scope) 지울 말을 고르지 못했다.
export type ErasePlan = { kind: 'ask'; input: InputJob; target: InputJob; shownIds: string[] } | { kind: 'repeat' } | { kind: 'refused'; refusal: 'out_of_scope' | 'erase_target' };
// eraseAsks: 확인 카드를 받아 지우기 확인 글을 내는 쪽(front-erase-asks.ts). 없으면 카드를 받자마자 거절한다. plan은 읽기만 하고, write는 출력 행 뒤에 같은 트랜잭션에서 부른다.
// publish와 review: 변경 후보와 PR 리뷰 후보를 열어 각각의 게시기(front-publication.ts, front-review.ts)에 맡긴다. 없으면 받자마자 not_posted로 확정한다.
// noticeLimit: 시작 글을 본 관리자에게 상한으로 거절한 답을 알린다. 거절을 적은 트랜잭션 안에서 부른다.
export interface FrontRepliesPorts { db: Db; now: () => number; log: Log; publish?: boolean; review?: boolean;
  noticeLimit?: (tx: Database, job: { jobId: string; inputJobId: string }) => Promise<void>;
  eraseAsks?: { plan(tx: Database, body: ApprovalCardRequest): Promise<ErasePlan>; write(tx: Database, cardJobId: string, plan: ErasePlan & { kind: 'ask' }): Promise<void> } }

export class FrontReplies {
  readonly #counts = new Map<string, number>();
  readonly #refusals = new Map<string, number>();
  readonly #lookups = { found: 0, unknown: 0 };

  constructor(private readonly ports: FrontRepliesPorts) {}

  // 검증을 지난 출력 효과 하나를 적고 그 작업의 상태를 돌려준다. 행이 커밋된 뒤에만 돌아온다. 읽기·쓰기 실패는 던진다(링크는 답하지 않고,
  // 감독은 같은 job_id로 다시 보낸다).
  async receive(job: Job, body: Readonly<Record<string, unknown>>): Promise<JobStatus> {
    if (!isOutputAction(job.action)) throw new Error('output_action');
    const action = job.action;
    const { status, result, refusal } = await this.ports.db.transaction(async tx => {
      const existing = await readRow(tx, job.job_id);
      // 같은 작업의 재전달이면 적힌 상태 그대로, 같은 job_id의 다른 본문이면 적용하지 않고 모름이다.
      if (existing) return sameJob(existing, job) ? { status: statusOf(existing), result: 'repeat' as const } : { status: UNKNOWN, result: 'conflict' as const };
      const now = this.ports.now();
      const review = action === 'publication_candidate' && this.ports.review === true && body.kind === 'pull_request_review';
      const publish = review || (action === 'publication_candidate' && this.ports.publish === true && body.kind === 'pull_request');
      const erase = action === 'approval_card_request' ? await this.ports.eraseAsks?.plan(tx, parseApprovalCardRequest(body)) : undefined;
      const plan: Plan = action === 'reply_candidate' ? await this.#replyPlan(tx, body, now) : publish ? await this.#publicationPlan(tx, body, now, review)
        : erase && erase.kind !== 'refused' ? { state: 'confirmed', outcome: 'shown', refusal: null, deadline: null } : { state: 'confirmed',
        outcome: action === 'publication_candidate' ? 'not_posted' : 'refused', refusal: erase?.refusal ?? 'out_of_scope', deadline: null };
      const reply = action === 'reply_candidate';
      const addressed = reply || (publish && plan.state === 'open');
      const inserted = (await tx.query('INSERT INTO front_output_jobs(job_id,action,request_digest,input_job_id,candidate_digest,purpose,stop_generation,'
        + 'execution_generation,received_at,deadline_at,next_attempt_at,state,outcome,refusal,settled_at,run_id,lease_until) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)'
        + ' ON CONFLICT (job_id) DO NOTHING RETURNING job_id',
      [job.job_id, action, job.request_digest, addressed ? body.input_job_id : null, addressed ? body.candidate_digest : null, reply ? body.purpose : null,
        body.stop_generation, body.execution_generation, now, plan.deadline, addressed ? now : null, plan.state,
        plan.state === 'confirmed' ? plan.outcome : null, plan.state === 'confirmed' ? plan.refusal : null, plan.state === 'confirmed' ? now : null, addressed && !reply ? body.run_id : null, addressed && review ? REVIEW_HELD_UNTIL : null])).rows;
      if (inserted.length === 0) {
        // 다른 세션이 같은 job_id를 먼저 적었다. 그 행으로 같은 판정을 한다.
        const raced = await readRow(tx, job.job_id);
        if (!raced) throw new Error('output_row_missing');
        return sameJob(raced, job) ? { status: statusOf(raced), result: 'repeat' as const } : { status: UNKNOWN, result: 'conflict' as const };
      }
      if (plan.state === 'confirmed' && plan.refusal === 'open_limit' && body.purpose === 'answer') await this.#limited(tx, job.job_id, String(body.input_job_id));
      if (erase?.kind === 'ask') await this.ports.eraseAsks!.write(tx, job.job_id, erase);
      if (addressed && review) await tx.query('INSERT INTO front_reviews(job_id, next_attempt_at) VALUES ($1, $2)', [job.job_id, now]);
      const row: OutputRow = { jobId: job.job_id, action, requestDigest: job.request_digest, state: plan.state,
        outcome: plan.state === 'confirmed' ? plan.outcome : null, prNumber: null };
      return { status: statusOf(row), result: (plan.state === 'open' ? 'open' : plan.outcome) as Received,
        refusal: plan.state === 'confirmed' ? plan.refusal : undefined };
    });
    const key = `${action}|${result}`;
    this.#counts.set(key, (this.#counts.get(key) ?? 0) + 1);
    if (action === 'reply_candidate' && refusal) this.#refusals.set(refusal, (this.#refusals.get(refusal) ?? 0) + 1);
    this.ports.log('olive_link_output_recorded', { action, result, ...(refusal ? { reason: refusal } : {}) });
    return status;
  }

  // 감독의 job_lookup. job_id·action·request_digest가 모두 적힌 것과 같을 때만 적힌 상태이고, 하나라도 다르거나 행이 없으면 unknown이다.
  // 읽기 실패는 던진다(링크는 답하지 않는다: 모르는 것을 unknown으로 지어내지 않는다).
  async lookup(job: Job): Promise<JobStatus> {
    const row = await readRow(this.ports.db, job.job_id);
    const status = row && sameJob(row, job) ? statusOf(row) : UNKNOWN;
    if (status.state === 'unknown') this.#lookups.unknown++;
    else this.#lookups.found++;
    return status;
  }

  // 받자마자 거절로 확정한 답 글의 까닭마다의 수. 발송기를 거치지 않아 발송기의 수에는 없다(front-reply-metrics.ts가 더한다).
  refusals(): ReadonlyMap<string, number> { return this.#refusals; }

  metrics(): string {
    const lines = OUTPUT_ACTIONS.flatMap(action => [...RECEIVED, ...(this.ports.eraseAsks && action === 'approval_card_request' ? ['shown'] : [])].map(result =>
      `homelab_bot_olive_link_output_total{action="${action}",result="${result}"} ${this.#counts.get(`${action}|${result}`) ?? 0}\n`));
    return lines.join('')
      + `homelab_bot_olive_link_output_lookup_total{result="found"} ${this.#lookups.found}\n`
      + `homelab_bot_olive_link_output_lookup_total{result="unknown"} ${this.#lookups.unknown}\n`;
  }

  // 상한의 거절은 받자마자 끝나 발송기의 거절 안내를 거치지 않는다. 시작 글이 나간 부탁이면 관리자가 답을 기다리므로 여기서 안내를 맡긴다.
  async #limited(tx: Database, jobId: string, inputJobId: string): Promise<void> {
    const started = (await tx.query("SELECT 1 FROM front_output_jobs WHERE input_job_id = $1 AND action = 'reply_candidate' AND purpose = 'start' AND outcome = 'posted' LIMIT 1",
      [inputJobId])).rows.length > 0;
    if (started) await this.ports.noticeLimit?.(tx, { jobId, inputJobId });
  }

  // 게시 후보를 열어 둘지. 맡긴 입력을 모르면 결과를 말할 스레드도 모르므로 만들지 않는다. 그 밖의 거절은 게시기가 까닭을 스레드에 내며 확정한다.
  async #publicationPlan(tx: Pick<Database, 'query'>, body: Readonly<Record<string, unknown>>, now: number, review: boolean): Promise<Plan> {
    const input = typeof body.input_job_id === 'string' ? await inputById(tx, body.input_job_id) : undefined;
    if (input === null) throw new Error('input_row_malformed');
    if (input === undefined) return { state: 'confirmed', outcome: 'not_posted', refusal: 'unknown_input', deadline: null };
    // 변경은 원문의 만료로 당기지 않는다. 감독은 원문이 만료된 뒤에도 후보의 내용을 준다. 리뷰는 원문에 적힌 PR과 대조해야 하므로 당긴다.
    return { state: 'open', deadline: review ? Math.min(input.expiresAt, now + PUBLICATION_WINDOW_MS) : now + PUBLICATION_WINDOW_MS };
  }

  // 답 글을 열어 둘지, 받자마자 거절로 확정할지. 033의 그 입력을 같은 트랜잭션에서 읽는다(정지 원장 잠금은 잡지 않는다).
  // 감독 접수 확정을 아직 모르는 입력(033 open)은 거절하지 않는다: 연결이 끊긴 사이 접수 답을 놓쳐 입력 따라잡기의 job_lookup보다 후보가
  // 먼저 올 수 있다. 그런 후보는 열어 두고, 보내는 쪽이 기한까지 미룬다.
  async #replyPlan(tx: Pick<Database, 'query'>, body: Readonly<Record<string, unknown>>, now: number): Promise<Plan> {
    const refuse = (refusal: Refusal, deadline: number | null): Plan => ({ state: 'confirmed', outcome: 'refused', refusal, deadline });
    const input = await inputById(tx, String(body.input_job_id));
    if (input === null) throw new Error('input_row_malformed');
    if (input === undefined) return refuse('unknown_input', null);
    const deadline = input.expiresAt;
    if (input.state === 'confirmed' && input.outcome !== 'queued') return refuse('input_refused', deadline);
    if (await inputWithdrawn(tx, input.jobId)) return refuse('input_withdrawn', deadline);
    // 만료 정각부터 지난 것이다(원문 보관소의 가림과 같다).
    if (now >= deadline) return refuse('input_expired', deadline);
    const open = (await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM front_output_jobs WHERE action = 'reply_candidate' AND state = 'open' AND deadline_at > $1 AND input_job_id = $2",
      [now, input.jobId])).rows[0]?.n;
    if (typeof open !== 'number') throw new Error('output_count_malformed');
    if (open >= MAX_OPEN_REPLIES) return refuse('open_limit', deadline);
    return { state: 'open', deadline };
  }
}
