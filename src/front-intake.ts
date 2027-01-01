import { Denied } from './contracts.js';
import type { EventInput, Scope } from './contracts.js';
import { carriesContext, handledSql, waitingInputs } from './front-input-jobs.js';
import { ACCEPTED_TEXT, CANCELLED_AFTER_TEXT, cancelledAfterText } from './front-reactions.js';
import { ALIVE_TEXT, PlainLookup, STATUS_UNREADABLE, plainLookup, statusText } from './plain-lookup.js';
import type { Lookup, LookupAnswer, LookupView } from './plain-lookup.js';
import type { PolicyGate } from './policy.js';
import type { ReadAdapter } from './read.js';
import type { Store } from './store.js';
import { intakeOpen, readStopLedger } from './stop-ledger.js';
import { jsonLog } from './log.js';
import type { Log } from './log.js';
import type { FrontOliveDesk } from './front-olive-desk.js';
import type { FrontHistory, Reread } from './front-history.js';
import { REREAD_TEXT, rereadNotice, rereadRequest } from './front-reread.js';
import { discordScan } from './public-check.js';
import type { FrontApprovals } from './front-approval.js';
import type { ForgetHeard, FrontForgetIntake } from './front-forget-intake.js';
import type { FrontRemember, RememberHeard } from './front-remember.js';
import type { FrontClosePull } from './front-close-pull.js';
import { FEEDBACK_TEXT } from './front-feedback.js';
import type { FrontFeedback } from './front-feedback.js';

// 현관의 말 입구. Discord 메시지 하나를 검사해 관리자 요청인지 가르고, 모델 없는 조회 표(plain-lookup.ts)에 맞으면 그 답을,
// 아니면 고정 안내 한 줄로 답한다.
// 옛 작업 큐·모델 레인(DiscordIngress → store.accept)으로 넘기지 않는다. olive 링크를 켰으면(접수대가 있으면) unavailable 자리에서
// 감독 입력으로 넘기고, 취소 낱말은 정지 안내보다 먼저 취소 갈래로 간다. 원문은 events·outbox가 아니라 원문 보관소에만 간다.

// discord.md §1·§9의 고정 안내 꼴(해요체 한 문장). 모델을 거치지 않는다.
export const FRONT_TEXT = Object.freeze({
  adminOnly: '그건 `homelab` CLI에서 해 주세요.',
  unavailable: '지금은 부탁을 받을 수 없어요.',
  stopped: '올리브가 정지 중이라 지금은 부탁을 받을 수 없어요.',
  // 감독 갈래(링크를 켰을 때만). 받았다는 것은 현관이 입력을 배정해 감독에 넘길 차례에 올렸다는 뜻이다. 보통은 👀로 알리고 이 글은 대신할 때만 나간다.
  accepted: ACCEPTED_TEXT,
  // 취소는 "적었다"까지다. 이미 시작한 일이 멈췄다는 뜻이 아니다(감독의 cancelled도 같은 뜻). 보통은 반응으로 알린다(front-olive-desk.ts의 CancelResult).
  cancelled: CANCELLED_AFTER_TEXT,
  nothingToCancel: '취소할 부탁이 없어요.',
  nothingToIgnore: '무시할 말을 찾지 못했어요. 그 말이나 제 답에 답장으로 다시 보내 주세요.',
  // 조회의 답이 공개 검사에 걸렸을 때 그 답 대신 넣는다. 걸린 값과 사유는 말하지 않는다.
  withheld: '답에 비밀로 보이는 내용이 섞여 있어 보내지 않았어요. 서버에서 직접 확인해 주세요.',
});
type OlivePort = Pick<FrontOliveDesk, 'submit' | 'cancel' | 'intake'> & Partial<Pick<FrontOliveDesk, 'learns'>>;

// 진행 중인 그 대화의 부탁을 거두는 말(discord.md §2: "취소"·"멈춰"·"아니"). 인용 밖 요청 글 전체가 이 낱말일 때만 맞는다:
// "아니 그게 아니라 상태 알려줘"처럼 문장 속 "아니"는 새 부탁이다. 인용 안의 "아니"는 splitQuotes가 요청에서 뗀다.
const CANCEL = /^(?:아니(?:야|요)?|멈춰(?:요)?|그만(?:해)?|취소(?:해)?(?:\s*(?:줘|주세요))?)[\s.!~]*$/u;
export const cancelRequest = (request: string): boolean => CANCEL.test(request.trim());
// 답이 이미 나간 말까지 거두는 낱말. "아니", "멈춰", "그만"은 넣지 않는다: 봇의 물음에 "아니요"라고 답장하면 원래 부탁까지 거슬러 올라가, 답한 말과 거기서 배운 것이 지워진다.
const CANCEL_ANSWERED = /^취소/u;
// 답이 나간 말 뒤에 새 글로 쓴 "아니" 꼴은 취소가 아니라 그 답에 대한 대꾸다.
const NO = /^아니/u;

