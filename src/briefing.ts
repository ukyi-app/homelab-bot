import { randomUUID } from 'node:crypto';
import { Denied, PolicyUnavailable } from './contracts.js';
import type { Scope } from './contracts.js';
import { BRIEFING_TEXT, accountPart, alertPart, checkedPart, clip, dailyNote, deliveryPart, learnedPart, pullPart, rememberedPart } from './daily-note.js';
import type { AccountNote, Checked, NightAlerts, OpenPull, PullReading, RememberedReading } from './daily-note.js';
import type { Database } from './database.js';
import { withdrawnOf, withdrawnSql } from './front-input-jobs.js';
import type { LearnedReading } from './front-learn-types.js';
import type { Policy, PolicyGate } from './policy.js';
import { assembledRisk } from './public-check.js';
import { BRIEFING_KEY } from './store.js';
import type { Store } from './store.js';
import { pastTime } from './whole-reading.js';
import { hourMinute, localDate, parts, zonedTime } from './zoned-time.js';

export { localDate, zonedTime };

export const BRIEFING = Object.freeze({
  scheduleId: 'daily-briefing', leaseMs: 120_000, retryMs: 1000, lateMs: 600_000,
  skipAfterMs: 43_200_000, freshMs: 3_600_000, sourceTimeoutMs: 10_000, maxMissed: 31,
  // "밤사이"의 시작. 예정 시각에서 이만큼 앞이다(08:50이면 전날 20:50).
  nightMs: 43_200_000,
});
// 전할 것이 없어 보내지 않은 회차의 사유. 상태는 missed지만 못 보낸 날이 아니므로 다음 글에 적지 않는다.
export const NOTHING_TO_TELL = 'nothing_to_tell';
// 배운 문장의 근거가 된 말을 거둬 다시 짓는 회차의 사유. 이 회차의 글에는 배운 문장을 싣지 않고 수만 적는다.
const LEARNED_WITHDRAWN = 'learned_withdrawn';
const REDACTED = '[거둔 말에서 배운 문장이 있어 로컬 사본을 지웠습니다]';
// 시각·시간대는 실제 설정에서만 온다. 비어 있으면 자동 발송하지 않는다.
export interface BriefingConfig { time: string | null; timezone: string | null }
// summary는 그대로 글에 실리는 해요체 문장이고, 정상(ok)이면 빈 글이다. unsure는 읽었지만 정상인지 가를 수 없는 것이다.
// alsoUnsure는 문제 말고 가를 수 없는 것도 있다는 뜻이다.
// note는 할 일도 아니고 확인하지 못한 것도 아니지만 글이 나갈 때 함께 알릴 문장이다.
export interface Observation { observedAt: number; status: 'ok' | 'problem' | 'unsure'; summary: string; alsoUnsure?: true; note?: string }
export interface ObservationSource {
  id: string; label: string; kind: 'backup' | 'certificate' | 'disk' | 'scheduled_job'; read(): Promise<Observation>;
}
// 읽지 못하면 던진다. 빈 목록은 읽었는데 없다는 뜻이다.
export interface PullSource { repository: string; read(): Promise<OpenPull[]> }
export interface AlertSource { read(from: number, to: number): Promise<NightAlerts> }
export interface AccountSource { read(at: number): Promise<AccountNote> }
// 읽지 못하면 던진다. 빈 목록은 읽었는데 없다는 뜻이다.
export interface RememberedSource { read(): Promise<RememberedReading> }
// 없는 원본은 읽지 못한 것으로 말한다. 빼면 연결하지 않은 것까지 정상처럼 읽힌다.
// remembered와 learned만 다르다: 스위치가 꺼진 봇에는 기다리는 것이 없으므로, 없으면 아무 말도 하지 않는다.
export interface BriefingSources {
  observations: readonly ObservationSource[]; pulls: readonly PullSource[]; alerts?: AlertSource | undefined; accounts?: AccountSource | undefined;
  remembered?: RememberedSource | undefined;
  // 대화에서 배운 문장(front-learn.ts의 note). null은 읽지 못한 것이다. 없으면 스위치가 꺼진 것이라 아무 말도 하지 않는다.
  learned?: (() => Promise<LearnedReading | null>) | undefined;
}
interface ScheduleRow {
  id: string; owner_id: string; scope: Scope; timezone: string; next_run: string | number;
  payload: { kind?: string; time?: string }; enabled: boolean;
}
interface Claim { schedule: ScheduleRow; slot: number; date: string; token: string; time: string; revision: number; plain: boolean }
// quiet: 전할 것이 없어 보내지 않고 회차를 끝냈다.
export type BriefingOutcome = 'idle' | 'enqueued' | 'quiet' | 'blocked' | 'deferred';

