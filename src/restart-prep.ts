import type { Scope } from './contracts.js';
import type { Database } from './database.js';
import type { PolicyGate } from './policy.js';
import { RAW_TEXT_PURGE_ROUND_LIMIT, RAW_TEXT_RETENTION_MS } from './raw-text-retention.js';
import type { RawTextPurged } from './raw-text-retention.js';
import type { Store } from './store.js';
import { JOB_FINAL, sessionHeld } from './task-bridge.js';

// 현관을 다시 켤 때의 준비(O08 할 일 12, AC-02). 원문 정리(raw-text-retention.ts)는 끝나지 않은 작업·누락 복구 대기·확정 전
// 스레드 게시의 원문을 고르지 않는다. 멈추기 전부터 남은 그 셋을 첫 기동에서 한 번 끝 상태로 옮겨 정리가 고르게 한다.
// 함정: 이 종결은 살아 있는 대기도 구분하지 않고 끝낸다. 그래서 controls 표식으로 한 DB에서 한 번만 돌고, 기동 순서상 수신을 열기 전에 부른다.
// 표식이 있는 DB를 옛 백업으로 되돌리면 표식도 사라져 다음 기동이 다시 돈다(그 백업의 대기도 멈추기 전 것이다).
export const RESTART_SETTLED_KEY = 'restart_settled';
// 7일 지난 원문 집계를 한 번 마쳤다는 표식. 0건이어도 남겨 다음 기동에서 다시 세지 않는다.
export const RESTART_OVERDUE_KEY = 'restart_overdue_counted';
export const RESTART_SETTLED_REASON = 'restart_settled';
export interface StaleSettled { jobs: number; buffered: number; threads: number }

// 행 값은 읽지 않고 상태만 바꾼다. 모두 상태 조건이 있어 다시 불러도 바뀌는 행이 없다.
async function settleRows(db: Database, now: number): Promise<StaleSettled> {
  // 작업자가 꺼진 동안의 작업이라 상태 전이(store.ts)를 거치지 않고 바로 끝내므로 그 취소 안내(cancelledNotice)는 게시하지 않는다.
  // lease를 비워 다른 경로가 잡지 않게 한다.
  // 함정: 작업 종류별 닫기도 거치지 않는다. 리뷰 결과 기록(pr_reviews.review_outcome)과 작업 세션 닫기는 하지 않는다.
  // CHANGE 하위 작업이면 변경 바퀴(change-runtime.ts)가 끝난 하위 작업을 보고 변경을 닫고, 그 단계 안내(cancelled·failed 등)를 게시할 수 있다.
  const jobs = (await db.query<{ id: string }>(`UPDATE jobs SET state='cancelled',wait_reason=$2,finished_at=$1,lease_token=NULL,lease_until=NULL
    WHERE state<>ALL($3::text[]) RETURNING id`, [now, RESTART_SETTLED_REASON, [...JOB_FINAL]])).rows.length;
  // 버림 표시는 수신 경로(discord.ts)의 ignored 꼴을 따른다. 본문은 다음 정리가 비운다.
  const buffered = (await db.query<{ id: string }>(`UPDATE events SET buffered=false,payload=payload || jsonb_build_object('ignored',$1::text)
    WHERE buffered=true RETURNING id`, [RESTART_SETTLED_REASON])).rows.length;
  // unknown은 보냈을 수도 있는 상태지만 확인할 길(대조)은 멈추기 전 것이라 다시 대조하지 않고 막는다.
  const threads = (await db.query<{ id: string }>(`UPDATE outbox SET state='blocked',lease_token=NULL,lease_until=NULL
    WHERE payload->>'kind'='thread' AND state IN ('pending','sending','unknown') RETURNING id`)).rows.length;
  return { jobs, buffered, threads };
}

export function settleStaleWork(db: Database, now: number): Promise<StaleSettled> {
  return db.transaction(tx => settleRows(tx, now));
}

