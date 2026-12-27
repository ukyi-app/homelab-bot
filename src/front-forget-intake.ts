// "잊어 줘"를 받는 쪽: 답장이 가리킨 관리자의 말을 찾아 적고(front-forgets.ts), 적은 직후와 다 끝난 뒤에 한 번씩 답한다.
// 스위치(FRONT_FORGET)가 켜졌을 때만 조립한다(main.ts). 원문을 지우고 끝을 판정하는 것은 front-forget-runner.ts다.
// 글은 모두 고정 문구다. 잊을 말의 내용이나 글 ID는 글, 기록, 지표에 싣지 않는다.
import type { Clock, EventInput } from './contracts.js';
import type { Database } from './database.js';
import { countOpenRequests, forgetTarget, forgottenInput, recordForget } from './front-forgets.js';
import type { ForgetTarget } from './front-forgets.js';
import { handledSql, inputScope } from './front-input-jobs.js';
import type { Log } from './log.js';
import type { Store } from './store.js';

const HOW = '잊을 말에 답장으로, 저를 멘션하고 `잊어 줘`라고 써 주세요.';
export const FORGET_TEXT = Object.freeze({
  recorded: '지금부터 안 써요. 사본을 지우는 중이에요. 다 지우면 다시 알려 드릴게요.',
  done: '보관하던 원문과 사본을 다 지웠어요. Discord에 남은 글, GitHub에 올린 PR과 리뷰, 모델 회사 쪽에 보관된 기록은 제가 지울 수 없어요.',
  unpicked: `어느 말을 잊을지 몰라서 아무것도 바꾸지 않았어요. ${HOW}`,
  ours: `답장하신 글은 제가 쓴 글이라 아무것도 바꾸지 않았어요. 제 답이나 경보 글이 아니라, 직접 쓰신 말을 골라 주세요. ${HOW}`,
  none: `답장하신 글은 이 대화에서 제가 받은 말이 아니라서 잊을 것을 찾지 못했어요. 바꾼 것은 없어요. ${HOW}`,
  already: '이미 잊은 말이에요. 새로 바꾼 것은 없고, 앞으로도 쓰지 않아요.',
  expired: '보관 기한 7일이 지난 말이에요. 원문은 기한이 되면 저절로 지워져서 새로 잊을 것이 없어요.',
  failed: '지금은 적지 못했어요. 아직 잊은 것이 아니에요. 잠시 뒤 다시 말해 주세요.',
} satisfies Record<Exclude<ForgetTarget['kind'], 'input'> | 'recorded' | 'done' | 'unpicked' | 'failed', string>);
// 사본이 든 뒤의 말도 통째로 지워지고 되돌릴 수 없으므로 수를 말한다.
export const recordedText = (copies: number): string => copies ? `${FORGET_TEXT.recorded} 이 말의 사본이 든 다른 말 ${copies}개도 함께 잊어요.` : FORGET_TEXT.recorded;

// 한 번에 길어야 FORGET_HOLD_MS가 걸린다. Gateway 이벤트 차례 안이라 뒤의 말이 그동안 기다리므로, 다 합쳐도 종료가 현관을 기다리는 시간(main.ts의 FRONT_STOP_WAIT_MS)보다 짧게 둔다.
export const FORGET_ATTEMPTS = 3;
export const FORGET_RETRY_MS = 500;

// 끝 알림의 키 머리. 뒤에 "잊어 줘" 글의 ID가 붙는다.
const DONE_KEY = 'front-forget-done:';

// repeated: 이미 다룬 글이 다시 왔다. 적지도 답하지도 않았다.
export type ForgetHeard = Exclude<keyof typeof FORGET_TEXT, 'done'> | 'repeated';
export interface ForgetIntakePorts {
  readonly db: Pick<Database, 'query' | 'transaction'>;
  readonly store: Pick<Store, 'enqueue'>;
  readonly now: Clock;
  readonly log: Log;
  // 새로 적은 것이 있으니 감독에 알리기와 지우기를 서두르라는 신호. 기다리지 않는다.
  readonly kick: () => void;
  readonly pause: (ms: number) => Promise<unknown>;
}

