import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Server } from 'node:http';
import pg from 'pg';
import { ALERT_DIAGNOSIS_TICK_MS, AlertDiagnosis, waitedAlerts } from './alert-diagnosis.js';
import { alertContext } from './alert-threads.js';
import { AlertIngress } from './alerts.js';
import { presenceOf, showAway } from './away.js';
import { BriefingScheduler } from './briefing.js';
import type { BriefingSources, ObservationSource } from './briefing.js';
import { accountSource } from './briefing-accounts.js';
import { alertSource } from './briefing-alerts.js';
import { briefingSources } from './briefing-observations.js';
import { pullSources } from './briefing-pulls.js';
import { rememberedSource } from './briefing-remembered.js';
import { ARGOCD_APPLICATIONS, GRAFANA_DATASOURCES, SERVICES, TEMPLATES } from './catalog.js';
import { ClaudeTaskBridge } from './claude-task-bridge.js';
import { assembleChange, assembleChangeReview, changeCommandHandler, changePrecondition, guardedTaskCommands, workerRouteAnswers } from './change-assembly.js';
import type { ChangeAssemblyOptions } from './change-assembly.js';
import { CHANGE_PERIODS } from './change-runtime.js';
import { ChangePrivateInputs, ChangeStore, purgeExpiredChangeContentRounds } from './change-store.js';
import { CHANGE_COMMANDS, EXTERNAL_TASK_COMMANDS, FOUNDATION_COMMANDS, MEMORY_COMMANDS, REVIEW_COMMANDS, TASK_COMMANDS, registerCommands } from './commands.js';
import { ConfigError, databasePoolConfig, loadPublisherConfig } from './config.js';
import type { PublisherConfig } from './config.js';
import { z } from 'zod';
import { Denied, DiscordRejected, RateLimited } from './contracts.js';
import type { Clock } from './contracts.js';
import { MIGRATIONS, Postgres, appliedMigrations, migrationVersion } from './database.js';
import { withConnectRetry } from './db-connect.js';
import type { Database } from './database.js';
import { FileDeletionLedger, LedgerError } from './deletion-ledger.js';
import type { DeletionLedger, LedgerStatus } from './deletion-ledger.js';
import { DiscordIngress, DiscordPublisher } from './discord.js';
import { githubDocuments } from './document-source.js';
import { DiscordProtocol, discordHttpApi } from './discord-protocol.js';
import { restWatch } from './discord-rest-watch.js';
import { closeLeftCards, FrontApprovals } from './front-approval.js';
import { FrontButtons, PressUnanswered } from './front-buttons.js';
import type { FrontButtonPorts } from './front-buttons.js';
import { FEEDBACK_TICK_MS, FrontFeedback } from './front-feedback.js';
import { FrontChannelCheck } from './front-channel-check.js';
import { FrontDroppedWords } from './front-dropped-words.js';
import { FrontForgetIntake } from './front-forget-intake.js';
import { FrontEraseAsks } from './front-erase-asks.js';
import { FORGET_TICK_MS, FrontForgetRunner } from './front-forget-runner.js';
import { CLOSE_PULL_TICK_MS, FrontClosePull } from './front-close-pull.js';
import { createFrontLearn } from './front-learn.js';
import { FrontRemember } from './front-remember.js';
import { EXPIRY_TICK_MS, FrontRememberExpiry } from './front-remember-expiry.js';
import { FrontHistory } from './front-history.js';
import { FrontIntake } from './front-intake.js';
import { FrontOliveDesk, openFrontRaw } from './front-olive-desk.js';
import { FrontReactions } from './front-reactions.js';
import { FrontReplies } from './front-replies.js';
import { FrontPublisher, publicationGate } from './front-publication.js';
import { noticeRefusal } from './front-reply-notice.js';
import { FrontReviewer } from './front-review.js';
import { frontReplyMetrics } from './front-reply-metrics.js';
import { FrontWordOutcomes, WORDS_TICK_MS } from './front-word-outcomes.js';
import { FrontReplySender, REPLY_SWEEP_MS } from './front-reply-sender.js';
import { FrontSourceResponder } from './front-source-responder.js';
import type { DeskTimers, FrontRawPort } from './front-olive-desk.js';
import type { DiscordApi } from './discord-protocol.js';
import { ExternalTaskCommands } from './external-task-commands.js';
import type { ExternalTaskCommandHandler } from './external-task-commands.js';
import type { ChangeCommandHandler } from './change-commands.js';
import type { DiscordRest } from './discord.js';
import { ExternalTaskLinks } from './external-task-links.js';
import { ExternalTaskReceiver, externalTaskServer } from './external-task-receiver.js';
import { GatewaySession, discordGatewayUrl } from './gateway.js';
import type { GatewaySocket } from './gateway.js';
import { GatewayBudget, Health } from './health.js';
import { typingActivity } from './activity.js';
import { typingHints } from './typing.js';
import { advisoryLedgerLock, lockClient } from './ledger-lock.js';
import { MemoryService } from './memory.js';
import type { DocumentSource } from './memory.js';
import { MemoryCommands } from './memory-commands.js';
import type { MemoryCommandHandler } from './memory-commands.js';
import type { TaskGateClosedReason } from './ops-metrics.js';
import { PORTS, receivers } from './http.js';
import { errorInfo, jsonLog } from './log.js';
import type { Log } from './log.js';
import { OliveLink } from './olive-link.js';
import type { OliveLinkPorts } from './olive-link.js';
import { loadOliveLinkMaterial } from './olive-link-config.js';
import { PolicyGate } from './policy.js';
import { ReadAdapter } from './read.js';
import { SERVICE_ACCOUNT, grafanaSeries, grafanaTransport, kubernetesTransport, routedTransport } from './read-transports.js';
import { repositoryBaseReader } from './repository-base.js';
import { repositoryKnowledgeReader } from './repository-knowledge.js';
import { repositoryPullReader } from './repository-pull.js';
import { githubReviewIO, policyRepositories } from './github-review-io.js';
import type { GitHubAppCredentials } from './github-app.js';
import { GitHubIngress, RestrictedGitHub, ReviewDisabled, ReviewPolicySchema, ReviewPolicySource, ReviewPublisher, ReviewQueue,
  ReviewReconciler, ReviewRuntime, githubWebhook } from './review.js';
import type { GitHubReader, ReviewContext, ReviewPolicy } from './review.js';
import { HttpReviewWorker } from './review-http.js';
import { RAW_TEXT_PURGE_EVERY_MS, purgeExpiredRawText } from './raw-text-retention.js';
import { RecoveryScheduler } from './recovery.js';
import { reportOverdueOnce, settleBeforeFirstStart } from './restart-prep.js';
import { Runtime } from './runtime.js';
import { SENT_LOOKUP_TICK_MS, SentLookup } from './sent-lookup.js';
import { Store } from './store.js';
import { TASK_ANSWER_PURGE_EVERY_MS, purgeExpiredTaskAnswers } from './task-bridge.js';
import { TaskCommands } from './task-commands.js';
import type { TaskCommandHandler } from './task-commands.js';
import { TaskWorkerSigner } from './task-contracts.js';
import { HttpTaskV2Worker, HttpTaskWorker, TASK_INTAKE_UNREACHED, taskWorkerChangeContract, taskWorkerIntake } from './task-http.js';
import type { TaskIntakeStatus } from './task-http.js';
import { PolicyTaskPlans, TaskPolicySchema } from './task-policy.js';
import { WorkerSigner } from './worker.js';
import { HttpWorker } from './worker-http.js';

// 게시 서버 진입점. 이미지 기본 CMD는 node dist/src/main.js다. 마이그레이션은 src/migrate-main.ts(차트 migration.command).
// 리뷰는 네 조건이 모두 맞을 때만 열고, 아니면 /github을 리뷰 비활성으로만 받는다(D6).
// 작업 레인은 스위치·주소·유효한 task 절이 있을 때만 조립하고, 작업 모드 작업자가 답할 때 명령을 연다. 조립하지 않으면 명령·루프·HTTP 클라이언트가 모두 없다.
// 기억·브리핑은 MEMORY_LEDGER_DIR이 있을 때만 만들고 기동 장벽·주기 루프까지 잇는다. 기억 명령(memory-*)도 그때만 등록·수신한다.
// R08은 EXTERNAL_TASK_EVENTS_ENABLED가 켜졌을 때만 리스너(8082)·명령·루프·지표를 만든다. 작업 레인 스위치와 독립이다.
// 변경 PR은 CHANGE_PR_ENABLED가 true일 때만 명령을 등록하고, 키·정책·작업 레인·리뷰가 모두 있을 때만 writer와 루프를 만든다. 작업자가 v2로 답하기 전에는 접수만 닫힌다.

// 닫혀 있으면 정책 JSON에 리뷰 절이 있어도 리뷰 경로를 열지 않는다. 기본 정책을 못 읽으면 503(PolicyUnavailable)이다.
class GatedReviewPolicy extends ReviewPolicySource {
  constructor(private readonly base: PolicyGate, private readonly opened: () => boolean) { super(base); }
  override async current(): Promise<ReviewContext> {
    if (this.opened()) return super.current();
    await this.base.current();
    throw new ReviewDisabled();
  }
}
// 기동 때 정해지는 세 조건: (a) 스위치 (b) App 자격 (c) 유효한 review 절(comparison null 아님). 정책 변경은 재시작으로만 반영된다.
// publish:null은 닫는 조건이 아니다. 모델은 부르고 게시만 막힌다(publish_limits_unset). 준비 단계는 스위치로 닫는다.
export type ReviewPrecondition = { open: true; app: GitHubAppCredentials; review: ReviewPolicy }
  | { open: false; reason: 'switch_off' | 'app_missing' | 'policy_invalid' };
