// 현관이 부탁받은 말에 다는 반응. 받으면 👀, 답의 마지막 쪽이 게시로 확정되면 👀를 지우고 ✅를 단다. 답 없이 끝나면 👀만 지운다.
// 접수대(front-olive-desk.ts)는 입력과 함께 행 하나만 적고, 반응 요청은 이 모듈의 루프만 보낸다. 그래서 반응이 느리거나 실패해도 부탁이 감독으로 가는 일은 기다리지 않는다.
// 끝났는지는 옮겨 적지 않고 입력·취소·답 글의 표(033·034)에서 읽는다. 봇이 꺼진 사이나 대조로 확정된 답도 다음 바퀴가 같은 판단으로 정리한다.
import { randomUUID } from 'node:crypto';
import { DiscordRejected, DiscordUnauthorized, RateLimited } from './contracts.js';
import type { Database } from './database.js';
import type { DiscordRest } from './discord.js';
import { FOLLOW_UP_MS, inputByMessage, inputScope, PASSED_OVER_AFTER_MS } from './front-input-jobs.js';
import type { ControlRow, InputJob } from './front-input-jobs.js';
import { REPLY_NOTICE_TEXT } from './front-reply-notice.js';
import { errorInfo } from './log.js';
import type { Log } from './log.js';
import { REACTIONS } from './reactions.js';
import { STOP_GATED_KEY } from './store.js';
import type { Store } from './store.js';

export const FRONT_MARKS = Object.freeze({ received: REACTIONS.received[0], answered: '✅' });
// 👀를 달지 못할 때 대신 내는 접수 글.
export const ACCEPTED_TEXT = '부탁을 받았어요.';

// 행은 controls에 둔다. 함정: 머리를 `reaction:`으로 시작하면 옛 대화 경로의 동기화(reactions.ts)가 자기 행으로 읽는다.
const KEY = 'front-reaction:';
// 접수 글의 발송함 키 머리. 말 입구의 고정 안내와 같다(front-intake.ts).
const ACK_KEY = 'front:';
// 행 하나를 맞추는 동안 쥐는 시간. 요청 둘의 전송 제한보다 길어야 다른 봇이 같은 행을 함께 바꾸지 않는다.
const LEASE_MS = 30_000;
// 받은 뒤 이 안에 👀를 달지 못하면 글로 대신한다.
export const MARK_WITHIN_MS = 30_000;
// 결과를 모르는 실패를 다시 하는 횟수. 끝의 정리는 더 오래 한다: 놓으면 끝난 부탁에 👀가 남는다.
export const ADD_ATTEMPTS = 3;
export const SETTLE_ATTEMPTS = 16;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 600_000;
// 401을 한 번 받은 전송은 다시 뜰 때까지 모든 요청을 거절한다(discordHttpApi). 정리할 행은 그동안 이 간격으로만 다시 본다.
const UNAUTHORIZED_RETRY_MS = 60_000;
// 답 없이 넘어간 부탁을 찾는 간격. 답의 누적 이력 전체를 훑는 조회라 바퀴마다 하지 않는다.
export const PASSED_OVER_LOOK_MS = 10_000;
export { FOLLOW_UP_MS };
// 발송함의 거절 안내가 나갔는지 다시 보는 간격. 안내가 끝나지 않으면 만든 지 FOLLOW_UP_MS까지만 기다리고 그때 접수 글을 정한다.
export const NOTICE_LOOK_MS = 5_000;

