// 현관이 부탁받은 말에 다는 반응. 받으면 👀, 답의 마지막 쪽이 게시로 확정되면 👀를 지우고 ✅를 단다. 답 없이 끝나면 👀만 지운다.
// 말 입구(front-intake.ts)는 행 하나만 적고, 반응 요청은 이 모듈의 루프만 보낸다. 그래서 반응이 느리거나 실패해도 부탁이 감독으로 가는 일은 기다리지 않는다.
// 끝났는지는 옮겨 적지 않고 입력·취소·답 글의 표(033·034)에서 읽는다. 봇이 꺼진 사이나 대조로 확정된 답도 다음 바퀴가 같은 판단으로 정리한다.
import { randomUUID } from 'node:crypto';
import { DiscordRejected, DiscordUnauthorized, RateLimited } from './contracts.js';
import type { Database } from './database.js';
import type { DiscordRest } from './discord.js';
import { inputByMessage, inputScope, PASSED_OVER_AFTER_MS } from './front-input-jobs.js';
import { REPLY_NOTICE_TEXT } from './front-reply-notice.js';
import { errorInfo } from './log.js';
import type { Log } from './log.js';
import { REACTIONS } from './reactions.js';
import type { Store } from './store.js';

export const FRONT_MARKS = Object.freeze({ received: REACTIONS.received[0], answered: '✅' });
// 👀를 달지 못할 때 대신 내는 접수 글.
export const ACCEPTED_TEXT = '부탁을 받았어요.';

// 행은 controls에 둔다. 함정: 머리를 `reaction:`으로 시작하면 옛 대화 경로의 동기화(reactions.ts)가 자기 행으로 읽는다.
const KEY = 'front-reaction:';
// 행 하나를 맞추는 동안 쥐는 시간. 요청 둘의 전송 제한보다 길어야 다른 봇이 같은 행을 함께 바꾸지 않는다.
const LEASE_MS = 30_000;
// 받은 뒤 이 안에 👀를 달지 못하면 글로 대신한다.
export const MARK_WITHIN_MS = 30_000;
// 결과를 모르는 실패를 다시 하는 횟수. 끝의 정리는 더 오래 한다: 놓으면 끝난 부탁에 👀가 남는다.
export const ADD_ATTEMPTS = 3;
export const SETTLE_ATTEMPTS = 16;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 600_000;
// 401 뒤에는 이 프로세스의 Discord 요청이 모두 멈춘다(discordHttpApi).
const UNAUTHORIZED_RETRY_MS = 60_000;
// 시작 알림 뒤에 답이 오지 않을 때 👀를 거두기까지. 본체가 결과를 기다리는 가장 긴 시간(변경과 리뷰를 이어서 할 때)보다 길다.
export const FOLLOW_UP_MS = 2 * 3_600_000;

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
// 함정: 감독은 시작 알림도 답과 같은 purpose로 보내 선로의 값으로는 갈리지 않는다. 시작 알림은 모델이 쓰므로 본체 지시가 넣으라는 말(시작했다는 것,
// 길면 몇 분)로 알아본다. 못 알아보면 ✅가 조사가 끝나기 전에 달리고, 답을 시작 알림으로 잘못 보면 ✅ 없이 FOLLOW_UP_MS 뒤 👀만 지워진다.
export function replyKind(text: string): ReplyKind {
  const said = text.trim();
  if (said === REPLY_NOTICE_TEXT.secret || NOT_ANSWERED.some(head => said.startsWith(head))) return 'failed';
  if (Array.from(said).length > START_MAX_CHARS) return 'answer';
  return STARTED.test(said) || (LONGEST.test(said) && WORKING.test(said)) ? 'start' : 'answer';
}

// eyes: maybe는 요청을 시작했지만 붙었는지 모른다는 뜻이다. 없는 반응을 지우는 것은 무해하므로 끝에서 on과 똑같이 지운다.
// told: 접수 글로 대신했다. kinds: 보통 답이 아닌 답 글의 작업 ID와 갈래.
interface Row { channel: string; since: number; next: number; attempt: number; eyes: 'none' | 'maybe' | 'on'; told?: boolean; kinds?: Record<string, ReplyKind> }

