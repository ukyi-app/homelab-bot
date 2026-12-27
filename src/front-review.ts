// 올리브의 PR 리뷰 후보를 리뷰 App으로 PR에 다는 게시기. 039의 열린 행을 하나씩 골라 감독에 내용을 다시 묻고, 관리자가 부탁한 글의 PR과 지금의 PR에
// 대조한 뒤 COMMENT 리뷰 하나를 달고 부탁한 스레드에 요약 하나를 낸다. 승인, 변경 요청, 병합은 보낼 수 없다(review.ts의 restrictGitHubWrite).
// FRONT_REVIEW가 켜지고 조건이 맞을 때만 조립한다. 옛 자동 리뷰(REVIEW_ENABLED)의 표와 루프는 쓰지 않고 함수만 가져온다.
// 후보 하나에 리뷰가 하나인 근거 셋. 봇이 둘 겹쳐 떠도 같다.
//   선점: 행을 고르는 UPDATE가 시도 번호(attempts)와 만료를 적고, 뒤의 쓰기와 확정은 그 번호가 아직 자기 것일 때만 한다.
//   시작: 리뷰 요청은 "시작했다"를 커밋한 뒤에만 나간다(#permit). 시작을 적은 행은 다시 보내지 않고 찾기만 한다(#locate).
//   표식: 본문의 표식은 작업 ID에서 정해진다. 작업 ID는 밖에 나가지 않아 달기 전에는 누구도 같은 표식을 쓸 수 없다. 같은 후보가 다른 작업으로 다시 오면
//   장부에서 앞 작업을 찾는다(#earlier).
import { z } from 'zod';
import { isWriteBlocked } from './blocked-repositories.js';
import { DEFAULTS, Denied, PolicyUnavailable } from './contracts.js';
import { CommitWithdrawn } from './database.js';
import type { Database } from './database.js';
import { CandidateReader, LOST, candidateActor, candidateInput } from './front-candidate.js';
import type { CandidateHalt } from './front-candidate.js';
import { inputById, inputScope, inputWithdrawn } from './front-input-jobs.js';
import type { InputJob } from './front-input-jobs.js';
import type { FrontOliveDesk } from './front-olive-desk.js';
import type { ReplyChannel } from './front-reply-sender.js';
import { readReviewContent } from './front-review-content.js';
import type { ReviewContent } from './front-review-content.js';
import { frontReviewScan } from './front-review-scan.js';
import { REVIEW_TEXT, renderReview, reviewPosted } from './front-review-text.js';
import type { ReviewSummary } from './front-review-text.js';
import type { GitHubAppCredentials } from './github-app.js';
import { githubReviewIO, policyRepositories } from './github-review-io.js';
import type { Log } from './log.js';
import { OutboundRefused } from './outbound.js';
import type { PublicScan } from './outbound.js';
import type { PolicyGate } from './policy.js';
import { GitHubError, RestrictedGitHub, ReviewPolicySource, reviewMarker, reviewPublicScan } from './review.js';
import type { GitHubReader, ReviewContext } from './review.js';
import { pullReferences, samePull, writtenPulls } from './review-request.js';
import { intakeOpen, readStopLedger } from './stop-ledger.js';
import { REVIEW_POSTED_KEY, REVIEW_SAY_KEY } from './store.js';
import type { Store } from './store.js';

const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;
const RETRY_COUNT_MAX = 7;
// 한 시도의 선점. GitHub 요청 하나의 시한(30초)과 그 앞의 토큰 발급을 합친 것보다 길어야 한다.
const LEASE_MS = 120_000;
// 쓰기 직전 확인 트랜잭션의 시한. 입력 행과 정지 원장을 잠그므로 짧게 둔다.
const PERMIT_MS = 3_000;
// 리뷰 요청의 답을 잃은 뒤 "리뷰가 없다"는 조회를 믿을 때까지. 요청의 시한이 30초라 그 뒤에 GitHub이 처리를 마치고도 남는다.
export const REVIEW_SETTLE_MS = 10 * 60_000;