// 답장으로 고른 말을 앞으로의 답에 쓰지 말라는 말. 취소와 같이 글 전체가 이 꼴일 때만 맞는다: "이 경고는 무시해도 돼?"는 보통 말이다.
const IGNORE = /^(?:(?:이거|이것|이건|그거|이\s*말|이\s*글)(?:은|을|를|도)?\s*)?(?:무시(?:해)?(?:\s*(?:줘(?:요)?|주세요))?|없던\s*(?:걸로|일로)(?:\s*해(?:\s*(?:줘(?:요)?|주세요))?)?)[\s.!~]*$/u;
export const ignoreRequest = (request: string): boolean => IGNORE.test(request.trim());

// 거둔 부탁의 PR을 닫아 달라는 말. 봇의 물음(front-close-pull.ts)에 단 답장일 때만 뜻이 있고, 나머지는 보통 말이다.
const CLOSE = /^(?:(?:이거|그거|PR)(?:은|을|를)?\s*)?닫아(?:\s*(?:줘(?:요)?|주세요))?[\s.!~]*$/iu;
export const closeRequest = (request: string): boolean => CLOSE.test(request.trim());

// 답장으로 고른 말을 잊어 달라는 말. 취소와 같이 인용 밖 요청 글 전체가 이 꼴일 때만 맞는다: 지우면 되돌릴 수 없어, 문장 속의 "잊어"는 보통 말이다.
const FORGET = /^(?:(?:이거|이것|이건|그거|이\s*말|이\s*글)(?:은|을|를|도)?\s*)?(?:좀\s*)?잊어(?:\s*(?:줘(?:요)?|주세요|버려(?:요)?))?[\s.!~]*$/u;
export const forgetRequest = (request: string): boolean => FORGET.test(request.trim());

// 지식 저장소에 올려 달라는 말. 쌍점 뒤가 올릴 문장이다. 글의 맨 앞에서만 맞는다: 쌍점이 없거나 문장 속에 나온 "기억해 둬"는 이 대화에만 하는 보통 말이다.
// 문장이 비어도 맞는다: 보통 말로 넘기면 올린 줄 안다.
const REMEMBER = /^기억해\s*(?:둬요?|두세요|둬\s*주세요)\s*[:：]([\s\S]*)$/u;
export const rememberRequest = (request: string): string | undefined => REMEMBER.exec(request.trim())?.[1]!.trim();

// Discord에서 받지 않는 관리 요청(D-09·D-21·D-28): 비상 정지 걸기·풀기, 계정 전환·등록·삭제, 권한 변경, 자동 진단 끄기.
// 명시어 뒤에 동작 낱말이 올 때만 맞는다("비상 정지 상태 알려줘"는 아니다). 놓친 말은 보통 부탁으로 올리브에 가고, 관리하는 일은 올리브의
// 지시문이 거절한다(olive 저장소 src/body/config.ts). 관리 효과는 CLI에만 있어서, 넓게 잡아 오탐을 늘리기보다 명시어만 본다.
// "멈춰"·"아니"는 비상 정지가 아니라 진행 중인 그 요청의 취소라 넣지 않는다(discord.md §2).
export const ADMIN_REQUESTS = Object.freeze([
  { action: 'emergency_stop', pattern: /비상\s*정지\s*(?:를|을)?\s*(?:걸|켜|해|시작|풀|꺼|끄|끝|멈)/ },
  { action: 'account', pattern: /계정\s*(?:을|를|으로)?\s*(?:전환|바꾸|바꿔|변경|교체|등록|추가|삭제|지우|지워|제거)/ },
  { action: 'permission', pattern: /권한\s*(?:을|를)?\s*(?:변경|바꾸|바꿔|부여|주|줘|올리|올려|빼|회수|추가|삭제|제거|풀)/ },
  { action: 'auto_diagnosis_off', pattern: /자동\s*진단\s*(?:을|를|은|는)?\s*(?:꺼|끄|끔|중지|멈추|멈춰|비활성)/ },
] as const);
export type AdminAction = typeof ADMIN_REQUESTS[number]['action'];
export const adminRequest = (request: string): AdminAction | undefined => ADMIN_REQUESTS.find(row => row.pattern.test(request))?.action;

