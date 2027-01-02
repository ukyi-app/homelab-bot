// 지우기 확인: 올리브가 부탁하면 지울 말을 골라 확인 글을 넣고(front-replies.ts가 부른다), 그 글의 버튼 누름과 한 시간의 끝을 다룬다.
// 스위치(FRONT_ERASE_ASK)를 켰을 때만 조립한다(main.ts). 올리브는 지우기라는 것만 말하고 지울 말은 여기서 고른다: 올리브가 잘못 고르면 관리자가 가리키지 않은 말이 되돌릴 수 없게 지워진다.
// 잊기를 적는 것은 front-forget-intake.ts다. front_erase_asks의 상태를 바꾸는 문장은 모두 이 파일에 둔다.
import { Denied, DiscordRejected } from './contracts.js';
import type { Clock } from './contracts.js';
import type { Database, TransactionDeadline } from './database.js';
import type { DiscordPublisher } from './discord.js';
import { authorizePress, buttonRow, outboxButton, PRESS_ANSWER_MS } from './front-buttons.js';
import type { ButtonPort, ButtonPress, Drawn } from './front-buttons.js';
import type { FrontForgetIntake } from './front-forget-intake.js';
import { forgetTarget, reachedInputs } from './front-forgets.js';
import { postedAt } from './front-history.js';
import { forgottenSql, inputById, inputScope, inputWithdrawn } from './front-input-jobs.js';
import type { InputJob } from './front-input-jobs.js';
import type { ErasePlan } from './front-replies.js';
import { errorInfo } from './log.js';
import type { Log } from './log.js';
import { ERASE_CONFIRM_DIGEST } from './olive-control-outputs.js';
import type { ApprovalCardRequest } from './olive-control-outputs.js';
import type { PolicyGate } from './policy.js';
import { ERASE_ASK_KEY } from './store.js';
import type { Store } from './store.js';

const together = (n: number) => n ? `이 말의 사본이 든 다른 말 ${n}개와 진단 메모` : '이 말로 남긴 진단 메모';
export const eraseAskText = (n: number, o: { learns: boolean; grown?: boolean }) =>
  (o.grown ? '그사이 함께 지워질 말이 늘어서 다시 여쭤요. ' : '')
  + `이 말을 지울까요? ${together(n)}도 지워지고, 되돌릴 수 없어요.`
  + (o.learns ? ' 여기서 배운 문장도 지워지고, 바로잡은 말이었다면 옛 글을 다시 쓰게 돼요.' : '');
export const ERASE_CLOSED = Object.freeze({ erased: '이 말을 지우기로 했어요.', kept: '그대로 뒀어요.',
  expired: '시간이 지나 그대로 뒀어요.', already: '이미 잊은 말이에요.' });
export type EraseEnd = keyof typeof ERASE_CLOSED;

// 확인 글이 나간 때부터 누를 수 있는 시간. 수가 늘어 다시 그려도 늘지 않는다.
export const ERASE_ASK_MS = 3_600_000;
// 나가지 못했거나 고칠 권한이 없어진 확인 글의 행을 닫을 때까지의 시간.
export const ERASE_UNSENT_MS = 2 * 3_600_000;

// shownIds는 관리자에게 마지막으로 보여 준 회차에서 함께 지워질 입력이고 대상도 든다. messageId는 확인 글의 ID이며 아직 나가지 않았으면 null이다.
export interface EraseAsk { cardJobId: string; inputJobId: string; targetJobId: string; shownIds: readonly string[]; seq: number; state: 'waiting' | EraseEnd; createdAt: number; messageId: string | null }
// 누른 확인 글. input은 지워 달라고 한 말이다.
export interface PressedAsk extends EraseAsk { messageId: string; input: InputJob; deadline: TransactionDeadline }

type Db = Pick<Database, 'query'>;
const ASKS = 'SELECT a.card_job_id AS "cardJobId", a.input_job_id AS "inputJobId", a.target_job_id AS "targetJobId", a.shown_ids AS "shownIds", a.seq, a.state,'
  + ' a.created_at::text AS "createdAt", o.external_id AS "messageId" FROM front_erase_asks a LEFT JOIN outbox o ON o.idempotency_key = $1::text || a.card_job_id';
