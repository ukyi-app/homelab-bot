import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { generateKeyPairSync } from 'node:crypto';
import type { Database } from '../src/database.js';
import { CommitWithdrawn, remaining } from '../src/database.js';
import { Store } from '../src/store.js';
import { PolicyGate } from '../src/policy.js';
import type { Policy } from '../src/policy.js';
import { DiscordIngress, DiscordPublisher } from '../src/discord.js';
import type { DiscordEditBody, DiscordMessageBody, DiscordRest, DiscordThreadBody } from '../src/discord.js';
import { Denied, DiscordRejected } from '../src/contracts.js';
import { openOutbound, OutboundBytes } from '../src/outbound.js';
import type { EventInput, Scope } from '../src/contracts.js';
import { SerialWorker, WorkerSigner, WorkerVerifier } from '../src/worker.js';
import type { WorkerRequest, WorkerResult, WorkerResultV2 } from '../src/worker.js';
import { ReadAdapter } from '../src/read.js';
import type { QueryTemplate, Service } from '../src/read.js';
import { Runtime } from '../src/runtime.js';

async function migrate(pg: PGlite): Promise<void> {
  await pg.exec(await readFile('migrations/001_foundation.sql', 'utf8'));
  await pg.exec(await readFile('migrations/002_denial_revision.sql', 'utf8'));
  await pg.exec(await readFile('migrations/003_recovery_controls.sql', 'utf8'));
  await pg.exec(await readFile('migrations/004_delivery_services.sql', 'utf8'));
  await pg.exec(await readFile('migrations/005_delivery_order.sql', 'utf8'));
  await pg.exec(await readFile('migrations/006_alert_services.sql', 'utf8'));
  await pg.exec(await readFile('migrations/007_execution_boundaries.sql', 'utf8'));
  await pg.exec(await readFile('migrations/008_pr_review.sql', 'utf8'));
  await pg.exec(await readFile('migrations/009_codex_bridge.sql', 'utf8'));
  await pg.exec(await readFile('migrations/010_memory_briefing.sql', 'utf8'));
  await pg.exec(await readFile('migrations/011_reconcile_backoff.sql', 'utf8'));
  await pg.exec(await readFile('migrations/012_deletion_ledger_generation.sql', 'utf8'));
  await pg.exec(await readFile('migrations/013_task_lane.sql', 'utf8'));
  await pg.exec(await readFile('migrations/015_task_wait_reason.sql', 'utf8'));
  await pg.exec(await readFile('migrations/016_external_task_links.sql', 'utf8'));
  await pg.exec(await readFile('migrations/017_change_pr.sql', 'utf8'));
  await pg.exec(await readFile('migrations/018_change_runtime.sql', 'utf8'));
  await pg.exec(await readFile('migrations/019_raw_input_retention.sql', 'utf8'));
  await pg.exec(await readFile('migrations/020_raw_text_retention.sql', 'utf8'));
  await pg.exec(await readFile('migrations/021_proposals.sql', 'utf8'));
  await pg.exec(await readFile('migrations/022_model_pause.sql', 'utf8'));
  await pg.exec(await readFile('migrations/023_review_request.sql', 'utf8'));
  await pg.exec(await readFile('migrations/024_question_options.sql', 'utf8'));
  await pg.exec(await readFile('migrations/025_change_guidance.sql', 'utf8'));
  await pg.exec(await readFile('migrations/026_change_self_fix.sql', 'utf8'));
  await pg.exec(await readFile('migrations/027_change_amendment.sql', 'utf8'));
  await pg.exec(await readFile('migrations/028_model_accounts.sql', 'utf8'));
  await pg.exec(await readFile('migrations/029_outbound_digest.sql', 'utf8'));
  await pg.exec(await readFile('migrations/030_change_branch_trace.sql', 'utf8'));
  await pg.exec(await readFile('migrations/031_front_stop_ledger.sql', 'utf8'));
  await pg.exec(await readFile('migrations/032_front_link_jobs.sql', 'utf8'));
  await pg.exec(await readFile('migrations/033_front_input_jobs.sql', 'utf8'));
  await pg.exec(await readFile('migrations/034_front_output_jobs.sql', 'utf8'));
  await pg.exec(await readFile('migrations/035_front_input_context.sql', 'utf8'));
  await pg.exec(await readFile('migrations/036_alert_diagnosis.sql', 'utf8'));
  await pg.exec(await readFile('migrations/037_front_publications.sql', 'utf8'));
  await pg.exec(await readFile('migrations/038_front_approval.sql', 'utf8'));
  await pg.exec(await readFile('migrations/039_front_reviews.sql', 'utf8'));
  await pg.exec(await readFile('migrations/040_shown_digest.sql', 'utf8'));
  await pg.exec(await readFile('migrations/041_front_input_forgets.sql', 'utf8'));
}
// PGlite는 새 DB마다 initdb를 돌려 CPU를 1초 넘게 쓴다. 파일(프로세스)마다 첫 DB만 그렇게 만들고 이관까지 마친 폴더를 떠 두었다가
// 다음 DB부터 복사본으로 연다. 이관이 세션에만 남기는 설정(SET)은 복사본에 없다. path를 주면 다시 열기를 보는 시험이라 그대로 만든다.
// 켜진 DB를 뜬 폴더라 복사본은 열 때마다 충돌 복구를 거치고, 그때 켜진 진행 기록 타이머(기본 10초 반복)를 PGlite가 끄지 않는다.
// 그대로 두면 닫지 않은 복사본 하나가 파일 프로세스를 끝없이 붙잡으므로 뜨기 전에 0(끔)으로 적어 둔다.
let image: Promise<Blob> | undefined;
// 열린 PGlite 하나가 약 0.2GB를 쥔다. 닫지 않으면 파일 프로세스가 끝날 때까지 쌓여 기계의 메모리를 다 쓰므로, 그 전에 여기서 실패로 알린다.
// localDatabase()로 연 것만 센다. 시험이 직접 만든 new PGlite()는 세지 않는다.
const OPEN_LIMIT = 12;
const live = new Set<PGlite>();
function checkRoom(): void {
  for (const pg of live) if (pg.closed) live.delete(pg);
  if (live.size >= OPEN_LIMIT) throw new Error(`닫지 않은 시험 DB가 ${live.size}개라 더 열지 않는다. 하나가 약 0.2GB를 쥔다. afterEach나 반복문 끝에서 pg.close()로 닫는다.`);
}
export async function localDatabase(path?: string): Promise<{ db: Database; pg: PGlite }> {
  const first = path === undefined && image === undefined;
  const loadDataDir = path !== undefined || first ? undefined : await image!;
  // 세기와 열기 사이에 await가 있으면 동시에 여는 시험이 상한을 함께 지나간다.
  checkRoom();
  const pg = loadDataDir ? new PGlite({ loadDataDir }) : new PGlite(path);
  live.add(pg);
  if (first) await (image = migrate(pg).then(() => pg.exec('ALTER SYSTEM SET log_startup_progress_interval = 0')).then(() => pg.dumpDataDir('none')));
  else if (path !== undefined) await migrate(pg);
  // PGlite는 준비되기 전에 close()를 부르면 끝나지 않는다. 질의 없이 닫는 시험도 있으므로 복사본도 준비를 기다려 돌려준다.
  // 생성자는 열기를 기다리지 않는다. 열기 전에 돌려주면 첫 질의가 열기까지 떠안아, 그 질의를 기다리는 쪽의 짧은 시한(링크의 인사 시한 등)이 먼저 지난다.
  else await pg.waitReady;
  const db: Database = {
    query: async <T>(sql: string, params: unknown[] = []) => pg.query<T>(sql, params),
    transaction: (fn, deadline) => pg.transaction(async tx => {
      const result = await fn({ query: (sql, params = []) => tx.query(sql, params),
        transaction: () => { throw new Error('nested'); } });
      if (deadline) remaining(deadline);
      if (deadline?.commitIf && !deadline.commitIf()) throw new CommitWithdrawn();
      return result;
    }),
  };
  return { db, pg };
}
export const thread: Scope = { guild: 'fixture-guild', channel: 'fixture-thread', parent: 'fixture-chat', kind: 'thread' };
// 전송층 가짜가 받은 본문. 글을 만드는 쓰기는 발송 한 길의 바이트(OutboundBytes)로 오므로 풀어서 본다.
export const wireBody = (body: unknown): unknown => body instanceof OutboundBytes ? JSON.parse(body.bytes) : body;
export const event = (id: string, options: Partial<EventInput> = {}): EventInput => ({
  id, actor: 'fixture-owner', scope: thread, kind: 'message', text: '상태 알려줘', mention: true, ...options,
});
export class MockDiscord implements DiscordRest {
  acks: { event: EventInput; options: unknown }[] = [];
  messages: { id: string; channel: string; body: DiscordMessageBody }[] = [];
  threads: { id: string; channel: string; body: DiscordThreadBody; from?: string }[] = [];
  edits: { channel: string; message: string; body: DiscordEditBody }[] = [];
  // 전송 자리에 닿은 그대로의 요청(발송 한 길 시험이 바이트를 본다).
  wires: { method: string; path: string; bytes: string }[] = [];
  pages: EventInput[][] = [];
  failAck = false;
  loseResponse = false;
  rateLimit: Error | undefined;
  async acknowledge(e: EventInput, _content: string, options: Parameters<DiscordRest['acknowledge']>[2]) {
    if (this.failAck) throw new Error('ack_lost');
    this.acks.push({ event: e, options });
  }
  // 실제 전송층(discordHttpApi)처럼 발송 한 길을 지난 바이트만 받는다. 경로를 풀어 아래 기록 함수로 보낸다.
  // 시험은 sendMessage·createThread를 바꿔 끼워 실패를 흉내 낸다. 그래서 this의 메서드를 부른다.
  async wire(method: 'POST' | 'PATCH', path: string, body: OutboundBytes): Promise<unknown> {
    if (openOutbound(body, method, path) === undefined) throw new Denied();
    this.wires.push({ method, path, bytes: body.bytes });
    const parsed = JSON.parse(body.bytes);
    const parts = path.split('/').map(decodeURIComponent);
    if (method === 'POST' && parts.length === 4 && parts[3] === 'messages') return this.sendMessage(parts[2]!, parsed);
    if (method === 'POST' && parts.length === 4 && parts[3] === 'threads') return this.createThread(parts[2]!, parsed);
    if (method === 'POST' && parts.length === 6 && parts[3] === 'messages' && parts[5] === 'threads') return this.createThread(parts[2]!, parsed, parts[4]);
    if (method === 'PATCH' && parts.length === 5 && parts[3] === 'messages') return this.editMessage(parts[2]!, parts[4]!, parsed);
    throw new Error(`unexpected_discord_write ${method} ${path}`);
  }
  async editMessage(channel: string, message: string, body: DiscordEditBody) {
    this.edits.push({ channel, message, body });
    return { id: message };
  }
  // 메시지에서 연 스레드는 Discord처럼 ID가 그 메시지 ID이고, 같은 메시지로 두 번 열면 거부한다.
  async createThread(channel: string, body: DiscordThreadBody, from?: string) {
    if (from !== undefined && this.threads.some(t => t.from === from)) throw new DiscordRejected(400);
    const record = from === undefined ? { id: `fixture-new-thread-${this.threads.length}`, channel, body } : { id: from, channel, body, from };
    this.threads.push(record);
    if (this.loseResponse) { this.loseResponse = false; throw new Error('response_lost'); }
    return record;
  }
  async sendMessage(channel: string, body: DiscordMessageBody) {
    if (this.rateLimit) { const error = this.rateLimit; this.rateLimit = undefined; throw error; }
    const old = this.messages.find(m => m.body.nonce === body.nonce);
    if (old) return old;
    const record = { id: `fixture-message-${this.messages.length}`, channel, body };
    this.messages.push(record);
    if (this.loseResponse) { this.loseResponse = false; throw new Error('response_lost'); }
    return record;
  }
  async findDelivery(channel: string, marker: string, kind: 'message' | 'thread', from?: string): Promise<{ id: string } | undefined> {
    if (kind === 'thread' && from !== undefined) return this.threads.find(t => t.channel === channel && t.from === from);
    return kind === 'message' ? this.messages.find(m => m.channel === channel && m.body.content.includes(marker))
      : this.threads.find(t => t.channel === channel && t.body.name.includes(marker));
  }
  async openedFrom(channel: string, message: string) { return this.threads.find(t => t.channel === channel && t.from === message)?.id; }
  async history() { return this.pages.shift() ?? []; }
  reactions: { op: 'add' | 'remove'; channel: string; message: string; emoji: string }[] = [];
  async addReaction(channel: string, message: string, emoji: string) { this.reactions.push({ op: 'add', channel, message, emoji }); }
  async removeOwnReaction(channel: string, message: string, emoji: string) { this.reactions.push({ op: 'remove', channel, message, emoji }); }
}
// 제어 결과는 사람이 읽는 문장으로 게시된다(S16). 상태 값을 보는 시험은 Store.control의 구조화 반환값을
// 수신 ID(cursor 인자)별로 모아 본다. 트랜잭션이 되돌려져도 남으므로, 게시된 outbox 행과 함께 확인한다.
export function captureControls() {
  const results = new Map<string, unknown>();
  const original = Store.prototype.control;
  Store.prototype.control = async function (this: Store, ...args: Parameters<Store['control']>) {
    const result = await original.apply(this, args);
    if (args[4] !== undefined) results.set(args[4], result);
    return result;
  };
  return { results, restore: () => { Store.prototype.control = original; } };
}
export const service: Service = { id: 'fixture-service', repository: 'fixture/service', namespace: 'app-fixture',
  deployment: 'fixture', internalDomain: null, externalDomain: null, documentation: [] };
