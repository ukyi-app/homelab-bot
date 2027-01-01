// 배움 표시. 감독에 배운 문장을 물어, 근거가 된 관리자의 말에 📝를 단다. 그 말에서 배운 문장이 모두 지워지면 뗀다.
// 행은 controls에 말마다 하나(LEARN_MARK_KEY)이고 번호와 걸음만 적는다. 문장은 묶음과 함께 메모리에서 버린다.
// 떼는 근거는 묶음의 erase뿐이다. 모름과 held는 물론이고, notes에서 빠진 것도 기한이 지났거나 병합된 것일 수 있어 지운 것으로 읽지 않는다.
import { randomUUID } from 'node:crypto';
import { Denied, DiscordRejected, DiscordUnauthorized, RateLimited } from './contracts.js';
import type { Clock } from './contracts.js';
import type { Database } from './database.js';
import type { DiscordRest } from './discord.js';
import { holdInput, inputByMessage, inputScope, withdrawnSql } from './front-input-jobs.js';
import { LEARN_MARK_KEY, LEARN_PULL_KEY } from './front-learn-types.js';
import type { LearnedBundle, LearnedPort, LearnedRead, LearnMarkRow } from './front-learn-types.js';
import { ADD_ATTEMPTS, DUE, LEASE_MS, retryAfter, SETTLE_ATTEMPTS, UNAUTHORIZED_RETRY_MS } from './front-reactions.js';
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
  // 마지막 물음의 답이 유효한 묶음이면 그 장부의 표식이다. 감독의 장부는 봇이 꺼졌거나 연결이 끊긴 사이에도 바뀌므로 메모리에만 둔다.
  #ledger: string | undefined;
  // 나머지 표시를 돌아가며 물을 때 마지막으로 물은 행의 키.
  #cursor = '';
  // 달기를 포기한 문장. 행을 지우므로 여기에 없으면 물을 때마다 처음 본 문장으로 읽어 다시 단다. 다시 뜨면 한 번 더 해 본다.
  #gaveUp = new Set<string>();
  readonly #counts = new Map<string, number>();
  constructor(private readonly ports: FrontLearnMarksPorts) {}

  async step(): Promise<void> {
    // 묻기가 실패해도 적어 둔 표시는 달고 뗀다.
    try { await this.#look(); } catch (error) { this.ports.log('front_learn_mark_failed', errorInfo(error)); }
    await this.#apply();
  }

  metrics(): string {
    const line = (name: string, labels: string) => `${name}{${labels}} ${this.#counts.get(labels) ?? 0}\n`;
    return READS.map(result => line('homelab_bot_learn_fetch_total', `result="${result}"`)).join('')
      + OPS.flatMap(op => RESULTS.map(result => line('homelab_bot_learn_mark_total', `op="${op}",result="${result}"`))).join('');
  }

  async #look(): Promise<void> {
    const { db, link, learned, now } = this.ports;
    // 연결이 없으면 물을 까닭을 그대로 둔다: 이어지면 바로 묻는다.
    if (!link.agreed()) { this.#ledger = undefined; return; }
    const posted = (await db.query<{ at: string | null }>("SELECT max(settled_at)::text AS at FROM front_output_jobs WHERE action = 'reply_candidate' AND outcome = 'posted'")).rows[0]!.at;
    const at = now();
    if (posted === this.#posted && at >= this.#askedAt && at - this.#askedAt < LEARN_ASK_MS) return;
    const pull = await pullNotes(db);
    const { ask, cursor } = this.#pick((await db.query<Row>(`SELECT key, value FROM controls WHERE ${MARKS} ORDER BY key`)).rows, pull);
    // 닫은 PR의 번호를 알리는 것은 하루 PR의 일이다. 여기서도 실으면 확인된 번호를 비우는 쪽과 어긋나 같은 번호를 계속 보낸다.
    const read = await learned.fetch({ rejected: [], ask });
    // 모름도, 저장하지 못한 묶음도 한 번 물은 것이다. 답하지 않는 감독이나 잠긴 행 때문에 바퀴마다 되묻지 않는다.
    this.#posted = posted;
    this.#askedAt = at;
    this.#ledger = read.kind === 'bundle' ? read.bundle.ledger : undefined;
    this.#count(`result="${read.kind}"`);
    if (read.kind === 'bundle') {
      await this.#record(read.bundle);
      this.#cursor = cursor;
    }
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
    const marks = rows.filter(({ value }) => value.step !== 'remove');
    const latest = marks.toSorted((a, b) => b.value.since - a.value.since)[0];
    if (latest) take(latest);
    let cursor = this.#cursor;
    for (const row of [...marks.filter(({ key }) => key > this.#cursor), ...marks.filter(({ key }) => key <= this.#cursor)]) {
      if (!take(row)) {
        // 남은 자리에 들지 않는 말에서 멈춰 서면 그 뒤의 표시를 영영 묻지 않는다.
        if (cursor === this.#cursor) cursor = row.key;
        break;
      }
      cursor = row.key;
    }
    return { ask: [...ask], cursor };
  }

  // 묶음 하나를 행에 옮긴다. 반응 요청은 여기서 보내지 않는다.
  async #record(bundle: LearnedBundle): Promise<void> {
    const { db, now } = this.ports;
    const shown = new Set(bundle.notes.map(note => note.note_id));
    const erased = new Set(bundle.erase);
    this.#gaveUp = new Set([...this.#gaveUp].filter(id => shown.has(id)));
    const byInput = new Map<string, string[]>();
    for (const { note_id: id, input_job_ids: [input] } of bundle.notes) if (!this.#gaveUp.has(id)) byInput.set(input!, [...byInput.get(input!) ?? [], id]);
    await db.transaction(async tx => {
      const at = now();
      const rows = (await tx.query<Row>(`SELECT key, value FROM controls WHERE ${MARKS} ORDER BY key FOR UPDATE`)).rows;
      const inputs = (await tx.query<{ job_id: string; message_id: string; channel_id: string }>(
        `SELECT i.job_id, i.message_id, i.channel_id FROM front_input_jobs i WHERE i.job_id = ANY($1::text[]) AND ${MARKABLE}`, [[...byInput.keys()]])).rows;
      const wanted = new Map(inputs.map(input => [LEARN_MARK_KEY + input.message_id, { channel: input.channel_id, notes: byInput.get(input.job_id)! }]));
      for (const { key, value: row } of rows) {
        const want = wanted.get(key);
        wanted.delete(key);
        // 요청을 보내는 중인 행은 그 결과가 적힌 뒤 다음 묶음에서 본다.
        if (row.lease !== undefined && row.next > at) continue;
        const next = merged(row, want?.notes ?? [], bundle.ledger, shown, erased);
        if (next === row) continue;
        if (next) await tx.query('UPDATE controls SET value = $2::jsonb WHERE key = $1', [key, JSON.stringify(next)]);
        else await tx.query('DELETE FROM controls WHERE key = $1', [key]);
      }
      for (const [key, { channel, notes }] of wanted) {
        const row: MarkRow = { channel, notes, since: at, next: 0, attempt: 0, step: 'add', ledger: bundle.ledger };
        await tx.query('INSERT INTO controls(key, value) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING', [key, JSON.stringify(row)]);
      }
    });
  }

  async #apply(): Promise<void> {
    const { db, store, now, shutdown } = this.ports;
    await db.query(`DELETE FROM controls WHERE ${MARKS} AND CASE WHEN value->>'step' = 'on' THEN (value->>'since')::numeric <= $1 ELSE false END`, [now() - LEARN_MARK_KEEP_MS]);
    const rest = this.ports.discord();
    if (!rest || await store.discordPauseUntil() > now()) return;
    const due = (await db.query<Row>(`SELECT key, value FROM controls WHERE ${MARKS} AND value->>'step' <> 'on' AND ${DUE} ORDER BY (value->>'next')::bigint, key`, [now()])).rows;
    for (const row of due) {
      if (shutdown.aborted) return;
      try { if (!await this.#send(rest, row)) return; } catch (error) { this.ports.log('front_learn_mark_failed', errorInfo(error)); }
    }
  }

  // 행 하나의 요청을 보내고 결과를 적는다. 이어서 보내도 같은 까닭으로 막힐 실패면 false다.
  async #send(rest: Rest, { key, value: row }: Row): Promise<boolean> {
    const { db, store, now } = this.ports;
    const adding = row.step === 'add';
    // 떼기로 정한 장부가 지금 감독의 장부라고 확인되지 않았으면 기다린다. 바뀌었으면 다음 묶음이 행을 되돌린다(merged).
    if (!adding && row.ledger !== this.#ledger) return true;
    const message = key.slice(LEARN_MARK_KEY.length);
    const { lease: _, ...read } = row;
    const lease = randomUUID();
    const claimed = await db.transaction(async tx => {
      const same = [key, JSON.stringify(row)];
      if (adding && !await this.#allowed(tx, message)) {
        // 앞선 요청으로 붙었을 수 있으면 단 것으로 둔다: 그 말의 번호가 erase에 들면 뗀다.
        if (row.maybe) await tx.query('UPDATE controls SET value = $3::jsonb WHERE key = $1 AND value = $2::jsonb', [...same, JSON.stringify({ ...read, step: 'on', attempt: 0, next: 0 })]);
        else await tx.query('DELETE FROM controls WHERE key = $1 AND value = $2::jsonb', same);
        return false;
      }
      // 보내기 전에 적는다. 요청 뒤에 죽어도 붙었을 수 있는 행으로 남아 다시 달거나 뗀다. 이미 달린 반응을 또 달거나 없는 반응을 지우는 것은 무해하다.
      return (await tx.query('UPDATE controls SET value = value || $3::jsonb WHERE key = $1 AND value = $2::jsonb RETURNING key',
        [...same, JSON.stringify({ next: now() + LEASE_MS, lease, ...(adding ? { maybe: true } : {}) })])).rows.length === 1;
    });
    if (!claimed) return true;
    const write = (patch: Partial<MarkRow>) => db.query("UPDATE controls SET value = $3::jsonb WHERE key = $1 AND value->>'lease' = $2", [key, lease, JSON.stringify({ ...read, ...patch })]);
    const drop = () => db.query("DELETE FROM controls WHERE key = $1 AND value->>'lease' = $2", [key, lease]);
    // 달기를 놓는다. 붙었을 수 있으면 떼는 걸음을 거쳐 행을 지운다. 붙었는지도 모르는 표시라 떼기는 마지막 한 번만 남긴다.
    const giveUp = async (maybe: boolean) => {
      for (const id of row.notes) this.#gaveUp.add(id);
      await (maybe ? write({ step: 'remove', attempt: SETTLE_ATTEMPTS - 1, next: 0, maybe: true }) : drop());
    };
    try { await (adding ? rest.addReaction(row.channel, message, LEARN_MARK) : rest.removeOwnReaction(row.channel, message, LEARN_MARK)); } catch (error) {
      if (error instanceof RateLimited) {
        if (error.global) await store.recordRateLimit(error);
        await write({ next: now() + Math.max(1_000, error.retryAfterMs) });
        return false;
      }
      if (error instanceof DiscordUnauthorized) { await write({ next: now() + UNAUTHORIZED_RETRY_MS }); return false; }
      if (error instanceof DiscordRejected) {
        // 말이나 반응이 없다는 답은 뗀 것과 같다.
        this.#marked(row.step, !adding && error.status === 404 ? 'ok' : 'rejected');
        await (adding ? giveUp(row.maybe === true && error.status !== 404) : drop());
        return true;
      }
      const attempt = row.attempt + 1;
      if (attempt < (adding ? ADD_ATTEMPTS : SETTLE_ATTEMPTS)) await write({ attempt, next: now() + retryAfter(attempt), ...(adding ? { maybe: true } : {}) });
      else {
        this.#marked(row.step, 'abandoned');
        await (adding ? giveUp(true) : drop());
      }
      return true;
    }
    this.#marked(row.step, 'ok');
    if (!adding) { await drop(); return true; }
    delete read.maybe;
    await write({ step: 'on', attempt: 0, next: 0 });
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

  #marked(step: MarkRow['step'], result: typeof RESULTS[number]): void {
    this.#count(`op="${step}",result="${result}"`);
    if (result !== 'ok') this.ports.log('front_learn_mark_dropped', { op: step, result });
  }
  #count(labels: string): void { this.#counts.set(labels, (this.#counts.get(labels) ?? 0) + 1); }
}

// 묶음을 본 뒤의 행. 그대로면 받은 행이고 null이면 지운다. notes는 이 말에서 배웠고 지금 기다리는 번호다.
function merged(row: MarkRow, notes: readonly string[], ledger: string, shown: ReadonlySet<string>, erased: ReadonlySet<string>): MarkRow | null {
  const { lease: _, ...kept } = row;
  const all = [...new Set([...row.notes, ...notes])];
  // 번호가 모두 새 장부에서 기다리는 문장이면 그 장부의 것이다.
  const adopted = row.ledger !== ledger && all.every(id => shown.has(id)) ? { ledger } : {};
  // 떼려던 말에서 다시 배웠다. 표시가 아직 있는지 모르므로 처음부터 단다.
  if (row.step === 'remove' && notes.length) return { ...kept, ...adopted, notes: all, step: 'add', attempt: 0, next: 0, maybe: true };
  // 앞 장부에서 정한 떼기는 거둔다. 단 표시로 되돌려야 다시 묻고 기한이 지나면 지운다.
  if (row.step === 'remove') return row.ledger === ledger ? row : { ...kept, step: 'on', attempt: 0, next: 0 };
  if (all.length > row.notes.length || adopted.ledger) return { ...kept, ...adopted, notes: all };
  if (row.ledger !== ledger || !row.notes.length || !row.notes.every(id => erased.has(id))) return row;
  return row.step === 'add' && !row.maybe ? null : { ...kept, step: 'remove', attempt: 0, next: 0 };
}

// 하루 PR의 상태에서 열린 PR의 번호만 읽는다. 쓰는 것은 front-learn-pull.ts다. 계약에 없는 꼴의 번호는 물음 전체를 못 싣게 하므로 거른다.
async function pullNotes(db: Db): Promise<string[]> {
  const value = (await db.query<{ value: unknown }>('SELECT value FROM controls WHERE key = $1', [LEARN_PULL_KEY])).rows[0]?.value as { pull?: unknown; notes?: unknown } | null | undefined;
  return typeof value?.pull === 'number' && Array.isArray(value.notes) ? value.notes.filter((id): id is string => typeof id === 'string' && UUID.test(id)) : [];
}
