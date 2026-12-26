import { Denied, PolicyUnavailable } from './contracts.js';
import type { Scope } from './contracts.js';
import type { WaitingInputs } from './front-input-jobs.js';
import { readSummary } from './read.js';
import type { ReadAdapter } from './read.js';

// 모델 없는 조회(AC-05). 뜻이 분명한 한국어 표현만 (보기, 대상) 고정 표로 잇고, 표에 없는 말은 고르지 않는다(입구의 고정 안내로 간다).
// 자연어 전체를 이해하려 하지 않는다: 대상·기간·진단이 섞인 말은 모델이 맡을 몫이라 여기서 넓혀 잡지 않는다.

export type LookupView = 'alive' | 'status' | 'deployment';
export interface LookupTarget { service: string; template: string }
export interface Lookup { view: LookupView; target: LookupTarget | null }

// 대상 낱말: 올리브 자신을 가리키는 말만. 다른 서비스 이름이 오면 표 밖이다.
const SELF = '(?:올리브|너|봇|homelab-bot)';
const ASK = '(?:어때|어때요|알려 ?줘|알려 ?주세요|보여 ?줘|보여 ?주세요)';
// 표의 표현은 정규화한 요청 전체와 맞아야 한다(앞뒤에 다른 말이 붙으면 표 밖).
export const PLAIN_LOOKUPS = Object.freeze([
  // 현관이 이미 아는 상태로만 답한다(ALIVE_TEXT). 밖에 묻지 않으므로 조회 대상이 없다.
  { view: 'alive', target: null, pattern: new RegExp('^(?:(?:올리브|너) ?)?(?:지금 ?)?살아 ?있(?:어|어요|니|나|나요)$') },
  // 현관의 입력 기록으로만 답한다(statusText). 연결을 묻는 말("살아 있어")은 위 줄, 하는 일을 묻는 말은 이 줄이고 둘이 섞인 말은 표 밖이다.
  // 부탁을 잘못 잡아 삼키는 것이 답이 늦는 것보다 나빠서, 목록·내용을 달라는 말("진행 중인 작업 알려 줘")과 지난 일·대상이 있는 물음은 넣지 않는다.
  { view: 'status', target: null, pattern: new RegExp('^(?:(?:올리브(?:야|는)?|너는?|넌),? ?)?(?:지금 ?)?(?:뭐 ?(?:해|해요|하니)|(?:뭐|뭘) ?하고 ?있(?:어|어요|니|나요)'
    + '|뭐 ?하는 ?중(?:이야|이에요)?|진행 ?중인 ?(?:거|것|일|작업|부탁) ?있(?:어|어요|니|나요))$') },
  // 대상은 catalog.ts의 TEMPLATES에 있는 허용 템플릿이어야 한다(시험이 본다). 표시명이 요약의 출처 칸에 실린다.
  { view: 'deployment', target: Object.freeze({ service: 'homelab-bot', template: 'homelab-bot-deployment' }),
    pattern: new RegExp(`^${SELF} ?(?:의 ?)?배포 ?상태(?: ?(?:는|좀))?(?: ?${ASK})?$`) },
] as const);

// 끝의 문장 부호와 겹친 공백만 고른다. 낱말은 바꾸지 않는다.
const normalize = (request: string) => request.trim().replace(/[\s?？!！.~]+$/u, '').replace(/\s+/g, ' ').toLowerCase();
export function plainLookup(request: string): Lookup | undefined {
  const text = normalize(request);
  const row = PLAIN_LOOKUPS.find(entry => entry.pattern.test(text));
  return row && { view: row.view, target: row.target };
}

// 살아 있는지의 답 글. 상태는 부탁을 받는 접수대의 판정(front-olive-desk.ts의 DeskIntake) 그대로이고, off는 접수대가 없는 배치(링크 스위치 꺼짐)다.
// 접수대에 상태가 늘면 여기 글이 없는 채로는 말 입구가 컴파일되지 않는다.
// 현관은 올리브가 실제로 답을 만들 수 있는지(모델 로그인 등)를 모른다. 그래서 연결과 접수까지만 말한다.
// disconnected는 끊김·붙는 중·정책 판이 다름을 함께 뜻해 어느 하나로 단정하지 않는다.
export const ALIVE_TEXT = Object.freeze({
  open: '올리브와 연결돼 있어요. 지금 부탁을 받을 수 있어요.',
  disconnected: '글은 읽고 있지만 올리브와 연결이 준비되지 않아 지금은 부탁을 받을 수 없어요.',
  unprepared: '올리브와 연결돼 있지만 부탁을 보관할 곳이 준비되지 않아 지금은 부탁을 받을 수 없어요.',
  off: '글은 읽고 있지만 올리브와 연결하는 기능이 꺼져 있어 부탁을 받을 수 없어요.',
});

