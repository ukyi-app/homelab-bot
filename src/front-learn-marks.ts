// 배움 표시. 감독에 배운 문장을 물어, 근거가 된 관리자의 말에 📝를 단다. 그 말에서 배운 문장이 모두 지워지면 뗀다.
// 행은 controls에 말마다 하나(LEARN_MARK_KEY)이고 번호와, 달 것인지(add) 달기를 마쳤는지(on)만 적는다. 문장은 묶음과 함께 메모리에서 버린다.
// 떼는 근거는 묶음의 erase뿐이다. 모름과 held는 물론이고, notes에서 빠진 것도 기한이 지났거나 병합된 것일 수 있어 지운 것으로 읽지 않는다.
import { randomUUID } from 'node:crypto';
import { Denied, DiscordRejected, DiscordUnauthorized, RateLimited } from './contracts.js';
import type { Clock } from './contracts.js';
import type { Database } from './database.js';
import type { DiscordRest } from './discord.js';
import { holdInput, inputByMessage, inputScope, withdrawnSql } from './front-input-jobs.js';
import { LEARN_MARK_KEY, LEARN_PULL_KEY } from './front-learn-types.js';
import type { LearnedBundle, LearnedPort, LearnedRead, LearnMarkRow } from './front-learn-types.js';
import { ADD_ATTEMPTS, DUE, LEASE_MS, retryAfter, UNAUTHORIZED_RETRY_MS } from './front-reactions.js';
import { errorInfo } from './log.js';
import type { Log } from './log.js';
import { LEARNED_ASK_MAX } from './olive-control-limits.js';
import type { PolicyGate } from './policy.js';
import type { Store } from './store.js';

export const LEARN_MARK = '\u{1F4DD}';
// 답이 나갔는지 보고 남은 표시를 다는 간격.
export const LEARN_LOOK_MS = 15_000;
// 새 답이 없어도 다시 묻는 간격. 관리자가 지운 것은 답 없이도 생긴다.
export const LEARN_ASK_MS = 600_000;
// 단 표시의 행을 두는 기간. 문장의 기한(30일)보다 길어야 기다리는 문장의 표시를 처음 본 것으로 읽어 다시 달지 않는다.
export const LEARN_MARK_KEEP_MS = 31 * 86_400_000;

// ledger는 이 행의 번호를 본 장부의 표식이다. 장부가 달라졌으면 그 번호가 erase에 있어도 떼지 않는다.
// maybe는 달라는 요청을 시작했지만 붙었는지 모른다는 뜻이다. lease는 이 행의 요청을 보내는 중인 봇의 것이고 next까지 쥔다.
type MarkRow = LearnMarkRow & { ledger: string; lease?: string };
type Rest = Pick<DiscordRest, 'addReaction' | 'removeOwnReaction'>;
type Db = Pick<Database, 'query'>;
type Row = { key: string; value: MarkRow };

const OPS = ['add', 'remove'] as const;
type Op = typeof OPS[number];
const RESULTS = ['ok', 'rejected', 'abandoned'] as const;
const READS = ['bundle', 'held', 'unknown'] as const satisfies readonly LearnedRead['kind'][];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MARKS = `key LIKE '${LEARN_MARK_KEY}%'`;
// 행을 만들 말인가. i는 front_input_jobs의 별칭이다. 경보가 맡긴 진단에도 메시지 ID가 있어 출처를 본다. 달아도 되는지는 보내기 직전에 #allowed가 정한다.
const MARKABLE = `i.source = 'admin' AND NOT ${withdrawnSql('i.job_id')} AND NOT EXISTS (SELECT 1 FROM denied_actors d WHERE d.actor_id = i.actor_id)`;

export interface FrontLearnMarksPorts {
  db: Pick<Database, 'query' | 'transaction'>;
  store: Pick<Store, 'discordPauseUntil' | 'recordRateLimit'>;
  gate: PolicyGate;
  link: { agreed(): boolean };
  learned: LearnedPort;
  discord: () => Rest | undefined;
  now: Clock;
  log: Log;
  shutdown: AbortSignal;
}