// Discord 인용: 줄 머리의 `>`는 그 줄만, `>>>`는 그 줄부터 글 끝까지를 인용으로 만든다. 인용은 관리자가 옮겨 온 자료이고
// 요청이 아니다. 요청은 인용 밖 글만이다. 띄어쓰기 없는 `>`(Discord가 인용으로 그리지 않음)도 인용으로 본다:
// 자료로 내리는 쪽은 권한을 줄이기만 한다.
export function splitQuotes(text: string): { request: string; quoted: string[] } {
  const request: string[] = [];
  const quoted: string[] = [];
  let block = false;
  for (const line of text.split('\n')) {
    // s가 없으면 줄 안의 CR·U+2028·U+2029에서 맞지 않아 인용 줄 전체가 요청으로 간다.
    const marker = /^\s*(>>>|>)\s?(.*)$/s.exec(line);
    if (marker?.[1] === '>>>') block = true;
    if (block || marker) quoted.push(marker ? marker[2]! : line);
    else request.push(line);
  }
  return { request: request.join('\n').trim(), quoted };
}
// 봇 자신을 부른 멘션 표기(<@ID>, <@!ID>)는 요청 글이 아니다. 화면에는 낱말 하나로 보이므로 양옆이 모두 공백이 아니면 빈칸 하나를 둔다.
// 글자의 종류는 가리지 않는다: 붙으면 다른 번호("#12<@ID>3번")나 다른 저장소("PR<@ID>o/r#12")가 되는 글자를 다 적을 수 없다.
// 이어진 멘션은 한 묶음으로 보고, <@ID>를 빼야 드러나는 <@!ID>도 묶음에 든다. bot은 숫자뿐인 snowflake라 정규식에 그대로 넣는다.
export function withoutMention(text: string, bot?: string): string {
  if (!bot) return text;
  const plain = `<@${bot}>`;
  const mentions = new RegExp(`(?:${plain}|${[...`<@!${bot}>`].join(`(?:${plain})*`)})+`, 'g');
  return text.replace(mentions, (run: string, at: number) => {
    const sides = [text[at - 1] ?? ' ', text[at + run.length] ?? ' '];
    return sides.every(side => /\S/.test(side)) ? ' ' : '';
  });
}
const hasMention = (text: string, bot: string) => text.includes(`<@${bot}>`) || text.includes(`<@!${bot}>`);
// 멘션으로 부른 글인지(채널, 활성 대화가 아닌 스레드·DM). 프레임 mentions의 봇은 글 속 멘션이나 봇 글에 단 답장의 알림에서 온다.
// Discord는 인용 속 멘션도 mentions에 싣고, 답장의 참조 글(referenced_message)을 싣지 않을 때도 있어 replyTo만으로는 답장을 다 알아보지 못한다.
// 그래서 mentions에 봇이 있을 때 인용 밖 멘션, 봇 글에 단 답장, 글 어디에도 봇 멘션 표기가 없는 글(알림이 답장에서 왔다)을 부름으로 본다.
// 멘션이 인용 안에만 있으면 부름이 아니다. 봇 ID가 snowflake가 아니면(botUser 없음) 글 속 멘션을 알아볼 수 없어 replyTo만 부름으로 본다.
// 함정: 참조 글이 빠진 답장에 봇 멘션이 인용 안에만 있으면, 답장 상대를 알 수 없어 부름으로 보지 않는다(답이 없다).
export function mentionCall(input: Pick<EventInput, 'mention' | 'replyTo' | 'botUser' | 'text'>): boolean {
  if (input.mention !== true) return false;
  if (input.replyTo !== undefined) return true;
  const bot = input.botUser;
  if (!bot) return false;
  return !hasMention(input.text, bot) || hasMention(outsideRenderedQuotes(input.text), bot);
}
// 다른 글을 가리키는 글인지(누구의 글에든 단 답장, 인용).
const pointsElsewhere = (input: Pick<EventInput, 'reply'>, quoted: readonly string[]): boolean => quoted.length > 0 || input.reply === true;
// 호출 판정의 인용은 Discord가 인용으로 그리는 줄(줄 머리 `> `, `>>> `부터 글 끝, 띄어쓰기 필수)만이다. 띄어쓰기 없는 `>` 줄은
// 화면에 일반 글로 보여 그 줄의 멘션은 부름이다. 요청 글 분리(splitQuotes)는 그 줄도 자료로 내리는 보수적 규칙을 그대로 쓴다.
function outsideRenderedQuotes(text: string): string {
  const lines = text.split('\n');
  const block = lines.findIndex(line => /^ *>>> /.test(line));
  return (block < 0 ? lines : lines.slice(0, block)).filter(line => !/^ *> /.test(line)).join('\n');
}

