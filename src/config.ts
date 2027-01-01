import { createPrivateKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { posix } from 'node:path';
import type { PoolConfig } from 'pg';
import { loadRuntimePolicy } from './policy.js';
import type { Policy } from './policy.js';
import { PORTS } from './http.js';
import { validTime, validZone } from './briefing.js';
import { RESTORE_EPOCH } from './external-task-links.js';
import { ENVIRONMENT_ID } from './external-task-receiver.js';
import { ALERT_THREADS_KEY, alertThreadsMode } from './alert-switch.js';
import { oliveLinkConfig } from './olive-link-config.js';
import type { OliveLinkSettings } from './olive-link-config.js';
import { FRONT_RAW_KEYS, frontRawConfig } from './front-raw-config.js';
import type { FrontRawSettings } from './front-raw-config.js';

// 게시 서버 env. 비밀은 Infisical /apps/homelab-bot/ → 공유 차트 secretKeyRef, 주소는 차트 values env.
// 주소도 기본값을 두지 않는다. 하나라도 없거나 틀리면 기동하지 않고, 오류에는 키 이름과 사유만 남긴다(값은 남기지 않는다).
// Argo CD 앱 상태는 Kubernetes API(SA bot-reader)로 읽어 Argo CD 토큰·주소가 없다(D9).
export const SECRET_KEYS = Object.freeze(['DATABASE_URL', 'DISCORD_BOT_TOKEN', 'RUNTIME_POLICIES', 'GRAFANA_READER_TOKEN',
  'HEALTHCHECKS_PING_URL', 'WORKER_CONTROL_PRIVATE_KEY', 'GITHUB_REVIEW_WEBHOOK_SECRET'] as const);
export const ADDRESS_KEYS = Object.freeze(['WORKER_URL', 'GRAFANA_URL', 'KUBERNETES_API_URL'] as const);
// 기억·브리핑(비밀 아님, 차트 env). 없으면 끈다. 있는데 틀리면 기동하지 않는다(조용히 끄지 않는다).
export const MEMORY_KEYS = Object.freeze(['MEMORY_LEDGER_DIR', 'MEMORY_LEDGER_ACCEPT_GENERATION', 'BRIEFING_TIME', 'BRIEFING_TIMEZONE'] as const);
// 리뷰 App(비밀). 없으면 리뷰 GitHub 전송을 만들지 않는다. 하나만 있으면 기동하지 않는다.
export const REVIEW_APP_KEYS = Object.freeze(['GITHUB_REVIEW_APP_ID', 'GITHUB_REVIEW_APP_PRIVATE_KEY'] as const);
// 작업 레인(비밀 아님, 차트 env). 스위치가 true가 아니면 주소를 읽지도 않는다. 켰는데 주소가 없거나 틀리면 기동하지 않는다.
export const TASK_KEYS = Object.freeze(['TASK_LANE_ENABLED', 'TASK_WORKER_URL'] as const);
// R08 외부 세션 알림(비밀 아님, 차트 env). 없거나 false면 리스너·명령·루프를 만들지 않는다. 작업 레인 스위치와 무관하다.
export const EXTERNAL_TASK_KEYS = Object.freeze(['EXTERNAL_TASK_EVENTS_ENABLED', 'EXTERNAL_TASK_ENVIRONMENT', 'EXTERNAL_TASK_RESTORE_EPOCH'] as const);
// 변경 PR(T19). 스위치가 true가 아니면 App 키를 읽지도 않는다(같은 키를 쓰는 FRONT_PUBLICATION이 켜졌을 때는 읽는다). 켰는데 키가 없으면 CHANGE만 닫고, 있는데 틀리면 기동하지 않는다.
export const CHANGE_KEYS = Object.freeze(['CHANGE_PR_ENABLED', 'GITHUB_WRITER_APP_ID', 'GITHUB_WRITER_APP_PRIVATE_KEY'] as const);
// 원장 PVC 마운트(계약 v1 /var/lib/homelab-bot/ledger)가 들어갈 수 있는 곳. 그 밖 경로는 컨테이너 쓰기 층이라 재시작에 사라진다.
export const LEDGER_ROOT = '/var/lib/homelab-bot/';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) { super(`config_invalid: ${problems.join(', ')}`); }
}
export interface PublisherConfig {
  databaseUrl: string; discordToken: string; policy: Policy;
  grafana: { url: string; token: string }; kubernetes: { url: string };
  workerUrl: string; healthchecksUrl: string; workerKey: KeyObject; githubWebhookSecret: string;
  // null(또는 없음)이면 기억·원장·브리핑을 만들지 않는다.
  memory?: { ledgerDir: string; acceptGeneration: string | null } | null;
  // null이면 브리핑 예약을 끈다(ensure()가 남은 사본을 막음). memory 없이 켤 수 없다.
  briefing?: { time: string; timezone: string } | null;
  // null이면 리뷰 App 입력이 없다. 있어도 정책과 조립(main.ts)이 켜기 전에는 GitHub을 부르지 않는다.
  githubReviewApp?: { appId: string; privateKey: KeyObject } | null;
  // 리뷰 명시 스위치. 켜져도 정책·작업자 조건이 맞아야 열린다(main.ts reviewPrecondition).
  reviewEnabled?: boolean;
  // null(또는 없음)이면 작업 레인을 조립하지 않는다. 있어도 정책과 작업자 조건이 맞아야 열린다(main.ts taskPrecondition).
  taskLane?: { workerUrl: string } | null;
  // null(또는 없음)이면 R08 리스너·명령을 만들지 않는다. environment는 서명 입력에 들어가는 값이고 helper 설정과 같아야 한다.
  externalTask?: { environment: string; restoreEpoch?: string } | null;
  // null(또는 없음)이면 스위치가 꺼진 것이다. writer 객체·명령·루프를 만들지 않는다. writerApp이 null이면 켰는데 키가 부족한 것이고 CHANGE만 닫힌다.
  changePr?: { writerApp: { appId: string; privateKey: KeyObject } | null } | null;
  // 경보 스레드 스위치(ALERT_THREADS=post·diagnose). 없으면 꺼짐이다.
  alertThreads?: boolean;
  // 심각 경보의 자동 진단(ALERT_THREADS=diagnose). 켜지면 alertThreads도 켜져 있고 oliveLink와 frontRaw가 있다.
  alertDiagnose?: boolean;
  // 동료 기능 스위치. 런타임 정책 colleagueEnabled에서 기동 때 한 번 읽는다. 말로 실행하는 기능과 '/' 이름 없는 고정 문구는 이 값만 본다.
  // 시험이 PublisherConfig를 직접 만드는 곳이 있어 선택 칸이고, 없으면 꺼짐이다.
  colleagueEnabled?: boolean;
  // 현관 → 감독 v2 연결. null(또는 없음)이면 꺼짐이고 링크·키 파일 읽기·타이머가 없다. 켜짐 판정은 olive-link-config.ts의 oliveLinkSwitch.
  oliveLink?: OliveLinkSettings | null;
  // 현관 원문 보관소의 두 폴더. 링크를 켰을 때만 읽는다(꺼져 있으면 키를 읽지도 않는다). 켰는데 둘 다 없으면 null이고, 그때는
  // 입력 갈래만 닫힌다(정지·조회 확인은 그대로). 하나만 있거나 틀리면 기동을 거절한다(front-raw-config.ts).
  frontRaw?: FrontRawSettings | null;
  // 새 입력에 같은 대화의 앞말을 붙이는 스위치. null(또는 없음)이면 꺼짐이다. 링크를 켰을 때만 읽는다. replies면 올리브의 답 글도 붙인다.
  frontHistory?: { replies: boolean } | null;
  // 새 입력을 적는 판(front-raw-bytes.ts). 없으면 1이다. 올리브의 감독과 본체가 모두 판 2를 받은 뒤에만 켠다. 링크를 켰을 때만 읽는다.
  frontInputVersion?: 2;
  // 올리브의 변경 후보로 초안 PR을 만드는 스위치(FRONT_PUBLICATION). 없으면 꺼짐이다. 켜지면 oliveLink와 frontWriterApp이 있다. 옛 변경 기능(changePr)과 상관없다.
  frontPublication?: boolean;
  // 게시기가 쓰는 쓰기 App. changePr에 넣지 않는다: 그 칸은 있기만 해도 옛 변경 명령의 처리기를 만든다.
  frontWriterApp?: { appId: string; privateKey: KeyObject };
  // 확인 카드에 대한 말("올려", "취소")을 현관이 받는 스위치. 없으면 꺼짐이고 그 말은 보통 말이다. 링크를 켰을 때만 읽는다.
  frontApproval?: true;
  // 감독의 PR 고정 조회에 답하는 스위치(FRONT_PULL_LOOKUP). 없으면 꺼짐이고 not_configured로 답한다. 링크를 켰을 때만 읽는다.
  frontPullLookup?: true;
  // 감독의 저장소 기준 조회에 답하는 스위치(FRONT_BASE_LOOKUP). 없으면 꺼짐이고, 그때는 옛 변경 기능이 조립됐을 때만 답한다. 링크를 켰을 때만 읽는다.
  frontBaseLookup?: true;
  // 감독의 지식 글 조회에 답하는 스위치(FRONT_KNOWLEDGE_LOOKUP)와 그 저장소의 번호. 없으면 꺼짐이고 not_configured로 답한다. 있으면 githubReviewApp도
  // 있다. 링크를 켰을 때만 읽는다.
  frontKnowledgeLookup?: { repositoryId: number };
  // 감독이 낸 PR 리뷰를 리뷰 App으로 다는 스위치(FRONT_REVIEW). 없으면 꺼짐이고 후보는 받자마자 not_posted다. 링크를 켰을 때만 읽는다.
  // 켜져도 main.ts의 frontReviewPrecondition이 맞아야 열린다. 옛 자동 리뷰(reviewEnabled)와 상관없다.
  frontReview?: true;
  // 봇이 올린 글을 ref 줄 없이도 찾고 두 길이 같은 글을 짚는지 세는 스위치(FRONT_SENT_LOOKUP). 없으면 꺼짐이고 ref로만 찾는다. 링크를 켰을 때만 읽는다.
  frontSentLookup?: true;
  // 새 글 끝에 ref 줄을 달지 않는 스위치(FRONT_POST_REF=off). 없으면 단다. 링크를 켰을 때만 읽고, 켜지면 frontSentLookup도 켜져 있다.
  frontPostWithoutRef?: true;
  // 답장으로 고른 말을 잊는 스위치(FRONT_FORGET). 없거나 off면 꺼짐이고 "잊어 줘"는 보통 말이다. 켜지면 oliveLink, frontRaw, memory가 모두 있다.
  frontForget?: true;
  // "기억해 둬: 문장"을 지식 저장소의 PR로 올리는 스위치(FRONT_REMEMBER). 없거나 off면 꺼짐이고 그 말은 보통 말이다. 켜지면 쓰기 App과 그 저장소의 번호가 있다.
  // frontWriterApp에 넣지 않는다: 그 칸은 게시기의 것이다.
  frontRemember?: { app: { appId: string; privateKey: KeyObject }; repositoryId: number };
  // "이 대화 다시 봐 줘"에 지난 대화를 다시 읽는 스위치(FRONT_REREAD). 없거나 off면 꺼짐이고 그 말은 보통 말이다. 켜지면 frontHistory와 frontForget도 켜져 있다.
  frontReread?: true;
  // 대화에서 배우기(FRONT_LEARN). 없거나 off면 꺼짐이다. 켜지면 답이 나간 말도 거둘 수 있고, 링크와 frontKnowledgeLookup이 있다.
  frontLearn?: true;
  // 배운 문장을 아침마다 지식 저장소의 PR로 올리는 스위치(FRONT_LEARN_PULL)의 쓰기 App과 저장소 번호. 켜지면 frontLearn과 briefing도 있다.
  frontLearnPull?: { app: { appId: string; privateKey: KeyObject }; repositoryId: number };
  // 거둔 부탁으로 올린 PR을 닫을지 묻고 "닫아 줘"에 닫는 스위치(FRONT_CLOSE_PULL). 켜지면 frontPublication과 frontWriterApp이 있다.
  frontClosePull?: true;
  // 결과가 있는 답에 의견 버튼을 달고 누름을 받는 스위치(FRONT_FEEDBACK). 없거나 off면 꺼짐이다. 켜지면 링크가 있다.
  frontFeedback?: true;
  // 지우기를 확인 버튼으로 묻는 스위치(FRONT_ERASE_ASK). 없거나 off면 꺼짐이다. 켜지면 frontForget도 켜져 있다.
  frontEraseAsk?: true;
}
type Env = Readonly<Record<string, string | undefined>>;
const token = (value: string) => value.length > 0 && !/\s/.test(value);
function url(value: string, protocols: string[], pathRoot: boolean): boolean {
  try {
    const parsed = new URL(value);
    return protocols.includes(parsed.protocol) && !parsed.username && !parsed.password && !parsed.hash
      && (!pathRoot || (parsed.pathname === '/' && !parsed.search));
  } catch { return false; }
}
export function loadPublisherConfig(env: Env, loadedAt: number): PublisherConfig {
  const problems: string[] = [];
  const read = (key: string, valid: (value: string) => boolean): string => {
    const value = env[key]?.trim();
    if (!value) { problems.push(`${key}(missing)`); return ''; }
    if (!valid(value)) { problems.push(`${key}(invalid)`); return ''; }
    return value;
  };
  // 차트가 web 앱에 넣는 PORT는 서비스·probe 포트다. 봇 수신 포트(8080)와 다르면 Service가 엉뚱한 곳을 본다.
  if (env.PORT !== undefined && env.PORT.trim() !== String(PORTS.publisher)) problems.push('PORT(invalid)');
  // DB URL은 자격(역할·비밀번호)을 담는 게 정상이라 scheme만 본다.
  const databaseUrl = read('DATABASE_URL', value => { try { return ['postgres:', 'postgresql:'].includes(new URL(value).protocol); } catch { return false; } });
  const discordToken = read('DISCORD_BOT_TOKEN', token);
  let policy: Policy | undefined;
  const rawPolicy = read('RUNTIME_POLICIES', () => true);
  if (rawPolicy) {
    try { policy = loadRuntimePolicy(rawPolicy, loadedAt); }
    catch (error) { problems.push(`RUNTIME_POLICIES(${error instanceof Error ? error.message.replace(/^runtime_policies_invalid: /, 'invalid: ') : 'invalid'})`); }
  }
  const grafanaToken = read('GRAFANA_READER_TOKEN', token);
  const healthchecksUrl = read('HEALTHCHECKS_PING_URL', value => url(value, ['https:'], false));
  let workerKey: KeyObject | undefined;
  const rawKey = read('WORKER_CONTROL_PRIVATE_KEY', () => true);
  if (rawKey) {
    try {
      const key = createPrivateKey(rawKey.replaceAll('\\n', '\n'));
      if (key.asymmetricKeyType !== 'ed25519') throw new Error('not_ed25519');
      workerKey = key;
    } catch { problems.push('WORKER_CONTROL_PRIVATE_KEY(invalid)'); }
  }
  // GitHub webhook 비밀(D6). 시험 webhook과 리뷰 App이 같은 값을 쓴다. homelab secret set 하한과 같은 16자 이상.
  const githubWebhookSecret = read('GITHUB_REVIEW_WEBHOOK_SECRET', value => value.length >= 16);
  const workerUrl = read('WORKER_URL', value => url(value, ['http:'], true));
  const grafanaUrl = read('GRAFANA_URL', value => url(value, ['http:', 'https:'], true));
  const kubernetesUrl = read('KUBERNETES_API_URL', value => url(value, ['https:'], true));
  const { memory, briefing } = memoryConfig(env, problems);
  const githubReviewApp = reviewAppConfig(env, problems);
  const reviewEnabled = reviewSwitch(env, problems);
  const taskLane = taskLaneConfig(env, problems);
  const externalTask = externalTaskConfig(env, problems);
  // 여러 스위치가 같은 키를 쓴다. 한 번만 읽어야 틀린 키가 오류에 두 번 적히지 않는다.
  let writerApp: ReturnType<typeof writerAppConfig> | undefined;
  const writer = () => writerApp === undefined ? writerApp = writerAppConfig(env, problems) : writerApp;
  const changePr = changePrConfig(env, writer, problems);
  const { alertThreads, alertDiagnose } = alertThreadsSwitch(env, problems);
  const linkProblems = problems.length;
  const oliveLink = oliveLinkConfig(env, problems);
  // 보관소 키는 링크가 켜졌을 때만 읽는다(꺼짐·잘못 켠 스위치에서는 읽지 않는다).
  const frontRaw = oliveLink ? frontRawConfig(env, problems) : null;
  const frontHistory = oliveLink ? frontHistoryConfig(env, problems) : null;
  const frontInputVersion = oliveLink ? frontInputVersionConfig(env, problems) : undefined;
  const frontWriterApp = oliveLink ? frontPublicationConfig(env, writer, problems) : undefined;
  const frontApproval = oliveLink ? frontApprovalConfig(env, problems) : undefined;
  const frontPullLookup = oliveLink ? frontPullLookupConfig(env, problems) : undefined;
  const frontBaseLookup = oliveLink ? frontBaseLookupConfig(env, problems) : undefined;
  const frontKnowledgeLookup = oliveLink ? frontKnowledgeLookupConfig(env, problems) : undefined;
  const frontReview = oliveLink ? frontReviewConfig(env, problems) : undefined;
  const frontSentLookup = oliveLink ? frontSentLookupConfig(env, problems) : undefined;
  const frontPostWithoutRef = oliveLink ? frontPostRefConfig(env, frontSentLookup, problems) : undefined;
  const frontForget = frontForgetConfig(env, { OLIVE_LINK: oliveLink, [FRONT_RAW_KEYS.join(', ')]: frontRaw, MEMORY_LEDGER_DIR: memory }, problems);
  const frontReread = frontRereadConfig(env, problems);
  const frontRemember = frontRememberConfig(env, { link: Boolean(oliveLink), writer, knowledge: frontKnowledgeLookup }, problems);
  const frontLearn = frontLearnConfig(env, Boolean(oliveLink), problems);
  const frontLearnPull = frontLearnPullConfig(env, { writer, knowledge: frontKnowledgeLookup }, problems);
  const frontClosePull = frontClosePullConfig(env, Boolean(oliveLink), problems);
  const frontFeedback = frontFeedbackConfig(env, Boolean(oliveLink), problems);
  const frontEraseAsk = frontEraseAskConfig(env, problems);
  // 진단은 올리브 링크와 원문 보관소로만 나간다. 둘 중 하나가 없으면 자리만 쓰고 진단은 하나도 돌지 않으므로 기동을 거절한다.
  if (alertDiagnose && problems.length === linkProblems && !(oliveLink && frontRaw)) {
    problems.push(`${ALERT_THREADS_KEY}(diagnose requires OLIVE_LINK, ${FRONT_RAW_KEYS.join(', ')})`);
  }
  if (problems.length || !policy || !workerKey) throw new ConfigError(problems.length ? problems : ['unknown']);
  return { databaseUrl, discordToken, policy, grafana: { url: grafanaUrl, token: grafanaToken },
    kubernetes: { url: kubernetesUrl }, workerUrl, healthchecksUrl,
    workerKey, githubWebhookSecret, memory, briefing, githubReviewApp, reviewEnabled, taskLane, externalTask, changePr, alertThreads, alertDiagnose,
    colleagueEnabled: policy.colleagueEnabled === true, ...(oliveLink ? { oliveLink } : {}), ...(frontRaw ? { frontRaw } : {}), ...(frontHistory ? { frontHistory } : {}), ...(frontInputVersion ? { frontInputVersion } : {}), ...(frontWriterApp ? { frontPublication: true, frontWriterApp } : {}),
    ...(frontApproval ? { frontApproval } : {}), ...(frontPullLookup ? { frontPullLookup } : {}), ...(frontBaseLookup ? { frontBaseLookup } : {}), ...(frontKnowledgeLookup ? { frontKnowledgeLookup } : {}), ...(frontReview ? { frontReview } : {}),
    ...(frontSentLookup ? { frontSentLookup } : {}), ...(frontPostWithoutRef ? { frontPostWithoutRef } : {}), ...(frontForget ? { frontForget } : {}), ...(frontReread ? { frontReread } : {}), ...(frontRemember ? { frontRemember } : {}),
    ...(frontLearn ? { frontLearn } : {}), ...(frontLearnPull ? { frontLearnPull } : {}), ...(frontClosePull ? { frontClosePull } : {}),
    ...(frontFeedback ? { frontFeedback } : {}), ...(frontEraseAsk ? { frontEraseAsk } : {}) };
}
// 답 스위치만 켜면 아무것도 붙이지 않는다. 값이 틀리면 앞말 스위치가 꺼져 있어도 기동을 거절한다.
function frontHistoryConfig(env: Env, problems: string[]): PublisherConfig['frontHistory'] {
  const on = (key: 'FRONT_HISTORY' | 'FRONT_HISTORY_REPLIES'): boolean => {
    const raw = env[key];
    if (raw !== undefined && raw !== 'off' && raw !== 'on') problems.push(`${key}(invalid)`);
    return raw === 'on';
  };
  const history = on('FRONT_HISTORY');
  const replies = on('FRONT_HISTORY_REPLIES');
  return history ? { replies } : null;
}
function frontInputVersionConfig(env: Env, problems: string[]): PublisherConfig['frontInputVersion'] {
  const raw = env.FRONT_INPUT_VERSION;
  if (raw !== undefined && raw !== '1' && raw !== '2') problems.push('FRONT_INPUT_VERSION(invalid)');
  return raw === '2' ? 2 : undefined;
}
type WriterApp = () => ReturnType<typeof writerAppConfig>;
// 키 없이 켜면 후보를 받기만 하고 하나도 올리지 못하므로 기동을 거절한다.
function frontPublicationConfig(env: Env, writer: WriterApp, problems: string[]): PublisherConfig['frontWriterApp'] {
  const raw = env.FRONT_PUBLICATION;
  if (raw !== undefined && raw !== 'off' && raw !== 'on') problems.push('FRONT_PUBLICATION(invalid)');
  if (raw !== 'on') return undefined;
  const app = writer();
  if (!app) problems.push('FRONT_PUBLICATION(on requires GITHUB_WRITER_APP_ID, GITHUB_WRITER_APP_PRIVATE_KEY)');
  return app ?? undefined;
}

