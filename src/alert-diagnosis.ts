// 심각 경보의 자동 진단(ALERT_THREADS=diagnose). 시작할지는 모델이 아니라 여기의 코드가 정한다.
// 셋으로 나뉜다: 경보를 받는 트랜잭션에서 하루 자리를 먼저 쓰고(reserveSeat), 커밋된 자리를 감독 입력으로 내고(step), 감독이 그 원문을 물을 때
// 아직 진단할 때인지 본다(waitedAlerts).
// 관리자가 부탁한 진단은 말 입구(front-intake.ts)로 가고 이 표를 읽지도 쓰지도 않는다. 그래서 세지도 막히지도 않는다.
import { ALERT_DIAGNOSIS, koreaDay } from './alert-diagnosis-limits.js';
import { alertPost, requestNotice, stepNotice } from './alert-diagnosis-notice.js';
import type { NoticeReason } from './alert-diagnosis-notice.js';
import { pausedUntil } from './alert-diagnosis-pause.js';
import { alertRecordText, storedAlert, storedAlerts } from './alert-threads.js';
import type { AlertRecord, NamedAlert } from './alert-threads.js';
import { Denied } from './contracts.js';
import type { Scope } from './contracts.js';
import { DeadlineExceeded, LOCK_WAIT_MS } from './database.js';
import type { Database } from './database.js';
import { INPUT_RETENTION_MS, inputByMessage, insertCancel } from './front-input-jobs.js';
import type { InputJob } from './front-input-jobs.js';
import type { FrontOliveDesk } from './front-olive-desk.js';
import type { Log } from './log.js';
import type { PolicyGate } from './policy.js';
import { intakeOpen, readStopLedger } from './stop-ledger.js';
import type { Store } from './store.js';

export { ALERT_DIAGNOSIS, koreaDay } from './alert-diagnosis-limits.js';
export const ALERT_DIAGNOSIS_TICK_MS = 5_000;

// 감독에 보내는 부탁. 함정: 본체는 request를 관리자의 말로 읽고 출처(source)를 보지 못한다. 관리자가 쓴 말이 아니라는 것을 글이 밝혀야 한다.
// 경보 기록이 드는 칸은 입력의 판마다 달라(front-context.ts) 칸이 아니라 기록의 머리글("현관 기록")로 가리킨다.
export const ALERT_DIAGNOSIS_REQUEST = '관리자가 쓴 말이 아니라, 심각 경보가 울려서 현관이 자동으로 맡기는 진단이에요. '
  + '함께 보낸 현관 기록의 경보가 왜 울렸는지 진단해서 알려 주세요. 경보가 여럿이면 함께 봐 주세요. 그사이 풀렸어도 왜 울렸는지 끝까지 봐 주세요.';

// 새로 울렸지만 경보 글이 앞 글과 같아 다시 나가지 않을 때, 진단의 답이 달릴 글.
export const ALERT_DIAGNOSIS_ANCHOR = '같은 이름의 심각 경보가 새로 울려서 진단을 맡길게요.';

// started: 새 진단의 자리를 썼다. joined: 아직 보내지 않은 앞 진단에 함께 실었다. bundled: 앞 진단이 이미 나갔거나 나갔는지 모른다.
// recent: 같은 이름과 대상을 얼마 전에 진단했다. total_limit·alert_limit: 하루 상한. paused: 관리자가 잠시 껐다.
// unreadable: 판단에 드는 값을 읽거나 쓰지 못했다. started·joined가 아니면 진단하지 않고 알리기만 한다.
export type SeatResult = 'started' | 'joined' | 'bundled' | 'recent' | 'total_limit' | 'alert_limit' | 'paused' | 'unreadable';
export interface Seat { result: SeatResult; names: string[]; error?: string; noticeError?: string }
// 진단하지 않은 때 스레드에 남길 안내. null은 로그에만 남긴다.
const NOTICES = Object.freeze({ started: null, joined: null, bundled: 'bundled', recent: 'recent', total_limit: 'total_limit', alert_limit: 'alert_limit',
  paused: null, unreadable: null } satisfies Record<SeatResult, NoticeReason | null>);