export type RereadEnd = Exclude<Reread['kind'], 'read'> | 'unpicked' | 'repeated';
export type FrontOutcome =
  | { outcome: 'ignored' }
  | { outcome: 'admin_refused'; action: AdminAction; request: string; quoted: string[] }
  | { outcome: 'lookup'; view: LookupView; request: string; quoted: string[] }
  | { outcome: 'unavailable'; request: string; quoted: string[] }
  | { outcome: 'submitted'; request: string; quoted: string[] }
  | { outcome: 'cancel'; result: Awaited<ReturnType<FrontOliveDesk['cancel']>>; request: string; quoted: string[] }
  // 잊어 달라는 말로 끝났다. 적고 답하는 것은 front-forget-intake.ts가 뒤에서 하고, result는 거절되지 않는다.
  | { outcome: 'forget'; result: Promise<ForgetHeard>; request: string; quoted: string[] }
  // 지식 저장소에 올려 달라는 말로 끝났다. 올리고 답하는 것은 front-remember.ts가 뒤에서 하고, result는 거절되지 않는다. 문장은 PR에만 두므로 여기에도 싣지 않는다.
  | { outcome: 'remember'; result: Promise<RememberHeard> }
  // 거둔 부탁의 PR을 닫아 달라는 말로 끝났다. 닫고 답하는 것은 front-close-pull.ts의 루프가 한다.
  | { outcome: 'close_pull'; request: string; quoted: string[] }
  // 다시 읽어 달라는 말을 올리브에 넘기지 않고 끝냈다. repeated는 이미 다룬 글이 다시 온 것이라 읽지도 답하지도 않았다. 읽어서 넘겼으면 submitted다.
  | { outcome: 'reread'; result: RereadEnd; request: string; quoted: string[] }
  // 확인 카드에 대한 말로 끝났다. result는 front-approval-text.ts의 답 이름이거나 which다.
  | { outcome: 'card'; result: string }
  // reason: stopped는 원장에 적힌 정지(정지 준비~풀기 확정 전), unreadable은 원장을 읽지 못해 닫은 것이다.
  | { outcome: 'intake_closed'; reason: 'stopped' | 'unreadable'; request: string; quoted: string[] };

