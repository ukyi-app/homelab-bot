// "잊어 줘"를 받는 쪽: 답장이 가리킨 관리자의 말을 찾아 적고(front-forgets.ts), 적은 직후와 다 끝난 뒤에 한 번씩 답한다.
// 스위치(FRONT_FORGET)가 켜졌을 때만 조립한다(main.ts). 원문을 지우고 끝을 판정하는 것은 front-forget-runner.ts다.
// 글은 모두 고정 문구다. 잊을 말의 내용이나 글 ID는 글, 기록, 지표에 싣지 않는다.
import type { Clock, EventInput, Scope } from './contracts.js';
import type { Database } from './database.js';
import { closeAsk } from './front-erase-asks.js';
import type { PressedAsk } from './front-erase-asks.js';
import { countOpenRequests, forgetTarget, forgottenInput, recordForget } from './front-forgets.js';
import type { ForgetTarget, ForgetWritten } from './front-forgets.js';
import { handledSql, inputScope } from './front-input-jobs.js';
import { rememberedPull } from './front-remember.js';
import type { Log } from './log.js';
import { FORGET_DONE_KEY } from './store.js';
import type { Store } from './store.js';

const HOW = '잊을 말에 답장으로, 저를 멘션하고 `잊어 줘`라고 써 주세요.';
export const FORGET_TEXT = Object.freeze({
  recorded: '지금부터 안 써요. 사본을 지우는 중이에요. 다 지우면 다시 알려 드릴게요.',
  done: '이 봇이 보관하던 원문과 사본은 다 지웠어요. Discord에 남은 글, GitHub에 올린 PR과 리뷰, 모델 회사 쪽에 보관된 기록은 이 봇이 지울 수 없어요.',
  unpicked: `어느 말을 잊을지 몰라서 아무것도 바꾸지 않았어요. ${HOW}`,
  ours: `답장하신 글은 제가 쓴 글이라 아무것도 바꾸지 않았어요. 제 답이나 경보 글이 아니라, 직접 쓰신 말을 골라 주세요. ${HOW}`,
  none: `답장하신 글은 이 대화에서 제가 받은 말이 아니라서 잊을 것을 찾지 못했어요. 바꾼 것은 없어요. ${HOW}`,
  already: '이미 잊은 말이에요. 앞으로도 쓰지 않아요.',
  failed: '지금은 적지 못했어요. 아직 잊은 것이 아니에요. 잠시 뒤 다시 말해 주세요.',
} satisfies Record<Exclude<ForgetTarget['kind'], 'input'> | ForgetWritten['kind'] | 'done' | 'unpicked' | 'failed', string>);
// 사본이 든 뒤의 말도 통째로 지워지고 되돌릴 수 없으므로 수를 말한다.
export const recordedText = (copies: number): string => copies ? `${FORGET_TEXT.recorded} 이 말의 사본이 든 다른 말 ${copies}개도 함께 잊어요.` : FORGET_TEXT.recorded;
// "기억해 둬"로 올린 말. 이 봇에는 지울 것이 없고 GitHub의 일은 관리자가 한다. PR이 지금 열려 있는지는 묻지 않고 두 경우를 다 말한다.
const DROP_FILE = '그 파일을 지우는 PR을 병합하고, 그다음 새 대화에서 확인해 주세요. GitHub의 기록에는 계속 남아요.';
export const rememberedText = (pull: number | null): string => pull === null ? `이 말은 지식 저장소에 병합된 글이에요. ${DROP_FILE}`
  : `이 말은 지식 저장소의 PR #${pull}에 있어요. 아직 병합하지 않았으면 PR #${pull}을 닫아 주세요. 병합했으면 ${DROP_FILE}`;

export const FORGET_ATTEMPTS = 3;
export const FORGET_RETRY_MS = 500;
// 풀과 잠금의 기다림, 조회, 다시 하기를 모두 합친 시한. 넘기면 적지 못했다고 답한다. 종료가 이 일을 기다리므로 전체 종료 기한(main.ts의 stopTimeoutMs)보다 짧아야 한다.
export const FORGET_DEADLINE_MS = 8_000;

// 같은 글에 다른 처리가 먼저 답했다. 그 답이 "적지 못했다"일 수 있으므로 이번에 적은 것은 되돌린다.
class AnswerTaken extends Error {}
// 누른 확인 글이 지금 그대로가 아니다. grown: 보여 준 것보다 많이 지워진다. moved: 이미 끝났거나 다시 그린 확인이다. 적은 것은 모두 되돌린다.
class AskChanged extends Error {
  constructor(readonly how: 'grown' | 'moved') { super(how); }
}