// 지금 울리는 심각 경보 하나. target은 무엇이 고장 났는지의 열쇠이고, 대상 라벨이 없으면 빈 글이다.
export interface CriticalAlert { alert: NamedAlert; target: string }
// 경보 알림 하나. old는 이 알림을 적기 전의 묶음 상태다(incidents).
export interface CriticalNotification { group: string; at: number; old: { status: string; count: number }; critical: readonly CriticalAlert[] }

// 라벨 값은 남이 정한 글이라 Kubernetes 이름과 마운트 경로의 꼴만 받고, 맞지 않으면 그 라벨이 없는 것으로 본다.
const OBJECT = /^[a-z0-9](?:[-a-z0-9.]{0,98}[a-z0-9])?$/;
const MOUNT = /^\/[A-Za-z0-9._/-]{0,99}$/;
// 대상을 가리키는 라벨. instance는 넣지 않는다: 지표가 사라져 울린 경보(absent)에는 없어서 같은 고장의 대상이 둘로 갈린다.
const TARGET_LABELS = Object.freeze({ namespace: OBJECT, deployment: OBJECT, statefulset: OBJECT, daemonset: OBJECT, job_name: OBJECT, pod: OBJECT,
  service: OBJECT, cluster: OBJECT, name: OBJECT, tls_host: OBJECT, mountpoint: MOUNT });
// Kubernetes가 이름 뒤에 붙이는 무작위 글자. 모음과 0·1·3이 없어 보통 낱말과 겹치지 않는다(apimachinery util/rand).
const RANDOM = '[bcdfghjklmnpqrstvwxz2456789]';
// 파드 이름의 꼴: Deployment(이름-해시-다섯 글자), DaemonSet·Job(이름-다섯 글자, CronJob이 만든 Job은 그 앞에 숫자), StatefulSet(이름-번호).
const POD_SUFFIXES = [new RegExp(`-${RANDOM}{6,10}-${RANDOM}{5}$`), new RegExp(`(?:-\\d{1,10})?-${RANDOM}{5}$`), /-\d{1,10}$/];
const workloadOf = (pod: string): string => {
  const suffix = POD_SUFFIXES.find(re => re.test(pod));
  return suffix ? pod.replace(suffix, '') : pod;
};
export function targetOf(labels: Readonly<Record<string, unknown>>): string {
  const parts: string[] = [];
  for (const [label, shape] of Object.entries(TARGET_LABELS)) {
    const value = labels[label];
    if (typeof value !== 'string' || !shape.test(value)) continue;
    parts.push(`${label}=${label === 'pod' ? workloadOf(value) : label === 'job_name' ? value.replace(/-\d{8}$/, '') : value}`);
  }
  return parts.join(',');
}

const whole = (value: unknown): number => {
  const n = typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new Error('alert_diagnosis_malformed');
  return n;
};
type Tx = Pick<Database, 'query'>;
// 경보 수신과 경보 진단의 판정을 한 줄로 세우는 잠금. 트랜잭션의 첫 질의로 부른다.
export async function lockAlertAdmission(tx: Tx): Promise<void> {
  await tx.query(`INSERT INTO controls VALUES ('alert_admission','false') ON CONFLICT DO NOTHING`);
  await tx.query(`SELECT * FROM controls WHERE key='alert_admission' FOR UPDATE`);
}
// 실패하면 여기서 한 일만 되돌리고 던지지 않는다. 경보 알림은 진단과 상관없이 나가야 한다.
async function apart<T>(tx: Tx, run: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  await tx.query('SAVEPOINT alert_diagnosis');
  try {
    const value = await run();
    await tx.query('RELEASE SAVEPOINT alert_diagnosis');
    return { ok: true, value };
  } catch (error) {
    await tx.query('ROLLBACK TO SAVEPOINT alert_diagnosis');
    return { ok: false, error: error instanceof Error ? error.name : 'unknown' };
  }
}