const hm = (time: string) => time.split(':').map(Number) as [number, number];
function shift(slot: number, days: number, time: string, timeZone: string): number {
  const p = parts(slot, timeZone);
  const day = new Date(Date.UTC(p.year, p.month - 1, p.day + days));
  return zonedTime(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), ...hm(time), timeZone);
}
export function latestSlot(now: number, time: string, timeZone: string): number {
  const p = parts(now, timeZone);
  const today = zonedTime(p.year, p.month, p.day, ...hm(time), timeZone);
  return today <= now ? today : shift(today, -1, time, timeZone);
}
export function nextSlot(now: number, time: string, timeZone: string): number {
  return shift(latestSlot(now, time, timeZone), 1, time, timeZone);
}
// config.ts의 BRIEFING_TIME·BRIEFING_TIMEZONE 검사도 이 둘을 쓴다(기동 검사와 ensure()의 판단이 갈리지 않게).
export const validTime = (time: unknown): time is string => typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
export function validZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || !zone) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch { return false; }
}
class StaleBriefing extends Error { constructor() { super('briefing_target_changed'); } }
const target = (policy: Policy): Scope => ({ guild: policy.guild, channel: policy.notificationChannel, parent: null, kind: 'channel' });
const OBSERVED: Record<ObservationSource['kind'], string> = { backup: '백업', certificate: '인증서', disk: '디스크', scheduled_job: '예약 작업' };
// bigint 열에 들어가므로 정수 ms만 받는다. 형식이 틀린 관측은 읽기 불가로 다룬다.
function valid(value: Observation, now: number): boolean {
  return pastTime(value?.observedAt, now) && ['ok', 'problem', 'unsure'].includes(value.status)
    && typeof value.summary === 'string' && (value.note === undefined || typeof value.note === 'string');
}
function deadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error('source_timeout')), ms); })])
    .finally(() => clearTimeout(timer));
}

// 원본 하나의 읽기. 실패와 시간 초과는 undefined다(빈 결과와 다르다).
const attempt = <T>(read: () => Promise<T>): Promise<T | undefined> =>
  deadline(Promise.resolve().then(read), BRIEFING.sourceTimeoutMs).catch(() => undefined);