export class FrontLearnMarks {
  #posted: string | null | undefined;
  #askedAt = -Infinity;
  // 나머지 표시를 돌아가며 물을 때 마지막으로 물은 행의 키.
  #cursor = '';
  // 저장하지 못한 묶음의 번호. 다음 물음 전에 병합된 번호는 notes에서 빠져, 이것이 없으면 행에 적힌 번호만 보고 살아 있는 문장의 표시를 뗀다.
  #unwritten: { ledger: string; byInput: Map<string, string[]> } | undefined;
  readonly #counts = new Map<string, number>();
  constructor(private readonly ports: FrontLearnMarksPorts) {}

  async step(): Promise<void> {
    const { db, store, now, log, shutdown } = this.ports;
    await db.query(`DELETE FROM controls WHERE ${MARKS} AND CASE WHEN value->>'step' = 'on' THEN (value->>'since')::numeric <= $1 ELSE false END`, [now() - LEARN_MARK_KEEP_MS]);
    // 묻기가 실패해도 적어 둔 표시는 단다.
    let gone: Row[] = [];
    try { gone = await this.#look(); } catch (error) { log('front_learn_mark_failed', errorInfo(error)); }
    const due = (await db.query<Row>(`SELECT key, value FROM controls WHERE ${MARKS} AND value->>'step' = 'add' AND ${DUE} ORDER BY (value->>'next')::bigint, key`, [now()])).rows;
    const rest = this.ports.discord();
    if (!rest || !gone.length && !due.length || await store.discordPauseUntil() > now()) return;
    for (const [op, rows] of [['remove', gone], ['add', due]] as const) for (const row of rows) {
      if (shutdown.aborted) return;
      try { if (!await this.#send(rest, op, row)) return; } catch (error) { log('front_learn_mark_failed', errorInfo(error)); }
    }
  }

  metrics(): string {
    const line = (name: string, labels: string) => `${name}{${labels}} ${this.#counts.get(labels) ?? 0}\n`;
    return READS.map(result => line('homelab_bot_learn_fetch_total', `result="${result}"`)).join('')
      + OPS.flatMap(op => RESULTS.map(result => line('homelab_bot_learn_mark_total', `op="${op}",result="${result}"`))).join('');
  }

  // 물을 때면 묻고, 받은 묶음이 떼라는 행을 돌려준다. 떼기는 적어 두지 않고 이 바퀴에서만 보낸다: 나중에 보내면 그사이 다시 배웠거나 장부가 바뀐 말의 표시를 뗀다.
  async #look(): Promise<Row[]> {
    const { db, link, learned, now } = this.ports;
    // 연결이 없으면 물을 까닭을 그대로 둔다: 이어지면 바로 묻는다.
    if (!link.agreed()) return [];
    const posted = (await db.query<{ at: string | null }>("SELECT max(settled_at)::text AS at FROM front_output_jobs WHERE action = 'reply_candidate' AND outcome = 'posted'")).rows[0]!.at;
    const at = now();
    if (posted === this.#posted && at >= this.#askedAt && at - this.#askedAt < LEARN_ASK_MS) return [];
    const pull = await pullNotes(db);
    const { ask, cursor } = this.#pick((await db.query<Row>(`SELECT key, value FROM controls WHERE ${MARKS} ORDER BY key`)).rows, pull);
    // 닫은 PR의 번호를 알리는 것은 하루 PR의 일이다. 여기서도 실으면 확인된 번호를 비우는 쪽과 어긋나 같은 번호를 계속 보낸다.
    const read = await learned.fetch({ rejected: [], ask });
    // 모름도, 저장하지 못한 묶음도 한 번 물은 것이다. 답하지 않는 감독이나 잠긴 행 때문에 바퀴마다 되묻지 않는다.
    this.#posted = posted;
    this.#askedAt = at;
    this.#count(`result="${read.kind}"`);
    if (read.kind !== 'bundle') return [];
    const gone = await this.#record(read.bundle);
    this.#unwritten = undefined;
    this.#cursor = cursor;
    return gone;
  }

  // 열린 PR의 번호, 가장 최근에 단 표시, 나머지 표시의 차례로 채운다. 한 말의 번호는 나누지 않는다: 모두 한 묶음의 erase에 있어야 뗀다.
  #pick(rows: Row[], pull: readonly string[]): { ask: string[]; cursor: string } {
    const ask = new Set(pull.slice(0, LEARNED_ASK_MAX));
    const take = ({ value }: Row): boolean => {
      const more = value.notes.filter(id => !ask.has(id));
      if (ask.size + more.length > LEARNED_ASK_MAX) return false;
      for (const id of more) ask.add(id);
      return true;
    };
    const latest = rows.toSorted((a, b) => b.value.since - a.value.since)[0];
    if (latest) take(latest);
    let cursor = this.#cursor;
    for (const row of [...rows.filter(({ key }) => key > this.#cursor), ...rows.filter(({ key }) => key <= this.#cursor)]) {
      // 남은 자리에 들지 않는 말에서 멈춰 서면 그 뒤의 표시를 영영 묻지 않는다.
      if (!take(row)) return { ask: [...ask], cursor: cursor === this.#cursor ? row.key : cursor };
      cursor = row.key;
    }
    return { ask: [...ask], cursor };
  }

  // 묶음 하나를 행에 옮기고, 표시를 뗄 행을 돌려준다. 반응 요청은 여기서 보내지 않는다.
  async #record(bundle: LearnedBundle): Promise<Row[]> {
    const { db, now } = this.ports;
    const shown = new Set(bundle.notes.map(note => note.note_id));
    const erased = new Set(bundle.erase);
    const byInput = this.#unwritten?.ledger === bundle.ledger ? this.#unwritten.byInput : new Map<string, string[]>();
    this.#unwritten = { ledger: bundle.ledger, byInput };
    for (const { note_id: id, input_job_ids: [input] } of bundle.notes) byInput.set(input!, [...new Set([...byInput.get(input!) ?? [], id])]);
    return db.transaction(async tx => {
      const at = now();
      const gone: Row[] = [];
      const rows = (await tx.query<Row>(`SELECT key, value FROM controls WHERE ${MARKS} ORDER BY key FOR UPDATE`)).rows;
      const inputs = (await tx.query<{ job_id: string; message_id: string; channel_id: string; markable: boolean }>(
        `SELECT i.job_id, i.message_id, i.channel_id, (${MARKABLE}) AS markable FROM front_input_jobs i WHERE i.job_id = ANY($1::text[])`, [[...byInput.keys()]])).rows;
      const learned = new Map(inputs.map(input => [LEARN_MARK_KEY + input.message_id, { channel: input.channel_id, notes: byInput.get(input.job_id)!, markable: input.markable }]));
      for (const read of rows) {
        const row = read.value;
        // 이 말에서 배워 지금 기다리는 번호를 합쳐 본다: 묶음의 notes와 erase는 겹치지 않으므로 하나라도 살아 있으면 떼지 않는다.
        const notes = [...new Set([...row.notes, ...learned.get(read.key)?.notes ?? []])];
        learned.delete(read.key);
        if (row.ledger === bundle.ledger && notes.every(id => erased.has(id))) {
          // 달던 행이면 달기를 놓는다: 이번에 떼지 못해도 지운 문장의 표시를 다시 달지 않는다. 기다리는 행(보내는 중이거나 제한에 걸림)은 다음 묶음에서 뗀다.
          const next = row.step === 'on' ? row : row.maybe ? { ...row, step: 'on' as const } : null;
          if (next !== row) await swap(tx, read, next);
          if (next && row.next <= at) gone.push({ key: read.key, value: next });
          continue;
        }
        // 번호가 모두 이 장부에서 기다리는 문장이면 이 장부의 것이다.
        const ledger = notes.every(id => shown.has(id)) ? bundle.ledger : row.ledger;
        if (notes.length > row.notes.length || ledger !== row.ledger) await swap(tx, read, { ...row, notes, ledger });
      }
      for (const [key, { channel, notes, markable }] of learned) if (markable && notes.some(id => shown.has(id))) await tx.query('INSERT INTO controls(key, value) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING',
        [key, JSON.stringify({ channel, notes, since: at, next: 0, attempt: 0, step: 'add', ledger: bundle.ledger } satisfies MarkRow)]);
      return gone;
    });
  }

  // 행 하나의 요청을 보내고 결과를 적는다. 이어서 보내도 같은 까닭으로 막힐 실패면 false다.
  async #send(rest: Rest, op: Op, read: Row): Promise<boolean> {
    const { db, store, now } = this.ports;
    const adding = op === 'add';
    const message = read.key.slice(LEARN_MARK_KEY.length);
    const { lease: _, ...row } = read.value;
    // 보내기 전에 적는다. 요청 뒤에 죽어도 붙었을 수 있는 행으로 남는다. 이미 달린 반응을 또 달거나 없는 반응을 지우는 것은 무해하다.
    const held: Row = { key: read.key, value: { ...row, next: now() + LEASE_MS, lease: randomUUID(), ...(adding ? { maybe: true } : {}) } };
    const claimed = await db.transaction(async tx => {
      if (!adding || await this.#allowed(tx, message)) return swap(tx, read, held.value);
      await swap(tx, read, row.maybe ? settled(row) : null);
      return false;
    });
    if (!claimed) return true;
    let failed: unknown;
    try { await (adding ? rest.addReaction(row.channel, message, LEARN_MARK) : rest.removeOwnReaction(row.channel, message, LEARN_MARK)); } catch (error) { failed = error; }
    if (failed instanceof RateLimited || failed instanceof DiscordUnauthorized) {
      if (failed instanceof RateLimited && failed.global) await store.recordRateLimit(failed);
      await swap(db, held, { ...row, next: now() + (failed instanceof RateLimited ? Math.max(1_000, failed.retryAfterMs) : UNAUTHORIZED_RETRY_MS) });
      return false;
    }
    const rejected = failed instanceof DiscordRejected;
    const attempt = row.attempt + 1;
    if (adding && failed && !rejected && attempt < ADD_ATTEMPTS) { await swap(db, held, { ...row, maybe: true, attempt, next: now() + retryAfter(attempt) }); return true; }
    // 말이나 반응이 없다는 답은 뗀 것과 같다. 그 밖에 떼지 못한 행은 남겨 다음 물음의 답으로 다시 정한다.
    const absent = failed instanceof DiscordRejected && failed.status === 404;
    this.#marked(op, !failed || absent && !adding ? 'ok' : rejected ? 'rejected' : 'abandoned');
    await swap(db, held, absent || !failed && !adding ? null : settled(row));
    return true;
  }

  // 지금도 표시를 달아도 되는 말인가. 입력을 잠그고 보므로 적히는 중인 취소와 잊기는 끝나기를 기다린다.
  // 잠그지 못하거나 정책을 읽지 못하면 던진다: 행은 그대로 남아 다음 바퀴에 다시 본다.
  async #allowed(tx: Database, message: string): Promise<boolean> {
    const job = await inputByMessage(tx, message);
    if (!job || (await holdInput(tx, job.jobId)).withdrawn) return false;
    try { await this.ports.gate.withDatabase(tx).authorize(job.actorId, inputScope(job)); return true; } catch (error) {
      if (error instanceof Denied) return false;
      throw error;
    }
  }

  #marked(op: Op, result: typeof RESULTS[number]): void {
    this.#count(`op="${op}",result="${result}"`);
    if (result !== 'ok') this.ports.log('front_learn_mark_dropped', { op, result });
  }
  #count(labels: string): void { this.#counts.set(labels, (this.#counts.get(labels) ?? 0) + 1); }
}

// 달기를 마친 행. 못 달고 놓은 것도 같다: 행이 있어야 다시 달지 않고, 붙었을지 모르는 표시를 번호가 erase에 들 때 뗀다.
function settled({ lease: _, maybe: __, ...row }: MarkRow): MarkRow { return { ...row, step: 'on', attempt: 0, next: 0 }; }

// 읽은 그대로인 행만 바꾼다. null이면 지운다. 그사이 바뀌었으면 false다.
async function swap(db: Db, { key, value }: Row, next: MarkRow | null): Promise<boolean> {
  const same = [key, JSON.stringify(value)];
  return (await (next ? db.query('UPDATE controls SET value = $3::jsonb WHERE key = $1 AND value = $2::jsonb RETURNING key', [...same, JSON.stringify(next)])
    : db.query('DELETE FROM controls WHERE key = $1 AND value = $2::jsonb RETURNING key', same))).rows.length === 1;
}

// 하루 PR의 상태에서 열린 PR의 번호만 읽는다. 쓰는 것은 front-learn-pull.ts다. 계약에 없는 꼴의 번호는 물음 전체를 못 싣게 하므로 거른다.
async function pullNotes(db: Db): Promise<string[]> {
  const value = (await db.query<{ value: unknown }>('SELECT value FROM controls WHERE key = $1', [LEARN_PULL_KEY])).rows[0]?.value as { pull?: unknown; notes?: unknown } | null | undefined;
  return typeof value?.pull === 'number' && Array.isArray(value.notes) ? value.notes.filter((id): id is string => typeof id === 'string' && UUID.test(id)) : [];
}