// 새로 울린 심각 경보가 있으면 자리 하나를 쓴다. 없으면 undefined다. 묶음이 울림인 알림마다(심각 경보가 없을 때도) 부른다: 지금 울리는
// 경보를 적어 두어야 다음에 다시 울린 것을 안다.
// tx는 경보 알림을 저장하는 트랜잭션이고 controls의 alert_admission 행을 잠근 뒤여야 한다: 그 잠금이 동시에 온 경보를
// 한 줄로 세워, 센 뒤 쓰기 전에 다른 경보가 끼지 않는다.
// postKey는 이 경보의 글이다. 답이 달릴 글을 새로 내야 하면 anchor가 그 글을 넣고 키를 준다(진단을 시작할 때만 부른다).
export async function reserveSeat(tx: Tx, notification: CriticalNotification, postKey: string, anchor?: () => Promise<string>): Promise<Seat | undefined> {
  const taken = await apart(tx, async (): Promise<Seat | undefined> => {
    const fresh = await freshAlerts(tx, notification);
    if (!fresh.length) return undefined;
    return { result: await takeSeat(tx, notification.at, fresh, postKey, anchor), names: namesOf(fresh) };
  });
  const seat: Seat | undefined = taken.ok ? taken.value : { result: 'unreadable', names: namesOf(notification.critical), error: taken.error };
  const reason = seat && NOTICES[seat.result];
  if (!seat || !reason) return seat;
  const noted = await apart(tx, () => requestNotice(tx, postKey, reason, notification.at));
  return noted.ok ? seat : { ...seat, noticeError: noted.error };
}
const namesOf = (alerts: readonly CriticalAlert[]): string[] => [...new Set(alerts.map(({ alert }) => alert.name))].sort();
const keyOf = ({ alert, target }: CriticalAlert): string => JSON.stringify([alert.name, target]);
// 어느 한쪽이라도 대상을 모르면 이름만으로 본다.
const sameTarget = (a: string, b: string): boolean => a === b || a === '' || b === '';

// 바로 앞 알림에서 울리고 있지 않던 심각 경보. 경보 하나는 이름과 대상이다: 파드만 바뀐 것은 계속 울리는 것이다.
async function freshAlerts(tx: Tx, { group, old, critical }: CriticalNotification): Promise<readonly CriticalAlert[]> {
  const row = (await tx.query<{ notified: string; firing: unknown }>('SELECT notified::text AS notified, firing FROM alert_firing WHERE group_key = $1', [group])).rows[0];
  await tx.query('INSERT INTO alert_firing(group_key, notified, firing) VALUES ($1,$2,$3::jsonb)'
    + ' ON CONFLICT (group_key) DO UPDATE SET notified = EXCLUDED.notified, firing = EXCLUDED.firing',
  [group, old.count + 1, JSON.stringify([...new Set(critical.map(keyOf))])]);
  if (old.count === 0 || old.status !== 'firing') return critical;
  if (row && whole(row.notified) === old.count) {
    const { firing } = row;
    if (!Array.isArray(firing)) throw new Error('alert_diagnosis_malformed');
    return critical.filter(alert => !firing.includes(keyOf(alert)));
  }
  // 앞 알림을 적어 두지 않았다(스위치가 post였거나 적지 못했다). 앞 글에 실린 심각 경보는 계속 울리는 것으로 보고, 앞 글도 모르면 모두 그렇게 본다.
  const event = (await tx.query<{ alert: unknown }>(`SELECT payload->'alert' AS alert FROM events
    WHERE payload->>'command'='alert' AND payload->>'group'=$1 ORDER BY event_order DESC LIMIT 1`, [group])).rows[0];
  const before = storedAlert(event?.alert);
  return before ? critical.filter(({ alert }) => !before.alerts.some(b => b.severity === 'critical' && b.name === alert.name)) : [];
}

// 진단을 버리는 문장에 잇는 안내. 버린 행(gone)에 실린 경보마다 그 스레드에 알리도록, 버리기와 함께 커밋되거나 함께 되돌려진다. $1은 지금이다.
const NOTICE_GONE = `INSERT INTO alert_diagnosis_notices(post_key, reason, created_at)
  SELECT DISTINCT t.post_key, 'late', $1::bigint FROM gone g JOIN alert_diagnosis_targets t ON t.korea_day = g.korea_day AND t.seq = g.seq WHERE g.reason = 'late' ON CONFLICT DO NOTHING`;
