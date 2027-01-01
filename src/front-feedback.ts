// 의견 버튼("도움됐어", "아쉬웠어"): 달 답을 고르고, 누름을 적고, "아쉬웠어" 뒤에 한 번 묻고, 그 물음에 단 답장을 알아본다.
// 스위치(FRONT_FEEDBACK)를 켰을 때만 조립한다(main.ts). front_feedback을 읽고 쓰는 곳은 이 파일이다.
// 의견은 봇 밖으로 내지 않는다: 누름은 진단이 맞았다는 근거가 아니다. "아쉬웠어" 뒤에 관리자가 쓴 답만 보통 말로 올리브에 간다.
import { Denied } from './contracts.js';
import type { Clock, EventInput } from './contracts.js';
import type { Database } from './database.js';
import { authorizePress, outboxButton, PRESS_ANSWER_MS, THANKS_ROW } from './front-buttons.js';
import type { ButtonPort, ButtonPress, Drawn } from './front-buttons.js';
import { inputById, inputScope } from './front-input-jobs.js';
import { resultReply } from './front-word-outcomes.js';
import type { PolicyGate } from './policy.js';
import { FEEDBACK_ASK_KEY, PUBLICATION_SAY_KEY } from './store.js';
import type { OutboxButton, Store } from './store.js';

export const FEEDBACK_TEXT = Object.freeze({
  thanks: THANKS_ROW.components[0]!.label,
  // 채널과 올리브가 맡지 않은 스레드에서는 부르지 않은 글을 받지 않으므로 답장으로 쓰게 한다.
  ask: '앗, 어떤 점이 아쉬웠어요? 이 글에 답장으로 편하게 말해 주세요.',
  context: '[현관 기록: 관리자가 앞의 답에 "아쉬웠어"를 눌렀고, 이 말은 어떤 점이 아쉬웠는지 물은 글에 대한 답이다]',
});
// 지표로 낼 수를 다시 세는 간격.
export const FEEDBACK_TICK_MS = 60_000;

export const feedbackButtons = (jobId: string): OutboxButton[] => [outboxButton({ kind: 'good', jobId }), outboxButton({ kind: 'bad', jobId })];

// 결과가 있는 답인가. 글만으로는 모른다: 결과 줄은 시작 글 뒤에 온 답에서만 일이 끝났다는 뜻이다.
export async function asksFeedback(db: Pick<Database, 'query'>, jobId: string, text: string): Promise<boolean> {
  return resultReply(text) && (await db.query("SELECT 1 FROM front_output_jobs o JOIN front_output_jobs s ON s.input_job_id = o.input_job_id AND s.action = 'reply_candidate'"
    + " AND s.purpose = 'start' AND s.outcome = 'posted' AND s.received_at < o.received_at WHERE o.job_id = $1 AND o.purpose = 'answer' LIMIT 1", [jobId])).rows.length > 0;
}

// 그 작업의 버튼을 단 글: 답이면 마지막 쪽, PR이면 발송함의 글이다.
const SHOWN = "SELECT o.input_job_id, CASE o.action WHEN 'reply_candidate' THEN (SELECT p.external_id FROM front_reply_pages p WHERE p.job_id = o.job_id AND p.page_index = o.page_count - 1)"
  + " WHEN 'publication_candidate' THEN (SELECT b.external_id FROM outbox b WHERE b.idempotency_key = $2::text || o.job_id) END AS message_id FROM front_output_jobs o WHERE o.job_id = $1";

export interface FeedbackPorts {
  readonly db: Pick<Database, 'query' | 'transaction'>;
  readonly store: Pick<Store, 'enqueue'>;
  readonly gate: Pick<PolicyGate, 'authorize'>;
  // 누름을 받은 때를 잰 시계와 같아야 한다.
  readonly now: Clock;
  // 이 봇이 쓴 그 글이 아직 있는가(discord-protocol.ts).
  readonly messageStands: (channel: string, message: string) => Promise<boolean>;
}
export class FrontFeedback implements ButtonPort {
  // 아직 세지 못했으면 null이고 지표를 내지 않는다. 0으로 내면 아무도 누르지 않았다는 뜻이 된다.
  #counts: { good: number; bad: number } | null = null;
  readonly #pending = new Set<Promise<Drawn>>();
  constructor(private readonly ports: FeedbackPorts) {}