// 답 글의 갈래. start는 조사나 변경을 시작했다는 알림이라 뒤에 답이 더 온다. failed는 답하지 못했다는 안내다.
export type ReplyKind = 'answer' | 'start' | 'failed';
const START_MAX_CHARS = 400;
const WORK = '(?:조사|진단|점검|분석|변경|수정|작업|고치기|고치는 일|살펴보기)';
const STARTED = new RegExp(`${WORK}(?:를|을)?\\s*(?:막|바로|지금|방금)?\\s*시작(?:했|할게|하겠|합니다|해요)|${WORK}(?:를|을)\\s*맡(?:겼|길게)`);
const LONGEST = /길면\s*(?:약\s*)?\d+\s*분/;
const WORKING = /조사|진단|고치|변경/;
// 올리브가 답 대신 보내는 고정 글의 앞머리. olive 저장소 src/session/turn-report.ts 의 FAILURE_NOTICES(턴이 오류로 끝남)와
// src/session/input.ts 의 WAITING_NOTICES·BLOCKED_NOTICE(말을 넣지 않음)다.
const NOT_ANSWERED = ['지금은 답하지 못했어요.', '지금은 답할 수 없어요.'];
// 목적 칸(purpose)이 start인 글은 이 판정을 쓰지 않고 시작으로 본다(goalOf). 함정: 목적 칸이 answer여도 답이라고 볼 수 없다. 시작 알림까지 answer로
// 보내는 감독이 있다. 그 시작 알림은 모델이 쓰므로 본체 지시가 넣으라는 말(시작했다는 것,
// 길면 몇 분)로 알아본다. 못 알아보면 ✅가 조사가 끝나기 전에 달리고, 답을 시작 알림으로 잘못 보면 ✅ 없이 FOLLOW_UP_MS 뒤 👀만 지워진다.
export function replyKind(text: string): ReplyKind {
  const said = text.trim();
  if (said === REPLY_NOTICE_TEXT.secret || NOT_ANSWERED.some(head => said.startsWith(head))) return 'failed';
  if (Array.from(said).length > START_MAX_CHARS) return 'answer';
  return STARTED.test(said) || (LONGEST.test(said) && WORKING.test(said)) ? 'start' : 'answer';
}

// eyes: maybe는 요청을 시작했지만 붙었는지 모른다는 뜻이다. 없는 반응을 지우는 것은 무해하므로 끝에서 on과 똑같이 지운다.
// seen: 👀가 붙은 것을 확인했다. told: 접수 글로 대신했거나, 답이나 안내, 시작 글이 이미 보여 대신할 까닭이 없었다. seen과 told가 둘 다 없으면 접수를 알린 적이 없다.
// 함정: told가 있으면 기다리는 동안 👀를 다시 달지 않는다. quiet가 기대는 규칙이고, 앞 판의 봇도 이 칸을 같은 뜻으로 읽는다.
// eyes로는 알 수 없다: 👀를 지운 뒤 ✅만 다시 하는 행도 eyes는 none이다.
// owed: 👀를 포기한 까닭. 거절 안내가 나가는지 기다리느라 접수 글을 아직 정하지 못했다. 그동안 👀를 다시 달지 않는다.
// kinds: 보통 답이 아닌 답 글의 작업 ID와 갈래.
interface Row { channel: string; since: number; next: number; attempt: number; eyes: 'none' | 'maybe' | 'on'; seen?: boolean; told?: boolean; owed?: FallbackReason; kinds?: Record<string, ReplyKind> }

