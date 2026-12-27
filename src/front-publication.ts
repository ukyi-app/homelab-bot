// 올리브의 변경 후보로 초안 PR을 만드는 게시기. 출력 장부(034·037)에 열린 게시 행을 하나씩 골라 감독에 내용을 다시 묻고, 후보의 말을 믿지 않고
// GitHub에서 읽은 기준으로 다시 확인한 뒤 blob·tree·commit·브랜치·초안 PR을 차례로 만든다. 병합하는 길은 없다. FRONT_PUBLICATION이 켜졌을 때만 조립한다.
// 같은 후보에 PR이 하나인 근거 셋. 봇이 둘 겹쳐 떠도 같다.
//   선점: 행을 고르는 UPDATE가 시도 번호(attempts)와 만료를 적고, 뒤의 쓰기와 확정은 그 번호가 아직 자기 것일 때만 한다.
//   차례: 같은 저장소의 같은 지문이나 같은 스레드에서는 한 행만 기존 PR을 찾아보고 만든다(#takeTurn).
//   시작: PR 요청은 "시작했다"를 커밋한 뒤에만 나간다(#permit). 시작을 적은 행은 다시 만들지 않고 찾기만 한다(#locate).
// 보호 경로를 건드리는 후보는 관리자가 그 후보의 확인 카드(front-approval.ts)를 승인한 뒤에만 쓴다. 카드가 기다리는 동안 그 행은 고르지 않아 다른 후보를 막지
// 않고, 카드의 처지가 DB에 있어 봇이 다시 떠도 이어진다. 카드 쪽을 주지 않으면 보호 경로를 늘 거절한다.
// 잠깐의 실패는 행을 열어 둔 채 미루고, 확정하는 실패는 까닭을 부탁한 스레드에 내는 글과 한 트랜잭션에서 적는다.
import { isWriteBlocked } from './blocked-repositories.js';
import { judgeCi } from './change-ci-policy.js';
import type { ChangeTarget, PublicMetadata, WriterOutcome, WriterPullSnapshot } from './change-contracts.js';
import { PublicMetadataSchema, newChangeBranchName } from './change-contracts.js';
import { compilePathPolicy, gitCommitSha, isCiPath, isProtectedPath, pathAllowed, pathDenied } from './change-policy.js';
import type { BaseLeaf, ChangeRepositoryPolicy } from './change-policy.js';
import { PublicReceipts, neutralizePublicText, publicTraceId, pullCarries, scanPublicPayload } from './change-publication.js';
import { changeRepositoryPolicies } from './change-runtime.js';
import { Denied, PolicyUnavailable } from './contracts.js';
import { CommitWithdrawn } from './database.js';
import type { Database } from './database.js';
import { APPROVAL, cardEnded } from './front-approval.js';
import type { ApprovalCandidate, CardEnd, CardOpened, CardStanding, FrontApprovals } from './front-approval.js';
import { inputById, inputScope, inputWithdrawn, knownExecutionGeneration } from './front-input-jobs.js';
import type { InputJob } from './front-input-jobs.js';
import { BundleRejected, applyBundle, readBundle, wellFormed } from './front-publication-bundle.js';
import type { ChangeBundle } from './front-publication-bundle.js';
import { FetchBudget, REPLY_SENDER_PERIODS } from './front-reply-sender.js';
import type { ReplyChannel } from './front-reply-sender.js';
import type { GitHubAppCredentials } from './github-app.js';
import { PublicationStopped, WriterReadError, createGitHubWriter, policyWriterRepositories } from './github-writer.js';
import type { ChangePreflightPort, GitHubWriterPort } from './github-writer.js';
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
// 한 시도의 선점. GitHub 요청 하나의 시한(30초)과 그 앞의 토큰 발급을 합친 것보다 길어야 한다. 쓰기마다, 조각을 받는 동안에는 RENEW_MS마다 다시 늘린다.
const LEASE_MS = 120_000;
const RENEW_MS = 30_000;
// 쓰기 직전 확인 트랜잭션의 시한. 입력 행과 정지 원장을 잠그므로 짧게 둔다.
const PERMIT_MS = 3_000;
// PR 요청의 답을 잃은 뒤 "PR이 없다"는 조회를 믿을 때까지. 요청의 시한이 30초라 그 뒤에 GitHub이 처리를 마치고도 남는다.
export const PULL_SETTLE_MS = 10 * 60_000;
// 받다 만 묶음을 메모리에 두는 수. 하나가 1MiB까지다.
const PARTIALS_MAX = 4;

// ---- 스레드에 내는 글 ----