// 시한 안에 보내지 못한 진단을 버린다. 접수대에 건넸는지 모르는 것(sending)은 건드리지 않는다.
const dropLate = (tx: Tx, now: number) => tx.query(`WITH gone AS (
  UPDATE alert_diagnoses SET state = 'dropped', reason = 'late', settled_at = $1 WHERE state = 'reserved' AND NOT sending AND started_at <= $2
  RETURNING korea_day, seq, reason) ${NOTICE_GONE}`, [now, now - ALERT_DIAGNOSIS.sendWithinMs]);

interface LastDiagnosis { korea_day: number; seq: number; started_at: string; state: string; sending: boolean; alerts: unknown }
async function takeSeat(tx: Tx, now: number, fresh: readonly CriticalAlert[], postKey: string, anchor?: () => Promise<string>): Promise<SeatResult> {
  if (await pausedUntil(tx, now) !== null) return 'paused';
  // 시한이 지난 진단이 아직 남아 있으면 거기에 싣거나 묶지 않는다. 다음 박자에 버려질 것이라 이 경보까지 함께 사라진다.
  await dropLate(tx, now);
  // 버린 진단은 돈 것이 아니라 묶음의 기준이 되지 않는다. 그 자리는 아래에서 그대로 센다.
  const last = (await tx.query<LastDiagnosis>(
    "SELECT korea_day, seq, started_at::text AS started_at, state, sending, alerts FROM alert_diagnoses WHERE state <> 'dropped'"
    + ' ORDER BY started_at DESC, seq DESC LIMIT 1 FOR UPDATE')).rows[0];
  // 시계가 뒤로 가서 앞 진단이 미래면 차이가 음수다. 그때도 묶어 덜 돈다.
  const open = last && now - whole(last.started_at) < ALERT_DIAGNOSIS.bundleMs ? last : undefined;
  if (open && (open.state !== 'reserved' || open.sending)) return 'bundled';
  const due = await notRecent(tx, now, fresh, open);
  if (!due.length) return 'recent';
  const day = open ? whole(open.korea_day) : koreaDay(now);
  const used = (await tx.query<{ seq: number }>('SELECT seq FROM alert_diagnoses WHERE korea_day = $1', [day])).rows.map(row => whole(row.seq));
  if (!open && used.length >= ALERT_DIAGNOSIS.perDay) return 'total_limit';
  const names = await openNames(tx, day, namesOf(due), open && whole(open.seq));
  const going = due.filter(({ alert }) => names.some(({ name }) => name === alert.name));
  if (!going.length) return 'alert_limit';
  const alerts = [...new Map(going.map(({ alert }) => [JSON.stringify([alert.name, alert.namespace]), alert])).values()];
  const record: AlertRecord = { status: 'firing', at: now, alerts };
  let seq: number;
  if (open) {
    const joined = storedAlerts(open.alerts);
    if (!joined) throw new Error('alert_diagnosis_malformed');
    seq = whole(open.seq);
    await tx.query('UPDATE alert_diagnoses SET alerts = $3::jsonb WHERE korea_day = $1 AND seq = $2', [day, seq, JSON.stringify([...joined, record])]);
  } else {
    seq = Math.max(0, ...used) + 1;
    await tx.query("INSERT INTO alert_diagnoses(korea_day, seq, post_key, alerts, started_at, state) VALUES ($1,$2,$3,$4::jsonb,$5,'reserved')",
      [day, seq, anchor ? await anchor() : postKey, JSON.stringify([record]), now]);
  }
  for (const { name, used: nth, held } of names) {
    if (!held) await tx.query('INSERT INTO alert_diagnosis_names(korea_day, name, nth, seq) VALUES ($1,$2,$3,$4)', [day, name, nth + 1, seq]);
  }
  for (const { alert, target } of going) {
    await tx.query('INSERT INTO alert_diagnosis_targets(korea_day, seq, name, target, post_key) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
      [day, seq, alert.name, target, postKey]);
  }
  return open ? 'joined' : 'started';
}
// 같은 이름과 대상의 다른 진단이 시작된 지 얼마 되지 않은 경보를 뺀다. current는 함께 실으려는 진단이라 견주지 않는다.
async function notRecent(tx: Tx, now: number, fresh: readonly CriticalAlert[], current?: LastDiagnosis): Promise<CriticalAlert[]> {
  const rows = (await tx.query<{ korea_day: number; seq: number; name: string; target: string }>(
    'SELECT t.korea_day, t.seq, t.name, t.target FROM alert_diagnosis_targets t JOIN alert_diagnoses d ON d.korea_day = t.korea_day AND d.seq = t.seq'
    + " WHERE d.state <> 'dropped' AND d.started_at > $1", [now - ALERT_DIAGNOSIS.sameAlertMs])).rows
    .filter(row => !current || row.korea_day !== current.korea_day || row.seq !== current.seq);
  return fresh.filter(({ alert, target }) => !rows.some(row => row.name === alert.name && sameTarget(row.target, target)));
}
interface OpenName { name: string; used: number; held: boolean }
// 그날 자리가 남은 이름. current는 함께 실으려는 진단이고, 그 진단이 이미 쓴 이름이면 자리를 더 쓰지 않는다(held).
async function openNames(tx: Tx, day: number, names: string[], current?: number): Promise<OpenName[]> {
  const rows = (await tx.query<{ name: string; seq: number }>('SELECT name, seq FROM alert_diagnosis_names WHERE korea_day = $1', [day])).rows;
  return names.map(name => {
    const mine = rows.filter(row => row.name === name);
    return { name, used: mine.length, held: mine.some(row => whole(row.seq) === current) };
  }).filter(name => name.held || name.used < ALERT_DIAGNOSIS.perAlertDay);
}

