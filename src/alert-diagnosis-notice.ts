// 자동 진단을 하지 않은 까닭을 그 경보의 스레드에 알리는 고정 글 한 줄. 까닭은 자리를 쓰는 트랜잭션이나 진단을 버리는 문장이
// alert_diagnosis_notices에 적고, 여기서 경보 글이 나간 뒤 발송함에 넣는다. 경보의 라벨 값은 싣지 않는다.
import { ALERT_DIAGNOSIS, koreaDay } from './alert-diagnosis-limits.js';
import type { Scope } from './contracts.js';
import type { Database } from './database.js';
import type { Log } from './log.js';
import type { PolicyGate } from './policy.js';
import type { Store } from './store.js';

type Db = Pick<Database, 'query'>;
export const ALERT_DIAGNOSIS_NOTICE = Object.freeze({
  total_limit: '오늘 자동 진단을 다 써서 알리기만 해요. 봐 달라고 하면 진단할게요.',
  alert_limit: '이 경보는 오늘 자동 진단을 다 써서 알리기만 해요. 봐 달라고 하면 진단할게요.',
  bundled: '방금 시작한 진단이 있어 알리기만 해요. 따로 봐 달라고 하면 진단할게요.',
  recent: `${ALERT_DIAGNOSIS.sameAlertMs / 3_600_000}시간 안에 진단한 경보라 알리기만 해요. 다시 봐 달라고 하면 진단할게요.`,
  late: `${ALERT_DIAGNOSIS.sendWithinMs / 60_000}분 안에 올리브에게 맡기지 못해서 자동 진단을 건너뛰었어요. 봐 달라고 하면 진단할게요.`,
});
export type NoticeReason = keyof typeof ALERT_DIAGNOSIS_NOTICE;
// 하루 상한의 두 까닭은 안내 하나를 나눠 쓴다: 어느 쪽이든 하루 한 번이다.
const DAILY: ReadonlySet<string> = new Set<NoticeReason>(['total_limit', 'alert_limit']);
// 이보다 늦으면 내지 않는다. "방금", "오늘"이 틀린 말이 된다.
export const NOTICE_WITHIN_MS = 3_600_000;

export async function requestNotice(db: Db, postKey: string, reason: NoticeReason, now: number): Promise<void> {
  await db.query('INSERT INTO alert_diagnosis_notices(post_key, reason, created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [postKey, reason, now]);
}

// 발송함 키로 찾은 경보 글. 스레드를 새로 연 경보의 글은 스레드가 확정될 때 생긴다(discord.ts의 incident-summary 키).
export type AlertPost = { state: 'sent'; messageId: string; conversationId: string } | { state: 'waiting' | 'lost' };
export async function alertPost(db: Db, postKey: string): Promise<AlertPost> {
  const post = (await db.query<{ thread_state: string; state: string | null; external_id: string | null; conversation_id: string | null }>(
    `SELECT p.state AS thread_state, m.state, m.external_id, m.conversation_id FROM outbox p LEFT JOIN outbox m
      ON m.idempotency_key = CASE WHEN p.payload->>'kind' = 'thread' THEN 'incident-summary:' || p.id ELSE p.idempotency_key END
      WHERE p.idempotency_key = $1`, [postKey])).rows[0];
  if (!post || post.thread_state === 'blocked' || post.state === 'blocked') return { state: 'lost' };
  if (post.state !== 'sent' || post.external_id === null || post.conversation_id === null) return { state: 'waiting' };
  return { state: 'sent', messageId: post.external_id, conversationId: post.conversation_id };
}

// 적어 둔 안내 하나를 처리한다. 처리했으면(넣었거나 버렸으면) true다.
export async function stepNotice(ports: { db: Database; gate: PolicyGate; store: Pick<Store, 'enqueue'>; now: () => number; log: Log }): Promise<boolean> {
  const { db, gate, store, now, log } = ports;
  const rows = (await db.query<{ post_key: string; reason: string; created_at: string }>(
    'SELECT post_key, reason, created_at::text AS created_at FROM alert_diagnosis_notices ORDER BY created_at, post_key, reason')).rows;
  for (const row of rows) {
    const at = Number(row.created_at);
    const text = Object.hasOwn(ALERT_DIAGNOSIS_NOTICE, row.reason) ? ALERT_DIAGNOSIS_NOTICE[row.reason as NoticeReason] : undefined;
    const daily = DAILY.has(row.reason);
    const stale = now() - at >= NOTICE_WITHIN_MS || (daily && koreaDay(now()) !== koreaDay(at));
    const post: AlertPost = !text || stale ? { state: 'lost' } : await alertPost(db, row.post_key);
    if (post.state === 'waiting') continue;
    const scope = post.state === 'sent'
      ? (await db.query<{ scope: Scope }>('SELECT scope FROM conversations WHERE id = $1', [post.conversationId])).rows[0]?.scope : undefined;
    const policy = await gate.current();
    await db.transaction(async tx => {
      await tx.query('DELETE FROM alert_diagnosis_notices WHERE post_key = $1 AND reason = $2', [row.post_key, row.reason]);
      if (post.state !== 'sent' || !scope || !text) return;
      // 발송함은 같은 키를 두 번 받지 않는다. 재시작과 동시 도착에도 한 번인 것은 이 키 덕분이다.
      await store.enqueue({ key: `alert-diagnosis-notice:${daily ? `limit:${koreaDay(at)}` : `${row.reason}:${post.conversationId}`}`, actor: policy.owner, scope,
        conversation: post.conversationId, revision: policy.revision,
        payload: { kind: 'message', channel: scope.channel, content: text, classification: 'safe_summary' } }, tx);
    });
    log('alert_diagnosis_notice', { reason: row.reason, result: post.state === 'sent' && scope ? 'queued' : 'dropped' });
    return true;
  }
  return false;
}
