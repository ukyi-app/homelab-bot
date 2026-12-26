// 올리브의 변경 후보로 초안 PR을 만드는 게시기. 출력 장부(034·037)에 열린 게시 행을 하나씩 골라 감독에 내용을 다시 묻고, 후보의 말을 믿지 않고
// GitHub에서 읽은 기준으로 다시 확인한 뒤 blob·tree·commit·브랜치·초안 PR을 차례로 만든다. 병합하는 길은 없다. FRONT_PUBLICATION이 켜졌을 때만 조립한다.
// 같은 후보에 PR이 하나인 근거: 브랜치 이름과 커밋 SHA가 후보의 지문에서 정해진다. 어디서 끊겼든 다음 시도는 이미 있는 브랜치와 PR을 찾아 잇고,
// 두 프로세스가 겹쳐도 같은 이름의 둘째 브랜치와 둘째 PR은 GitHub이 거절한다.
// 잠깐의 실패는 행을 열어 둔 채 미루고, 확정하는 실패는 까닭을 부탁한 스레드에 내는 글과 한 트랜잭션에서 적는다.
import { isWriteBlocked } from './blocked-repositories.js';
import type { ChangeTarget, PublicMetadata, WriterOutcome } from './change-contracts.js';
import { PublicMetadataSchema, newChangeBranchName } from './change-contracts.js';
import { compilePathPolicy, gitCommitSha, isProtectedPath, pathAllowed } from './change-policy.js';
import type { ChangeRepositoryPolicy } from './change-policy.js';
import { PublicReceipts, neutralizePublicText, publicTraceId, scanPublicPayload } from './change-publication.js';
import { changeRepositoryPolicies } from './change-runtime.js';
import { Denied, PolicyUnavailable } from './contracts.js';
import type { Database } from './database.js';
import { inputById, inputScope, inputWithdrawn, knownExecutionGeneration } from './front-input-jobs.js';
import type { InputJob } from './front-input-jobs.js';
import { BundleRejected, applyBundle, readBundle, wellFormed } from './front-publication-bundle.js';
import type { ChangeBundle } from './front-publication-bundle.js';
import { FetchBudget, REPLY_SENDER_PERIODS } from './front-reply-sender.js';
import type { ReplyChannel } from './front-reply-sender.js';
import type { GitHubAppCredentials } from './github-app.js';
import { PublicationStopped, WriterReadError, createGitHubWriter, policyWriterRepositories } from './github-writer.js';
import type { GitHubWriterPort } from './github-writer.js';
import type { Log } from './log.js';
import { assembleCandidate } from './olive-control-candidates.js';
import type { CandidateFetchOutcome } from './olive-control-candidates.js';
import { CANDIDATE_MAX_CHUNKS } from './olive-control-limits.js';
import type { PolicyGate } from './policy.js';
import { intakeOpen, readStopLedger } from './stop-ledger.js';
import type { Store } from './store.js';

// 올리브가 PR을 올릴 수 있는 저장소. 번호와 이름이 정책의 변경 저장소와도 같아야 한다. 넓히려면 여기와 정책, 쓰기 App의 설치를 함께 바꾼다.
export const PUBLICATION_REPOSITORIES: ReadonlyMap<number, string> = new Map([[1_434_841_571, 'ukyi-app/homelab-smoke']]);
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;
const RETRY_COUNT_MAX = 7;
// 같은 스레드에서 이어진 PR을 되짚어 보는 수. 하나마다 GitHub을 한 번 읽는다.
const THREAD_LOOKBACK = 20;

// ---- 스레드에 내는 글 ----