export const PUBLICATION_TEXT = Object.freeze({
  posted: '초안 PR을 올렸어요. 내용을 보고 직접 병합해 주세요.',
  found: '이 일로 만든 PR을 찾았어요. 링크에서 상태를 확인해 주세요.',
  unverified: 'PR은 만들어졌지만 제가 확인하지 않은 커밋이 들어 있어요. 바로 병합하지 말고 내용을 먼저 봐 주세요.',
  secret: '바꾼 내용에 밖으로 보이면 안 되는 값이 섞여 있어 PR을 올리지 않았어요. 그 값을 빼고 다시 부탁해 주세요.',
  protected: '사람이 직접 고쳐야 하는 파일이 들어 있어 PR을 올리지 않았어요.',
  workflow: '저장소의 자동 검사 설정(`.github`)을 바꾸는 파일이 들어 있어 PR을 올리지 않았어요. 이 파일은 승인하셔도 제가 올릴 수 없으니 직접 고쳐 주세요.',
  outside: '이 저장소에서 고칠 수 있게 정해 둔 범위를 벗어나 PR을 올리지 않았어요.',
  repository: '이 저장소에는 PR을 올릴 수 없게 되어 있어요.',
  duplicate: '같은 일로 만든 PR이 이미 있어 새로 올리지 않았어요. 열려 있으면 병합하거나 닫은 뒤 다시 부탁해 주세요.',
  moved: '고친 바탕이 지금 저장소의 이력에 없어 PR을 올리지 않았어요. 다시 부탁해 주세요.',
  stopped: '멈춰 둔 상태라 PR을 올리지 않았어요. 다시 켠 뒤 부탁해 주세요.',
  failed: '고친 내용을 확인하다 맞지 않는 곳이 있어 PR을 올리지 않았어요. 다시 부탁해 주세요.',
  ci: '이 저장소의 자동 검사 설정이 허용해 둔 것과 달라 PR을 올리지 않았어요. 설정을 확인한 뒤 다시 부탁해 주세요.',
  github: 'GitHub이 받아 주지 않아 PR을 올리지 못했어요. 저장소 설정을 확인한 뒤 다시 부탁해 주세요.',
  expired: '시간 안에 PR을 올리지 못했어요. 잠시 뒤 다시 부탁해 주세요.',
  lost: 'PR 요청의 답을 받지 못했고, 저장소를 보니 PR이 만들어지지 않았어요. 다시 부탁해 주세요.',
  withdrawn: '이 변경을 맡긴 부탁이 취소돼서 PR을 올리지 않았어요.',
  inputEnded: '이 변경을 맡긴 부탁이 이미 끝나서 PR을 올리지 않았어요. 다시 부탁해 주세요.',
  cardChanged: '확인 카드를 띄운 뒤에 내용이 바뀌어서 PR을 올리지 않았어요. 바뀐 내용은 새 카드로만 올릴 수 있어요.',
  cardRepeated: '같은 내용의 확인 카드를 이미 띄운 적이 있어 다시 묻지 않았고, PR도 새로 올리지 않았어요. 기다리는 카드가 있으면 거기에 답하시고, 끝났으면 다시 부탁해 주세요.',
  cardExpired: `확인 카드에 ${APPROVAL.cardMs / 3_600_000}시간 동안 답이 없어 만료됐고, PR을 올리지 않았어요. 필요하면 다시 부탁해 주세요.`,
  cardLapsed: `승인하신 뒤 ${APPROVAL.spendMs / 60_000}분 안에 PR을 올리지 못해서 그 승인은 사라졌어요. 다시 부탁해 주세요.`,
  cardDeleted: '확인 카드가 지워져 있어서 PR을 올리지 않았어요. 다시 부탁해 주세요.',
  cardUndelivered: '확인 카드를 띄우지 못해서 PR을 올리지 않았어요. 잠시 뒤 다시 부탁해 주세요.',
  cardSwitchedOff: '기다리는 사이 PR을 올리는 기능이 꺼져서 확인 카드를 닫았고, PR을 올리지 않았어요. 다시 부탁해 주세요.',
  unresolved: 'PR이 올라갔는지 아직 확인하지 못했어요. 저장소의 PR 목록을 한 번 봐 주세요. 확인되면 알려 드릴게요.',
});
// 확정하는 실패의 이름표와 낼 글. null은 내지 않는다: 관리자가 거둔 부탁이거나, 말할 상대나 곳이 없거나, 이미 말했다.
// card_의 뒤는 카드의 처지(front-approval.ts의 CARD_ENDS)다. 카드를 본 관리자는 답을 기다리므로 거둔 부탁이어도 말한다.
export const PUBLICATION_REFUSALS = Object.freeze({
  unknown_input: null, input_refused: null, input_withdrawn: null, denied: null,
  intake_closed: 'stopped', generation_mismatch: 'failed',
  candidate_unavailable: 'failed', candidate_rejected: 'failed', bundle_invalid: 'failed', base_mismatch: 'failed',
  repository_denied: 'repository', protected_path: 'protected', ci_path: 'workflow', path_not_allowed: 'outside', public_check: 'secret',
  base_not_ancestor: 'moved', ci_policy: 'ci', duplicate_pull: 'duplicate',
  branch_taken: 'github', github_rejected: 'github',
  expired: 'expired', create_lost: 'lost',
  // 거절은 "취소"의 답(front-approval-text.ts의 declined)이 올리지 않는다고 말했다.
  card_declined: null,
  card_withdrawn: 'withdrawn', card_input_ended: 'inputEnded', card_stopped: 'stopped', card_changed: 'cardChanged', card_superseded: 'cardChanged', card_repeated: 'cardRepeated',
  card_expired: 'cardExpired', card_lapsed: 'cardLapsed', card_deleted: 'cardDeleted', card_undelivered: 'cardUndelivered', card_switched_off: 'cardSwitchedOff',
  // 후보가 열려 있는데 그 카드만 쓰였거나 닫힌 것은 있을 수 없는 짝이다. 올리지 않고 끝낸다.
  card_spent: 'failed', card_ended: 'failed', card_refused: 'failed',
} satisfies Record<string, keyof typeof PUBLICATION_TEXT | null> & Record<`card_${CardEnd}`, keyof typeof PUBLICATION_TEXT | null>);
export type PublicationRefusal = keyof typeof PUBLICATION_REFUSALS;
type Pull = { repo: number; number: number };
type Step =
  | { kind: 'posted'; pull: Pull; text: 'posted' | 'found' | 'unverified' }
  | { kind: 'refuse'; code: PublicationRefusal; pull?: Pull; detail?: string }
  // unsent: 시작을 적었지만 PR이 만들어지지 않은 것이 확실하다. 시작을 지워 다시 만들 수 있게 한다. ask: 관리자에게 확인을 부탁한다.
  | { kind: 'defer'; reason: string; until?: number; detail?: string; unsent?: boolean; ask?: boolean };
type Defer = Extract<Step, { kind: 'defer' }>;
const refuse = (code: PublicationRefusal, extra: { pull?: Pull; detail?: string } = {}): Step => ({ kind: 'refuse', code, ...extra });
const defer = (reason: string, extra: Omit<Defer, 'kind' | 'reason'> = {}): Step => ({ kind: 'defer', reason, ...extra });
// 선점이 끝났다. 더 쓰지 않는다. 다른 시도가 이 행을 맡았으면 결과도 적지 않는다(#finish가 시도 번호로 가른다).
const LOST = defer('claim_lost');

// 보호 경로를 건드리는 후보의 확인 카드와 승인. 스위치가 둘 다 켜졌을 때만 준다. 함정: 여기로 여는 것은 보호 경로뿐이다. 정책이 금지한 경로와 .github는 승인해도
// 열리지 않는다(#attempt, github-writer.ts의 barred).
export type ProtectedApproval = Pick<FrontApprovals, 'standings' | 'standing' | 'open' | 'look' | 'spend' | 'end'>;
// 카드를 띄우지 못한 까닭. unverified는 잠깐이라 미룬다.
const CARD_REFUSALS: Readonly<Record<Exclude<Extract<CardOpened, { opened: false }>['reason'], 'unverified'>, PublicationRefusal>> = {
  stopped: 'card_stopped', input_withdrawn: 'card_withdrawn', input_ended: 'card_input_ended', input_expired: 'card_input_ended', unknown_input: 'unknown_input',
  repeated: 'card_repeated', outdated: 'card_changed', blocked_repository: 'repository_denied', not_public: 'repository_denied',
  malformed: 'card_refused', not_protected: 'card_refused', conflict: 'card_refused',
};

export interface PublisherPorts {
  db: Pick<Database, 'query' | 'transaction'>;
  link: { replyChannel(): ReplyChannel | null };
  gate: PolicyGate;
  store: Pick<Store, 'enqueue'>;
  app: GitHubAppCredentials;
  now: () => number;
  log: Log;
  approval?: ProtectedApproval;
  repositories?: ReadonlyMap<number, string>;
  send?: typeof fetch;
}

