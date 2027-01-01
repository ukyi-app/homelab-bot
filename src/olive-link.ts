// 현관 → 감독 v2 연결(olive 링크). 감독 Service에 상호 TLS 연결 하나를 열고(D-66), 연결마다 인사부터 한 뒤 감독의 조회에 답한다.
// 이 조각이 하는 것: 연결·재연결, 인사, stop_record_lookup → stop_record, 감독의 job_lookup → job_status(unknown),
// 정지 원장을 따라 감독에 정지·풀기 효과 보내기(olive-link-stop.ts, 연결마다 하나), 입력 표(033)를 따라 감독에 입력·취소 효과 보내기
// (olive-link-input.ts, 연결마다 하나), 인사가 agreed일 때마다 실행 세대를 묻고 더 높은 값을 033에 적어 이 연결의 검증 권위 값으로 쓰기,
// 재료 파일 다섯을 주기마다 다시 읽어 바뀌고 한 벌로 맞으면 통째로 바꾼 뒤 새 재료로 다시 붙기(D-231. 맞지 않으면 옛 재료 그대로 + 경보 기록).
// 감독의 원문 조회(source_fetch)는 받기 줄 밖에서 원문 조회 응답기(front-source-responder.ts)에 넘긴다. 응답기가 없으면 처리기 없는 조회다.
// 감독의 저장소 기준 조회(base_lookup), PR 고정 조회(pull_lookup), 지식 글 조회(knowledge_fetch)도 받기 줄 밖에서 읽는 쪽(repository-base.ts,
// repository-pull.ts, repository-knowledge.ts)에 넘긴다.
// GitHub를 기다리기 때문이다.
// 감독 출력 효과(답 글·카드·게시·진행)와 감독의 job_lookup은 받기 줄 안에서 출력 장부(front-replies.ts)에 적고 읽어 job_status로 답한다.
// 출력 효과를 검증할 때는 DB에 남은 실행 세대(033·032)를 이 연결의 권위 값에 합친다. 장부가 없으면 출력 효과는 검증만 하고 job_lookup은 unknown이다.
// 답 글 발송기(front-reply-sender.ts)가 지금 연결로 감독에 답 글 내용을 묻는다(candidate_fetch → candidate_chunk, replyChannel). 링크는 묻고 답을
// 기다림에 넘기기만 하고, 그 기다림은 받기 줄 밖(발송기)에 있다. Discord에는 링크가 보내지 않는다.
// 배우기(front-learn.ts)가 지금 연결로 감독에 배운 문장을 묻는다(learned_fetch → learned_chunk, learnedFetch). 묶음을 읽고 버리는 것까지 여기서 하고,
// 문장의 글은 돌려주기만 한다.
// 하지 않는 것: 처리기 없는 조회의 답(기록 한 줄), 유휴 중 살아 있음 확인.
// 링크의 실패는 /readyz를 바꾸지 않는다(Gateway 단절과 같은 원칙). 지표와 기록으로만 드러낸다.
// node:tls를 가져오는 모듈은 이것 하나다. 조립(main.ts)은 스위치가 켜졌을 때만 이 클래스를 만든다.
import { readFileSync } from 'node:fs';
import * as tls from 'node:tls';
import { ConfigError } from './config.js';
import type { Database } from './database.js';
import type { Log } from './log.js';
import { afterHandshake, freshIds, seal, verify } from './olive-control.js';
import type { AwaitedRequest, Generations, HandshakeState, Party, Verified } from './olive-control.js';
import { NonceBook } from './olive-control-nonces.js';
import { encodeFrame, FrameDecoder } from './olive-framing.js';
import type { DecodedEnvelope } from './olive-framing.js';
import { readOliveLinkMaterial } from './olive-link-config.js';
import type { MaterialVerdict, OliveLinkMaterial, OliveLinkSettings } from './olive-link-config.js';
import { checkSupervisor, supervisorUri } from './olive-tls.js';
import type { TlsMaterial } from './olive-tls.js';
import { LINK_LOCK_HOLD_MS, STOP_RECORD_REPLY_MS, StopFollower } from './olive-link-stop.js';
import { InputFollower, syncExecutionGeneration } from './olive-link-input.js';
import type { GenerationAuthority } from './olive-control-generations.js';
import type { StopChannel, StopCounts } from './olive-link-stop.js';
import type { Job } from './olive-control.js';
import type { CandidateChunkReply, CandidateFetchOutcome } from './olive-control-candidates.js';
import type { KnowledgeFetch } from './olive-control-knowledge.js';
import { readLearnedBundle } from './olive-control-learned.js';
import type { LearnedPiece } from './olive-control-learned.js';
import type { LearnedPort, LearnedRead } from './front-learn-types.js';
import type { PullLookup } from './olive-control-pulls.js';
import type { SourceFetch } from './olive-control-sources.js';
import type { FrontSourceResponder } from './front-source-responder.js';
import type { RepositoryBaseReader } from './repository-base.js';
import type { RepositoryKnowledgeReader } from './repository-knowledge.js';
import type { RepositoryPullReader } from './repository-pull.js';
import { OUTPUT_ACTIONS } from './front-replies.js';
import type { FrontReplies } from './front-replies.js';
import type { ReplyChannel } from './front-reply-sender.js';
import { knownExecutionGeneration } from './front-input-jobs.js';
import { intakeOpen, readStopLedger } from './stop-ledger.js';
import type { StopLedgerState } from './stop-ledger.js';
import type { Store } from './store.js';

const SELF: Party = 'front-door';
const PEER: Party = 'supervisor';

// 시험만 바꾼다. 값은 VM에서 다시 잰다.
export const LINK_PERIODS: { readonly [K in 'reconnectMinMs' | 'reconnectMaxMs' | 'reconnectResetMs' | 'requestTimeoutMs' | 'tickMs' | 'keepAliveMs' | 'resendMinMs' | 'resendMaxMs'
  | 'lockHoldMs' | 'stopRecordReplyMs' | 'materialReloadMs']: number } = Object.freeze({
  // 끊긴 뒤 다시 열 때까지. 실패가 이어지면 두 배씩 늘려 상한에서 멈춘다.
  reconnectMinMs: 1_000,
  reconnectMaxMs: 30_000,
  // 인사 뒤 이만큼 붙어 있다 끊겨야 간격을 처음 값으로 되돌린다. 재연결 상한의 두 배라, 인사만 받고 곧 끊는 감독에는 간격이 계속 는다.
  reconnectResetMs: 60_000,
  // 보낸 요청(인사, 정지 효과, job_lookup)의 답을 기다리는 시간. 인사나 job_lookup의 답이 이 안에 오지 않으면 연결을 닫고 다시 연다.
  // 효과의 시한은 닫지 않는다: 감독은 거절에 답하지 않으므로 같은 job_id의 job_lookup으로 묻고, 그 답이 없을 때 닫는다.
  requestTimeoutMs: 10_000,
  // 기다림 시한·상대 인증서 만료를 보는 박자.
  tickMs: 1_000,
  // TCP keepalive 첫 탐침 지연. 간격·횟수는 Node 표준 API로 넣지 못해 운영체제 기본값이다.
  keepAliveMs: 30_000,
  // 정해지지 않은 정지 효과(감독의 거절·pending)를 다시 보낼 때까지. 이어지면 두 배씩 늘려 상한에서 멈춘다.
  // 감독 복원 전(정지 세대 모름)에는 모든 효과가 답 없이 거절되므로 이 간격이 바쁜 고리를 막는다.
  resendMinMs: 1_000,
  resendMaxMs: 60_000,
  // 원장 표 잠금을 쥐는 트랜잭션 하나의 총시한과 정지 기록 물음의 답 기한. 값의 근거는 olive-link-stop.ts에 있다.
  lockHoldMs: LINK_LOCK_HOLD_MS,
  stopRecordReplyMs: STOP_RECORD_REPLY_MS,
  // 재료 파일 다시 읽기 주기(D-231, 감독의 다시 읽기와 같은 값). 적용 시각은 kubelet의 볼륨 동기화(1분 안팎)가 더 크게 정하고,
  // 현관 leaf는 만료 240h 전에 갱신되므로 이 주기의 몇 배가 걸려도 된다.
  materialReloadMs: 60_000,
});
export type LinkPeriods = typeof LINK_PERIODS;