export const PUBLICATION_TEXT = Object.freeze({
  posted: '초안 PR을 올렸어요. 내용을 보고 직접 병합해 주세요.',
  secret: '바꾼 내용에 밖으로 보이면 안 되는 값이 섞여 있어 PR을 올리지 않았어요. 그 값을 빼고 다시 부탁해 주세요.',
  protected: '사람이 직접 고쳐야 하는 파일이 들어 있어 PR을 올리지 않았어요.',
  outside: '이 저장소에서 고칠 수 있게 정해 둔 범위를 벗어나 PR을 올리지 않았어요.',
  repository: '이 저장소에는 PR을 올릴 수 없게 되어 있어요.',
  duplicate: '같은 일로 만든 PR이 이미 있어 새로 올리지 않았어요. 열려 있으면 병합하거나 닫은 뒤 다시 부탁해 주세요.',
  moved: '고친 바탕이 지금 저장소의 이력에 없어 PR을 올리지 않았어요. 다시 부탁해 주세요.',
  stopped: '멈춰 둔 상태라 PR을 올리지 않았어요. 다시 켠 뒤 부탁해 주세요.',
  failed: '고친 내용을 확인하다 맞지 않는 곳이 있어 PR을 올리지 않았어요. 다시 부탁해 주세요.',
  github: 'GitHub이 받아 주지 않아 PR을 올리지 못했어요. 저장소 설정을 확인한 뒤 다시 부탁해 주세요.',
  expired: '시간 안에 PR을 올리지 못했어요. 잠시 뒤 다시 부탁해 주세요.',
  unresolved: 'PR이 올라갔는지 확인하지 못했어요. 저장소의 PR 목록을 한 번 봐 주세요.',
});
// 확정하는 실패의 이름표와 낼 글. null은 내지 않는다: 관리자가 거둔 부탁이거나, 말할 상대나 곳이 없다.
export const PUBLICATION_REFUSALS = Object.freeze({
  unknown_input: null, input_refused: null, input_withdrawn: null, denied: null,
  intake_closed: 'stopped', generation_mismatch: 'failed',
  candidate_unavailable: 'failed', candidate_rejected: 'failed', bundle_invalid: 'failed', base_mismatch: 'failed',
  repository_denied: 'repository', protected_path: 'protected', path_not_allowed: 'outside', public_check: 'secret',
  base_not_ancestor: 'moved', duplicate_pull: 'duplicate',
  branch_taken: 'github', github_rejected: 'github',
  expired: 'expired', unresolved: 'unresolved',
} satisfies Record<string, keyof typeof PUBLICATION_TEXT | null>);
export type PublicationRefusal = keyof typeof PUBLICATION_REFUSALS;
type Pull = { repo: number; number: number };
type Step = { kind: 'posted'; pull: Pull } | { kind: 'refuse'; code: PublicationRefusal; pull?: Pull; detail?: string } | { kind: 'defer'; reason: string; until?: number; detail?: string };
const refuse = (code: PublicationRefusal, extra: { pull?: Pull; detail?: string } = {}): Step => ({ kind: 'refuse', code, ...extra });
const defer = (reason: string, extra: { until?: number; detail?: string } = {}): Step => ({ kind: 'defer', reason, ...extra });

// 보호 경로를 건드리는 후보를 관리자가 승인했는가. 승인 길이 끼울 자리이고, 주지 않으면 늘 승인이 없다.
// 함정: 참을 돌려줘도 writer의 createBlobs·createTree가 보호 경로를 다시 막는다. 승인 길은 그 둘도 같은 승인으로 열어야 한다.
export type ProtectedApproval = (candidate: { digest: string; inputJobId: string; paths: readonly string[] }) => Promise<boolean>;

export interface PublisherPorts {
  db: Pick<Database, 'query' | 'transaction'>;
  link: { replyChannel(): ReplyChannel | null };
  gate: PolicyGate;
  store: Pick<Store, 'enqueue'>;
  app: GitHubAppCredentials;
  now: () => number;
  log: Log;
  approved?: ProtectedApproval;
  repositories?: ReadonlyMap<number, string>;
  send?: typeof fetch;
}

interface OpenJob { jobId: string; inputJobId: string; digest: string; stopGeneration: number; executionGeneration: number; receivedAt: number; deadlineAt: number; repo: number | null }
const COLUMNS = 'job_id, input_job_id, candidate_digest, stop_generation::text, execution_generation::text, received_at::text, deadline_at::text, publish_repo::text';
const num = (value: unknown): number => {
  const n = typeof value === 'string' && /^[0-9]{1,16}$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n)) throw new Error('publication_row_malformed');
  return n;
};
const jobOf = (row: Record<string, unknown>): OpenJob => ({
  jobId: String(row.job_id), inputJobId: String(row.input_job_id), digest: String(row.candidate_digest), stopGeneration: num(row.stop_generation),
  executionGeneration: num(row.execution_generation), receivedAt: num(row.received_at), deadlineAt: num(row.deadline_at),
  repo: row.publish_repo === null ? null : num(row.publish_repo),
});