export class FrontIntake {
  private readonly lookups: PlainLookup;
  // cutoff: 종료 기한. abort되면 기다리던 조회를 버리고 같은 키의 고정 안내로 답한다(정상 종료가 DB를 닫기 전에 답 한 행을 남기게).
  // olive: 감독 접수대. 링크를 켰을 때만 조립이 넘긴다. 없으면 취소·입력 갈래가 없고 답은 지금의 고정 안내 그대로다.
  // alertOf: 그 스레드가 알리는 경보(alert-threads.ts). 경보 스레드 스위치를 켰을 때만 조립이 넘긴다.
  // history: 새 입력에 앞말을 붙이는 쪽. 스위치를 켰을 때만 넘긴다.
  // approvals: 확인 카드에 대한 말을 받는 쪽. 스위치를 켰을 때만 넘긴다. 없으면 "올려"는 보통 말이다.
  // forgets: "잊어 줘"를 받는 쪽. 스위치를 켰을 때만 넘긴다. 없으면 "잊어 줘"는 보통 말이다.
  // rereads: "이 대화 다시 봐 줘"에 지난 대화를 다시 읽는 쪽. 스위치를 켰을 때만 넘긴다. 없으면 그 말은 보통 말이다.
  // remembers: "기억해 둬: 문장"을 받는 쪽. 스위치를 켰을 때만 넘긴다. 없으면 그 말은 보통 말이다.
  // closes: 봇의 물음에 답장으로 온 "닫아 줘"를 받는 쪽. 스위치를 켰을 때만 넘긴다. 없으면 그 말은 보통 말이다.
  // feedback: "아쉬웠어" 뒤의 물음에 단 답장을 알아보는 쪽. 스위치를 켰을 때만 넘긴다. 없으면 부르지 않은 답장은 버린다.
  // erases: 지우기 확인(FRONT_ERASE_ASK)을 켰는가. 켜지면 답장이 아닌 "잊어 줘"는 올리브로 넘기고, 지울 말을 고를 수 있게 답장한 글을 입력과 함께 적는다.
  constructor(private readonly store: Store, private readonly gate: PolicyGate, reader: Pick<ReadAdapter, 'recent'>,
    private readonly cutoff?: AbortSignal, private readonly log: Log = jsonLog, private readonly olive?: OlivePort,
    private readonly alertOf?: (scope: Scope) => Promise<string | undefined>,
    private readonly history?: Pick<FrontHistory, 'source'>, private readonly approvals?: Pick<FrontApprovals, 'receive'>,
    private readonly forgets?: Pick<FrontForgetIntake, 'receive'>, private readonly rereads?: Pick<FrontHistory, 'reread'>,
    private readonly remembers?: Pick<FrontRemember, 'receive'>, private readonly closes?: Pick<FrontClosePull, 'receive'>,
    private readonly feedback?: Pick<FrontFeedback, 'answers'>, private readonly erases: boolean = false) {
    this.lookups = new PlainLookup(reader);
  }
  // 거부(관리자·서버·채널·대화 소유자 불일치)는 Denied로 던진다. 부르지 않은 글은 ignored로 끝내고 답하지 않는다.
  async receive(input: EventInput): Promise<FrontOutcome> {
    // 프로토콜이 상호작용을 이미 닫지만, 다른 호출자가 명령·버튼 모양을 넘겨도 처리기에 닿지 않게 여기서도 닫는다.
    if (input.kind !== 'message') throw new Denied();
    // bot·webhook 글은 관리자 요청이 아니다. 전달 글은 프로토콜(requestFrame)이 프레임에서 거른다.
    if (input.bot || input.webhook) return { outcome: 'ignored' };
    // 관리자·서버·허용 채널(대화·알림 채널과 그 스레드)·거부 목록. 이 검사를 지나기 전에는 글을 읽지 않는다.
    const policy = await this.gate.authorize(input.actor, input.scope);
    const conversation = input.scope.kind === 'channel' ? undefined : await this.store.conversation(input.scope);
    // 대화 소유자: 다른 사람이 맡긴 대화 스레드의 글은 받지 않는다.
    if (conversation && conversation.owner_id !== input.actor) throw new Denied();
    // 확인 카드에 대한 말은 부름, 취소, 정지 안내보다 먼저 본다. 카드가 안내한 낱말은 멘션 없이 쓰고, 카드가 기다릴 때의 "취소"는 부탁이 아니라
    // 카드의 거절이다. 카드에 대한 말이 아니면 아래는 카드가 없던 때와 같다. 인용이나 멘션을 떼지 않은 글을 그대로 넘긴다.
    const card = this.approvals ? await this.approvals.receive(input, policy) : null;
    if (card) return { outcome: 'card', result: card };
    // 부른 글만 받는다. 멘션으로 부른 글(mentionCall), 스레드·DM에서는 올리브가 맡고 있는 대화(활성 구독)의 글도.
    // 인용은 옮겨 온 자료라 그 속의 멘션은 부름이 아니다.
    // 봇이 물은 글에 단 답장은 부르지 않아도 받는다. 불렀어도 본다: 그 물음의 답이라는 줄을 붙인다.
    const called = mentionCall(input) || (input.scope.kind !== 'channel' && conversation?.active === true);
    let feedback = false;
    try { feedback = await this.feedback?.answers(input) === true; }
    catch (error) {
      // 이미 부른 말은 그 줄 없이 받는다. 부르지 않은 말은 물음의 답이었는지 알 수 없어 접수 실패로 드러낸다.
      if (!called) throw error;
      this.log('front_context_skipped', { kind: 'feedback', reason: 'error', error: error instanceof Error ? error.name : 'unknown' });
    }
    if (!called && !feedback) return { outcome: 'ignored' };
    const { request, quoted } = splitQuotes(withoutMention(input.text, input.botUser));
    // 화면의 인용을 먼저 빼고 멘션을 뗀 글. request는 멘션을 먼저 떼므로 그 뒤의 `>>>` 가 줄 머리로 와서, 화면에 보이는 "실제로는 지우지 마"가 인용으로 빠진다.
    // 되돌릴 수 없거나 답이 나간 말까지 거두는 낱말은 이 글도 그 꼴이어야 받는다.
    const shown = withoutMention(outsideRenderedQuotes(input.text), input.botUser);
    // 관리 요청보다 먼저다: 문장 속의 "계정 전환"은 시키는 말이 아니라 올릴 글이다. 정지는 올리는 쪽이 쓰기마다 다시 본다.
    // 기다리지 않는다: Gateway 이벤트는 모든 채널이 한 줄이라, GitHub을 기다리면 다른 채널의 접수가 막힌다.
    const sentence = this.remembers && rememberRequest(request);
    if (this.remembers && sentence !== undefined) return { outcome: 'remember', result: this.remembers.receive(input, { sentence, quoted: quoted.length > 0 }, policy.revision) };
    const action = adminRequest(request);
    // 취소 갈래는 정지 안내보다 먼저다: 감독은 접수가 닫혀도(정지 중) 취소를 받는다(v2 input_cancel). 관리 요청 거절은 그보다 앞이다.
    // 원장을 읽지 않고, 조회·입력 배정도 하지 않는다.
    // 답장이면 가리킨 부탁만 거둔다. 답장인 것만 알고 가리킨 글을 모를 때도 마지막 부탁으로 넘어가지 않는다.
    const replied = input.reply === true || input.replyTo !== undefined;
    // "무시해 줘"는 배우기를 켰고 답장일 때만 취소다.
    const ignore = replied && this.olive?.learns === true && ignoreRequest(request) && ignoreRequest(shown);
    const cancel = !action && this.olive && (ignore || cancelRequest(request))
      ? await this.olive.cancel({ messageId: input.id, channelId: input.scope.channel, actorId: input.actor,
        ...(!replied && this.olive.learns && NO.test(request.trim()) ? { unlessAnswered: true } : {}),
        ...(replied ? { reply: { to: input.replyToMessage ?? input.replyTo ?? null, ...(ignore ? { ignore } : {}), ...(this.olive.learns && CANCEL_ANSWERED.test(request.trim()) && cancelRequest(shown) ? { evenAnswered: true } : {}) } } : {}) }) : undefined;
    // answered는 그 답에 대한 말이라, 여기서 끝내면 관리자의 대답이 사라진다. 보통 말로 넘긴다.
    if (cancel && cancel !== 'answered') {
      if (cancel !== 'marked') await this.store.enqueue({ key: `front:${input.id}`, actor: input.actor, scope: input.scope, revision: policy.revision,
        payload: { kind: 'message', channel: input.scope.channel, content: cancel === 'none' ? (ignore ? FRONT_TEXT.nothingToIgnore : FRONT_TEXT.nothingToCancel) : cancelledAfterText({ ignored: ignore, learned: cancel === 'unlearned' }),
          classification: 'safe_summary', replyTo: input.id } });
      return { outcome: 'cancel', result: cancel, request, quoted };
    }
    // 잊기도 정지 안내보다 먼저다: 감독은 정지 중에도 받고, 적는 것은 링크와 보관소를 기다리지 않는다. 이 글은 감독 입력으로 배정하지 않는다.
    // 기다리지 않는다: Gateway 이벤트는 모든 채널이 한 줄이라, 잠금을 기다리는 잊기가 다른 채널의 접수를 막는다.
    const forget = !action && this.forgets && (!this.erases || replied) && forgetRequest(request) && forgetRequest(shown)
      ? this.forgets.receive(input, policy.revision) : undefined;
    if (forget) return { outcome: 'forget', result: forget, request, quoted };
    // 정지 원장(stop-ledger.ts)이 접수를 닫았으면 관리 요청 거절과 하는 일을 묻는 말(status) 말고는 조회도 하지 않고 고정 안내 한 줄이다.
    // 원장을 읽지 못해도 닫힌 쪽으로 보지만, 정지가 적힌 것은 아니라 정지 문구 대신 일반 "받을 수 없음"으로 답하고 로그를 남긴다.
    // 기록이 없거나 마지막 정지가 풀렸으면 원장이 없던 때와 같다.
    const ledger = action ? undefined : await readStopLedger(this.store.db);
    const closed = ledger && !intakeOpen(ledger) ? (ledger.state === 'unreadable' ? 'unreadable' : 'stopped') : undefined;
    // 값·원문은 싣지 않는다. 실제 정지와 읽기 실패를 관리자가 가를 유일한 신호다.
    if (closed === 'unreadable') this.log('stop_ledger_unreadable');
    // 정지 중에는 닫지 않으므로 정지 안내로 답한다. 봇의 물음에 단 답장이 아니면 보통 말이다.
    if (!action && !closed && this.closes && replied && closeRequest(request) && closeRequest(shown)
      && await this.closes.receive(input, input.replyToMessage ?? input.replyTo)) return { outcome: 'close_pull', request, quoted };
    // 관리 요청이 먼저다. 조회 표는 인용 밖 요청 글만 본다.
    const asked = action ? undefined : plainLookup(request);
    // 하는 일을 묻는 말은 접수가 닫혀도 답한다. 다른 글을 가리키면 그 글에 대한 물음일 수 있어 보통 말로 넘긴다.
    const lookup = asked && (asked.view === 'status' ? !pointsElsewhere(input, quoted) : !closed) ? asked : undefined;
    // 조회는 Gateway 이벤트 차례 안에서 끝난다. 조회 전송 한 건의 예산은 5초이고 정책·DB 대기는 그 밖이라, 뒤 이벤트는 그 합만큼 기다린다.
    const answer = lookup && await this.answer(input.actor, input.scope, lookup, closed);
    const reply = answer && !('unanswered' in answer) ? await this.cleared(answer) : undefined;
    // 다시 읽어 달라는 말은 관리 요청, 취소, 잊기, 정지, 바로 답하는 물음 뒤다. 앞의 것들은 Discord를 읽지 않고 끝나고, 정지 중에는 읽어도 넘길 수 없다.
    // 취소와 잊기와 바로 답하는 물음은 글 전체가 그 꼴일 때만 맞아 이 말과 겹치지 않는다. 관리 요청이 섞인 말은 거절이 먼저다.
    const reread = !action && !closed && !lookup && this.olive && this.rereads && rereadRequest({ request, quoted })
      ? await this.readAgain(this.rereads, this.olive, input, policy.revision) : undefined;
    if (reread && 'ended' in reread) return { outcome: 'reread', result: reread.ended, request, quoted };
    const alertOf = input.scope.kind === 'thread' ? this.alertOf : undefined;
    // 다시 읽은 글은 앞말 대신 넣는다. 함께 넣으면 같은 말이 두 벌 붙는다.
    const past = reread?.source ?? this.history?.source(input);
    const context = [...(alertOf ? [{ kind: 'alert' as const, read: () => alertOf(input.scope) }] : []),
      ...(feedback ? [{ kind: 'feedback' as const, read: async () => FEEDBACK_TEXT.context }] : []), ...(past ? [past] : [])];
    // 감독 갈래: 접수대가 있고, 관리 요청·조회가 아니고, 원장이 열렸을 때만. 링크 인사·보관소 준비는 접수대가 본다.
    // 본문의 정지 세대는 열린 원장의 세대다(기록 없음이면 0, 풀린 세대면 그 세대).
    const submitted = !action && !closed && !lookup && !(reread && !reread.source) && this.olive && ledger && ledger.state !== 'unreadable'
      ? await this.olive.submit({ messageId: input.id, actorId: input.actor, scope: input.scope, request, quoted,
        stopGeneration: ledger.state === 'recorded' ? ledger.generation : 0,
        ...(this.erases ? { repliedTo: replied ? input.replyToMessage ?? input.replyTo ?? null : 'none' } : {}),
        ...(context.length ? { context } : {}) }) === 'accepted' : false;
    // 접수는 글 대신 반응으로 알린다. 반응할 말은 접수대가 입력과 함께 적었고, 여기서는 Discord를 기다리지 않는다(front-reactions.ts).
    if (submitted) {
      if (reread?.source && !reread.stored()) await this.tellLost(input, policy.revision);
      return { outcome: 'submitted', request, quoted };
    }
    // 서비스를 읽은 답은 그 서비스를 묶어 둔다. 게시자가 보내기 직전 정책에 그 서비스가 아직 있는지 다시 본다.
    await this.store.enqueue({ key: `front:${input.id}`, actor: input.actor, scope: input.scope, revision: policy.revision,
      ...(reply?.services.length ? { services: reply.services } : {}),
      payload: { kind: 'message', channel: input.scope.channel, content: reply?.content ?? (action ? FRONT_TEXT.adminOnly : closed === 'stopped' ? FRONT_TEXT.stopped : FRONT_TEXT.unavailable),
        classification: 'safe_summary', replyTo: input.id } });
    if (action) return { outcome: 'admin_refused', action, request, quoted };
    if (closed && !lookup) return { outcome: 'intake_closed', reason: closed, request, quoted };
    return lookup ? { outcome: 'lookup', view: lookup.view, request, quoted } : { outcome: 'unavailable', request, quoted };
  }
  // 지난 대화를 다시 읽는다. source는 감독에 넘길 조각이고, stored는 그 조각이 이 입력에 들었는가다. source가 없으면 지금 부탁을 받을 수 없다. ended면 답까지 끝났다.
  // 같은 이벤트 안에서 읽고 넘긴다: 그 사이에 온 취소는 다음 이벤트라, 읽은 뒤에 취소한 말이 넘어가지 않는다.
  private async readAgain(rereads: Pick<FrontHistory, 'reread'>, olive: OlivePort, input: EventInput, revision: string):
    Promise<{ ended: RereadEnd } | { source?: ReturnType<FrontHistory['source']>; stored: () => boolean }> {
    // 다시 온 글을 또 읽으면 안내와 조회가 되풀이된다. 접수가 열렸는지보다 먼저 본다: 이미 접수한 글에 받을 수 없다고 답하게 된다.
    if ((await this.store.db.query(`SELECT 1 WHERE ${handledSql('$1')}`, [input.id])).rows.length) return { ended: 'repeated' };
    let stored = false;
    if (olive.intake() !== 'open') return { stored: () => stored };
    const say = (key: string, content: string) => this.say(input, revision, key, content);
    if (input.replyToMessage === undefined) {
      await say(`front:${input.id}`, REREAD_TEXT.unpicked);
      return { ended: 'unpicked' };
    }
    const result = await rereads.reread(input, input.replyToMessage);
    const notice = rereadNotice(result);
    if (result.kind !== 'read') {
      if (notice) await say(`front:${input.id}`, notice);
      return { ended: result.kind };
    }
    // 접수한 뒤에 넣으면, 그 사이에 봇이 죽었을 때 안내가 영영 나가지 않는다. 접수하기 전에 죽으면 부탁도 사라진다: 새로 뜬 봇에는 같은 글이 다시 오지 않는다.
    // 함정: 접수의 답이 쓰는 키(front:)로 넣으면 접수하지 않은 글이 다룬 글로 보인다.
    if (notice) await say(`front-reread:${input.id}`, notice);
    // 받은 때(receivedAt)를 주지 않는다: 새 입력이라 만료를 옛 말에 맞춰 당기지 않는다.
    return { source: { kind: 'history', read: async () => ({ text: result.text, from: result.from, onStored: () => { stored = true; } }) }, stored: () => stored };
  }
  // 앞말은 덤이라 접수대가 빼고 받아도 되지만 다시 읽은 글은 부탁의 내용이라, 빠졌으면 알린다. 같은 글의 다른 처리가 읽은 글과 함께 먼저 접수했으면 빠진 것이 아니다.
  // 부탁은 이미 접수됐으므로 여기서 던지지 않는다.
  private async tellLost(input: EventInput, revision: string): Promise<void> {
    try { if (!await carriesContext(this.store.db, input.id)) await this.say(input, revision, `front-reread-lost:${input.id}`, REREAD_TEXT.lost); }
    catch (error) { this.log('front_reread_lost_untold', { error: error instanceof Error ? error.name : 'unknown' }); }
  }
  private say(input: EventInput, revision: string, key: string, content: string): Promise<boolean> {
    return this.store.enqueue({ key, actor: input.actor, scope: input.scope, revision,
      payload: { kind: 'message', channel: input.scope.channel, content, classification: 'safe_summary', replyTo: input.id } });
  }
  // 종료 기한이 오면 조회를 기다리지 않는다. 남은 조회는 조회기 예산 안에 스스로 끝나고 그 결과는 버린다(같은 키의 행은 이미 고정 안내다).
  // 살아 있는지는 외부 조회가 없어 기한과 상관없이 바로 답한다. 정지 원장은 부른 쪽이 먼저 봤다.
  private async answer(actor: string, scope: Scope, lookup: Lookup, closed?: 'stopped' | 'unreadable'): Promise<LookupAnswer> {
    if (lookup.view === 'status') return { content: await this.status(actor, scope, closed), services: [] };
    if (!lookup.target) return { content: ALIVE_TEXT[this.olive?.intake() ?? 'off'], services: [] };
    const cutoff = this.cutoff;
    if (!cutoff) return this.lookups.answer(actor, scope, lookup.target);
    if (cutoff.aborted) return { unanswered: 'stopping' };
    const pending = this.lookups.answer(actor, scope, lookup.target);
    // 기한이 먼저 오면 이 조회의 실패를 받을 곳이 없다.
    pending.catch(() => {});
    let onAbort!: () => void;
    const stopping = new Promise<LookupAnswer>(resolve => {
      onAbort = () => resolve({ unanswered: 'stopping' });
      cutoff.addEventListener('abort', onAbort, { once: true });
    });
    try { return await Promise.race([pending, stopping]); }
    finally { cutoff.removeEventListener('abort', onAbort); }
  }
  // 게시 직전의 공개 검사(discord.ts)에 막힌 글은 관리자에게 아무 말 없이 사라진다. 같은 규칙으로 먼저 보고, 걸린 답은 고정 글로 바꾼다.
  // 조회하는 사이에 정책이 바뀔 수 있어 지금 정책을 다시 읽는다. 읽지 못하면 답을 그대로 넣는다: 게시자도 정책을 읽어 검사하기 전에는 보내지 않는다.
  private async cleared(answer: Extract<LookupAnswer, { content: string }>): Promise<Extract<LookupAnswer, { content: string }>> {
    try { if (discordScan(await this.gate.current())([answer.content]) === null) return answer; }
    catch { return answer; }
    this.log('front_answer_withheld');
    return { content: FRONT_TEXT.withheld, services: [] };
  }
  // 부탁을 받을 수 없는 상태면 그 까닭을 앞에 둔다. 기록을 읽지 못한 것을 "없음"으로 답하지 않는다.
  private async status(actor: string, scope: Scope, closed?: 'stopped' | 'unreadable'): Promise<string> {
    const intake = this.olive?.intake() ?? 'off';
    const lead = closed === 'stopped' ? FRONT_TEXT.stopped : closed ? FRONT_TEXT.unavailable : intake === 'open' ? undefined : ALIVE_TEXT[intake];
    let body: string;
    try { body = statusText(await waitingInputs(this.store.db, { actorId: actor, channelId: scope.channel }, this.store.now(), this.erases)); }
    catch (error) {
      this.log('front_status_unreadable', { error: error instanceof Error ? error.name : 'unknown' });
      body = STATUS_UNREADABLE;
    }
    return lead ? `${lead} ${body}` : body;
  }
}