// repeated: 이미 다룬 글이 다시 왔다. 적지도 답하지도 않았다. remembered: "기억해 둬"로 올린 말이라 PR을 알려 주었고 적은 것은 없다.
export type ForgetHeard = Exclude<keyof typeof FORGET_TEXT, 'done'> | 'repeated' | 'remembered';
export interface ForgetIntakePorts {
  readonly db: Pick<Database, 'query' | 'transaction'>;
  readonly store: Pick<Store, 'enqueue'>;
  readonly now: Clock;
  readonly log: Log;
  // 새로 적은 것이 있으니 감독에 알리기와 지우기를 서두르라는 신호. 기다리지 않는다.
  readonly kick: () => void;
  readonly pause: (ms: number) => Promise<unknown>;
  // 그 채널에서 먼저 시작한 접수가 끝날 때까지 기다린다(front-olive-desk.ts). 누름만 부른다: 누름은 이벤트 차례 밖에서 돌아 먼저 온 말의 접수를 앞지를 수 있다.
  readonly settled?: (channel: string) => Promise<void>;
  // 마지막 답을 발송함에 적지 못한 채 끝났다. 부른 쪽은 이 일을 기다리지 않아 여기로만 안다.
  readonly dropped: (messageId: string, error: unknown) => void;
}

export class FrontForgetIntake {
  // 아직 세지 못했으면 null이고 지표를 내지 않는다. 0으로 내면 남은 것이 없다는 뜻이 된다.
  #open: number | null = null;
  #wakes = 0;
  readonly #pending = new Set<{ channel: string; done: Promise<unknown> }>();

  constructor(private readonly ports: ForgetIntakePorts) {}

