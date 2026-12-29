import { DEFAULTS } from './contracts.js';
import { MEMORY_DISABLED, opsMetrics } from './ops-metrics.js';
import type { MemoryMetrics, TaskGateClosedReason, TaskLaneMetrics } from './ops-metrics.js';
import type { Store } from './store.js';

export class Health {
  private connected = false;
  private lastConnected: number | null = null;
  private lastLoop: number | null = null;
  private lastPing: number | null = null;
  private pinging = false;
  private gatewayState: () => { halted: boolean } = () => ({ halted: false });
  private memoryState: () => MemoryMetrics = () => MEMORY_DISABLED;
  private taskState: (() => TaskLaneMetrics) | undefined;
  private taskGateClosed: () => TaskGateClosedReason | null = () => null;
  private externalTaskMetrics: (() => Promise<string>) | undefined;
  private oliveLinkMetrics: (() => Promise<string>) | undefined;
  private frontMetrics: () => string = () => '';
  public receivers = { app: false, alerts: false };
  constructor(private readonly store: Store, private readonly ping: () => Promise<void>) {}
  gateway(connected: boolean): void {
    this.connected = connected;
    if (connected) this.lastConnected = this.store.now();
  }
  loop(): void { this.lastLoop = this.store.now(); }
  // fatal close(토큰·intent 오류 등)로 Gateway가 다시 연결하지 않는 상태. connected=0만으로는 일시 단절과 구분되지 않는다.
  // Discord REST 401(discord-protocol의 halted)은 별개 상태라 여기 들어오지 않는다.
  watchGateway(state: () => { halted: boolean }): void { this.gatewayState = state; }
  // 원장·브리핑 상태. readiness에는 묶지 않는다(원장 장애로 경보·webhook 수신까지 끊기지 않게, DECISIONS T20).
  watchMemory(state: () => MemoryMetrics): void { this.memoryState = state; }
  // 작업 레인을 조립했을 때만 부른다. 부르지 않으면 지표에 레인 계열이 없다.
  watchTaskLane(state: () => TaskLaneMetrics): void { this.taskState = state; }
  // 작업 레인 조립 여부와 무관하게 부른다. 열렸거나 작업자 대기 중이면 null이다.
  watchTaskGate(closed: () => TaskGateClosedReason | null): void { this.taskGateClosed = closed; }
  // R08을 켰을 때만 부른다. readiness에는 묶지 않는다(R08 장애로 경보·webhook 수신까지 끊기지 않게).
  watchExternalTasks(metrics: () => Promise<string>): void { this.externalTaskMetrics = metrics; }
  // olive 링크를 켰을 때만 부른다. 부르지 않으면 지표에 링크 계열이 없다. readiness에는 묶지 않는다.
  watchOliveLink(metrics: () => Promise<string>): void { this.oliveLinkMetrics = metrics; }
  // 말 입구의 지표. olive 링크와 상관없이 낸다. readiness에는 묶지 않는다.
  watchFront(metrics: () => string): void { this.frontMetrics = metrics; }
  async ready(): Promise<boolean> {
    if (!this.receivers.app || !this.receivers.alerts) return false;
    try {
      await this.store.db.transaction(async tx => {
        await tx.query(`INSERT INTO controls VALUES ('readiness','true') ON CONFLICT (key) DO UPDATE SET value='true'`);
      });
      return true;
    } catch { return false; }
  }
  async heartbeat(): Promise<boolean> {
    const now = this.store.now();
    if (this.connected) this.lastConnected = now;
    if (this.pinging || this.lastLoop === null || now - this.lastLoop > DEFAULTS.heartbeatMs
      || this.lastConnected === null || now - this.lastConnected > DEFAULTS.gatewayGraceMs
      || (this.lastPing !== null && now - this.lastPing < DEFAULTS.heartbeatMs)) return false;
    this.pinging = true;
    try { await this.ping(); this.lastPing = now; return true; }
    finally { this.pinging = false; }
  }
  async metrics(): Promise<string> {
    const unknown = (await this.store.db.query<{ count: string }>("SELECT count(*) FROM outbox WHERE state='unknown'")).rows[0]!;
    const row = (await this.store.db.query<{ oldest: string | null }>(
      "SELECT min(created_at) AS oldest FROM outbox WHERE state IN ('pending','unknown')")).rows[0]!;
    return `homelab_bot_gateway_connected ${Number(this.connected)}\n`
      + `homelab_bot_outbox_unknown ${unknown.count}\n`
      + `homelab_bot_outbox_oldest_seconds ${row.oldest === null ? 0 : Math.max(0, (this.store.now() - Number(row.oldest)) / 1000)}\n`
      + `homelab_bot_gateway_halted ${Number(this.gatewayState().halted)}\n`
      + await opsMetrics(this.store.db, this.store.now(), this.memoryState(), this.taskState?.(), this.taskGateClosed())
      + (await this.externalTaskMetrics?.() ?? '')
      + (await this.oliveLinkMetrics?.() ?? '')
      + this.frontMetrics();
  }
}
// Discord는 IDENTIFY를 24시간 1000회(봇 상한 900), rate_limit_key마다 5초에 1회 받는다. 단일 shard라 키는 하나다.
// 다중 shard가 되면 max_concurrency 버킷마다 이 간격을 따로 둔다.
// 예약마다 전송 창(예약 시각부터 windowMs)을 두고 그 안에서만 보낸다. 다음 예약은 직전 예약 + spacing + window + 망 지연 여유라,
// 예약 응답(DB)이 늦어 창을 놓치면 그 예약은 쓰지 않고 풀어 다시 예약한다. 그래서 실제 전송 간격이 늘 spacing + 여유 이상이다.
export const IDENTIFY_SPACING_MS = 5000;
export const IDENTIFY_SEND_WINDOW_MS = 400;
const NETWORK_SLACK_MS = 100;
const DAY_MS = 86_400_000;
export interface IdentifySlot { id?: string; at: number; deadline: number }
export class GatewayBudget {
  private readonly intervalMs: number;
  private readonly windowMs: number;
  constructor(private readonly store: Store, options: { spacingMs?: number; windowMs?: number } = {}) {
    this.windowMs = options.windowMs ?? IDENTIFY_SEND_WINDOW_MS;
    this.intervalMs = (options.spacingMs ?? IDENTIFY_SPACING_MS) + this.windowMs + NETWORK_SLACK_MS;
  }
  // 다음 IDENTIFY를 보낼 수 있는 가장 이른 시각(읽기만). 일일 예산이 없으면 undefined. 연결 전에 기다릴 시간을 정한다.
  async next(): Promise<number | undefined> {
    const now = this.store.now();
    const row = (await this.store.db.query<{ count: string; last: string | null }>(
      "SELECT count(*) AS count,max(created_at) AS last FROM audit WHERE kind='identify' AND created_at>$1", [now - DAY_MS])).rows[0]!;
    if (Number(row.count) >= 900) return undefined;
    return Math.max(now, row.last === null ? 0 : Number(row.last) + this.intervalMs);
  }
  // IDENTIFY 한 번을 예약한다. 일일 900회와 직전 예약과의 간격을 같은 잠금 아래에서 함께 본다. 예약은 audit에 남아
  // 프로세스를 다시 시작해도 이어진다. RESUME은 예약하지 않는다. 예산이 없으면 undefined.
  async reserve(): Promise<IdentifySlot | undefined> {
    return this.store.db.transaction(async tx => {
      await tx.query(`INSERT INTO controls VALUES ('identify','{}') ON CONFLICT DO NOTHING`);
      await tx.query(`SELECT * FROM controls WHERE key='identify' FOR UPDATE`);
      const now = this.store.now();
      const row = (await tx.query<{ count: string; last: string | null }>(
        "SELECT count(*) AS count,max(created_at) AS last FROM audit WHERE kind='identify' AND created_at>$1", [now - DAY_MS])).rows[0]!;
      if (Number(row.count) >= 900) return undefined;
      const at = Math.max(now, row.last === null ? 0 : Number(row.last) + this.intervalMs);
      const inserted = (await tx.query<{ id: string }>(
        "INSERT INTO audit(kind,subject,detail,created_at) VALUES ('identify','gateway','{}',$1) RETURNING id", [at])).rows[0]!;
      return { id: String(inserted.id), at, deadline: at + this.windowMs };
    });
  }
  // 보내지 않은 예약을 지운다(보내지 않았으니 간격·일일 예산에서 빼도 안전하다). 실패하면 남겨 둔다(더 보수적일 뿐).
  async release(slot: IdentifySlot): Promise<void> {
    if (slot.id) await this.store.db.query("DELETE FROM audit WHERE id=$1 AND kind='identify'", [slot.id]);
  }
  backoff(attempt: number, random = Math.random()): number {
    return Math.min(60_000, 1000 * 2 ** Math.min(Math.max(0, attempt), 10)) + Math.floor(1000 * Math.max(0, Math.min(1, random)));
  }
}