// 확정하는 실패의 이름표와 낼 글. null은 내지 않는다: 관리자가 거뒀거나, 멈춘 동안이거나, 말할 상대나 곳이 없다(front-reply-notice.ts와 같은 규칙).
export const REVIEW_REFUSALS = Object.freeze({
  unknown_input: null, input_refused: null, input_withdrawn: null, denied: null, intake_closed: null,
  generation_mismatch: 'failed', candidate_unavailable: 'failed', candidate_rejected: 'failed', content_invalid: 'failed',
  source_gone: 'source', link_missing: 'linkMissing', link_ambiguous: 'linkAmbiguous', link_mismatch: 'linkMismatch',
  repository_denied: 'repository', not_public: 'notPublic', pull_missing: 'missing', pull_closed: 'closed', pull_from_fork: 'fork', head_moved: 'moved',
  public_check: 'secret', publish_limit: 'limit', github_rejected: 'github', expired: 'expired', review_lost: 'lost',
} satisfies Record<string, keyof typeof REVIEW_TEXT | null>);
export type ReviewRefusal = keyof typeof REVIEW_REFUSALS;
type Step =
  | { kind: 'posted'; summary: ReviewSummary; found: boolean }
  | { kind: 'refuse'; code: ReviewRefusal; detail?: string }
  // unsent: 시작을 적었지만 리뷰가 달리지 않은 것이 확실하다. 시작을 지워 다시 보낼 수 있게 한다. flat: 다음에는 줄 댓글 없이 보낸다. ask: 관리자에게 확인을 부탁한다.
  | { kind: 'defer'; reason: string; until?: number; detail?: string; unsent?: boolean; flat?: boolean; ask?: boolean };
type Defer = Extract<Step, { kind: 'defer' }>;
const refuse = (code: ReviewRefusal, detail?: string): Step => ({ kind: 'refuse', code, ...(detail ? { detail } : {}) });
const defer = (reason: string, extra: Omit<Defer, 'kind' | 'reason'> = {}): Step => ({ kind: 'defer', reason, ...extra });

const Pull = z.object({ number: z.number().int(), state: z.string(), head: z.object({ sha: z.string(), repo: z.object({ id: z.number().int() }).nullable() }),
  base: z.object({ repo: z.object({ id: z.number().int(), full_name: z.string(), private: z.boolean() }) }) });
const Reviews = z.array(z.object({ body: z.string().nullable(), commit_id: z.string().nullable() }));

export interface ReviewerPorts {
  db: Pick<Database, 'query' | 'transaction'>;
  link: { replyChannel(): ReplyChannel | null };
  gate: PolicyGate;
  store: Pick<Store, 'enqueue'>;
  desk: Pick<FrontOliveDesk, 'request'>;
  app: GitHubAppCredentials;
  now: () => number;
  log: Log;
  send?: typeof fetch;
}

interface OpenReview {
  jobId: string; inputJobId: string; digest: string; runId: string | null; stopGeneration: number; executionGeneration: number; deadlineAt: number;
  attempt: number; inline: boolean; startedAt: number | null; summary: ReviewSummary | null;
  // 이 시도의 선점이 끝나는 때. 늘릴 때마다 표와 함께 고친다.
  leaseUntil: number;
}
const FACTS = 'repository, repo_id, pr_number, head_commit, verdict, p0, p1, p2, p3';
const Num = z.string().regex(/^[0-9]{1,16}$/).transform(Number).refine(Number.isSafeInteger);
const Row = z.object({ job_id: z.string(), input_job_id: z.string(), candidate_digest: z.string(), run_id: z.string().nullable(), stop_generation: Num, execution_generation: Num, deadline_at: Num,
  attempts: z.number(), inline: z.boolean(), started_at: Num.nullable(), repository: z.string().nullable(), repo_id: Num.nullable(), pr_number: z.number().nullable(), head_commit: z.string().nullable(),
  verdict: z.enum(['pass', 'changes_requested', 'cannot_review']).nullable(), p0: z.number().nullable(), p1: z.number().nullable(), p2: z.number().nullable(), p3: z.number().nullable() });
