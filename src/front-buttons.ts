// 의견 버튼과 지우기 확인 버튼의 바탕: 받는 버튼의 표, 누름의 꼴, 누름을 처리하는 쪽의 자리.
// 누름으로 받는 버튼은 이 표뿐이다. 옛 버튼(discord-protocol.ts의 BUTTONS)은 게시자가 보낼 때만 쓰이고 누르면 거절한다.
import { Denied } from './contracts.js';
import type { ButtonRow } from './discord.js';
import { inputScope } from './front-input-jobs.js';
import type { InputJob } from './front-input-jobs.js';
import type { Policy, PolicyGate } from './policy.js';
import type { OutboxButton } from './store.js';

export const FRONT_BUTTONS = Object.freeze({
  good:  { name: 'olive-good',  label: '도움됐어',   style: 'secondary', needs: 'feedback' },
  bad:   { name: 'olive-bad',   label: '아쉬웠어',   style: 'secondary', needs: 'feedback' },
  erase: { name: 'olive-erase', label: '지워줘',     style: 'primary',   needs: 'erase' },
  keep:  { name: 'olive-keep',  label: '그냥 둘래',  style: 'secondary', needs: 'erase' },
} as const);
// 의견의 대상은 출력 작업 UUID, 지우기의 대상은 `<카드 작업 UUID>.<seq>`다. 글, 사람, 채널은 싣지 않고 DB에서 읽는다.
// seq는 확인 글을 그린 회차다. 없으면 수가 늘어 다시 그린 뒤에 앞 회차의 누름이 관리자가 보지 못한 수로 지운다.
export type FrontButton =
  | { kind: 'good' | 'bad'; jobId: string }
  | { kind: 'erase' | 'keep'; jobId: string; seq: number };   // seq는 1 이상 99 이하
export interface FrontButtonSwitches { readonly feedback: boolean; readonly erase: boolean }
const KINDS = Object.keys(FRONT_BUTTONS) as (keyof typeof FRONT_BUTTONS)[];
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const TARGET = { feedback: new RegExp(`^(${UUID})$`), erase: new RegExp(`^(${UUID})\\.([1-9][0-9]?)$`) };
export function parseFrontButton(customId: string, on: FrontButtonSwitches): FrontButton | undefined {
  const [name, target = '', ...rest] = customId.split(':');
  const kind = KINDS.find(key => FRONT_BUTTONS[key].name === name);
  if (!kind || rest.length || !on[FRONT_BUTTONS[kind].needs]) return undefined;
  const found = TARGET[FRONT_BUTTONS[kind].needs].exec(target);
  if (!found) return undefined;
  return kind === 'good' || kind === 'bad' ? { kind, jobId: found[1]! } : { kind, jobId: found[1]!, seq: Number(found[2]) };
}
// 스위치와 상관없이 이 표의 버튼인가.
export const isFrontButton = (customId: string): boolean => parseFrontButton(customId, { feedback: true, erase: true }) !== undefined;
export function outboxButton(button: FrontButton): OutboxButton {
  const { name, label, style } = FRONT_BUTTONS[button.kind];
  return { id: `${name}:${button.jobId}${'seq' in button ? `.${button.seq}` : ''}`, label, style };
}
export const buttonRow = (buttons: readonly OutboxButton[]): ButtonRow => ({ type: 1, components: buttons.map(button => ({ type: 2,
  style: button.style === 'primary' ? 1 : 2, label: button.label, custom_id: button.id })) });
// 의견을 받은 자리에 남기는 눌리지 않는 버튼. 이름이 표에 없어 눌림이 오더라도 거절한다.
export const THANKS_ROW: ButtonRow = { type: 1, components: [{ type: 2, style: 2, label: '고마워요', custom_id: 'olive-done', disabled: true }] };

// token은 응답 한 번에만 쓴다. 로그, 오류 글, DB에 넣지 않는다.
export interface ButtonPress { id: string; token: string; actorId: string; channelId: string; guildId: string | null;
  messageId: string; button: FrontButton; receivedAt: number }
// unanswered는 이 그림을 누름의 응답으로 내지 못했을 때 한 번 부른다. 다시 누를 까닭이 없는 끝난 모습에만 둔다.
export type Drawn = { unanswered?: () => Promise<void> } & (
  | { kind: 'buttons'; rows: ButtonRow[] }                  // 본문을 두고 버튼 줄만
  | { kind: 'message'; content: string; rows: ButtonRow[] }); // 확인 글처럼 본문도
export interface ButtonPort { press(press: ButtonPress): Promise<Drawn>; idle(): Promise<void> } // 맞지 않으면 Denied를 던진다
// 받은 때부터 응답을 보낼 수 있는 시간. Discord는 3초 안의 첫 응답만 받는다.
export const PRESS_ANSWER_MS = 2_500;

// 누름을 처리했지만 응답이 닿지 않았다. 결과는 DB에 있다. reason은 고정 낱말이고, 원래 오류는 경로에 토큰이 든 요청에서 나와 싣지 않는다.
export class PressUnanswered extends Error {
  constructor(readonly reason: string) { super('press_unanswered'); this.name = 'PressUnanswered'; }
}

export interface FrontButtonPorts { readonly feedback?: ButtonPort; readonly erase?: ButtonPort }
// 누름을 그 버튼의 쪽으로 나눈다. 쪽이 없는 버튼은 꺼진 것이다.
export class FrontButtons implements ButtonPort {
  readonly on: FrontButtonSwitches;
  constructor(private readonly ports: FrontButtonPorts) {
    this.on = Object.freeze({ feedback: ports.feedback !== undefined, erase: ports.erase !== undefined });
  }
  async press(press: ButtonPress): Promise<Drawn> {
    const port = this.ports[FRONT_BUTTONS[press.button.kind].needs];
    if (!port) throw new Denied();
    return port.press(press);
  }
  async idle(): Promise<void> { await Promise.all([this.ports.feedback?.idle(), this.ports.erase?.idle()]); }
}

// 누름이 그 입력의 사람·채널·서버에서, 그 버튼을 단 글(messageId)에서 왔는가. Discord에 묻지 않고 DB의 행으로 본다. 하나라도 다르면 Denied다.
export async function authorizePress(gate: Pick<PolicyGate, 'authorize'>, press: ButtonPress, input: InputJob | null | undefined, messageId: string | null | undefined): Promise<Policy> {
  if (!input || !messageId || press.messageId !== messageId || press.actorId !== input.actorId || press.channelId !== input.channelId
    || press.guildId !== input.guildId) throw new Denied();
  return gate.authorize(press.actorId, inputScope(input));
}