export function reviewPrecondition(config: Pick<PublisherConfig, 'reviewEnabled' | 'githubReviewApp' | 'policy'>): ReviewPrecondition {
  if (!config.reviewEnabled) return { open: false, reason: 'switch_off' };
  if (!config.githubReviewApp) return { open: false, reason: 'app_missing' };
  const review = ReviewPolicySchema.safeParse(config.policy.review);
  if (!review.success || review.data.comparison === null) return { open: false, reason: 'policy_invalid' };
  return { open: true, app: config.githubReviewApp, review: review.data };
}
// 올리브의 PR 리뷰를 다는 게시기(front-review.ts)의 정적 조건. 하나라도 어긋나면 이 기능만 닫고, 후보는 꺼졌을 때처럼 받자마자 not_posted다.
// 앱과 정책의 조건은 옛 자동 리뷰와 같고 스위치만 다르다.
export type FrontReviewPrecondition = { open: true; app: GitHubAppCredentials } | { open: false; reason: Extract<ReviewPrecondition, { open: false }>['reason'] | 'raw_missing' | 'publish_missing' };
export function frontReviewPrecondition(config: Pick<PublisherConfig, 'frontReview' | 'frontRaw' | 'githubReviewApp' | 'policy'>): FrontReviewPrecondition {
  const gate = reviewPrecondition({ reviewEnabled: config.frontReview === true, githubReviewApp: config.githubReviewApp, policy: config.policy });
  if (!gate.open) return gate;
  // 관리자가 적은 PR 링크를 보관한 원문에서 읽는다.
  if (!config.frontRaw) return { open: false, reason: 'raw_missing' };
  if (gate.review.publish === null) return { open: false, reason: 'publish_missing' };
  return { open: true, app: gate.app };
}
// 작업 레인의 정적 조건. 하나라도 어긋나면 작업 레인만 닫고 대화·리뷰는 그대로 뜬다. 정책 변경은 재시작으로만 반영된다.
export type TaskPrecondition = { open: true; workerUrl: string } | { open: false; reason: TaskGateClosedReason };
export function taskPrecondition(config: Pick<PublisherConfig, 'taskLane' | 'policy'>): TaskPrecondition {
  if (!config.taskLane) return { open: false, reason: 'switch_off' };
  if (!TaskPolicySchema.safeParse(config.policy.task).success) return { open: false, reason: 'policy_invalid' };
  return { open: true, workerUrl: config.taskLane.workerUrl };
}
// (d) 작업자에 리뷰 경로가 있는가. capability 없는 POST라 실행·nonce 소모가 없다. 경로가 있으면 401, 옛 이미지는 404다.
// 옛 이미지에 리뷰를 보내면 404가 응답 불명으로 처리돼 전역 슬롯을 잡는 unknown이 되므로 먼저 확인한다.
export async function reviewWorkerRouted(workerUrl: string, send: typeof fetch, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await send(new URL('/v1/review', workerUrl).href, { method: 'POST', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
    await response.body?.cancel().catch(() => {});
    return response.status === 401;
  } catch { return false; }
}
const MessageChannel = z.object({ channel_id: z.string().min(1) });
export type ManagedLedger = DeletionLedger & { status(): LedgerStatus; close(): Promise<void> };
const T20_PERIODS = { briefingTickMs: 30_000, memoryResumeMs: 60_000, ledgerReopenMs: 60_000 };
// 재조정 주기. PR 재조정은 열린 PR마다 compare를 한 번 부르므로 길게 두고(webhook이 주 경로), 게시 대조는 응답 유실 행만 본다.
const REVIEW_PERIODS = { workerProbeMs: 30_000, deliveryReconcileMs: 60_000, pullRequestReconcileMs: 900_000 };
const TASK_WORKER_PROBE_MS = 30_000;
// 재개 예약 루프(Store.resumeDue) 주기. 재개 시각은 분 단위라 15초 늦어도 "풀리는 시각 1분 뒤"·"30분 안에"를 지킨다.
const MODEL_RESUME_TICK_MS = 15_000;
// 중복 방지 ID의 보관 기한은 7일이라 정리는 드물어도 된다.
const EXTERNAL_PURGE_MS = 3_600_000;
const closedReader: GitHubReader = {
  pullRequest: async () => { throw new Error('review_disabled'); },
  openPullRequests: async () => { throw new Error('review_disabled'); },
  compare: async () => { throw new Error('review_disabled'); },
  mergeBase: async () => { throw new Error('review_disabled'); },
  reviews: async () => { throw new Error('review_disabled'); },
};

export interface PublisherDeps {
  db: Database;
  now?: Clock;
  log?: Log;
  send?: typeof fetch;
  discord?: DiscordApi;
  gatewayUrl?: () => Promise<{ url: string; retryAfterMs?: number }>;
  connect?: (url: string) => GatewaySocket;
  allowGatewayUrl?: (url: URL) => boolean;
  serviceAccount?: { tokenFile: string; caFile: string | null };
  ports?: { app: number; alerts: number; externalEvents?: number };
  idleMs?: number;
  heartbeatEveryMs?: number;
  reconcileEveryMs?: number;
  stopTimeoutMs?: number;
  drainMs?: number;
  registerDelaysMs?: readonly number[];
  recoveryBackoff?: (attempt: number) => number;
  identifySpacingMs?: number;
  // config.memory가 있을 때만 쓴다. 시험이 원장(임시 디렉터리·잠금)·관측 원본·주기를 바꿀 때만 준다.
  ledger?: ManagedLedger;
  documents?: DocumentSource;
  observations?: ObservationSource[];
  briefingTickMs?: number;
  memoryResumeMs?: number;
  ledgerReopenMs?: number;
  t20Backoff?: (attempt: number) => number;
  // 리뷰 주기. 시험만 바꾼다.
  reviewWorkerProbeMs?: number;
  reviewDeliveryReconcileMs?: number;
  reviewPullRequestReconcileMs?: number;
  // 작업 레인 작업자 확인 주기. 시험만 바꾼다.
  taskWorkerProbeMs?: number;
  // 재개 예약 루프 주기. 시험만 바꾼다.
  modelResumeTickMs?: number;
  // R08 보관 정리 주기. 시험만 바꾼다.
  externalPurgeMs?: number;
  // 변경 PR 조립의 시험 주입 자리. 켜져 있을 때만 쓴다.
  change?: Pick<ChangeAssemblyOptions, 'createWriter' | 'deployTargets' | 'periods' | 'verificationPollMs' | 'instrument'>;
  // olive 링크의 시험 주입 자리. 켜져 있을 때만 쓴다(꺼져 있으면 어느 것도 부르지 않는다).
  oliveLink?: Pick<OliveLinkPorts, 'connect' | 'timers' | 'periods'> & { readFile?: (path: string) => string };
  // 원문 보관소의 시험 주입 자리. 링크를 켰고 보관소 설정이 있을 때만 부른다.
  frontRaw?: { open?: (settings: NonNullable<PublisherConfig['frontRaw']>) => FrontRawPort };
  // 버튼 누름을 처리하는 쪽의 시험 주입 자리. 그 스위치를 켰을 때만 쓴다.
  frontButtons?: FrontButtonPorts;
}
export interface Publisher {
  // externalEvents는 R08을 켰을 때만 있다.
  health: Health; gateway: GatewaySession; ports: { app: number; alerts: number; externalEvents?: number };
  // 첫 READY 뒤 조립된 옛 명령 처리기 묶음. 그 전에는 undefined다. Discord 수신은 이 처리기를 부르지 않는다(O08 F5).
  handlers(): CommandHandlers | undefined;
  stop(): Promise<void>;
}
// 옛 수신(DiscordIngress)을 이루는 처리기와 그 처리기가 쓰는 Store·정책. 처리기는 O07 표대로 남아 다른 입구가 부를 수 있다.
export interface CommandHandlers {
  store: Store; gate: PolicyGate; log: Log;
  memory: MemoryCommandHandler | undefined; tasks: TaskCommandHandler | undefined;
  external: ExternalTaskCommandHandler | undefined; changes: ChangeCommandHandler | undefined;
}
// 처리기 묶음으로 옛 수신을 만든다. 운영 조립(startPublisher)이 이 함수로 만든다.
export const commandIngress = (handlers: CommandHandlers, rest: DiscordRest, commands: ReadonlySet<string>) =>
  new DiscordIngress(handlers.store, handlers.gate, rest, true, commands, handlers.log, handlers.memory, handlers.tasks, handlers.external, handlers.changes);
const listen = (server: Server, port: number) => new Promise<number>((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, () => { server.off('error', reject); resolve((server.address() as { port: number }).port); });
});
const closeServer = async (server: Server, timeoutMs: number) => {
  const closed = new Promise<void>(resolve => server.close(() => resolve()));
  server.closeIdleConnections();
  await Promise.race([closed, sleep(timeoutMs)]);
  server.closeAllConnections();
};

