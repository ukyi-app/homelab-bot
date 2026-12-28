// 접수한 관리자의 말이 어떻게 끝났는지의 지표. 접수 표시는 달렸는데 답도 안내도 오지 않은 말을 찾는다. olive 링크를 켰을 때만 만든다(main.ts).
// 글, 사람, 글 ID는 지표와 기록에 내지 않는다. 답이 없거나 답인지 모르는 말의 작업 ID만 기록에 남긴다.
import type { Database } from './database.js';
import { forgottenSql } from './front-input-jobs.js';
import { replyKind, START_MAX_CHARS } from './front-reactions.js';
import type { Reply, ReplyKind } from './front-reactions.js';
import { errorInfo } from './log.js';
import type { Log } from './log.js';
import { STOP_GATED_KEY } from './store.js';

// unknown은 글이 나갔지만 답인지 확실하지 않은 말이다. 잃은 말을 답한 말로 세면 아무도 다시 보지 않으므로, 헷갈리면 이쪽으로 센다.
export const WORD_RESULTS = ['answered', 'notice', 'cancelled', 'forgotten', 'unanswered', 'unknown'] as const;
export type WordResult = typeof WORD_RESULTS[number];
// 받은 지 이만큼 된 말부터, 이만큼 된 말 앞까지 센다. 길이가 하루라 한국 시각 02:00의 창이 앞날 0시부터 24시까지다.
export const WORDS_FROM_MS = 26 * 3_600_000;
export const WORDS_UNTIL_MS = 2 * 3_600_000;
// 창의 끝을 이 눈금에 맞춘다. 봇이 뜬 때를 따라 밀리면 날마다의 창이 겹치거나 벌어져 자정 앞뒤의 말을 두 번 세거나 놓친다.
export const WORDS_EVERY_MS = 5 * 60_000;
// 새 눈금이 됐는지 보는 간격. 센 눈금은 다시 세지 않고, 실패한 눈금만 이 간격으로 다시 센다.
export const WORDS_TICK_MS = 60_000;

