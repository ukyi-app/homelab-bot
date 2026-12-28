// 접수한 관리자의 말이 어떻게 끝났는지의 지표. 접수 표시는 달렸는데 답도 안내도 오지 않은 말을 찾는다. olive 링크를 켰을 때만 만든다(main.ts).
// 글, 사람, 글 ID는 지표와 기록에 내지 않는다. 답 없이 남은 말의 작업 ID만 기록에 남긴다.
import type { Database } from './database.js';
import { forgottenSql } from './front-input-jobs.js';
import { kindsOf, REPLY_KIND_KEY } from './front-reactions.js';
import type { Reply, ReplyKind } from './front-reactions.js';
import { errorInfo } from './log.js';
import type { Log } from './log.js';
import { STOP_GATED_KEY } from './store.js';

// unknown은 글이 나갔지만 답인지 실패 안내인지 적힌 것이 없는 말이다.
export const WORD_RESULTS = ['answered', 'notice', 'cancelled', 'forgotten', 'unanswered', 'unknown'] as const;
export type WordResult = typeof WORD_RESULTS[number];
// 받은 지 이만큼 된 말부터, 이만큼 된 말 앞까지 센다. 길이가 하루라 한국 시각 02:00의 창이 앞날 0시부터 24시까지다.
export const WORDS_FROM_MS = 26 * 3_600_000;
export const WORDS_UNTIL_MS = 2 * 3_600_000;
// 창의 끝을 이 눈금에 맞춘다. 봇이 뜬 때를 따라 밀리면 날마다의 창이 겹치거나 벌어져 자정 앞뒤의 말을 두 번 세거나 놓친다.
export const WORDS_EVERY_MS = 5 * 60_000;
// 새 눈금이 됐는지 보는 간격. 센 눈금은 다시 세지 않고, 실패한 눈금만 이 간격으로 다시 센다.
export const WORDS_TICK_MS = 60_000;

interface Word { forgotten: boolean; cancelledAt: number; noticed: boolean; replies: Reply[]; kinds: Record<string, ReplyKind> }

// 앞의 것이 이긴다. 관리자가 보는 표시와 같게 가른다(front-reactions.ts): 답이 나간 뒤의 취소는 ✅를 그대로 두고, 취소한 뒤에 나간 답에는 ✅를 달지 않는다.
function resultOf(word: Word): WordResult {
  if (word.forgotten) return 'forgotten';
  const { kindOf } = kindsOf(word, word);
  const unsure = (reply: Reply) => reply.purpose !== 'start' && !word.kinds[reply.jobId];
  const answers = word.replies.filter(reply => !unsure(reply) && kindOf(reply) === 'answer');
  if (answers.some(reply => reply.settledAt! < word.cancelledAt)) return 'answered';
  if (word.cancelledAt < Infinity) return 'cancelled';
  if (word.replies.some(unsure)) return 'unknown';
  return word.noticed || word.replies.some(reply => kindOf(reply) === 'failed') ? 'notice' : 'unanswered';
}

// 받은 때는 created_at이다. received_at은 붙인 앞말에 맞춰 과거로 당겨질 수 있다.
// posted는 마지막 쪽까지 sent일 때만 적히므로 일부만 나갔거나 나갔는지 모르는 답은 여기 없다. 접수 글(front:)은 안내가 아니라서 보지 않는다.
export const WORDS_QUERY = `
  SELECT i.job_id, ${forgottenSql('i.job_id')} AS forgotten, c.created_at::text AS cancelled_at, n.id IS NOT NULL AS noticed,
    o.job_id AS reply, o.purpose, o.received_at::text AS received_at, o.settled_at::text AS settled_at, k.value->>'kind' AS kind
  FROM front_input_jobs i
  LEFT JOIN front_input_cancels c ON c.input_job_id = i.job_id
  LEFT JOIN outbox n ON n.idempotency_key = $3::text || i.message_id AND n.state = 'sent'
  LEFT JOIN front_output_jobs o ON o.input_job_id = i.job_id AND o.action = 'reply_candidate' AND o.outcome = 'posted'
  LEFT JOIN controls k ON k.key = $4::text || o.job_id
  WHERE i.source = 'admin' AND i.created_at >= $1 AND i.created_at < $2`;

async function readWords(db: Pick<Database, 'query'>, asOf: number): Promise<Map<string, Word>> {
  const rows = (await db.query<{ job_id: string; forgotten: boolean; cancelled_at: string | null; noticed: boolean; reply: string | null; purpose: string;
    received_at: string; settled_at: string; kind: ReplyKind | null }>(WORDS_QUERY, [asOf - WORDS_FROM_MS, asOf - WORDS_UNTIL_MS, STOP_GATED_KEY, REPLY_KIND_KEY])).rows;
  const words = new Map<string, Word>();
  for (const row of rows) {
    let word = words.get(row.job_id);
    if (!word) words.set(row.job_id, word = { forgotten: row.forgotten, cancelledAt: row.cancelled_at === null ? Infinity : Number(row.cancelled_at), noticed: row.noticed, replies: [], kinds: {} });
    if (row.reply === null) continue;
    word.replies.push({ jobId: row.reply, purpose: row.purpose, state: 'confirmed', outcome: 'posted', receivedAt: Number(row.received_at), settledAt: Number(row.settled_at) });
    if (row.kind !== null) word.kinds[row.reply] = row.kind;
  }
  return words;
}

export class FrontWordOutcomes {
  // 세지 못했으면 null이고 지표를 내지 않는다. 옛 값이나 0을 내면 잃은 말이 없다는 뜻이 된다.
  #counts: Map<WordResult, number> | null = null;
  #asOf: number | null = null;
  #told: ReadonlySet<string> = new Set();
  constructor(private readonly ports: { db: Pick<Database, 'query'>; now: () => number; log: Log }) {}

  async step(): Promise<void> {
    const asOf = Math.floor(this.ports.now() / WORDS_EVERY_MS) * WORDS_EVERY_MS;
    if (asOf === this.#asOf) return;
    try {
      const words = await readWords(this.ports.db, asOf);
      // 갈래는 말을 받은 뒤에 적히므로 창보다 먼저 적힌 것은 창 안의 말의 것이 아니다. 형 변환은 CASE 안에서만 한다(실행기는 WHERE의 차례를 보장하지 않는다).
      await this.ports.db.query("DELETE FROM controls WHERE CASE WHEN starts_with(key, $1) THEN (value->>'at')::bigint < $2 ELSE false END", [REPLY_KIND_KEY, asOf - WORDS_FROM_MS]);
      const results = [...words].map(([job, word]) => ({ job, result: resultOf(word) }));
      for (const { job, result } of results) if (result === 'unanswered' && !this.#told.has(job)) this.ports.log('front_word_unanswered', { job });
      // 창을 벗어난 말은 다시 들어오지 않으므로 잊는다.
      this.#told = new Set(results.flatMap(({ job, result }) => result === 'unanswered' || this.#told.has(job) ? [job] : []));
      this.#counts = new Map(WORD_RESULTS.map(name => [name, results.filter(({ result }) => result === name).length]));
      this.#asOf = asOf;
    } catch (error) {
      this.#counts = null;
      this.#asOf = null;
      this.ports.log('front_words_failed', errorInfo(error));
    }
  }

  metrics(): string { return this.#counts ? [...this.#counts].map(([result, n]) => `homelab_bot_front_words{result="${result}"} ${n}\n`).join('') : ''; }
}