// 접수한 말의 첫 행. 입력을 새로 넣는 문장이 함께 넣는다(insertInput). 이미 정리한 말이 다시 와도 새 행이 생기지 않는다.
export function receivedMark(message: { id: string; channel: string }, now: number): ControlRow {
  const row: Row = { channel: message.channel, since: now, next: 0, attempt: 0, eyes: 'none' };
  return { key: KEY + message.id, value: row };
}
// 아직 나가지 않은 접수 글을 거두고, 그 말을 접수를 알린 적 없는 것으로 되돌린다. 거절 안내를 넣는 트랜잭션이 부른다(front-refused-notice.ts):
// 둘 다 보이면 서로 어긋난다. 안내가 막히면 아래 루프가 접수 글을 다시 정한다. 이미 보내기 시작한 접수 글은 그대로 둔다.
export async function takeBackAck(tx: Pick<Database, 'query'>, message: { id: string; channel: string }, now: number): Promise<void> {
  const taken = (await tx.query("DELETE FROM outbox WHERE idempotency_key = $1 AND state = 'pending' AND payload->>'content' = $2 RETURNING id",
    [ACK_KEY + message.id, ACCEPTED_TEXT])).rows.length;
  if (!taken) return;
  const mark = receivedMark(message, now);
  await tx.query("INSERT INTO controls(key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = controls.value - 'told'", [mark.key, JSON.stringify(mark.value)]);
}
// 보통 답이 아닌 답 글을 적는다. 글은 발송기의 메모리에만 있으므로 보내기 전에 발송기가 부른다.
export async function noteReplyKind(db: Pick<Database, 'query'>, message: string, jobId: string, kind: ReplyKind): Promise<void> {
  if (kind === 'answer') return;
  await db.query("UPDATE controls SET value = value || jsonb_build_object('kinds', COALESCE(value->'kinds', '{}'::jsonb) || jsonb_build_object($2::text, $3::text)) WHERE key = $1",
    [KEY + message, jobId, kind]);
}

