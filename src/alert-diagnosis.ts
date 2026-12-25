// 심각 경보의 자동 진단(ALERT_THREADS=diagnose). 시작할지는 모델이 아니라 여기의 코드가 정한다.
// 둘로 나뉜다: 경보를 받는 트랜잭션에서 하루 자리를 먼저 쓰고(reserve), 커밋된 자리를 감독 입력으로 낸다(step).
// 관리자가 부탁한 진단은 말 입구(front-intake.ts)로 가고 이 표를 읽지도 쓰지도 않는다. 그래서 세지도 막히지도 않는다.
import { alertRecordText, KOREA_OFFSET_MS, storedAlerts } from './alert-threads.js';
import type { AlertRecord } from './alert-threads.js';
import { Denied } from './contracts.js';
import type { Scope } from './contracts.js';
import type { Database } from './database.js';
import { inputByMessage } from './front-input-jobs.js';
import type { FrontOliveDesk } from './front-olive-desk.js';
import type { Log } from './log.js';
import type { PolicyGate } from './policy.js';
import { intakeOpen, readStopLedger } from './stop-ledger.js';

// perDay·perAlertDay는 migrations/036_alert_diagnosis.sql의 CHECK와 같은 값이고 시험이 대조한다.
export const ALERT_DIAGNOSIS = Object.freeze({
  perDay: 5,
  perAlertDay: 3,
  // 앞 진단의 시작에서 이 시간 안에 울린 심각 경보는 새 진단을 열지 않는다.
  bundleMs: 5 * 60_000,
  // 자리를 쓴 뒤 이 시간 안에 접수대가 받지 않으면 버린다. 정지나 연결 끊김이 풀린 뒤 지난 경보의 진단이 도는 것을 막는다.
  sendWithinMs: 5 * 60_000,
});
export const ALERT_DIAGNOSIS_TICK_MS = 5_000;

// 감독에 보내는 부탁. 함정: 본체는 request를 관리자의 말로 읽고 출처(source)를 보지 못한다. 관리자가 쓴 말이 아니라는 것을 글이 밝혀야 한다.
export const ALERT_DIAGNOSIS_REQUEST = '관리자가 쓴 말이 아니라, 심각 경보가 울려서 현관이 자동으로 맡기는 진단이에요. '
  + '인용에 있는 현관 기록의 경보가 왜 울렸는지 진단해서 알려 주세요. 경보가 여럿이면 함께 봐 주세요. 그사이 풀렸어도 왜 울렸는지 끝까지 봐 주세요.';

// 한국 날짜 번호. 자리는 한국 시각 0시에 새로 열린다.
export const koreaDay = (at: number): number => Math.floor((at + KOREA_OFFSET_MS) / 86_400_000);

// started: 새 진단의 자리를 썼다. joined: 아직 보내지 않은 앞 진단에 함께 실었다. bundled: 앞 진단이 이미 나가 알리기만 한다.
// total_limit·alert_limit: 하루 상한. unreadable: 자리를 읽거나 쓰지 못했다. started·joined가 아니면 진단하지 않고 알리기만 한다.
export type SeatResult = 'started' | 'joined' | 'bundled' | 'total_limit' | 'alert_limit' | 'unreadable';
export interface Seat { result: SeatResult; names: string[]; error?: string }

const whole = (value: unknown): number => {
  const n = typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new Error('alert_diagnosis_malformed');
  return n;
};
const namesOf = (record: AlertRecord): string[] => [...new Set(record.alerts.map(alert => alert.name))].sort();