// 정상 종료 때 진행 중인 현관 조회를 기다리는 상한. 조회 전송 예산(5초)에 정책·DB 대기를 더해도 들어가고, 기본 종료 기한(20초)의 절반이다.
const FRONT_STOP_WAIT_MS = 10_000;
// 종료 때 nonce를 기다리던 글을 확인하는 데 쓰는 시간의 상한.
const SENT_LOOKUP_STOP_MS = 3_000;
export async function startPublisher(config: PublisherConfig, deps: PublisherDeps): Promise<Publisher> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? jsonLog;
  const send = deps.send ?? fetch;
  const watchRest = restWatch(log);
  const stop = new AbortController();
  const pause = (ms: number) => sleep(ms, undefined, { signal: stop.signal }).catch(() => {});
  const store = new Store(deps.db, now, config.colleagueEnabled === true);
  // 현관 → 감독 v2 연결. 꺼져 있으면 키·인증서 파일을 열지 않고 링크·타이머를 만들지 않는다. 켰는데 재료가 틀리면 다른 자원을 열기 전에 기동을 거절한다.
  log('olive_link', { mode: config.oliveLink ? 'on' : 'off' });
  log('alert_threads', { mode: config.alertDiagnose ? 'diagnose' : config.alertThreads ? 'post' : 'off' });
  // 링크는 기동 때 재료를 읽은 이 함수로 주기마다 다시 읽는다(D-231). 꺼져 있으면 아무도 부르지 않는다.
  const readOliveFile = deps.oliveLink?.readFile ?? ((path: string) => readFileSync(path, 'utf8'));
  // 감독 접수대(말 → 감독 입력·취소, 원문 보관소와 정리 타이머). 링크를 켰을 때만 만든다. 보관소 설정이 없으면 보관소 없이 만들어
  // 입력 갈래만 닫는다(기동을 거절하면 시험 클러스터에서 정지·조회 확인까지 막힌다).
  const deskTimers: DeskTimers = deps.oliveLink?.timers ?? { setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>) };
  const desk = config.oliveLink ? new FrontOliveDesk(deps.db,
    config.frontRaw ? (deps.frontRaw?.open ?? (settings => openFrontRaw(settings, now, log)))(config.frontRaw) : null, now, log, deskTimers, config.frontInputVersion, config.frontLearn === true, config.frontEraseAsk === true) : undefined;
  const gate = PolicyGate.fixed(config.policy, deps.db, now);
  // 감독의 원문 조회에 답하는 처리기. 접수대가 있을 때만(링크를 켰을 때만) 만들고, 접수대의 보관소가 준비되지 않았으면 답하지 않는다.
  const sources = desk ? new FrontSourceResponder({ db: deps.db, gate, conversation: scope => store.conversation(scope), raw: () => desk.stored(), now, log,
    alerts: config.alertDiagnose ? waitedAlerts({ db: deps.db, now, log, kick: () => oliveLink?.kickInputs() }) : undefined }) : undefined;
  const frontReview = frontReviewPrecondition(config);
  if (config.frontReview) log('front_review_gate', frontReview.open ? { state: 'open' } : { state: 'closed', reason: frontReview.reason });
  // 뜰 때의 값이다. 정책은 기동 때 한 번 읽으므로(PolicyGate.fixed) 고친 정책은 다시 떠야 여기와 게시에 반영된다.
  if (config.frontPublication) log('front_publication_gate', await publicationGate(gate));
  // 지우기 확인. 스위치를 켰을 때만 만든다. 출력 장부가 카드를 넘기고, 잊기를 적는 것은 아래의 forget이다.
  const eraseAsks = config.frontEraseAsk ? new FrontEraseAsks({ db: deps.db, store, gate, now, log, learns: config.frontLearn === true, forgets: () => forget?.intake, edit: async input => {
    if (!discord) throw new Error('discord_not_ready');
    await discord.publisher.edit(input);
  } }) : undefined;
  // 감독 출력 효과(답 글·카드·게시·진행)와 감독의 job_lookup을 적고 읽는 장부. 링크를 켰을 때만 만든다(꺼짐에서는 034 두 표를 읽지도 쓰지도 않는다).
  const outputs = config.oliveLink ? new FrontReplies({ db: deps.db, now, log, publish: config.frontPublication === true, review: frontReview.open, eraseAsks,
    noticeLimit: (tx, job) => noticeRefusal(tx, store, job, 'open_limit') }) : undefined;
  const knowledge = config.oliveLink ? repositoryKnowledgeReader({ source: config.frontKnowledgeLookup && config.githubReviewApp ? { app: config.githubReviewApp, repositoryId: config.frontKnowledgeLookup.repositoryId } : undefined,
    log, now, send, shutdown: stop.signal }) : undefined;
  const oliveLink = config.oliveLink ? new OliveLink(config.oliveLink,
    loadOliveLinkMaterial(config.oliveLink, readOliveFile, now()),
    { db: deps.db, store, log, now, readFile: readOliveFile, connect: deps.oliveLink?.connect, timers: deps.oliveLink?.timers, periods: deps.oliveLink?.periods,
      forgetRaw: desk ? ref => desk.forget(ref) : undefined, sources, outputs, bases: repositoryBaseReader({ enabled: () => change !== undefined || config.frontBaseLookup === true, policy: () => gate.current(), log, send, shutdown: stop.signal }),
      // 옛 리뷰가 꺼져 있어도 정책의 저장소 목록은 읽는다. 그래서 REVIEW_ENABLED를 함께 보는 GatedReviewPolicy를 쓰지 않는다.
      pulls: repositoryPullReader({ enabled: () => config.frontPullLookup === true, policy: () => new ReviewPolicySource(gate).current(), log, send, shutdown: stop.signal }),
      knowledge: knowledge?.ask }) : undefined;
  if (desk && oliveLink) desk.attach(oliveLink);
  if (config.frontInputVersion) log('front_input_version', { version: config.frontInputVersion });
  if (config.frontHistory) log('front_history_mode', { mode: 'on', replies: config.frontHistory.replies });
  if (config.frontApproval) log('front_approval_mode', { mode: 'on' });
  if (config.frontSentLookup) log('front_sent_lookup_mode', { mode: 'on' });
  if (config.frontPostWithoutRef) log('front_post_ref_mode', { mode: 'off' });
  if (config.frontForget) log('front_forget_mode', { mode: 'on' });
  if (config.frontRemember) log('front_remember_mode', { mode: 'on' });
  if (config.frontReread) log('front_reread_mode', { mode: 'on' });
  if (config.frontLearn) log('front_learn_mode', { mode: 'on' });
  if (config.frontLearnPull) log('front_learn_pull_mode', { mode: 'on' });
  if (config.frontClosePull) log('front_close_pull_mode', { mode: 'on' });
  if (config.frontFeedback) log('front_feedback_mode', { mode: 'on' });
  if (config.frontEraseAsk) log('front_erase_ask_mode', { mode: 'on' });
  const health = new Health(store, async () => {
    // healthchecks.io ping. URL은 비밀(체크 UUID)이라 오류에도 남기지 않는다.
    const response = await send(config.healthchecksUrl, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000) });
    await response.body?.cancel().catch(() => {});
    if (!response.ok) throw new Error(`heartbeat_http_${response.status}`);
  });
  // 정책의 두 채널을 보는 점검만의 전송. 401을 받은 전송은 다시 뜰 때까지 모든 요청을 거절하므로 접수, 게시와 나눈다.
  const channelCheck = new FrontChannelCheck(config.policy, deps.discord ?? discordHttpApi(config.discordToken, send, now, watchRest), log);
  const droppedWords = new FrontDroppedWords(config.policy, log);
  health.watchFront(() => droppedWords.metrics() + channelCheck.metrics());
  const dropped = (messageId: string, error: unknown) => { droppedWords.count(messageId, error); };
  const kubernetes = kubernetesTransport({ base: config.kubernetes.url, tokenFile: deps.serviceAccount?.tokenFile ?? SERVICE_ACCOUNT.token,
    caFile: deps.serviceAccount ? deps.serviceAccount.caFile : SERVICE_ACCOUNT.ca, applications: ARGOCD_APPLICATIONS, send });
  const grafana = grafanaTransport({ base: config.grafana.url, token: config.grafana.token, datasources: GRAFANA_DATASOURCES, send });
  // Argo CD 앱 상태도 Kubernetes API의 Application CR로 읽는다(D9). argocd-server(자체 서명 TLS)에는 닿지 않는다.
  const reader = new ReadAdapter([...SERVICES], [...TEMPLATES], gate, routedTransport({ kubernetes, argocd: kubernetes,
    victoriametrics: grafana, victorialogs: grafana }), now);
  // stop 신호가 곧 runtime의 종료 신호다. 새 claim을 멈추고 실행 중 작업의 드레인·취소 확인을 바로 시작한다.
  const signer = new WorkerSigner(config.workerKey, now);
  // 객체는 만들기만 한다(I/O 없음). 작업자가 답하기 전에는 명령이 닫혀 있고 루프는 첫 READY 장벽 뒤에 돈다.
  const taskGate = taskPrecondition(config);
  log('task_gate', taskGate.open ? { state: 'waiting_worker' } : { state: 'closed', reason: taskGate.reason });
  health.watchTaskGate(() => taskGate.open ? null : taskGate.reason);
  // 변경 PR. 스위치가 꺼져 있으면 writer·리뷰 서비스·명령·루프를 만들지 않는다.
  const reviewGate = reviewPrecondition(config);
  const changeGate = changePrecondition(config, { taskOpen: taskGate.open, reviewOpen: reviewGate.open });
  log('change_gate', changeGate.open ? { state: 'waiting_worker' } : { state: 'closed', reason: changeGate.reason });
  const taskSigner = taskGate.open ? new TaskWorkerSigner(config.workerKey, now) : undefined;
  // 호출은 v2 세션이 있을 때만 나간다. 스위치를 끄고 되돌릴 때 남은 작성 세션을 /task-release로 정리하려면 이 경로가 있어야 한다. 없으면 레인이 cleanup_pending으로 닫힌 채 남는다.
  const changeWorker = taskGate.open ? new HttpTaskV2Worker(taskGate.workerUrl, taskSigner!, send) : undefined;
  const taskBridge = taskGate.open ? new ClaudeTaskBridge(store, gate, new HttpTaskWorker(taskGate.workerUrl, taskSigner!, send),
    new PolicyTaskPlans(store, send),
    // undefined를 그대로 넘기면 브리지 기본값을 덮어 드레인 없이 바로 끊는다.
    { shutdown: stop.signal, ...(deps.drainMs !== undefined ? { drainMs: deps.drainMs } : {}) }, changeWorker) : undefined;
  // taskLoop와 lanes는 함께 켠다. 하나만 켜면 해제 문구와 실제 슬롯이 어긋난다.
  const taskLoop = !!taskBridge;
  const runtime = new Runtime(store, gate, new HttpWorker(config.workerUrl, send), signer, reader,
    taskBridge, { shutdown: stop.signal, drainMs: deps.drainMs, taskLoop, externalTask: !!config.externalTask });
  const changeReview = changeGate.open ? assembleChangeReview({ store, gate, signer, workerUrl: config.workerUrl, send, now, shutdown: stop.signal, log, ...(deps.drainMs !== undefined ? { drainMs: deps.drainMs } : {}) }) : undefined;
  // 객체는 만들기만 한다(I/O 없음). 조건 (d)를 확인하기 전에는 reviewOpened가 false라 webhook·명령이 닫힌 그대로다.
  const precondition = reviewGate;
  let reviewOpened = false;
  const reviewPolicy = new GatedReviewPolicy(gate, () => reviewOpened);
  const review = precondition.open ? (() => {
    const io = githubReviewIO({ app: precondition.app, repositories: policyRepositories(reviewPolicy, store), send, now, requests: { store, policy: reviewPolicy } });
    const queue = new ReviewQueue(store, io.reader);
    return { queue, reader: io.reader, guidance: io.guidance, discussion: io.discussion,
      runtime: new ReviewRuntime(store, reviewPolicy, queue, io.reader, new HttpReviewWorker(config.workerUrl, send), signer, undefined,
        { shutdown: stop.signal, drainMs: deps.drainMs, lanes: taskLoop, ...(changeReview ? { changeReview: changeReview.service } : {}) }),
      publisher: new ReviewPublisher(store, reviewPolicy, io.reader, new RestrictedGitHub(io.transport), queue, undefined, stop.signal),
      reconciler: new ReviewReconciler(store, reviewPolicy, queue, io.reader, stop.signal) };
  })() : undefined;
  // 둘 다 정책상 유효하지만 위험한 값이다. publish null은 모델만 쓰고 게시가 막히고, reviewSince 0은 열린 PR 전체가 재조정 대상이다.
  log('review_gate', precondition.open
    ? { state: 'waiting_worker', publishLimitsSet: precondition.review.publish !== null, reviewSinceSet: precondition.review.reviewSince > 0 }
    : { state: 'closed', reason: precondition.reason });
  const github = new GitHubIngress(config.githubWebhookSecret, store, reviewPolicy, review?.queue ?? new ReviewQueue(store, closedReader),
    review?.reader ?? closedReader);
  const servers = receivers(health, new AlertIngress(store, gate, config.alertThreads === true, log, config.alertDiagnose === true), { github: githubWebhook(github) }, log);
  // 객체는 만들기만 한다(I/O 없음). 수신 판정은 요청마다 복원 울타리·서명·현재 owner 권한을 본다.
  const external = config.externalTask ? (() => {
    const { environment, restoreEpoch } = config.externalTask;
    const links = new ExternalTaskLinks(store, restoreEpoch === undefined ? {} : { restoreEpoch });
    const receiver = new ExternalTaskReceiver({ store, links, environment, log,
      authorize: (owner, scope, db) => gate.withDatabase(db).authorize(owner, scope) });
    return { links, receiver, server: externalTaskServer(receiver), commands: new ExternalTaskCommands(links, environment, log, config.colleagueEnabled === true) };
  })() : undefined;
  log('external_task_gate', external ? { state: 'open' } : { state: 'closed', reason: 'switch_off' });
  if (external) health.watchExternalTasks(() => external.receiver.metrics());
  // 기억·브리핑 객체는 만들기만 한다(I/O 없음). 원장 잠금 연결·파일은 첫 READY의 기동 장벽에서 연다.
  // 잠금은 풀과 다른 전용 연결이다. 풀은 연결을 돌려쓰거나 닫아 세션 잠금이 유지되지 않는다(ledger-lock.ts).
  // 대화에서 배운 문장을 다루는 길. 스위치를 켰을 때만 만든다. 하루 글의 원본이 note를 읽으므로 브리핑보다 먼저 만든다.
  const learn = config.frontLearn && oliveLink ? createFrontLearn({ db: deps.db, store, gate, link: oliveLink, discord: () => reactionProtocol,
    pull: config.frontLearnPull && config.briefing ? { source: config.frontLearnPull, briefing: config.briefing } : undefined, now, log, send, shutdown: stop.signal }) : undefined;
  // 거둔 부탁의 PR을 닫을지 묻고 닫는 쪽. 스위치를 켰을 때만 만든다. 꺼진 봇에는 그 PR을 닫는 경로가 없다.
  const closePull = config.frontClosePull && config.frontWriterApp ? new FrontClosePull({ db: deps.db, store, gate, app: config.frontWriterApp, now, log, send }) : undefined;
  const t20 = config.memory ? (() => {
    const ledger = deps.ledger ?? new FileDeletionLedger({ dir: config.memory.ledgerDir, db: deps.db, now,
      acceptGeneration: config.memory.acceptGeneration ?? undefined,
      lock: advisoryLedgerLock(lockClient(databasePoolConfig(config.databaseUrl, { application_name: 'homelab-bot-ledger' }))) });
    // 문서 출처는 공개 저장소 두 곳의 커밋 고정 링크만 raw 파일 존재로 확인한다(document-source.ts, 기존 인터넷 443 egress).
    const memory = new MemoryService(deps.db, gate, ledger, deps.documents ?? githubDocuments({ send }), now);
    // 관측 원본: 백업(CNPG, 복원 검증 기록 포함)·인증서(cert-manager 지표)·디스크(node-exporter 지표)·예약 작업(CronJob).
    // kubernetes는 읽기 transport와 같은 연결(SA 토큰·CA)이고 닫기는 종료의 kubernetes.close()가 맡는다.
    // 인증서, 디스크, 경보, 계정은 /read와 같은 Grafana 자격·메트릭 datasource를 쓴다. 설정이 비면 이 원본들을 만들지 않는다.
    const datasource = Object.entries(GRAFANA_DATASOURCES).find(([, kind]) => kind === 'metrics')?.[0];
    const metrics = config.grafana.url && config.grafana.token && datasource
      ? { series: grafanaSeries({ base: config.grafana.url, token: config.grafana.token, send }), datasource } : undefined;
    const sources: BriefingSources = { observations: deps.observations ?? briefingSources({ kubernetes, metrics }, now), pulls: pullSources(send),
      alerts: metrics && alertSource(metrics), accounts: metrics && accountSource(metrics),
      remembered: config.frontRemember && rememberedSource({ db: deps.db, source: config.frontRemember, send, now, shutdown: stop.signal }), learned: learn?.note };
    const briefing = new BriefingScheduler(store, gate, sources,
      { time: config.briefing?.time ?? null, timezone: config.briefing?.timezone ?? null });
    return { ledger, memory, briefing };
  })() : undefined;
  // "잊어 줘". 스위치를 켰을 때만 만든다. 받는 쪽은 적고 답하며, 실행기는 원문을 지우고 끝을 정한다. 만들기만 하고 I/O는 없다.
  let forgetDue = false;
  const forget = config.frontForget && desk && t20 ? (() => {
    const intake = new FrontForgetIntake({ db: deps.db, store, now, log, pause, dropped, settled: channel => desk.settled(channel), kick: () => { forgetDue = true; oliveLink?.kickInputs(); } });
    return { intake, runner: new FrontForgetRunner({ db: deps.db, now, log, raw: () => desk.eraser(), ledger: t20.ledger, kick: () => { oliveLink?.kickInputs(); }, finished: (tx, id) => intake.finished(tx, id) }) };
  })() : undefined;
  if (forget) desk?.attachForgets(() => forget.runner.ready());
  // "기억해 둬: 문장". 스위치를 켰을 때만 만든다. 말이 오기 전에는 GitHub을 부르지 않는다.
  const remember = config.frontRemember && new FrontRemember({ db: deps.db, store, gate, source: config.frontRemember, now, log, send, shutdown: stop.signal, dropped });
  // 그 길로 올린 PR의 30일 정리. 같은 스위치를 따르고, 마지막으로 돈 때를 DB에서 봐 하루에 한 번만 GitHub을 부른다.
  const rememberExpiry = config.frontRemember && new FrontRememberExpiry({ db: deps.db, source: config.frontRemember, now, log, send, shutdown: stop.signal });
  // 버튼 누름을 처리하는 쪽. 켠 스위치의 것만 받는다. 둘 다 꺼졌으면 만들지 않아 상호작용을 내용도 읽지 않고 닫는다.
  // 의견은 올리브의 답에만 달리므로 링크가 있을 때만 만든다.
  const feedback = config.frontFeedback && oliveLink ? new FrontFeedback({ db: deps.db, store, gate, now }) : undefined;
  const feedbackPort = deps.frontButtons?.feedback ?? feedback;
  const buttonPorts: FrontButtonPorts = { ...(config.frontFeedback && feedbackPort ? { feedback: feedbackPort } : {}),
    ...(config.frontEraseAsk && (deps.frontButtons?.erase || forget) ? { erase: deps.frontButtons?.erase ?? eraseAsks } : {}) };
  const buttons = config.frontFeedback || config.frontEraseAsk ? new FrontButtons(buttonPorts) : undefined;
  let briefingEnabled = false;
  health.watchMemory(() => ({ ledger: t20 ? t20.ledger.status().state : 'disabled', briefingEnabled }));
  let taskIntake: TaskIntakeStatus = TASK_INTAKE_UNREACHED;
  if (taskBridge) health.watchTaskLane(() => ({ workerRouted: taskIntake.routed, intakeOpen: taskIntake.open }));
  // 옛 작업자면 이 값이 false라 CHANGE만 닫히고 v1 /task는 그대로 돈다. 작업자는 나중에 바뀌므로 주기로 다시 본다.
  const changeWorkers = { task: false, review: false };
  // 수정 요청(C27)의 PR 리뷰·댓글 읽기. 리뷰 경로가 열려 있을 때만 있다. 작성자 구분 칸은 자료로 쓰지 않아 writer 숫자 ID만 넘긴다.
  const discussion = review ? async (input: { repository: string; pr: number }) => review.discussion.read({ ...input,
    selfAuthors: { reviewApp: [], writerApp: ((await gate.current()).change?.repositories ?? []).map(item => item.writerBotUserId) } }) : undefined;
  const change = changeGate.open && changeReview && taskBridge && changeWorker ? assembleChange({ app: changeGate.app, store, gate, changes: changeReview.changes, review: changeReview.service, bridge: taskBridge, worker: changeWorker,
    kubernetes, send, now, log, shutdown: stop.signal, intakeOpen: () => taskIntake.routed && taskIntake.open, ...(review ? { guidance: review.guidance } : {}),
    ...(discussion ? { discussion } : {}), ...deps.change }) : undefined;
  const changeClosedReason = (): string | null => !changeGate.open ? changeGate.reason : !changeWorkers.task ? 'task_worker_unsupported' : !changeWorkers.review ? 'review_worker_unsupported'
    : !reviewOpened ? 'review_closed' : !taskIntake.open ? 'task_intake_closed' : null;
  const changeCommands = config.changePr ? changeCommandHandler({ store, gate, changes: changeReview?.changes ?? new ChangeStore(deps.db, now), log, closedReason: changeClosedReason, ...(change ? { runtime: change.runtime } : {}),
    ...(change && discussion ? { discussion } : {}) }) : undefined;
  let ports: Publisher['ports'];
  try {
    // 켠 버튼을 처리하는 쪽이 없는 이미지다. 그대로 뜨면 켠 줄 아는 버튼이 눌러도 아무 일이 없으므로, DB에 쓰고 포트를 열기 전에 멈춘다.
    const unhandled = [...(config.frontFeedback && !buttons?.on.feedback ? ['FRONT_FEEDBACK'] : []), ...(config.frontEraseAsk && !buttons?.on.erase ? ['FRONT_ERASE_ASK'] : [])];
    if (unhandled.length) throw new ConfigError(unhandled.map(key => `${key}(on has no handler in this image)`));
    // 다시 켠 첫 기동의 옛 대기 종결(restart-prep.ts). 수신(8080·8081·Gateway)을 열기 전이라 이번 기동에 들어온 것은 고르지 않는다.
    // 실패하면 아무것도 열지 않고 던진다(파드 재시작이 다시 시도한다).
    const settled = await settleBeforeFirstStart(deps.db, now());
    if (settled) log('restart_settled', { ...settled });
    ports = { app: await listen(servers.app, deps.ports?.app ?? PORTS.publisher),
      alerts: await listen(servers.alerts, deps.ports?.alerts ?? PORTS.alerts) };
    if (external) ports.externalEvents = await listen(external.server, deps.ports?.externalEvents ?? PORTS.externalEvents);
  } catch (error) {
    // 한쪽만 열린 채 남으면 프로세스가 반쪽으로 살아 있다(이벤트 루프를 붙잡음). 연 것을 모두 닫고 다시 던진다.
    await Promise.all([closeServer(servers.app, 1000), closeServer(servers.alerts, 1000), external && closeServer(external.server, 1000)]);
    await kubernetes.close();
    throw error;
  }

  // Discord 쪽은 첫 READY에서 봇 사용자 ID를 받은 뒤 만든다. 그 전에는 수신·게시를 하지 않는다(경보·webhook 수신은 계속).
  const api = deps.discord ?? discordHttpApi(config.discordToken, send, now, watchRest);
  // 현관 반응만의 전송. 401을 받은 전송은 다시 뜰 때까지 모든 요청을 거절하므로, 함께 쓰면 반응의 401 하나가 답 발송과 수신을 멈춘다.
  const reactionApi = deps.discord ?? discordHttpApi(config.discordToken, send, now, watchRest);
  // 보낸 글을 ref 줄 없이 찾는 조회만의 전송. 나누는 까닭은 반응과 같다. 429의 멈춤은 store에 적어 함께 쓴다.
  const lookupApi = config.frontSentLookup ? deps.discord ?? discordHttpApi(config.discordToken, send, now, watchRest) : undefined;
  // 앞말 조회만의 전송. 나누는 까닭은 반응과 같다. 전체 429는 store에 적어 함께 쓴다.
  const historyApi = config.frontHistory ? deps.discord ?? discordHttpApi(config.discordToken, send, now, watchRest) : undefined;
  // 누름의 응답만의 전송. 나누는 까닭은 반응과 같다.
  const pressApi = buttons ? deps.discord ?? discordHttpApi(config.discordToken, send, now, watchRest) : undefined;
  let discord: { ingress: DiscordIngress; front: FrontIntake; publisher: DiscordPublisher } | undefined;
  let handlers: CommandHandlers | undefined;
  let protocol: DiscordProtocol | undefined;
  let lookupProtocol: DiscordProtocol | undefined;
  const sentLookup = lookupApi ? new SentLookup({ db: deps.db, discord: () => lookupProtocol, store, online: () => gateway.state.connected, now, log }) : undefined;
  // 확인 카드. 말 입구는 카드에 대한 말을 넘기고, 게시기는 카드를 띄우고 승인을 쓴다. Discord에 붙기 전에는 카드 글을 확인할 수 없어 던진다: 승인을 쓰지 않고 다시 한다.
  const approvals = config.frontApproval && desk ? new FrontApprovals({ db: deps.db, store, now, log, discord: { messageStands: async (channel, message) => {
    if (!protocol) throw new Error('discord_not_ready');
    return protocol.messageStands(channel, message);
  } }, forgets: forget !== undefined }) : undefined;
  let reactionProtocol: DiscordProtocol | undefined;
  let runtimeStarted = false;
  // 수신 허용 목록. 리뷰가 열리면 같은 Set에 더한다(DiscordIngress는 이 참조를 본다).
  const acceptedCommands = new Set<string>([...FOUNDATION_COMMANDS, ...(t20 ? MEMORY_COMMANDS : []), ...(external ? EXTERNAL_TASK_COMMANDS : []), ...(config.changePr ? CHANGE_COMMANDS : [])]);
  const background = new Set<Promise<void>>();
  const track = (task: Promise<void>) => { background.add(task); void task.finally(() => background.delete(task)); };
  const typingHint = typingHints(store, gate, log, track, { shutdown: stop.signal });
  // 현관 조회의 종료 기한. stop()이 남은 기한의 절반(최대 FRONT_STOP_WAIT_MS)에 abort해, 그때까지 끝나지 않은 조회는
  // 같은 키의 고정 안내로 답한다. 남은 절반은 그 outbox 저장과 다른 정리의 몫이다.
  const frontCutoff = new AbortController();
  const loops: Promise<void>[] = [];
  // alive: 이 루프의 한 바퀴가 성공했다는 것이 DB에 닿았다는 증거인지. 하트비트 조건(조율 루프가 최근 60초 안에 돎)은
  // 그런 루프로만 잰다. runtime(store.expire)·publisher(claimDelivery)는 늘 DB를 거친다. 복구 루프는 대기 항목이 없으면
  // DB 없이 끝나므로 생존 근거가 아니다(DB 장애 중에도 정상 ping이 나가지 않게).
  const loop = (name: string, step: () => Promise<boolean>, alive = true, idleMs = deps.idleMs ?? 500) => loops.push((async () => {
    while (!stop.signal.aborted) {
      try {
        const busy = await step();
        if (alive) health.loop();
        if (!busy) await pause(idleMs);
      } catch (error) {
        log(`${name}_failed`, errorInfo(error));
        await pause(1000);
      }
    }
  })());
  // 현관은 놓친 메시지를 history로 받아 오지 않는다. 받아 오면 옛 수신(DiscordIngress.recover)이 그 글을 모델 레인으로 넘긴다.
  // 메울 것이 없으니 READY 장벽과 guard가 세운 gap을 바로 푼다. gap이 남으면 이미 접수된 옛 작업의 claim과 게시가 멈춘 채 남는다.
  const recovery = new RecoveryScheduler(store, async scope => {
    await store.db.query('UPDATE conversations SET gap=false,recovery_token=NULL,recovery_until=NULL WHERE id=$1', [store.scopeId(scope)]);
    return 'done' as const;
  }, log, deps.recoveryBackoff);
  // 새 READY의 복구 장벽. live 이벤트는 이 처리 뒤에 차례로 들어오므로(Gateway 이벤트 순서) 장벽이 서기 전에 처리되지 않는다.
  // DB가 잠시 안 되면 장벽이 설 때까지 다시 시도한다(그동안 이벤트는 기다린다).
  const guard = async (channel: string) => {
    for (let attempt = 0; !stop.signal.aborted; attempt++) {
      try { log('recovery_guard', { conversations: await recovery.guard(channel) }); return; }
      catch (error) { log('recovery_guard_failed', errorInfo(error)); await pause(Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5))); }
    }
  };
  const barrier = async () => {
    for (let attempt = 0; !stop.signal.aborted; attempt++) {
      try { log('recovery_barrier', { conversations: await recovery.barrier() }); return; }
      catch (error) { log('recovery_barrier_failed', errorInfo(error)); await pause(Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5))); }
    }
  };
  // R08 복원 장벽. 게시 트리거는 WAL timeline만 볼 수 있어 pg_dump 복원의 restoreEpoch 변경은 이 호출이 미게시 행보다 먼저 잡아야 한다.
  // Discord를 기다리지 않는다. 울타리를 세우지 못한 동안에는 게시자를 열지 않는다.
  const externalFence = async (): Promise<boolean> => {
    for (let attempt = 0; !stop.signal.aborted; attempt++) {
      try { log('external_task_fence', await external!.links.enforceRestoreFence()); return true; }
      catch (error) { log('external_task_fence_failed', errorInfo(error)); await pause(Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5))); }
    }
    return false;
  };
  // R08을 끈 기동은 남은 연결을 닫고 미게시 알림을 막은 뒤에 게시자를 연다. 끄기 전에 하던 '/detach'가 없어서 끄는 것만으로 닫히게 한다.
  const externalClose = async (): Promise<boolean> => {
    const links = new ExternalTaskLinks(store);
    for (let attempt = 0; !stop.signal.aborted; attempt++) {
      try { log('external_task_closed', await links.detachAll()); return true; }
      catch (error) { log('external_task_close_failed', errorInfo(error)); await pause(Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5))); }
    }
    return false;
  };
  const externalFenced = external ? externalFence() : externalClose();
  loops.push(externalFenced.then(() => {}));
  // 기동 장벽(DECISIONS T20 기동 순서): 원장 열기·재적용(memory.open) → 예약 반영(ensure) → 첫 tick → 게시자.
  // 첫 tick이 지난 회차·12시간 넘은 대기 브리핑을 막기 전에 게시자가 그것을 보내지 않게 한다.
  let memoryOpen = false;
  // 'closed': 원장을 열지 못했지만 open()이 기억이 든 대기 브리핑을 막은 뒤 원장 오류를 다시 던졌다. 기억만 닫고 진행한다.
  // 그 밖의 throw(차단 transaction·재적용의 DB 오류)는 무엇이 막혔는지 모른다. 호출한 쪽이 게시자를 열지 않고 다시 시도한다.
  // 근거: memory.open()은 원장 open·entries 실패에만 LedgerError를 던지고(차단 성공 뒤), 차단이 실패하면 그 DB 오류를 던진다.
  const openMemory = async (): Promise<'open' | 'closed'> => {
    try {
      log('memory_opened', await t20!.memory.open());
      memoryOpen = true;
      return 'open';
    } catch (error) {
      if (!(error instanceof LedgerError)) throw error;
      log('memory_closed', { ...errorInfo(error), stage: error.stage, state: t20!.ledger.status().state });
      return 'closed';
    }
  };
  const t20Barrier = async (): Promise<boolean> => {
    let opened = false, ensured = false;
    for (let attempt = 0; !stop.signal.aborted; attempt++) {
      const step = !opened ? 'memory_open' : !ensured ? 'briefing_ensure' : 'briefing_first_tick';
      try {
        if (!opened) { await openMemory(); opened = true; }
        if (stop.signal.aborted) return false;
        if (!ensured) {
          // ensure()는 transaction이라 교착(deadlock)·DB 오류로 throw할 수 있다. 그때도 게시자를 열지 않는다.
          const result = await t20!.briefing.ensure();
          briefingEnabled = result === 'enabled';
          log('briefing_ensured', { result });
          ensured = true;
        }
        if (stop.signal.aborted) return false;
        log('briefing_first_tick', { outcome: await t20!.briefing.tick() });
        log('t20_barrier_passed', { memory: memoryOpen ? 'open' : 'closed', briefing: briefingEnabled ? 'enabled' : 'disabled' });
        return true;
      } catch (error) {
        log('t20_barrier_failed', { step, ...errorInfo(error) });
        await pause((deps.t20Backoff ?? (n => Math.min(30_000, 1000 * 2 ** Math.min(n, 5))))(attempt));
      }
    }
    return false;
  };
  // 주기 작업. 주기는 실제 시간으로 잰다(deps.now는 업무 시계라 시험에서 멈춰 있을 수 있다).
  // 한 바퀴가 주기보다 길면 다음 바퀴는 끝난 뒤 바로 돈다. DB를 늘 거치지 않으므로 생존 근거가 아니다.
  const every = (name: string, ms: number, step: () => Promise<void>) => {
    let last = -Infinity;
    loop(name, async () => {
      if (Date.now() - last < ms) return false;
      last = Date.now();
      await step();
      return false;
    }, false);
  };
  const t20Loops = () => {
    every('briefing_tick', deps.briefingTickMs ?? T20_PERIODS.briefingTickMs, async () => { await t20!.briefing.tick(); });
    every('memory_resume', deps.memoryResumeMs ?? T20_PERIODS.memoryResumeMs, async () => {
      if (memoryOpen) { const done = await t20!.memory.resume(); if (done) log('memory_resumed', { done }); }
    });
    // 원장을 못 연 채 기동했으면 다시 연다(SSD·PVC·잠금이 나중에 준비되는 경우). 한 번 연 뒤 쓰는 중에 failed·fenced가 되면
    // 다시 열지 않는다(원장도 거부한다). 재기동이 잠금·파일 동일성·세대를 처음부터 다시 확인한다. 열기 중 잠금을 잃은 fenced도 같다.
    every('ledger_reopen', deps.ledgerReopenMs ?? T20_PERIODS.ledgerReopenMs, async () => {
      if (memoryOpen || stop.signal.aborted || t20!.ledger.status().state === 'fenced') return;
      await openMemory().catch(error => { log('memory_open_failed', errorInfo(error)); });
    });
    if (forget) forgetLoop(forget);
  };
  // 잊은 말의 원문을 지우는 루프. 종료는 이 루프를 기다린 뒤 원장과 보관소를 닫는다(stop).
  const forgetLoop = ({ intake, runner }: NonNullable<typeof forget>) => {
    let last = -Infinity;
    let reapplied = false;
    loop('front_forget_tick', async () => {
      if (!forgetDue && Date.now() - last < FORGET_TICK_MS) return false;
      forgetDue = false;
      last = Date.now();
      // 원장이 열린 뒤 한 번만 부른다. 실패하면 tick이 원장을 다시 읽는다. 원장이 닫혀 있어도 tick은 돈다: 원문 지우기는 원장을 기다리지 않는다.
      if (memoryOpen && !reapplied) {
        reapplied = true;
        try { log('front_forget_reapplied', { ...await runner.reapply() }); }
        catch (error) { log('front_forget_reapply_failed', errorInfo(error)); }
      }
      try { await runner.tick(); } finally { await eraseAsks?.expire(); await intake.measure(); }
      return false;
    }, false);
  };
  // 리뷰 루프는 조건 (d)와 첫 READY 장벽을 모두 지난 뒤 시작한다. 장벽 전에 슬롯을 잡으면 복구할 대화 메시지보다 리뷰가 먼저 돈다.
  // 게시 대조·게시, PR 재조정, claim은 함께 출발한다. 실행·게시 직전 live 재확인이 있어 셋의 선후가 안전성을 좌우하지 않는다.
  // 리뷰 runtime은 DB를 거치지만 대화 runtime 루프가 이미 생존 근거라 하트비트에 더하지 않는다.
  let reviewWorkerReady = false;
  let reviewLoopsStarted = false;
  const startReviewLoops = () => {
    if (!review || !reviewOpened || !runtimeStarted || reviewLoopsStarted || stop.signal.aborted) return;
    reviewLoopsStarted = true;
    let reconciled = -Infinity;
    loop('review_publisher', async () => {
      if (Date.now() - reconciled >= (deps.reviewDeliveryReconcileMs ?? REVIEW_PERIODS.deliveryReconcileMs)) {
        reconciled = Date.now();
        await review.publisher.reconcile();
      }
      return review.publisher.deliver();
    }, false);
    every('review_reconcile', deps.reviewPullRequestReconcileMs ?? REVIEW_PERIODS.pullRequestReconcileMs, async () => {
      const result = await review.reconciler.run();
      if (result.admitted || result.limited) log('review_reconciled', result);
    });
    // 열린 뒤 작업자가 옛 이미지·재시작으로 돌아가면 새 claim만 멈춘다. webhook은 계속 받아 재시작 중 댓글 명령을 잃지 않는다.
    loop('review_runtime', () => reviewWorkerReady ? review.runtime.tick() : Promise.resolve(false), false);
  };
  // 작업 루프. 긴 턴이 대화 루프를 기다리게 하지 않으려고 따로 돈다. 대화 runtime 루프가 이미 생존 근거라 하트비트에 더하지 않는다.
  // 작업자가 수락을 닫았으면 새 claim만 멈추고 정리는 계속한다. 볼륨이 찼을 때 공간을 비우는 길이 이 정리다.
  let taskLoopStarted = false;
  const startTaskLoop = () => {
    if (!taskBridge || !runtimeStarted || taskLoopStarted || stop.signal.aborted) return;
    taskLoopStarted = true;
    loop('task_runtime', async () => {
      if (taskIntake.routed && taskIntake.open) return runtime.tickTask();
      if (!stop.signal.aborted) await taskBridge.sweep();
      return false;
    }, false);
  };
  // 변경 루프. 부모는 슬롯을 잡지 않고 자식 job만 레인을 쓴다. 긴 시험 대기가 대화·작업 루프를 늦추지 않게 따로 돈다. 첫 READY 장벽 뒤에 시작한다.
  let changeLoopsStarted = false;
  const startChangeLoops = () => {
    if (!change || !runtimeStarted || changeLoopsStarted || stop.signal.aborted) return;
    changeLoopsStarted = true;
    loop('change_lane', () => change.runtime.laneTick(), false);
    loop('change_children', () => change.runtime.childrenTick(), false);
    loop('change_publish', () => change.runtime.publishTick(), false);
    every('change_reconcile', CHANGE_PERIODS.reconcileMs, async () => {
      const report = await change.runtime.reconcile();
      if (report.confirmed.length || report.blocked.length) log('change_reconciled', { confirmed: report.confirmed.length, stillUnknown: report.stillUnknown.length, blocked: report.blocked.length });
    });
  };
  // REST 요청 하나가 시간 초과(5초)·일시 오류로 실패할 수 있다. 다음 READY(며칠 뒤일 수도)까지 미루지 않고 몇 번 더 시도한다.
  let registering: string | undefined;
  let registerAgain = false;
  let knownApplication: string | undefined;
  let taskOpened = false;
  const register = async (applicationId: string) => {
    if (registering === applicationId) return;
    registering = applicationId;
    try {
      for (const delay of deps.registerDelaysMs ?? [0, 5000, 30_000, 120_000, 300_000]) {
        if (delay) await pause(delay);
        if (stop.signal.aborted) return;
        try { log('commands_registered', await registerCommands(api, applicationId, config.policy.guild)); return; }
        catch (error) {
          log('commands_register_failed', errorInfo(error));
          if (error instanceof RateLimited) await pause(error.retryAfterMs);
        }
      }
    } finally {
      registering = undefined;
      // 진행 중이던 등록은 열리기 전 목록을 보냈을 수 있다.
      if (registerAgain) { registerAgain = false; track(register(applicationId)); }
    }
  };
  // 한 번 열리면 이 프로세스에서는 닫지 않는다. 작업자 재시작마다 Discord 명령을 지웠다 다시 쓰면 대기 작업을 제어할 수 없다.
  const openReview = () => {
    reviewOpened = true;
    for (const name of REVIEW_COMMANDS) acceptedCommands.add(name);
    log('review_gate', { state: 'open' });
    if (knownApplication) {
      if (registering) registerAgain = true;
      else track(register(knownApplication));
    }
    startReviewLoops();
  };
  // 리뷰와 같다. 작업자가 작업 모드로 답한 뒤에 명령을 열고, 한 번 열면 닫지 않는다. 작업자 재시작마다 명령을 지우면 대기 작업을 제어할 수 없다.
  const openTaskLane = () => {
    taskOpened = true;
    for (const name of TASK_COMMANDS) acceptedCommands.add(name);
    log('task_gate', { state: 'open' });
    if (knownApplication) {
      if (registering) registerAgain = true;
      else track(register(knownApplication));
    }
  };
  const gateway = new GatewaySession({
    token: config.discordToken,
    gatewayUrl: deps.gatewayUrl ?? discordGatewayUrl(api),
    budget: new GatewayBudget(store, { spacingMs: deps.identifySpacingMs }),
    health,
    log,
    connect: deps.connect,
    allowUrl: deps.allowGatewayUrl,
    // 자리 비움(C20). 연결·재연결마다 그때의 멈춤 기록에서 봇 상태를 다시 읽는다.
    presence: async () => presenceOf(await store.syncAway()),
    // 누름은 3초 안에 답해야 하는데 앞 말의 처리는 그보다 오래 걸릴 수 있다.
    ...(buttons ? { aside: (type: string) => type === 'INTERACTION_CREATE' } : {}),
    dispatch: async (type, data) => {
      // 입력 중 힌트. 기다리지 않고(뒤 이벤트를 막지 않게) 백그라운드로 돌린다. 오류를 스스로 삼키므로 guard로 가지 않는다.
      if (type === 'TYPING_START') { typingHint(data); return; }
      if (!discord || (type !== 'MESSAGE_CREATE' && type !== 'INTERACTION_CREATE')) return;
      // 메시지는 현관 입구(FrontIntake)로만 간다. 상호작용은 켠 버튼의 누름이 아니면 프로토콜이 Denied로 닫는다.
      try {
        // 진행 중인 현관 처리(조회·outbox 저장)와 그 뒤에 줄 선 이벤트는 stop()이 gateway.drained()로 기다린다.
        // Gateway 정리의 이벤트 대기(2초)는 조회 전송 예산(5초)보다 짧다.
        const handled = protocol!.gateway(type, data, discord.front);
        track(handled.catch(() => {}));
        await handled;
      }
      catch (error) {
        // 이 메시지는 다시 오지 않고 되찾는 길도 없다. guard는 DB가 답할 때까지 기다리므로 그 전에 센다.
        if (type === 'MESSAGE_CREATE') droppedWords.failed(data, error);
        // 확정 거부(권한·채널 종류, 잘못된 payload·입력, 채널 403/404)는 다시 해도 같다. 버린다.
        if (error instanceof Denied || error instanceof z.ZodError || error instanceof DiscordRejected) return;
        if (error instanceof PressUnanswered) { log('front_button_unanswered', { reason: error.reason }); return; }
        log('discord_event_failed', { type, ...errorInfo(error) });
        // 일시 장애(DB·REST·429·정책 확인 불가 등). 그 채널의 활성 스레드·DM에 장벽(gap)을 세우고, 위의 recovery가 history를 읽지 않고 푼다.
        // 장벽은 이 메시지를 메우지 않는다. 설 때까지 다음 이벤트는 기다린다(순서 유지).
        const channel = MessageChannel.safeParse(data);
        if (type === 'MESSAGE_CREATE' && channel.success) await guard(channel.data.channel_id);
      }
    },
    onReady: async ready => {
      sentLookup?.connected();
      channelCheck.ready();
      if (!discord) {
        loop('front_channel_check', () => channelCheck.step(), false);
        protocol = new DiscordProtocol(api, ready.userId, now, sentLookup, config.policy, buttons && pressApi ? { desk: buttons, api: pressApi } : undefined);
        reactionProtocol = new DiscordProtocol(reactionApi, ready.userId, now);
        if (lookupApi) lookupProtocol = new DiscordProtocol(lookupApi, ready.userId, now);
        // 기억 명령은 원장이 켜졌을 때만 받는다. 장벽 전·기억이 닫힌 동안은 MemoryNotReady로, 종료 중이면 바로 "쓸 수 없음"으로 답한다.
        const memoryCommands = t20 && new MemoryCommands(t20.memory, () => t20.ledger.status().state, () => stop.signal.aborted, now, config.colleagueEnabled === true);
        const plainTaskCommands = taskBridge && new TaskCommands(store, gate, taskBridge, () => taskIntake, track, log);
        // 답 봉인은 스위치와 무관하다. 켰다가 끈 뒤에도 남은 CHANGE 질문의 답이 events로 들어가면 대화 모델에 샌다.
        const taskCommands = plainTaskCommands && guardedTaskCommands(plainTaskCommands, change?.inputs ?? new ChangePrivateInputs(deps.db, now), gate);
        handlers = { store, gate, log, memory: memoryCommands || undefined, tasks: taskCommands, external: external?.commands, changes: changeCommands };
        const history = config.frontHistory && desk ? new FrontHistory({ db: deps.db, gate, reader: new DiscordProtocol(historyApi!, ready.userId, now), raw: channel => forget?.intake.busy(channel) ? null : desk.source(),
          limits: store, replies: config.frontHistory.replies, now, log }) : undefined;
        discord = { ingress: commandIngress(handlers, protocol, acceptedCommands),
          front: new FrontIntake(store, gate, reader, frontCutoff.signal, log, desk,
            config.alertThreads ? scope => alertContext(deps.db, store.scopeId(scope)) : undefined, history, approvals, forget?.intake, config.frontReread ? history : undefined, remember, closePull, feedback, config.frontEraseAsk === true), publisher: new DiscordPublisher(store, gate, protocol, undefined, Boolean(config.briefing), approvals !== undefined, sentLookup, config.frontPostWithoutRef, closePull !== undefined, buttons?.on) };
        const publisher = discord.publisher;
        const publish = () => {
          let reconciled = 0;
          loop('publisher', async () => {
            if (now() - reconciled >= (deps.reconcileEveryMs ?? 30_000)) { reconciled = now(); await publisher.reconcile(); }
            return publisher.deliver();
          });
        };
        // 기억·브리핑이 켜져 있으면 게시자(reconcile·deliver 모두)는 기동 장벽 뒤에 연다. 대화 수신·복구 장벽·runtime claim은 기다리지 않는다
        // (그동안 나온 답은 outbox에 쌓였다가 게시자가 열리면 나간다). 장벽은 이벤트 순서 밖에서 돌아 Gateway 이벤트를 막지 않는다.
        // R08 복원 장벽(끈 기동은 연결 닫기)도 같은 자리에서 게시자 앞에 선다.
        loops.push((async () => {
          if (!await externalFenced) return;
          if (t20 && !await t20Barrier()) return;
          if (stop.signal.aborted) return;
          publish();
          if (t20) t20Loops();
        })());
        loop('recovery', () => recovery.runDue(), false);
        loop('typing', typingActivity(store, gate, api, log, stop.signal), false);
      }
      await barrier();
      // 작업 claim은 첫 장벽이 선 뒤에 시작한다. 재시작 때 남은 queued 작업이 중단 중 메시지를 history로 복구하기 전에
      // 이전 입력으로 모델을 부르지 않게 한다. 이후 READY의 장벽은 claim의 gap 조건이 막는다.
      // read는 모델 응답을 기다리지 않게 따로 돈다. 늘 DB를 거치므로 생존 근거다.
      if (!runtimeStarted && !stop.signal.aborted) {
        runtimeStarted = true;
        loop('runtime', () => runtime.tick());
        loop('read', () => runtime.tickRead());
        // 모델 멈춤의 저절로 재개. 같은 작업 행을 대기열로 돌릴 뿐이라 계정·모델·실행기는 그대로다(D-14 조건 2).
        every('model_resume', deps.modelResumeTickMs ?? MODEL_RESUME_TICK_MS, async () => {
          const resumed = await store.resumeDue();
          if (resumed) log('model_resumed', { jobs: resumed });
        });
        // 자리 비움: 멈춤 회차를 맞추고 Gateway 상태를 멈춤이면 idle, 풀리면 online으로 둔다(바뀐 때만 보낸다).
        every('model_away', deps.modelResumeTickMs ?? MODEL_RESUME_TICK_MS, () => showAway(store, gateway));
        startReviewLoops();
        startTaskLoop();
        startChangeLoops();
      }
      // 명령 등록과 history 대조 자체는 이벤트 처리 순서 밖에서 돈다(대조가 30초까지 걸려도 상호작용 ACK가 밀리지 않게).
      knownApplication = ready.applicationId;
      track(register(ready.applicationId));
    },
  });
  health.watchGateway(() => gateway.state);
  const heartbeat = setInterval(() => { health.heartbeat().catch(error => log('heartbeat_failed', errorInfo(error))); },
    deps.heartbeatEveryMs ?? 10_000);
  // Discord를 기다리지 않는다. Discord 장애 중에도 webhook의 댓글 명령은 받아 대기열에 둘 수 있어야 한다(claim만 장벽 뒤).
  if (review) every('review_worker_probe', deps.reviewWorkerProbeMs ?? REVIEW_PERIODS.workerProbeMs, async () => {
    reviewWorkerReady = await reviewWorkerRouted(config.workerUrl, send, stop.signal);
    if (reviewWorkerReady && !reviewOpened && !stop.signal.aborted) openReview();
  });
  if (taskGate.open) every('task_worker_probe', deps.taskWorkerProbeMs ?? TASK_WORKER_PROBE_MS, async () => {
    const before = taskIntake;
    taskIntake = await taskWorkerIntake(taskGate.workerUrl, send, stop.signal);
    if (before.routed !== taskIntake.routed || before.open !== taskIntake.open) log('task_worker_intake', { routed: taskIntake.routed, open: taskIntake.open, reasons: taskIntake.reasons });
    if (taskIntake.routed && !taskOpened && !stop.signal.aborted) openTaskLane();
  });
  if (change && taskGate.open) every('change_worker_probe', deps.taskWorkerProbeMs ?? TASK_WORKER_PROBE_MS, async () => {
    const task = await taskWorkerChangeContract(taskGate.workerUrl, send, stop.signal);
    const routed = await workerRouteAnswers(config.workerUrl, '/v1/change-review', send, stop.signal);
    if (task !== changeWorkers.task || routed !== changeWorkers.review) log('change_workers', { task, review: routed });
    changeWorkers.task = task;
    changeWorkers.review = routed;
  });
  // 원문 보존 정리(CHANGE 원문·artifact·brief 7일, 작업 레인 질문 답 7일, 입력·질문·결과·게시 본문 7일)는 DB만 쓴다. 레인 스위치·작업자 수락·READY 장벽과 묶으면
  // 레인을 끈 채 재시작했을 때 이미 지울 때가 된 원문이 다시 켤 때까지 남으므로 늘 돈다.
  every('change_retention', CHANGE_PERIODS.retentionMs, async () => {
    const purged = await purgeExpiredChangeContentRounds(store.db, store.now());
    if (purged) log('change_content_purged', { purged });
  });
  every('task_answer_retention', TASK_ANSWER_PURGE_EVERY_MS, async () => {
    const purged = await purgeExpiredTaskAnswers(store.db, store.now());
    if (purged) log('task_answers_purged', { purged });
  });
  // 7일 지난 원문 집계는 이 프로세스의 정리가 한 번 끝난 뒤 그 정리와 같은 시각으로 센다.
  // 실패하거나 정리가 한 바퀴 한도에 닿았으면(deferred) 다음 바퀴의 정리 뒤 다시 센다.
  let overdueCounted = false;
  every('raw_text_retention', RAW_TEXT_PURGE_EVERY_MS, async () => {
    const at = store.now();
    const purged = await purgeExpiredRawText(store.db, at);
    if (purged.events || purged.prompts || purged.results || purged.outbox) log('raw_text_purged', { ...purged });
    if (overdueCounted) return;
    const overdue = await reportOverdueOnce(store, gate, { now: at, purged });
    if (overdue === 'deferred') return;
    overdueCounted = true;
    if (overdue) log('raw_text_overdue', { counts: overdue });
  });
  if (closePull) every('front_close_pull', CLOSE_PULL_TICK_MS, () => closePull.step());
  if (rememberExpiry) every('front_remember_expiry', EXPIRY_TICK_MS, () => rememberExpiry.step());
  if (external) every('external_task_purge', deps.externalPurgeMs ?? EXTERNAL_PURGE_MS, async () => {
    const purged = await external.links.purge();
    if (purged.events || purged.connections) log('external_task_purged', purged);
  });
  // 확인 카드를 끈 봇은 켜져 있을 때 남은 카드를 닫은 뒤에만 Discord에 붙는다. 끈 봇은 무시한 말을 적어 두지 않으므로, 카드를 남긴 채 말을 받으면
  // 다시 켠 봇이 그 말을 처음 온 것으로 본다. 게시만 끈 봇도 게시 후보의 카드를 닫는다. 닫지 못하면 붙지 않고 다시 하며, 그사이 종료되면 붙지 않고 끝난다. 열린 카드가 없으면 쓰는 행이 없다.
  const connect = async () => {
    for (let attempt = 0; !(config.frontApproval && config.frontPublication) && !stop.signal.aborted; attempt++) {
      try {
        const closed = await closeLeftCards(deps.db, now(), config.frontApproval ? 'published' : undefined);
        if (closed) log('front_approval_left_cards', { closed });
        break;
      }
      catch (error) { log('front_approval_left_cards_failed', errorInfo(error)); await pause(Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5))); }
    }
    if (!stop.signal.aborted) gateway.start();
  };
  // 기다리지 않는다. 닫기를 다시 하는 동안에도 경보·webhook 수신과 /readyz는 열려 있다.
  loops.push(connect());
  if (oliveLink) {
    // 감독 답 글 발송기. 링크를 켰을 때만 만든다(꺼짐에서는 발송 루프·정리 박자가 없고 034 두 표를 읽지 않는다). Discord 쓰기는 첫 READY 뒤의
    // 프로토콜로만 한다. 두 루프는 연결이 없거나 할 일이 없으면 DB를 덜 거치고 돌아오므로 하트비트 생존 근거로 쓰지 않는다(alive=false).
    const replies = new FrontReplySender({ db: deps.db, link: oliveLink, gate, store, discord: () => protocol, now, log, lookup: sentLookup, withoutRef: config.frontPostWithoutRef, feedback: config.frontFeedback });
    loop('front_reply_send', () => replies.step(), false);
    loop('front_reply_sweep', () => replies.sweep(), false, deps.idleMs ?? REPLY_SWEEP_MS);
    if (sentLookup) every('sent_lookup', SENT_LOOKUP_TICK_MS, () => sentLookup.step());
    const reactions = new FrontReactions({ db: deps.db, store, discord: () => reactionProtocol, now, log, learns: config.frontLearn === true, erases: config.frontEraseAsk === true });
    loop('front_reactions', () => reactions.step(), false);
    for (const { name, everyMs, step } of learn?.loops ?? []) every(name, everyMs, step);
    // 끝난 말을 세는 질의는 수집 때가 아니라 여기서 돈다. 수집은 기억해 둔 값만 읽는다.
    const words = new FrontWordOutcomes({ db: deps.db, now, log, erases: config.frontEraseAsk === true });
    every('front_words', WORDS_TICK_MS, () => words.step());
    if (feedback) every('feedback_count', FEEDBACK_TICK_MS, () => feedback.measure());
    // 올리브의 변경 후보로 초안 PR을 만드는 게시기. 꺼져 있으면 만들지 않고, 장부는 후보를 받자마자 not_posted로 확정한다.
    // 보호 경로는 확인 카드까지 켜져 있을 때만 승인을 받아 올린다. 카드가 꺼져 있으면 늘 거절한다.
    const writerApp = config.frontPublication ? config.frontWriterApp : undefined;
    const publications = writerApp ? new FrontPublisher({ db: deps.db, link: oliveLink, gate, store, app: writerApp, now, log, send, forgets: forget !== undefined, feedback: config.frontFeedback, approval: approvals }) : undefined;
    if (publications) loop('front_publication', () => publications.step(), false);
    // 올리브의 PR 리뷰를 리뷰 App으로 다는 게시기. 꺼졌거나 조건이 모자라면 만들지 않는다.
    const reviews = frontReview.open && desk ? new FrontReviewer({ db: deps.db, link: oliveLink, gate, store, desk, app: frontReview.app, now, log, send }) : undefined;
    if (reviews) loop('front_review', () => reviews.step(), false);
    // 심각 경보의 자동 진단. 스위치가 diagnose일 때만 만든다(그 밖에서는 036의 표를 읽지 않는다).
    if (config.alertDiagnose && desk) {
      const diagnosis = new AlertDiagnosis({ db: deps.db, gate, desk, store, now, log });
      loop('alert_diagnosis', () => diagnosis.step(), false, deps.idleMs ?? ALERT_DIAGNOSIS_TICK_MS);
    }
    health.watchOliveLink(async () => oliveLink.metrics() + (desk?.metrics() ?? '') + replies.metrics() + reactions.metrics() + (publications?.metrics() ?? '') + (reviews?.metrics() ?? '') + (sentLookup?.metrics() ?? '') + (forget?.intake.metrics() ?? '') + (learn?.metrics() ?? '') + words.metrics() + (feedback?.metrics() ?? '')
      + await frontReplyMetrics(deps.db, now(), { sender: replies, ledger: outputs }));
    oliveLink.start();
    desk?.start();
    // 기다리지 않는다. GitHub이 느리거나 막혀도 봇은 그대로 뜨고, 먼저 온 물음이 있으면 이 읽기가 비켜선다.
    void knowledge?.preread();
  }
  log('publisher_started', { ports, policyRevision: config.policy.revision, services: SERVICES.length });

  let stopped: Promise<void> | undefined;
  return { health, gateway, ports, handlers: () => handlers, stop: () => stopped ??= (async () => {
    // 전체 종료 기한 하나(기본 20초, kubelet 유예 30초 안). 단계별 대기를 차례로 더하지 않고 남은 시간을 나눈다.
    // 최악: Gateway 정리(≤4초)·수신 서버(≤5초)는 runtime의 드레인(10초)+cancel(대화 5초·리뷰 10초)과 동시에 돌아 기한 안에 끝난다.
    // 전역 슬롯이 하나라 대화와 리뷰가 함께 드레인하지 않는다.
    const deadline = Date.now() + (deps.stopTimeoutMs ?? 20_000);
    const left = () => Math.max(0, deadline - Date.now());
    stop.abort();
    clearInterval(heartbeat);
    const frontCut = setTimeout(() => frontCutoff.abort(), Math.min(FRONT_STOP_WAIT_MS, Math.floor(left() / 2)));
    await Promise.all([gateway.stop(Math.min(2000, left())), oliveLink?.stop(Math.min(2000, left())),
      closeServer(servers.app, Math.min(5000, left())), closeServer(servers.alerts, Math.min(5000, left())),
      external && closeServer(external.server, Math.min(5000, left()))]);
    // 진행 중인 한 바퀴(드레인·취소 확인 포함)와 이미 받은 Gateway 이벤트(느린 조회 뒤에 줄 선 메시지)는 기한까지 기다린다.
    // 넘으면 lease 만료가 unknown으로 남기고, 처리를 마치지 못한 메시지는 답 없이 남는다(재기동 뒤 지난 메시지를 읽지 않는다).
    // 잊기와 기억과 버튼 누름은 이벤트 차례 밖에서 돌므로, 줄 선 이벤트가 끝난 뒤에 기다린다. 잊기와 기억의 시한은 받은 때부터 재고 전체 기한보다 짧다.
    // 여기서 끊기면 PR을 올리고도 답과 표식을 적지 못한다. 같은 문장을 다시 보내면 그 PR을 찾아 답한다.
    await Promise.race([Promise.all([...loops, ...background, gateway.drained().then(() => Promise.all([forget?.intake.idle(), remember?.idle(), buttons?.idle()]))]), sleep(left())]);
    clearTimeout(frontCut);
    // 루프가 멈춘 뒤다. nonce를 기다리던 글은 다시 뜨면 기억에 없으므로 지금 확인하고 적는다.
    await sentLookup?.close(Math.min(SENT_LOOKUP_STOP_MS, left()));
    // 원장: 위에서 루프가 멈춰 새 tick·resume·재열기가 없다. close()가 줄 선 쓰기를 마친 뒤 파일을 닫고 잠금을 놓는다.
    // 남은 기한(최소 1초)까지만 기다린다. 못 마쳐도 프로세스가 끝나면 잠금 연결이 닫혀 PostgreSQL이 세션 잠금을 푼다.
    await Promise.all([Promise.race([kubernetes.close(), sleep(1000)]),
      t20 && Promise.race([t20.ledger.close().catch(error => log('ledger_close_failed', errorInfo(error))), sleep(Math.max(1000, left()))]),
      // 보관소는 말 입구가 멈춘 뒤에 닫는다(본 시각을 하한에 남기고 폴더를 놓는다).
      desk && Promise.race([desk.stop(), sleep(Math.max(1000, left()))])]);
    log('publisher_stopped');
  })() };
}