// 넘으면 연결을 닫는 상한. 상대는 상호 TLS로 인증된 감독뿐이지만, 읽지 않거나 쏟아 붓는 감독에 메모리가 끝없이 늘지 않게 한다.
export const LINK_LIMITS: { readonly receiveQueue: number; readonly writeBufferBytes: number; readonly sourceFetches: number; readonly baseLookups: number; readonly pullLookups: number; readonly knowledgeFetches: number } = Object.freeze({
  // 처리 전 받은 봉투 수. 감독은 답을 기다리는 조회를 몇 개만 겹쳐 보내므로 64면 넉넉하고, 틀 상한 64KiB로 쳐도 4MiB에서 멈춘다.
  receiveQueue: 64,
  // 상대가 읽지 않아 쌓인 쓰기 바이트. 답 하나는 틀 상한 64KiB 안이므로 1MiB는 답 열여섯 개 넘게 읽지 않았다는 뜻이다.
  writeBufferBytes: 1_048_576,
  // 연결 하나에서 동시에 처리하는 원문 조회 수. 넘는 물음은 답하지 않는다(감독에는 시간 초과 = 모름). 감독은 원문 하나에 조각 둘을
  // 차례로 묻고 배정 한 번에 입력 하나를 고르므로 4면 넉넉하다. 처리 하나가 원문 하나(64KiB 이하)를 메모리에 잡으므로 256KiB에서 멈춘다.
  sourceFetches: 4,
  // 연결 하나에서 동시에 처리하는 저장소 기준 조회 수. 넘는 물음은 답하지 않는다. 물음 하나가 익명 GitHub 읽기를 여러 번 하고(repository-base.ts)
  // 그 한도가 IP당 시간 60회라, 겹친 물음이 한도를 한꺼번에 쓰지 않게 한다.
  baseLookups: 2,
  // 연결 하나에서 동시에 처리하는 PR 고정 조회 수. 까닭은 baseLookups와 같다. 따로 세어 한쪽의 물음이 다른 쪽의 자리를 막지 않게 한다.
  pullLookups: 2,
  // 연결 하나에서 동시에 처리하는 지식 글 조회 수. 넘는 물음은 답하지 않는다. 감독은 조각을 차례로 묻고, 묶음 하나를 만드는 데 글마다 한 번씩 읽는다.
  knowledgeFetches: 1,
});

// 배운 문장을 묻는 수의 상한. 연결을 바꿔도 이어서 센다. 감독은 60초에 16회까지 답하므로, 배포로 봇 둘이 겹쳐도 그 안에 든다.
export const LEARNED_ASK_RATE: { readonly count: number; readonly windowMs: number } = Object.freeze({ count: 8, windowMs: 60_000 });

export interface LinkTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}
const SYSTEM_TIMERS: LinkTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
};

export interface OliveLinkPorts {
  db: Pick<Database, 'query'>;
  log: Log;
  now: () => number;
  // 받은 시각과 정지 기록 답 기한을 재는 단조 시계(ms). 없으면 performance.now다. 시험이 스케줄링 지연과 무관하게 기한을 정할 때만 바꾼다.
  monotonic?: () => number;
  connect?: (options: tls.ConnectionOptions) => tls.TLSSocket;
  timers?: LinkTimers;
  periods?: Partial<LinkPeriods>;
  // 새 봉투의 요청 ID·nonce. 시험이 공유 표본의 기다리는 요청 ID를 재현할 때만 바꾼다.
  ids?: () => { requestId: string; nonce: string };
  // 처리기를 끌 감독 조회. 지금 표에는 처리기 없는 감독 조회가 없어서, 시험이 처리기 하나를 꺼 그 갈래를 돌릴 때만 쓴다.
  handlersOff?: readonly string[];
  // 원장 표 잠금을 쥐는 트랜잭션(권위 답·효과 송신·released 쓰기). 필수다: 이 링크의 답은 모두 이 잠금 안에서 읽은 원장으로 나간다.
  store: Store;
  // 재료 파일을 다시 읽는 자리. 조립은 기동 때 재료를 읽은 함수를 그대로 넘긴다. 동기라서 다시 읽기 한 번이 한 차례 안에서 끝나
  // 겹치거나 읽는 사이 다른 처리가 끼어드는 일이 없다. 대가: 읽기에 시한이 없고, 읽는 동안 같은 이벤트 루프의 webhook·Gateway·링크 박자가
  // 함께 멈춘다. Secret 볼륨은 tmpfs지만 ConfigMap 볼륨(신뢰 묶음·감독 키)의 기본 매체는 노드 디스크라, 노드 디스크가 늦으면 그만큼 늦는다.
  // 주기마다 작은 파일 다섯이라 이 비용을 받는다.
  readFile?: (path: string) => string;
  // 감독이 큐에 넣지 않은 입력의 원문을 잊는 자리(접수대). 없으면 원문은 자기 만료에 정리된다.
  forgetRaw?: (ref: string) => Promise<unknown>;
  // 원문 조회 응답기. 조립은 접수대가 있을 때만 넘긴다. 없으면 source_fetch는 처리기 없는 조회다(답하지 않는다).
  sources?: Pick<FrontSourceResponder, 'respond' | 'busy' | 'metrics'>;
  // 저장소 기준을 읽는 쪽. 없으면 base_lookup은 처리기 없는 조회다(답하지 않는다). 던지면 답하지 않는다.
  bases?: RepositoryBaseReader;
  // PR의 두 커밋을 읽는 쪽. 없거나 던질 때는 bases와 같다.
  pulls?: RepositoryPullReader;
  // 지식 글의 조각을 읽는 쪽. 없거나 던질 때는 bases와 같다.
  knowledge?: RepositoryKnowledgeReader;
  // 감독 출력 효과와 job_lookup의 장부. 조립은 스위치가 켜졌을 때만 넘긴다. 없으면 출력 효과는 검증만 하고 job_lookup은 unknown이다.
  outputs?: Pick<FrontReplies, 'receive' | 'lookup' | 'metrics'>;
}

// 기다리는 요청의 종류. 인사와 job_lookup의 시한은 연결을 닫고, 효과의 시한은 job_lookup으로 잇는다. 내용 조회(fetch)의 시한은 닫지 않는다:
// 감독은 장부·보관소를 읽지 못하면 답하지 않으므로, 묻는 쪽(발송기)이 그 시도만 버리고 물러난다.
type RequestKind = 'handshake' | 'effect' | 'lookup' | 'generation' | 'fetch';
type Waiting = AwaitedRequest & { deadline: number; kind: RequestKind; settle?: (reply: Record<string, unknown> | null | 'lost') => void };

