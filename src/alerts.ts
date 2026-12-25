import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { PolicyGate } from './policy.js';
import type { Store } from './store.js';
import { DEFAULTS, Denied } from './contracts.js';
import type { Scope } from './contracts.js';
import { reserveSeat } from './alert-diagnosis.js';
import type { Seat } from './alert-diagnosis.js';
import { alertLines, pickNamedAlerts, storedAlert } from './alert-threads.js';
import type { AlertRecord, NamedAlert } from './alert-threads.js';
import type { Database } from './database.js';
import { jsonLog } from './log.js';
import type { Log } from './log.js';

const AlertSchema = z.object({
  groupKey: z.string().min(1).max(500), status: z.enum(['firing', 'resolved']),
  // 묶음의 status는 하나라도 울리면 firing이다. 경보마다의 status는 자동 진단만 본다.
  alerts: z.array(z.object({ fingerprint: z.string().max(100), status: z.unknown().optional(),
    // 이름·네임스페이스·olive_self의 꼴은 고르는 쪽(alert-threads.ts)이 본다. 여기서 거절하면 스위치가 꺼진 봇도 그 묶음을 400으로 돌려준다.
    labels: z.object({ service: z.string().max(100).optional(), severity: z.string().max(100).optional(),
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
    const critical = this.diagnose && named && alert.status === 'firing'
      ? pickNamedAlerts(alert.alerts.filter(a => a.status !== 'resolved').map(a => a.labels), () => {}).alerts.filter(a => a.severity === 'critical') : [];
    let seat: Seat | undefined;
    const payload = JSON.stringify({ command: 'alert', group: key, text: content, services, ...(record ? { alert: record } : {}) });
    await this.store.db.transaction(async tx => {
      await tx.query(`INSERT INTO controls VALUES ('alert_admission','false') ON CONFLICT DO NOTHING`);
      await tx.query(`SELECT * FROM controls WHERE key='alert_admission' FOR UPDATE`);
      const current = await this.gate.withDatabase(tx).authorize(p.owner, scope);
      if (!services.every(service => current.services.includes(service))) throw new Denied();
      // Serialize a group's first thread and repeats without executing a model.
      await tx.query(`INSERT INTO incidents(group_key,status,fingerprint,count,updated_at) VALUES ($1,$2,'',0,$3) ON CONFLICT DO NOTHING`, [key, alert.status, this.store.now()]);
      const old = (await tx.query<{ status: string; fingerprint: string; conversation_id: string | null; count: number; delivery_key: string | null }>('SELECT * FROM incidents WHERE group_key=$1 FOR UPDATE', [key])).rows[0]!;
      const previous = (await tx.query<{ state: string }>('SELECT state FROM outbox WHERE idempotency_key=$1', [old.delivery_key])).rows[0];
      // Unknown may already exist remotely; reconcile it rather than create a duplicate thread.
      const pendingThread = (await tx.query<{ id: string; idempotency_key: string; payload: { content: string } }>(`SELECT o.id,o.idempotency_key,o.payload FROM outbox o
        JOIN events e ON e.id=o.payload->>'content' WHERE e.payload->>'group'=$1
        AND o.payload->>'kind'='thread' AND o.state IN ('pending','sending','unknown')
        ORDER BY e.event_order DESC LIMIT 1`, [key])).rows[0];
      await tx.query('UPDATE incidents SET status=$2,fingerprint=$3,count=count+1,updated_at=$4 WHERE group_key=$1', [key, alert.status, fingerprint, this.store.now()]);
      if (old.fingerprint === fingerprint && (pendingThread || (previous && previous.state !== 'blocked'))) return;
      // 관리자가 스레드를 지우면 그리로 가는 글은 계속 막힌다. 앞 글이 막혔으면 새 스레드를 연다.
      // 함정: conversation_id는 새 스레드가 확정될 때까지 지워진 스레드를 가리킨다. 만드는 중이면 그 값을 쓰지 않고 만드는 글에 합친다.
      const thread = named && (pendingThread || previous?.state === 'blocked') ? null : old.conversation_id;
      // 울린 글이 나간 적 없는 경보의 풀림은 새 스레드로 알리지 않는다.
      if (named && alert.status === 'resolved' && !thread && !pendingThread) return;
      const pending = (await tx.query<{ count: string }>("SELECT count(*) FROM outbox WHERE state IN ('pending','sending')")).rows[0]!;
      if (Number(pending.count) >= DEFAULTS.maxQueue) throw new Error('alert_queue_full');
      const deliveryKey = thread ? `alert:${key}:${fingerprint}:${old.count + 1}` : pendingThread ? pendingThread.idempotency_key : `incident:${key}:${old.count + 1}`;
      // 앞 글의 경보와 견주므로 아래에서 그 기록을 바꾸기 전에 한다. 자리를 쓰지 못해도 알림은 그대로 나간다.
      const fresh = critical.length ? await this.freshAlerts(tx, key, old, critical) : [];
      if (fresh.length) seat = await reserveSeat(tx, deliveryKey, { status: 'firing', at: record!.at, alerts: fresh });
      if (thread) {
        const conversation = (await tx.query<{ scope: Scope; owner_id: string }>('SELECT * FROM conversations WHERE id=$1', [thread])).rows[0]!;
        if (conversation.owner_id !== p.owner) throw new Denied();
        await tx.query('UPDATE incidents SET delivery_key=$2 WHERE group_key=$1', [key, deliveryKey]);
        // 스레드에서 부를 때 붙는 경보(alertContext)가 마지막 글과 같게 한다.
        if (record) await tx.query(`UPDATE events SET payload=jsonb_set(payload,'{alert}',$3::jsonb)
          WHERE conversation_id=$1 AND payload->>'command'='alert' AND payload->>'group'=$2`, [thread, key, JSON.stringify(record)]);
        await this.store.enqueue({ key: deliveryKey, actor: p.owner, scope: conversation.scope,
          conversation: thread, revision: p.revision, services,
          payload: { kind: 'message', channel: conversation.scope.channel, content, classification: 'safe_summary' } }, tx);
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
      await this.store.enqueue({ key: deliveryKey, actor: p.owner, scope, conversation: conversationId,
        revision: p.revision, services, payload: { kind: 'thread', channel: scope.channel, content: id, classification: 'safe_summary' } }, tx);
    });
    // 커밋된 자리만 적는다.
    if (seat) this.log('alert_diagnosis', { ...seat });
  }
  // 새로 울린 경보만. 앞 알림이 울림이었으면 그때의 심각 경보는 계속 울리는 것이다(지운 스레드를 다시 열 때도 그렇다).
  // 앞 알림의 이름을 모르면 모두 계속 울리는 것으로 보고 진단하지 않는다.
  private async freshAlerts(tx: Pick<Database, 'query'>, key: string, old: { status: string; count: number }, critical: NamedAlert[]): Promise<NamedAlert[]> {
    if (old.count === 0 || old.status !== 'firing') return critical;
    const row = (await tx.query<{ alert: unknown }>(`SELECT payload->'alert' AS alert FROM events
      WHERE payload->>'command'='alert' AND payload->>'group'=$1 ORDER BY event_order DESC LIMIT 1`, [key])).rows[0];
    const before = storedAlert(row?.alert);
    return before ? critical.filter(a => !before.alerts.some(b => b.severity === 'critical' && b.name === a.name)) : [];
  }
}