// blank는 표식 줄만 보이는 글이고, unsure는 답인지 시작 글인지 모르는 글이다. 이 둘은 여기서만 쓰고 반응은 replyKind만 본다.
export type WordKind = ReplyKind | 'blank' | 'unsure';
// U+0085와 U+2800(점자 빈칸)은 빈 자리로 보이지만 \s에도 앞의 속성에도 들지 않는다.
const BLANK = /^[\s\p{Default_Ignorable_Code_Point}\u0085\u2800]*$/u;
// 시작이나 진행, 앞으로 할 일을 말하는 낱말. 짧은 진짜 답에도 들 수 있지만 그때는 unknown이 될 뿐이다.
const PROGRESS = /시작|착수|조사|진단|점검|분석|맡(?:겼|았)|잠시|잠깐|기다려|기다리|끝나면|끝나는 대로|길면|곧\s|(?:확인해|알아|살펴)\s*볼|게요|(?:하|보|드리)겠|는\s*중|(?:확인|검토|수집|처리|준비)\s*(?:중|하고\s*있)|(?:보|찾|모으|읽)고\s*있/;
// 이미 한 조사를 말하는 꼴. 목적 start의 글이 앞에 있을 때만 뺀다: 없으면 이 글이 유일한 알림일 수 있다.
const FOUND = /(?:조사|진단|점검|분석)(?:한?\s*결과|해\s*보니|해\s*봤(?:는데|지만|어요|습니다)|했(?:는데|지만|더니|어요|습니다)|[을를이가]?\s*(?:모두\s*|다\s*)?(?:마쳤|끝났|끝냈)(?!는지))/g;
// 결과가 더 온다는 말. 이미 한 조사를 말하면서도 함께 쓸 수 있다("조사해 봤는데 결과는 5분 뒤에 알려드릴 예정입니다").
const PENDING = /부탁|요청|예정|작업자|아직|계속|이어|이제|다음|나머지|더\s|\d차|남(?:았|은)|넘(?:겼|어|길)|겠|거예요|고\s*있|대로|즉시|자마자|면[\s,]|(?:뒤|후)에|안\s*(?:끝|나)|못\s*끝/;
// 지난 일이나 상태로 맺는 문장. "이슈를 읽어요", "더 봐야 해요"처럼 할 일로 맺으면 결과가 더 올 수 있다. 받침 ㅆ을 보려고 자모로 풀어 견준다.
const SETTLED = new RegExp('(?:\u11bb(?:어요|습니다)|없어요|없습니다|이에요|예요|입니다)[.!~…\\s]*$'.normalize('NFD'));
// 올리브의 지시가 진단의 답에 늘 넣게 하는 줄이다. 시작이나 진행의 알림에는 없다.
const LOOKED = /^\s*본 곳:/m;
// 서비스가 다시 떴다는 결과는 시작 알림이 아니다.
const RESTARTED = /재시작|다시\s*시작(?:됐|되|된|돼)/g;
// 말한 자리에서 끝나는 다짐 한 문장. 앞에 할 일("로그를 읽고", "결과를 받는 즉시")이 끼면 결과가 더 올 수 있어, "기억" 앞에는 조사로 끝나는 낱말만 받는다.
// "찾는 대로"의 "대로"는 "로"로 끝나도 할 일이다. 낱말 안의 마침 부호는 빈칸 없이 붙은 앞 문장일 수 있어 받지 않는다.
const PLEDGE = /^\s*(?:(?:네|예|알겠습니다)[,\s]\s*)?(?:(?:(?!\S*대로\s)[^\s.!?~…]*[은는을를이가로의도]\s+)*기억|(?:(?:앞으로는?|다음에도)\s+)?그렇게 )(?:하겠습니다|할게요)[.!~…]*\s*$/;
// 숫자는 조사로 끝나지 않아 위의 꼴에 들지 않는다. "숫자 3개를 읽고"처럼 숫자 뒤에 할 일이 오면 결과가 더 올 수 있어, 글 전체가 이 한 문장일 때만 받는다.
const NUMBER_PLEDGE = /^\s*(?:(?:네|예|알겠습니다)[,.!\s]\s*){0,2}(?:숫자|번호)\s+\d+(?:을|를|은|는|이|가|로|으로|도)?,?\s+기억(?:하겠습니다|할게요)[.!~…]*\s*$/;
// 다짐을 뺀 나머지 문장.
const restOf = (text: string): string[] => text.split(/(?<=[.!~…])\s+|\n/).filter(sentence => !PLEDGE.test(sentence));
const hasProgress = (text: string): boolean => PROGRESS.test(text.replace(RESTARTED, ''));
// 시작 알림까지 목적 answer로 보내는 감독의 글은 낱말로만 가를 수 있고, replyKind가 놓친 시작 글은 answer로 온다.
export function wordKind(text: string): WordKind {
  if (BLANK.test(text)) return 'blank';
  const kind = replyKind(text);
  if (kind !== 'answer' || Array.from(text.trim()).length > START_MAX_CHARS) return kind;
  return !NUMBER_PLEDGE.test(text) && hasProgress(restOf(text).join('\n')) ? 'unsure' : 'answer';
}
// start나 unsure인 글이, 목적 start의 글이 앞에 따로 있으면 답인가. 함정: 목적 칸만으로는 모른다. 올리브의 지시는 분명하지 않으면 start를 넣지 않게 하므로
// 둘째 알림("읽기를 맡겼어요", "아직 조사하고 있어요")은 answer로 올 수 있다.
export function answersAfterStart(text: string): boolean {
  if (LOOKED.test(text)) return true;
  if (replyKind(text) === 'start') return false;
  const sentences = restOf(text).filter(sentence => sentence.trim());
  const rest = sentences.join('\n');
  return sentences.every(sentence => SETTLED.test(sentence.normalize('NFD'))) && !PENDING.test(rest) && !hasProgress(rest.replace(FOUND, ''));
}

