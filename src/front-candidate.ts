// 감독의 게시 후보를 다루는 두 게시기(변경 front-publication.ts, PR 리뷰 front-review.ts)가 함께 쓰는 두 가지: 지금 이 부탁으로 써도 되는가와,
// 후보의 내용을 감독에 다시 물어 지문까지 맞춘 바이트. 여기서 나온 거절과 미룸을 어떻게 적고 말할지는 부르는 게시기가 정한다.
import { Denied } from './contracts.js';
import type { Database } from './database.js';
import { holdInput, inputById, inputScope, inputWithdrawn, knownExecutionGeneration } from './front-input-jobs.js';
import type { InputJob } from './front-input-jobs.js';
import { FetchBudget, REPLY_SENDER_PERIODS } from './front-reply-sender.js';
import type { ReplyChannel } from './front-reply-sender.js';
import { assembleCandidate } from './olive-control-candidates.js';
import type { CandidateFetchOutcome } from './olive-control-candidates.js';
import { CANDIDATE_MAX_CHUNKS } from './olive-control-limits.js';
import type { PolicyGate } from './policy.js';
import { intakeOpen, readStopLedger } from './stop-ledger.js';

export type CandidateRefusal = 'unknown_input' | 'input_refused' | 'input_withdrawn' | 'denied' | 'intake_closed' | 'generation_mismatch' | 'candidate_unavailable' | 'candidate_rejected';
export type CandidateHalt =
  | { kind: 'refuse'; code: CandidateRefusal; detail?: string }
  | { kind: 'defer'; reason: string; until?: number; detail?: string };
const refuse = (code: CandidateRefusal, detail?: string): CandidateHalt => ({ kind: 'refuse', code, ...(detail ? { detail } : {}) });
const defer = (reason: string, extra: { until?: number; detail?: string } = {}): CandidateHalt => ({ kind: 'defer', reason, ...extra });
// 선점이 끝났다. 더 쓰지 않는다. 다른 시도가 이 행을 맡았으면 결과도 적지 않는다(게시기가 시도 번호로 가른다).
export const LOST = { kind: 'defer', reason: 'claim_lost' } as const satisfies CandidateHalt;

// 지금 이 부탁으로 써도 되는가. 지나면 그 입력이다. lock이면 트랜잭션 안에서 읽는 근거를 잠근다: 취소와 잊기(holdInput), 입력의
// 끝, 정지와 풀기, 실행 세대의 올림이 이 확인의 앞이나 뒤 한쪽에만 커밋된다.
export async function candidateInput(db: Pick<Database, 'query'>, job: { inputJobId: string; stopGeneration: number; executionGeneration: number }, channel: ReplyChannel, lock = false): Promise<InputJob | CandidateHalt> {
  if (!channel.open()) return defer('disconnected');
  const held = lock ? await holdInput(db, job.inputJobId) : null;
  if (lock) {
    await db.query('LOCK TABLE front_stop_ledger IN SHARE MODE');
    await db.query('SELECT 1 FROM front_execution_generation FOR SHARE');
  }
  const input = held ? held.input : await inputById(db, job.inputJobId);
  if (input === null) return defer('gate_unreadable');
  if (input === undefined) return refuse('unknown_input');
  if (input.state === 'confirmed' && input.outcome !== 'queued') return refuse('input_refused');
  if (held ? held.withdrawn : await inputWithdrawn(db, input.jobId)) return refuse('input_withdrawn');
  if (input.state === 'open') return defer('acceptance_unknown');
  const ledger = await readStopLedger(db);
  if (ledger.state === 'unreadable') return defer('gate_unreadable');
  if (!intakeOpen(ledger)) return refuse('intake_closed');
  if ((ledger.state === 'absent' ? 0 : ledger.generation) !== job.stopGeneration) return refuse('generation_mismatch');
  const known = [await knownExecutionGeneration(db), channel.execution()].flatMap(value => value.known ? [value.current] : []);
  if (!known.length) return defer('gate_unreadable');
  if (Math.max(...known) !== job.executionGeneration) return refuse('generation_mismatch');
  return input;
}
export async function candidateActor(gate: Pick<PolicyGate, 'authorize'>, input: InputJob): Promise<CandidateHalt | null> {
  try { await gate.authorize(input.actorId, inputScope(input)); return null; } catch (error) { return error instanceof Denied ? refuse('denied') : defer('gate_unreadable'); }
}

// 받다 만 내용을 메모리에 두는 수. 하나가 1MiB까지다.
const PARTIALS_MAX = 4;
export class CandidateReader {
  readonly #budget = new FetchBudget(REPLY_SENDER_PERIODS.fetchWindowMs, REPLY_SENDER_PERIODS.fetchBudget);
  // 받다 만 내용. 답을 잃거나 조회 예산이 떨어지면 받은 조각을 두고 그 위치부터 잇는다. 연결이 바뀌면 버리고 새 연결에 처음부터 다시 묻는다.
  readonly #partials = new Map<string, { connection: number; offset: number; outcomes: CandidateFetchOutcome[] }>();
  constructor(private readonly now: () => number) {}

  // renewed는 조각 하나를 받을 때마다 선점을 늘린다. 거짓이면 선점을 잃은 것이라 더 묻지 않는다.
  async read(digest: string, channel: ReplyChannel, renewed: () => Promise<boolean>): Promise<{ bytes: Uint8Array } | CandidateHalt> {
    const kept = this.#partials.get(digest);
    this.#partials.delete(digest);
    const resumed = kept?.connection === channel.id ? kept : undefined;
    const outcomes: CandidateFetchOutcome[] = resumed?.outcomes ?? [];
    let offset = resumed?.offset ?? 0;
    const keep = () => {
      if (this.#partials.size >= PARTIALS_MAX) this.#partials.delete(this.#partials.keys().next().value!);
      this.#partials.set(digest, { connection: channel.id, offset, outcomes });
    };
    while (outcomes.length < CANDIDATE_MAX_CHUNKS) {
      const spent = this.#budget.take(channel.id, this.now());
      if (spent !== true) { keep(); return defer('fetch_budget', { until: spent }); }
      const outcome = await channel.fetch(digest, offset);
      if (!outcome.answered) { keep(); return defer('fetch_unknown', { detail: outcome.cause }); }
      outcomes.push(outcome);
      if (!await renewed()) return LOST;
      const { piece } = outcome.reply;
      if (piece?.state !== 'chunk' || typeof piece.total !== 'number' || typeof piece.chunk_b64url !== 'string') break;
      offset += Math.floor((piece.chunk_b64url.length * 3) / 4);
      if (offset >= piece.total) break;
    }
    const assembly = assembleCandidate(digest, outcomes);
    if (assembly.kind === 'complete') return { bytes: assembly.bytes };
    if (assembly.kind === 'unknown') return defer('fetch_unknown', { detail: assembly.cause });
    return assembly.kind === 'unavailable' ? refuse('candidate_unavailable') : refuse('candidate_rejected', assembly.fault);
  }
  forget(digest: string): void { this.#partials.delete(digest); }
}