async function readAsks(db: Db, where: string, param: unknown): Promise<EraseAsk[]> {
  return (await db.query<Omit<EraseAsk, 'createdAt'> & { createdAt: string }>(`${ASKS} WHERE ${where} ORDER BY a.created_at, a.card_job_id`, [ERASE_ASK_KEY, param])).rows
    .map(row => ({ ...row, createdAt: Number(row.createdAt) }));
}
// 기다리는 확인을 끝낸다. 이미 끝났거나, seq를 주었는데 그 회차가 아니면 바꾸지 않고 false다.
export async function closeAsk(db: Db, cardJobId: string, end: EraseEnd, now: number, seq?: number): Promise<boolean> {
  return (await db.query(`UPDATE front_erase_asks SET state = $2, closed_at = $3 WHERE card_job_id = $1 AND state = 'waiting'${seq === undefined ? '' : ' AND seq = $4'} RETURNING card_job_id`,
    [cardJobId, end, now, ...(seq === undefined ? [] : [seq])])).rows.length === 1;
}
// 지금 지우면 새로 적힐 입력. 대상은 그사이 잊혔어도 넣는다: 남은 사본을 지우는 물음이 된다.
const shownOf = (reached: Awaited<ReturnType<typeof reachedInputs>>, targetJobId: string): string[] =>
  reached.filter(row => !row.marked || row.inputJobId === targetJobId).map(row => row.inputJobId);
const copiesOf = (ask: Pick<EraseAsk, 'shownIds' | 'targetJobId'>): number => ask.shownIds.filter(id => id !== ask.targetJobId).length;
const buttonsOf = (jobId: string, seq: number) => [outboxButton({ kind: 'erase', jobId, seq }), outboxButton({ kind: 'keep', jobId, seq })];
const refused = (refusal: 'out_of_scope' | 'erase_target'): ErasePlan => ({ kind: 'refused', refusal });

export interface EraseAskPorts {
  readonly db: Pick<Database, 'query' | 'transaction'>;
  readonly store: Pick<Store, 'enqueue'>;
  readonly gate: Pick<PolicyGate, 'authorize'>;
  readonly now: Clock;
  readonly log: Log;
  // 배우기(FRONT_LEARN)를 켰는가.
  readonly learns: boolean;
  // 출력 장부가 이 객체를 먼저 받으므로 잊기는 누를 때 찾는다.
  readonly forgets: () => Pick<FrontForgetIntake, 'press'> | undefined;
  // Discord에 붙기 전에는 던진다.
  readonly edit: DiscordPublisher['edit'];
}

export class FrontEraseAsks implements ButtonPort {
  readonly #pending = new Set<Promise<unknown>>();
  constructor(private readonly ports: EraseAskPorts) {}

  // ---- 확인 글 넣기. 둘 다 카드를 받는 트랜잭션 안에서 불린다.

