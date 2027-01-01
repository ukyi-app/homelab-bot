// 감독 답 글 발송기. 출력 장부(034)에 열린 답 글을 하나씩 골라, 지금 감독 연결로 내용을 다시 받아(candidate_fetch → candidate_chunk)
// 메모리에서만 검사·쪽 나누기를 하고 발송 한 길(sendOutbound)로 Discord에 보낸다. 링크를 켰을 때만 조립한다(main.ts).
// D-236: 감독과 연결된 동안만 보낸다. 답 글 글자는 DB·원문 보관소·outbox·기록에 두지 않는다: 장부에는 digest·ID·상태만 적고, 시도가 끝나면
// 바이트·글·쪽 배열을 놓는다. 다음 시도는 처음부터 다시 받는다(연결을 넘는 사본 없음).
// 같은 쪽을 두 번 보내지 않는 근거: 쪽 lease 하나, 마지막 관문(admit)이 발송 시작·보낸 바이트 digest를 한 번 적음, 결과 모름은 다시 보내지 않고
// 표식 검색으로만 확정한다(034 트리거가 받친다). 429로 미룬 쪽만 같은 바이트로 다시 보낸다.
// 정리 박자(sweep)는 연결과 무관하게 돈다: lease 지난 쪽 정리, 결과 모름 대조(Discord 읽기라 발송이 아니다), 기한 지난 답 글 거절.
import { createHash, randomUUID } from 'node:crypto';
import { Denied, DiscordRejected, PolicyUnavailable, RateLimited } from './contracts.js';
import type { Database } from './database.js';
import type { DiscordMessageBody, DiscordRest } from './discord.js';
import { messagePages } from './format.js';
import { buttonRow } from './front-buttons.js';
import { asksFeedback, feedbackButtons } from './front-feedback.js';
import { holdInput, inputById, inputScope, inputWithdrawn, knownExecutionGeneration } from './front-input-jobs.js';
import type { InputJob } from './front-input-jobs.js';
import { noteReplyKind, replyKind } from './front-reactions.js';
import { MAX_REPLY_PAGES } from './front-replies.js';
import { noticeRefusal } from './front-reply-notice.js';
import type { NoticeStore, ReplyRefusal } from './front-reply-notice.js';
import { parseReplyContent, REPLY_MAX_BYTES } from './front-reply-content.js';
import { WordKindNotes } from './front-word-outcomes.js';
import type { Log } from './log.js';
import { assembleCandidate } from './olive-control-candidates.js';
import type { CandidateFetchOutcome } from './olive-control-candidates.js';
import type { GenerationAuthority } from './olive-control-generations.js';
import { CANDIDATE_MAX_CHUNKS } from './olive-control-limits.js';
import { DISCORD_REST_TIMEOUT_MS } from './discord-protocol.js';
import { checkButtoned, finalPayload, OutboundRefused, sendOutbound, sentId } from './outbound.js';
import type { Policy, PolicyGate } from './policy.js';
import { needsRef, shownDigest } from './sent-lookup.js';
import type { Found, Post, SentLookup } from './sent-lookup.js';
import { discordScan, freeTextRisk } from './public-check.js';
import { intakeOpen, readStopLedger } from './stop-ledger.js';
import type { StopLedgerState } from './stop-ledger.js';
import type { Store } from './store.js';

type Db = Pick<Database, 'query' | 'transaction'>;

// 시험만 바꾼다.
export const REPLY_SENDER_PERIODS: { readonly [K in 'leaseMs' | 'retryMinMs' | 'retryMaxMs' | 'fetchWindowMs' | 'fetchBudget' | 'searchMaxMs']: number } = Object.freeze({
  // 쪽 lease. 조회가 끝난 뒤에 잡아 조회 시간에 먹히지 않는다(게시자 lease와 같은 값).
  leaseMs: 30_000,
  // 미룰 때 다음 시도까지. 같은 사유가 이어지면 두 배씩 늘려 상한에서 멈춘다(게시자 pauseDelivery와 같은 꼴).
  retryMinMs: 1_000,
  retryMaxMs: 60_000,
  // 봇 쪽 조회 예산: 연결 하나에서 60초 미끄럼 창에 candidate_fetch 32회. 감독 상한(프로세스 전체 60초 128회)의 4분의 1이라 다른 일의 몫을
  // 남긴다. 메모리라 재연결·재시작 때 0에서 다시 세지만 그때 몰릴 수 있는 최대도 한 창의 32회다.
  fetchWindowMs: 60_000,
  fetchBudget: 32,
  // 결과 모름 쪽의 표식 검색 간격 상한(게시자와 같은 값).
  searchMaxMs: 900_000,
});
export type ReplySenderPeriods = typeof REPLY_SENDER_PERIODS;
// 마지막 관문이 요구하는 남은 lease: 전송 시한에 관문 COMMIT·결과 쓰기 여유를 더한 값. 이보다 짧으면 전송 중에 lease가 지나 정리 박자가 쪽을
// 결과 모름으로 돌리고, 그 뒤 온 429·거절 답은 토큰이 지워져 적지 못한다(다시 보낼 수 있던 글을 잃는다). leaseMs는 이보다 길어야 한다(시험이 본다).
export const ADMIT_LEASE_RESERVE_MS = DISCORD_REST_TIMEOUT_MS + 5_000;
// 정리 박자 간격. 쪽 표는 지우지 않고 state 인덱스가 없어 박자마다 훑으므로 게시 루프의 쉬는 간격(500ms)보다 길게 둔다.
export const REPLY_SWEEP_MS = 1_000;
const RETRY_COUNT_MAX = 7;
const SEARCH_COUNT_MAX = 11;
const DISCORD_ID = /^[0-9]{1,20}$/;

// 감독 연결 하나의 면(링크가 만든다, olive-link.ts replyChannel). D-236 "연결 중에만": 붙잡은 연결이 바뀌거나 닫히면 open()이 거짓이 되고,
// 그 뒤 fetch는 답 없이 끝난다.
export interface ReplyChannel {
  readonly id: number;
  // 이 연결이 아직 링크의 지금 연결이고, 닫히지 않았고, 인사가 agreed인가. 동기라 마지막 관문 안에서 그대로 부른다.
  open(): boolean;
  // 이 연결의 실행 세대 권위 값(인사 뒤 조회와 DB에 남은 값을 합친 것).
  execution(): GenerationAuthority;
  // candidate_fetch 하나를 싣고 그 답을 기다린다. 답 없음(시한·끊김·싣지 못함)은 answered=false다. 던지지 않는다.
  fetch(candidateDigest: string, offset: number): Promise<CandidateFetchOutcome>;
}