// 연결 하나의 상태. 연결이 끝나면 통째로 버린다(인사 상태, 기다리는 요청, 디코더, 처리 줄).
interface Connection {
  readonly id: number;
  readonly socket: tls.TLSSocket;
  readonly decoder: FrameDecoder;
  readonly awaiting: Map<string, Waiting>;
  readonly follower: StopFollower;
  readonly inputs: InputFollower;
  // 이 연결이 받은 감독 효과를 검증할 실행 세대. 인사 뒤 조회(syncExecutionGeneration)가 정하고, 출력 효과를 받을 때 DB에 남은 값이 더 크면
  // 그 값으로 올린다(#refreshExecution). 둘 다 없으면 모름이다.
  execution: GenerationAuthority;
  handshake: HandshakeState;
  verified: boolean;
  peerNotAfter: number;
  // 인사 답을 받은 시각. 끊길 때 이 뒤로 얼마나 붙어 있었는지 보고 재연결 간격을 되돌린다.
  agreedAt: number | null;
  queue: Promise<void>;
  // queue에 올렸지만 아직 처리를 마치지 않은 봉투 수.
  pending: number;
  // 받기 줄 밖으로 넘긴 정지 기록 물음과 원문 조회(검증을 마친 것). 받기 상한과 멈출 때의 기다림에 함께 센다.
  readonly detached: Set<Promise<void>>;
  // detached 가운데 원문 조회의 수(LINK_LIMITS.sourceFetches와 비교).
  sources: number;
  // detached 가운데 저장소 기준 조회의 수(LINK_LIMITS.baseLookups와 비교).
  bases: number;
  // detached 가운데 PR 고정 조회의 수(LINK_LIMITS.pullLookups와 비교).
  pulls: number;
  // detached 가운데 지식 글 조회의 수(LINK_LIMITS.knowledgeFetches와 비교).
  knowledge: number;
  // 인사 뒤 실행 세대 조회처럼 받기 줄 밖으로 넘긴 링크 자신의 일. 받기 상한에는 세지 않고 멈출 때만 기다린다.
  readonly background: Set<Promise<void>>;
  closed: boolean;
  // closed와 함께 중단된다. 받기 줄 밖에서 바깥을 읽는 처리(저장소 기준 조회, PR 고정 조회, 지식 글 조회)에 넘겨 닫힌 연결의 읽기를 끊는다.
  readonly ended: AbortController;
}

export type LinkState = 'stopped' | 'connecting' | 'handshaking' | 'agreed' | 'policy_mismatch' | 'waiting';

export class OliveLink {
  readonly #settings: OliveLinkSettings;
  // 다시 읽기가 통째로 바꾼다. 쓰는 곳(새 연결, 감독 인증서 판정, 받은 봉투 검증, 보내는 봉투 서명)은 모두 그때 이 칸을 읽는다.
  #material: OliveLinkMaterial;
  // #material.tls로 미리 만든 TLS 문맥. 재료와 함께만 바꾸고, 새 연결은 이것만 쓴다.
  #context: tls.SecureContext;
  readonly #ports: OliveLinkPorts;
  readonly #readFile: (path: string) => string;
  readonly #periods: LinkPeriods;
  readonly #timers: LinkTimers;
  readonly #connect: (options: tls.ConnectionOptions) => tls.TLSSocket;
  // 받은 nonce는 연결을 바꿔도 프로세스 하나에 하나로 둔다(다른 연결로 되돌린 봉투도 replayed).
  readonly #nonces: NonceBook;
  readonly #handlersOff: ReadonlySet<string>;
  #conn: Connection | null = null;
  // 닫힌 연결에 남은 받기 처리(받기 줄과 줄 밖으로 넘긴 물음). 연결이 닫히면 그 연결 상태는 버리지만 이미 시작한 원장 읽기·작업 표 쓰기는
  // 계속 돈다. 상대가 먼저 닫은 연결의 쓰기도 멈출 때 기다려야 종료가 DB 정리와 겹치지 않는다. 끝나면 스스로 빠진다.
  readonly #draining = new Set<Promise<void>>();
  #ids = 0;
  #attempt = 0;
  #reconnect: unknown = null;
  #tick: unknown = null;
  #reload: unknown = null;
  #stopping = false;
  #started = false;
  readonly #counts = { connects: 0, reconnects: 0, rejected: 0, handshakes: { agreed: 0, policy_mismatch: 0 } };
  readonly #stops: StopCounts = { resends: 0, lookupTimeouts: 0, openJobs: 0, lastConfirmedAt: null };
  // rejecting: 마지막 다시 읽기가 바뀐 파일을 받지 않았다. 바꾸거나 파일이 지금 재료로 돌아오면 내린다.
  readonly #reloads = { replaced: 0, rejected: 0, rejecting: false };
  // LEARNED_ASK_RATE.windowMs 안에 배운 문장을 물은 때(단조 시계).
  #learnedAsks: number[] = [];

  constructor(settings: OliveLinkSettings, material: OliveLinkMaterial, ports: OliveLinkPorts) {
    this.#settings = settings;
    this.#material = material;
    const context = secureContextOf(material.tls);
    if (!context) throw new ConfigError(['OLIVE_LINK_TLS(context_failed)']);
    this.#context = context;
    this.#ports = ports;
    this.#readFile = ports.readFile ?? (path => readFileSync(path, 'utf8'));
    this.#periods = { ...LINK_PERIODS, ...ports.periods };
    this.#timers = ports.timers ?? SYSTEM_TIMERS;
    this.#connect = ports.connect ?? tls.connect;
    this.#nonces = new NonceBook(ports.now);
    this.#handlersOff = new Set(ports.handlersOff ?? []);
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#tick = this.#timers.setInterval(() => this.#onTick(), this.#periods.tickMs);
    this.#reload = this.#timers.setInterval(() => this.#reloadMaterial(), this.#periods.materialReloadMs);
    this.#open();
  }