  // 지울 말을 고른다. 쓰지 않는다: 출력 행은 적은 뒤 바꿀 수 없어, 부른 쪽이 이 결과를 보고 행을 넣는다.
  // 접수 확정을 아직 모르는 부탁은 받는다. 접수 답을 놓친 사이에 카드가 먼저 올 수 있다(front-replies.ts의 답 글과 같다).
  async plan(tx: Db, body: ApprovalCardRequest): Promise<ErasePlan> {
    if (body.candidate_digest !== ERASE_CONFIRM_DIGEST) return refused('out_of_scope');
    const input = await inputById(tx, body.input_job_id);
    if (input === null) throw new Error('input_row_malformed');
    if (!input || input.source !== 'admin' || (input.outcome !== null && input.outcome !== 'queued') || await inputWithdrawn(tx, input.jobId)) return refused('erase_target');
    if ((await tx.query('SELECT 1 FROM front_erase_asks WHERE input_job_id = $1', [input.jobId])).rows.length) return { kind: 'repeat' };
    const target = await this.#target(tx, input);
    if (!target) return refused('erase_target');
    const reached = await reachedInputs(tx, target.jobId);
    if (reached.some(row => row.inputJobId === target.jobId && row.marked)) return refused('erase_target');
    return { kind: 'ask', input, target, shownIds: shownOf(reached, target.jobId) };
  }
  // 답장이면 가리킨 말, 아니면 같은 대화에서 바로 앞에 쓴 말. 어느 쪽인지 모르면 고르지 않는다.
  async #target(tx: Db, input: InputJob): Promise<InputJob | undefined> {
    const replied = (await tx.query<{ id: string | null }>('SELECT reply_to_message_id AS id FROM front_input_jobs WHERE job_id = $1', [input.jobId])).rows[0]?.id ?? null;
    if (replied === null) return undefined;
    if (replied !== 'none') {
      const found = await forgetTarget(tx, { channelId: input.channelId, actorId: input.actorId, messageId: replied });
      return found.kind === 'input' ? found.input : undefined;
    }
    const last = (await tx.query<{ id: string }>("SELECT i.job_id AS id FROM front_input_jobs i WHERE i.channel_id = $1 AND i.actor_id = $2 AND i.source = 'admin' AND i.created_at < $3"
      + ` AND NOT ${forgottenSql('i.job_id')} ORDER BY i.created_at DESC, i.job_id DESC LIMIT 1`, [input.channelId, input.actorId, input.createdAt])).rows[0];
    const target = last && await inputById(tx, last.id);
    if (target === null) throw new Error('input_row_malformed');
    return target;
  }
  async write(tx: Database, cardJobId: string, plan: ErasePlan & { kind: 'ask' }): Promise<void> {
    const { input, target, shownIds } = plan;
    await tx.query('INSERT INTO front_erase_asks(card_job_id, input_job_id, target_job_id, shown_ids, created_at) VALUES ($1, $2, $3, $4, $5)',
      [cardJobId, input.jobId, target.jobId, shownIds, this.ports.now()]);
    // 지울 말에 답장으로 단다. 바로 앞의 말이 관리자가 뜻한 말이 아닐 때 그것을 알 길이 이것뿐이다.
    await this.ports.store.enqueue({ key: ERASE_ASK_KEY + cardJobId, actor: input.actorId, scope: inputScope(input), revision: 'at-send',
      payload: { kind: 'message', channel: input.channelId, content: eraseAskText(copiesOf({ shownIds, targetJobId: target.jobId }), { learns: this.ports.learns }),
        classification: 'safe_summary', replyTo: target.messageId, buttons: buttonsOf(cardJobId, 1) } }, tx);
  }

  // ---- 누름

  press(press: ButtonPress): Promise<Drawn> {
    const done = this.#press(press);
    this.#pending.add(done);
    return done.finally(() => { this.#pending.delete(done); });
  }
  async idle(): Promise<void> { await Promise.allSettled([...this.#pending]); }

  // 지금 상태를 그려 돌려준다. 끝난 확인과 앞 회차의 "지워줘"는 아무것도 바꾸지 않고 지금 모습만 그린다.
  async #press(press: ButtonPress): Promise<Drawn> {
    const { db, gate, now } = this.ports;
    const { button } = press;
    if (button.kind !== 'erase' && button.kind !== 'keep') throw new Denied();
    const [ask] = await readAsks(db, 'a.card_job_id = $2', button.jobId);
    const input = ask && await inputById(db, ask.inputJobId);
    await authorizePress(gate, press, input, ask?.messageId);
    if (!ask?.messageId || !input) throw new Denied();
    const pressed: PressedAsk = { ...ask, messageId: ask.messageId, input, deadline: { expiresAt: press.receivedAt + PRESS_ANSWER_MS, now } };
    const close = async (end: EraseEnd) => await db.transaction(tx => closeAsk(tx, ask.cardJobId, end, now()), pressed.deadline) ? { ...ask, state: end } : undefined;
    const after = ask.state !== 'waiting' ? ask
      : press.receivedAt - postedAt(pressed.messageId) >= ERASE_ASK_MS ? await close('expired')
      : button.kind === 'keep' ? await close('kept')
      : button.seq === ask.seq ? await this.#erase(pressed) : ask;
    // 겹친 누름이 먼저 바꿨으면 그 결과를 그린다.
    return this.#draw(after ?? (await readAsks(db, 'a.card_job_id = $2', button.jobId))[0]!, pressed);
  }
  async #erase(ask: PressedAsk): Promise<EraseAsk | undefined> {
    const forgets = this.ports.forgets();
    if (!forgets) throw new Error('front_forgets_missing');
    const end = await forgets.press(ask, this.ports.now());
    if (end === 'moved') return undefined;
    if (end !== 'grown') return { ...ask, state: end };
    // 앞의 트랜잭션은 모두 되돌아갔다. 다시 세어 보여 주기만 하고, 지우는 것은 새 회차의 누름이다.
    return this.ports.db.transaction(async tx => {
      const shownIds = shownOf(await reachedInputs(tx, ask.targetJobId), ask.targetJobId);
      const redrawn = (await tx.query("UPDATE front_erase_asks SET shown_ids = $3, seq = seq + 1 WHERE card_job_id = $1 AND state = 'waiting' AND seq = $2 RETURNING card_job_id",
        [ask.cardJobId, ask.seq, shownIds])).rows.length === 1;
      return redrawn ? { ...ask, shownIds, seq: ask.seq + 1 } : undefined;
    }, ask.deadline);
  }
  #draw(ask: EraseAsk, { input, messageId }: PressedAsk): Drawn {
    if (ask.state === 'waiting') return { kind: 'message', content: eraseAskText(copiesOf(ask), { learns: this.ports.learns, grown: ask.seq > 1 }), rows: [buttonRow(buttonsOf(ask.cardJobId, ask.seq))] };
    const content = ERASE_CLOSED[ask.state];
    return { kind: 'message', content, rows: [], unanswered: () => this.#settle(input, messageId, content) };
  }
  // 끝난 글로 고치고 버튼을 없앤다.
  #settle(input: InputJob, message: string, content: string): Promise<void> {
    return this.ports.edit({ owner: input.actorId, scope: inputScope(input), message, content, rows: [] });
  }

  // ---- 누르지 않은 것

  // 잊기의 눈금마다 부른다. 던지지 않는다. 글을 고친 뒤에 행을 닫으므로 고치지 못한 글은 다음 눈금에 다시 고친다.
  async expire(): Promise<void> {
    const { db, now, log } = this.ports;
    try {
      const at = now();
      // 한 시간 직전의 누름이 아직 적는 중일 수 있다. 그 누름이 답할 시한까지 기다리지 않으면 지운 말에 "그대로 뒀어요"를 덮어쓴다.
      const over = at - ERASE_ASK_MS - PRESS_ANSWER_MS;
      for (const ask of await readAsks(db, "a.state = 'waiting' AND a.created_at <= $2", over)) {
        try { if (await this.#lapse(ask, at, over)) await closeAsk(db, ask.cardJobId, 'expired', now()); }
        catch (error) { log('front_erase_ask_expire_failed', errorInfo(error)); }
      }
    } catch (error) { log('front_erase_ask_expire_failed', errorInfo(error)); }
  }
  // 행을 닫아도 되면 true.
  async #lapse(ask: EraseAsk, at: number, over: number): Promise<boolean> {
    if (ask.messageId === null) return at - ask.createdAt >= ERASE_UNSENT_MS;
    if (postedAt(ask.messageId) > over) return false;
    const input = await inputById(this.ports.db, ask.inputJobId);
    if (!input) throw new Error('input_row_malformed');
    // 글이 지워졌거나 채널을 고칠 수 없으면 다시 해도 같다. 이 봇의 거절(Denied)은 정책이 막 바뀐 잠깐의 것일 수 있어 ERASE_UNSENT_MS까지는 다시 한다.
    try { await this.#settle(input, ask.messageId, ERASE_CLOSED.expired); }
    catch (error) { if (!(error instanceof DiscordRejected || error instanceof Denied && at - ask.createdAt >= ERASE_UNSENT_MS)) throw error; }
    return true;
  }
}