const RECEIVED_AT = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export const STATUS_UNREADABLE = '지금은 기록을 읽지 못했어요. 잠시 뒤에 다시 물어봐 주세요.';
type PassedOver = NonNullable<WaitingInputs['passedOver']>;
const passedAt = ({ requests, oldestAt, newestAt }: PassedOver) =>
  requests === 1 ? RECEIVED_AT.format(oldestAt) : `${RECEIVED_AT.format(oldestAt)}부터 ${RECEIVED_AT.format(newestAt)} 사이`;
const passedElsewhere = ({ requests, elsewhere }: PassedOver) =>
  elsewhere === 0 ? '' : ` ${requests === 1 ? '이 부탁은' : `그중 ${elsewhere}개는`} 다른 대화에서 맡기신 거예요.`;
// "지금 뭐 하고 있어?"의 답 글. 현관의 기록에는 올리브가 무엇을 어디까지 했는지가 없고, 답 없이 넘어간 것이 확실해지기 전의 부탁도 기다리는 것에 든다(waitingInputs의 함정).
// 그래서 "하고 있다"가 아니라 "답을 기다리거나 보내는 중"으로만 말한다. 이미 답이 나간 부탁도 다음 답이 열려 있으면 여기 들어 "답이 없다"고는 하지 않는다. 기다리는 것이 없어도 올리브가 쉰다는 뜻은 아니다: 첫 답을 낸 뒤 조사를 잇기도 한다.
export function statusText(waiting: WaitingInputs): string {
  const { requests, elsewhere, unconfirmed, arrived, oldestAt, passedOver, alerts } = waiting;
  const part = (n: number) => requests === 1 ? '이 부탁은' : `그중 ${n}개는`;
  // 넘어간 부탁이 있으면 "기다리는 부탁이 없다"를 앞에 두지 않는다: 둘이 붙으면 그 부탁이 맡긴 일까지 끝난 것으로 읽힌다.
  const none = passedOver ? [] : ['지금 답을 기다리는 부탁이 없어요. 이미 답한 부탁을 올리브가 이어서 하고 있는지는 여기서 알 수 없어요.'];
  return `제 기록으로는 ${[
    ...(oldestAt === null ? none
      : [`답을 기다리거나 답을 보내는 중인 부탁이 ${requests}개 있어요. ${requests === 1 ? '' : '가장 오래된 것은 '}${RECEIVED_AT.format(oldestAt)}에 들어왔어요.`]),
    ...(elsewhere ? [`${part(elsewhere)} 다른 대화에서 맡기신 거예요.`] : []),
    ...(unconfirmed ? [`${part(unconfirmed)} 올리브가 받았는지 아직 확인되지 않았어요.`] : []),
    ...(arrived ? [`${part(arrived)} 답이 도착했고 보내는 일이 아직 끝나지 않았어요.`] : []),
    ...(alerts ? [`경보가 와서 맡긴 진단 가운데 답을 기다리거나 답을 보내는 중인 것이 ${alerts}개 있어요.`] : []),
    // 할 일이 있는 문장이라 맨 끝에 둔다. 그사이 다시 맡겼는지는 현관이 모른다.
    ...(passedOver ? [`답하지 못하고 다음 부탁으로 넘어간 부탁이 ${passedOver.requests}개 있어요. ${passedAt(passedOver)}에 들어왔어요.${passedElsewhere(passedOver)}`
      + ' 맡긴 일이 따로 돌고 있는지는 여기서 알 수 없어요. 아직 답이 필요하면 다시 물어봐 주세요.'] : []),
  ].join(' ')}`;
}

// unanswered: 조회 답 대신 입구의 고정 안내로 간다. refused는 정책이 그 서비스를 열지 않음, policy_unavailable은 입구 인가 뒤
// 정책을 다시 읽지 못함, stopping은 종료 기한(front-intake.ts의 cutoff)이다.
export type LookupAnswer = { content: string; services: string[] } | { unanswered: 'refused' | 'policy_unavailable' | 'stopping' };
export class PlainLookup {
  constructor(private readonly reader: Pick<ReadAdapter, 'recent'>) {}
  // 조회기는 정책이 그 서비스를 열지 않으면 Denied, 조회 뒤 정책을 다시 읽지 못하면 PolicyUnavailable을 던진다. 관리자 글은
  // 입구 검사를 이미 지났으므로 답 없이 버리지 않고 관측값을 버린 채 입구의 고정 안내로 보낸다. Gateway는 같은 이벤트를 다시 주지 않아
  // 여기서 던지면 그 물음에는 끝내 답이 없다. 고정 안내도 게시 직전에 정책을 다시 보므로 읽지 못하는 동안은 나가지 않는다.
  async answer(actor: string, scope: Scope, target: LookupTarget): Promise<LookupAnswer> {
    try {
      const result = await this.reader.recent(actor, scope, target);
      // 행의 자유 글(untrusted)은 요약에 싣지 않는다. 실린 값도 발송 직전에 공통 공개 검사를 다시 지난다.
      return { content: readSummary(result), services: result.status === 'unregistered' ? [] : [result.service] };
    } catch (error) {
      if (error instanceof Denied) return { unanswered: 'refused' };
      if (error instanceof PolicyUnavailable) return { unanswered: 'policy_unavailable' };
      throw error;
    }
  }
}