export interface WaitedAlertPorts {
  db: Database; now: () => number; log: Log;
  // 새 취소 행을 싣게 링크를 깨운다.
  kick: () => void;
}
// 응답기(front-source-responder.ts)가 경보 입력의 원문을 물은 때 부르는 면.
export interface WaitedAlerts {
  // alreadyGiven은 판정이 진단 행에서 표시를 읽고 커밋까지 했을 때만이다. 그 밖에 원문을 줄 때는 모두 diagnose라 표시를 적어야 한다.
  dropStale(job: AlertInput): Promise<'dropped' | 'alreadyGiven' | 'diagnose'>;
  markGiven(job: AlertInput): Promise<void>;
  kick(): void;
}
type AlertInput = Pick<InputJob, 'jobId' | 'messageId'>;
// 판정 하나의 시한. 경보 수신이 같은 잠금을 기다리는 시간보다 짧아야 한다: 길면 판정이 느린 동안 온 경보 알림이 저장되지 못한다.
export const STALE_CHECK_MS = LOCK_WAIT_MS - 200;
// 감독이 경보 입력의 원문을 물을 때, 처음 울린 때부터 너무 오래 기다렸거나 그사이 모두 풀렸으면 진단을 버린다.
// 원문을 한 번이라도 내준 진단은 다시 판정하지 않는다: 취소는 도는 진단도 끊는데, 봇은 내준 뒤에 진단이 시작했는지 모른다.
// 판정과 표시는 같은 진단 행을 잠가 하나씩만 커밋된다. 표시가 먼저면 판정이 물러나고, 취소가 먼저면 응답기가 표시한 뒤의 확인에서 취소를 읽는다.
export function waitedAlerts({ db, now, log, kick }: WaitedAlertPorts): WaitedAlerts {
  const elapsed = () => performance.now();
  return {
    kick,
    // 던지지 않는다: 읽지 못하거나 시한을 넘기거나 커밋 결과를 모르면 diagnose이고, 정말 버렸는지는 markGiven 뒤의 확인이 가른다.
    async dropStale(job) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const judged = db.transaction(tx => judgeStale(tx, now, job), { expiresAt: elapsed() + STALE_CHECK_MS, now: elapsed, discard: true }).then(verdict => {
          if (typeof verdict === 'object') log('alert_diagnosis_sent', { result: 'dropped', ...verdict });
          return typeof verdict === 'object' || verdict === 'withdrawn' ? 'dropped' : verdict;
        });
        // 풀의 연결을 기다리는 동안에는 트랜잭션의 기한이 걸리지 않아 여기서도 센다.
        const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new DeadlineExceeded()), STALE_CHECK_MS); });
        return await Promise.race([judged, late]);
      } catch (error) {
        log('alert_diagnosis_check_failed', { error: error instanceof DeadlineExceeded ? 'timeout' : error instanceof Error ? error.name : 'unknown' });
        return 'diagnose';
      } finally { clearTimeout(timer); }
    },
    // 원문을 보내기 전에 부른다. 적지 못하면 던지고, 그때 원문을 주면 뒤의 판정이 시작한 진단을 끊을 수 있다.
    // 표시는 submitted인데 sending이 아닌 것이다. 감독이 물었으면 접수된 입력이라, 접수를 아직 적지 못한 행(reserved)도 함께 submitted로 맞춘다.
    async markGiven(job) {
      await db.query("UPDATE alert_diagnoses SET state = 'submitted', sending = false, settled_at = COALESCE(settled_at, $2)"
        + " WHERE message_id = $1 AND state <> 'dropped' AND (sending OR state = 'reserved')", [job.messageId, now()]);
    },
  };
}