  // 요청 글 전체가 "잊어 줘"인 글 하나. 권한과 대화 범위, 부름은 말 입구(front-intake.ts)가 먼저 본다. 부른 쪽은 기다리지 않아도 된다: 거절되지 않고, 종료는 idle로 기다린다.
  receive(input: EventInput, revision: string): Promise<ForgetHeard> {
    return this.#track(input.scope.channel, this.#receive(input, revision));
  }
  // 확인 글의 "지워줘" 하나. 보여 준 것 안에서만 지우고, 확인의 끝과 답을 잊기와 한 트랜잭션에 적는다. 부르는 쪽이 누른 사람과 글과 한 시간을 먼저 본다(front-erase-asks.ts).
  // 다시 하지 않는다: 던지면 아무것도 적히지 않았거나 응답만 잃은 것이라, 관리자가 다시 누르면 지금 상태가 보인다.
  press(ask: PressedAsk, now: number): Promise<'erased' | 'already' | 'grown' | 'moved'> {
    return this.#track(ask.input.channelId, this.#press(ask, now));
  }
  #track<T>(channel: string, done: Promise<T>): Promise<T> {
    const entry = { channel, done };
    this.#pending.add(entry);
    return done.finally(() => { this.#pending.delete(entry); });
  }
  // 그 채널에서 적는 중인 잊기가 있는가. 그동안 온 말에 앞말을 붙이면 잊는 말의 사본이 되어 새 말까지 잊힌다.
  busy(channel: string): boolean { return [...this.#pending].some(entry => entry.channel === channel); }
  async idle(): Promise<void> { await Promise.allSettled([...this.#pending].map(entry => entry.done)); }

  async #press(ask: PressedAsk, now: number): Promise<'erased' | 'already' | 'grown' | 'moved'> {
    const { input, messageId } = ask;
    let end: 'erased' | 'already' = 'already';
    try {
      // 먼저 온 말이 행이 되어야 그 말까지 세어 다시 물을 수 있다. 기다리는 동안 시작한 접수는 busy라 앞말을 붙이지 않는다. 시한이 지나면 아래 트랜잭션이 적지 않는다.
      await this.ports.settled?.(input.channelId);
      const { recorded } = await recordForget(this.ports.db, { inputJobId: ask.targetJobId, requestMessageId: messageId }, now, async (tx, written) => {
        if (written.inputJobIds.some(id => !ask.shownIds.includes(id))) throw new AskChanged('grown');
        end = written.kind === 'recorded' ? 'erased' : 'already';
        if (!await closeAsk(tx, ask.cardJobId, end, now, ask.seq)) throw new AskChanged('moved');
        // 끝 알림은 이 키의 글이 나간 뒤에만 나간다(finished). 게시자가 보내기 직전에 지금 정책의 판으로 덮어쓴다.
        if (end === 'erased') await this.#enqueue(messageId, input.actorId, inputScope(input), 'at-send', recordedText(written.copies), tx);
      }, ask.deadline);
      if (recorded) this.#wake();
    } catch (error) {
      if (error instanceof AskChanged) return error.how;
      // 응답만 잃고 커밋됐을 수 있다.
      this.#wake();
      throw error;
    }
    return end;
  }

  async #receive(input: EventInput, revision: string): Promise<ForgetHeard> {
    const run = { late: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cut = new Promise<'failed'>(resolve => { timer = setTimeout(() => { run.late = true; resolve('failed'); }, FORGET_DEADLINE_MS); });
    const heard = await Promise.race([this.#attempts(input, revision, run), cut]);
    clearTimeout(timer);
    if (heard !== 'failed') return heard;
    // 커밋됐는데 응답만 잃었으면 같은 키의 답이 이미 있어 이 글은 들어가지 않는다. 시한을 넘긴 시도가 이 답보다 늦게 적으면 그쪽이 되돌아간다(AnswerTaken).
    try { await this.#say(input, revision, FORGET_TEXT.failed); }
    catch (error) {
      this.ports.log('front_forget_answer_failed', { error: error instanceof Error ? error.name : 'unknown' });
      this.ports.dropped(input.id, error);
    }
    // 응답만 잃고 커밋된 것이 있을 수 있다.
    this.#wake();
    return 'failed';
  }

  async #attempts(input: EventInput, revision: string, run: { late: boolean }): Promise<ForgetHeard> {
    for (let attempt = 1; attempt <= FORGET_ATTEMPTS && !run.late; attempt++) {
      try { return await this.#hear(input, revision); }
      catch (error) {
        if (error instanceof AnswerTaken) { this.#wake(); return 'repeated'; }
        this.ports.log('front_forget_record_failed', { attempt, error: error instanceof Error ? error.name : 'unknown' });
      }
      if (attempt < FORGET_ATTEMPTS) await this.ports.pause(FORGET_RETRY_MS);
    }
    return 'failed';
  }

  async #hear(input: EventInput, revision: string): Promise<ForgetHeard> {
    const { db, now } = this.ports;
    // 다시 온 글이다. 앞에서 보통 부탁으로 접수한 글도 다시 가르지 않는다.
    if ((await db.query(`SELECT 1 WHERE ${handledSql('$1')}`, [input.id])).rows.length) { this.#wake(); return 'repeated'; }
    const target = input.replyTo !== undefined ? { kind: 'ours' as const } : input.replyToMessage === undefined ? { kind: 'unpicked' as const }
      : await forgetTarget(db, { channelId: input.scope.channel, actorId: input.actor, messageId: input.replyToMessage });
    // "기억해 둬"로 올린 말은 입력 행이 없어 받은 적 없는 말이 된다. 표식은 그때만 읽는다: 이 조회가 느려도 보통 말의 잊기는 늦지 않는다.
    // 기억 스위치를 끈 뒤에도 표식은 남으므로 스위치를 보지 않는다.
    const remembered = target.kind === 'none' && input.replyToMessage !== undefined ? await rememberedPull(db, input.replyToMessage) : undefined;
    if (remembered) { await this.#say(input, revision, rememberedText(remembered.pull)); return 'remembered'; }
    if (target.kind !== 'input') { await this.#say(input, revision, FORGET_TEXT[target.kind]); return target.kind; }
    let kind: ForgetWritten['kind'] = 'already';
    const { recorded } = await recordForget(db, { inputJobId: target.input.jobId, requestMessageId: input.id }, now(), async (tx, written) => {
      kind = written.kind;
      if (!await this.#say(input, revision, kind === 'recorded' ? recordedText(written.copies) : FORGET_TEXT[kind], tx)) throw new AnswerTaken();
    });
    if (recorded) this.#wake();
    return kind;
  }

  // 앞서 센 수는 새로 적은 부탁을 모른다. 다시 셀 때까지 지표를 내지 않는다.
  #wake(): void {
    this.#wakes++;
    this.#open = null;
    this.ports.kick();
  }

  #say(input: EventInput, revision: string, content: string, tx?: Database): Promise<boolean> {
    return this.#enqueue(input.id, input.actor, input.scope, revision, content, tx);
  }
  #enqueue(messageId: string, actor: string, scope: Scope, revision: string, content: string, tx?: Database): Promise<boolean> {
    return this.ports.store.enqueue({ key: `front:${messageId}`, actor, scope, revision,
      payload: { kind: 'message', channel: scope.channel, content, classification: 'safe_summary', replyTo: messageId } }, tx);
  }

  // 실행기가 부탁 하나의 끝을 적는 트랜잭션에서 부른다(ForgetPorts.finished). 앞의 답이 늦으면 그 뒤에 나가고, 끝내 나가지 못했으면 나가지 않는다(store.ts의 dispatchDelivery).
  async finished(tx: Database, requestMessageId: string): Promise<void> {
    const input = await forgottenInput(tx, requestMessageId);
    // 게시자가 보내기 직전에 지금 정책으로 다시 인가하고 판을 덮어쓴다.
    await this.ports.store.enqueue({ key: FORGET_DONE_KEY + requestMessageId, actor: input.actorId, scope: inputScope(input), revision: 'at-send',
      payload: { kind: 'message', channel: input.channelId, content: FORGET_TEXT.done, classification: 'safe_summary', replyTo: requestMessageId, after: `front:${requestMessageId}` } }, tx);
  }

  async measure(): Promise<void> {
    const wakes = this.#wakes;
    const open = await countOpenRequests(this.ports.db);
    // 세는 사이에 적은 부탁이 있으면 이 수는 이미 낡았다. 그 부탁이 깨운 다음 바퀴가 다시 센다.
    if (wakes === this.#wakes) this.#open = open;
  }
  metrics(): string { return this.#open === null ? '' : `homelab_bot_front_forget_pending ${this.#open}\n`; }
}