export class BriefingScheduler {
  constructor(private readonly store: Store, private readonly gate: PolicyGate,
    private readonly sources: BriefingSources, private readonly config: BriefingConfig) {}
  private get db(): Database { return this.store.db; }
  async ensure(): Promise<'enabled' | 'unconfigured'> {
    const { time, timezone } = this.config;
    if (!validTime(time) || !validZone(timezone)) {
      // 끄기와 남은 사본 차단을 한 transaction에서 한다. 이 UPDATE의 예약 행 잠금이 compose의 FOR SHARE와,
      // stop의 회차 행 잠금이 compose의 회차 UPDATE와 부딪혀 작성 중 회차의 큐 확정과 줄 선다.
      await this.store.atomic(async store => {
        await store.db.query('UPDATE schedules SET enabled=false WHERE id=$1', [BRIEFING.scheduleId]);
        const stopped = await this.stop(store.db);
        await store.audit('briefing_unconfigured', BRIEFING.scheduleId, { time, timezone, ...stopped });
      });
      return 'unconfigured';
    }
    const policy = await this.gate.current();
    const scope = target(policy);
    await this.gate.authorize(policy.owner, scope);
    await this.store.atomic(async store => {
      const previous = (await store.db.query<{ enabled: boolean }>('SELECT enabled FROM schedules WHERE id=$1 FOR UPDATE',
        [BRIEFING.scheduleId])).rows[0];
      // 꺼져 있던 예약을 다시 켤 때도 남은 사본을 막는다. 발송 중에 끈 뒤 429로 대기열에 돌아온 옛 회차가 여기에 남을 수 있다.
      if (previous && !previous.enabled) {
        const stopped = await this.stop(store.db);
        if (stopped.blocked) await store.audit('briefing_reenabled', BRIEFING.scheduleId, stopped);
      }
      // 설정이 같으면 next_run을 유지해야 중단 동안 지난 회차를 누락으로 알아챌 수 있다.
      // 꺼져 있었으면 다음 회차부터 다시 센다. 끈 동안의 회차는 보내지도 누락으로 세지도 않는다.
      await store.db.query(`INSERT INTO schedules(id,owner_id,scope,timezone,next_run,payload,enabled) VALUES ($1,$2,$3,$4,$5,$6,true)
        ON CONFLICT (id) DO UPDATE SET owner_id=$2,scope=$3,timezone=$4,payload=$6,enabled=true,
          next_run=CASE WHEN schedules.enabled AND schedules.timezone=$4 AND schedules.payload->>'time'=$7
            THEN schedules.next_run ELSE $5 END`,
      [BRIEFING.scheduleId, policy.owner, JSON.stringify(scope), timezone, nextSlot(store.now(), time, timezone),
        JSON.stringify({ kind: 'daily_briefing', time }), time]);
    });
    return 'enabled';
  }
  // 예약 행을 잠근 transaction 안에서 부른다. 그 예약의 발송 전 사본(pending, 또는 발송을 시작하지 않은 sending)을 막는다.
  // 막는 대상은 최신 outbox_key만이 아니라 briefing_copies에 남은 그 예약의 모든 사본이다(다시 작성한 회차의 옛 revision 포함).
  // 발송을 시작한 행(sent·unknown·dispatch_started)은 보냈을 수 있으니 그대로 두고, 그 회차도 "취소"로 바꾸지 않는다.
  private async stop(tx: Database): Promise<{ blocked: number; started: number }> {
    const id = BRIEFING.scheduleId;
    const runs = (await tx.query<{ slot_date: string; state: string; outbox_key: string | null }>(`SELECT slot_date,state,outbox_key
      FROM briefing_runs WHERE schedule_id=$1 AND state IN ('composing','enqueued') ORDER BY slot_date FOR UPDATE`, [id])).rows;
    const copies = (await tx.query<{ message_key: string }>('SELECT message_key FROM briefing_copies WHERE schedule_id=$1', [id])).rows;
    const keys = [...new Set([...runs.flatMap(run => run.outbox_key ? [run.outbox_key] : []), ...copies.map(copy => copy.message_key)])];
    // 게시자의 dispatch 표시가 state='sending'을 요구하므로 발송 시작 전 sending을 blocked로 바꾸면 보내지 않는다.
    const blocked = new Set(keys.length ? (await tx.query<{ message_key: string }>(`UPDATE outbox SET state='blocked'
      WHERE message_key=ANY($1::text[]) AND (state='pending' OR (state='sending' AND dispatch_started=false))
      RETURNING message_key`, [keys])).rows.map(row => row.message_key) : []);
    const started = new Set(keys.length ? (await tx.query<{ message_key: string }>(`SELECT DISTINCT message_key FROM outbox
      WHERE message_key=ANY($1::text[]) AND (state IN ('sent','unknown') OR dispatch_started)`, [keys])).rows.map(row => row.message_key) : []);
    // 작성 중 회차는 lease를 지워 작성 중인 쪽의 큐 확정(lease_token 일치 조건)이 실패하게 한다.
    const closed = runs.filter(run => run.state === 'composing'
      || (run.outbox_key !== null && blocked.has(run.outbox_key) && !started.has(run.outbox_key))).map(run => run.slot_date);
    if (closed.length) await tx.query(`UPDATE briefing_runs SET state='blocked',reason='schedule_disabled',lease_token=NULL,lease_until=NULL,
      updated_at=$3 WHERE schedule_id=$1 AND slot_date=ANY($2::text[])`, [id, closed, this.store.now()]);
    return { blocked: blocked.size, started: started.size };
  }
  async tick(): Promise<BriefingOutcome> {
    // 예약 행은 DB를 같이 쓰는 봇이 함께 본다. 시각이 없는 봇이 다른 봇의 회차를 자기 원본으로 닫지 않게 한다.
    if (!validTime(this.config.time) || !validZone(this.config.timezone)) return 'idle';
    const claim = await this.claim();
    return claim ? this.compose(claim) : 'idle';
  }
  private async claim(): Promise<Claim | undefined> {
    return this.db.transaction(async tx => {
      const schedule = (await tx.query<ScheduleRow>('SELECT * FROM schedules WHERE id=$1 AND enabled=true FOR UPDATE', [BRIEFING.scheduleId])).rows[0];
      const time = schedule?.payload.time;
      if (!schedule || schedule.payload.kind !== 'daily_briefing' || !validTime(time) || !validZone(schedule.timezone)) return;
      const zone = schedule.timezone;
      const now = this.store.now();
      const slot = latestSlot(now, time, zone);
      const date = localDate(slot, zone);
      // 발송을 시작하지 않은 지난 회차와 12시간 넘게 못 보낸 회차는 막고 누락으로 남긴다. 최신 회차와 몰아 보내지 않는다.
      // 게시자가 이 정리를 앞지르지 않도록 기동 때는 tick을 게시자보다 먼저 돌린다(DECISIONS T20 기동 순서).
      const stale = (await tx.query<{ slot_date: string; slot_at: string | number; outbox_key: string }>(`SELECT slot_date,slot_at,outbox_key
        FROM briefing_runs r WHERE schedule_id=$1 AND state='enqueued' AND (slot_at<$2 OR slot_at<$3)
        AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.message_key=r.outbox_key AND (o.state IN ('sent','unknown') OR o.dispatch_started))
        FOR UPDATE`, [schedule.id, slot, now - BRIEFING.skipAfterMs])).rows;
      for (const run of stale) {
        await tx.query(`UPDATE outbox SET state='blocked' WHERE message_key=$1
          AND (state='pending' OR (state='sending' AND dispatch_started=false))`, [run.outbox_key]);
        await tx.query('UPDATE briefing_runs SET state=$3,reason=$4,updated_at=$5 WHERE schedule_id=$1 AND slot_date=$2',
          [schedule.id, run.slot_date, 'missed', Number(run.slot_at) < slot ? 'superseded_by_later_slot' : 'too_late', now]);
      }
      if (Number(schedule.next_run) <= now) {
        // 중단 동안 지난 회차는 몰아 보내지 않는다. 누락으로만 남기고 최신 회차 하나에 표시한다.
        let count = 0;
        for (let missed = Number(schedule.next_run); missed < slot && count < BRIEFING.maxMissed; missed = shift(missed, 1, time, zone), count++) {
          await tx.query(`INSERT INTO briefing_runs(schedule_id,slot_date,slot_at,state,reason,created_at,updated_at)
            VALUES ($1,$2,$3,'missed','not_sent_while_down',$4,$4) ON CONFLICT DO NOTHING`, [schedule.id, localDate(missed, zone), missed, now]);
        }
        await tx.query(`UPDATE briefing_runs SET state='missed',reason='superseded_by_later_slot',lease_token=NULL,lease_until=NULL,updated_at=$3
          WHERE schedule_id=$1 AND state='composing' AND slot_at<$2`, [schedule.id, slot, now]);
        await tx.query(`INSERT INTO briefing_runs(schedule_id,slot_date,slot_at,state,created_at,updated_at)
          VALUES ($1,$2,$3,'composing',$4,$4) ON CONFLICT DO NOTHING`, [schedule.id, date, slot, now]);
        await tx.query('UPDATE schedules SET next_run=$2 WHERE id=$1', [schedule.id, shift(slot, 1, time, zone)]);
      }
      if (this.expired(slot)) {
        await tx.query(`UPDATE briefing_runs SET state='missed',reason='too_late',lease_token=NULL,lease_until=NULL,updated_at=$3
          WHERE schedule_id=$1 AND slot_date=$2 AND state='composing'`, [schedule.id, date, now]);
        return;
      }
      await this.recall(tx, schedule.id, date, now);
      // 같은 회차를 두 인스턴스가 함께 만들지 않게 lease를 잡는다. 만료된 composing은 재시작 뒤 다시 잡는다.
      const token = randomUUID();
      const held = (await tx.query<{ revision: number; reason: string | null }>(`UPDATE briefing_runs SET lease_token=$3,lease_until=$4,updated_at=$5
        WHERE schedule_id=$1 AND slot_date=$2 AND state='composing' AND (lease_until IS NULL OR lease_until<=$5) RETURNING revision,reason`,
      [schedule.id, date, token, now + BRIEFING.leaseMs, now])).rows[0];
      return held ? { schedule, slot, date, token, time, revision: Number(held.revision), plain: held.reason === LEARNED_WITHDRAWN } : undefined;
    });
  }
  // 오늘 글에 실은 배운 문장의 말을 거뒀는데 발송을 시작하지 않았으면 그 사본을 막고 지운 뒤 다시 짓게 한다.
  // 게시자가 먼저 막은 사본도 여기서 찾는다(store.ts의 dispatchDelivery). 발송을 시작한 글은 Discord에 닿았을 수 있어 그대로 둔다.
  private async recall(tx: Database, schedule: string, date: string, now: number): Promise<void> {
    const key = (await tx.query<{ outbox_key: string }>(`SELECT r.outbox_key FROM briefing_runs r JOIN briefing_copies c ON c.message_key=r.outbox_key
      WHERE r.schedule_id=$1 AND r.slot_date=$2 AND r.state='enqueued'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(c.memory_ids) AS m(id) WHERE ${withdrawnSql('m.id')}) FOR UPDATE OF r`, [schedule, date])).rows[0]?.outbox_key;
    if (key === undefined) return;
    await tx.query(`UPDATE outbox SET state='blocked' WHERE message_key=$1 AND (state='pending' OR (state='sending' AND dispatch_started=false))`, [key]);
    if ((await tx.query("SELECT 1 FROM outbox WHERE message_key=$1 AND (state<>'blocked' OR dispatch_started)", [key])).rows.length) return;
    await tx.query(`UPDATE outbox SET payload=jsonb_set(jsonb_set(payload,'{content}',to_jsonb($2::text)),'{classification}','"redacted"') WHERE message_key=$1`, [key, REDACTED]);
    await tx.query(`UPDATE briefing_runs SET state='composing',revision=revision+1,outbox_key=NULL,reason=$3,lease_token=NULL,lease_until=NULL,updated_at=$4
      WHERE schedule_id=$1 AND slot_date=$2`, [schedule, date, LEARNED_WITHDRAWN, now]);
  }
  private async compose(claim: Claim): Promise<BriefingOutcome> {
    const { schedule } = claim;
    try {
      // 대상은 저장된 값이 아니라 현재 정책의 owner·알림 채널이다. 철회는 막고 정책 확인 불가는 미룬다.
      const policy = await this.gate.current();
      const owner = policy.owner;
      const scope = target(policy);
      await this.gate.authorize(owner, scope);
      if (owner !== schedule.owner_id || scope.guild !== schedule.scope.guild || scope.channel !== schedule.scope.channel) {
        await this.store.atomic(async store => {
          await store.db.query('UPDATE schedules SET owner_id=$2,scope=$3 WHERE id=$1', [schedule.id, owner, JSON.stringify(scope)]);
          await store.audit('briefing_target_updated', schedule.id, { owner: owner !== schedule.owner_id, channel: scope.channel !== schedule.scope.channel });
        });
      }
      // 원본을 함께 읽어 작성 시간이 원본 수에 비례해 lease를 넘지 않게 한다.
      const [read, remembered, pulls, night, checked, accounts, failures] = await Promise.all([this.learned(claim.slot), this.remembered(claim.slot), this.pulls(), this.night(claim.slot), this.checked(), this.accounts(claim.slot), this.failures(claim)]);
      return await this.db.transaction(async tx => {
        // 예약 끄기(ensure)와 줄 세운다. 끄기가 먼저 끝났으면 이 회차의 lease가 이미 지워졌거나 여기서 막는다.
        // 큐 확정이 먼저 끝났으면 끄기가 이 잠금을 기다렸다가 방금 넣은 사본을 막는다.
        const active = (await tx.query<{ enabled: boolean }>('SELECT enabled FROM schedules WHERE id=$1 FOR SHARE', [schedule.id])).rows[0];
        if (!active?.enabled) {
          const closed = (await tx.query(`UPDATE briefing_runs SET state='blocked',reason='schedule_disabled',lease_token=NULL,lease_until=NULL,
            updated_at=$4 WHERE schedule_id=$1 AND slot_date=$2 AND lease_token=$3 AND state='composing' RETURNING slot_date`,
          [schedule.id, claim.date, claim.token, this.store.now()])).rows.length;
          return closed ? 'blocked' : 'idle';
        }
        // 큐에 넣기 직전에 최신 권한을 다시 본다. 게시 직전 검사는 게시자가 한 번 더 한다.
        // 작성 중에 대상 설정만 바뀌었으면 막지 않고 새 대상으로 다시 작성한다. 실제 철회는 authorize가 막는다.
        const latest = await this.gate.current();
        if (latest.owner !== owner || latest.guild !== scope.guild || latest.notificationChannel !== scope.channel) throw new StaleBriefing();
        const current = await this.gate.withDatabase(tx).authorize(owner, scope);
        const zone = schedule.timezone;
        const skip = async (reason: string) => (await tx.query(`UPDATE briefing_runs SET state='missed',reason=$4,lease_token=NULL,lease_until=NULL,updated_at=$5
          WHERE schedule_id=$1 AND slot_date=$2 AND lease_token=$3 AND state='composing' AND lease_until>$5 RETURNING slot_date`,
        [schedule.id, claim.date, claim.token, reason, this.store.now()])).rows.length > 0;
        // 원본을 읽는 동안 기한이 지날 수 있다.
        if (this.expired(claim.slot)) { await skip('too_late'); return 'idle'; }
        const yesterday = shift(claim.slot, -1, claim.time, zone);
        const learned = read && await this.unwithdrawn(tx, read, claim.plain);
        let inputs: string[] = [];
        const note = dailyNote(shown => {
          const first = learnedPart(learned, shown);
          // 글이 길면 더 적은 문장으로 다시 부른다. 마지막에 부른 것이 실린 것이다.
          inputs = first.inputs ?? [];
          return [first, rememberedPart(remembered, yesterday, this.store.now(), zone, shown), pullPart(pulls, current, this.store.now(), zone, shown), alertPart(night, zone, shown), checkedPart(checked, zone),
            accountPart(accounts), deliveryPart(failures, this.late(claim))];
        });
        if (note === null) return await skip(NOTHING_TO_TELL) ? 'quiet' : 'idle';
        // 표식을 읽지 못하면 PolicyUnavailable로 미룬다(작성한 글을 검사 없이 넣지 않는다).
        const safe = assembledRisk(note, current) === null;
        const content = safe ? note : BRIEFING_TEXT.withheld;
        // 다시 작성한 회차(기억이 든 옛 사본을 memory.ts가 막은 경우)는 새 멱등 키를 쓴다. 막은 이전 사본과 겹치지 않게 한다.
        const key = `${BRIEFING_KEY}${schedule.id}:${claim.date}${claim.revision ? `:r${claim.revision}` : ''}`;
        const held = (await tx.query(`UPDATE briefing_runs SET state='enqueued',outbox_key=$4,lease_token=NULL,lease_until=NULL,updated_at=$5
          WHERE schedule_id=$1 AND slot_date=$2 AND lease_token=$3 AND state='composing' AND lease_until>$5 RETURNING slot_date`,
        [schedule.id, claim.date, claim.token, key, this.store.now()])).rows.length;
        if (!held) return 'idle';
        // 이 글에는 기억을 싣지 않는다. 담은 것의 칸에는 배운 문장의 근거가 된 말의 작업 ID를 적어, 보내기 전에 거둔 말이면 막는다.
        // 행은 예약을 끌 때 막을 사본을 찾는 데도 쓰므로 담은 것이 없어도 적는다.
        await tx.query('INSERT INTO briefing_copies VALUES ($1,$2,$3,$4,$5)', [key, schedule.id, claim.date, JSON.stringify(safe ? [...new Set(inputs)] : []), this.store.now()]);
        await this.store.enqueue({ key, actor: owner, scope, revision: current.revision,
          services: [], payload: { kind: 'message', channel: scope.channel, content, classification: 'safe_summary' } }, tx);
        return 'enqueued';
      });
    } catch (error) {
      if (error instanceof Denied) return this.close(claim, 'authorization_revoked');
      if (error instanceof PolicyUnavailable || error instanceof StaleBriefing) {
        await this.db.query(`UPDATE briefing_runs SET lease_until=$4 WHERE schedule_id=$1 AND slot_date=$2 AND lease_token=$3`,
          [schedule.id, claim.date, claim.token, this.store.now() + (error instanceof StaleBriefing ? 0 : BRIEFING.retryMs)]);
        return 'deferred';
      }
      throw error;
    }
  }
  private async close(claim: Claim, reason: string): Promise<'blocked'> {
    await this.store.atomic(async store => {
      await store.db.query(`UPDATE briefing_runs SET state='blocked',reason=$4,lease_token=NULL,lease_until=NULL,updated_at=$5
        WHERE schedule_id=$1 AND slot_date=$2 AND lease_token=$3 AND state='composing'`,
      [claim.schedule.id, claim.date, claim.token, reason, store.now()]);
      await store.audit('briefing_blocked', `${claim.schedule.id}:${claim.date}`, { reason });
    });
    return 'blocked';
  }
  private remaining(slot: number): number { return slot + BRIEFING.skipAfterMs - this.store.now(); }
  private expired(slot: number): boolean { return this.remaining(slot) < 0; }
  private late(claim: Claim): string | null {
    const now = this.store.now(), zone = claim.schedule.timezone;
    return now - claim.slot > BRIEFING.lateMs ? BRIEFING_TEXT.late(claim.time, hourMinute(now, zone)) : null;
  }
  // 모든 쪽이 전해진 마지막 글 뒤로 보내지 못했거나 전해졌는지 모르는 날. 그 안내를 실은 글도 전해지지 않았을 수 있어 마지막 글까지만 보지 않는다.
  // 다시 보내지 않고 알리기만 한다. 발송함 행이 없으면 끝나고 정리된 글이다.
  private async failures(claim: Claim): Promise<string[]> {
    const rows = (await this.db.query<{ slot_date: string; state: string; pages: string | null }>(`SELECT r.slot_date,r.state,
        (SELECT string_agg(o.state,',') FROM outbox o WHERE o.message_key=r.outbox_key) AS pages
      FROM briefing_runs r WHERE r.schedule_id=$1 AND r.slot_at<$2 AND r.state<>'composing' AND r.reason IS DISTINCT FROM $3
        AND r.slot_at>COALESCE((SELECT max(d.slot_at) FROM briefing_runs d WHERE d.schedule_id=$1 AND d.slot_at<$2 AND d.state='enqueued'
          AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.message_key=d.outbox_key AND o.state<>'sent')),0)
      ORDER BY r.slot_at`, [claim.schedule.id, claim.slot, NOTHING_TO_TELL])).rows;
    const outcome = ({ state, pages }: (typeof rows)[number]) => state !== 'enqueued' ? 'missed'
      : pages?.includes('blocked') ? 'previousBlocked' : pages?.includes('unknown') ? 'previousUnknown' : 'previousPending';
    return (['missed', 'previousBlocked', 'previousUnknown', 'previousPending'] as const).flatMap(kind => {
      const dates = rows.filter(row => outcome(row) === kind).map(row => { const [, month, day] = row.slot_date.split('-').map(Number); return `${month}월 ${day}일`; });
      if (!dates.length) return [];
      // 누락 기록은 중단 한 번에 최대 maxMissed회라 그 이상은 하한으로만 말한다.
      const more = dates.length > 7 ? ` 외 ${dates.length - 7}일${dates.length >= BRIEFING.maxMissed ? ' 이상' : ''}` : '';
      return [BRIEFING_TEXT[kind](`${dates.slice(0, 7).join(', ')}${more}`)];
    });
  }
  // 읽기 한 번의 한도보다 기한이 더 남았을 때만 읽는다. 기다리다 기한을 넘기면 그 줄이 아니라 그날 글 전체가 빠진다.
  private async inTime<T>(slot: number, read: () => Promise<T>): Promise<T | null> {
    return this.remaining(slot) > BRIEFING.sourceTimeoutMs ? await attempt(read) ?? null : null;
  }
  private async remembered(slot: number): Promise<RememberedReading | null | undefined> {
    const { remembered } = this.sources;
    return remembered && this.inTime(slot, () => remembered.read());
  }
  private async learned(slot: number): Promise<LearnedReading | null | undefined> {
    const { learned } = this.sources;
    return learned && this.inTime(slot, learned);
  }
  // 읽은 뒤에 거둔 말의 문장은 세지도 않는다. 한 번 막힌 회차와 그사이 거둔 말이 있는 글에는 남은 문장도 수로만 적는다.
  private async unwithdrawn(tx: Database, reading: LearnedReading, plain: boolean): Promise<LearnedReading> {
    const gone = await withdrawnOf(tx, reading.sentences.flatMap(item => item.inputs));
    if (!plain && !gone.size) return reading;
    return { ...reading, sentences: [], hidden: reading.hidden + reading.sentences.filter(item => !item.inputs.some(id => gone.has(id))).length };
  }
  private pulls(): Promise<PullReading[]> {
    return Promise.all(this.sources.pulls.map(async source => ({ repository: source.repository, pulls: await attempt(() => source.read()) ?? null })));
  }
  private async night(slot: number): Promise<NightAlerts | null> {
    const { alerts } = this.sources;
    return alerts ? await attempt(() => alerts.read(slot - BRIEFING.nightMs, this.store.now())) ?? null : null;
  }
  private async accounts(slot: number): Promise<AccountNote | null> {
    const { accounts } = this.sources;
    return accounts ? this.inTime(slot, () => accounts.read(this.store.now())) : null;
  }
  // 정상은 현재 관측이 있을 때만 말한다. 읽지 못했거나 오래된 관측은 마지막으로 읽은 때와 함께 확인하지 못했다고 말한다.
  private async checked(): Promise<Checked[]> {
    const now = this.store.now();
    const { observations } = this.sources;
    // 미래 시각 검사는 읽은 뒤의 현재 시각과 한다. 작성 시작 시각(now)과 비교하면 원본이 읽는 동안 시계가 지나간 것만으로
    // 방금 읽은 관측이 '미래'가 돼 읽기 불가로 버려진다.
    const read = await Promise.all(observations.map(source => attempt(() => source.read())
      .then(value => value && valid(value, this.store.now()) ? value : undefined)));
    const checked: Checked[] = [];
    for (const [index, source] of observations.entries()) {
      const observation = read[index];
      const last = (await this.db.query<{ last_ok_at: string | number | null }>(`INSERT INTO briefing_observations VALUES ($1,$2,$3,$4)
        ON CONFLICT (source_id) DO UPDATE SET last_ok_at=COALESCE($2,briefing_observations.last_ok_at),last_attempt_at=$3,last_status=$4
        RETURNING last_ok_at`, [source.id, observation?.observedAt ?? null, now, observation?.status ?? 'unavailable'])).rows[0]?.last_ok_at;
      const lastReadAt = last == null ? null : Number(last);
      if (!observation || now - observation.observedAt > BRIEFING.freshMs) checked.push({ label: source.label, state: 'unread', text: '', lastReadAt });
      else checked.push({ label: source.label, state: observation.status, text: clip(observation.summary.replace(/\s+/g, ' ').trim(), 400),
        alsoUnsure: observation.alsoUnsure, note: observation.note, lastReadAt });
    }
    return [...checked, ...Object.entries(OBSERVED).filter(([kind]) => !observations.some(source => source.kind === kind))
      .map(([, label]) => ({ label, state: 'unread' as const, text: '', lastReadAt: null }))];
  }
}