// 발송기가 읽은 답 글의 갈래. 앞말 붙이기(front-history.ts)가 바로 앞 말이 실패로 끝났는지 본다. 위 행의 kinds는 반응을 정리하면 행과 함께 사라져 쓸 수 없다.
// 메모리에만 있어도 된다: 봇이 다시 뜨면 연결이 새로 맺혀 앞말을 어차피 붙인다. 넘쳐서 버린 것은 모르는 것이라 역시 붙인다.
const KINDS_KEPT = 1_000;
export class ReplyKinds {
  readonly #kinds = new Map<string, ReplyKind>();
  note(jobId: string, kind: ReplyKind): void {
    this.#kinds.set(jobId, kind);
    if (this.#kinds.size > KINDS_KEPT) this.#kinds.delete(this.#kinds.keys().next().value!);
  }
  of(jobId: string): ReplyKind | undefined { return this.#kinds.get(jobId); }
}

interface Reply { jobId: string; purpose: string; state: string; outcome: string | null; receivedAt: number; settledAt: number | null }
interface Facts { expiresAt: number; ended: boolean; withdrawn: boolean; revoked: boolean; replies: Reply[] }
// cleared와 withdrawn은 둘 다 👀만 지운다. withdrawn은 관리자가 거뒀거나 권한이 없어진 끝이라 접수를 알린 적이 없어도 글로 알리지 않는다.
// quiet는 👀만 지우고 행은 남긴다: 목적 칸이 start인 글이 나간 부탁은 두 시간 뒤에도, 답 하나가 막힌 뒤에도 답이 더 올 수 있고, 그때 행이 없으면 ✅를 달 자리가 없다.
type Goal = 'waiting' | 'answered' | 'quiet' | 'cleared' | 'withdrawn';

const calledOff = (facts: Facts | undefined): boolean => !facts || facts.revoked || facts.withdrawn;
function goalOf(facts: Facts | undefined, row: Row, passedOver: boolean, now: number): Goal {
  // 거둔 부탁에는 그사이 게시된 답이 있어도 ✅를 달지 않는다.
  if (!facts || calledOff(facts)) return 'withdrawn';
  // 목적 칸으로 시작을 알린 부탁의 뒤 글은 낱말로 시작이라고 보지 않는다: 결과에도 "조사를 시작했을 때"가 들어간다.
  const announcedAt = Math.min(...facts.replies.filter(reply => reply.purpose === 'start' && reply.outcome === 'posted').map(reply => reply.receivedAt));
  const kindOf = (reply: Reply): ReplyKind => {
    if (reply.purpose === 'start') return 'start';
    const kind = row.kinds?.[reply.jobId] ?? 'answer';
    return kind === 'start' && reply.receivedAt >= announcedAt ? 'answer' : kind;
  };
  const open = facts.replies.some(reply => reply.state === 'open');
  // posted는 마지막 쪽까지 sent일 때만 적힌다(front-reply-sender.ts).
  if (!open && facts.replies.some(reply => reply.outcome === 'posted' && kindOf(reply) === 'answer')) return 'answered';
  if (facts.ended) return 'cleared';
  if (open) return 'waiting';
  if (now >= facts.expiresAt) return 'cleared';
  const over = announcedAt < Infinity ? 'quiet' : 'cleared';
  if (facts.replies.some(reply => kindOf(reply) !== 'start')) return over;
  if (!facts.replies.length) return passedOver ? 'cleared' : 'waiting';
  // 뒤의 답을 기다릴 까닭은 관리자가 본 시작 알림뿐이다. 게시가 거절된 시작 알림은 막힌 답과 같다.
  const started = facts.replies.filter(reply => reply.outcome === 'posted').map(reply => reply.settledAt ?? 0);
  return started.length && now - Math.max(...started) < FOLLOW_UP_MS ? 'waiting' : over;
}

// 접수 글을 낼 자리인가. no: 관리자가 이 부탁의 답 글이나 거절 안내를 봤거나 부탁을 거뒀다. 그 뒤에 온 접수 글은 새 부탁을 받은 것처럼 읽힌다.
// later: 거절 안내가 발송함에서 끝나지 않았다. 지금 접수 글을 내면 둘 다 나갈 수 있고, 안내를 본 것으로 치면 안내가 막혔을 때 아무것도 남지 않는다.
// 막힌 안내(blocked)는 다시 나가지 않으므로 없는 것과 같다. 기다릴 만큼 기다린 안내는 바깥 글 ID로 가른다: 있으면 게시됐고 확정만 못 한 것이다.
// 없으면 보였는지 알 수 없어 접수 글을 낸다. 안내가 실제로는 나갔거나 뒤늦게 나가 둘 다 보일 수 있지만, 아무것도 남지 않는 것보다 낫다.
async function ackDue(tx: Pick<Database, 'query'>, input: InputJob, now: number): Promise<'yes' | 'no' | 'later'> {
  const { closed, state, posted, created_at: created } = (await tx.query<{ closed: boolean; state: string | null; posted: boolean; created_at: string | null }>(
    'SELECT (EXISTS (SELECT 1 FROM front_input_cancels WHERE input_job_id = $1) OR EXISTS (SELECT 1 FROM denied_actors WHERE actor_id = $3)'
    + " OR EXISTS (SELECT 1 FROM front_output_jobs o JOIN front_reply_pages p ON p.job_id = o.job_id WHERE o.input_job_id = $1 AND p.state = 'sent')) AS closed,"
    + ' n.state, n.external_id IS NOT NULL AS posted, n.created_at::text AS created_at FROM (SELECT 1) one LEFT JOIN outbox n ON n.idempotency_key = $2',
    [input.jobId, STOP_GATED_KEY + input.messageId, input.actorId])).rows[0]!;
  if (closed || state === 'sent') return 'no';
  if (state === null || state === 'blocked') return 'yes';
  if (now - Number(created) < FOLLOW_UP_MS) return 'later';
  return posted ? 'no' : 'yes';
}

// 다른 키의 값을 숫자로 바꾸지 않게 형 변환은 CASE 안에서만 한다(실행기는 WHERE의 차례를 보장하지 않는다).
const DUE = "CASE WHEN jsonb_typeof(value->'next') = 'number' THEN (value->>'next')::bigint <= $1 ELSE false END";
const FALLBACK_REASONS = ['forbidden', 'not_found', 'rejected', 'rate_limited', 'unauthorized', 'unknown', 'ended'] as const;
type FallbackReason = typeof FALLBACK_REASONS[number];
// 👀는 못 달았어도 끝에 ✅는 달 수 있는 까닭. 그 밖에는 채널이 반응을 거절했거나 이미 끝난 부탁이다.
const ANSWER_MARK_POSSIBLE: ReadonlySet<FallbackReason> = new Set(['rate_limited', 'unauthorized']);
const OPS = ['add_received', 'remove_received', 'add_answered'] as const;
type Op = typeof OPS[number];
const RESULTS = ['ok', 'rejected', 'abandoned'] as const;
type Result = typeof RESULTS[number];

export interface FrontReactionPorts {
  db: Pick<Database, 'query' | 'transaction'>;
  store: Pick<Store, 'enqueue' | 'discordPauseUntil' | 'recordRateLimit'>;
  // 첫 READY 뒤에만 있다. 함정: 답 발송·수신과 전송(discordHttpApi)을 나눠 써야 한다. 함께 쓰면 반응이 받은 401 하나로 답 발송과 수신까지 멈춘다.
  discord: () => Pick<DiscordRest, 'addReaction' | 'removeOwnReaction'> | undefined;
  now: () => number;
  log: Log;
}
interface Held { message: string; row: Row; lease: string }

export class FrontReactions {
  readonly #fallbacks = new Map<FallbackReason, number>();
  readonly #results = new Map<string, number>();
  #passedOver: ReadonlySet<string> = new Set();
  #passedOverAt = -Infinity;
  constructor(private readonly ports: FrontReactionPorts) {}

  // 한 바퀴에 말 하나만 맞춘다: 요청이 줄줄이 시간을 넘겨도 루프가 종료 신호를 제때 본다. 맞출 말이 있었으면 true.
  async step(): Promise<boolean> {
    const rest = this.ports.discord();
    if (!rest) return false;
    const now = this.ports.now();
    const rows = (await this.ports.db.query<{ key: string; value: Row }>(`SELECT key, value FROM controls WHERE key LIKE '${KEY}%' AND ${DUE} ORDER BY key`, [now])).rows
      .map(({ key, value }) => ({ message: key.slice(KEY.length), row: value }));
    if (!rows.length || await this.ports.store.discordPauseUntil() > now) return false;
    const facts = await this.#facts(rows.map(({ message }) => message));
    await this.#lookPassedOver([...facts].flatMap(([message, { replies }]) => replies.length ? [] : [message]), now);
    for (const { message, row } of rows) {
      const goal = goalOf(facts.get(message), row, this.#passedOver.has(message), now);
      if (goal === 'waiting' && (row.eyes === 'on' || row.told)) continue;
      if (goal === 'quiet' && row.eyes === 'none' && row.told) continue;
      // quiet의 told는 지우기 전에 적는다. 👀를 지우는 사이 새 답이 열려 다시 기다리게 돼도 👀를 또 달지 않는다.
      const lease = await this.#claim(message, row, goal === 'quiet' ? { told: true } : goal === 'waiting' && !row.owed ? { eyes: 'maybe' } : {});
      if (lease === null) continue;
      const held = { message, row, lease };
      try {
        if (goal === 'waiting') await (row.owed ? this.#tell(held, row.owed, row.eyes) : this.#receive(rest, held));
        // 접수를 알린 적 없이 끝났다. 붙었을 수 있는 👀가 있으면 행이 남아 다음 바퀴가 지운다.
        else if (goal === 'cleared' && !row.seen && !row.told) await this.#tell(held, row.owed ?? 'ended', row.eyes);
        else await this.#settle(rest, held, goal);
      }
      catch (error) { this.ports.log('front_reaction_failed', errorInfo(error)); }
      return true;
    }
    return false;
  }

  metrics(): string {
    return FALLBACK_REASONS.map(reason => `homelab_bot_front_ack_fallback_total{reason="${reason}"} ${this.#fallbacks.get(reason) ?? 0}\n`).join('')
      + OPS.flatMap(op => RESULTS.map(result => `homelab_bot_front_reaction_total{op="${op}",result="${result}"} ${this.#results.get(`${op}|${result}`) ?? 0}\n`)).join('');
  }

  // 말마다의 입력과 그 답 글들. 한 문장이라 둘은 같은 때의 값이다.
  async #facts(messages: string[]): Promise<Map<string, Facts>> {
    const rows = (await this.ports.db.query<{ message_id: string; expires_at: string; ended: boolean; withdrawn: boolean; revoked: boolean;
      reply: string | null; purpose: string; state: string; outcome: string | null; received_at: string; settled_at: string | null }>(
      "SELECT i.message_id, i.expires_at::text AS expires_at, (i.outcome IS NOT NULL AND i.outcome <> 'queued') AS ended,"
      + ' EXISTS (SELECT 1 FROM front_input_cancels c WHERE c.input_job_id = i.job_id) AS withdrawn,'
      + ' EXISTS (SELECT 1 FROM denied_actors d WHERE d.actor_id = i.actor_id) AS revoked,'
      + ' o.job_id AS reply, o.purpose, o.state, o.outcome, o.received_at::text AS received_at, o.settled_at::text AS settled_at FROM front_input_jobs i'
      + " LEFT JOIN front_output_jobs o ON o.input_job_id = i.job_id AND o.action = 'reply_candidate'"
      + ' WHERE i.message_id = ANY($1::text[])', [messages])).rows;
    const found = new Map<string, Facts>();
    for (const row of rows) {
      let facts = found.get(row.message_id);
      if (!facts) found.set(row.message_id, facts = { expiresAt: Number(row.expires_at), ended: row.ended, withdrawn: row.withdrawn, revoked: row.revoked, replies: [] });
      if (row.reply !== null) facts.replies.push({ jobId: row.reply, purpose: row.purpose, state: row.state, outcome: row.outcome, receivedAt: Number(row.received_at), settledAt: row.settled_at === null ? null : Number(row.settled_at) });
    }
    return found;
  }
  // 답 없이 넘어간 입력은 감독이 알려 오지 않아 뒤의 입력에 온 답 글(시작 글도)로 안다. 판단과 여유는 waitingInputs(front-input-jobs.ts)와 같다.
  async #lookPassedOver(unanswered: string[], now: number): Promise<void> {
    if (!unanswered.length || now - this.#passedOverAt < PASSED_OVER_LOOK_MS) return;
    this.#passedOver = new Set((await this.ports.db.query<{ message_id: string }>('SELECT message_id FROM front_input_jobs WHERE message_id = ANY($1::text[])'
      + ' AND settled_at < (SELECT max(i.created_at) FROM front_output_jobs o JOIN front_input_jobs i ON i.job_id = o.input_job_id'
      + " WHERE o.action = 'reply_candidate' AND o.received_at <= $2)", [unanswered, now - PASSED_OVER_AFTER_MS])).rows.map(row => row.message_id));
    this.#passedOverAt = now;
  }

