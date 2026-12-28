import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { PolicyGate } from './policy.js';
import { ALERT_POST_KEY } from './store.js';
import type { Delivery, Store } from './store.js';
import { DEFAULTS, Denied } from './contracts.js';
import type { Scope } from './contracts.js';
import type { Database } from './database.js';
import { ALERT_DIAGNOSIS_ANCHOR, lockAlertAdmission, reserveSeat, targetOf } from './alert-diagnosis.js';
import type { CriticalAlert, Seat } from './alert-diagnosis.js';
import { alertLines, alertPostLine, pickNamedAlerts, storedAlert } from './alert-threads.js';
import type { AlertRecord } from './alert-threads.js';
import { jsonLog } from './log.js';
import type { Log } from './log.js';

const AlertSchema = z.object({
  groupKey: z.string().min(1).max(500), status: z.enum(['firing', 'resolved']),
  // 묶음의 status는 하나라도 울리면 firing이다. 경보마다의 status는 자동 진단만 본다.
  alerts: z.array(z.object({ fingerprint: z.string().max(100), status: z.unknown().optional(),
    // 이름·네임스페이스·olive_self의 꼴은 고르는 쪽(alert-threads.ts)이 본다. 여기서 거절하면 스위치가 꺼진 봇도 그 묶음을 400으로 돌려준다.
    // 그 밖의 라벨은 자동 진단이 대상을 가를 때만 읽는다(alert-diagnosis.ts targetOf). 어디에도 그대로 적지 않는다.
    labels: z.looseObject({ service: z.string().max(100).optional(), severity: z.string().max(100).optional(),
      alertname: z.unknown().optional(), namespace: z.unknown().optional(), olive_self: z.unknown().optional() }),
  })).min(1).max(100),
});
// 경보 중계 글(동료 말투). 함정: 경보 원문(라벨·설명)은 싣지 않는다. 상태와 건수만 코드가 채운다.
export const ALERT_TEXT = Object.freeze({
  relayed: (status: string, count: number) => `경보 ${status}: ${count}건이에요. 원문은 게시하지 않았어요. 복원할 수 있는지는 아직 확인하지 않았어요.`,
});
export class AlertIngress {
  // named: 경보 스레드 스위치(config.alertThreads). 켜면 service 라벨 대신 이름 허용 표로 고르고 글에 이름을 싣는다.
  // diagnose: 새로 울린 심각 경보에 자동 진단의 자리를 쓴다(alert-diagnosis.ts). named일 때만 본다.
  constructor(private readonly store: Store, private readonly gate: PolicyGate, private readonly named = false, private readonly log: Log = jsonLog,
    private readonly diagnose = false) {}
  async receive(input: unknown): Promise<void> {
    const alert = AlertSchema.parse(input);
    const p = await this.gate.current();
    const scope: Scope = { guild: p.guild, channel: p.notificationChannel, parent: null, kind: 'channel' };
    await this.gate.authorize(p.owner, scope);
    const key = createHash('sha256').update(JSON.stringify([p.owner, p.guild, p.notificationChannel, alert.groupKey])).digest('hex');
    const named = this.named ? pickNamedAlerts(alert.alerts.map(a => a.labels), this.log) : undefined;
    const supported = named ? [] : alert.alerts.filter(a => a.labels.service && p.services.includes(a.labels.service)
      && ['info', 'warning', 'critical'].includes(a.labels.severity ?? ''));
    const matched = named ? named.matched : supported.length;
    if (matched < alert.alerts.length) await this.store.audit('alert_ignored', key,
      { reason: named ? 'unlisted_name' : 'unsupported_labels', count: alert.alerts.length - matched });
    if (!matched) return;
    const services = [...new Set(supported.map(a => a.labels.service!))].sort();
    const content = named ? alertLines(named.alerts, alert.status) : ALERT_TEXT.relayed(alert.status, supported.length);
    // 이름을 실은 글은 글이 같으면 되풀이다: 같은 묶음에서 파드만 바뀐 알림으로 똑같은 줄을 다시 내지 않는다.
    const fingerprint = createHash('sha256').update(JSON.stringify([alert.status,
      named ? content : supported.map(a => JSON.stringify([a.fingerprint, a.labels.service])).sort()])).digest('hex');
    const record: AlertRecord | undefined = named && { status: alert.status, at: this.store.now(), alerts: named.alerts };
    // 이 알림에서 지금 울리고 있는 심각 경보. 묶음이 울림이어도 그 안의 어떤 경보는 이미 풀렸을 수 있다.
    const critical: CriticalAlert[] | undefined = this.diagnose && named && alert.status === 'firing'
      ? alert.alerts.filter(a => a.status !== 'resolved').flatMap(a => pickNamedAlerts([a.labels], () => {}).alerts
        .filter(picked => picked.severity === 'critical').map(picked => ({ alert: picked, target: targetOf(a.labels) }))) : undefined;
    let seat: Seat | undefined;
    const payload = JSON.stringify({ command: 'alert', group: key, text: content, services, ...(record ? { alert: record } : {}) });
    await this.store.db.transaction(async tx => {
      await lockAlertAdmission(tx);
      const current = await this.gate.withDatabase(tx).authorize(p.owner, scope);
      if (!services.every(service => current.services.includes(service))) throw new Denied();
      // Serialize a group's first thread and repeats without executing a model.
      await tx.query(`INSERT INTO incidents(group_key,status,fingerprint,count,updated_at) VALUES ($1,$2,'',0,$3) ON CONFLICT DO NOTHING`, [key, alert.status, this.store.now()]);
      const old = (await tx.query<{ status: string; fingerprint: string; conversation_id: string | null; count: number; delivery_key: string | null }>('SELECT * FROM incidents WHERE group_key=$1 FOR UPDATE', [key])).rows[0]!;
      // unopened: 막힌 것이 스레드 행이다. gone: 스레드 안의 글을 Discord가 404로 거절했다(게시자가 감사에 적는다).
      const previous = (await tx.query<{ state: string; unopened: boolean; gone: boolean }>(`SELECT state, payload->>'kind'='thread' AS unopened,
        state='blocked' AND EXISTS (SELECT 1 FROM audit a WHERE a.kind='discord_delivery_rejected' AND a.subject=outbox.id AND a.detail->>'status'='404') AS gone
        FROM outbox WHERE idempotency_key=$1`, [old.delivery_key])).rows[0];
      // Unknown may already exist remotely; reconcile it rather than create a duplicate thread.
      const pendingThread = (await tx.query<{ id: string; idempotency_key: string; payload: { content: string } }>(`SELECT o.id,o.idempotency_key,o.payload FROM outbox o
        JOIN events e ON e.id=o.payload->>'content' WHERE e.payload->>'group'=$1
        AND o.payload->>'kind'='thread' AND o.state IN ('pending','sending','unknown')
        ORDER BY e.event_order DESC LIMIT 1`, [key])).rows[0];
      await tx.query('UPDATE incidents SET status=$2,fingerprint=$3,count=count+1,updated_at=$4 WHERE group_key=$1', [key, alert.status, fingerprint, this.store.now()]);
      const notification = critical && { group: key, at: record!.at, old, critical };
      if (old.fingerprint === fingerprint && (pendingThread || (previous && previous.state !== 'blocked'))) {
        // 글이 앞 글과 같아도 그 안의 심각 경보 하나가 풀렸다 다시 울렸을 수 있다. 앞 글에는 이미 다른 진단의 답이 달렸을 수 있어 답이 달릴 글을 따로 낸다.
        // 스레드를 만드는 중이면 곧 나갈 첫 글이 그 자리다.
        if (notification) seat = await reserveSeat(tx, notification, pendingThread?.idempotency_key ?? old.delivery_key!, pendingThread || !old.conversation_id ? undefined : async () => {
          const { scope: threadScope, owner_id } = (await tx.query<{ scope: Scope; owner_id: string }>('SELECT * FROM conversations WHERE id=$1', [old.conversation_id])).rows[0]!;
          if (owner_id !== p.owner) throw new Denied();
          const anchorKey = `alert-diagnosis:${key}:${old.count + 1}`;
          await this.store.enqueue({ key: anchorKey, actor: p.owner, scope: threadScope, conversation: old.conversation_id!, revision: p.revision, services,
            payload: { kind: 'message', channel: threadScope.channel, content: ALERT_DIAGNOSIS_ANCHOR, classification: 'safe_summary', resend: false } }, tx);
          return anchorKey;
        });
        return;
      }
      // 관리자가 스레드를 지우면 그리로 가는 글은 계속 막힌다. 그때와 스레드를 열지 못한 때만 새 스레드를 연다.
      // 글이 다른 까닭(429, 권한)으로 막혔으면 스레드는 살아 있다. 새로 열면 한 경보에 스레드가 둘이 된다.
      // 함정: conversation_id는 새 스레드가 확정될 때까지 지워진 스레드를 가리킨다. 만드는 중이면 그 값을 쓰지 않고 만드는 글에 합친다.
      const lost = previous?.state === 'blocked' && (previous.unopened || previous.gone);
      const thread = named && (pendingThread || lost) ? null : old.conversation_id;
      // 울린 글이 나간 적 없는 경보의 풀림은 새 스레드로 알리지 않는다.
      if (named && alert.status === 'resolved' && !thread && !pendingThread) return;
      // 채널 글을 기다리는 스레드 행은 세지 않는다. 경보 하나가 두 자리를 쓰면 한꺼번에 받는 수가 절반이 된다.
      const pending = (await tx.query<{ count: string }>(`SELECT count(*) FROM outbox o WHERE o.state IN ('pending','sending')
        AND NOT (o.payload->>'kind'='thread' AND EXISTS (SELECT 1 FROM outbox post WHERE post.message_key=o.payload->>'after'
          AND post.state IN ('pending','sending','unknown')))`)).rows[0]!;
      if (Number(pending.count) >= DEFAULTS.maxQueue) throw new Error('alert_queue_full');
      const deliveryKey = thread ? `alert:${key}:${fingerprint}:${old.count + 1}` : pendingThread ? pendingThread.idempotency_key : `incident:${key}:${old.count + 1}`;
      // 앞 글의 경보와 견주므로 아래에서 그 기록을 바꾸기 전에 한다. 자리를 쓰지 못해도 알림은 그대로 나간다.
      if (notification) seat = await reserveSeat(tx, notification, deliveryKey);
      if (thread) {
        const conversation = (await tx.query<{ scope: Scope; owner_id: string }>('SELECT * FROM conversations WHERE id=$1', [thread])).rows[0]!;
        if (conversation.owner_id !== p.owner) throw new Denied();
        await tx.query('UPDATE incidents SET delivery_key=$2 WHERE group_key=$1', [key, deliveryKey]);
        // 스레드에서 부를 때 붙는 경보(alertContext)가 마지막 글과 같게 한다.
        if (record) await tx.query(`UPDATE events SET payload=jsonb_set(payload,'{alert}',$3::jsonb)
          WHERE conversation_id=$1 AND payload->>'command'='alert' AND payload->>'group'=$2`, [thread, key, JSON.stringify(record)]);
        await this.store.enqueue({ key: deliveryKey, actor: p.owner, scope: conversation.scope,
          conversation: thread, revision: p.revision, services,
          payload: { kind: 'message', channel: conversation.scope.channel, content, classification: 'safe_summary', ...(record ? { resend: record.status === 'firing' } : {}) } }, tx);
        return;
      }
      if (pendingThread) {
        await tx.query('UPDATE events SET payload=$2 WHERE id=$1', [pendingThread.payload.content, payload]);
        await tx.query('UPDATE outbox SET service_ids=$2 WHERE id=$1', [pendingThread.id, JSON.stringify(services)]);
        return;
      }
      const id = randomUUID();
      const conversationId = this.store.scopeId(scope);
      await tx.query(`INSERT INTO conversations(id,owner_id,scope,channel_id,created_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [conversationId, p.owner, JSON.stringify(scope), scope.channel, this.store.now()]);
      await tx.query(`INSERT INTO events(id,provider,delivery_id,semantic_key,actor_id,scope,conversation_id,received_at,payload)
        VALUES ($1,'alertmanager',$1,$2,$3,$4,$5,$6,$7)`, [id, `alert:${key}:${fingerprint}:${old.count + 1}`, p.owner,
        JSON.stringify(scope), conversationId, this.store.now(), payload]);
      await tx.query('UPDATE incidents SET delivery_key=$2 WHERE group_key=$1', [key, deliveryKey]);
      // 이름을 싣는 경보는 채널에 글을 먼저 올리고 그 글에서 스레드를 연다. 그 스레드의 ID는 글의 ID와 같아, 만들기의 응답을 잃어도 이름으로 짐작하지 않고 찾는다.
      // 전제: Alertmanager가 alertname과 namespace로 묶어(homelab alertmanager.yml의 group_by) 묶음이 다르면 이 줄도 다르다. 같으면 응답을 잃은 두 글을 가르지 못해
      // 기한까지 모름으로 남는다. 건수만 싣는 service 경보의 글은 묶음끼리 같을 수 있어 채널 글 없이 표식 이름의 스레드부터 연다.
      const opening = { actor: p.owner, scope, conversation: conversationId, revision: p.revision, services };
      await enqueueOpening(this.store, { ...opening, key: deliveryKey }, id, named && alertPostLine(named.alerts, alert.status), tx);
    });
    // 커밋된 자리만 적는다.
    if (seat) this.log('alert_diagnosis', { ...seat });
  }
}
// 스레드 행을 넣는다. line이 있으면 채널 글을 함께 넣고 스레드는 그 글에서 연다. event는 스레드 이름과 첫 글을 담은 events 행이다.
async function enqueueOpening(store: Store, opening: Omit<Parameters<Store['enqueue']>[0], 'payload'>, event: string, line: string | undefined, tx?: Database): Promise<void> {
  const payload = { channel: opening.scope.channel, classification: 'safe_summary' } as const;
  const after = line === undefined ? undefined : ALERT_POST_KEY + opening.key;
  if (after) await store.enqueue({ ...opening, key: after, payload: { ...payload, kind: 'message', content: line! } }, tx);
  await store.enqueue({ ...opening, payload: { ...payload, kind: 'thread', content: event, ...(after ? { after } : {}) } }, tx);
}
const RESEND = ':resend:';
// 다시 보내려고 연 스레드인가. 그 첫 글은 다시 보내지 않는다.
export const resentOpening = (key: string): boolean => key.includes(RESEND);
// 지워진 스레드로 가다 막힌 울림(row)을 새 채널 글과 새 스레드로 보낸다. 부르는 쪽이 lockAlertAdmission을 먼저 잡은 트랜잭션이어야 한다.
// 그 묶음의 스레드를 이미 새로 열었거나 여는 중이면 그 스레드가 마지막 경보를 싣는다. 키의 둘째 칸은 묶음의 키여야 한다(alert-diagnosis.ts stillFiring).
export async function resendFiring(store: Store, row: Delivery): Promise<void> {
  const lost = (await store.db.query<{ group_key: string; event: string; alert: unknown }>(`SELECT i.group_key,e.id AS event,e.payload->'alert' AS alert
    FROM incidents i JOIN events e ON e.conversation_id=i.conversation_id AND e.payload->>'command'='alert' AND e.payload->>'group'=i.group_key
    WHERE i.conversation_id=$1 AND NOT EXISTS (SELECT 1 FROM outbox o JOIN events p ON p.id=o.payload->>'content'
      WHERE p.payload->>'group'=i.group_key AND o.payload->>'kind'='thread' AND o.state IN ('pending','sending','unknown'))`, [row.conversation_id])).rows[0];
  const record = storedAlert(lost?.alert);
  if (!lost || !record) return;
  const key = `incident:${lost.group_key}${RESEND}${row.id}`;
  const scope: Scope = { ...row.scope, kind: 'channel', channel: row.scope.parent!, parent: null };
  await store.db.query("UPDATE events SET payload=payload || jsonb_build_object('text',$2::text) WHERE id=$1", [lost.event, alertLines(record.alerts, record.status)]);
  await store.db.query('UPDATE incidents SET delivery_key=$2 WHERE group_key=$1', [lost.group_key, key]);
  await enqueueOpening(store, { key, actor: row.owner_id, scope, conversation: store.scopeId(scope), revision: row.policy_revision, services: row.service_ids },
    lost.event, alertPostLine(record.alerts, 'firing'));
}