// 접수한 말 하나를 적는다. 입력 행이 커밋된 뒤에 부른다.
export async function expectReaction(db: Pick<Database, 'query'>, message: { id: string; channel: string }, now: number): Promise<void> {
  const row: Row = { channel: message.channel, since: now, next: 0, attempt: 0, eyes: 'none' };
  await db.query('INSERT INTO controls VALUES ($1,$2) ON CONFLICT DO NOTHING', [KEY + message.id, JSON.stringify(row)]);
}
// 보통 답이 아닌 답 글을 적는다. 글은 발송기의 메모리에만 있으므로 보내기 전에 발송기가 부른다.
export async function noteReplyKind(db: Pick<Database, 'query'>, message: string, jobId: string, kind: ReplyKind): Promise<void> {
  if (kind === 'answer') return;
  await db.query("UPDATE controls SET value = value || jsonb_build_object('kinds', COALESCE(value->'kinds', '{}'::jsonb) || jsonb_build_object($2::text, $3::text)) WHERE key = $1",
    [KEY + message, jobId, kind]);
}

interface Reply { jobId: string; state: string; outcome: string | null; settledAt: number | null }
interface Facts { expiresAt: number; ended: boolean; withdrawn: boolean; revoked: boolean; passedOver: boolean; replies: Reply[] }
type Goal = 'waiting' | 'answered' | 'cleared';

function goalOf(facts: Facts | undefined, row: Row, now: number): Goal {
  if (!facts || facts.revoked) return 'cleared';
  const kindOf = (reply: Reply) => row.kinds?.[reply.jobId] ?? 'answer';
  const open = facts.replies.some(reply => reply.state === 'open');
  // posted는 마지막 쪽까지 sent일 때만 적힌다(front-reply-sender.ts).
  const answered = facts.replies.some(reply => reply.outcome === 'posted' && kindOf(reply) === 'answer');
  if (answered && (!open || facts.withdrawn)) return 'answered';
  if (facts.withdrawn || facts.ended) return 'cleared';
  if (open) return 'waiting';
  if (facts.replies.some(reply => kindOf(reply) !== 'start') || now >= facts.expiresAt || facts.passedOver) return 'cleared';
  const started = facts.replies.map(reply => reply.settledAt ?? 0);
  return started.length && now - Math.max(...started) >= FOLLOW_UP_MS ? 'cleared' : 'waiting';
}

// 다른 키의 값을 숫자로 바꾸지 않게 형 변환은 CASE 안에서만 한다(실행기는 WHERE의 차례를 보장하지 않는다).
const DUE = "CASE WHEN jsonb_typeof(value->'next') = 'number' THEN (value->>'next')::bigint <= $1 ELSE false END";
const FALLBACK_REASONS = ['forbidden', 'not_found', 'rejected', 'rate_limited', 'unknown'] as const;
type FallbackReason = typeof FALLBACK_REASONS[number];
const OPS = ['add_received', 'remove_received', 'add_answered'] as const;
type Op = typeof OPS[number];
const RESULTS = ['ok', 'rejected', 'abandoned'] as const;
type Result = typeof RESULTS[number];

export interface FrontReactionPorts {
  db: Pick<Database, 'query' | 'transaction'>;
  store: Pick<Store, 'enqueue' | 'discordPauseUntil' | 'recordRateLimit'>;
  // 첫 READY 뒤에만 있다.
  discord: () => Pick<DiscordRest, 'addReaction' | 'removeOwnReaction'> | undefined;
  now: () => number;
  log: Log;
}
interface Held { message: string; row: Row; lease: string }

export class FrontReactions {
  readonly #fallbacks = new Map<FallbackReason, number>();
  readonly #results = new Map<string, number>();
  constructor(private readonly ports: FrontReactionPorts) {}