  press(press: ButtonPress): Promise<Drawn> {
    const done = this.#press(press);
    this.#pending.add(done);
    return done.finally(() => { this.#pending.delete(done); });
  }
  async idle(): Promise<void> { await Promise.allSettled(this.#pending); }

  async #press(press: ButtonPress): Promise<Drawn> {
    const { db, store, gate, now } = this.ports;
    const { kind, jobId } = press.button;
    if (kind !== 'good' && kind !== 'bad') throw new Denied();
    const shown = (await db.query<{ input_job_id: string; message_id: string | null }>(SHOWN, [jobId, PUBLICATION_SAY_KEY])).rows[0];
    const input = shown && await inputById(db, shown.input_job_id);
    await authorizePress(gate, press, input, shown?.message_id);
    if (!input) throw new Denied();
    await db.transaction(async tx => {
      // 먼저 누른 것이 남는다. 다시 누르거나 둘을 함께 눌러도 수 하나, 물음 하나다.
      const first = (await tx.query('INSERT INTO front_feedback(job_id, verdict, pressed_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING job_id', [jobId, kind, press.receivedAt])).rows.length === 1;
      if (first && kind === 'bad') await store.enqueue({ key: FEEDBACK_ASK_KEY + jobId, actor: input.actorId, scope: inputScope(input), revision: 'at-send',
        payload: { kind: 'message', channel: input.channelId, content: FEEDBACK_TEXT.ask, classification: 'safe_summary', replyTo: input.messageId } }, tx);
    }, { expiresAt: press.receivedAt + PRESS_ANSWER_MS, now });
    return { kind: 'buttons', rows: [THANKS_ROW] };
  }

  // 말 입구가 부른다. 이 말이 위의 물음에 단 답장인가. 사람과 채널의 권한은 말 입구가 먼저 본다.
  async answers(input: Pick<EventInput, 'actor' | 'scope' | 'replyTo' | 'replyToMessage' | 'replyRef'>): Promise<boolean> {
    const repliedTo = input.replyToMessage ?? input.replyTo;
    if (repliedTo === undefined) return false;
    // 물음은 글 ID가 적히기 전에 관리자에게 보일 수 있다. 그때는 보냈지만 ID를 모르는 물음이 있고, 답장한 글이 ID를 아는 글이 아닌 봇의 글이면 그 물음으로 본다.
    // Discord가 답장한 글의 사본을 주지 않으면(replyRef) 쓴 사람을 모르므로, 그때만 이 봇의 글인지 물어본다.
    const hit = (await this.ports.db.query<{ external_id: string | null }>("SELECT a.external_id FROM outbox a WHERE starts_with(a.idempotency_key, $2) AND a.owner_id = $3 AND a.payload->>'channel' = $4"
      + " AND (a.external_id = $1 OR (a.external_id IS NULL AND a.dispatch_started AND a.state IN ('sending', 'unknown') AND $5::boolean"
      + ' AND NOT EXISTS (SELECT 1 FROM outbox b WHERE b.external_id = $1) AND NOT EXISTS (SELECT 1 FROM front_reply_pages p WHERE p.external_id = $1))) LIMIT 1',
    [repliedTo, FEEDBACK_ASK_KEY, input.actor, input.scope.channel, input.replyTo === repliedTo || input.replyRef === repliedTo])).rows[0];
    return hit !== undefined && (hit.external_id !== null || input.replyTo === repliedTo || await this.ports.messageStands(input.scope.channel, repliedTo));
  }

  async measure(): Promise<void> {
    try {
      const rows = (await this.ports.db.query<{ verdict: 'good' | 'bad'; n: number }>('SELECT verdict, count(*)::int AS n FROM front_feedback GROUP BY verdict')).rows;
      this.#counts = { good: 0, bad: 0, ...Object.fromEntries(rows.map(row => [row.verdict, row.n])) };
    } catch (error) { this.#counts = null; throw error; }
  }
  metrics(): string { return this.#counts ? Object.entries(this.#counts).map(([verdict, n]) => `homelab_bot_front_feedback_total{verdict="${verdict}"} ${n}\n`).join('') : ''; }
}