// 자리 하나를 쓴다. tx는 경보 알림을 저장하는 트랜잭션이고 controls의 alert_admission 행을 잠근 뒤여야 한다: 그 잠금이 동시에 온 경보를
// 한 줄로 세워, 센 뒤 쓰기 전에 다른 경보가 끼지 않는다.
// 실패하면 이 자리만 되돌리고 던지지 않는다. 경보 알림은 자리와 상관없이 나가야 한다.
export async function reserveSeat(tx: Pick<Database, 'query'>, postKey: string, record: AlertRecord): Promise<Seat> {
  const names = namesOf(record);
  await tx.query('SAVEPOINT alert_diagnosis');
  try {
    const result = await takeSeat(tx, postKey, record, names);
    await tx.query('RELEASE SAVEPOINT alert_diagnosis');
    return { result, names };
  } catch (error) {
    await tx.query('ROLLBACK TO SAVEPOINT alert_diagnosis');
    return { result: 'unreadable', names, error: error instanceof Error ? error.name : 'unknown' };
  }
}
async function takeSeat(tx: Pick<Database, 'query'>, postKey: string, record: AlertRecord, names: string[]): Promise<SeatResult> {
  const now = record.at;
  // 버린 진단은 돈 것이 아니라 묶음의 기준이 되지 않는다. 그 자리는 아래에서 그대로 센다.
  const last = (await tx.query<{ korea_day: number; seq: number; started_at: string; message_id: string | null; alerts: unknown }>(
    "SELECT korea_day, seq, started_at::text AS started_at, message_id, alerts FROM alert_diagnoses WHERE state <> 'dropped'"
    + ' ORDER BY started_at DESC, seq DESC LIMIT 1 FOR UPDATE')).rows[0];
  // 시계가 뒤로 가서 앞 진단이 미래면 차이가 음수다. 그때도 묶어 덜 돈다.
  if (last && now - whole(last.started_at) < ALERT_DIAGNOSIS.bundleMs) {
    if (last.message_id !== null) return 'bundled';
    const joined = storedAlerts(last.alerts);
    if (!joined) throw new Error('alert_diagnosis_malformed');
    const open = await openNames(tx, whole(last.korea_day), names, whole(last.seq));
    if (!open.length) return 'alert_limit';
    await holdNames(tx, whole(last.korea_day), whole(last.seq), open.filter(name => !name.held));
    await tx.query('UPDATE alert_diagnoses SET alerts = $3::jsonb WHERE korea_day = $1 AND seq = $2',
      [last.korea_day, last.seq, JSON.stringify([...joined, only(record, open)])]);
    return 'joined';
  }
  const day = koreaDay(now);
  const used = (await tx.query<{ seq: number }>('SELECT seq FROM alert_diagnoses WHERE korea_day = $1', [day])).rows.map(row => whole(row.seq));
  if (used.length >= ALERT_DIAGNOSIS.perDay) return 'total_limit';
  const open = await openNames(tx, day, names);
  if (!open.length) return 'alert_limit';
  const seq = Math.max(0, ...used) + 1;
  await tx.query("INSERT INTO alert_diagnoses(korea_day, seq, post_key, alerts, started_at, state) VALUES ($1,$2,$3,$4::jsonb,$5,'reserved')",
    [day, seq, postKey, JSON.stringify([only(record, open)]), now]);
  await holdNames(tx, day, seq, open);
  return 'started';
}
interface OpenName { name: string; used: number; held: boolean }
// 그날 자리가 남은 이름. current는 함께 실으려는 진단이고, 그 진단이 이미 쓴 이름이면 자리를 더 쓰지 않는다(held).
async function openNames(tx: Pick<Database, 'query'>, day: number, names: string[], current?: number): Promise<OpenName[]> {
  const rows = (await tx.query<{ name: string; seq: number }>('SELECT name, seq FROM alert_diagnosis_names WHERE korea_day = $1', [day])).rows;
  return names.map(name => {
    const mine = rows.filter(row => row.name === name);
    return { name, used: mine.length, held: mine.some(row => whole(row.seq) === current) };
  }).filter(name => name.held || name.used < ALERT_DIAGNOSIS.perAlertDay);
}
async function holdNames(tx: Pick<Database, 'query'>, day: number, seq: number, names: OpenName[]): Promise<void> {
  for (const { name, used } of names) {
    await tx.query('INSERT INTO alert_diagnosis_names(korea_day, name, nth, seq) VALUES ($1,$2,$3,$4)', [day, name, used + 1, seq]);
  }
}
const only = (record: AlertRecord, open: OpenName[]): AlertRecord =>
  ({ ...record, alerts: record.alerts.filter(alert => open.some(({ name }) => name === alert.name)) });

interface Reserved { korea_day: number; seq: number; post_key: string; alerts: unknown; started_at: string; message_id: string | null; conversation_id: string | null }
export interface AlertDiagnosisPorts {
  db: Database; gate: PolicyGate; desk: Pick<FrontOliveDesk, 'submit'>; now: () => number; log: Log;
}

// 자리를 쓴 진단을 감독 입력으로 낸다. 답은 이 모듈을 거치지 않는다: 답 글 발송기가 입력 행의 대화와 글 ID로 그 경보 글에 답장한다.
export class AlertDiagnosis {
  constructor(private readonly ports: AlertDiagnosisPorts) {}

