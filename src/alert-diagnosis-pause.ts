// 심각 경보의 자동 진단을 잠시 끄는 값(migrations/036_alert_diagnosis.sql의 alert_diagnosis_pause). 관리 진입점(admin.ts)이 쓰고
// 자동 진단(alert-diagnosis.ts)이 읽는다. 끝나는 시각이 늘 있어, 아무도 켜지 않아도 저절로 다시 켜진다.
import type { Database } from './database.js';

type Db = Pick<Database, 'query'>;
// maxMs는 036의 CHECK와 같은 값이고 시험이 대조한다.
export const ALERT_DIAGNOSIS_PAUSE = Object.freeze({ defaultMs: 4 * 3_600_000, maxMs: 24 * 3_600_000 });

const DURATION = /^([1-9][0-9]{0,3})([mh])$/;
// 관리 명령의 기간("90m", "4h"). 꼴이 틀리거나 상한을 넘으면 undefined다.
export function pauseDuration(raw: string): number | undefined {
  const [, count, unit] = DURATION.exec(raw) ?? [];
  if (count === undefined) return undefined;
  const ms = Number(count) * (unit === 'h' ? 3_600_000 : 60_000);
  return ms <= ALERT_DIAGNOSIS_PAUSE.maxMs ? ms : undefined;
}

// 꺼져 있으면 다시 켜지는 시각, 켜져 있으면 null. 읽지 못하면 던진다: 부르는 쪽은 켜진 것으로 보지 않고 진단하지 않는다.
export async function pausedUntil(db: Db, now: number): Promise<number | null> {
  const row = (await db.query<{ until_at: unknown }>('SELECT until_at::text AS until_at FROM alert_diagnosis_pause WHERE id = 1')).rows[0];
  if (!row) return null;
  if (typeof row.until_at !== 'string' || !/^\d{1,16}$/.test(row.until_at)) throw new Error('alert_diagnosis_pause_malformed');
  const until = Number(row.until_at);
  return until > now ? until : null;
}
// 이미 꺼져 있으면 끝나는 시각을 새로 정한다. 보고가 초 단위라 적는 값도 초로 내린다.
export async function pauseDiagnosis(db: Db, durationMs: number, now: number, actor: string): Promise<number> {
  const until = Math.floor((now + durationMs) / 1000) * 1000;
  await db.query('INSERT INTO alert_diagnosis_pause(id, until_at, set_at, actor) VALUES (1,$1,$2,$3)'
    + ' ON CONFLICT (id) DO UPDATE SET until_at = EXCLUDED.until_at, set_at = EXCLUDED.set_at, actor = EXCLUDED.actor', [until, now, actor]);
  return until;
}
// 꺼져 있던 것을 켰으면 true. 시각이 이미 지났으면 false다.
export async function resumeDiagnosis(db: Db, now: number): Promise<boolean> {
  return (await db.query<{ paused: boolean }>('DELETE FROM alert_diagnosis_pause RETURNING until_at > $1 AS paused', [now])).rows[0]?.paused === true;
}