export interface ReplySenderPorts {
  db: Db;
  // 지금 감독 연결. agreed가 아니면 null이고, 그때는 묻지도 보내지도 않는다.
  link: { replyChannel(): ReplyChannel | null };
  // 말 입구와 같은 권한 판정. 거부는 Denied, 정책을 읽지 못하면 다른 예외다.
  gate: Pick<PolicyGate, 'authorize'>;
  // 레이트 제한 기록은 게시자와 같은 controls 키를 쓴다: 두 발송기가 서로의 429를 지킨다.
  // NoticeStore는 거절 안내의 고정 글만 싣는 길이다. 답 글은 이 길에 싣지 않는다.
  store: Pick<Store, 'discordPauseUntil' | 'recordRateLimit' | 'scopeId'> & NoticeStore;
  // 첫 READY 뒤에만 있다. 없으면 보내지 않고 결과 모름 대조도 미룬다.
  discord: () => Pick<DiscordRest, 'wire' | 'findDelivery'> | undefined;
  now: () => number;
  log: Log;
  periods?: Partial<ReplySenderPeriods>;
  // ref 줄 없이 찾는 길(FRONT_SENT_LOOKUP). 없으면 ref로만 찾는다.
  lookup?: SentLookup;
  // 새 쪽에 ref 줄을 달지 않는가(FRONT_POST_REF=off). lookup이 있을 때만 켠다: 없으면 응답을 잃은 쪽을 찾을 길이 없다.
  withoutRef?: boolean;
  // 결과가 있는 답에 의견 버튼을 다는가(FRONT_FEEDBACK).
  feedback?: boolean;
}

interface OpenReply {
  jobId: string; inputJobId: string; candidateDigest: string; stopGeneration: number; executionGeneration: number;
  deadlineAt: number; pageCount: number | null;
}
interface PageRow { index: number; state: string; digest: string; availableAt: number }

// 한 시도의 끝. refuse는 확정 거절(남은 쪽은 blocked), defer는 다음 시도를 미룸, stop은 이미 끝났거나 다른 쪽이 맡음.
type Step = { kind: 'posted' } | { kind: 'refuse'; code: ReplyRefusal } | { kind: 'defer'; reason: string; until?: number } | { kind: 'stop' };
const refuse = (code: ReplyRefusal): Step => ({ kind: 'refuse', code });
const defer = (reason: string, until?: number): Step => ({ kind: 'defer', reason, ...(until === undefined ? {} : { until }) });

// 마지막 관문의 답. ok만 보낸다. 거절 낱말은 확정 거절, closed·lost·settled는 이 시도만 끝낸다.
const ADMIT_REFUSALS = ['intake_closed', 'generation_mismatch', 'unknown_input', 'input_refused', 'input_withdrawn', 'input_expired', 'denied', 'conversation'] as const;
type AdmitVerdict = 'ok' | 'closed' | 'lost' | 'settled' | typeof ADMIT_REFUSALS[number];
// 마지막 관문이 표시를 적은 뒤 연결이 닫혔음을 보면 던져 그 트랜잭션을 되돌린다(발송 시작을 남기지 않는다).
class LinkClosed extends Error { constructor() { super('link_closed'); } }

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
// 쪽의 발송 키와 Discord nonce·꼬리 표식. 게시자와 같은 식(발송 키 SHA-256 앞 24자)이라 같은 표식 검색이 찾는다.
export const replyDeliveryKey = (jobId: string, index: number) => `olive-reply:${jobId}:${index}`;
export const replyMarker = (jobId: string, index: number) => sha256(replyDeliveryKey(jobId, index)).slice(0, 24);
const samePages = (pages: readonly PageRow[], digests: readonly string[]) => pages.length === digests.length && pages.every((page, i) => page.digest === digests[i]);
const num = (value: unknown): number => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^[0-9]{1,16}$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n)) throw new Error('reply_row_malformed');
  return n;
};
// 원장에서 읽은 지금 정지 세대(링크 검증과 같은 값). 기록이 없으면 0, 정지 준비 중이면 앞 세대다.
const stopGenerationOf = (ledger: Exclude<StopLedgerState, { state: 'unreadable' }>) =>
  ledger.state === 'absent' ? 0 : ledger.phase === 'stop_prepared' ? ledger.generation - 1 : ledger.generation;

const JOB_SELECT = 'SELECT job_id, input_job_id, candidate_digest, stop_generation::text AS stop_generation, execution_generation::text AS execution_generation,'
  + ' deadline_at::text AS deadline_at, page_count FROM front_output_jobs';
function jobOf(row: Record<string, unknown>): OpenReply {
  const { job_id: jobId, input_job_id: inputJobId, candidate_digest: candidateDigest } = row;
  if (typeof jobId !== 'string' || typeof inputJobId !== 'string' || typeof candidateDigest !== 'string') throw new Error('reply_row_malformed');
  return { jobId, inputJobId, candidateDigest, stopGeneration: num(row.stop_generation), executionGeneration: num(row.execution_generation),
    deadlineAt: num(row.deadline_at), pageCount: row.page_count === null ? null : num(row.page_count) };
}

// 연결 하나의 조회 예산(미끄럼 창). 연결이 바뀌면 처음부터 센다.
export class FetchBudget {
  #connection = -1;
  #times: number[] = [];
  constructor(private readonly windowMs: number, private readonly limit: number) {}
  #trim(connection: number, now: number): void {
    if (connection !== this.#connection) { this.#connection = connection; this.#times = []; }
    this.#times = this.#times.filter(at => now - at < this.windowMs);
  }
  // 하나 쓸 수 있으면 쓰고 true, 아니면 쓸 수 있게 되는 시각.
  take(connection: number, now: number): true | number {
    this.#trim(connection, now);
    if (this.#times.length >= this.limit) return this.#times[0]! + this.windowMs;
    this.#times.push(now);
    return true;
  }
}

export class FrontReplySender {
  readonly #periods: ReplySenderPeriods;
  readonly #budget: FetchBudget;
  readonly #wordKinds: WordKindNotes;
  readonly #counts = { fetches: 0, posted: 0, pages: 0, refused: new Map<string, number>(), deferred: new Map<string, number>(), unknown: 0, reconciled: 0 };

  constructor(private readonly ports: ReplySenderPorts) {
    this.#periods = { ...REPLY_SENDER_PERIODS, ...ports.periods };
    this.#budget = new FetchBudget(this.#periods.fetchWindowMs, this.#periods.fetchBudget);
    this.#wordKinds = new WordKindNotes(ports);
  }

  // 발송 루프 한 바퀴: 연결이 agreed이면 다음 시도 시각이 된 열린 답 글 하나를 다룬다. 다룬 것이 있으면 true.
  async step(): Promise<boolean> {
    const channel = this.ports.link.replyChannel();
    if (!channel) return false;
    const rows = (await this.ports.db.query<Record<string, unknown>>(`${JOB_SELECT} WHERE state = 'open' AND action = 'reply_candidate' AND next_attempt_at <= $1`
      + ' ORDER BY next_attempt_at, received_at, job_id LIMIT 1', [this.ports.now()])).rows;
    if (rows.length === 0) return false;
    const job = jobOf(rows[0]!);
    let step: Step;
    try { step = await this.#attempt(job, channel); } catch (error) {
      // 예외 메시지는 싣지 않는다(이름만). 근거를 읽지 못한 것으로 보고 물러난다.
      this.ports.log('olive_reply_failed', { job: job.jobId, error: error instanceof Error ? error.name : 'unknown' });
      step = defer('gate_unreadable');
    }
    await this.#finish(job, step);
    return true;
  }

  // 정리 박자. 연결과 무관하다. 늘 false(main.ts가 REPLY_SWEEP_MS 간격으로 돌린다).
  async sweep(): Promise<boolean> {
    const now = this.ports.now();
    await this.#lapse(now);
    const expired = (await this.ports.db.query<{ job_id: string }>("SELECT job_id FROM front_output_jobs WHERE state = 'open' AND action = 'reply_candidate'"
      + ' AND deadline_at <= $1 ORDER BY deadline_at, job_id LIMIT 32', [now])).rows;
    for (const { job_id: jobId } of expired) await this.#expire(jobId);
    // 기한이 지난 확정 답 글 아래 결과 모름 쪽은 더 찾지 않고 닫는다(다시 보내지도 않는다).
    await this.ports.db.query("UPDATE front_reply_pages p SET state = 'blocked' FROM front_output_jobs o WHERE o.job_id = p.job_id AND p.state = 'unknown'"
      + " AND o.state = 'confirmed' AND o.deadline_at <= $1", [now]);
    await this.#reconcile(now);
    return false;
  }