interface OpenJob {
  jobId: string; inputJobId: string; digest: string; stopGeneration: number; executionGeneration: number; receivedAt: number; deadlineAt: number;
  repo: number | null; startedAt: number | null; headSha: string | null;
  // 이 시도의 번호. 다른 시도가 행을 고르면 달라진다.
  attempt: number;
  // 이 후보로 띄운 카드의 처지. 카드가 있는 행의 기한은 deadlineAt이 아니라 카드의 시한이다: 게시 창이 카드의 시한보다 짧다.
  card?: CardStanding;
}
const COLUMNS = 'job_id, input_job_id, candidate_digest, stop_generation::text, execution_generation::text, received_at::text, deadline_at::text, publish_repo::text,'
  + ' pull_started_at::text, head_sha, attempts::text';
const num = (value: unknown): number => {
  const n = typeof value === 'string' && /^[0-9]{1,16}$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n)) throw new Error('publication_row_malformed');
  return n;
};
const jobOf = (row: Record<string, unknown>): OpenJob => ({
  jobId: String(row.job_id), inputJobId: String(row.input_job_id), digest: String(row.candidate_digest), stopGeneration: num(row.stop_generation),
  executionGeneration: num(row.execution_generation), receivedAt: num(row.received_at), deadlineAt: num(row.deadline_at),
  repo: row.publish_repo === null ? null : num(row.publish_repo), startedAt: row.pull_started_at === null ? null : num(row.pull_started_at),
  headSha: row.head_sha === null ? null : String(row.head_sha), attempt: num(row.attempts),
});

// front_input_jobs i가 지금 부탁과 같은 일인가. 경보도 사람의 부탁도 일 하나가 스레드 하나다. 채널과 DM은 여러 일이 섞이므로 같은 입력만 본다.
// $at은 지금 부탁의 채널, 그 다음은 입력 ID다.
const SAME_WORK = (at: number) => `(i.channel_id = $${at} AND (i.scope_kind = 'thread' OR i.job_id = $${at + 1}))`;

// 무작위 값 대신 지문에서 뽑아 같은 후보는 늘 같은 이름이다.
export const publicationBranch = (digest: string): string => newChangeBranchName(undefined, () => publicTraceId('change', `olive:${digest}`).slice(1));
const targetOf = (digest: string, repoId: number): ChangeTarget => ({ key: { changeId: digest.slice(0, 32), generation: 1 }, repoId });
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return `${wellFormed(cut) ? cut : cut.slice(0, -1)}…`;
}
// 모델이 쓴 제목과 본문은 사람을 부르거나 이슈를 닫지 못하게 무력화한다. at은 이 후보를 처음 받은 때라 다시 만들어도 같은 커밋이다.
// 본문은 확인한 커밋을 밝힌다. PR이 열린 뒤 브랜치에 다른 커밋이 더해져도 그 글이 틀린 말이 되지 않는다.
export function renderPublication(bundle: ChangeBundle, digest: string, identity: ChangeRepositoryPolicy['identity'], at: number): { publication: PublicMetadata; commit: string } {
  const { head } = bundle;
  const title = clip(neutralizePublicText(head.title), 256);
  const person = { name: identity.name, email: identity.email, date: new Date(Math.floor(at / 1000) * 1000).toISOString().replace('.000Z', 'Z') };
  const commitMessage = `${title}\n\nBase: ${head.base_commit}\nTree: ${head.result_tree}\n`;
  const commit = gitCommitSha({ treeSha: head.result_tree, parents: [head.base_commit], message: commitMessage, author: person, committer: person });
  const tail = `\n\n---\n봇이 변경 묶음 \`${digest.slice(0, 12)}\`의 지문, 기준 커밋 \`${head.base_commit.slice(0, 12)}\`, 결과 트리 \`${head.result_tree.slice(0, 12)}\`를 다시 계산해 맞는 것을 확인했습니다. 확인한 것은 커밋 \`${commit.slice(0, 12)}\` 하나이고 그 뒤에 더해진 커밋은 확인하지 않았습니다. 병합은 사람이 합니다.`;
  return { commit, publication: PublicMetadataSchema.parse({ title, body: clip(neutralizePublicText(head.body), 16_000 - tail.length) + tail, commitMessage, author: person, committer: person, draft: true }) };
}

// 다시 해도 같은 답인 코드. 여기 없는 코드(5xx, 한도, 시간 초과, 연결 실패, 모르는 응답, 409)는 기한까지 다시 한다.
const FINAL = /^(?:(?:read_|token_)?http_4(?!08|09|29)\d\d|token_(?:repository_mismatch|permission_mismatch|jwt_failed)|read_input_invalid|input_invalid|content_too_large|branch_not_allowed|base_not_allowed|route_denied|public_check_unbound|blob_sha_mismatch)$/;
const failed = (code: string): Step => code === 'repository_denied' ? refuse('repository_denied') : FINAL.test(code) ? refuse('github_rejected', { detail: code }) : defer('github', { detail: code });

// 지금 다루는 행. step은 한 번에 하나만 돈다.
interface Active {
  job: OpenJob; channel: ReplyChannel;
  // 선점을 마지막으로 늘린 때. 지금 선점의 만료는 이 시각에서 LEASE_MS 뒤거나, 쓰기 직전의 허가가 늘렸으면 그보다 늦다.
  renewedAt: number;
  // 같은 일의 다른 후보가 만든 PR 가운데 닫힌 것을 읽어 확인한 번호.
  closed: number[];
  input?: InputJob;
  // 승인된 카드로 여는 보호 경로. writer는 이 안의 경로만 받고, 쓰기마다 #permit이 승인을 다시 본다.
  approved?: { candidate: ApprovalCandidate; paths: ReadonlySet<string> };
  // 다음 쓰기가 PR 요청이다. 그 확인이 시작을 함께 적는다.
  pull?: { repo: number; headSha: string };
  started?: boolean;
  // 쓰기 직전 확인이 막은 까닭.
  stopped?: Step;
}

export class FrontPublisher {
  readonly #repositories: ReadonlyMap<number, string>;
  readonly #policyOf: (repoId: number) => Promise<ChangeRepositoryPolicy | null>;
  readonly #receipts = new PublicReceipts();
  readonly #writer: GitHubWriterPort;
  readonly #preflight: ChangePreflightPort;
  readonly #budget = new FetchBudget(REPLY_SENDER_PERIODS.fetchWindowMs, REPLY_SENDER_PERIODS.fetchBudget);
  // 받다 만 묶음. 답을 잃거나 조회 예산이 떨어지면 받은 조각을 두고 그 위치부터 잇는다. 연결이 바뀌면 버리고 새 연결에 처음부터 다시 묻는다.
  readonly #partials = new Map<string, { connection: number; offset: number; outcomes: CandidateFetchOutcome[] }>();
  #active: Active | null = null;
  readonly #counts = new Map<string, number>();