// 무작위 값 대신 지문에서 뽑아 같은 후보는 늘 같은 이름이다.
export const publicationBranch = (digest: string): string => newChangeBranchName(undefined, () => publicTraceId('change', `olive:${digest}`).slice(1));
const targetOf = (digest: string, repoId: number): ChangeTarget => ({ key: { changeId: digest.slice(0, 32), generation: 1 }, repoId });
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return `${wellFormed(cut) ? cut : cut.slice(0, -1)}…`;
}
// 모델이 쓴 제목과 본문은 사람을 부르거나 이슈를 닫지 못하게 무력화한다. at은 이 후보를 처음 받은 때라 다시 만들어도 같은 커밋이다.
export function renderPublication(bundle: ChangeBundle, digest: string, identity: ChangeRepositoryPolicy['identity'], at: number): PublicMetadata {
  const { head } = bundle;
  const tail = `\n\n---\n봇이 변경 묶음 \`${digest.slice(0, 12)}\`의 지문, 기준 커밋 \`${head.base_commit.slice(0, 12)}\`, 결과 트리 \`${head.result_tree.slice(0, 12)}\`를 다시 계산해 맞는 것을 확인했습니다. 병합은 사람이 합니다.`;
  const title = clip(neutralizePublicText(head.title), 256);
  const person = { name: identity.name, email: identity.email, date: new Date(Math.floor(at / 1000) * 1000).toISOString().replace('.000Z', 'Z') };
  return PublicMetadataSchema.parse({ title, body: clip(neutralizePublicText(head.body), 16_000 - tail.length) + tail,
    commitMessage: `${title}\n\nBase: ${head.base_commit}\nTree: ${head.result_tree}\n`, author: person, committer: person, draft: true });
}

// 다시 해도 같은 답인 코드. 여기 없는 코드(5xx, 한도, 시간 초과, 연결 실패, 모르는 응답, 409)는 기한까지 다시 한다.
const FINAL = /^(?:(?:read_|token_)?http_4(?!08|09|29)\d\d|token_(?:repository_mismatch|permission_mismatch|jwt_failed)|read_input_invalid|input_invalid|content_too_large|branch_not_allowed|base_not_allowed|route_denied|public_check_unbound|blob_sha_mismatch)$/;
const failed = (code: string): Step => code === 'repository_denied' ? refuse('repository_denied') : FINAL.test(code) ? refuse('github_rejected', { detail: code }) : defer('github', { detail: code });

export class FrontPublisher {
  readonly #repositories: ReadonlyMap<number, string>;
  readonly #policyOf: (repoId: number) => Promise<ChangeRepositoryPolicy | null>;
  readonly #receipts = new PublicReceipts();
  readonly #writer: GitHubWriterPort;
  readonly #budget = new FetchBudget(REPLY_SENDER_PERIODS.fetchWindowMs, REPLY_SENDER_PERIODS.fetchBudget);
  // 지금 다루는 행. step은 한 번에 하나만 돈다. stopped는 쓰기 직전 확인이 막은 까닭이다.
  #active: { job: OpenJob; channel: ReplyChannel; stopped?: Step } | null = null;
  readonly #counts = new Map<string, number>();