  // 링크를 닫는다. 진행 중인 받기 처리(원장 읽기·답 쓰기)는 이미 닫힌 연결에서 시작한 것까지 deadlineMs까지 기다린다.
  async stop(deadlineMs = 2_000): Promise<void> {
    this.#stopping = true;
    if (this.#tick !== null) this.#timers.clearInterval(this.#tick);
    if (this.#reload !== null) this.#timers.clearInterval(this.#reload);
    if (this.#reconnect !== null) this.#timers.clearTimeout(this.#reconnect);
    this.#tick = this.#reload = this.#reconnect = null;
    const conn = this.#conn;
    if (conn) this.#close(conn, 'shutdown');
    if (this.#draining.size === 0) return;
    let timer: unknown;
    await Promise.race([Promise.all(this.#draining), new Promise<void>(resolve => { timer = this.#timers.setTimeout(resolve, deadlineMs); })]);
    this.#timers.clearTimeout(timer);
  }

  state(): LinkState {
    const conn = this.#conn;
    if (this.#stopping || !this.#started) return 'stopped';
    if (!conn) return 'waiting';
    if (!conn.verified) return 'connecting';
    return conn.handshake === 'none' ? 'handshaking' : conn.handshake;
  }

  metrics(): string {
    const state = this.state();
    return `homelab_bot_olive_link_agreed ${Number(state === 'agreed')}\n`
      + `homelab_bot_olive_link_policy_mismatch ${Number(state === 'policy_mismatch')}\n`
      + `homelab_bot_olive_link_connects_total ${this.#counts.connects}\n`
      + `homelab_bot_olive_link_reconnects_total ${this.#counts.reconnects}\n`
      + `homelab_bot_olive_link_rejected_total ${this.#counts.rejected}\n`
      + `homelab_bot_olive_link_handshakes_total{result="agreed"} ${this.#counts.handshakes.agreed}\n`
      + `homelab_bot_olive_link_handshakes_total{result="policy_mismatch"} ${this.#counts.handshakes.policy_mismatch}\n`
      + `homelab_bot_olive_link_stop_jobs_open ${this.#stops.openJobs}\n`
      + `homelab_bot_olive_link_stop_resends_total ${this.#stops.resends}\n`
      + `homelab_bot_olive_link_lookup_timeouts_total ${this.#stops.lookupTimeouts}\n`
      + `homelab_bot_olive_link_stop_last_confirmed_seconds ${this.#stops.lastConfirmedAt === null ? 0 : Math.floor(this.#stops.lastConfirmedAt / 1000)}\n`
      + `homelab_bot_olive_link_material_reloads_total{result="replaced"} ${this.#reloads.replaced}\n`
      + `homelab_bot_olive_link_material_reloads_total{result="rejected"} ${this.#reloads.rejected}\n`
      + `homelab_bot_olive_link_material_rejecting ${Number(this.#reloads.rejecting)}\n`
      + `homelab_bot_olive_link_material_not_after_seconds ${Math.floor(this.#material.tls.notAfter / 1000)}\n`
      + (this.#ports.sources?.metrics() ?? '')
      + (this.#ports.outputs?.metrics() ?? '');
  }

  #open(): void {
    if (this.#stopping) return;
    const { tls: material } = this.#material;
    // 자기 leaf가 만료됐으면 감독이 핸드셰이크에서 끊을 연결을 열지 않는다(감독의 만료 뒤 no_material과 같은 꼴, D-210).
    // 실패처럼 간격을 늘려 다시 보고, 다시 읽기가 새 재료를 받으면 그 기다림을 당긴다.
    if (this.#ports.now() >= material.notAfter) {
      this.#ports.log('olive_link_no_material', { notAfter: material.notAfter });
      this.#scheduleReconnect();
      return;
    }
    this.#counts.connects++;
    let socket: tls.TLSSocket;
    try {
      socket = this.#connect({
        host: this.#settings.supervisorHost,
        port: this.#settings.supervisorPort,
        servername: this.#settings.supervisorDnsName,
        secureContext: this.#context,
        rejectUnauthorized: true,
      });
    } catch (error) {
      // 재연결 타이머 콜백 안이라 여기서 던지면 받을 곳 없이 프로세스가 끝난다. 실패로 쳐서 간격을 두고 다시 연다.
      this.#ports.log('olive_link_connect_failed', { error: error instanceof Error ? error.name : 'unknown' });
      // 소켓 오류로 닫힌 연결(#close)과 같은 기준으로, 실패 뒤 다시 열기를 예약할 때 한 번 센다. 예약을 당기거나 멈추며 지우는 쪽은 세지 않는다.
      this.#counts.reconnects++;
      this.#scheduleReconnect();
      return;
    }
    const id = ++this.#ids;
    const channel: StopChannel = {
      id,
      closed: () => conn.closed || this.#conn !== conn,
      agreed: () => conn.handshake === 'agreed',
      request: (action, body, job, issuedAt) => this.#request(conn, action, body, job, issuedAt),
      answer: (action, body) => { this.#send(conn, action, body); },
      // 재대조가 본 값도 적는다: 실행 세대 조회에서만 본 더 높은 값을 재시작 뒤에도 비교할 수 있게. 따라잡기는 원장 잠금 안에서 묻기도 하므로
      // 적기를 기다리지 않는다(멈출 때는 기다린다).
      executionGeneration: async () => {
        const generation = await this.#askGeneration(conn);
        if (generation !== null) {
          const adopt = this.#adoptExecution(conn, async () => generation).catch(() => {});
          conn.background.add(adopt);
          void adopt.finally(() => { conn.background.delete(adopt); });
        }
        return generation;
      },
    };
    const follower = new StopFollower({ db: this.#ports.db, store: this.#ports.store, log: this.#ports.log, now: this.#ports.now, monotonic: this.#ports.monotonic,
      resendMinMs: this.#periods.resendMinMs, resendMaxMs: this.#periods.resendMaxMs, counts: this.#stops,
      lockHoldMs: this.#periods.lockHoldMs, replyMs: this.#periods.stopRecordReplyMs }, channel);
    const inputs = new InputFollower({ db: this.#ports.db, store: this.#ports.store, log: this.#ports.log, now: this.#ports.now, resendMinMs: this.#periods.resendMinMs,
      resendMaxMs: this.#periods.resendMaxMs, forget: this.#ports.forgetRaw }, {
      closed: () => conn.closed || this.#conn !== conn,
      agreed: () => conn.handshake === 'agreed',
      request: (action, body, job, issuedAt) => this.#request(conn, action, body, job, issuedAt),
    });
    const conn: Connection = { id, socket, decoder: new FrameDecoder(), awaiting: new Map(), follower, inputs, execution: { known: false }, handshake: 'none',
      verified: false, peerNotAfter: 0, agreedAt: null, queue: Promise.resolve(), pending: 0, detached: new Set(), sources: 0, bases: 0, pulls: 0, knowledge: 0, background: new Set(), closed: false, ended: new AbortController() };
    this.#conn = conn;
    socket.once('secureConnect', () => this.#onSecure(conn));
    socket.on('data', (chunk: Buffer) => this.#onData(conn, chunk));
    // 반쪽 닫힘(end)도 닫힘이다. 상대가 보내기만 끝내도 그 연결로 더 하지 않는다.
    socket.once('end', () => this.#close(conn, 'peer_end'));
    socket.once('close', () => this.#close(conn, 'closed'));
    socket.on('error', error => this.#close(conn, 'socket_error', (error as NodeJS.ErrnoException).code));
  }

  #onSecure(conn: Connection): void {
    if (conn.closed) return;
    const now = this.#ports.now();
    const peer = conn.socket.getPeerX509Certificate();
    const verdict = checkSupervisor(conn.socket.authorized, peer ? new Uint8Array(peer.raw) : undefined, this.#material.tls.trust,
      { uri: supervisorUri(this.#settings.supervisorNamespace), dnsName: this.#settings.supervisorDnsName }, now);
    if (!verdict.ok) { this.#close(conn, 'peer_rejected', verdict.reason); return; }
    conn.verified = true;
    conn.peerNotAfter = verdict.notAfter;
    conn.socket.setKeepAlive(true, this.#periods.keepAliveMs);
    this.#ports.log('olive_link_connected', { connection: conn.id });
    // 새 연결은 인사부터 한다. 인사의 답을 받기 전에는 이 연결에 다른 것을 싣지 않는다(#send가 막는다).
    this.#send(conn, 'handshake', { policy_revision: this.#settings.policyRevision }, { kind: 'handshake', job: null });
  }

  #onData(conn: Connection, chunk: Buffer): void {
    if (conn.closed) return;
    // 상대 인증서 만료 정각부터 받은 바이트는 틀로 자르지 않는다.
    if (!conn.verified) { this.#close(conn, 'unverified'); return; }
    if (this.#ports.now() >= conn.peerNotAfter) { this.#close(conn, 'peer_expired'); return; }
    const step = conn.decoder.push(chunk);
    // 거절이면 같은 조각에서 앞서 자른 봉투도 처리하지 않는다. 그 연결은 닫히므로 답할 곳이 없다.
    if (step.rejected) { this.#close(conn, 'frame_rejected', step.rejected); return; }
    if (conn.pending + conn.detached.size + step.envelopes.length > LINK_LIMITS.receiveQueue) { this.#close(conn, 'receive_overflow'); return; }
    for (const envelope of step.envelopes) {
      conn.pending++;
      // 받은 시각은 줄에 올릴 때 붙인다(따라잡기 모듈의 기한 시계와 같은 단조 시계). 정지 기록 답 기한은 이 시각부터 잰다: 줄에서
      // 앞 봉투를 기다린 시간과 검증의 원장 읽기도 감독이 재는 25초 안이다.
      const receivedAt = this.#ports.monotonic?.() ?? performance.now();
      conn.queue = conn.queue.then(() => this.#receive(conn, envelope, receivedAt)).catch(error => {
        this.#ports.log('olive_link_receive_failed', { connection: conn.id, error: error instanceof Error ? error.name : 'unknown' });
      }).finally(() => { conn.pending--; });
    }
  }

  // 받은 봉투를 받은 차례대로 하나씩 처리한다. 검증 문맥의 접수·정지 세대는 받는 순간의 원장에서 읽는다.
  async #receive(conn: Connection, envelope: DecodedEnvelope, receivedAt: number): Promise<void> {
    if (conn.closed) return;
    const ledger = await readStopLedger(this.#ports.db);
    if (conn.closed) return;
    // 출력 효과는 실행 세대가 지금 값과 같아야 받는다. 이 연결이 감독에게 물어 정한 값(인사 뒤 조회)에 DB에 남은 값을 합친다: 인사 직후
    // 조회 답이 오기 전, 감독이 조회에 답하지 않는 재시작 뒤, 이 연결에서 풀기가 확정돼 값이 오른 뒤에도 아는 값으로 검증한다.
    if (this.#ports.outputs && OUTPUT_EFFECTS.has(actionOf(envelope.value) ?? '')) await this.#refreshExecution(conn);
    if (conn.closed) return;
    const outcome = verify(envelope.value, {
      now: this.#ports.now(),
      expectedRecipient: SELF,
      publicKeyFor: sender => sender === PEER ? this.#material.supervisorKey : undefined,
      handshake: conn.handshake,
      intakeOpen: intakeOpen(ledger),
      generations: generationsOf(ledger, conn.execution),
      awaiting: requestId => conn.awaiting.get(requestId),
      nonces: this.#nonces,
    });
    if (!outcome.ok) {
      this.#counts.rejected++;
      const action = actionOf(envelope.value);
      this.#ports.log('olive_link_rejected', { connection: conn.id, reason: outcome.reason,
        ...(action ? { action } : {}) });
      return;
    }
    await this.#accept(conn, outcome, receivedAt);
  }

  async #accept(conn: Connection, v: Verified, receivedAt: number): Promise<void> {
    const body = v.body as Record<string, unknown>;
    if (v.action === 'handshake_reply') {
      conn.awaiting.delete(body.in_reply_to as string);
      conn.handshake = afterHandshake(v, this.#settings.policyRevision);
      this.#counts.handshakes[conn.handshake]++;
      conn.agreedAt = this.#ports.now();
      this.#ports.log('olive_link_handshake', { connection: conn.id, result: conn.handshake });
      // 원장을 따라잡는다. 정지 둘은 정책이 어긋난 연결에서도 보낸다.
      conn.follower.kick();
      // 실행 세대를 묻고 입력 표를 따라잡는다. 둘 다 감독의 답을 기다리므로 받기 줄 밖으로 넘긴다(그 답이 이 줄로 온다).
      if (conn.handshake === 'agreed') {
        const sync = this.#adoptExecution(conn, () => this.#askGeneration(conn)).then(() => { conn.inputs.kick(); }, error => {
          this.#ports.log('olive_link_receive_failed', { connection: conn.id, error: error instanceof Error ? error.name : 'unknown' });
        });
        conn.background.add(sync);
        void sync.finally(() => { conn.background.delete(sync); });
      }
      return;
    }
    if (v.action === 'job_status') {
      // 링크가 보낸 정지 효과나 job_lookup의 답이다(검증이 기다리는 작업과 대조했다). 기다림을 풀어 주기만 한다: 기다리는 쪽은 받기 줄 밖이다.
      const waiting = conn.awaiting.get(body.in_reply_to as string);
      conn.awaiting.delete(body.in_reply_to as string);
      waiting?.settle?.(body);
      return;
    }
    if (v.action === 'candidate_chunk') {
      // 발송기가 물은 답 글 내용의 조각이다(검증이 물은 digest·위치와 대조했다). 기다리는 쪽에 넘기기만 한다: 조각을 이어 보는 쪽은 받기 줄 밖이다.
      const waiting = conn.awaiting.get(body.in_reply_to as string);
      conn.awaiting.delete(body.in_reply_to as string);
      waiting?.settle?.(body);
      return;
    }
    if (v.action === 'learned_chunk') {
      // 배우기가 물은 묶음이다(검증이 기다리는 물음과 대조했다). 묶음은 기다리는 쪽(learnedFetch)이 읽는다.
      const waiting = conn.awaiting.get(body.in_reply_to as string);
      conn.awaiting.delete(body.in_reply_to as string);
      waiting?.settle?.(body);
      return;
    }
    if (v.action === 'execution_generation_reply') {
      // 재대조가 물은 실행 세대의 답이다(검증이 기다리는 조회와 대조했다). 기다리는 쪽에 넘기기만 하고 generations에 넣지 않는다.
      const waiting = conn.awaiting.get(body.in_reply_to as string);
      conn.awaiting.delete(body.in_reply_to as string);
      waiting?.settle?.(body);
      return;
    }
    const handled = !this.#handlersOff.has(v.action);
    if (handled && v.action === 'stop_record_lookup') {
      // 따라잡기 모듈이 원장 잠금 안에서 읽어 답한다. 결과를 모르는 release_commit이 있으면 재대조한 뒤 답하고, 원장을 읽지 못했거나 정지
      // 준비 중이거나 답 기한이 지났으면 답하지 않는다(감독은 모름으로 닫힌 채 다시 묻는다, D-76).
      // 기다리지 않는다: DB 응답 하나가 늦어도 같은 연결의 다음 봉투(다른 물음, 감독의 job_status)를 받아야 한다. 요청 ID·연결(이 따라잡기)·
      // 기한(받은 시각부터)은 넘기는 순간 정해지고, 답의 순서는 원장 표 잠금이 정한다. 넘긴 약속은 그 물음의 답·보류·취소가 정해질 때
      // 끝나므로(재대조로 넘어간 물음 포함) 그때까지 받기 상한과 멈출 때의 기다림에 센다.
      const lookup = conn.follower.stopRecordLookup(v.header.request_id, receivedAt).catch(error => {
        this.#ports.log('olive_link_receive_failed', { connection: conn.id, error: error instanceof Error ? error.name : 'unknown' });
      });
      conn.detached.add(lookup);
      void lookup.finally(() => { conn.detached.delete(lookup); });
      return;
    }
    if (handled && v.action === 'source_fetch' && this.#ports.sources) {
      // 원문 조회는 DB·보관소 읽기(fsync 포함)를 기다리므로 받기 줄 밖으로 넘긴다. 같은 연결의 정지 기록 물음·job_status가 그 뒤에 막히지 않는다.
      // 넘긴 처리는 받기 상한과 멈출 때의 기다림에 센다. 연결당 동시 처리 상한을 넘으면 답하지 않는다(감독에는 모름, 다시 묻는다).
      const sources = this.#ports.sources;
      if (conn.sources >= LINK_LIMITS.sourceFetches) { sources.busy(); return; }
      conn.sources++;
      const answer = sources.respond(body as unknown as SourceFetch, v.header.request_id, {
        closed: () => conn.closed || this.#conn !== conn,
        agreed: () => conn.handshake === 'agreed',
        reply: reply => this.#send(conn, 'source_chunk', reply) !== null,
      });
      conn.detached.add(answer);
      void answer.finally(() => { conn.detached.delete(answer); conn.sources--; });
      return;
    }
    if (handled && v.action === 'base_lookup' && this.#ports.bases) {
      if (conn.bases >= LINK_LIMITS.baseLookups) { this.#ports.log('olive_link_base', { result: 'busy' }); return; }
      conn.bases++;
      const repository = body.repository as string;
      // 읽는 사이 연결이 닫혔으면 읽기를 끊고 #send도 싣지 않는다. 다른 연결로 답하면 그 연결의 기다림에 맞지 않는다.
      const answer = this.#ports.bases(repository, conn.ended.signal).then(base => {
        this.#send(conn, 'base_reply', { in_reply_to: v.header.request_id, repository, base });
      }).catch(error => {
        this.#ports.log('olive_link_receive_failed', { connection: conn.id, error: error instanceof Error ? error.name : 'unknown' });
      });
      conn.detached.add(answer);
      void answer.finally(() => { conn.detached.delete(answer); conn.bases--; });
      return;
    }
    if (handled && v.action === 'pull_lookup' && this.#ports.pulls) {
      if (conn.pulls >= LINK_LIMITS.pullLookups) { this.#ports.log('olive_link_pull', { result: 'busy' }); return; }
      conn.pulls++;
      const asked = body as unknown as PullLookup;
      const answer = this.#ports.pulls(asked.repository, asked.number, conn.ended.signal).then(pull => {
        this.#send(conn, 'pull_reply', { in_reply_to: v.header.request_id, repository: asked.repository, number: asked.number, pull });
      }).catch(error => {
        this.#ports.log('olive_link_receive_failed', { connection: conn.id, error: error instanceof Error ? error.name : 'unknown' });
      });
      conn.detached.add(answer);
      void answer.finally(() => { conn.detached.delete(answer); conn.pulls--; });
      return;
    }
    if (handled && v.action === 'knowledge_fetch' && this.#ports.knowledge) {
      if (conn.knowledge >= LINK_LIMITS.knowledgeFetches) { this.#ports.log('olive_link_knowledge', { result: 'busy' }); return; }
      conn.knowledge++;
      const asked = body as unknown as KnowledgeFetch;
      const answer = this.#ports.knowledge(asked, conn.ended.signal).then(piece => {
        this.#send(conn, 'knowledge_chunk', { in_reply_to: v.header.request_id, asked_commit: asked.commit, offset: asked.offset, piece });
      }).catch(error => {
        this.#ports.log('olive_link_receive_failed', { connection: conn.id, error: error instanceof Error ? error.name : 'unknown' });
      });
      conn.detached.add(answer);
      void answer.finally(() => { conn.detached.delete(answer); conn.knowledge--; });
      return;
    }
    if (handled && v.action === 'job_lookup') {
      // 감독은 자기가 낸 효과(출력 효과)만 묻는다. 장부의 job_id·action·request_digest가 모두 같을 때만 적힌 상태이고 그 밖은 unknown이다.
      // 줄 안에서 읽는다: 같은 연결에서 앞서 온 효과의 기록이 이 읽기보다 먼저 끝난다. 장부를 읽지 못하면 답하지 않는다(감독에는 모름).
      const job = { job_id: body.job_id as string, action: body.action as string, request_digest: body.request_digest as string };
      let status: Record<string, unknown> = { state: 'unknown' };
      if (this.#ports.outputs) {
        try { status = await this.#ports.outputs.lookup(job); } catch (error) {
          this.#ports.log('olive_link_output_failed', { connection: conn.id, action: 'job_lookup', error: error instanceof Error ? error.name : 'unknown' });
          return;
        }
      }
      this.#send(conn, 'job_status', { in_reply_to: v.header.request_id, ...job, status });
      return;
    }
    if (v.class === 'effect' && v.job && this.#ports.outputs) {
      // 감독 출력 효과(답 글·카드·게시·진행). 행이 커밋된 뒤에만 답한다: 답 글은 pending, 받자마자 거절한 것과 축소 밖 셋은 확정 결과다.
      // 줄 안에서 기다린다(DB 쓰기 하나): 같은 연결의 뒤 job_lookup이 이 기록을 본다. 내용 조회·발송은 여기서 하지 않는다.
      // 쓰지 못하면 답하지 않는다. 감독은 같은 job_id·같은 본문으로 다시 보낸다.
      let status: Record<string, unknown>;
      try { status = await this.#ports.outputs.receive(v.job, body); } catch (error) {
        this.#ports.log('olive_link_output_failed', { connection: conn.id, action: v.action, error: error instanceof Error ? error.name : 'unknown' });
        return;
      }
      this.#send(conn, 'job_status', { in_reply_to: v.header.request_id, ...v.job, status });
      return;
    }
    // 장부가 없으면 감독 출력 효과는 검증만 하고 처리하지 않는다. 답을 잃은 감독은 job_lookup으로 다시 묻는다.
    if (v.class === 'effect') { this.#ports.log('olive_link_effect_ignored', { connection: conn.id, action: v.action }); return; }
    // 검증을 지난 조회인데 처리기가 없다(계약에 새 감독 조회가 더해진 뒤 등). 답하지 않으면 감독에는 모름이고, 연결은 그대로 둔다.
    this.#ports.log('olive_link_unhandled', { action: v.action });
  }

  // 틀 하나를 한 번의 write로 넘긴다. 인사 답을 받기 전에는 인사 밖의 것을 싣지 않는다. write에 넘겼으면 요청 ID를, 넘기기 전에 거부했으면
  // null을 돌려준다(쓰기 뒤 버퍼 초과로 닫아도 이미 넘긴 것이라 요청 ID다: 일부가 나갔을 수 있다).
  #send(conn: Connection, action: string, body: unknown, wait?: { kind: RequestKind; job: Job | null; issuedAt?: number; settle?: Waiting['settle']; body?: unknown }): string | null {
    if (conn.closed || this.#conn !== conn) return null;
    if (conn.handshake === 'none' && action !== 'handshake') {
      this.#ports.log('olive_link_send_refused', { connection: conn.id, action });
      return null;
    }
    const now = wait?.issuedAt ?? this.#ports.now();
    const { requestId, nonce } = (this.#ports.ids ?? freshIds)();
    const envelope = seal({ sender: SELF, recipient: PEER, action, requestId, nonce, issuedAt: now, body }, this.#material.signingKey);
    const encoded = encodeFrame(Buffer.from(JSON.stringify(envelope), 'utf8'));
    if (!encoded.ok) { this.#ports.log('olive_link_send_failed', { connection: conn.id, action, reason: encoded.reason }); return null; }
    // 싣기 전에 기다림을 적는다: 답이 write보다 먼저 처리될 수 있다.
    // 답이 물은 본문을 되풀이해야 하는 요청(candidate_fetch)은 그 본문을 함께 적는다. 없으면 검증이 모든 답을 reply_mismatch로 버린다.
    if (wait) conn.awaiting.set(requestId, { action, job: wait.job, kind: wait.kind, settle: wait.settle, deadline: this.#ports.now() + this.#periods.requestTimeoutMs,
      ...(wait.body === undefined ? {} : { body: wait.body }) });
    try { conn.socket.write(encoded.frame); }
    catch { this.#close(conn, 'write_failed'); return null; }
    if (conn.socket.writableLength > LINK_LIMITS.writeBufferBytes) this.#close(conn, 'write_overflow');
    return requestId;
  }

  // 정지 효과나 job_lookup을 싣고 job_status 본문을 기다린다. 시한이 지나면 null, 실은 뒤 연결이 닫히면 lost다. 소켓 쓰기에 넘기기 전에
  // 거부했으면(닫힌 연결 등) 약속 대신 null을 동기로 돌려준다: 부른 쪽은 이것으로 실제 제출만 센다(StopChannel.request).
  #request(conn: Connection, action: string, body: Record<string, unknown>, job: Job, issuedAt?: number): Promise<Record<string, unknown> | null | 'lost'> | null {
    let settle!: (reply: Record<string, unknown> | null | 'lost') => void;
    const reply = new Promise<Record<string, unknown> | null | 'lost'>(resolve => { settle = resolve; });
    const sent = this.#send(conn, action, body, { kind: action === 'job_lookup' ? 'lookup' : 'effect', job, issuedAt, settle });
    return sent === null ? null : reply;
  }

  // 실행 세대 조회를 싣고 답의 generation을 기다린다. 시한이 지나거나 연결이 닫히거나 싣지 못하면 null이다.
  #askGeneration(conn: Connection): Promise<number | null> {
    return new Promise(resolve => {
      const settle: Waiting['settle'] = reply => { resolve(reply !== null && reply !== 'lost' && typeof reply.generation === 'number' ? reply.generation : null); };
      const sent = this.#send(conn, 'execution_generation_lookup', {}, { kind: 'generation', job: null, settle });
      if (sent === null) resolve(null);
    });
  }

  #onTick(): void {
    const conn = this.#conn;
    if (!conn || conn.closed || !conn.verified) return;
    const now = this.#ports.now();
    if (now >= conn.peerNotAfter) { this.#close(conn, 'peer_expired'); return; }
    for (const [requestId, request] of conn.awaiting) {
      if (now < request.deadline) continue;
      conn.awaiting.delete(requestId);
      this.#ports.log('olive_link_request_timeout', { connection: conn.id, action: request.action });
      request.settle?.(null);
      // 인사 없이는 이 연결로 아무것도 못 한다. job_lookup은 감독이 장부로 늘 답하므로 답이 없으면 반쯤 열린 연결이다.
      // 효과의 시한은 감독의 거절(답 없음)일 수 있어 닫지 않는다(기다리는 쪽이 job_lookup으로 잇는다). 실행 세대 조회도 닫지 않는다:
      // 감독은 장부를 읽지 못하면 답하지 않는다.
      if (request.kind === 'handshake' || request.kind === 'lookup') {
        if (request.kind === 'lookup') this.#stops.lookupTimeouts++;
        this.#close(conn, 'stale');
        return;
      }
    }
    if (conn.handshake !== 'none') conn.follower.kick();
    if (conn.handshake === 'agreed') conn.inputs.poll();
  }

  // 접수대(front-olive-desk.ts)가 보는 면. 새 입력은 지금 연결이 인사를 마쳤고 정책이 같을 때만 배정한다.
  agreed(): boolean { return this.state() === 'agreed'; }

  // 답 글 발송기가 보는 면. 지금 연결이 agreed일 때만 그 연결을 붙잡은 면을 주고, 아니면 null이다(연결이 없으면 묻지도 보내지도 않는다).
  replyChannel(): ReplyChannel | null {
    const conn = this.#conn;
    if (this.#stopping || !conn || conn.closed || conn.handshake !== 'agreed') return null;
    const open = () => !conn.closed && this.#conn === conn && conn.handshake === 'agreed' && !this.#stopping;
    return {
      id: conn.id,
      open,
      execution: () => conn.execution,
      fetch: (candidateDigest, offset) => new Promise<CandidateFetchOutcome>(resolve => {
        if (!open()) { resolve({ answered: false, cause: 'disconnected' }); return; }
        const body = { candidate_digest: candidateDigest, offset };
        // 답은 받기 줄의 #accept가 넘긴다. 이 약속은 받기 줄에 걸지 않는다: 걸면 답 조각이 그 뒤에 줄 서 시한까지 풀리지 않는다.
        const settle: Waiting['settle'] = reply => {
          resolve(reply === 'lost' ? { answered: false, cause: 'disconnected' } : reply === null ? { answered: false, cause: 'timeout' }
            : { answered: true, reply: reply as unknown as CandidateChunkReply });
        };
        if (this.#send(conn, 'candidate_fetch', body, { kind: 'fetch', job: null, body, settle }) === null) resolve({ answered: false, cause: 'disconnected' });
      }),
    };
  }
  // 배우기가 보는 면. 던지지 않는다. 지금 연결이 agreed가 아니거나, 상한을 넘었거나, 시한이 지났거나, 연결이 닫혔거나, 묶음이 어긋났으면 모두 모름이다.
  // 배우기를 끈 감독과 이 물음을 모르는 감독도 답하지 않으므로 시한이 연결을 닫지 않는다.
  async learnedFetch(asked: Parameters<LearnedPort['fetch']>[0]): Promise<LearnedRead> {
    const unknown = (result?: string, fields: Record<string, unknown> = {}): LearnedRead => {
      if (result) this.#ports.log('olive_link_learned', { result, ...fields });
      return { kind: 'unknown' };
    };
    const conn = this.#conn;
    if (this.#stopping || !conn || conn.closed || conn.handshake !== 'agreed') return unknown();
    const at = this.#ports.monotonic?.() ?? performance.now();
    this.#learnedAsks = this.#learnedAsks.filter(sent => at - sent < LEARNED_ASK_RATE.windowMs);
    if (this.#learnedAsks.length >= LEARNED_ASK_RATE.count) return unknown('busy');
    // 계약은 오름차순이고 거듭되지 않는 목록만 받는다.
    const ids = (values: readonly string[]) => [...new Set(values)].sort();
    const body = { rejected: ids(asked.rejected), ask: ids(asked.ask) };
    let reply: Record<string, unknown> | null | 'lost';
    try {
      reply = await new Promise(resolve => {
        if (this.#send(conn, 'learned_fetch', body, { kind: 'fetch', job: null, settle: resolve }) === null) resolve('lost');
        else this.#learnedAsks.push(at);
      });
    } catch { return unknown('not_sent'); }
    if (reply === null || reply === 'lost') return unknown();
    const piece = reply.piece as LearnedPiece;
    if (piece.state === 'unavailable') return { kind: 'held' };
    const read = readLearnedBundle(Buffer.from(piece.chunk_b64url, 'base64url'), piece.bundle_digest, body.ask);
    return read.ok ? { kind: 'bundle', bundle: read.bundle } : unknown('dropped', { cause: read.fault });
  }
  // 새 입력·취소 행이 생겼다. 지금 연결이 agreed면 따라잡기를 깨운다(기다리지 않는다). 아니면 다음 인사 뒤에 실린다.
  // again이면 다음 박자에도 한 번 더 깨운다.
  kickInputs(again = false): void {
    const conn = this.#conn;
    if (conn && !conn.closed && conn.handshake === 'agreed') conn.inputs.kick(again);
  }

  // 감독에게 물은 실행 세대를 아는 값과 합쳐 이 연결의 권위 값으로 둔다. 연결이 그 사이 닫혔으면 적기만 하고 버린다.
  async #adoptExecution(conn: Connection, ask: () => Promise<number | null>): Promise<void> {
    const authority = await syncExecutionGeneration({ db: this.#ports.db, log: this.#ports.log, now: this.#ports.now }, ask);
    if (conn.closed) return;
    const before = conn.execution;
    if (authority.known && (!before.known || authority.current > before.current)) conn.execution = authority;
  }

  // DB에 남은 실행 세대(033의 본 값과 032의 풀기 확정 값 중 큰 값)를 이 연결의 권위 값에 합친다. 더 클 때만 올리고 낮추지 않는다.
  // 읽지 못하면 이 연결이 이미 정한 값을 그대로 둔다(모르면 모름. 지어내지 않는다).
  async #refreshExecution(conn: Connection): Promise<void> {
    let known: GenerationAuthority;
    try { known = await knownExecutionGeneration(this.#ports.db); } catch {
      this.#ports.log('olive_link_execution_unreadable', { connection: conn.id });
      return;
    }
    const before = conn.execution;
    if (known.known && (!before.known || known.current > before.current)) conn.execution = known;
  }

  // 연결을 끝내고 상태를 버린다. 멈추는 중이 아니면 간격을 두고 다시 연다(새 연결은 인사부터).
  #close(conn: Connection, reason: string, detail?: string): void {
    if (conn.closed) return;
    conn.closed = true;
    conn.ended.abort();
    const waiting = [...conn.awaiting.values()];
    conn.awaiting.clear();
    for (const request of waiting) request.settle?.('lost');
    conn.socket.destroy();
    // 닫힌 연결에는 새 받기 처리도 새 따라잡기도 붙지 않는다(#onData·#receive·kick이 closed를 본다). 그래서 지금의 줄, 넘긴 물음, 돌고 있는
    // 따라잡기 고리(인사·박자의 kick, 받기 줄 밖에서 작업 표를 쓰고 원장 잠금을 쥔다)가 그 연결에 남은 전부다.
    const drained = Promise.all([conn.queue, ...conn.detached, ...conn.background, conn.follower.settled(), conn.inputs.settled()]).then(() => {}, () => {});
    this.#draining.add(drained);
    void drained.finally(() => { this.#draining.delete(drained); });
    this.#ports.log('olive_link_closed', { connection: conn.id, reason, ...(detail ? { detail } : {}) });
    if (this.#conn !== conn) return;
    this.#conn = null;
    if (this.#stopping) return;
    // 인사만 하고 곧 끊기는 연결은 실패로 쳐서 간격을 계속 늘린다. 재료를 바꿔 닫은 것은 실패가 아니라 처음 간격으로 다시 연다.
    const replaced = reason === 'material_changed';
    if (replaced) this.#attempt = 0;
    else if (conn.agreedAt !== null && this.#ports.now() - conn.agreedAt >= this.#periods.reconnectResetMs) this.#attempt = 0;
    this.#counts.reconnects++;
    this.#scheduleReconnect(!replaced);
  }

  // failure가 아니면(재료 교체가 거는 처음 간격) 실패 횟수를 올리지 않는다. 그래야 새 재료의 첫 실제 실패도 기동 직후처럼 처음 간격을 받는다.
  #scheduleReconnect(failure = true): void {
    const delay = Math.min(this.#periods.reconnectMaxMs, this.#periods.reconnectMinMs * 2 ** Math.min(this.#attempt, 16));
    if (failure) this.#attempt++;
    this.#reconnect = this.#timers.setTimeout(() => { this.#reconnect = null; this.#open(); }, delay);
  }

  // 주기마다 재료 파일 다섯을 기동과 같은 판정으로 다시 읽는다. 바꾸는 단위는 다섯 통째다(D-210): 하나라도 읽지 못하거나 맞지 않으면
  // 아무것도 바꾸지 않고 경보 한 줄을 남긴다(바뀐 채 맞지 않는 동안 주기마다). 같은 바이트면 기록하지 않는다.
  // 바꾸기·기록·연결 정리는 await 없는 한 구간이라, 옛 연결의 어떤 처리도 새 재료를 쓰지 않는다(#receive·#send가 conn.closed를 먼저 본다).
  #reloadMaterial(): void {
    if (this.#stopping || !this.#started) return;
    let verdict: MaterialVerdict;
    try { verdict = readOliveLinkMaterial(this.#settings, this.#readFile, () => this.#ports.now(), this.#material.stamp); }
    catch { verdict = { kind: 'rejected', problems: ['OLIVE_LINK(reload_failed)'] }; }
    if (verdict.kind === 'unchanged') { this.#reloads.rejecting = false; return; }
    // 판정을 지나도 OpenSSL이 문맥을 거절하는 재료가 있다(보안 수준에 못 미치는 leaf 키 길이 등). 문맥을 먼저 만들어 보고, 못 만들면 거절과 같게 다룬다.
    const context = verdict.kind === 'ok' ? secureContextOf(verdict.material.tls) : null;
    if (verdict.kind === 'rejected' || !context) {
      this.#reloads.rejected++;
      this.#reloads.rejecting = true;
      // 사유는 기동 거절과 같은 문자열(키 이름과 사유)이다. 값·경로는 싣지 않는다.
      // 문맥 실패는 감독 쪽이 맨 context_failed로 쓰는 사유를 봇의 다른 재료 경보처럼 OLIVE_LINK_TLS(...)로 감싼다.
      this.#ports.log('olive_link_material_alert', { reason: verdict.kind === 'rejected' ? verdict.problems.join(',') : 'OLIVE_LINK_TLS(context_failed)' });
      return;
    }
    this.#material = verdict.material;
    this.#context = context;
    this.#reloads.replaced++;
    this.#reloads.rejecting = false;
    this.#ports.log('olive_link_material_reloaded', { files: [...verdict.changed], notAfter: verdict.material.tls.notAfter });
    const conn = this.#conn;
    // 기다리던 답은 #close가 lost로 끝낸다. 진행 중인 정지·풀기 작업은 작업 표에 open으로 남고, 새 연결의 따라잡기가 같은 job_id로 먼저 묻는다.
    if (conn) { this.#close(conn, 'material_changed'); return; }
    // 연결 없이 재연결을 기다리는 중이면(만료 재료로 간격이 늘었을 수 있다) 처음 간격으로 당긴다.
    if (this.#reconnect !== null) {
      this.#timers.clearTimeout(this.#reconnect);
      this.#attempt = 0;
      this.#scheduleReconnect(false);
    }
  }
}

// 연결과 같은 옵션으로 TLS 문맥을 만든다. 못 만들면 null. 함정: 자체 판정(olive-tls.ts)을 지난 재료도 OpenSSL이 여기서 거절할 수
// 있다(보안 수준에 못 미치는 키 길이 등). 문맥을 tls.connect가 처음 만들게 두면 그 예외가 재연결 타이머 콜백에서 나와 프로세스가
// 끝나므로, 재료를 받아들이기 전에 만든다(기동과 다시 읽기 둘 다).
// ca에는 묶음 원문이 아니라 판정한 인증서(material.trust)를 하나씩 PEM으로 넘긴다. 블록 사이 줄바꿈이 빠진 묶음을 OpenSSL은
// 예외 없이 덜 읽을 수 있어, 원문을 넘기면 봇이 믿는다고 판정한 기관과 문맥이 믿는 기관이 갈린다. cert는 원문 그대로다: OpenSSL은
// leaf 뒤 체인 블록을 찾지 못하면(들여쓴 시작 표지 등) 예외 없이 체인을 끝내므로 문맥 실패로 드러나지 않는다. 그래서 판정이 표지마다
// 홀로 한 줄인 원문만 받아(certificate_unreadable), 판정한 블록과 문맥이 읽는 블록이 같다.
function secureContextOf(material: TlsMaterial): tls.SecureContext | null {
  try {
    return tls.createSecureContext({ ca: material.trust.map(ca => ca.toString()), cert: material.certificatePem, key: material.privateKeyPem,
      minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' });
  } catch {
    return null;
  }
}

// 받기 전 실행 세대를 합칠 동작(감독 출력 효과 넷, 모두 실행 세대 current).
const OUTPUT_EFFECTS: ReadonlySet<string> = new Set(OUTPUT_ACTIONS);
// 검증 전 봉투의 동작 이름. 기록·분기에만 쓰고 꼴이 이상하면 null이다.
function actionOf(value: unknown): string | null {
  const action = (value as { header?: { action?: unknown } } | null)?.header?.action;
  return typeof action === 'string' && /^[a-z_]{1,40}$/.test(action) ? action : null;
}

// 원장에서 읽은 정지 세대의 권위 값. 기록이 없으면 0, 정지 준비 중이면 아직 앞 세대다. 읽지 못하면 모름이다.
// 실행 세대는 이 연결의 권위 값이다(인사 뒤 조회로 정하고 출력 효과를 받을 때 DB에 남은 값으로 올린다. 모르면 모름. 지어내지 않는다).
export function generationsOf(ledger: StopLedgerState, execution: GenerationAuthority = { known: false }): Generations {
  if (ledger.state === 'unreadable') return { stop: { known: false }, execution };
  if (ledger.state === 'absent') return { stop: { known: true, current: 0, prepared: null }, execution };
  const current = ledger.phase === 'stop_prepared' ? ledger.generation - 1 : ledger.generation;
  return { stop: { known: true, current, prepared: null }, execution };
}