async function main(): Promise<void> {
  const log = jsonLog;
  let config: PublisherConfig;
  try { config = loadPublisherConfig(process.env, Date.now()); }
  catch (error) {
    log('config_invalid', { problems: error instanceof ConfigError ? error.problems : ['unknown'] });
    process.exitCode = 1; return;
  }
  const pool = new pg.Pool(databasePoolConfig(config.databaseUrl));
  pool.on('error', error => log('database_pool_error', errorInfo(error)));
  const db = new Postgres(pool);
  try {
    const applied = await withConnectRetry(() => appliedMigrations(db), {
      onRetry: (attempt, error) => log('database_connect_retry', { attempt: String(attempt), ...errorInfo(error) }) });
    const missing = MIGRATIONS.map(migrationVersion).filter(version => !applied.has(version));
    if (missing.length) { log('schema_not_migrated', { missing }); await pool.end(); process.exitCode = 1; return; }
  } catch (error) { log('database_unavailable', errorInfo(error)); await pool.end().catch(() => {}); process.exitCode = 1; return; }
  let publisher: Publisher;
  try { publisher = await startPublisher(config, { db, log }); }
  catch (error) {
    // olive 링크 재료의 거절은 ConfigError다. 사유(키 이름과 사유)만 남긴다. 값은 담지 않는다.
    log('publisher_start_failed', error instanceof ConfigError ? { problems: error.problems } : errorInfo(error));
    await pool.end().catch(() => {});
    process.exitCode = 1;
    // 열린 자원은 startPublisher가 닫는다. 그래도 무언가 남아 프로세스가 반쪽으로 살아 있지 않게 5초 뒤 끝낸다.
    setTimeout(() => process.exit(1), 5000).unref();
    return;
  }
  let shutting = false;
  const shutdown = (signal: string) => {
    if (shutting) return;
    shutting = true;
    log('shutdown', { signal });
    // 기한을 넘긴 작업이 연결을 쥐고 있으면 pool.end()가 끝나지 않는다. 오래 기다리지 않는다.
    void publisher.stop().finally(async () => { await Promise.race([pool.end().catch(() => {}), sleep(2000)]); process.exit(0); });
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