function reviewOf(raw: unknown, leaseUntil: number): OpenReview {
  const row = Row.parse(raw);
  const { repository, repo_id: repoId, pr_number: number, head_commit: head, verdict, p0, p1, p2, p3 } = row;
  const summary = repository === null || repoId === null || number === null || head === null || verdict === null || p0 === null || p1 === null || p2 === null || p3 === null ? null
    : { repository, repoId, number, head, verdict, counts: { P0: p0, P1: p1, P2: p2, P3: p3 } };
  return { jobId: row.job_id, inputJobId: row.input_job_id, digest: row.candidate_digest, runId: row.run_id, stopGeneration: row.stop_generation, executionGeneration: row.execution_generation,
    deadlineAt: row.deadline_at, attempt: row.attempts, inline: row.inline, startedAt: row.started_at, summary, leaseUntil };
}
const summaryOf = (content: ReviewContent): ReviewSummary => ({ repository: content.repository, repoId: content.repository_id, number: content.number, head: content.head_commit, verdict: content.verdict, counts: content.counts });
const factsOf = ({ repository, repoId, number, head, verdict, counts }: ReviewSummary) => [repository, repoId, number, head, verdict, counts.P0, counts.P1, counts.P2, counts.P3];
const markerKey = (jobId: string): string => `front-review:${jobId}`;

// 아직 아무것도 보내지 않았을 때의 실패. 다시 해도 같은 답인 것만 확정한다.
function unsentFailure(error: unknown, now: number): Step {
  if (error instanceof GitHubError) {
    if (error.status === 404) return refuse('pull_missing');
    // 401은 받아 둔 토큰이 죽은 것이라 다음 시도가 새로 받는다.
    if ([403, 422].includes(error.status) && !error.retryAfterMs) return refuse('github_rejected', `http_${error.status}`);
    return defer('github', { detail: `http_${error.status}`, ...(error.retryAfterMs ? { until: now + error.retryAfterMs } : {}) });
  }
  if (error instanceof Denied) return refuse('repository_denied');
  if (error instanceof PolicyUnavailable) return defer('policy_unavailable');
  return defer('internal', { detail: error instanceof Error ? error.name : 'unknown' });
}

export class FrontReviewer {
  readonly #policy: ReviewPolicySource;
  readonly #reader: GitHubReader;
  readonly #github: RestrictedGitHub;
  readonly #candidates: CandidateReader;
  readonly #counts = new Map<string, number>();