  // 이 프로세스가 확정한 답 글의 수(front-reply-metrics.ts). 거절은 앞쪽이 나간 답이어도 원래 까닭으로 센다(기록 olive_reply_refused와 같다).
  results(): { posted: number; refused: ReadonlyMap<string, number> } { return this.#counts; }

  metrics(): string {
    const c = this.#counts;
    return `homelab_bot_olive_reply_fetch_total ${c.fetches}\n`
      + `homelab_bot_olive_reply_posted_total ${c.posted}\n`
      + `homelab_bot_olive_reply_pages_sent_total ${c.pages}\n`
      + `homelab_bot_olive_reply_unknown_total ${c.unknown}\n`
      + `homelab_bot_olive_reply_reconciled_total ${c.reconciled}\n`
      + [...c.refused].sort().map(([code, n]) => `homelab_bot_olive_reply_refused_total{reason="${code}"} ${n}\n`).join('')
      + [...c.deferred].sort().map(([code, n]) => `homelab_bot_olive_reply_deferred_total{reason="${code}"} ${n}\n`).join('');
  }

  // 시도 하나. 답 글 바이트·글·쪽은 이 함수 안의 지역 값뿐이고, 돌아가면 놓인다.
  async #attempt(job: OpenReply, channel: ReplyChannel): Promise<Step> {
    const { db } = this.ports;
    const now = this.ports.now();
    // 기한이 지났는데 발송 중(lease 유효)인 쪽이 있으면 그 결과를 기다린다. 미루지 않으면 같은 작업을 쉬지 않고 다시 고른다.
    if (now >= job.deadlineAt) return await this.#expire(job.jobId) ? { kind: 'stop' } : defer('page_unresolved');
    // 사전 관문: 조회 전에, 값싼 것부터.
    const input = await inputById(db, job.inputJobId);
    if (input === null) return defer('gate_unreadable');
    if (input === undefined) return refuse('unknown_input');
    if (input.state === 'confirmed' && input.outcome !== 'queued') return refuse('input_refused');
    if (await inputWithdrawn(db, input.jobId)) return refuse('input_withdrawn');
    if (input.state === 'open') return defer('acceptance_unknown');
    const ledger = await readStopLedger(db);
    if (ledger.state === 'unreadable') return defer('gate_unreadable');
    if (!intakeOpen(ledger)) return refuse('intake_closed');
    if (stopGenerationOf(ledger) !== job.stopGeneration) return refuse('generation_mismatch');
    const execution = await this.#execution(channel, db);
    if (execution === null) return defer('gate_unreadable');
    if (execution !== job.executionGeneration) return refuse('generation_mismatch');
    const scope = inputScope(input);
    let policy: Policy;
    try { policy = await this.ports.gate.authorize(input.actorId, scope); }
    catch (error) { return error instanceof Denied ? refuse('denied') : defer('gate_unreadable'); }
    if (scope.kind !== 'channel') {
      const owner = (await db.query<{ owner_id: string }>('SELECT owner_id FROM conversations WHERE id = $1', [this.ports.store.scopeId(scope)])).rows[0]?.owner_id;
      if (owner !== undefined && owner !== input.actorId) return refuse('conversation');
    }
    const pages = await this.#pages(job.jobId);
    if (pages.some(page => page.state === 'sending' || page.state === 'unknown')) return defer('page_unresolved');
    if (pages.some(page => page.state === 'blocked')) return refuse('page_blocked');
    if (job.pageCount !== null && pages.length === job.pageCount && pages.every(page => page.state === 'sent')) return { kind: 'posted' };
    // 첫 READY 전에는 보낼 길이 없다. 묻기 전에 미룬다(조회 예산을 쓰지 않게).
    if (!this.ports.discord()) return defer('discord_not_ready');
    const paused = Math.max(await this.ports.store.discordPauseUntil(input.channelId), pages.find(page => page.state === 'pending')?.availableAt ?? 0);
    if (paused > now) return defer('discord_global_pause', paused);

    // 다시 받기: offset 0부터 앞 조각의 끝에서 잇는다. 첫 조각의 total이 상한을 넘으면 더 묻지 않는다.
    const outcomes: CandidateFetchOutcome[] = [];
    let offset = 0;
    for (let asked = 0; asked < CANDIDATE_MAX_CHUNKS; asked++) {
      const spent = this.#budget.take(channel.id, this.ports.now());
      if (spent !== true) return defer('fetch_budget', spent);
      this.#counts.fetches++;
      const outcome = await channel.fetch(job.candidateDigest, offset);
      outcomes.push(outcome);
      if (!outcome.answered || outcome.reply?.piece?.state !== 'chunk') break;
      const piece = outcome.reply.piece;
      if (typeof piece.total !== 'number' || typeof piece.chunk_b64url !== 'string') break;
      if (piece.total > REPLY_MAX_BYTES) return refuse('front_reply_too_large');
      // 패딩 없는 base64url의 바이트 수. 풀지 않고 센다(조립이 다시 풀어 대조한다).
      offset += Math.floor((piece.chunk_b64url.length * 3) / 4);
      if (offset >= piece.total) break;
    }
    const assembly = assembleCandidate(job.candidateDigest, outcomes);
    outcomes.length = 0;
    if (assembly.kind === 'unknown') return defer('fetch_unknown');
    if (assembly.kind === 'unavailable') return refuse('candidate_unavailable');
    if (assembly.kind === 'rejected') return refuse('candidate_rejected');
    const content = parseReplyContent(assembly.bytes);
    assembly.bytes.fill(0);
    if (!content.ok) {
      this.ports.log('olive_reply_content_rejected', { job: job.jobId, fault: content.fault });
      return refuse('reply_malformed');
    }
    // 시작 알림과 실패 안내는 답이 아니다. 보낸 뒤에는 글이 남지 않으므로 보내기 전에 갈래만 적는다.
    const kind = replyKind(content.text);
    await noteReplyKind(db, input.messageId, job.jobId, kind);
    this.#wordKinds.note(job.jobId, content.text);
    // 공개 검사(글 전체). 모델이 쓴 글이라 대화 답과 같은 기준이다.
    let risk: string | null;
    try { risk = freeTextRisk(content.text, policy); } catch (error) { if (error instanceof PolicyUnavailable) return defer('gate_unreadable'); throw error; }
    if (risk !== null) return refuse('public_check');
    // 이미 쪽을 적은 답은 적은 쪽과 맞는 꼴로 나눈다. 끝 공백을 뗀 쪽으로 적힌 답도 읽는다.
    // 이 봇은 떼지 않고 적는다: 떼고 적으면 뗀 꼴을 읽지 못하는 앞 이미지로 되돌렸을 때 그 답을 거절한다.
    const trimmed = content.text.trimEnd() || content.text;
    let texts: string[];
    try {
      texts = messagePages(content.text);
      if (job.pageCount !== null && trimmed !== content.text && !samePages(pages, texts.map(sha256))) texts = messagePages(trimmed);
    } catch (error) {
      if (error instanceof Error && error.message === 'message_item_too_large') return refuse('front_reply_item_too_large');
      throw error;
    }
    // 쪽이 0개인 글은 JSON 공백으로 1,800자를 넘긴 빈 배열('[' + 공백 + ']')뿐이다. 빈 text(해석기의 empty)와 같은 내용 결함으로 보고
    // 쪽 행을 쓰기 전에 확정 거절한다. 그대로 두면 #recordPages가 034의 page_count CHECK(1~32)에 걸려 던지고, step이 그 예외를
    // gate_unreadable로 미뤄 기한까지 같은 글을 거듭 묻는다.
    if (texts.length === 0) {
      this.ports.log('olive_reply_content_rejected', { job: job.jobId, fault: 'empty' });
      return refuse('reply_malformed');
    }
    // 쪽 수 관문은 쪽 행을 쓰기 전이다. 넘는 글은 확정 거절이라 같은 작업으로 다시 묻지 않는다(CHECK는 받침일 뿐이다).
    // 함정: 지금 바이트 상한(REPLY_MAX_BYTES)에서는 닿지 않는다. 쪽 나누기는 이웃한 두 쪽을 합치면 1,800자를 넘게 자르므로 16,384바이트 글은
    // 많아야 19쪽이다(시험이 배열·일반 글의 최악 18쪽을 본다). 상한을 올리면 닿는다.
    if (texts.length > MAX_REPLY_PAGES) return refuse('front_reply_too_many_pages');
    // 실제로 보낼 쪽마다 대화 답과 같은 기준(메타데이터 꼴 포함)으로 다시 본다. 쪽은 글의 원문 조각이지만(긴 JSON 배열도 다시 직렬화하지
    // 않는다) 배열 쪽은 괄호·쉼표를 다시 붙이고 항목 사이 공백을 빼 글 전체와 같은 글자열이 아니다. 쪽 나누기(format.ts, 게시자와 함께 씀)가
    // 원문 조각만 낸다는 데 기대지 않고 나갈 쪽 그대로를 본다. 아래 discordScan은 메타데이터 꼴을 보지 않는다.
    for (const page of texts) {
      try { risk = freeTextRisk(page, policy); } catch (error) { if (error instanceof PolicyUnavailable) return defer('gate_unreadable'); throw error; }
      if (risk !== null) return refuse('public_check');
    }
    const digests = texts.map(sha256);
    if (job.pageCount === null) {
      if (!await this.#recordPages(job.jobId, digests)) return { kind: 'stop' };
    } else if (!samePages(pages, digests)) {
      // 같은 digest면 같은 바이트지만, 봇을 새 판으로 올리는 사이 쪽 나누기가 바뀌면 경계가 달라진다. 앞 쪽과 이어지지 않는 쪽은 보내지 않는다.
      return refuse('page_mismatch');
    }
    // 여러 쪽 글은 쪽을 이은 글도 본다. 쪽마다만 보면 쪽 경계에 걸친 표식·비밀 꼴이 두 글로 나뉘어 지나간다(게시자의 여러 쪽 글과 같은 꼴).
    const scan = discordScan(policy, texts.length > 1 ? texts.join('') : undefined);
    const asks = this.ports.feedback === true && await this.#asks(job.jobId, content.text);
    const states = job.pageCount === null ? texts.map(() => 'pending') : pages.map(page => page.state);
    for (let index = 0; index < texts.length; index++) {
      if (states[index] === 'sent') continue;
      if (!channel.open()) return defer('disconnected');
      const sent = await this.#sendPage(job, input, channel, policy, scan, index, texts[index]!, { last: index === texts.length - 1, asks });
      if (sent.kind !== 'posted') return sent;
    }
    return { kind: 'posted' };
  }

  // 의견 버튼을 달 답인가. 알아보지 못하면 달지 않는다: 버튼 때문에 답을 미루지 않는다.
  async #asks(jobId: string, text: string): Promise<boolean> {
    try { return await asksFeedback(this.ports.db, jobId, text); } catch (error) {
      this.ports.log('olive_reply_feedback_skipped', { job: jobId, error: error instanceof Error ? error.name : 'unknown' });
      return false;
    }
  }