  // 한 바퀴에 말 하나만 맞춘다: 요청이 줄줄이 시간을 넘겨도 루프가 종료 신호를 제때 본다. 맞출 말이 있었으면 true.
  async step(): Promise<boolean> {
    const rest = this.ports.discord();
    if (!rest) return false;
    const now = this.ports.now();
    const rows = (await this.ports.db.query<{ key: string; value: Row }>(`SELECT key, value FROM controls WHERE key LIKE '${KEY}%' AND ${DUE} ORDER BY key`, [now])).rows
      .map(({ key, value }) => ({ message: key.slice(KEY.length), row: value }));
    if (!rows.length || await this.ports.store.discordPauseUntil() > now) return false;
    const facts = await this.#facts(rows.map(({ message }) => message), now);
    for (const { message, row } of rows) {
      const goal = goalOf(facts.get(message), row, now);
      if (goal === 'waiting' && (row.eyes === 'on' || row.told)) continue;
      const lease = await this.#claim(message, row, goal === 'waiting');
      if (lease === null) continue;
      const held = { message, row, lease };
      try { await (goal === 'waiting' ? this.#receive(rest, held) : this.#settle(rest, held, goal === 'answered')); }
      catch (error) { this.ports.log('front_reaction_failed', errorInfo(error)); }
      return true;
    }
    return false;
  }

  metrics(): string {
    return FALLBACK_REASONS.map(reason => `homelab_bot_front_ack_fallback_total{reason="${reason}"} ${this.#fallbacks.get(reason) ?? 0}\n`).join('')
      + OPS.flatMap(op => RESULTS.map(result => `homelab_bot_front_reaction_total{op="${op}",result="${result}"} ${this.#results.get(`${op}|${result}`) ?? 0}\n`)).join('');
  }

  async #facts(messages: string[], now: number): Promise<Map<string, Facts>> {
    // 답 없이 넘어간 입력은 감독이 알려 오지 않아 뒤의 입력에 온 답으로 안다. 판단과 여유는 waitingInputs(front-input-jobs.ts)와 같다.
    const inputs = (await this.ports.db.query<{ message_id: string; job_id: string; expires_at: string; ended: boolean; withdrawn: boolean; revoked: boolean; passed_over: boolean }>(
      'WITH answered AS (SELECT max(i.created_at) AS at FROM front_output_jobs o JOIN front_input_jobs i ON i.job_id = o.input_job_id'
      + " WHERE o.action = 'reply_candidate' AND o.purpose = 'answer' AND o.received_at <= $2)"
      + " SELECT i.message_id, i.job_id, i.expires_at::text AS expires_at, (i.outcome IS NOT NULL AND i.outcome <> 'queued') AS ended,"
      + ' EXISTS (SELECT 1 FROM front_input_cancels c WHERE c.input_job_id = i.job_id) AS withdrawn,'
      + ' EXISTS (SELECT 1 FROM denied_actors d WHERE d.actor_id = i.actor_id) AS revoked,'
      + ' (i.settled_at < (SELECT at FROM answered)) IS TRUE AS passed_over FROM front_input_jobs i WHERE i.message_id = ANY($1::text[])',
      [messages, now - PASSED_OVER_AFTER_MS])).rows;
    const replies = (await this.ports.db.query<{ input_job_id: string; job_id: string; state: string; outcome: string | null; settled_at: string | null }>(
      'SELECT input_job_id, job_id, state, outcome, settled_at::text AS settled_at FROM front_output_jobs'
      + " WHERE action = 'reply_candidate' AND purpose = 'answer' AND input_job_id = ANY($1::text[])", [inputs.map(input => input.job_id)])).rows;
    return new Map(inputs.map(input => [input.message_id, { expiresAt: Number(input.expires_at), ended: input.ended, withdrawn: input.withdrawn, revoked: input.revoked,
      passedOver: input.passed_over, replies: replies.filter(reply => reply.input_job_id === input.job_id)
        .map(reply => ({ jobId: reply.job_id, state: reply.state, outcome: reply.outcome, settledAt: reply.settled_at === null ? null : Number(reply.settled_at) })) }]));
  }

  // 행을 쥔다. 👀를 달 때는 붙었을 수 있다고 먼저 적는다: 요청 뒤에 죽어도 끝에서 지운다.
  async #claim(message: string, row: Row, adding: boolean): Promise<string | null> {
    const now = this.ports.now();
    const lease = randomUUID();
    const held = (await this.ports.db.query(`UPDATE controls SET value = value || $4::jsonb WHERE key = $2 AND value->>'eyes' = $3 AND ${DUE} RETURNING key`,
      [now, KEY + message, row.eyes, JSON.stringify({ next: now + LEASE_MS, lease, ...(adding ? { eyes: 'maybe' } : {}) })])).rows.length === 1;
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
      const now = this.ports.now();
      // 대신할 글도 같은 까닭(토큰, 전체 제한)으로 나가지 못한다. 풀린 뒤 👀를 단다.
      if (error instanceof DiscordUnauthorized) { await this.#write(held, { eyes: row.eyes, next: now + UNAUTHORIZED_RETRY_MS }); return; }
      if (error instanceof RateLimited) {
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
    await this.#write(held, { eyes: 'on', attempt: 0, next: 0 });
  }

  // 접수 글로 대신한다. 행의 표시와 글을 한 트랜잭션에 적고 글의 키가 말마다 하나라, 다시 떠도 한 번만 나간다.
  async #tell(held: Held, reason: FallbackReason, eyes: Row['eyes']): Promise<void> {
    // 거절된 채널에는 ✅도 달 수 없다. 지울 👀가 없으면 행을 남길 까닭이 없다.
    const done = eyes === 'none' && reason !== 'rate_limited';
    const told = await this.ports.db.transaction(async tx => {
      if (!await (done ? this.#drop(held, tx) : this.#write(held, { told: true, eyes, attempt: 0, next: 0 }, tx))) return false;
      const input = await inputByMessage(tx, held.message);
      if (!input) throw new Error('front_input_jobs_malformed');
      // 게시자가 보내기 직전에 지금 정책으로 다시 인가하고 판을 덮어쓴다.
      await this.ports.store.enqueue({ key: `front:${held.message}`, actor: input.actorId, scope: inputScope(input), revision: 'at-send',
        payload: { kind: 'message', channel: input.channelId, content: ACCEPTED_TEXT, classification: 'safe_summary', replyTo: held.message } }, tx);
      return true;
    });
    if (!told) return;
    this.#fallbacks.set(reason, (this.#fallbacks.get(reason) ?? 0) + 1);
    this.ports.log('front_ack_fallback', { reason });
  }

  // 👀를 지우고, 답했으면 ✅를 단 뒤 행을 지운다. 중간에 죽으면 처음부터 다시 해도 결과가 같다.
  async #settle(rest: Pick<DiscordRest, 'addReaction' | 'removeOwnReaction'>, held: Held, answered: boolean): Promise<void> {
    const { row, message } = held;
    if (row.eyes !== 'none' && !await this.#request(held, 'remove_received', row.eyes, () => rest.removeOwnReaction(row.channel, message, FRONT_MARKS.received))) return;
    if (answered && !await this.#request(held, 'add_answered', 'none', () => rest.addReaction(row.channel, message, FRONT_MARKS.answered))) return;
    await this.#drop(held);
  }
  // 다음으로 넘어가도 되면 true. 아니면 다시 할 때(eyes는 그때의 👀)를 적었거나 행을 놓았다.
  async #request(held: Held, op: Op, eyes: Row['eyes'], send: () => Promise<void>): Promise<boolean> {
    try { await send(); } catch (error) {
      if (error instanceof DiscordRejected) {
        // 붙었는지 모르던 👀가 없다는 답은 바라던 결과다.
        this.#count(op, eyes === 'maybe' && error.status === 404 ? 'ok' : 'rejected');
        return true;
      }
      if (error instanceof RateLimited) { await this.#write(held, { eyes, next: await this.#limited(error) }); return false; }
      if (error instanceof DiscordUnauthorized) { await this.#write(held, { eyes, next: this.ports.now() + UNAUTHORIZED_RETRY_MS }); return false; }
      const attempt = held.row.attempt + 1;
      if (attempt >= SETTLE_ATTEMPTS) { this.#count(op, 'abandoned'); await this.#drop(held); }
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