// 답 글마다의 갈래. 반응 행의 kinds는 반응을 정리하면 사라지므로 하루 뒤에 볼 것을 따로 둔다. 아래의 세기가 지운다.
const REPLY_KIND_KEY = 'front-reply-kind:';
// 쓰고 있는 것까지 이만큼만 줄 세운다.
export const WORD_NOTES_MAX = 8;
// 발송기는 이 쓰기를 기다리지 않는다: 기다리면 지표 때문에 답이 기한을 넘길 수 있다. 실패하거나 밀린 것은 버리고, 그 답은 unknown으로 센다.
// 한 번에 하나만 써서 연결을 하나만 쓴다. 봇이 내려갈 때 남은 것도 버린다.
export class WordKindNotes {
  #waiting = 0;
  #last: Promise<void> = Promise.resolve();
  constructor(private readonly ports: { db: Pick<Database, 'query'>; now: () => number; log: Log }) {}
  note(job: string, text: string): void {
    if (this.#waiting >= WORD_NOTES_MAX) { this.ports.log('front_reply_kind_dropped', { job, reason: 'backlog' }); return; }
    this.#waiting++;
    const kind = wordKind(text);
    // afterStart는 kind를 바꾸지 않고 곁에 적는다: 이 칸을 모르는 앞 이미지는 kind만 읽어 모름으로 센다.
    const value = JSON.stringify({ kind, ...((kind === 'unsure' || kind === 'start') && answersAfterStart(text) ? { afterStart: 'answer' } : {}), at: this.ports.now() });
    this.#last = this.#last.then(async () => {
      try {
        await this.ports.db.query('INSERT INTO controls(key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [REPLY_KIND_KEY + job, value]);
      } catch (error) { this.ports.log('front_reply_kind_dropped', { job, ...errorInfo(error) }); } finally { this.#waiting--; }
    });
  }
}

interface Word { forgotten: boolean; cancelledAt: number; noticed: boolean; replies: Reply[]; kinds: Record<string, WordKind>; afterStart: Set<string> }

// 글마다의 갈래. 앞뒤는 봇이 받은 때로 가른다: 올리브가 보낸 차례이고, 게시된 때는 재시도로 뒤바뀔 수 있다. 같은 때면 뒤에 온 것으로 보지 않는다.
// 시작 글이 여럿이면 마지막 것을 본다: 그 앞의 결과는 앞일의 것이고 뒷일의 답이 더 올 수 있다.
// 함정: 반응의 kindsOf는 시작 글 뒤의 시작 꼴을 모두 답으로 본다. 여기서 따르면 시작 알림만 두 번 온 말이 answered가 된다.
function kindIn(word: Word): (reply: Reply) => WordKind {
  const starts = word.replies.filter(reply => reply.purpose === 'start').map(reply => reply.receivedAt);
  return reply => {
    if (reply.purpose === 'start') return 'start';
    const kind = word.kinds[reply.jobId] ?? 'unsure';
    if (!starts.length || (kind !== 'start' && kind !== 'unsure')) return kind;
    if (reply.receivedAt > Math.max(...starts) && word.afterStart.has(reply.jobId)) return 'answer';
    return reply.receivedAt < Math.min(...starts) ? kind : 'unsure';
  };
}

// 앞의 것이 이긴다. 관리자가 보는 표시와 같게 가른다(front-reactions.ts): 답이 나간 뒤의 취소는 ✅를 그대로 두고, 취소한 뒤에 나간 답에는 ✅를 달지 않는다.
function resultOf(word: Word): WordResult {
  if (word.forgotten) return 'forgotten';
  const kindOf = kindIn(word);
  const answers = word.replies.filter(reply => kindOf(reply) === 'answer');
  const cancelled = word.cancelledAt < Infinity;
  if (answers.some(reply => !cancelled || (reply.settledAt !== null && reply.settledAt < word.cancelledAt))) return 'answered';
  if (cancelled) return answers.some(reply => reply.settledAt === null) ? 'unknown' : 'cancelled';
  if (word.replies.some(reply => kindOf(reply) === 'unsure')) return 'unknown';
  return word.noticed || word.replies.some(reply => kindOf(reply) === 'failed') ? 'notice' : 'unanswered';
}

// 받은 때는 created_at이다. received_at은 붙인 앞말에 맞춰 과거로 당겨질 수 있다.
// posted는 마지막 쪽까지 sent일 때만 적히므로 일부만 나갔거나 나갔는지 모르는 답은 여기 없다. 거절로 닫힌 뒤에 쪽을 모두 찾은 답은 나간 답이지만,
// settled_at이 거절한 때라 언제 나갔는지는 모른다. 접수 글(front:)은 안내가 아니라서 보지 않는다. 글 ID를 받은 unknown 안내는 나갔고 확정만 남았다.
export const WORDS_QUERY = `
  SELECT i.job_id, ${forgottenSql('i.job_id')} AS forgotten, c.created_at::text AS cancelled_at, n.id IS NOT NULL AS noticed,
    o.job_id AS reply, o.purpose, o.outcome, o.received_at::text AS received_at, CASE WHEN o.outcome = 'posted' THEN o.settled_at::text END AS settled_at, k.value->>'kind' AS kind, k.value->>'afterStart' AS after_start
  FROM front_input_jobs i
  LEFT JOIN front_input_cancels c ON c.input_job_id = i.job_id
  LEFT JOIN outbox n ON n.idempotency_key = $3::text || i.message_id AND (n.state = 'sent' OR n.state = 'unknown' AND n.external_id IS NOT NULL)
  LEFT JOIN front_output_jobs o ON o.input_job_id = i.job_id AND o.action = 'reply_candidate'
    AND (o.outcome = 'posted' OR o.outcome = 'refused' AND o.page_count = (SELECT count(*) FROM front_reply_pages p WHERE p.job_id = o.job_id AND p.state = 'sent'))
  LEFT JOIN controls k ON k.key = $4::text || o.job_id
  WHERE i.source = 'admin' AND i.created_at >= $1 AND i.created_at < $2`;

async function readWords(db: Pick<Database, 'query'>, asOf: number): Promise<Map<string, Word>> {
  const rows = (await db.query<{ job_id: string; forgotten: boolean; cancelled_at: string | null; noticed: boolean; reply: string | null; purpose: string;
    outcome: string; received_at: string; settled_at: string | null; kind: WordKind | null; after_start: string | null }>(WORDS_QUERY, [asOf - WORDS_FROM_MS, asOf - WORDS_UNTIL_MS, STOP_GATED_KEY, REPLY_KIND_KEY])).rows;
  const words = new Map<string, Word>();
  for (const row of rows) {
    let word = words.get(row.job_id);
    if (!word) words.set(row.job_id, word = { forgotten: row.forgotten, cancelledAt: row.cancelled_at === null ? Infinity : Number(row.cancelled_at), noticed: row.noticed, replies: [], kinds: {}, afterStart: new Set() });
    if (row.reply === null) continue;
    word.replies.push({ jobId: row.reply, purpose: row.purpose, state: 'confirmed', outcome: row.outcome, receivedAt: Number(row.received_at), settledAt: row.settled_at === null ? null : Number(row.settled_at) });
    word.kinds[row.reply] = row.kind ?? 'unsure';
    if (row.after_start === 'answer') word.afterStart.add(row.reply);
  }
  return words;
}

export class FrontWordOutcomes {
  // 세지 못했으면 null이고 지표를 내지 않는다. 옛 값이나 0을 내면 잃은 말이 없다는 뜻이 된다.
  #counts: Map<WordResult, number> | null = null;
  #asOf: number | null = null;
  #told: ReadonlyMap<string, WordResult> = new Map();
  constructor(private readonly ports: { db: Pick<Database, 'query'>; now: () => number; log: Log }) {}