// 경보 수신과 같은 잠금을 먼저 잡는다: 안 그러면 막 다시 울린 경보가 이 진단 때문에 "얼마 전에 진단했다"로 걸러진 직후 이 진단이 버려질 수 있다.
async function judgeStale(tx: Tx, now: () => number, job: AlertInput): Promise<'diagnose' | 'alreadyGiven' | 'withdrawn' | { reason: 'too_old' | 'resolved'; waitedMs: number }> {
  await lockAlertAdmission(tx);
  const row = (await tx.query<{ korea_day: number; seq: number; started_at: string; state: string; sending: boolean }>('SELECT korea_day, seq, started_at::text AS started_at, state, sending'
    + ' FROM alert_diagnoses WHERE message_id = $1 FOR UPDATE', [job.messageId])).rows[0];
  if (!row || row.state === 'dropped') return 'diagnose';
  // submitted인데 sending이 아니면 원문을 이미 내줬다(markGiven). 이 잠금을 커밋까지 쥐므로 그사이 표시가 끼지 못한다.
  if (row.state === 'submitted' && !row.sending) return 'alreadyGiven';
  const at = now();
  const waitedMs = at - whole(row.started_at);
  const reason = waitedMs >= ALERT_DIAGNOSIS.waitWithinMs ? 'too_old' : await stillFiring(tx, row) ? null : 'resolved';
  if (!reason) return 'diagnose';
  // 관리자가 먼저 거뒀으면 진단 행을 고치지 않는다(#dropLapsed와 같은 까닭).
  if (!await insertCancel(tx, { inputJobId: job.jobId, messageId: `alert-stale-${job.jobId}` }, at)) return 'withdrawn';
  await tx.query("UPDATE alert_diagnoses SET state = 'dropped', reason = $3, settled_at = $4 WHERE korea_day = $1 AND seq = $2", [row.korea_day, row.seq, reason, at]);
  return { reason, waitedMs };
}