export const template: QueryTemplate = { id: 'fixture-status', service: service.id, datasource: 'fixture-metrics',
  namespace: service.namespace, kind: 'status', query: 'up{namespace="app-fixture"}', maxWindowSeconds: 300, maxRows: 20, maxBytes: 8192 };
// 대화 작업자 가짜가 돌려줄 수 있는 결과. 게시 서버는 v2 요청만 보낸다. 대화 답 모양을 보지 않는 기존 시험은
// v1 답(네 배열)을 주므로, v2 요청에는 그 항목을 한 줄씩 이은 reply로 옮긴다. 답 모양 자체를 보는 시험은 v2를 직접 준다.
type FixtureResult = WorkerResult | WorkerResultV2;
function asRequested(request: WorkerRequest, result: FixtureResult): FixtureResult {
  if (request.version !== 2 || !('answer' in result)) return result;
  const answer = result.answer as Record<string, unknown>;
  const items = [answer.facts, answer.hypotheses, answer.unknowns, answer.checks].flatMap(value => Array.isArray(value) ? value : []);
  // 네 배열 밖의 칸(모델이 정책·도구를 지정하려는 답)은 v2에서도 계약 밖 칸으로 옮겨 작업자가 실패로 닫게 둔다.
  const extra = Object.fromEntries(Object.entries(answer).filter(([key]) => !['facts', 'hypotheses', 'unknowns', 'checks'].includes(key)));
  return { status: 'succeeded', stopped: true, rateLimit: null,
    output: { reply: items.join('\n'), proposal: null, ack_only: false, ...extra } };
}
export async function fixture(db: Database, options: { colleague?: boolean; start?: number } = {}) {
  let time = options.start ?? 1_800_000_000_000;
  const now = () => time;
  const policy: Policy = { revision: 'fixture-v1', confirmedAt: time, owner: 'fixture-owner', guild: 'fixture-guild',
    conversationChannel: 'fixture-chat', notificationChannel: 'fixture-notifications', dmEnabled: null, services: [service.id] };
  // D1: 정책은 기동 때 한 번 읽어 나이로 닫히지 않는다. 원천을 읽지 못하는 경우(방어 경로)는 이 스위치로 만든다.
  let policyUnavailable = false;
  const gate = new PolicyGate(async () => {
    if (policyUnavailable) throw new Error('policy_source_unavailable');
    return policy;
  }, db, now);
  const store = new Store(db, now, options.colleague === true);
  const rest = new MockDiscord();
  const ingress = new DiscordIngress(store, gate, rest);
  const publisher = new DiscordPublisher(store, gate, rest);
  const keys = generateKeyPairSync('ed25519');
  const used = new Set<string>();
  const verifier = new WorkerVerifier(keys.publicKey, async nonce => {
    if (used.has(nonce)) return false; used.add(nonce); return true;
  }, now);
  const signer = new WorkerSigner(keys.privateKey, now);
  const requests: WorkerRequest[] = [];
  let run: (request: WorkerRequest) => Promise<FixtureResult> = async () => ({ status: 'succeeded', stopped: true,
    output: { reply: '조회 전이에요.', proposal: null, ack_only: false }, rateLimit: null });
  const worker = new SerialWorker(verifier, async request => { requests.push(request); return asRequested(request, await run(request)); },
    async () => true);
  const queries: unknown[] = [];
  let observation: unknown = { observedAt: time, rows: [{ status: 'healthy' }] };
  const reader = new ReadAdapter([service], [template], gate, { query: async request => {
    queries.push(request); if (observation instanceof Error) throw observation;
    return new TextEncoder().encode(JSON.stringify(observation));
  } }, now);
  const runtime = new Runtime(store, gate, worker, signer, reader);
  return { now, advance: (ms: number) => { time += ms; }, policy, gate, store, rest, ingress, publisher,
    signer, verifier, keys, worker, requests, reader, queries, runtime,
    setRun: (fn: typeof run) => { run = fn; }, setObservation: (value: unknown) => { observation = value; },
    setPolicyUnavailable: (value: boolean) => { policyUnavailable = value; } };
}