function frontApprovalConfig(env: Env, problems: string[]): PublisherConfig['frontApproval'] {
  const raw = env.FRONT_APPROVAL;
  if (raw !== undefined && raw !== 'off' && raw !== 'on') problems.push('FRONT_APPROVAL(invalid)');
  return raw === 'on' ? true : undefined;
}
function frontPullLookupConfig(env: Env, problems: string[]): PublisherConfig['frontPullLookup'] {
  const raw = env.FRONT_PULL_LOOKUP;
  if (raw !== undefined && raw !== 'off' && raw !== 'on') problems.push('FRONT_PULL_LOOKUP(invalid)');
  return raw === 'on' ? true : undefined;
}
function frontBaseLookupConfig(env: Env, problems: string[]): PublisherConfig['frontBaseLookup'] {
  const raw = env.FRONT_BASE_LOOKUP;
  if (raw !== undefined && raw !== 'off' && raw !== 'on') problems.push('FRONT_BASE_LOOKUP(invalid)');
  return raw === 'on' ? true : undefined;
}
// 저장소의 이름은 코드에 있고 번호만 설정으로 받는다: 같은 이름을 다른 저장소가 이어받으면 번호가 달라 답하지 않는다.
function frontKnowledgeLookupConfig(env: Env, problems: string[]): PublisherConfig['frontKnowledgeLookup'] {
  const raw = env.FRONT_KNOWLEDGE_LOOKUP;
  if (raw !== undefined && raw !== 'off' && raw !== 'on') problems.push('FRONT_KNOWLEDGE_LOOKUP(invalid)');
  if (raw !== 'on') return undefined;
  const id = env.FRONT_KNOWLEDGE_REPOSITORY_ID?.trim();
  const repositoryId = id !== undefined && /^[1-9]\d{0,15}$/.test(id) ? Number(id) : Number.NaN;
  if (id === undefined) problems.push('FRONT_KNOWLEDGE_REPOSITORY_ID(missing)');
  else if (!Number.isSafeInteger(repositoryId)) problems.push('FRONT_KNOWLEDGE_REPOSITORY_ID(invalid)');
  // 하나만 있거나 틀린 자격은 reviewAppConfig가 이미 오류로 냈다. 둘 다 없는 켜짐만 여기서 막는다.
  if (env.GITHUB_REVIEW_APP_ID === undefined && env.GITHUB_REVIEW_APP_PRIVATE_KEY === undefined) {
    problems.push(`FRONT_KNOWLEDGE_LOOKUP(on requires ${REVIEW_APP_KEYS.join(', ')})`);
  }
  return { repositoryId };
}
function frontReviewConfig(env: Env, problems: string[]): PublisherConfig['frontReview'] {
  const raw = env.FRONT_REVIEW;
  if (raw !== undefined && raw !== 'off' && raw !== 'on') problems.push('FRONT_REVIEW(invalid)');
  return raw === 'on' ? true : undefined;
}
function frontSentLookupConfig(env: Env, problems: string[]): PublisherConfig['frontSentLookup'] {
  const raw = env.FRONT_SENT_LOOKUP;
  if (raw !== undefined && raw !== 'off' && raw !== 'on') problems.push('FRONT_SENT_LOOKUP(invalid)');
  return raw === 'on' ? true : undefined;
}
// 다른 현관 스위치와 달리 기본이 on이다(ref 줄을 단다). ref 줄이 없으면 응답을 잃은 글을 새 찾기로만 찾으므로, 그 찾기 없이 끄면 기동을 거절한다.
function frontPostRefConfig(env: Env, sentLookup: PublisherConfig['frontSentLookup'], problems: string[]): PublisherConfig['frontPostWithoutRef'] {
  const raw = env.FRONT_POST_REF;
  if (raw !== undefined && raw !== 'off' && raw !== 'on') problems.push('FRONT_POST_REF(invalid)');
  if (raw === 'off' && !sentLookup) problems.push('FRONT_POST_REF(off requires FRONT_SENT_LOOKUP=on)');
  return raw === 'off' ? true : undefined;
}