// 진단에 실은 경보가 하나라도 지금 울리는가. 알 수 없으면 울린다고 본다: 실은 경보나 그 묶음의 행이 없거나, 그 묶음의 마지막 알림을 적지 못했다.
// 적지 못한 알림은 그 경보의 묶음에서만 본다. 다른 묶음까지 보면 풀림을 놓쳐 울림으로 남은 묶음 하나가 모든 경보의 풀림을 가린다.
async function stillFiring(tx: Tx, { korea_day, seq }: { korea_day: number; seq: number }): Promise<boolean> {
  // 경보 글의 키는 둘째 칸이 묶음의 키다(alerts.ts). 새 스레드의 첫 글만 둘째 칸이 스레드 발송 행의 ID라(discord.ts의 incident-summary) 그 행의 키에서 읽는다.
  const targets = (await tx.query<{ name: string; target: string; status: string | null; trusted: boolean }>(
    'SELECT t.name, t.target, i.status, COALESCE(f.notified = i.count, false) AS trusted FROM alert_diagnosis_targets t'
    + " LEFT JOIN outbox o ON t.post_key LIKE 'incident-summary:%' AND o.id = split_part(t.post_key, ':', 2)"
    + " LEFT JOIN incidents i ON i.group_key = split_part(COALESCE(o.idempotency_key, t.post_key), ':', 2) LEFT JOIN alert_firing f ON f.group_key = i.group_key"
    + ' WHERE t.korea_day = $1 AND t.seq = $2', [korea_day, seq])).rows;
  if (!targets.length || targets.some(({ status, trusted }) => status === null || (status === 'firing' && !trusted))) return true;
  const firing = (await tx.query<{ key: string }>('SELECT k.key FROM incidents i JOIN alert_firing f ON f.group_key = i.group_key AND f.notified = i.count,'
    + " jsonb_array_elements_text(f.firing) AS k(key) WHERE i.status = 'firing'")).rows.map(({ key }) => JSON.parse(key) as [string, string]);
  return targets.some(({ name, target }) => firing.some(([other, where]) => other === name && sameTarget(where, target)));
}

interface Reserved { korea_day: number; seq: number; post_key: string; started_at: string; message_id: string | null; conversation_id: string | null; sending: boolean }
type Dropped = 'late' | 'post_lost' | 'malformed' | 'denied' | 'paused';
export interface AlertDiagnosisPorts {
  db: Database; gate: PolicyGate; desk: Pick<FrontOliveDesk, 'submit'>; store: Pick<Store, 'enqueue'>; now: () => number; log: Log;
}

// 자리를 쓴 진단을 감독 입력으로 내고, 진단하지 않은 까닭을 스레드에 알린다. 답은 이 모듈을 거치지 않는다: 답 글 발송기가 입력 행의
// 대화와 글 ID로 그 경보 글에 답장한다.
export class AlertDiagnosis {
  constructor(private readonly ports: AlertDiagnosisPorts) {}

  // 하나를 처리한다. 끝냈으면(보냈거나 버렸으면) true, 할 일이 없거나 기다려야 하면 false다.
  async step(): Promise<boolean> {
    if (await this.#send()) return true;
    await this.#dropLapsed();
    return stepNotice(this.ports);
  }

  async #send(): Promise<boolean> {
    const { db, gate, desk, now } = this.ports;
    const row = (await db.query<Reserved>("SELECT korea_day, seq, post_key, started_at::text AS started_at, message_id, conversation_id, sending FROM alert_diagnoses"
      + " WHERE state = 'reserved' ORDER BY started_at, seq LIMIT 1")).rows[0];
    if (!row) return false;
    // 입력을 넣고 표시하기 전에 죽었다. 시한보다 먼저 본다: 이미 나간 진단을 버렸다고 적으면 안 된다.
    if (row.message_id !== null && await inputByMessage(db, row.message_id)) return this.#settle(row, null);
    if (now() - whole(row.started_at) >= ALERT_DIAGNOSIS.sendWithinMs) return this.#settle(row, 'late');
    if (await pausedUntil(db, now()) !== null) return this.#settle(row, 'paused');
    const pinned = row.message_id === null ? await this.#pin(row) : row;
    if (pinned === 'waiting') return false;
    if (pinned === 'lost') return this.#settle(row, 'post_lost');
    const scope = (await db.query<{ scope: Scope }>('SELECT scope FROM conversations WHERE id = $1', [pinned.conversation_id])).rows[0]?.scope;
    if (!scope) return this.#settle(pinned, 'malformed');
    const actorId = (await gate.current()).owner;
    try { await gate.authorize(actorId, scope); }
    catch (error) {
      if (error instanceof Denied) return this.#settle(pinned, 'denied');
      throw error;
    }
    const ledger = await readStopLedger(db);
    if (ledger.state === 'unreadable' || !intakeOpen(ledger)) return false;
    // 건네기 전에 표시하고, 표시한 행의 경보를 보낸다. takeSeat가 같은 행을 잠그고 이 표시를 보므로 그 뒤에 온 경보는 실리지 않는다.
    const claimed = (await db.query<{ alerts: unknown }>("UPDATE alert_diagnoses SET sending = true WHERE korea_day = $1 AND seq = $2 AND state = 'reserved'"
      + ' AND sending = $3 RETURNING alerts', [pinned.korea_day, pinned.seq, pinned.sending])).rows[0];
    if (!claimed) return false;
    const records = storedAlerts(claimed.alerts);
    if (!records) return this.#settle(pinned, 'malformed');
    // 경보는 관리자가 옮겨 온 글이 아니라 현관의 기록이라 quoted로 넘기지 않는다. 어느 칸에 담을지는 접수대가 입력의 판에 맞춰 정한다.
    const submitted = await desk.submit({ messageId: pinned.message_id!, actorId, scope, source: 'alert', request: ALERT_DIAGNOSIS_REQUEST, quoted: [],
      context: records.map(record => ({ kind: 'alert', read: async () => alertRecordText(record) })), stopGeneration: ledger.state === 'recorded' ? ledger.generation : 0 });
    if (submitted === 'accepted') return this.#settle(pinned, null);
    // 접수대가 받지 않았다고 답했다. 표시를 이번에 세웠을 때만 되돌린다: 앞선 시도가 남긴 표시라면 그 입력이 들어갔는지 여전히 모른다.
    if (!pinned.sending) await db.query("UPDATE alert_diagnoses SET sending = false WHERE korea_day = $1 AND seq = $2 AND state = 'reserved'", [pinned.korea_day, pinned.seq]);
    return false;
  }