  constructor(private readonly ports: PublisherPorts) {
    this.#repositories = ports.repositories ?? PUBLICATION_REPOSITORIES;
    const policies = changeRepositoryPolicies(ports.gate);
    // 운영에서 실제 쓰기를 확인한 저장소(writerAccepted)만 연다.
    this.#policyOf = async repoId => {
      const policy = this.#repositories.has(repoId) ? await policies(repoId) : null;
      return policy && policy.writerAccepted && policy.fullName === this.#repositories.get(repoId) && !isWriteBlocked(policy.fullName, policy.repoId) ? policy : null;
    };
    const io = createGitHubWriter({ app: ports.app, repositories: policyWriterRepositories(this.#policyOf), authorizeWrite: () => this.#authorizeWrite(),
      receipts: this.#receipts, approvedPaths: () => this.#active?.approved?.paths, now: ports.now, ...(ports.send ? { send: ports.send } : {}) });
    this.#writer = io.writer;
    this.#preflight = io.preflight;
  }

  // 한 바퀴. PR 요청을 시작한 행의 찾기와, 기한이 지났거나 카드가 끝난 행의 마무리는 감독 연결이 없어도 하고, 그 밖의 행은 연결된 동안에만 다룬다.
  async step(): Promise<boolean> {
    const now = this.ports.now();
    const channel = this.ports.link.replyChannel();
    const cards = await this.ports.approval?.standings() ?? new Map<string, CardStanding>();
    const job = await this.#claim(now, channel !== null, cards);
    if (!job) return false;
    let step: Step;
    try {
      if (job.startedAt !== null) step = await this.#locate(job, job.startedAt);
      else if (job.card && cardEnded(job.card)) step = refuse(`card_${job.card}`);
      else if (!job.card && now >= job.deadlineAt) step = await this.#expire(job);
      else {
        this.#active = { job, channel: channel!, renewedAt: now, closed: [] };
        step = await this.#attempt(this.#active);
      }
    } catch (error) {
      step = error instanceof WriterReadError ? failed(error.message) : error instanceof BundleRejected ? refuse('bundle_invalid', { detail: error.fault })
        : defer('internal', { detail: error instanceof Error ? error.name : 'unknown' });
    } finally { this.#active = null; }
    if (job.card && step.kind === 'refuse' && step.code === 'input_withdrawn') step = refuse('card_withdrawn');
    await this.#finish(job, step);
    return true;
  }

  metrics(): string {
    return [...this.#counts].sort().map(([key, n]) => {
      const [result, reason] = key.split('|');
      return `homelab_bot_olive_publication_total{result="${result}",reason="${reason}"} ${n}\n`;
    }).join('');
  }

  // ---- 선점과 차례 ----

  // 다룰 행 하나를 고르는 것과 선점이 한 문장이다. 시작하지 않은 행의 차례는 비우고 새로 얻게 한다. 선점이 살아 있는 행은 기한이 지났어도 고르지 않는다: 그 시도가 PR을 만드는 중일 수 있다.
  // 카드가 기다리는 행은 고르지 않는다. 카드가 있는 행은 게시 창이 지났어도 그 까닭으로 끝내지 않고, 카드가 끝난 행은 연결이 없어도 고른다.
  async #claim(now: number, linked: boolean, cards: ReadonlyMap<string, CardStanding>): Promise<OpenJob | undefined> {
    const carded = (pick: (standing: CardStanding) => boolean) => [...cards].flatMap(([id, standing]) => pick(standing) ? [id] : []);
    const job = (await this.ports.db.query<Record<string, unknown>>('UPDATE front_output_jobs SET attempts = attempts + 1, lease_until = $2::bigint,'
      + ' publish_repo = CASE WHEN pull_started_at IS NULL THEN NULL ELSE publish_repo END WHERE job_id = (SELECT job_id FROM front_output_jobs'
      + " WHERE state = 'open' AND action = 'publication_candidate' AND (lease_until IS NULL OR lease_until <= $1::bigint) AND job_id <> ALL($4::text[])"
      + ' AND ((next_attempt_at <= $1::bigint AND ($3::boolean OR pull_started_at IS NOT NULL OR job_id = ANY($5::text[])))'
      + ' OR (deadline_at <= $1::bigint AND pull_started_at IS NULL AND job_id <> ALL($6::text[])))'
      + ` ORDER BY next_attempt_at, received_at, job_id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING ${COLUMNS}`,
    [now, now + LEASE_MS, linked, carded(standing => standing === 'waiting' || standing === 'unverified'), carded(cardEnded), carded(() => true)])).rows.map(jobOf)[0];
    return job && { ...job, card: cards.get(job.jobId) };
  }
  // 조각이나 PR을 여럿 읽는 사이에 부른다. 만료된 선점은 잃은 것으로 본다: 그사이 다른 행이 차례를 얻어 PR을 만들었을 수 있다.
  // UPDATE의 조건은 DB를 기다리기 전의 시각이라 기다리는 동안 끝난 선점도 늘린다. 그래서 늘린 뒤의 시각을 앞 만료와 다시 견준다.
  async #renewed(active: Active): Promise<boolean> {
    const now = this.ports.now();
    const expires = active.renewedAt + LEASE_MS;
    if (now - active.renewedAt < RENEW_MS) return true;
    const rows = (await this.ports.db.query("UPDATE front_output_jobs SET lease_until = $3::bigint WHERE job_id = $1 AND state = 'open' AND attempts = $2 AND lease_until > $4::bigint RETURNING job_id",
      [active.job.jobId, active.job.attempt, now + LEASE_MS, now])).rows;
    active.renewedAt = now;
    return rows.length === 1 && this.ports.now() < expires;
  }
  // 같은 지문이거나 같은 일인 다른 행이 PR을 만들고 있는가. 차례를 얻은 시도가 살아 있거나, 시작한 요청의 결과를 아직 모르는 행이다.
  // 저장소마다 하나인 잠금 아래에서 본다: 두 행이 서로를 못 본 채 둘 다 차례를 얻지 못하게 한다.
  async #rival(tx: Database, job: OpenJob, input: InputJob, repo: number, now: number): Promise<boolean> {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`front-publication:${repo}`]);
    return (await tx.query(`SELECT 1 FROM front_output_jobs o JOIN front_input_jobs i ON i.job_id = o.input_job_id WHERE o.action = 'publication_candidate' AND o.state = 'open'`
      + ` AND o.publish_repo = $1 AND o.job_id <> $2 AND (o.pull_started_at IS NOT NULL OR o.lease_until > $3::bigint) AND (o.candidate_digest = $4 OR ${SAME_WORK(5)}) LIMIT 1`,
    [repo, job.jobId, now, job.digest, input.channelId, input.jobId])).rows.length > 0;
  }
  // 차례를 얻은 뒤 같은 지문이나 같은 일의 다른 행이 PR을 확정했는가. 차례를 얻고 나서 찾아본 PR에는 없던 것이다.
  async #settledSince(tx: Database, { job, closed }: Active, input: InputJob, repo: number): Promise<boolean> {
    return (await tx.query("SELECT 1 FROM front_output_jobs o JOIN front_input_jobs i ON i.job_id = o.input_job_id WHERE o.action = 'publication_candidate' AND o.publish_repo = $1"
      + ` AND o.pr_number IS NOT NULL AND o.pr_number <> ALL($2::int[]) AND (o.candidate_digest = $3 OR ${SAME_WORK(4)}) LIMIT 1`,
    [repo, closed, job.digest, input.channelId, input.jobId])).rows.length > 0;
  }
  // 이 뒤로는 기존 PR 찾기와 만들기를 이 행만 한다. 미루면 선점과 함께 차례도 놓는다.
  async #takeTurn(active: Active, input: InputJob, repo: number): Promise<Step | null> {
    const { job } = active;
    return this.ports.db.transaction(async tx => {
      const mine = (await tx.query("SELECT 1 FROM front_output_jobs WHERE job_id = $1 AND state = 'open' AND attempts = $2 FOR UPDATE", [job.jobId, job.attempt])).rows.length === 1;
      if (!mine) return LOST;
      const now = this.ports.now();
      if (await this.#rival(tx, job, input, repo, now)) return defer('thread_busy');
      await tx.query('UPDATE front_output_jobs SET publish_repo = $2, lease_until = $3::bigint WHERE job_id = $1', [job.jobId, repo, now + LEASE_MS]);
      active.renewedAt = now;
      return null;
    });
  }

  // ---- 확인 ----

  async #attempt(active: Active): Promise<Step> {
    const { job, channel } = active;
    const { db } = this.ports;
    const input = await this.#gates(db, job, channel);
    if ('kind' in input) return input;
    const denied = await this.#authorized(input);
    if (denied) return denied;
    active.input = input;
    const fetched = await this.#fetch(active);
    if ('kind' in fetched) return fetched;

    const bundle = readBundle(fetched.bytes, this.#repositories);
    const { head, files } = bundle;
    const repo = head.repository;
    const policy = await this.#policyOf(repo);
    const rules = policy && compilePathPolicy(policy.allowedPaths, policy.deniedPaths);
    if (!policy || !rules?.ok) return refuse('repository_denied');
    const paths = head.entries.map(entry => entry.path);
    const guarded = paths.filter(path => isProtectedPath(path, policy.fullName));
    if (guarded.length && !this.ports.approval) return refuse('protected_path');
    if (guarded.some(isCiPath)) return refuse('ci_path');
    if (paths.some(path => guarded.includes(path) ? pathDenied(rules.policy, path) : !pathAllowed(rules.policy, path))) return refuse('path_not_allowed');
    const firstAt = num((await db.query<{ at: string }>("SELECT min(received_at)::text AS at FROM front_output_jobs WHERE action = 'publication_candidate' AND candidate_digest = $1", [job.digest])).rows[0]?.at);
    const { publication, commit } = renderPublication(bundle, job.digest, policy.identity, firstAt);
    const branch = publicationBranch(job.digest);
    const scanned = scanPublicPayload({ paths, files, publication, branch, marker: branch }, { internalMarkers: [...policy.internalMarkers, ...await this.#internalIds(job)] });
    if (!scanned.ok) return refuse('public_check', { detail: scanned.reason });

    const target = targetOf(job.digest, repo);
    const baseCommit = await this.#writer.readCommit({ target, sha: head.base_commit });
    if (baseCommit?.treeSha !== head.base_tree) return refuse('base_mismatch', { detail: baseCommit ? 'commit_tree' : 'commit_missing' });
    const base = await this.#writer.readTreeLeaves({ target, sha: head.base_tree });
    if (!base?.complete) return refuse('base_mismatch', { detail: 'tree_incomplete' });
    applyBundle(bundle, base.leaves);
    // main이 앞으로 나아간 것은 막지 않는다. 기준에서 만든 커밋을 그대로 올리고 충돌은 PR이 보인다.
    const main = await this.#writer.readDefaultBranch({ target, commit: head.base_commit });
    if (!main.contains) return refuse('base_not_ancestor');
    if (!policy.baseBranches.includes(main.branch)) return refuse('repository_denied', { detail: 'default_branch' });
    const candidate = guarded.length ? { inputJobId: job.inputJobId, candidateDigest: job.digest, repository: policy.fullName, base: main.branch, files: paths } : undefined;
    const barred = candidate && job.card ? await this.#unapproved(db, job, candidate) ?? await this.#cardGone(candidate) : null;
    if (barred) return barred;

    const waiting = await this.#takeTurn(active, input, repo);
    if (waiting) return waiting;
    const same = await this.#findPull(job.digest, repo);
    if (same) return this.#posted(job.digest, repo, same, commit);
    const earlier = await this.#openInThread(active, input, repo);
    if (earlier) return earlier;
    // 이 판정의 읽기는 한도가 작아 차례를 얻고 만들 PR이 정해진 뒤에만 한다.
    const unsafe = await this.#ci(target, policy, base.leaves, main.branch);
    if (unsafe) return unsafe;
    if (!await this.#renewed(active)) return LOST;
    // 다른 까닭으로 올리지 못할 후보를 관리자에게 묻지 않으려고 모든 확인 뒤에 묻는다.
    if (candidate && !job.card) return this.#ask(job, candidate);
    if (candidate) active.approved = { candidate, paths: new Set(guarded) };

    this.#receipts.record(target.key, scanned.receipt);
    return await this.#create({ active, bundle, publication, branch, target, base: main.branch, commit });
  }

  // ---- 확인 카드 ----

  async #ask(job: OpenJob, candidate: ApprovalCandidate): Promise<Step> {
    const card = await this.ports.approval!.open({ ...candidate, cardJobId: job.jobId }, await this.ports.gate.current());
    if (card.opened) return this.#awaiting();
    return card.reason === 'unverified' ? defer('gate_unreadable') : refuse(CARD_REFUSALS[card.reason], { detail: card.reason });
  }
  // 이 후보의 카드가 지금 승인된 채가 아니면 그 까닭이다.
  async #unapproved(db: Pick<Database, 'query'>, job: OpenJob, candidate: ApprovalCandidate): Promise<Step | null> {
    const standing = await this.ports.approval!.standing(db, job.jobId, candidate);
    if (standing === 'approved') return null;
    return cardEnded(standing) ? refuse(`card_${standing}`) : this.#awaiting(standing);
  }
  // 간격을 두지 않는다: 기다리는 카드의 행은 #claim이 고르지 않으므로, 간격은 카드에 답이 온 뒤의 게시만 늦춘다.
  #awaiting(detail?: string): Step {
    return defer('awaiting_approval', { until: this.ports.now(), ...(detail ? { detail } : {}) });
  }
  async #cardGone(candidate: ApprovalCandidate): Promise<Step | null> {
    const seen = await this.ports.approval!.look(candidate);
    return seen === null ? defer('card_unverified') : seen.stands ? null : refuse('card_deleted');
  }

  // 공개되는 바이트에 있으면 안 되는 이 일의 ID. 같은 후보나 같은 부탁에서 나온 앞 행의 것까지 본다. 앞 8자만 적은 꼴도 같은 ID로 본다.
  async #internalIds(job: OpenJob): Promise<string[]> {
    const rows = (await this.ports.db.query<{ job_id: string; run_id: string | null; input_job_id: string }>('SELECT job_id, run_id, input_job_id FROM front_output_jobs WHERE candidate_digest = $1 OR input_job_id = $2',
      [job.digest, job.inputJobId])).rows;
    return [...new Set(rows.flatMap(row => [row.job_id, row.run_id, row.input_job_id]))].flatMap(id => id === null ? [] : [id, id.slice(0, 8)]);
  }

  // 초안 PR도 저장소의 워크플로를 돌린다. 브랜치 push는 기준 커밋의 워크플로로, pull_request는 기본 브랜치와 합친 것으로 돌아 둘 다 본다.
  // 이 읽기는 자격이 없어 출구 IP의 익명 한도를 쓴다. .github가 같으면 한 번만 읽는다.
  async #ci(target: ChangeTarget, policy: ChangeRepositoryPolicy, base: readonly BaseLeaf[], branch: string): Promise<Step | null> {
    const tip = await this.#writer.readBranchHead({ target, branch });
    const commit = tip && await this.#writer.readCommit({ target, sha: tip.sha });
    const now = commit && await this.#writer.readTreeLeaves({ target, sha: commit.treeSha });
    if (!now?.complete) return defer('github', { detail: 'default_branch_tree' });
    const shape = (leaves: readonly BaseLeaf[]) => JSON.stringify(leaves.filter(leaf => leaf.path.startsWith('.github/')).map(leaf => [leaf.path, leaf.mode, leaf.blobSha]).sort());
    for (const leaves of shape(base) === shape(now.leaves) ? [base] : [base, now.leaves]) {
      const ci = await judgeCi(this.#preflight, target, leaves, policy.ci);
      if (ci.ok) continue;
      // 값은 공개 SHA의 해시다. 관리자가 정책의 승인값을 정할 때 이 기록을 본다.
      if (ci.fingerprint) this.ports.log('olive_publication_ci_unapproved', { fingerprint: ci.fingerprint });
      return refuse('ci_policy', { detail: ci.reason });
    }
    return null;
  }

  // 지금 이 부탁으로 써도 되는가. 지나면 그 입력이다. lock이면 트랜잭션 안에서 읽는 근거를 잠근다: 취소(외래 키로 입력 행을 잠근다)와 입력의
  // 끝, 정지와 풀기, 실행 세대의 올림이 이 확인의 앞이나 뒤 한쪽에만 커밋된다.
  async #gates(db: Pick<Database, 'query'>, job: OpenJob, channel: ReplyChannel, lock = false): Promise<InputJob | Step> {
    if (!channel.open()) return defer('disconnected');
    if (lock) {
      await db.query('SELECT 1 FROM front_input_jobs WHERE job_id = $1 FOR UPDATE', [job.inputJobId]);
      await db.query('LOCK TABLE front_stop_ledger IN SHARE MODE');
      await db.query('SELECT 1 FROM front_execution_generation FOR SHARE');
    }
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
    return input;
  }
  async #authorized(input: InputJob): Promise<Step | null> {
    try { await this.ports.gate.authorize(input.actorId, inputScope(input)); return null; } catch (error) { return error instanceof Denied ? refuse('denied') : defer('gate_unreadable'); }
  }

  // ---- 쓰기 직전의 허가 ----

  // writer가 모든 GitHub 쓰기의 바로 앞(토큰을 받은 뒤)에서 부른다. 던지면 보내지 않는다.
  async #authorizeWrite(): Promise<void> {
    const active = this.#active;
    if (!active?.input) throw new PublicationStopped();
    try {
      // 정책은 파일이나 네트워크에서 읽으므로 잠금을 잡기 전에 본다. 거부된 사람은 트랜잭션 안에서 다시 본다.
      active.stopped = await this.#authorized(active.input) ?? await this.#permit(active) ?? undefined;
    } catch (error) {
      active.stopped = defer(error instanceof CommitWithdrawn ? 'disconnected' : 'gate_unreadable');
    }
    if (active.stopped) throw active.stopped.kind === 'refuse' ? new PublicationStopped() : new PolicyUnavailable();
    if (active.pull) active.started = true;
  }
  // 선점, 기한, 입력, 정지와 두 세대, 연결을 한 트랜잭션에서 보고 선점을 늘린다. PR 요청이면 같은 트랜잭션에서 시작을 적는다.
  // 함정: 이 COMMIT과 실제 전송 사이에 온 취소와 정지는 시작보다 뒤의 일이다. 요청은 나가고, 결과는 찾아서 알린다.
  async #permit(active: Active): Promise<Step | null> {
    const { job, channel, input, pull, approved } = active;
    const { db, approval } = this.ports;
    const seen = pull && approved ? await approval!.look(approved.candidate) : null;
    let until = job.card ? Infinity : job.deadlineAt;
    let passed = false;
    return db.transaction(async tx => {
      const now = this.ports.now();
      const mine = (await tx.query("UPDATE front_output_jobs SET lease_until = $3::bigint WHERE job_id = $1 AND state = 'open' AND attempts = $2 AND lease_until > $4::bigint RETURNING job_id",
        [job.jobId, job.attempt, now + LEASE_MS, now])).rows.length === 1;
      if (!mine) return LOST;
      if (now >= until) return refuse('expired');
      const gate = await this.#gates(tx, job, channel, true);
      if ('kind' in gate) return gate;
      if ((await tx.query('SELECT 1 FROM denied_actors WHERE actor_id = $1', [gate.actorId])).rows.length) return refuse('denied');
      const barred = approved ? await this.#unapproved(tx, job, approved.candidate) : null;
      if (barred) return barred;
      passed = true;
      if (!pull) return null;
      // 시계가 다른 봇이 이 선점을 먼저 지난 것으로 보고 차례를 가져갔을 수 있다.
      if (await this.#rival(tx, job, input!, pull.repo, now)) return defer('thread_busy');
      // 순서를 바꾸면 안 된다: 번호를 먼저 보면 두 조회 사이에 확정된 행이 양쪽에서 빠진다.
      if (await this.#settledSince(tx, active, input!, pull.repo)) return defer('thread_busy');
      // 시작을 적는 것과 함께 커밋되고 함께 되돌려진다. 시작을 적은 행은 다시 만들지 않으므로 승인 하나로 나가는 PR 요청은 하나다.
      if (approved) {
        const spent = await approval!.spend(tx, approved.candidate, seen);
        if (!spent.spent) return cardEnded(spent.reason) ? refuse(`card_${spent.reason}`) : spent.reason === 'unverified' ? defer('card_unverified') : refuse('card_refused', { detail: spent.reason });
        until = Math.min(until, spent.until);
      }
      await tx.query('UPDATE front_output_jobs SET pull_started_at = $2, head_sha = $3 WHERE job_id = $1', [job.jobId, now, pull.headSha]);
      return null;
    // 지난 것으로 본 뒤 연결이 닫혔거나 기한이 지났으면 COMMIT하지 않는다. 그 앞의 거절에는 걸지 않는다: 까닭이 연결 끊김으로 바뀐다.
    }, { expiresAt: performance.now() + PERMIT_MS, now: () => performance.now(), commitIf: () => !passed || (channel.open() && this.ports.now() < until) });
  }

  // ---- 만들기와 찾기 ----

  async #create({ active, bundle: { head, files }, publication, branch, target, base, commit: sha }: { active: Active; bundle: ChangeBundle; publication: PublicMetadata; branch: string;
    target: ChangeTarget; base: string; commit: string }): Promise<Step> {
    const { title, body, commitMessage: message, author, committer } = publication;
    const unwritten = (outcome: Exclude<WriterOutcome<unknown>, { kind: 'confirmed' }>): Step => active.stopped ?? failed(outcome.code);
    if (!await this.#writer.readBranchHead({ target, branch })) {
      if (files.length) {
        const blobs = await this.#writer.createBlobs({ target, files: [...files] });
        if (blobs.kind !== 'confirmed') return unwritten(blobs);
      }
      const tree = await this.#writer.createTree({ target, baseTree: head.base_tree,
        entries: head.entries.map(entry => ({ path: entry.path, mode: entry.mode, blobSha: entry.change === 'deleted' ? null : entry.blob })) });
      if (tree.kind !== 'confirmed') return unwritten(tree);
      if (tree.value.treeSha !== head.result_tree) return refuse('github_rejected', { detail: 'tree_mismatch' });
      const commit = await this.#writer.createCommit({ target, treeSha: head.result_tree, parent: head.base_commit, metadata: { message, author, committer } });
      if (commit.kind !== 'confirmed') return unwritten(commit);
      if (commit.value.commitSha !== sha) return refuse('github_rejected', { detail: 'commit_mismatch' });
      const ref = await this.#writer.createRef({ target, branch, sha });
      // 응답을 잃었거나 422면 그것만으로는 까닭을 알 수 없다. 아래에서 실제 브랜치를 본다.
      if (ref.kind !== 'confirmed' && !await this.#writer.readBranchHead({ target, branch })) return unwritten(ref);
    }
    // PR은 브랜치의 이름으로 만들어진다. 그 브랜치가 확인한 커밋을 가리킬 때만 요청한다.
    const now = await this.#writer.readBranchHead({ target, branch });
    if (!now) return defer('github', { detail: 'branch_missing' });
    if (now.sha !== sha) return refuse('branch_taken');
    active.pull = { repo: target.repoId, headSha: sha };
    const pull = await this.#writer.createPull({ target, branch, baseBranch: base, title, body, draft: true });
    if (pull.kind === 'confirmed') return this.#posted(active.job.digest, target.repoId, pull.value, sha);
    if (!active.started) return unwritten(pull);
    if (pull.kind !== 'not_sent') {
      const found = await this.#look(active.job.digest, target.repoId);
      if (found && 'kind' in found) return found;
      if (found) return this.#posted(active.job.digest, target.repoId, found, sha);
      if (pull.kind === 'unknown') return defer('pull_unknown', { detail: pull.code });
    }
    // GitHub이 거절했거나 요청이 닿지 않았다. PR은 없다. 승인을 쓴 요청은 다시 보낼 수 없어 시작을 남긴다.
    const step = failed(pull.code);
    return step.kind === 'defer' && !active.approved ? { ...step, unsent: true } : step;
  }

  // 시작을 적은 행. 새로 만들지 않고 찾기만 한다. 조회하지 못한 것은 PR이 없다는 뜻이 아니므로 확정하지 않는다.
  async #locate(job: OpenJob, startedAt: number): Promise<Step> {
    const found = await this.#look(job.digest, job.repo!);
    const now = this.ports.now();
    // 카드를 기다린 행은 게시 창이 이미 지났을 수 있다. 시작한 때부터 센다.
    const askAt = job.card ? startedAt + PULL_SETTLE_MS : job.deadlineAt;
    if (found && 'kind' in found) return found.kind === 'defer' && now >= askAt ? { ...found, ask: true } : found;
    if (found) return this.#posted(job.digest, job.repo!, found, job.headSha!);
    return now - startedAt >= PULL_SETTLE_MS ? refuse('create_lost') : defer('pull_unknown');
  }
  async #look(digest: string, repo: number): Promise<WriterPullSnapshot | Step | null> {
    try { return await this.#findPull(digest, repo); }
    catch (error) {
      if (error instanceof WriterReadError) return defer('pull_unreadable', { detail: error.message });
      throw error;
    }
  }

  // 이 후보로 봇이 만든 PR. 앞 행에 적힌 번호가 먼저다. 없으면 대상 브랜치를 가리지 않고 모든 상태에서 찾고, 열린 것을 고른다.
  async #findPull(digest: string, repo: number): Promise<WriterPullSnapshot | null> {
    const policy = await this.#policyOf(repo);
    if (!policy) throw new WriterReadError('repository_denied');
    const target = targetOf(digest, repo);
    const recorded = await this.#recorded(digest);
    if (recorded) return this.#recordedPull(target, recorded.number);
    const pulls = (await this.#writer.findPulls({ target, headBranch: publicationBranch(digest) })).filter(pull => pull.authorId === policy.writerBotUserId);
    return pulls.find(pull => pull.state === 'open') ?? pulls[0] ?? null;
  }
  async #recorded(digest: string): Promise<Pull | null> {
    const row = (await this.ports.db.query<{ repo: string; number: number }>("SELECT publish_repo::text AS repo, pr_number AS number FROM front_output_jobs WHERE action = 'publication_candidate'"
      + ' AND candidate_digest = $1 AND pr_number IS NOT NULL ORDER BY settled_at, job_id LIMIT 1', [digest])).rows[0];
    return row ? { repo: num(row.repo), number: row.number } : null;
  }
  // PR은 지울 수 없다. 적어 둔 번호가 없다는 답은 읽을 권한이 없다는 뜻이라 "없음"으로 보지 않는다.
  async #recordedPull(target: ChangeTarget, number: number): Promise<WriterPullSnapshot> {
    const pull = await this.#writer.readPull({ target, number });
    if (!pull) throw new WriterReadError('recorded_pull_missing');
    return pull;
  }
  // 열린 PR이 확인한 커밋을 그대로 실었을 때만 올렸다고 말한다. 브랜치는 확인과 요청 사이에도 움직일 수 있다.
  async #posted(digest: string, repo: number, pull: WriterPullSnapshot, headSha: string): Promise<Step> {
    const policy = await this.#policyOf(repo);
    const carries = policy !== null && pullCarries(pull, { repoId: repo, authorId: policy.writerBotUserId, headBranch: publicationBranch(digest), headSha });
    return { kind: 'posted', pull: { repo, number: pull.number }, text: pull.state !== 'open' ? 'found' : carries ? 'posted' : 'unverified' };
  }

  // 같은 원인의 열린 PR. 후보에는 원인을 적는 칸이 없어 "같은 스레드에서 나온 부탁"을 같은 원인으로 본다(SAME_WORK). 적어 둔 번호를 끝까지 읽는다.
  // 파일이나 제목으로 견주지 않는다: 같은 파일의 다른 일을 막고, 모델이 같은 일을 다르게 쓴 것은 놓친다.
  async #openInThread(active: Active, input: InputJob, repo: number): Promise<Step | null> {
    const { job } = active;
    const rows = (await this.ports.db.query<{ number: number }>('SELECT o.pr_number AS number FROM front_output_jobs o JOIN front_input_jobs i ON i.job_id = o.input_job_id'
      + ` WHERE o.action = 'publication_candidate' AND o.publish_repo = $1 AND o.pr_number IS NOT NULL AND o.candidate_digest <> $2 AND ${SAME_WORK(3)}`
      + ' GROUP BY o.pr_number ORDER BY max(o.settled_at) DESC', [repo, job.digest, input.channelId, input.jobId])).rows;
    // 읽기 토큰은 target마다 따로 받으므로 다른 후보의 PR도 지금 후보의 토큰으로 읽는다.
    for (const { number } of rows) {
      if ((await this.#recordedPull(targetOf(job.digest, repo), number)).state === 'open') return refuse('duplicate_pull', { pull: { repo, number } });
      active.closed.push(number);
      if (!await this.#renewed(active)) return LOST;
    }
    return null;
  }

  // ---- 내용 받기 ----

  async #fetch(active: Active): Promise<{ bytes: Uint8Array } | Step> {
    const { job: { digest }, channel } = active;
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
      const spent = this.#budget.take(channel.id, this.ports.now());
      if (spent !== true) { keep(); return defer('fetch_budget', { until: spent }); }
      const outcome = await channel.fetch(digest, offset);
      if (!outcome.answered) { keep(); return defer('fetch_unknown', { detail: outcome.cause }); }
      outcomes.push(outcome);
      if (!await this.#renewed(active)) return LOST;
      const { piece } = outcome.reply;
      if (piece?.state !== 'chunk' || typeof piece.total !== 'number' || typeof piece.chunk_b64url !== 'string') break;
      offset += Math.floor((piece.chunk_b64url.length * 3) / 4);
      if (offset >= piece.total) break;
    }
    const assembly = assembleCandidate(digest, outcomes);
    if (assembly.kind === 'complete') return { bytes: assembly.bytes };
    if (assembly.kind === 'unknown') return defer('fetch_unknown', { detail: assembly.cause });
    return assembly.kind === 'unavailable' ? refuse('candidate_unavailable') : refuse('candidate_rejected', { detail: assembly.fault });
  }

  // ---- 끝내기 ----

  // 기한이 지났고 PR 요청을 시작한 적이 없다. 이 행이 만든 PR은 없다. 같은 후보의 다른 행이 만든 PR이 있으면 그 번호로 답한다.
  async #expire(job: OpenJob): Promise<Step> {
    const pull = await this.#recorded(job.digest);
    return pull ? { kind: 'posted', pull, text: 'found' } : refuse('expired');
  }

  async #finish(job: OpenJob, step: Step): Promise<void> {
    const reason = step.kind === 'posted' ? (step.text === 'posted' ? '' : step.text) : step.kind === 'refuse' ? step.code : step.reason;
    const now = this.ports.now();
    const written = await this.ports.db.transaction(async tx => {
      if (step.kind === 'defer') {
        const row = (await tx.query<{ retry_reason: string | null; retry_count: number }>("SELECT retry_reason, retry_count FROM front_output_jobs WHERE job_id = $1 AND state = 'open' AND attempts = $2 FOR UPDATE", [job.jobId, job.attempt])).rows[0];
        if (!row) return false;
        const count = row.retry_reason === reason ? Math.min(row.retry_count + 1, RETRY_COUNT_MAX) : 1;
        const at = Math.max(step.until ?? now + Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (count - 1)), now + 1);
        await tx.query('UPDATE front_output_jobs SET retry_reason = $2, retry_count = $3, next_attempt_at = GREATEST(next_attempt_at, $4), lease_until = NULL'
          + `${step.unsent ? ', pull_started_at = NULL, head_sha = NULL' : ''} WHERE job_id = $1`, [job.jobId, reason, count, at]);
        if (step.ask) await this.#say(tx, job, 'unresolved', `front-publication-check:${job.jobId}`);
        return true;
      }
      const posted = step.kind === 'posted' ? step.pull : null;
      const done = (await tx.query("UPDATE front_output_jobs SET state = 'confirmed', outcome = $2, refusal = $3, pr_number = $4, publish_repo = COALESCE(publish_repo, $5), settled_at = $6, lease_until = NULL"
        + " WHERE job_id = $1 AND state = 'open' AND attempts = $7 RETURNING job_id", [job.jobId, posted ? 'posted' : 'not_posted', posted ? null : reason, posted?.number ?? null, posted?.repo ?? null, now, job.attempt])).rows.length === 1;
      if (done) await this.ports.approval?.end(tx, job.jobId);
      const text = step.kind === 'posted' ? step.text : PUBLICATION_REFUSALS[step.code];
      if (done && text !== null) await this.#say(tx, job, text, `front-publication:${job.jobId}`, step.pull);
      return done;
    });
    // 선점을 잃은 시도의 결과는 적지 않는다. 이 시도가 PR을 만들었어도 시작이 적혀 있어 다음 시도가 찾는다.
    if (!written) { this.ports.log('olive_publication_claim_lost', { job: job.jobId, result: step.kind }); return; }
    if (step.kind !== 'defer') this.#partials.delete(job.digest);
    const key = `${step.kind}|${reason}`;
    this.#counts.set(key, (this.#counts.get(key) ?? 0) + 1);
    this.ports.log(`olive_publication_${step.kind}`, { job: job.jobId, ...(reason ? { reason } : {}), ...('detail' in step && step.detail ? { detail: step.detail } : {}),
      ...('pull' in step && step.pull ? { pull: step.pull.number } : {}) });
  }

  // 결과를 적은 트랜잭션 안에서 부탁한 글에 답장으로 한 줄을 넣는다. 정지 중에도 나가는 키다: 이미 생긴 공개 PR과 멈춘 까닭은 알려야 한다.
  // 같은 키는 한 번만 들어가므로 되풀이되는 확인 부탁도 한 번만 나간다.
  async #say(tx: Database, job: OpenJob, text: keyof typeof PUBLICATION_TEXT, key: string, pull?: Pull): Promise<void> {
    const input = await inputById(tx, job.inputJobId);
    if (!input) return;
    const link = pull ? `\nhttps://github.com/${this.#repositories.get(pull.repo)}/pull/${pull.number}` : '';
    await this.ports.store.enqueue({ key, actor: input.actorId, scope: inputScope(input), revision: 'at-send',
      payload: { kind: 'message', channel: input.channelId, content: PUBLICATION_TEXT[text] + link, classification: 'safe_summary', replyTo: input.messageId } }, tx);
  }
}