  // 하나를 처리한다. 끝냈으면(보냈거나 버렸으면) true, 할 일이 없거나 기다려야 하면 false다.
  async step(): Promise<boolean> {
    const { db, gate, desk, now } = this.ports;
    const row = (await db.query<Reserved>("SELECT korea_day, seq, post_key, alerts, started_at::text AS started_at, message_id, conversation_id FROM alert_diagnoses"
      + " WHERE state = 'reserved' ORDER BY started_at, seq LIMIT 1")).rows[0];
    if (!row) return false;
    // 입력을 넣고 표시하기 전에 죽었다. 시한보다 먼저 본다: 이미 나간 진단을 버렸다고 적으면 안 된다.
    if (row.message_id !== null && await inputByMessage(db, row.message_id)) return this.#settle(row, null);
    if (now() - whole(row.started_at) >= ALERT_DIAGNOSIS.sendWithinMs) return this.#settle(row, 'late');
    const pinned = row.message_id === null ? await this.#pin(row) : row;
    if (pinned === 'waiting') return false;
    if (pinned === 'lost') return this.#settle(row, 'post_lost');
    const records = storedAlerts(pinned.alerts);
    const scope = (await db.query<{ scope: Scope }>('SELECT scope FROM conversations WHERE id = $1', [pinned.conversation_id])).rows[0]?.scope;
    if (!records || !scope) return this.#settle(pinned, 'malformed');
    const actorId = (await gate.current()).owner;
    try { await gate.authorize(actorId, scope); }
    catch (error) {
      if (error instanceof Denied) return this.#settle(pinned, 'denied');
      throw error;
    }
    const ledger = await readStopLedger(db);
    if (ledger.state === 'unreadable' || !intakeOpen(ledger)) return false;
    const submitted = await desk.submit({ messageId: pinned.message_id!, actorId, scope, source: 'alert', request: ALERT_DIAGNOSIS_REQUEST,
      quoted: records.map(alertRecordText), stopGeneration: ledger.state === 'recorded' ? ledger.generation : 0 });
    return submitted === 'accepted' ? this.#settle(pinned, null) : false;
  }

  // 경보 글이 나갔으면 그 글과 대화를 행에 고정한다. 스레드를 새로 연 경보의 글은 스레드가 확정될 때 생긴다(discord.ts의 incident-summary 키).
  // 고정과 경보 더 싣기(takeSeat)는 같은 행을 잠그므로, 돌려받은 alerts가 보낼 전부다.
  async #pin(row: Reserved): Promise<Reserved | 'waiting' | 'lost'> {
    const post = (await this.ports.db.query<{ thread_state: string; state: string | null; external_id: string | null; conversation_id: string | null }>(
      `SELECT p.state AS thread_state, m.state, m.external_id, m.conversation_id FROM outbox p LEFT JOIN outbox m
        ON m.idempotency_key = CASE WHEN p.payload->>'kind' = 'thread' THEN 'incident-summary:' || p.id ELSE p.idempotency_key END
        WHERE p.idempotency_key = $1`, [row.post_key])).rows[0];
    if (!post || post.thread_state === 'blocked' || post.state === 'blocked') return 'lost';
    if (post.state !== 'sent' || post.external_id === null || post.conversation_id === null) return 'waiting';
    return (await this.ports.db.query<Reserved>("UPDATE alert_diagnoses SET message_id = $3, conversation_id = $4 WHERE korea_day = $1 AND seq = $2"
      + " AND state = 'reserved' AND message_id IS NULL"
      + ' RETURNING korea_day, seq, post_key, alerts, started_at::text AS started_at, message_id, conversation_id',
    [row.korea_day, row.seq, post.external_id, post.conversation_id])).rows[0] ?? 'waiting';
  }

  async #settle(row: Reserved, dropped: 'late' | 'post_lost' | 'malformed' | 'denied' | null): Promise<true> {
    const { db, now, log } = this.ports;
    await db.query("UPDATE alert_diagnoses SET state = $3, reason = $4, settled_at = $5 WHERE korea_day = $1 AND seq = $2 AND state = 'reserved'",
      [row.korea_day, row.seq, dropped ? 'dropped' : 'submitted', dropped, now()]);
    log('alert_diagnosis_sent', { result: dropped ? 'dropped' : 'submitted', ...(dropped ? { reason: dropped } : {}) });
    return true;
  }
}