  // 쪽 하나: lease를 잡고 본문을 굳혀 검사한 뒤 발송 한 길로 보낸다. 보냈으면 posted(이 쪽만), 아니면 시도의 끝.
  async #sendPage(job: OpenReply, input: InputJob, channel: ReplyChannel, policy: Policy, scan: ReturnType<typeof discordScan>,
    index: number, text: string, { last, asks }: { last: boolean; asks: boolean }): Promise<Step> {
    const { db } = this.ports;
    const rest = this.ports.discord();
    if (!rest) return defer('discord_not_ready');
    // 쪽마다 일시정지를 다시 본다(게시자 deliverRow와 같은 꼴): 조회를 기다리거나 앞 쪽을 보내는 사이 게시자나 정리 박자의 대조가 429로
    // 같은 controls 키에 일시정지를 적었을 수 있다. 이 쪽은 아직 잡지 않아 pending 그대로 미룬다.
    const paused = await this.ports.store.discordPauseUntil(input.channelId);
    if (paused > this.ports.now()) return defer('discord_global_pause', paused);
    const token = randomUUID();
    const now = this.ports.now();
    const claimed = (await db.query<{ sent_digest: string | null }>("UPDATE front_reply_pages SET state = 'sending', attempt = attempt + 1, lease_token = $3, lease_until = $4"
      + " WHERE job_id = $1 AND page_index = $2 AND state = 'pending' AND available_at <= $5 RETURNING sent_digest",
    [job.jobId, index, token, now + this.#periods.leaseMs, now])).rows[0];
    if (!claimed) return defer('page_busy');
    const marker = replyMarker(job.jobId, index);
    const first = index === 0;
    // 표식은 늘 꼬리 꼴로 붙인다. 게시자의 markedContent는 JSON으로 읽히는 글을 {ref,data}로 감싸 다시 직렬화하는데, 모델 글은 그럴 수 있고
    // 다시 직렬화하면 `\u0040` 같은 이스케이프가 풀려 위 공개 검사가 본 쪽에 없던 이메일·사설 IP·홈 경로 꼴이 실린다. 꼬리 꼴이면 실리는
    // 본문은 검사한 쪽 그대로라 게시자처럼 저장한 쪽과 실릴 글을 견주는 검사(discordScan의 pages)가 필요 없다.
    // 원래 메시지 답장·답장 알림 끔은 첫 쪽에만 건다. 원래 메시지가 지워졌으면 Discord가 일반 글로 게시한다.
    const body = (content: string, buttons: boolean): DiscordMessageBody => ({ content, nonce: marker, enforce_nonce: true,
      allowed_mentions: first ? { parse: [], replied_user: false } : { parse: [] },
      ...(first ? { message_reference: { message_id: input.messageId, fail_if_not_exists: false as const } } : {}), ...(buttons ? { components: [buttonRow(feedbackButtons(job.jobId))] } : {}) });
    const lookup = this.ports.lookup;
    const post = this.#post(job.jobId, index, input.channelId);
    const scope = inputScope(input);
    let admitted: AdmitVerdict | undefined;
    let wired = false;
    let remoteId: string | null = null;
    try {
      const shape = (bare: boolean, buttons: boolean) => ({ bare,
        made: finalPayload({ kind: 'discord-message', channel: input.channelId }, body(bare ? text : `${text}\n-# ref:${marker}`, buttons)) });
      const buttons = last && asks;
      const current = shape(this.ports.withoutRef === true && !needsRef(text), buttons);
      // 429로 미룬 쪽은 적힌 digest와 같은 바이트로만 다시 보낼 수 있다(034 트리거). 그사이 ref나 의견 버튼의 설정이 바뀌었으면 지금 설정과 달라도
      // 적힌 꼴로 보낸다. 적힌 digest가 다른 꼴의 본문과 같을 때뿐이고, 처음 보내는 쪽은 늘 지금 설정을 따른다.
      // 바이트로 먼저 고르고 고른 것만 검사한다: 보내지 않을 꼴이 공개 검사에 걸려 답을 막지 않게 한다.
      const { bare, made } = claimed.sent_digest === null || sha256(current.made.bytes) === claimed.sent_digest ? current
        : [shape(!current.bare, buttons), ...(last ? [shape(current.bare, !buttons), shape(!current.bare, !buttons)] : [])]
          .find(other => sha256(other.made.bytes) === claimed.sent_digest) ?? current;
      const { payload, check } = checkButtoned(made, { policyRevision: policy.revision, scan },
        claimed.sent_digest === null && buttons ? () => shape(bare, false).made : undefined);
      const response = await sendOutbound(payload, check, {
        // 검사 뒤 정책 판이 바뀌었으면 보내지 않는다. 다음 시도가 새 판으로 다시 검사한다.
        revision: async () => (await this.ports.gate.authorize(input.actorId, scope)).revision,
        ledger: { admit: async (_target, digest) => { admitted = await this.#admit(job, channel, index, token, digest, lookup && shownDigest(text)); return admitted === 'ok'; } },
        wire: { wire: (method, path, bytes) => { wired = true; lookup?.begin(marker, bare); return rest.wire(method, path, bytes); } },
      });
      const id = sentId(response).id;
      remoteId = id;
      if (!DISCORD_ID.test(id)) throw new Error('discord_response_invalid');
      lookup?.placed(post, id, 'response');
      await this.#sent(job.jobId, index, id);
      return { kind: 'posted' };
    } catch (error) {
      if (remoteId !== null && DISCORD_ID.test(remoteId)) { await this.#unknown(job.jobId, index, token, remoteId); return defer('page_unknown'); }
      if (error instanceof OutboundRefused && error.reason === 'public_check') {
        await this.#release(job.jobId, index, token);
        return refuse('public_check');
      }
      // 관문의 답은 발송 한 길의 콜백이 적는다(흐름 분석이 콜백 안의 대입을 보지 못해 형을 다시 적는다).
      const verdict = admitted as AdmitVerdict | undefined;
      if (error instanceof OutboundRefused && error.reason === 'outbox_mismatch' && verdict !== undefined) {
        await this.#release(job.jobId, index, token);
        const refusal = ADMIT_REFUSALS.find(code => code === verdict);
        if (refusal !== undefined) return refuse(refusal);
        return verdict === 'settled' ? { kind: 'stop' } : defer(verdict === 'closed' ? 'disconnected' : 'page_busy');
      }
      if (error instanceof RateLimited && wired) {
        // 429는 Discord가 메시지를 만들지 않았다는 확정 답이다. 같은 UPDATE에 034가 요구하는 표시를 남겨 같은 바이트로 다시 보낸다.
        // 채널 일시정지 기록이 실패해도 되돌림은 적는다. 못 적으면 쪽이 sending·발송 시작에 남아 lease 뒤 결과 모름이 되고, 메시지가 없으니 잃는다.
        try { await this.ports.store.recordRateLimit(error, input.channelId); } catch (recordError) {
          this.ports.log('olive_reply_rate_record_failed', { job: job.jobId, error: recordError instanceof Error ? recordError.name : 'unknown' });
        }
        const until = this.ports.now() + Math.max(1000, error.retryAfterMs);
        await this.#rateLimited(job.jobId, index, token, until);
        return defer('discord_rate_limit', until);
      }
      if (error instanceof DiscordRejected && wired) {
        // Discord가 거절한 쪽(권한·채널 없음·본문 거절)은 끝 상태로 닫고, 작업 거절이 남은 쪽을 닫는다.
        await db.query("UPDATE front_reply_pages SET state = 'blocked', lease_token = NULL, lease_until = NULL WHERE job_id = $1 AND page_index = $2"
          + " AND lease_token = $3 AND state = 'sending'", [job.jobId, index, token]);
        this.ports.log('olive_reply_discord_rejected', { job: job.jobId, status: error.status });
        return refuse('discord_rejected');
      }
      if (!wired) {
        // 전송 자리에 닿기 전의 실패(정책 판 변경·정책 못 읽음·관문 DB 오류·연결 닫힘)는 보낸 것이 없다. 쪽을 놓고 물러난다.
        await this.#release(job.jobId, index, token);
        if (error instanceof Denied && !(error instanceof OutboundRefused)) return refuse('denied');
        if (error instanceof OutboundRefused && error.reason === 'policy_changed') return defer('policy_changed');
        if (error instanceof LinkClosed) return defer('disconnected');
        if (error instanceof OutboundRefused) return refuse('shape');
        return defer('before_dispatch');
      }
      // 전송 자리에 닿은 뒤의 실패는 결과 모름이다. 다시 보내지 않고 표식으로만 확정한다.
      await this.#unknown(job.jobId, index, token, null);
      return defer('page_unknown');
    }
  }

  // 마지막 관문(발송 한 길의 admit). 한 트랜잭션에서 링크·정지 원장·실행 세대·033 입력·기한·철회·대화 소유자·lease·같은 바이트를 보고
  // 발송 시작과 보낸 바이트 digest를 적는다. 정책 판은 발송 한 길의 revision이 본다. 근거를 못 읽으면 던진다(보내지 않는다).
  // 함정: 이 관문의 COMMIT 왕복과 실제 전송(최대 5초) 사이에 정지 준비·연결 끊김이 오면 글은 나간다(게시자와 같은 창, 받는 위험).
  // shown은 ref 줄 없이 찾을 때 견줄 digest다. 새 찾기가 꺼져 있으면 없고, 그 칸도 건드리지 않는다.
  async #admit(job: OpenReply, channel: ReplyChannel, index: number, token: string, digest: string, shown?: string): Promise<AdmitVerdict> {
    return this.ports.db.transaction(async tx => {
      const state = (await tx.query<{ state: string }>('SELECT state FROM front_output_jobs WHERE job_id = $1 FOR UPDATE', [job.jobId])).rows[0]?.state;
      if (state !== 'open') return 'settled';
      if (!channel.open()) return 'closed';
      const ledger = await readStopLedger(tx);
      if (ledger.state === 'unreadable') throw new Error('stop_ledger_unreadable');
      if (!intakeOpen(ledger)) return 'intake_closed';
      if (stopGenerationOf(ledger) !== job.stopGeneration) return 'generation_mismatch';
      const execution = await this.#execution(channel, tx);
      if (execution === null) throw new Error('execution_generation_unknown');
      if (execution !== job.executionGeneration) return 'generation_mismatch';
      const { input, withdrawn } = await holdInput(tx, job.inputJobId);
      if (input === null) throw new Error('input_row_malformed');
      if (input === undefined) return 'unknown_input';
      if (input.outcome !== 'queued') return 'input_refused';
      if (withdrawn) return 'input_withdrawn';
      if (this.ports.now() >= job.deadlineAt) return 'input_expired';
      // 게시자의 발송 시작 기준점(store.dispatchDelivery)이 현관 outbox 글(conversation_id NULL)에 내리는 판정과 같다: 철회된 사람, 다른 사람이
      // 맡은 대화. 현관 글은 conversation_id가 없어 dispatchDelivery의 구독(active)·gap 갈래에 닿지 않으므로 여기서도 보지 않는다.
      // 두 판정이 같은 답을 내는지는 표 시험이 본다(test/front-reply-sender.test.ts).
      if ((await tx.query('SELECT 1 FROM denied_actors WHERE actor_id = $1', [input.actorId])).rows.length) return 'denied';
      const scope = inputScope(input);
      if (scope.kind !== 'channel'
        && (await tx.query('SELECT 1 FROM conversations WHERE id = $1 AND owner_id <> $2', [this.ports.store.scopeId(scope), input.actorId])).rows.length) return 'conversation';
      // 남은 lease가 전송 시한과 여유보다 짧으면 lost(놓고 다음 시도가 새로 잡는다).
      const leaseFloor = this.ports.now() + ADMIT_LEASE_RESERVE_MS;
      const marked = (await tx.query(`UPDATE front_reply_pages p SET dispatch_started = true, sent_digest = $4${shown === undefined ? '' : ', shown_digest = $6'}` + ' WHERE p.job_id = $1 AND p.page_index = $2'
        + " AND p.lease_token = $3 AND p.state = 'sending' AND p.lease_until > $5 AND p.external_id IS NULL AND (p.sent_digest IS NULL OR p.sent_digest = $4)"
        + ' AND NOT EXISTS (SELECT 1 FROM front_reply_pages o WHERE o.sent_digest = $4 AND (o.job_id <> p.job_id OR o.page_index <> p.page_index))'
        + ' RETURNING p.page_index', [job.jobId, index, token, digest, leaseFloor, ...(shown === undefined ? [] : [shown])])).rows.length === 1;
      if (!marked) return 'lost';
      // 마지막 await 뒤다. 그 사이 연결이 닫혔으면 표시를 되돌린다(던지면 트랜잭션이 되돌려진다).
      if (!channel.open()) throw new LinkClosed();
      return 'ok';
    });
  }

  // 이 연결의 실행 세대 권위 값과 DB에 남은 값 중 큰 값. 둘 다 모르면 null(지어내지 않는다).
  async #execution(channel: ReplyChannel, db: Pick<Database, 'query'>): Promise<number | null> {
    const known = [await knownExecutionGeneration(db), channel.execution()].flatMap(value => value.known ? [value.current] : []);
    return known.length ? Math.max(...known) : null;
  }

  async #pages(jobId: string): Promise<PageRow[]> {
    return (await this.ports.db.query<Record<string, unknown>>('SELECT page_index, state, page_digest, available_at::text AS available_at FROM front_reply_pages'
      + ' WHERE job_id = $1 ORDER BY page_index', [jobId])).rows.map(row => ({ index: num(row.page_index), state: String(row.state), digest: String(row.page_digest),
      availableAt: num(row.available_at) }));
  }

  // 처음 나눈 쪽을 한 번 적는다(쪽 수와 쪽 지문). 이미 적혔거나 확정됐으면 false.
  async #recordPages(jobId: string, digests: string[]): Promise<boolean> {
    return this.ports.db.transaction(async tx => {
      const now = this.ports.now();
      const set = (await tx.query("UPDATE front_output_jobs SET page_count = $2 WHERE job_id = $1 AND state = 'open' AND page_count IS NULL RETURNING job_id",
        [jobId, digests.length])).rows.length === 1;
      if (!set) return false;
      for (const [index, digest] of digests.entries()) {
        await tx.query("INSERT INTO front_reply_pages(job_id,page_index,delivery_key,page_digest,state,available_at,created_at) VALUES ($1,$2,$3,$4,'pending',$5,$5)",
          [jobId, index, replyDeliveryKey(jobId, index), digest, now]);
      }
      return true;
    });
  }

  // 보냈다. 모든 쪽이 sent면 같은 트랜잭션에서 작업을 posted로 확정한다.
  async #sent(jobId: string, index: number, externalId: string): Promise<void> {
    this.#counts.pages++;
    await this.ports.db.transaction(async tx => {
      await tx.query("UPDATE front_reply_pages SET state = 'sent', external_id = $3, lease_token = NULL, lease_until = NULL"
        + " WHERE job_id = $1 AND page_index = $2 AND state IN ('sending','unknown') AND external_id IS NULL", [jobId, index, externalId]);
      await this.#confirmPosted(tx, jobId);
    });
  }
  async #confirmPosted(tx: Pick<Database, 'query'>, jobId: string): Promise<boolean> {
    const done = (await tx.query("UPDATE front_output_jobs o SET state = 'confirmed', outcome = 'posted', settled_at = $2 WHERE o.job_id = $1 AND o.state = 'open'"
      + " AND o.page_count IS NOT NULL AND o.page_count = (SELECT count(*) FROM front_reply_pages p WHERE p.job_id = o.job_id AND p.state = 'sent') RETURNING job_id",
    [jobId, this.ports.now()])).rows.length === 1;
    if (done) { this.#counts.posted++; this.ports.log('olive_reply_posted', { job: jobId }); }
    return done;
  }
  // 발송을 시작하지 않은 우리 lease의 쪽을 놓는다(다시 잡을 수 있게).
  async #release(jobId: string, index: number, token: string): Promise<void> {
    await this.ports.db.query("UPDATE front_reply_pages SET state = 'pending', lease_token = NULL, lease_until = NULL WHERE job_id = $1 AND page_index = $2"
      + " AND lease_token = $3 AND state = 'sending' AND NOT dispatch_started", [jobId, index, token]);
  }
  async #unknown(jobId: string, index: number, token: string, externalId: string | null): Promise<void> {
    this.#counts.unknown++;
    this.ports.log('olive_reply_page_unknown', { job: jobId, page: index, id: externalId !== null });
    await this.ports.db.query("UPDATE front_reply_pages SET state = 'unknown', external_id = COALESCE($4, external_id), available_at = $5, lease_token = NULL, lease_until = NULL"
      + " WHERE job_id = $1 AND page_index = $2 AND lease_token = $3 AND state = 'sending'", [jobId, index, token, externalId, this.ports.now()]);
  }
  // 034 트리거가 받는 유일한 되돌림 꼴: 발송 중 쪽을 같은 UPDATE에서 발송 시작 거짓·pending·사유 discord_rate_limit·pause_count 1 증가
  // (앞 사유와 상관없이)·available_at 뒤로. 게시자의 429 길(deliveryState)은 이 표시를 비우므로 그대로 쓰지 않는다. sent_digest는 남긴다.
  async #rateLimited(jobId: string, index: number, token: string, until: number): Promise<void> {
    await this.ports.db.query("UPDATE front_reply_pages SET state = 'pending', dispatch_started = false, pause_reason = 'discord_rate_limit', pause_count = pause_count + 1,"
      + ' available_at = GREATEST(available_at + 1, $4), lease_token = NULL, lease_until = NULL'
      + " WHERE job_id = $1 AND page_index = $2 AND lease_token = $3 AND state = 'sending' AND dispatch_started AND external_id IS NULL", [jobId, index, token, until]);
  }

  // 시도의 끝을 장부에 적는다.
  async #finish(job: OpenReply, step: Step): Promise<void> {
    if (step.kind === 'stop') return;
    if (step.kind === 'posted') { await this.ports.db.transaction(tx => this.#confirmPosted(tx, job.jobId)); return; }
    if (step.kind === 'refuse') { await this.#refuse(job, step.code); return; }
    this.#counts.deferred.set(step.reason, (this.#counts.deferred.get(step.reason) ?? 0) + 1);
    // 미룰 때마다 시도 수 +1. 같은 사유면 연속 횟수 +1(상한 7), 다른 사유면 1. 다음 시각은 1초부터 두 배씩 60초까지, 끝 시각이 정해진 사유
    // (Discord 일시정지·조회 예산·429)는 그 시각. 다음 시각은 내려가지 않는다(034 트리거).
    await this.ports.db.transaction(async tx => {
      const row = (await tx.query<{ retry_reason: string | null; retry_count: number; next: string }>("SELECT retry_reason, retry_count, next_attempt_at::text AS next"
        + " FROM front_output_jobs WHERE job_id = $1 AND state = 'open' FOR UPDATE", [job.jobId])).rows[0];
      if (!row) return;
      const count = row.retry_reason === step.reason ? Math.min(num(row.retry_count) + 1, RETRY_COUNT_MAX) : 1;
      const now = this.ports.now();
      const at = step.until === undefined ? now + Math.min(this.#periods.retryMaxMs, this.#periods.retryMinMs * 2 ** (count - 1)) : Math.max(step.until, now + 1);
      await tx.query("UPDATE front_output_jobs SET attempts = attempts + 1, retry_reason = $2, retry_count = $3, next_attempt_at = GREATEST(next_attempt_at, $4)"
        + " WHERE job_id = $1 AND state = 'open'", [job.jobId, step.reason, count, at]);
    });
    if (step.reason !== 'acceptance_unknown') this.ports.log('olive_reply_deferred', { job: job.jobId, reason: step.reason });
  }

  // 거절로 확정한다. 같은 트랜잭션에서 아직 보내지 않은 쪽(pending, 발송을 시작하지 않은 sending)을 모두 blocked로 닫는다(게시자와 같은 까닭:
  // 뒤 쪽만 따로 나가지 않게). 이미 보낸 쪽이 있으면 감사 낱말은 front_reply_partial이고 원래 사유는 기록에 남긴다.
  // 관리자에게 낼 안내도 같은 트랜잭션에서 넣는다(noticeRefusal).
  async #refuse(job: Pick<OpenReply, 'jobId' | 'inputJobId'>, code: ReplyRefusal): Promise<void> {
    const { jobId } = job;
    const settled = await this.ports.db.transaction(async tx => {
      await tx.query("UPDATE front_reply_pages SET state = 'blocked', lease_token = NULL, lease_until = NULL WHERE job_id = $1"
        + " AND (state = 'pending' OR (state = 'sending' AND NOT dispatch_started))", [jobId]);
      const sent = (await tx.query("SELECT 1 FROM front_reply_pages WHERE job_id = $1 AND state = 'sent' LIMIT 1", [jobId])).rows.length > 0;
      const refusal = sent ? 'front_reply_partial' : code;
      const done = (await tx.query("UPDATE front_output_jobs SET state = 'confirmed', outcome = 'refused', refusal = $2, settled_at = $3 WHERE job_id = $1 AND state = 'open'"
        + ' RETURNING job_id', [jobId, refusal, this.ports.now()])).rows.length === 1;
      if (!done) return null;
      await noticeRefusal(tx, this.ports.store, job, code);
      return { refusal, sent };
    });
    if (!settled) return;
    this.#counts.refused.set(code, (this.#counts.refused.get(code) ?? 0) + 1);
    this.ports.log('olive_reply_refused', { job: jobId, reason: code, ...(settled.sent ? { partial: true } : {}) });
  }

  // lease 지난 발송 중 쪽: 발송을 시작했으면 Discord에 닿았을 수 있어 결과 모름, 아니면 다시 잡을 수 있게 pending(게시자 expire와 같은 규칙).
  // jobId를 주면 그 작업의 쪽만 돌린다.
  async #lapse(now: number, jobId?: string): Promise<void> {
    await this.ports.db.query("UPDATE front_reply_pages SET state = CASE WHEN dispatch_started THEN 'unknown' ELSE 'pending' END,"
      + ' available_at = CASE WHEN dispatch_started THEN $1 ELSE available_at END, lease_token = NULL, lease_until = NULL'
      + " WHERE state = 'sending' AND lease_until <= $1" + (jobId === undefined ? '' : ' AND job_id = $2'), jobId === undefined ? [now] : [now, jobId]);
  }

  // 기한(입력 원문의 만료)이 지난 열린 답 글. 먼저 결과 모름 쪽을 한 번 대조한다(#lastLook). 발송 중(lease 유효)인 쪽이 있으면 그 결과를 기다린다. 결과 모름이 남았으면 front_reply_unresolved,
  // 일부만 보냈으면 front_reply_partial, 아니면 input_expired. 감독이 다시 내도 받자마자 거절이라 중복이 없다.
  // 확정했거나 이미 확정돼 있으면 true, 발송 중인 쪽을 기다리면 false.
  // 함정: 발송 루프와 정리 박자는 따로 돌아 이 함수가 정리 박자의 lease 정리보다 먼저 올 수 있다. 전송 뒤 결과를 적지 못해 sending에 남은 쪽은
  // 대조(unknown만 본다)를 거치지 않고 닫혀 실제 메시지가 있어도 거절로 굳으므로, 대조 전에 이 작업의 쪽에 같은 lease 규칙을 먼저 건다.
  // 확정도 같은 시각으로 lease를 본다: 시각을 다시 읽으면 그 사이 lease가 지난 쪽이 대조 없이 닫힌다(그 쪽은 기다림으로 남아 다음에 돌린다).
  async #expire(jobId: string): Promise<boolean> {
    const now = this.ports.now();
    await this.#lapse(now, jobId);
    await this.#lastLook(jobId);
    const settled = await this.ports.db.transaction(async tx => {
      const open = (await tx.query<{ input_job_id: string }>("SELECT input_job_id FROM front_output_jobs WHERE job_id = $1 AND state = 'open'"
        + ' AND deadline_at <= $2 FOR UPDATE', [jobId, now])).rows[0];
      if (!open) return 'gone' as const;
      const states = (await tx.query<{ state: string; started: boolean; lease: string | null }>('SELECT state, dispatch_started AS started,'
        + ' lease_until::text AS lease FROM front_reply_pages WHERE job_id = $1', [jobId])).rows;
      if (states.some(page => page.state === 'sending' && page.lease !== null && num(page.lease) > now)) return null;
      const unresolved = states.some(page => page.state === 'unknown' || (page.state === 'sending' && page.started));
      const sent = states.some(page => page.state === 'sent');
      await tx.query("UPDATE front_reply_pages SET state = 'blocked', lease_token = NULL, lease_until = NULL WHERE job_id = $1 AND state IN ('pending','sending','unknown')", [jobId]);
      const refusal = unresolved ? 'front_reply_unresolved' : sent ? 'front_reply_partial' : 'input_expired';
      await tx.query("UPDATE front_output_jobs SET state = 'confirmed', outcome = 'refused', refusal = $2, settled_at = $3 WHERE job_id = $1 AND state = 'open'",
        [jobId, refusal, now]);
      await noticeRefusal(tx, this.ports.store, { jobId, inputJobId: open.input_job_id }, refusal);
      return refusal;
    });
    if (settled === null) return false;
    if (settled === 'gone') return true;
    this.#counts.refused.set(settled, (this.#counts.refused.get(settled) ?? 0) + 1);
    this.ports.log('olive_reply_refused', { job: jobId, reason: settled });
    return true;
  }

  // 결과 모름 쪽의 대조. 메시지 ID를 받은 쪽은 그 ID로 확정하고, 없는 쪽은 표식 검색으로만 확정한다. 못 찾으면 다시 보내지 않고 검색 간격을
  // 늘린다(한정된 검색의 빈손은 없다는 증거가 아니다). 기한이 지나면 #expire가 마지막으로 한 번 대조한 뒤 닫는다.
  async #reconcile(now: number): Promise<void> {
    const rows = (await this.ports.db.query<Record<string, unknown>>('SELECT p.job_id, p.page_index, p.external_id, p.pause_reason, p.pause_count, i.channel_id'
      + ' FROM front_reply_pages p JOIN front_output_jobs o ON o.job_id = p.job_id LEFT JOIN front_input_jobs i ON i.job_id = o.input_job_id'
      + " WHERE p.state = 'unknown' AND o.deadline_at > $1 AND (p.external_id IS NOT NULL OR COALESCE(p.reconcile_after, 0) <= $1)"
      + ' ORDER BY (p.external_id IS NOT NULL) DESC, p.created_at, p.job_id, p.page_index LIMIT 20', [now])).rows;
    let limited = false;
    for (const row of rows) {
      const jobId = String(row.job_id);
      const index = num(row.page_index);
      if (typeof row.external_id === 'string') { await this.#resolved(jobId, index, row.external_id); continue; }
      if (await this.#search(jobId, index, row, now, limited) === 'rate') limited = true;
    }
  }

  // 기한 거절 직전의 대조. 대조 박자는 기한 전 쪽만 보므로, 기한 직전에 결과 모름이 된 쪽은 이것이 없으면 한 번도 찾지 않고 닫힌다.
  // 받은 ID가 있는 쪽은 그 ID로 확정하고, 없는 쪽은 아직 한 번도 찾지 않았을 때만 표식으로 한 번 찾는다(이미 찾은 쪽은 반복하지 않는다).
  // 함정: Discord READY 전이거나 일시정지·429면 찾지 못한 채 닫힌다(기한 뒤 작업을 열어 두지 않는다).
  async #lastLook(jobId: string): Promise<void> {
    const now = this.ports.now();
    const rows = (await this.ports.db.query<Record<string, unknown>>('SELECT p.page_index, p.external_id, p.pause_reason, p.pause_count, i.channel_id'
      + ' FROM front_reply_pages p JOIN front_output_jobs o ON o.job_id = p.job_id LEFT JOIN front_input_jobs i ON i.job_id = o.input_job_id'
      + " WHERE p.job_id = $1 AND p.state = 'unknown' AND o.state = 'open' ORDER BY p.page_index", [jobId])).rows;
    for (const row of rows) {
      const index = num(row.page_index);
      if (typeof row.external_id === 'string') { await this.#resolved(jobId, index, row.external_id); continue; }
      if (row.pause_reason === 'marker_not_found') continue;
      if (await this.#search(jobId, index, row, now) === 'rate') return;
    }
  }

  // 외부 ID 없는 결과 모름 쪽의 표식 검색 한 번. 찾으면 그 ID로 확정, 못 찾으면 다시 보내지 않고 검색 간격을 늘린다.
  // Discord READY 전·일시정지 중이면 찾지 않는다. 429면 'rate'(이 박자의 검색을 멈춘다). limited는 이 박자가 이미 429를 받았다는 뜻이다.
  // ref 없이 보낸 쪽을 이미 받은 nonce가 짚으면 Discord를 읽지 않으므로 일시정지나 429와 상관없이 확정한다. ref를 끈 봇은 429를 받은 박자에
  // ref를 단 쪽도 그렇게 한다: 앞 행이 박자마다 429를 받으면 뒤 행의 차례가 오지 않는다.
  async #search(jobId: string, index: number, row: Record<string, unknown>, now: number, limited = false): Promise<'done' | 'rate'> {
    const rest = this.ports.discord();
    const channel = typeof row.channel_id === 'string' ? row.channel_id : null;
    if (!rest || channel === null) return 'done';
    const lookup = this.ports.lookup;
    const post = this.#post(jobId, index, channel);
    let found: { id: string } | undefined;
    const bare = lookup?.bare(post) === true;
    let filled: Found | undefined = bare || (limited && this.ports.withoutRef) ? lookup?.received(post) : undefined;
    if (!filled && (limited || await this.ports.store.discordPauseUntil(channel) > now)) return 'done';
    try {
      if (!filled && !bare) found = await rest.findDelivery(channel, post.nonce, 'message');
      if (!found) filled ??= await lookup?.find(post);
    } catch (error) {
      if (error instanceof RateLimited) { await this.ports.store.recordRateLimit(error, channel); return 'rate'; }
      found = undefined;
    }
    if (found && DISCORD_ID.test(found.id)) {
      if (await this.#resolved(jobId, index, found.id)) lookup?.placed(post, found.id, 'ref');
      return 'done';
    }
    if (lookup && filled) {
      const claim = filled;
      if (await this.#resolved(jobId, index, claim.id, tx => lookup.claimable(tx, post, claim))) { lookup.filled(post, claim); return 'done'; }
    }
    const count = row.pause_reason === 'marker_not_found' ? Math.min(num(row.pause_count) + 1, SEARCH_COUNT_MAX) : 1;
    await this.ports.db.query("UPDATE front_reply_pages SET pause_reason = 'marker_not_found', pause_count = $3, reconcile_after = $4"
      + " WHERE job_id = $1 AND page_index = $2 AND state = 'unknown' AND external_id IS NULL",
    [jobId, index, count, now + Math.min(this.#periods.searchMaxMs, this.#periods.retryMinMs * 2 ** (count - 1))]);
    return 'done';
  }
  #post(jobId: string, index: number, channel: string): Post {
    return { ref: { table: 'reply', jobId, index }, kind: index === 0 ? 'reply_first' : 'reply_next', nonce: replyMarker(jobId, index), channel };
  }
  // guard는 확정하는 트랜잭션 안에서 본다. 거짓이면 아무것도 바꾸지 않는다. 이 호출이 쪽을 확정했을 때만 true다.
  // 함정: 발송 루프와 정리 박자가 같은 쪽을 함께 찾을 수 있다. 늦은 쪽은 바꾼 행이 없다.
  async #resolved(jobId: string, index: number, externalId: string, guard?: (tx: Pick<Database, 'query'>) => Promise<boolean>): Promise<boolean> {
    const done = await this.ports.db.transaction(async tx => {
      if (guard && !await guard(tx)) return false;
      const changed = (await tx.query("UPDATE front_reply_pages SET state = 'sent', external_id = $3 WHERE job_id = $1 AND page_index = $2 AND state = 'unknown'"
        + ' AND (external_id IS NULL OR external_id = $3) RETURNING page_index', [jobId, index, externalId])).rows.length === 1;
      await this.#confirmPosted(tx, jobId);
      return changed;
    });
    if (done) this.#counts.reconciled++;
    return done;
  }
}