  constructor(private readonly ports: PublisherPorts) {
    this.#repositories = ports.repositories ?? PUBLICATION_REPOSITORIES;
    const policies = changeRepositoryPolicies(ports.gate);
    // 운영에서 실제 쓰기를 확인한 저장소(writerAccepted)만 연다.
    this.#policyOf = async repoId => {
      const policy = this.#repositories.has(repoId) ? await policies(repoId) : null;
      return policy && policy.writerAccepted && policy.fullName === this.#repositories.get(repoId) && !isWriteBlocked(policy.fullName, policy.repoId) ? policy : null;
    };
    this.#writer = createGitHubWriter({ app: ports.app, repositories: policyWriterRepositories(this.#policyOf), authorizeWrite: () => this.#authorizeWrite(),
      receipts: this.#receipts, now: ports.now, ...(ports.send ? { send: ports.send } : {}) }).writer;
  }

  // 한 바퀴. 기한이 지난 행은 감독 연결이 없어도 끝내고, 그 밖의 행은 연결된 동안에만 다룬다.
  async step(): Promise<boolean> {
    const now = this.ports.now();
    const pick = async (where: string) => (await this.ports.db.query<Record<string, unknown>>(`SELECT ${COLUMNS} FROM front_output_jobs WHERE state = 'open'`
      + ` AND action = 'publication_candidate' AND ${where} <= $1 ORDER BY ${where}, received_at, job_id LIMIT 1`, [now])).rows.map(jobOf)[0];
    const expired = await pick('deadline_at');
    const channel = this.ports.link.replyChannel();
    const job = expired ?? (channel ? await pick('next_attempt_at') : undefined);
    if (!job) return false;
    let step: Step;
    try {
      this.#active = channel && !expired ? { job, channel } : null;
      step = expired ? await this.#expire(job) : await this.#attempt(job, channel!);
    } catch (error) {
      step = error instanceof WriterReadError ? failed(error.message) : error instanceof BundleRejected ? refuse('bundle_invalid', { detail: error.fault })
        : defer('internal', { detail: error instanceof Error ? error.name : 'unknown' });
    } finally { this.#active = null; }
    await this.#finish(job, step);
    return true;
  }

  metrics(): string {
    return [...this.#counts].sort().map(([key, n]) => {
      const [result, reason] = key.split('|');
      return `homelab_bot_olive_publication_total{result="${result}",reason="${reason}"} ${n}\n`;
    }).join('');
  }

  async #attempt(job: OpenJob, channel: ReplyChannel): Promise<Step> {
    // 앞 시도가 쓰기를 시작했으면 PR부터 찾는다. 아래 어느 관문이 거절하든 이미 있는 PR을 없다고 말하지 않게 한다.
    if (job.repo !== null) {
      const found = await this.#findPull(job.digest, job.repo);
      if (found) return { kind: 'posted', pull: found.pull };
    }
    const gate = await this.#gates(job, channel);
    if ('kind' in gate) return gate;
    const fetched = await this.#fetch(job.digest, channel);
    if ('kind' in fetched) return fetched;

    const bundle = readBundle(fetched.bytes, this.#repositories);
    const { head, files } = bundle;
    const repo = head.repository;
    const policy = await this.#policyOf(repo);
    const rules = policy && compilePathPolicy(policy.allowedPaths, policy.deniedPaths);
    if (!policy || !rules?.ok) return refuse('repository_denied');
    const paths = head.entries.map(entry => entry.path);
    const guarded = paths.filter(path => isProtectedPath(path, policy.fullName));
    if (guarded.length && !await this.ports.approved?.({ digest: job.digest, inputJobId: job.inputJobId, paths: guarded })) return refuse('protected_path');
    if (paths.some(path => !guarded.includes(path) && !pathAllowed(rules.policy, path))) return refuse('path_not_allowed');
    const firstAt = num((await this.ports.db.query<{ at: string }>("SELECT min(received_at)::text AS at FROM front_output_jobs WHERE action = 'publication_candidate' AND candidate_digest = $1", [job.digest])).rows[0]?.at);
    const publication = renderPublication(bundle, job.digest, policy.identity, firstAt);
    const branch = publicationBranch(job.digest);
    const scanned = scanPublicPayload({ paths, files, publication, branch, marker: branch }, { internalMarkers: policy.internalMarkers });
    if (!scanned.ok) return refuse('public_check', { detail: scanned.reason });

    const target = targetOf(job.digest, repo);
    const commit = await this.#writer.readCommit({ target, sha: head.base_commit });
    if (commit?.treeSha !== head.base_tree) return refuse('base_mismatch', { detail: commit ? 'commit_tree' : 'commit_missing' });
    const base = await this.#writer.readTreeLeaves({ target, sha: head.base_tree });
    if (!base?.complete) return refuse('base_mismatch', { detail: 'tree_incomplete' });
    applyBundle(bundle, base.leaves);
    // main이 앞으로 나아간 것은 막지 않는다. 기준에서 만든 커밋을 그대로 올리고 충돌은 PR이 보인다.
    const main = await this.#writer.readDefaultBranch({ target, commit: head.base_commit });
    if (!main.contains) return refuse('base_not_ancestor');
    if (!policy.baseBranches.includes(main.branch)) return refuse('repository_denied', { detail: 'default_branch' });

    const same = await this.#findPull(job.digest, repo);
    if (same) return same.open ? { kind: 'posted', pull: same.pull } : refuse('duplicate_pull', { pull: same.pull });
    const earlier = await this.#openInThread(job, gate, repo);
    if (earlier) return refuse('duplicate_pull', { pull: earlier });

    this.#receipts.record(target.key, scanned.receipt);
    return await this.#create({ job, bundle, publication, branch, target, base: main.branch });
  }

  async #create({ job, bundle: { head, files }, publication, branch, target, base }: { job: OpenJob; bundle: ChangeBundle; publication: PublicMetadata; branch: string; target: ChangeTarget; base: string }): Promise<Step> {
    const { title, body, commitMessage: message, author, committer } = publication;
    const sha = gitCommitSha({ treeSha: head.result_tree, parents: [head.base_commit], message, author, committer });
    // 첫 쓰기 전에 커밋한다. 이 표시가 없는 행은 GitHub에 아무것도 남기지 않았다.
    await this.ports.db.query("UPDATE front_output_jobs SET publish_repo = $2 WHERE job_id = $1 AND state = 'open' AND publish_repo IS NULL", [job.jobId, target.repoId]);
    const existing = await this.#writer.readBranchHead({ target, branch });
    if (existing && existing.sha !== sha) return refuse('branch_taken');
    if (!existing) {
      if (files.length) {
        const blobs = await this.#writer.createBlobs({ target, files: [...files] });
        if (blobs.kind !== 'confirmed') return this.#unwritten(blobs);
      }
      const tree = await this.#writer.createTree({ target, baseTree: head.base_tree,
        entries: head.entries.map(entry => ({ path: entry.path, mode: entry.mode, blobSha: entry.change === 'deleted' ? null : entry.blob })) });
      if (tree.kind !== 'confirmed') return this.#unwritten(tree);
      if (tree.value.treeSha !== head.result_tree) return refuse('github_rejected', { detail: 'tree_mismatch' });
      const commit = await this.#writer.createCommit({ target, treeSha: head.result_tree, parent: head.base_commit, metadata: { message, author, committer } });
      if (commit.kind !== 'confirmed') return this.#unwritten(commit);
      if (commit.value.commitSha !== sha) return refuse('github_rejected', { detail: 'commit_mismatch' });
      const ref = await this.#writer.createRef({ target, branch, sha });
      if (ref.kind !== 'confirmed') {
        // 응답을 잃었거나 다른 프로세스가 먼저 만들었을 수 있다. 422만으로는 까닭을 알 수 없어 실제 브랜치를 본다.
        const now = await this.#writer.readBranchHead({ target, branch });
        if (!now) return this.#unwritten(ref);
        if (now.sha !== sha) return refuse('branch_taken');
      }
    }
    const pull = await this.#writer.createPull({ target, branch, baseBranch: base, title, body, draft: true });
    if (pull.kind === 'confirmed') return { kind: 'posted', pull: { repo: target.repoId, number: pull.value.number } };
    const found = await this.#findPull(job.digest, target.repoId);
    return found ? { kind: 'posted', pull: found.pull } : this.#unwritten(pull);
  }
  #unwritten(outcome: Exclude<WriterOutcome<unknown>, { kind: 'confirmed' }>): Step { return this.#active?.stopped ?? failed(outcome.code); }

  // 이 후보의 브랜치로 봇이 만든 PR. 열린 것을 먼저 고른다.
  // 읽기 토큰은 target마다 따로 받으므로 다른 후보의 PR은 지금 후보(as)의 토큰으로 찾는다.
  async #findPull(digest: string, repo: number, as = digest): Promise<{ pull: Pull; open: boolean } | null> {
    const policy = await this.#policyOf(repo);
    if (!policy) throw new WriterReadError('repository_denied');
    const pulls = (await Promise.all(policy.baseBranches.map(baseBranch => this.#writer.findPulls({ target: targetOf(as, repo), headBranch: publicationBranch(digest), baseBranch }))))
      .flat().filter(pull => pull.authorId === policy.writerBotUserId);
    const pull = pulls.find(item => item.state === 'open') ?? pulls[0];
    return pull ? { pull: { repo, number: pull.number }, open: pull.state === 'open' } : null;
  }

  // 같은 원인의 열린 PR. 후보에는 원인을 적는 칸이 없어 "같은 스레드에서 나온 부탁"을 같은 원인으로 본다. 경보도 사람의 부탁도 일 하나가 스레드 하나다.
  // 파일이나 제목으로 견주지 않는다: 같은 파일의 다른 일을 막고, 모델이 같은 일을 다르게 쓴 것은 놓친다. 채널과 DM은 여러 일이 섞이므로 같은 입력만 본다.
  async #openInThread(job: OpenJob, input: InputJob, repo: number): Promise<Pull | null> {
    const rows = (await this.ports.db.query<{ digest: string }>('SELECT o.candidate_digest AS digest FROM front_output_jobs o JOIN front_input_jobs i ON i.job_id = o.input_job_id'
      + " WHERE o.action = 'publication_candidate' AND o.publish_repo = $1 AND o.candidate_digest <> $2 AND i.channel_id = $3 AND (i.scope_kind = 'thread' OR i.job_id = $4)"
      + ' GROUP BY o.candidate_digest ORDER BY max(o.received_at) DESC LIMIT $5', [repo, job.digest, input.channelId, input.jobId, THREAD_LOOKBACK])).rows;
    for (const { digest } of rows) {
      const found = await this.#findPull(digest, repo, job.digest);
      if (found?.open) return found.pull;
    }
    return null;
  }

  // 지금 이 부탁으로 써도 되는가. 시도의 처음과 모든 GitHub 쓰기의 직전에 본다. 지나면 그 입력이다.
  async #gates(job: OpenJob, channel: ReplyChannel): Promise<InputJob | Step> {
    const { db, gate } = this.ports;
    const input = await inputById(db, job.inputJobId);
    if (input === null) return defer('gate_unreadable');
    if (input === undefined) return refuse('unknown_input');
    if (input.state === 'confirmed' && input.outcome !== 'queued') return refuse('input_refused');
    if (await inputWithdrawn(db, input.jobId)) return refuse('input_withdrawn');
    if (input.state === 'open') return defer('acceptance_unknown');
    const ledger = await readStopLedger(db);
    if (ledger.state === 'unreadable') return defer('gate_unreadable');
    if (!intakeOpen(ledger)) return refuse('intake_closed');
    if ((ledger.state === 'absent' ? 0 : ledger.generation) !== job.stopGeneration) return refuse('generation_mismatch');
    const known = [await knownExecutionGeneration(db), channel.execution()].flatMap(value => value.known ? [value.current] : []);
    if (!known.length) return defer('gate_unreadable');
    if (Math.max(...known) !== job.executionGeneration) return refuse('generation_mismatch');
    try { await gate.authorize(input.actorId, inputScope(input)); } catch (error) { return error instanceof Denied ? refuse('denied') : defer('gate_unreadable'); }
    return input;
  }
  async #authorizeWrite(): Promise<void> {
    if (!this.#active) throw new PublicationStopped();
    const gate = await this.#gates(this.#active.job, this.#active.channel);
    if (!('kind' in gate)) return;
    this.#active.stopped = gate;
    throw gate.kind === 'refuse' ? new PublicationStopped() : new PolicyUnavailable();
  }

  async #fetch(digest: string, channel: ReplyChannel): Promise<{ bytes: Uint8Array } | Step> {
    const outcomes: CandidateFetchOutcome[] = [];
    for (let offset = 0; outcomes.length < CANDIDATE_MAX_CHUNKS;) {
      const spent = this.#budget.take(channel.id, this.ports.now());
      if (spent !== true) return defer('fetch_budget', { until: spent });
      const outcome = await channel.fetch(digest, offset);
      outcomes.push(outcome);
      if (!outcome.answered || outcome.reply?.piece?.state !== 'chunk') break;
      const { piece } = outcome.reply;
      if (typeof piece.total !== 'number' || typeof piece.chunk_b64url !== 'string') break;
      offset += Math.floor((piece.chunk_b64url.length * 3) / 4);
      if (offset >= piece.total) break;
    }
    const assembly = assembleCandidate(digest, outcomes);
    if (assembly.kind === 'complete') return { bytes: assembly.bytes };
    if (assembly.kind === 'unknown') return defer('fetch_unknown', { detail: assembly.cause });
    return assembly.kind === 'unavailable' ? refuse('candidate_unavailable') : refuse('candidate_rejected', { detail: assembly.fault });
  }

  // 기한이 지났다. 쓰기를 시작했던 행은 PR이 이미 있을 수 있어 한 번 찾아보고, 찾지 못한 것과 읽지 못한 것을 갈라 말한다.
  async #expire(job: OpenJob): Promise<Step> {
    if (job.repo === null) return refuse('expired');
    try {
      const found = await this.#findPull(job.digest, job.repo);
      return found ? { kind: 'posted', pull: found.pull } : refuse('expired');
    } catch (error) { return refuse('unresolved', { detail: error instanceof WriterReadError ? error.message : 'internal' }); }
  }

  async #finish(job: OpenJob, step: Step): Promise<void> {
    const reason = step.kind === 'posted' ? '' : step.kind === 'refuse' ? step.code : step.reason;
    const now = this.ports.now();
    const written = await this.ports.db.transaction(async tx => {
      if (step.kind === 'defer') {
        const row = (await tx.query<{ retry_reason: string | null; retry_count: number }>("SELECT retry_reason, retry_count FROM front_output_jobs WHERE job_id = $1 AND state = 'open' FOR UPDATE", [job.jobId])).rows[0];
        if (!row) return false;
        const count = row.retry_reason === reason ? Math.min(row.retry_count + 1, RETRY_COUNT_MAX) : 1;
        const at = Math.max(step.until ?? now + Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (count - 1)), now + 1);
        await tx.query('UPDATE front_output_jobs SET attempts = attempts + 1, retry_reason = $2, retry_count = $3, next_attempt_at = GREATEST(next_attempt_at, $4) WHERE job_id = $1', [job.jobId, reason, count, at]);
        return true;
      }
      const posted = step.kind === 'posted' ? step.pull : null;
      const done = (await tx.query("UPDATE front_output_jobs SET state = 'confirmed', outcome = $2, refusal = $3, pr_number = $4, publish_repo = COALESCE(publish_repo, $5), settled_at = $6"
        + " WHERE job_id = $1 AND state = 'open' RETURNING job_id", [job.jobId, posted ? 'posted' : 'not_posted', posted ? null : reason, posted?.number ?? null, posted?.repo ?? null, now])).rows.length === 1;
      if (done) await this.#notice(tx, job, step);
      return done;
    });
    if (!written) return;
    const key = `${step.kind}|${reason}`;
    this.#counts.set(key, (this.#counts.get(key) ?? 0) + 1);
    this.ports.log(`olive_publication_${step.kind}`, { job: job.jobId, ...(reason ? { reason } : {}), ...('detail' in step && step.detail ? { detail: step.detail } : {}),
      ...('pull' in step && step.pull ? { pull: step.pull.number } : {}) });
  }

  // 결과를 적은 트랜잭션 안에서 부탁한 글에 답장으로 한 줄을 넣는다. 정지 중에도 나가는 키다: 이미 생긴 공개 PR과 멈춘 까닭은 알려야 한다.
  async #notice(tx: Database, job: OpenJob, step: Exclude<Step, { kind: 'defer' }>): Promise<void> {
    const kind = step.kind === 'posted' ? 'posted' : PUBLICATION_REFUSALS[step.code];
    const input = kind === null ? null : await inputById(tx, job.inputJobId);
    if (kind === null || !input) return;
    const link = step.pull ? `\nhttps://github.com/${this.#repositories.get(step.pull.repo)}/pull/${step.pull.number}` : '';
    await this.ports.store.enqueue({ key: `front-publication:${job.jobId}`, actor: input.actorId, scope: inputScope(input), revision: 'at-send',
      payload: { kind: 'message', channel: input.channelId, content: PUBLICATION_TEXT[kind] + link, classification: 'safe_summary', replyTo: input.messageId } }, tx);
  }
}