  // 경보 글이 나갔으면 그 글과 대화를 행에 고정한다.
  async #pin(row: Reserved): Promise<Reserved | 'waiting' | 'lost'> {
    const post = await alertPost(this.ports.db, row.post_key);
    if (post.state !== 'sent') return post.state;
    return (await this.ports.db.query<Reserved>("UPDATE alert_diagnoses SET message_id = $3, conversation_id = $4 WHERE korea_day = $1 AND seq = $2"
      + " AND state = 'reserved' AND message_id IS NULL"
      + ' RETURNING korea_day, seq, post_key, started_at::text AS started_at, message_id, conversation_id, sending',
    [row.korea_day, row.seq, post.messageId, post.conversationId])).rows[0] ?? 'waiting';
  }

  async #settle(row: Reserved, dropped: Dropped | null): Promise<true> {
    const { db, now, log } = this.ports;
    await db.query(`WITH gone AS (
      UPDATE alert_diagnoses SET state = $4, reason = $5, settled_at = $1 WHERE korea_day = $2 AND seq = $3 AND state = 'reserved'
      RETURNING korea_day, seq, reason) ${NOTICE_GONE}`, [now(), row.korea_day, row.seq, dropped ? 'dropped' : 'submitted', dropped]);
    log('alert_diagnosis_sent', { result: dropped ? 'dropped' : 'submitted', ...(dropped ? { reason: dropped } : {}) });
    return true;
  }

  // 접수대는 받았지만 링크가 시한 안에 감독에 싣지 못해 닫은 입력(olive-link-input.ts). 돈 적이 없으니 버린 진단으로 고쳐, 묶음과 간격의 기준에서 뺀다.
  // 관리자가 취소해서 닫힌 것은 고치지 않는다: 고치면 거둔 진단이 다음 울림에 바로 다시 시작한다.
  async #dropLapsed(): Promise<void> {
    const { db, now } = this.ports;
    await db.query(`WITH gone AS (
        UPDATE alert_diagnoses d SET state = 'dropped', reason = 'late', settled_at = $1 FROM front_input_jobs i
        WHERE d.state = 'submitted' AND d.started_at > $2 AND i.message_id = d.message_id AND i.source = 'alert' AND i.outcome = 'lapsed'
          AND NOT EXISTS (SELECT 1 FROM front_input_cancels c WHERE c.input_job_id = i.job_id) RETURNING d.korea_day, d.seq, d.reason) ${NOTICE_GONE}`,
    [now(), now() - INPUT_RETENTION_MS - ALERT_DIAGNOSIS.sendWithinMs]);
  }
}