// 첫 기동에서만 종결한다. 표식과 종결이 한 트랜잭션이라 중간에 실패하면 둘 다 없던 일이 되고 다음 기동이 다시 한다.
// 이미 표식이 있으면 null(아무것도 바꾸지 않음).
export function settleBeforeFirstStart(db: Database, now: number): Promise<StaleSettled | null> {
  return db.transaction(async tx => {
    const first = (await tx.query<{ key: string }>(`INSERT INTO controls VALUES ($1,jsonb_build_object('at',$2::bigint))
      ON CONFLICT DO NOTHING RETURNING key`, [RESTART_SETTLED_KEY, now])).rows.length;
    if (!first) return null;
    const settled = await settleRows(tx, now);
    await tx.query('INSERT INTO audit(kind,subject,detail,created_at) VALUES ($1,$2,$3,$4)',
      ['restart_settled', RESTART_SETTLED_KEY, JSON.stringify(settled), now]);
    return settled;
  });
}

export type OverdueColumn = 'events' | 'prompts' | 'results' | 'outbox';
export type OverdueReason = 'buffered' | 'job_open' | 'post_pending' | 'session_held' | 'other';
export interface OverdueCount { column: OverdueColumn; reason: OverdueReason; count: number }

// 7일이 지났는데 원문이 남은 행을 칸·이유별로 센다. 칸과 시각 조건은 raw-text-retention.ts의 정리와 같고, 정리의 예외 조건을 이유로 가른다.
// other는 예외에 들지 않는데 그 바퀴 정리가 지우지 못한 행이다(잠긴 받은 글을 건너뜀 등). 값은 읽지 않는다.
// 함정: now는 그 바퀴 정리의 now와 같아야 한다. 다르면 그 사이 7일 선을 넘은 행이 other로 잡힌다.
export async function countOverdueRawText(db: Database, now: number, retentionMs = RAW_TEXT_RETENTION_MS): Promise<OverdueCount[]> {
  const rows = (await db.query<{ kind: OverdueColumn; reason: OverdueReason; count: string }>(`
    SELECT 'events' AS kind, CASE
        WHEN e.buffered THEN 'buffered'
        WHEN EXISTS (SELECT 1 FROM jobs j WHERE j.event_id=e.id AND j.state<>ALL($2::text[])) THEN 'job_open'
        WHEN EXISTS (SELECT 1 FROM outbox o WHERE o.payload->>'kind'='thread' AND o.payload->>'content'=e.id AND o.state IN ('pending','sending','unknown')) THEN 'post_pending'
        ELSE 'other' END AS reason, count(*) AS count
      FROM events e WHERE e.text_purged_at IS NULL AND e.received_at<=$1 AND jsonb_typeof(e.payload->'text')='string' AND e.payload->>'text'<>''
      GROUP BY 2
    UNION ALL
    SELECT 'prompts', CASE WHEN j.state<>ALL($2::text[]) THEN 'job_open' WHEN ${sessionHeld('q.job_id')} THEN 'session_held' ELSE 'other' END, count(*)
      FROM codex_questions q JOIN jobs j ON j.id=q.job_id
      WHERE q.prompt_purged_at IS NULL AND COALESCE(j.finished_at, q.created_at)<=$1 GROUP BY 2
    UNION ALL
    SELECT 'results', CASE WHEN j.state<>ALL($2::text[]) THEN 'job_open' WHEN ${sessionHeld('r.job_id')} THEN 'session_held' ELSE 'other' END, count(*)
      FROM results r JOIN jobs j ON j.id=r.job_id
      WHERE r.result_purged_at IS NULL AND COALESCE(j.finished_at, r.created_at)<=$1 GROUP BY 2
    UNION ALL
    SELECT 'outbox', CASE WHEN o.state IN ('sent','blocked') THEN 'other' ELSE 'post_pending' END, count(*)
      FROM outbox o WHERE o.content_purged_at IS NULL AND o.available_at<=$1
      AND o.payload->>'kind'<>'thread' AND jsonb_typeof(o.payload->'content')='string' AND o.payload->>'content'<>''
      GROUP BY 2`, [now - retentionMs, [...JOB_FINAL]])).rows;
  const order = (row: { column: string; reason: string }) => `${COLUMNS.indexOf(row.column as OverdueColumn)}:${REASONS.indexOf(row.reason as OverdueReason)}`;
  return rows.map(row => ({ column: row.kind, reason: row.reason, count: Number(row.count) }))
    .filter(row => row.count > 0).sort((a, b) => order(a).localeCompare(order(b)));
}
const COLUMNS: readonly OverdueColumn[] = ['events', 'prompts', 'results', 'outbox'];
const REASONS: readonly OverdueReason[] = ['buffered', 'job_open', 'post_pending', 'session_held', 'other'];
const COLUMN_TEXT: Record<OverdueColumn, string> = { events: '받은 글', prompts: '모델 질문', results: '작업 결과', outbox: '게시 본문' };
const REASON_TEXT: Record<OverdueReason, string> = { buffered: '누락 복구 대기', job_open: '끝나지 않은 작업', post_pending: '확정 전 게시',
  session_held: '세션 정리 전', other: '정리가 건너뜀(잠금 등)' };