export class FrontForgetIntake {
  // 아직 세지 못했으면 null이고 지표를 내지 않는다. 0으로 내면 남은 것이 없다는 뜻이 된다.
  #open: number | null = null;

  constructor(private readonly ports: ForgetIntakePorts) {}

  // 요청 글 전체가 "잊어 줘"인 글 하나. 권한과 대화 범위, 부름은 말 입구(front-intake.ts)가 먼저 본다.
  // 적지 못하면 정해진 수만큼 다시 하고, 끝내 안 되면 적지 못했다고 답한다. 그 답도 넣지 못하면 던진다.
  async receive(input: EventInput, revision: string): Promise<ForgetHeard> {
    const { log } = this.ports;
    for (let attempt = 1; attempt <= FORGET_ATTEMPTS; attempt++) {
      try { return await this.#hear(input, revision); }
      catch (error) { log('front_forget_record_failed', { attempt, error: error instanceof Error ? error.name : 'unknown' }); }
      if (attempt < FORGET_ATTEMPTS) await this.ports.pause(FORGET_RETRY_MS);
    }
    // 커밋됐는데 응답만 잃었다면 같은 키의 답이 이미 있어 이 글은 들어가지 않는다.
    await this.#say(input, revision, FORGET_TEXT.failed);
    return 'failed';
  }

  async #hear(input: EventInput, revision: string): Promise<ForgetHeard> {
    const { db, now, kick } = this.ports;
    // 다시 온 글이다. 앞에서 보통 부탁으로 접수한 글도 다시 가르지 않는다.
    if ((await db.query(`SELECT 1 WHERE ${handledSql('$1')}`, [input.id])).rows.length) { kick(); return 'repeated'; }
    const target = input.replyTo !== undefined ? { kind: 'ours' as const } : input.replyToMessage === undefined ? { kind: 'unpicked' as const }
      : await forgetTarget(db, { channelId: input.scope.channel, actorId: input.actor, messageId: input.replyToMessage }, now());
    if (target.kind !== 'input') { await this.#say(input, revision, FORGET_TEXT[target.kind]); return target.kind; }
    const { recorded } = await recordForget(db, { inputJobId: target.input.jobId, requestMessageId: input.id }, now(),
      (tx, written) => this.#say(input, revision, written.recorded ? recordedText(written.copies) : FORGET_TEXT.already, tx));
    kick();
    return recorded ? 'recorded' : 'already';
  }

  async #say(input: EventInput, revision: string, content: string, tx?: Database): Promise<void> {
    await this.ports.store.enqueue({ key: `front:${input.id}`, actor: input.actor, scope: input.scope, revision,
      payload: { kind: 'message', channel: input.scope.channel, content, classification: 'safe_summary', replyTo: input.id } }, tx);
  }

  // 실행기가 부탁 하나의 끝을 적는 트랜잭션에서 부른다(ForgetPorts.finished). 앞의 답이 나가지 못했거나 늦어도 그 뒤에만 나간다.
  async finished(tx: Database, requestMessageId: string): Promise<void> {
    const input = await forgottenInput(tx, requestMessageId);
    // 게시자가 보내기 직전에 지금 정책으로 다시 인가하고 판을 덮어쓴다.
    await this.ports.store.enqueue({ key: DONE_KEY + requestMessageId, actor: input.actorId, scope: inputScope(input), revision: 'at-send',
      payload: { kind: 'message', channel: input.channelId, content: FORGET_TEXT.done, classification: 'safe_summary', replyTo: requestMessageId, after: `front:${requestMessageId}` } }, tx);
  }

  async measure(): Promise<void> { this.#open = await countOpenRequests(this.ports.db); }
  metrics(): string { return this.#open === null ? '' : `homelab_bot_front_forget_pending ${this.#open}\n`; }
}