// 링크가 꺼져 있어도 값을 본다. 원문은 되돌릴 수 없게 지워지고, 하나라도 빠지면 "지우는 중"이라고 답한 뒤 끝내지 못하므로 기동을 거절한다.
function frontForgetConfig(env: Env, needs: Readonly<Record<string, object | null | undefined>>, problems: string[]): PublisherConfig['frontForget'] {
  const raw = env.FRONT_FORGET;
  if (raw === undefined || raw === 'off') return undefined;
  if (raw !== 'on') { problems.push('FRONT_FORGET(invalid)'); return undefined; }
  const missing = Object.entries(needs).filter(([, ready]) => !ready).map(([key]) => key);
  if (missing.length) problems.push(`FRONT_FORGET(on requires ${missing.join(', ')})`);
  return true;
}
// 링크가 꺼져 있어도 값을 본다. 저장소의 번호와 읽는 길이 없으면 올린 글을 아무 대화도 읽지 못하므로 기동을 거절한다.
function frontRememberConfig(env: Env, { link, writer, knowledge }: { link: boolean; writer: WriterApp; knowledge: PublisherConfig['frontKnowledgeLookup'] }, problems: string[]): PublisherConfig['frontRemember'] {
  const raw = env.FRONT_REMEMBER;
  if (raw === undefined || raw === 'off') return undefined;
  if (raw !== 'on') { problems.push('FRONT_REMEMBER(invalid)'); return undefined; }
  const app = writer();
  const missing = [...(link ? [] : ['OLIVE_LINK']), ...(env.FRONT_KNOWLEDGE_LOOKUP === 'on' ? [] : ['FRONT_KNOWLEDGE_LOOKUP=on']), ...(app ? [] : ['GITHUB_WRITER_APP_ID', 'GITHUB_WRITER_APP_PRIVATE_KEY'])];
  if (missing.length) problems.push(`FRONT_REMEMBER(on requires ${missing.join(', ')})`);
  return app && knowledge ? { app, repositoryId: knowledge.repositoryId } : undefined;
}
// 잊기가 꺼진 봇에서는 "잊어 줘"가 표에 남지 않아 다시 읽은 글에서 잊은 말을 가를 수 없다. 링크와 보관소와 원장은 FRONT_FORGET이 본다.
function frontRereadConfig(env: Env, problems: string[]): PublisherConfig['frontReread'] {
  const raw = env.FRONT_REREAD;
  if (raw === undefined || raw === 'off') return undefined;
  if (raw !== 'on') { problems.push('FRONT_REREAD(invalid)'); return undefined; }
  const missing = (['FRONT_HISTORY', 'FRONT_FORGET'] as const).filter(key => env[key] !== 'on').map(key => `${key}=on`);
  if (missing.length) problems.push(`FRONT_REREAD(on requires ${missing.join(', ')})`);
  return true;
}
// 의견을 다는 답은 올리브의 답뿐이라 링크가 없으면 달 곳이 없다.
function frontFeedbackConfig(env: Env, link: boolean, problems: string[]): PublisherConfig['frontFeedback'] {
  const raw = env.FRONT_FEEDBACK;
  if (raw === undefined || raw === 'off') return undefined;
  if (raw !== 'on') { problems.push('FRONT_FEEDBACK(invalid)'); return undefined; }
  if (!link) problems.push('FRONT_FEEDBACK(on requires OLIVE_LINK)');
  return true;
}
// 잊기가 꺼진 봇에는 지우는 실행기가 없어, 누르면 적기만 하고 지우지 못한다.
function frontEraseAskConfig(env: Env, problems: string[]): PublisherConfig['frontEraseAsk'] {
  const raw = env.FRONT_ERASE_ASK;
  if (raw === undefined || raw === 'off') return undefined;
  if (raw !== 'on') { problems.push('FRONT_ERASE_ASK(invalid)'); return undefined; }
  if (env.FRONT_FORGET !== 'on') problems.push('FRONT_ERASE_ASK(on requires FRONT_FORGET=on)');
  return true;
}
// 아래 셋은 링크가 꺼져 있어도 값을 본다. 앞 스위치를 끄면서 남겨 둔 것이 조용히 꺼지지 않게 기동을 거절한다.
function frontLearnConfig(env: Env, link: boolean, problems: string[]): PublisherConfig['frontLearn'] {
  const raw = env.FRONT_LEARN;
  if (raw === undefined || raw === 'off') return undefined;
  if (raw !== 'on') { problems.push('FRONT_LEARN(invalid)'); return undefined; }
  const missing = [...(link ? [] : ['OLIVE_LINK']), ...(env.FRONT_KNOWLEDGE_LOOKUP === 'on' ? [] : ['FRONT_KNOWLEDGE_LOOKUP=on'])];
  if (missing.length) problems.push(`FRONT_LEARN(on requires ${missing.join(', ')})`);
  return true;
}
// 하루 글의 시각이 있어야 올릴 때가 정해지고, 저장소의 번호가 있어야 이름을 이어받은 다른 저장소에 쓰지 않는다.
function frontLearnPullConfig(env: Env, { writer, knowledge }: { writer: WriterApp; knowledge: PublisherConfig['frontKnowledgeLookup'] }, problems: string[]): PublisherConfig['frontLearnPull'] {
  const raw = env.FRONT_LEARN_PULL;
  if (raw === undefined || raw === 'off') return undefined;
  if (raw !== 'on') { problems.push('FRONT_LEARN_PULL(invalid)'); return undefined; }
  const app = writer();
  const missing = [...(env.FRONT_LEARN === 'on' ? [] : ['FRONT_LEARN=on']), ...(env.BRIEFING_TIME === undefined ? ['BRIEFING_TIME'] : []),
    ...(app ? [] : ['GITHUB_WRITER_APP_ID', 'GITHUB_WRITER_APP_PRIVATE_KEY']), ...(env.FRONT_KNOWLEDGE_REPOSITORY_ID === undefined ? ['FRONT_KNOWLEDGE_REPOSITORY_ID'] : [])];
  if (missing.length) problems.push(`FRONT_LEARN_PULL(on requires ${missing.join(', ')})`);
  return app && knowledge ? { app, repositoryId: knowledge.repositoryId } : undefined;
}
// 게시가 꺼져 있으면 봇이 올린 PR을 읽을 App이 없다. 링크가 꺼지면 게시도 꺼진 것이다.
function frontClosePullConfig(env: Env, link: boolean, problems: string[]): PublisherConfig['frontClosePull'] {
  const raw = env.FRONT_CLOSE_PULL;
  if (raw === undefined || raw === 'off') return undefined;
  if (raw !== 'on') { problems.push('FRONT_CLOSE_PULL(invalid)'); return undefined; }
  const missing = [...(link ? [] : ['OLIVE_LINK']), ...(env.FRONT_PUBLICATION === 'on' ? [] : ['FRONT_PUBLICATION=on'])];
  if (missing.length) problems.push(`FRONT_CLOSE_PULL(on requires ${missing.join(', ')})`);
  return true;
}
function alertThreadsSwitch(env: Env, problems: string[]): { alertThreads: boolean; alertDiagnose: boolean } {
  const mode = alertThreadsMode(env);
  if (!mode) problems.push(`${ALERT_THREADS_KEY}(invalid)`);
  return { alertThreads: mode === 'post' || mode === 'diagnose', alertDiagnose: mode === 'diagnose' };
}
function changePrConfig(env: Env, writer: WriterApp, problems: string[]): PublisherConfig['changePr'] {
  const raw = env.CHANGE_PR_ENABLED;
  if (raw === undefined || raw === 'false') return null;
  if (raw !== 'true') { problems.push('CHANGE_PR_ENABLED(invalid)'); return null; }
  return { writerApp: writer() };
}
// 하나라도 없으면 null이고, 둘 다 있는데 틀리면 기동 오류로 적는다. 키가 필요한 스위치가 켜졌을 때만 부른다.
function writerAppConfig(env: Env, problems: string[]): NonNullable<PublisherConfig['frontWriterApp']> | null {
  const rawId = env.GITHUB_WRITER_APP_ID, rawKey = env.GITHUB_WRITER_APP_PRIVATE_KEY;
  if (rawId === undefined || rawKey === undefined) return null;
  const appId = /^[1-9]\d{0,15}$/.test(rawId.trim()) ? rawId.trim() : undefined;
  if (!appId) problems.push('GITHUB_WRITER_APP_ID(invalid)');
  const privateKey = rsaKey(rawKey);
  if (!privateKey) problems.push('GITHUB_WRITER_APP_PRIVATE_KEY(invalid)');
  return appId && privateKey ? { appId, privateKey } : null;
}
function rsaKey(raw: string): KeyObject | undefined {
  try {
    const key = createPrivateKey(raw.trim().replaceAll('\\n', '\n'));
    return key.asymmetricKeyType === 'rsa' && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048 ? key : undefined;
  } catch { return undefined; }
}
// 형식이 틀린 값은 스위치와 무관하게 기동 오류다. 켜는 PR에서 처음 터지지 않게 꺼진 동안에도 값을 본다.
function externalTaskConfig(env: Env, problems: string[]): PublisherConfig['externalTask'] {
  const raw = env.EXTERNAL_TASK_EVENTS_ENABLED;
  const environment = env.EXTERNAL_TASK_ENVIRONMENT;
  const restoreEpoch = env.EXTERNAL_TASK_RESTORE_EPOCH;
  if (raw !== undefined && raw !== 'true' && raw !== 'false') problems.push('EXTERNAL_TASK_EVENTS_ENABLED(invalid)');
  if (environment !== undefined && !ENVIRONMENT_ID.test(environment)) problems.push('EXTERNAL_TASK_ENVIRONMENT(invalid)');
  if (restoreEpoch !== undefined && !RESTORE_EPOCH.test(restoreEpoch)) problems.push('EXTERNAL_TASK_RESTORE_EPOCH(invalid)');
  if (raw !== 'true') return null;
  if (environment === undefined) { problems.push('EXTERNAL_TASK_ENVIRONMENT(missing)'); return null; }
  return { environment, ...(restoreEpoch === undefined ? {} : { restoreEpoch }) };
}
function taskLaneConfig(env: Env, problems: string[]): PublisherConfig['taskLane'] {
  const raw = env.TASK_LANE_ENABLED;
  if (raw === undefined || raw === 'false') return null;
  if (raw !== 'true') { problems.push('TASK_LANE_ENABLED(invalid)'); return null; }
  const workerUrl = env.TASK_WORKER_URL?.trim();
  if (!workerUrl) { problems.push('TASK_WORKER_URL(missing)'); return null; }
  if (!url(workerUrl, ['http:'], true)) { problems.push('TASK_WORKER_URL(invalid)'); return null; }
  return { workerUrl };
}
// 없으면 꺼짐. 오타가 조용히 꺼짐이나 켜짐이 되지 않게 true·false만 받는다.
function reviewSwitch(env: Env, problems: string[]): boolean {
  const raw = env.REVIEW_ENABLED;
  if (raw === undefined) return false;
  if (raw !== 'true' && raw !== 'false') { problems.push('REVIEW_ENABLED(invalid)'); return false; }
  // 자격이 하나만 있거나 틀린 경우는 reviewAppConfig가 이미 오류로 냈다. 둘 다 없는 켜짐만 여기서 막는다.
  if (raw === 'true' && env.GITHUB_REVIEW_APP_ID === undefined && env.GITHUB_REVIEW_APP_PRIVATE_KEY === undefined) {
    problems.push(`REVIEW_ENABLED(requires ${REVIEW_APP_KEYS.join(', ')})`);
  }
  return raw === 'true';
}
// GitHub이 내려주는 키는 RSA 2048이다. 짧은 키나 다른 종류는 잘못 넣은 값으로 본다.
function reviewAppConfig(env: Env, problems: string[]): NonNullable<PublisherConfig['githubReviewApp']> | null {
  const rawId = env.GITHUB_REVIEW_APP_ID, rawKey = env.GITHUB_REVIEW_APP_PRIVATE_KEY;
  if (rawId === undefined && rawKey === undefined) return null;
  let appId: string | undefined;
  let privateKey: KeyObject | undefined;
  if (rawId === undefined) problems.push('GITHUB_REVIEW_APP_ID(missing)');
  else if (/^[1-9]\d{0,15}$/.test(rawId.trim())) appId = rawId.trim();
  else problems.push('GITHUB_REVIEW_APP_ID(invalid)');
  if (rawKey === undefined) problems.push('GITHUB_REVIEW_APP_PRIVATE_KEY(missing)');
  else {
    try {
      const key = createPrivateKey(rawKey.trim().replaceAll('\\n', '\n'));
      if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error('not_rsa_2048');
      privateKey = key;
    } catch { problems.push('GITHUB_REVIEW_APP_PRIVATE_KEY(invalid)'); }
  }
  return appId && privateKey ? { appId, privateKey } : null;
}
// 선택 키는 "없음(undefined)"만 끔으로 본다. 빈 값은 잘못 넣은 것이라 오류다.
function memoryConfig(env: Env, problems: string[]): Pick<PublisherConfig, 'memory' | 'briefing'> {
  const optional = (key: (typeof MEMORY_KEYS)[number], valid: (value: string) => boolean): string | null => {
    const value = env[key];
    if (value === undefined) return null;
    if (!valid(value)) { problems.push(`${key}(invalid)`); return null; }
    return value;
  };
  const ledgerDir = optional('MEMORY_LEDGER_DIR', value => posix.isAbsolute(value) && posix.normalize(value) === value
    && !value.endsWith('/') && value.startsWith(LEDGER_ROOT) && value.length > LEDGER_ROOT.length);
  const acceptGeneration = optional('MEMORY_LEDGER_ACCEPT_GENERATION', value => UUID_V4.test(value));
  const time = optional('BRIEFING_TIME', validTime);
  const timezone = optional('BRIEFING_TIMEZONE', validZone);
  // 하나만 있으면 운영자가 뭘 원했는지 모른다. 둘 다 있거나 둘 다 없어야 한다.
  if ((env.BRIEFING_TIME === undefined) !== (env.BRIEFING_TIMEZONE === undefined)) {
    problems.push(`${env.BRIEFING_TIME === undefined ? 'BRIEFING_TIME' : 'BRIEFING_TIMEZONE'}(missing)`);
  }
  // 원장 없이는 기억도 브리핑도 만들지 않는다. 원장만 빠뜨린 설정을 브리핑 꺼짐으로 조용히 받지 않는다.
  if (env.MEMORY_LEDGER_DIR === undefined) {
    for (const key of ['MEMORY_LEDGER_ACCEPT_GENERATION', 'BRIEFING_TIME', 'BRIEFING_TIMEZONE'] as const) {
      if (env[key] !== undefined) problems.push(`${key}(requires MEMORY_LEDGER_DIR)`);
    }
  }
  return { memory: ledgerDir ? { ledgerDir, acceptGeneration } : null, briefing: time && timezone ? { time, timezone } : null };
}
// 공유 차트의 DATABASE_URL은 sslmode=require다. node-pg는 libpq와 달리 require를 verify-full로 다뤄,
// 플랫폼 CNPG의 자체 서명 인증서에서 연결이 실패한다. libpq 의미(암호화, 인증서 검증 없음)로 맞춘다.
export function databasePoolConfig(databaseUrl: string, overrides: PoolConfig = {}): PoolConfig {
  const connectionString = /[?&]uselibpqcompat=/.test(databaseUrl) ? databaseUrl
    : `${databaseUrl}${databaseUrl.includes('?') ? '&' : '?'}uselibpqcompat=true`;
  return { connectionString, application_name: 'homelab-bot', max: 5, connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30_000, statement_timeout: 10_000, ...overrides };
}