// 관리자 알림 글. 칸 이름·이유·건수만 코드가 채운다(원문 값은 싣지 않는다).
export function overdueText(counts: readonly OverdueCount[]): string {
  const lines = COLUMNS.flatMap(column => {
    const rows = counts.filter(row => row.column === column);
    if (!rows.length) return [];
    const total = rows.reduce((sum, row) => sum + row.count, 0);
    return [`- ${COLUMN_TEXT[column]} ${total}건: ${rows.map(row => `${REASON_TEXT[row.reason]} ${row.count}`).join(', ')}`];
  });
  return ['다시 켠 뒤 첫 정리를 마쳤는데 7일이 지난 원문이 남았어요. 원문은 싣지 않았어요.', ...lines].join('\n');
}

export interface PurgeRound { now: number; purged: RawTextPurged }

// 첫 기동의 정리가 끝난 뒤 한 번 센다. 0건이면 알리지 않고 표식만 남긴다. 남았으면 경보 중계(alerts.ts)처럼 알림 채널에
// outbox 글 하나를 넣는다. 발송은 게시자가 발송 한 길(outbound.ts)로 한다. 표식·글이 한 트랜잭션이라 실패하면 다음 정리 뒤 다시 센다.
// 그 바퀴 정리가 한 칸이라도 한 바퀴 최대치만큼 지웠으면 다음 바퀴가 더 지울 수 있어, 세지도 표식을 남기지도 않고 'deferred'를 낸다.
// 이미 셌으면 null.
export async function reportOverdueOnce(store: Store, gate: PolicyGate, round: PurgeRound, retentionMs = RAW_TEXT_RETENTION_MS): Promise<OverdueCount[] | null | 'deferred'> {
  if (Object.values(round.purged).some(count => count >= RAW_TEXT_PURGE_ROUND_LIMIT)) return 'deferred';
  const p = await gate.current();
  const scope: Scope = { guild: p.guild, channel: p.notificationChannel, parent: null, kind: 'channel' };
  return store.db.transaction(async tx => {
    const now = round.now;
    const first = (await tx.query<{ key: string }>(`INSERT INTO controls VALUES ($1,jsonb_build_object('at',$2::bigint))
      ON CONFLICT DO NOTHING RETURNING key`, [RESTART_OVERDUE_KEY, now])).rows.length;
    if (!first) return null;
    const counts = await countOverdueRawText(tx, now, retentionMs);
    if (!counts.length) return counts;
    const current = await gate.withDatabase(tx).authorize(p.owner, scope);
    const conversation = store.scopeId(scope);
    await tx.query(`INSERT INTO conversations(id,owner_id,scope,channel_id,created_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [conversation, current.owner, JSON.stringify(scope), scope.channel, now]);
    await store.enqueue({ key: `${RESTART_OVERDUE_KEY}:${now}`, actor: current.owner, scope, conversation, revision: current.revision,
      payload: { kind: 'message', channel: scope.channel, content: overdueText(counts), classification: 'safe_summary' } }, tx);
    return counts;
  });
}