  async step(): Promise<void> {
    const asOf = Math.floor(this.ports.now() / WORDS_EVERY_MS) * WORDS_EVERY_MS;
    if (asOf === this.#asOf) return;
    try {
      const words = await readWords(this.ports.db, asOf);
      const results = [...words].map(([job, word]) => ({ job, result: resultOf(word) }));
      for (const { job, result } of results) if ((result === 'unanswered' || result === 'unknown') && this.#told.get(job) !== result) this.ports.log(`front_word_${result}`, { job });
      // 창을 벗어난 말은 다시 들어오지 않으므로 잊는다.
      this.#told = new Map(results.map(({ job, result }) => [job, result]));
      this.#counts = new Map(WORD_RESULTS.map(name => [name, results.filter(({ result }) => result === name).length]));
      this.#asOf = asOf;
    } catch (error) {
      this.#counts = null;
      this.#asOf = null;
      this.ports.log('front_words_failed', errorInfo(error));
    }
    // 세지 못해도 지운다: 세기가 계속 실패하는 동안에도 행이 쌓이지 않게 한다. 지우지 못한 것은 다음 눈금이 지운다.
    // 갈래는 말을 받은 뒤에 적히므로 창보다 먼저 적힌 것은 창 안의 말의 것이 아니다. 형 변환은 CASE 안에서만 한다(실행기는 WHERE의 차례를 보장하지 않는다).
    try {
      await this.ports.db.query("DELETE FROM controls WHERE CASE WHEN starts_with(key, $1) THEN (value->>'at')::bigint < $2 ELSE false END", [REPLY_KIND_KEY, asOf - WORDS_FROM_MS]);
    } catch (error) { this.ports.log('front_word_kinds_cleanup_failed', errorInfo(error)); }
  }

  metrics(): string { return this.#counts ? [...this.#counts].map(([result, n]) => `homelab_bot_front_words{result="${result}"} ${n}\n`).join('') : ''; }
}