  constructor(private readonly ports: ReviewerPorts) {
    // 정책의 리뷰 절에 있는 저장소만 토큰을 받는다. 옛 리뷰 스위치를 함께 보는 GatedReviewPolicy를 쓰지 않는다: 그 스위치가 꺼져 있어도 이 게시기는 돈다.
    this.#policy = new ReviewPolicySource(ports.gate);
    const io = githubReviewIO({ app: ports.app, repositories: policyRepositories(this.#policy), now: ports.now, ...(ports.send ? { send: ports.send } : {}) });
    this.#reader = io.reader;
    this.#github = new RestrictedGitHub(io.transport);
    this.#candidates = new CandidateReader(ports.now);
  }

  // 한 바퀴. 시작한 행의 찾기와 기한이 지난 행의 마무리는 감독 연결이 없어도 한다.
  async step(): Promise<boolean> {
    const channel = this.ports.link.replyChannel();
    const job = await this.#claim(this.ports.now(), channel !== null);
    if (!job) return false;
    let step: Step;
    try {
      if (job.startedAt !== null) step = await this.#locate(job, job.startedAt);
      else if (this.ports.now() >= job.deadlineAt) step = refuse('expired');
      else step = await this.#attempt(job, channel!);
    } catch (error) { step = unsentFailure(error, this.ports.now()); }
    await this.#finish(job, step);
    return true;
  }

  metrics(): string {
    return [...this.#counts].sort().map(([key, n]) => {
      const [result, reason] = key.split('|');
      return `homelab_bot_olive_review_total{result="${result}",reason="${reason}"} ${n}\n`;
    }).join('');
  }

  // 고르는 것과 선점이 한 문장이다. 선점이 살아 있는 행은 기한이 지났어도 고르지 않는다: 그 시도가 리뷰를 보내는 중일 수 있다.
  async #claim(now: number, linked: boolean): Promise<OpenReview | undefined> {
    const row = (await this.ports.db.query('UPDATE front_reviews r SET attempts = r.attempts + 1, lease_until = $2::bigint FROM front_output_jobs o WHERE o.job_id = r.job_id AND r.job_id = ('
      + "SELECT w.job_id FROM front_reviews w JOIN front_output_jobs j ON j.job_id = w.job_id WHERE j.state = 'open' AND (w.lease_until IS NULL OR w.lease_until <= $1::bigint)"
      + ' AND ((w.next_attempt_at <= $1::bigint AND ($3::boolean OR w.started_at IS NOT NULL)) OR (j.deadline_at <= $1::bigint AND w.started_at IS NULL))'
      + ' ORDER BY w.next_attempt_at, j.received_at, w.job_id LIMIT 1 FOR UPDATE OF w SKIP LOCKED)'
      + ' RETURNING r.job_id, o.input_job_id, o.candidate_digest, o.run_id, o.stop_generation::text, o.execution_generation::text, o.deadline_at::text, r.attempts, r.inline, r.started_at::text,'
      + ' r.repository, r.repo_id::text, r.pr_number, r.head_commit, r.verdict, r.p0, r.p1, r.p2, r.p3', [now, now + LEASE_MS, linked])).rows[0];
    return row && reviewOf(row, now + LEASE_MS);
  }
  // 이 시도가 아직 이 행을 쥐고 있으면 선점을 늘린다. 만료된 선점은 잃은 것으로 본다.
  async #hold(db: Pick<Database, 'query'>, job: OpenReview): Promise<boolean> {
    const now = this.ports.now();
    const held = (await db.query("UPDATE front_reviews r SET lease_until = $3::bigint FROM front_output_jobs o WHERE r.job_id = $1 AND o.job_id = r.job_id AND o.state = 'open' AND r.attempts = $2"
      + ' AND r.lease_until > $4::bigint RETURNING r.job_id', [job.jobId, job.attempt, now + LEASE_MS, now])).rows.length === 1;
    if (held) job.leaseUntil = now + LEASE_MS;
    return held;
  }

  // ---- 확인 ----

  async #attempt(job: OpenReview, channel: ReplyChannel): Promise<Step> {
    const input = await candidateInput(this.ports.db, job, channel);
    if ('kind' in input) return input;
    const denied = await candidateActor(this.ports.gate, input);
    if (denied) return denied;
    const fetched = await this.#candidates.read(job.digest, channel, () => this.#hold(this.ports.db, job));
    if ('kind' in fetched) return fetched;
    const content = readReviewContent(fetched.bytes);
    if (!content) return refuse('content_invalid');
    const asked = await this.#asked(input, content);
    if (asked) return asked;

    const context = await this.#policy.current();
    const repo = context.review.repositories.find(each => each.fullName === content.repository && each.id === content.repository_id);
    const limits = context.review.publish;
    if (!repo || !limits || isWriteBlocked(repo.fullName, repo.id)) return refuse('repository_denied');
    if (repo.visibility !== 'public') return refuse('not_public');
    const scan = frontReviewScan(reviewPublicScan(context.review, [job.jobId, job.inputJobId, job.digest, context.revision, ...(job.runId ? [job.runId] : [])]));
    // 달 글은 문단을 접고 글자를 끼워 넣은 것이라 받은 글 그대로도 본다. 상한에 걸려 싣지 않는 지적까지 본다.
    const fields = (['path', 'title', 'detail'] as const).map(name => content.findings.map(finding => finding[name] ?? ''));
    if (scan(fields.flat(), { values: content.findings.flatMap(({ path, title, detail }) => [path, title ?? '', detail ?? '']), fields })) return refuse('public_check');
    const rendered = renderReview(content, limits, markerKey(job.jobId), job.inline);
    if (!rendered) return refuse('publish_limit');