  // 행을 쥔다. 👀를 달 때는 붙었을 수 있다고 먼저 적는다: 요청 뒤에 죽어도 끝에서 지운다.
  // 발송기(noteReplyKind)와 거절 안내(takeBackAck)는 행을 읽은 뒤 입력과 답 글의 상태를 읽기 전에 행을 바꿀 수 있다. 행 전체가 읽은 그대로일 때만 쥔다:
  // 옛 행과 새 상태를 합치면 실패 안내가 답으로 보이거나, 거둔 접수 글을 알린 것으로 쳐 아무 글도 남지 않는다. 바뀌었으면 다음 바퀴가 새로 판단한다.
  async #claim(message: string, row: Row, patch: Partial<Row>): Promise<string | null> {
    const now = this.ports.now();
    const lease = randomUUID();
    const held = (await this.ports.db.query('UPDATE controls SET value = value || $3::jsonb WHERE key = $1 AND value = $2::jsonb RETURNING key',
      [KEY + message, JSON.stringify(row), JSON.stringify({ next: now + LEASE_MS, lease, ...patch })])).rows.length === 1;
    return held ? lease : null;
  }
  // 이 바퀴가 바꾼 칸만 덮는다. kinds는 그 사이 발송기가 더했을 수 있다.
  async #write(held: Held, patch: Partial<Row>, db: Pick<Database, 'query'> = this.ports.db): Promise<boolean> {
    return (await db.query("UPDATE controls SET value = (value - 'lease') || $3::jsonb WHERE key = $1 AND value->>'lease' = $2 RETURNING key",
      [KEY + held.message, held.lease, JSON.stringify(patch)])).rows.length === 1;
  }
  async #drop(held: Held, db: Pick<Database, 'query'> = this.ports.db): Promise<boolean> {
    return (await db.query("DELETE FROM controls WHERE key = $1 AND value->>'lease' = $2 RETURNING key", [KEY + held.message, held.lease])).rows.length === 1;
  }

  async #receive(rest: Pick<DiscordRest, 'addReaction'>, held: Held): Promise<void> {
    const { row } = held;
    try { await rest.addReaction(row.channel, held.message, FRONT_MARKS.received); } catch (error) {
      if (error instanceof DiscordRejected) {
        this.#count('add_received', 'rejected');
        return this.#tell(held, error.status === 403 ? 'forbidden' : error.status === 404 ? 'not_found' : 'rejected', row.eyes);
      }
      // 글은 다른 전송으로 나가므로 반응만 401이면 닿는다. 토큰이 정말 죽었으면 글도 발송함에서 기다린다.
      if (error instanceof DiscordUnauthorized) return this.#tell(held, 'unauthorized', row.eyes);
      const now = this.ports.now();
      if (error instanceof RateLimited) {
        // 전체 제한에는 대신할 글도 나가지 못한다. 풀린 뒤 👀를 단다.
        const until = await this.#limited(error);
        if (!error.global && until > row.since + MARK_WITHIN_MS) return this.#tell(held, 'rate_limited', row.eyes);
        await this.#write(held, { eyes: row.eyes, next: until });
        return;
      }
      const attempt = row.attempt + 1;
      const next = now + retryAfter(attempt);
      if (attempt >= ADD_ATTEMPTS || next > row.since + MARK_WITHIN_MS) return this.#tell(held, 'unknown', 'maybe');
      await this.#write(held, { attempt, next });
      return;
    }
    this.#count('add_received', 'ok');
    await this.#write(held, { eyes: 'on', seen: true, attempt: 0, next: 0 });
  }

  // 접수 글로 대신한다. 행의 표시와 글을 한 트랜잭션에 적고 글의 키가 말마다 하나라, 다시 떠도 한 번만 나간다. 답이나 안내가 이미 보였으면 표시만 한다.
  // 거절 안내가 아직 끝나지 않았으면 행을 두고 다음에 다시 본다.
  async #tell(held: Held, reason: FallbackReason, eyes: Row['eyes']): Promise<void> {
    // 지울 👀도 달 ✅도 없으면 행을 남길 까닭이 없다.
    const done = eyes === 'none' && !ANSWER_MARK_POSSIBLE.has(reason);
    const told = await this.ports.db.transaction(async tx => {
      // 감독의 거절이 같은 때 적히면 거절 안내와 접수 글이 서로를 보지 못하고 둘 다 나간다. 입력 행을 잠가 차례를 세운다.
      await tx.query('SELECT 1 FROM front_input_jobs WHERE message_id = $1 FOR UPDATE', [held.message]);
      const input = await inputByMessage(tx, held.message);
      if (!input) throw new Error('front_input_jobs_malformed');
      const now = this.ports.now();
      const due = await ackDue(tx, input, now);
      if (due === 'later') {
        // 끝난 부탁은 까닭을 적지 않는다: 그사이 새 답이 열리면 👀를 다시 단다.
        await this.#write(held, { eyes, next: now + NOTICE_LOOK_MS, ...(reason === 'ended' ? {} : { owed: reason }) }, tx);
        return false;
      }
      if (!await (done ? this.#drop(held, tx) : this.#write(held, { told: true, eyes, attempt: 0, next: 0 }, tx)) || due === 'no') return false;
      // 게시자가 보내기 직전에 지금 정책으로 다시 인가하고 판을 덮어쓴다.
      await this.ports.store.enqueue({ key: ACK_KEY + held.message, actor: input.actorId, scope: inputScope(input), revision: 'at-send',
        payload: { kind: 'message', channel: input.channelId, content: ACCEPTED_TEXT, classification: 'safe_summary', replyTo: held.message } }, tx);
      return true;
    });
    if (!told) return;
    this.#fallbacks.set(reason, (this.#fallbacks.get(reason) ?? 0) + 1);
    this.ports.log('front_ack_fallback', { reason });
  }

  // 👀를 지우고, 답했으면 ✅를 단 뒤 행을 지운다(quiet면 남긴다). 중간에 죽으면 처음부터 다시 해도 결과가 같다.
  async #settle(rest: Pick<DiscordRest, 'addReaction' | 'removeOwnReaction'>, held: Held, goal: Exclude<Goal, 'waiting'>): Promise<void> {
    const { row, message } = held;
    const quiet = goal === 'quiet';
    if (row.eyes !== 'none' && !await this.#request(held, 'remove_received', row.eyes, () => rest.removeOwnReaction(row.channel, message, FRONT_MARKS.received), quiet)) return;
    if (quiet) { await this.#write(held, { eyes: 'none', attempt: 0, next: 0 }); return; }
    // 👀를 지우는 요청을 기다리는 사이 관리자가 부탁을 거뒀을 수 있다.
    if (goal === 'answered' && !calledOff((await this.#facts([message])).get(message)) && !await this.#request(held, 'add_answered', 'none', () => rest.addReaction(row.channel, message, FRONT_MARKS.answered))) return;
    await this.#drop(held);
  }
  // 다음으로 넘어가도 되면 true. 아니면 다시 할 때(eyes는 그때의 👀)를 적었거나 행을 놓았다. keep이면 횟수를 다 써도 놓지 않고 처음부터 다시 센다.
  async #request(held: Held, op: Op, eyes: Row['eyes'], send: () => Promise<void>, keep = false): Promise<boolean> {
    try { await send(); } catch (error) {
      if (error instanceof DiscordRejected) {
        // 붙었는지 모르던 👀가 없다는 답은 바라던 결과다.
        this.#count(op, eyes === 'maybe' && error.status === 404 ? 'ok' : 'rejected');
        return true;
      }
      if (error instanceof RateLimited) { await this.#write(held, { eyes, next: await this.#limited(error) }); return false; }
      if (error instanceof DiscordUnauthorized) { await this.#write(held, { eyes, next: this.ports.now() + UNAUTHORIZED_RETRY_MS }); return false; }
      const attempt = held.row.attempt + 1;
      if (attempt >= SETTLE_ATTEMPTS && keep) await this.#write(held, { eyes, attempt: 0, next: this.ports.now() + RETRY_MAX_MS });
      else if (attempt >= SETTLE_ATTEMPTS) { this.#count(op, 'abandoned'); await this.#drop(held); }
      else await this.#write(held, { eyes, attempt, next: this.ports.now() + retryAfter(attempt) });
      return false;
    }
    this.#count(op, 'ok');
    return true;
  }
  // 채널 한정 제한은 적지 않는다: 그 기록은 같은 채널의 답 게시까지 멈추는데, 반응과 글의 제한은 따로다.
  async #limited(error: RateLimited): Promise<number> {
    if (error.global) await this.ports.store.recordRateLimit(error);
    return this.ports.now() + Math.max(RETRY_MIN_MS, error.retryAfterMs);
  }
  #count(op: Op, result: Result): void {
    const key = `${op}|${result}`;
    this.#results.set(key, (this.#results.get(key) ?? 0) + 1);
    if (result !== 'ok') this.ports.log('front_reaction_dropped', { op, result });
  }
}
const retryAfter = (attempt: number) => Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (attempt - 1));