    const earlier = await this.#earlier(job, summaryOf(content));
    // PR은 보내기 바로 앞에서 읽는다. 위의 조회보다 먼저 읽으면 그사이에 올라온 커밋을 놓친다.
    const pull = Pull.parse(await this.#reader.pullRequest(repo.fullName, content.number));
    const { base, head } = pull;
    if (pull.number !== content.number || base.repo.id !== repo.id || base.repo.full_name !== repo.fullName) return refuse('repository_denied', 'pull_repository');
    if (base.repo.private) return refuse('not_public');
    if (pull.state !== 'open') return refuse('pull_closed');
    if (head.repo?.id !== repo.id) return refuse('pull_from_fork');
    if (head.sha !== content.head_commit) return refuse('head_moved');
    if (earlier) return { kind: 'posted', summary: summaryOf(content), found: true };
    return this.#post({ job, channel, input, content, context, scan, rendered });
  }

  // 후보의 PR이 관리자가 그 글에 적은 PR인가. 후보는 남의 코드를 읽은 모델에서 나왔으므로 달 곳을 후보에게서 받지 않는다.
  async #asked(input: InputJob, content: ReviewContent): Promise<Step | null> {
    // 경보가 만든 입력에는 관리자의 말이 없다.
    if (input.source !== 'admin') return refuse('link_missing');
    let source: Awaited<ReturnType<FrontOliveDesk['request']>>;
    try { source = await this.ports.desk.request(input); } catch (error) { return defer('source_unreadable', { detail: error instanceof Error ? error.name : 'unknown' }); }
    if (source.state !== 'text') return source.state === 'gone' ? refuse('source_gone') : defer('source_unready');
    const [first, ...rest] = writtenPulls(source.text);
    if (!first) return refuse('link_missing');
    // 다른 사이트의 주소 안에 든 PR은 달 근거가 못 되지만, 어느 PR인지 흐리는 근거는 된다.
    if ([...rest, ...pullReferences(source.text)].some(each => !samePull(each, first))) return refuse('link_ambiguous');
    const [owner, repo] = content.repository.split('/') as [string, string];
    return samePull(first, { owner, repo, number: content.number }) ? null : refuse('link_mismatch');
  }

  // ---- 달기와 찾기 ----

  async #post({ job, channel, input, content, context, scan, rendered }: { job: OpenReview; channel: ReplyChannel; input: InputJob; content: ReviewContent; context: ReviewContext;
    scan: PublicScan; rendered: NonNullable<ReturnType<typeof renderReview>> }): Promise<Step> {
    const summary = summaryOf(content);
    let started = false;
    let stopped: CandidateHalt | Step | null = null;
    try {
      await this.#github.createReview({ method: 'POST', path: `/repos/${content.repository}/pulls/${content.number}/reviews`,
        body: { commit_id: content.head_commit, event: 'COMMENT', body: rendered.body, comments: rendered.comments } },
      { repository: content.repository, pr: content.number, head: content.head_commit },
      { policyRevision: context.revision, scan, revision: async () => (await this.#policy.current()).revision, ledger: { admit: async () => {
        try { stopped = await candidateActor(this.ports.gate, input) ?? await this.#permit(job, channel, summary); }
        catch (error) { stopped = defer(error instanceof CommitWithdrawn ? 'disconnected' : 'gate_unreadable'); }
        started = stopped === null;
        return started;
      } },
      ready: () => {
        stopped = this.#late(job, channel);
        if (stopped) throw new Denied();
      } });
      return { kind: 'posted', summary, found: false };
    } catch (error) {
      if (stopped) return stopped;
      if (error instanceof OutboundRefused) return error.reason === 'public_check' ? refuse('public_check') : error.reason === 'policy_changed' ? defer('policy_changed') : refuse('github_rejected', `outbound_${error.reason}`);
      // 답을 잃었거나 GitHub이 처리하다 실패했다. 달렸을 수 있으므로 다시 보내지 않고 찾는다.
      if (started && (!(error instanceof GitHubError) || error.status >= 500 || error.status === 408)) return defer('review_unknown', { detail: error instanceof GitHubError ? `http_${error.status}` : 'response' });
      // 어느 줄이 틀렸는지는 답에 확실히 나오지 않는다. 줄 댓글을 모두 본문으로 옮겨 한 번 더 보낸다.
      if (started && error instanceof GitHubError && error.status === 422 && rendered.comments.length) return defer('line_rejected', { unsent: true, flat: true, until: this.ports.now() });
      const step = error instanceof GitHubError && error.status === 404 ? refuse('github_rejected', 'http_404') : unsentFailure(error, this.ports.now());
      return step.kind === 'defer' ? { ...step, unsent: true } : step;
    }
  }
  // 시작을 커밋한 뒤 요청을 내기 바로 앞에서, 기다림 없이 본다. COMMIT의 답을 오래 기다린 사이 선점이 끝났으면 다른 시도가 이 행을 끝내고 같은 후보의
  // 다음 작업까지 달았을 수 있다. 요청은 나가지 않았으므로, 행이 아직 이 시도의 것이면 시작을 지운다(#finish가 시도 번호로 가른다).
  #late(job: OpenReview, channel: ReplyChannel): Step | null {
    const now = this.ports.now();
    if (now >= job.leaseUntil) return { ...LOST, unsent: true };
    if (now >= job.deadlineAt) return refuse('expired');
    return channel.open() ? null : defer('disconnected', { unsent: true });
  }

  // 보내기 직전의 허가. 선점, 기한, 입력, 정지와 두 세대, 연결을 한 트랜잭션에서 보고 같은 트랜잭션에서 시작을 적는다.
  // 함정: 이 COMMIT과 실제 전송 사이에 온 취소와 정지는 시작보다 뒤의 일이다. 리뷰는 달린다.
  async #permit(job: OpenReview, channel: ReplyChannel, summary: ReviewSummary): Promise<CandidateHalt | Step | null> {
    let passed = false;
    return this.ports.db.transaction(async tx => {
      if (!await this.#hold(tx, job)) return LOST;
      if (this.ports.now() >= job.deadlineAt) return refuse('expired');
      const gate = await candidateInput(tx, job, channel, true);
      if ('kind' in gate) return gate;
      if ((await tx.query('SELECT 1 FROM denied_actors WHERE actor_id = $1', [gate.actorId])).rows.length) return refuse('denied');
      // 같은 후보를 실은 다른 작업이 먼저 시작했으면 기다렸다가 그 리뷰를 찾는다. 잠금은 두 작업이 서로를 못 본 채 함께 시작하지 않게 한다.
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`front-review:${job.digest}`]);
      const rival = (await tx.query('SELECT 1 FROM front_reviews r JOIN front_output_jobs o ON o.job_id = r.job_id WHERE o.candidate_digest = $1 AND r.job_id <> $2 AND r.started_at IS NOT NULL'
        + " AND (o.state = 'open' OR o.outcome = 'posted') LIMIT 1", [job.digest, job.jobId])).rows.length > 0;
      if (rival) return defer('review_busy');
      await tx.query(`UPDATE front_reviews SET started_at = $2, (${FACTS}) = ROW($3, $4::bigint, $5::integer, $6, $7, $8::integer, $9::integer, $10::integer, $11::integer) WHERE job_id = $1`, [job.jobId, this.ports.now(), ...factsOf(summary)]);
      passed = true;
      return null;
    // 지난 것으로 본 뒤 연결이 닫혔거나 기한이 지났으면 COMMIT하지 않는다. 그 앞의 거절에는 걸지 않는다: 까닭이 연결 끊김으로 바뀐다.
    }, { expiresAt: performance.now() + PERMIT_MS, now: () => performance.now(), commitIf: () => !passed || (channel.open() && this.ports.now() < job.deadlineAt) });
  }

  // 시작을 적은 행. 다시 보내지 않고 찾기만 한다. 조회하지 못한 것은 리뷰가 없다는 뜻이 아니므로 확정하지 않는다.
  async #locate(job: OpenReview, startedAt: number): Promise<Step> {
    const summary = job.summary!;
    let found: boolean;
    try { found = await this.#exists(summary, [job.jobId]); }
    catch (error) {
      const wait = error instanceof GitHubError ? error.retryAfterMs : 0;
      return defer('review_unreadable', { ...(wait ? { until: this.ports.now() + wait } : {}), detail: error instanceof GitHubError ? `http_${error.status}` : error instanceof Error ? error.name : 'unknown', ask: this.ports.now() >= job.deadlineAt });
    }
    if (found) return { kind: 'posted', summary, found: true };
    return this.ports.now() - startedAt >= REVIEW_SETTLE_MS ? refuse('review_lost') : defer('review_unknown');
  }
  // 같은 후보를 실은 앞 작업이 이미 달았는가. 장부의 성공을 믿고, 못 달았다고 끝난 작업은 늦게 달렸을 수 있어 PR에서 그 표식을 찾는다.
  async #earlier(job: OpenReview, summary: ReviewSummary): Promise<boolean> {
    const rows = (await this.ports.db.query<{ job_id: string; outcome: string | null }>('SELECT r.job_id, o.outcome FROM front_reviews r JOIN front_output_jobs o ON o.job_id = r.job_id'
      + ' WHERE o.candidate_digest = $1 AND r.job_id <> $2 AND r.started_at IS NOT NULL', [job.digest, job.jobId])).rows;
    return rows.some(row => row.outcome === 'posted') || (rows.length > 0 && this.#exists(summary, rows.map(row => row.job_id)));
  }
  // 이 작업들이 그 커밋에 단 리뷰가 PR에 있는가. 끝까지 읽지 못했으면 던진다.
  async #exists({ repository, number, head }: ReviewSummary, jobIds: readonly string[]): Promise<boolean> {
    const markers = jobIds.map(jobId => reviewMarker(markerKey(jobId)));
    for (let page = 1; page <= DEFAULTS.recoveryPages; page++) {
      const reviews = Reviews.parse(await this.#reader.reviews(repository, number, page));
      if (reviews.some(review => review.commit_id === head && markers.some(marker => review.body?.includes(marker)))) return true;
      if (reviews.length < 100) return false;
    }
    throw new Error('review_list_too_long');
  }

  // ---- 끝내기 ----

  async #finish(job: OpenReview, step: Step): Promise<void> {
    const reason = step.kind === 'posted' ? (step.found ? 'found' : '') : step.kind === 'refuse' ? step.code : step.reason;
    const written = await this.ports.db.transaction(async tx => {
      const row = (await tx.query<{ retry_reason: string | null; retry_count: number }>("SELECT r.retry_reason, r.retry_count FROM front_reviews r JOIN front_output_jobs o ON o.job_id = r.job_id"
        + " WHERE r.job_id = $1 AND o.state = 'open' AND r.attempts = $2 FOR UPDATE", [job.jobId, job.attempt])).rows[0];
      if (!row) return false;
      const now = this.ports.now();
      if (step.kind === 'defer') {
        const count = row.retry_reason === reason ? Math.min(row.retry_count + 1, RETRY_COUNT_MAX) : 1;
        const at = step.until ?? now + Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (count - 1));
        await tx.query('UPDATE front_reviews SET retry_reason = $2, retry_count = $3, next_attempt_at = $4, lease_until = NULL, inline = inline AND $5::boolean,'
          + ' started_at = CASE WHEN $6::boolean THEN NULL ELSE started_at END WHERE job_id = $1', [job.jobId, reason, count, Math.max(at, now), !step.flat, step.unsent === true]);
        if (step.ask) await this.#say(tx, job, REVIEW_TEXT.unresolved, `${REVIEW_SAY_KEY}check:${job.inputJobId}:${job.jobId}`);
        return true;
      }
      const summary = step.kind === 'posted' ? step.summary : null;
      await tx.query('UPDATE front_reviews SET lease_until = NULL WHERE job_id = $1', [job.jobId]);
      if (summary) await tx.query(`UPDATE front_reviews SET (${FACTS}) = ROW($2, $3::bigint, $4::integer, $5, $6, $7::integer, $8::integer, $9::integer, $10::integer) WHERE job_id = $1`, [job.jobId, ...factsOf(summary)]);
      await tx.query("UPDATE front_output_jobs SET state = 'confirmed', outcome = $2, refusal = $3, pr_number = $4, publish_repo = $5, settled_at = $6, lease_until = NULL WHERE job_id = $1",
        [job.jobId, summary ? 'posted' : 'not_posted', summary ? null : reason, summary?.number ?? null, summary?.repoId ?? null, now]);
      const notice = step.kind === 'refuse' ? REVIEW_REFUSALS[step.code] : null;
      const content = summary ? reviewPosted(summary) : notice && REVIEW_TEXT[notice];
      // 같은 부탁의 같은 후보는 작업이 달라도 요약이 하나다.
      if (content) await this.#say(tx, job, content, summary ? `${REVIEW_POSTED_KEY}${job.inputJobId}:${job.digest}` : `${REVIEW_SAY_KEY}refused:${job.inputJobId}:${job.jobId}`, summary !== null);
      return true;
    });
    // 선점을 잃은 시도의 결과는 적지 않는다. 이 시도가 리뷰를 달았어도 시작이 적혀 있어 다음 시도가 찾는다.
    if (!written) { this.ports.log('olive_review_claim_lost', { job: job.jobId, result: step.kind }); return; }
    if (step.kind !== 'defer') this.#candidates.forget(job.digest);
    const key = `${step.kind}|${reason}`;
    this.#counts.set(key, (this.#counts.get(key) ?? 0) + 1);
    this.ports.log(`olive_review_${step.kind}`, { job: job.jobId, ...(reason ? { reason } : {}), ...('detail' in step && step.detail ? { detail: step.detail } : {}),
      ...(step.kind === 'posted' ? { pull: step.summary.number } : {}) });
  }

  // 결과를 적은 트랜잭션 안에서 부탁한 글에 답장으로 한 줄을 넣는다. 답 글과 같은 규칙이다: 거둔 부탁과 멈춘 동안에는 내지 않고, 요약은 부탁이 만료된 뒤에도
  // 내지 않는다. 게시자가 키의 머리(store.ts의 REVIEW_SAY_KEY)를 보고 보내기 직전에 정지와 취소와 만료를 다시 본다.
  async #say(tx: Database, job: OpenReview, content: string, key: string, summary = false): Promise<void> {
    const input = await inputById(tx, job.inputJobId);
    if (!input || input.outcome === 'refused' || input.outcome === 'lapsed' || await inputWithdrawn(tx, input.jobId) || (summary && this.ports.now() >= input.expiresAt)) return;
    const ledger = await readStopLedger(tx);
    if (ledger.state !== 'unreadable' && !intakeOpen(ledger)) return;
    await this.ports.store.enqueue({ key, actor: input.actorId, scope: inputScope(input), revision: 'at-send',
      payload: { kind: 'message', channel: input.channelId, content, classification: 'safe_summary', replyTo: input.messageId } }, tx);
  }
}
