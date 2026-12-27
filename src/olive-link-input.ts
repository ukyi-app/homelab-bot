// 현관 링크의 입력 묶음 따라잡기(연결 하나에 하나). 입력 표(033)의 열린 행을 만든 차례대로 하나씩 감독에 싣고, 결과는 감독의 job_status로만 적는다.
// 잊기(041)는 다른 줄에서 싣는다. 잊기의 답을 기다리는 동안에도 새 입력과 취소는 나간다.
// 함정: 감독의 답(job_status)은 연결의 받기 줄 하나로 온다. 이 모듈의 기다림은 모두 받기 줄 밖(인사 답 뒤·박자의 kick)에서 돈다.
// 받기 줄 안에서 기다리면 그 답 자체가 줄 뒤에 막힌다.
// 정지 따라잡기(olive-link-stop.ts)와 달리 원장 표 잠금을 쥐지 않는다: 입력은 감독에 주는 권위 답이 아니고, 감독이 받는 순간 자기 접수·정지 세대로
// 다시 거른다(intake_closed·generation_mismatch). 싣기 직전에 원장을 다시 읽어 접수가 열렸고 세대가 본문과 같을 때만 싣는다.
import { CLOCK_SKEW_MS } from './olive-control-limits.js';
import { ALERT_INPUT_SEND_MS, cancelBody, inputBody, inputById, inputWithdrawn, knownExecutionGeneration, openCancels, openInputs, raiseExecutionGeneration, raiseSent, settleJob } from './front-input-jobs.js';
import type { CancelJob, InputJob, InputTable } from './front-input-jobs.js';
import { forgetBody, inheritForget, openForgets } from './front-forgets.js';
import type { ForgetJob } from './front-forgets.js';
import { LINK_ENVELOPE_TTL_MS } from './front-link-jobs.js';
import type { Database } from './database.js';
import { REFUSED_NOTICE_ATTEMPTS, settleUnqueued } from './front-refused-notice.js';
import type { Unqueued } from './front-refused-notice.js';
import type { Log } from './log.js';
import { adoptExecutionGeneration } from './olive-control-generations.js';
import type { GenerationAuthority } from './olive-control-generations.js';
import type { Job } from './olive-control.js';
import { digestOf } from './olive-control-canonical.js';
import { intakeOpen, readStopLedger } from './stop-ledger.js';
import type { StopLedgerState } from './stop-ledger.js';
import type { Store } from './store.js';

// 새 전송을 시작해도 되는 남은 시간의 문턱. 원문 보관소의 같은 이름 값(FRONT_RAW_SEND_MARGIN_MS)과 같고 시험이 대조한다.
// 보관소 모듈(node:fs)을 링크에 들이지 않으려고 값을 다시 둔다.
export const INPUT_SEND_MARGIN_MS = 60_000;

export interface InputChannel {
  closed(): boolean;
  agreed(): boolean;
  // 효과나 job_lookup을 싣고 job_status 본문을 기다린다. 시한이면 null, 실은 뒤 연결이 닫히면 lost, 싣기 전에 거부하면 약속 대신 null.
  request(action: string, body: Record<string, unknown>, job: Job, issuedAt: number): Promise<Record<string, unknown> | null | 'lost'> | null;
}
export interface InputFollowerDeps {
  db: Pick<Database, 'query'>;
  // 감독이 큐에 넣지 않은 입력의 끝과 관리자 안내를 한 트랜잭션에 적는 자리.
  store: Pick<Store, 'atomic'>;
  log: Log;
  now: () => number;
  resendMinMs: number;
  resendMaxMs: number;
  // 감독이 거절했거나 보낼 수 없게 끝난 입력의 원문을 잊는다(접수대). 없으면 원문은 자기 만료에 정리된다.
  forget?: (ref: string) => Promise<unknown>;
}

// 작업 표마다 싣는 동작.
const ACTIONS = { front_input_jobs: 'input_submit', front_input_cancels: 'input_cancel', front_input_forgets: 'source_forgotten' } as const satisfies Record<InputTable, string>;
type Item = { kind: 'input'; job: InputJob } | { kind: 'cancel'; job: CancelJob };
// 같은 때 만든 행의 차례. 취소는 그 입력 뒤다.
const RANK = { input: 0, cancel: 1 } as const;

type Reply = Record<string, unknown> | null | 'lost';
const refOf = (jobId: string, action: string, requestDigest: string): Job => ({ job_id: jobId, action, request_digest: requestDigest });
// 원장이 열려 있을 때 그 정지 세대. 닫혔거나 읽지 못했으면 null(입력을 싣지 않는다).
function openGeneration(ledger: StopLedgerState): number | null {
  if (!intakeOpen(ledger)) return null;
  return ledger.state === 'recorded' ? ledger.generation : ledger.state === 'absent' ? 0 : null;
}

// 한 번에 하나만 도는 일. 도는 중에 깨우면 끝난 뒤 한 번 더 돈다.
class Lane {
  #running: Promise<void> | null = null;
  #again = false;
  // 지난 바퀴가 열린 행을 남겼거나 표를 읽지 못했는가. 박자는 이때만 다시 돌린다(InputFollower.poll).
  pending = true;

  constructor(private readonly closed: () => boolean, private readonly turn: () => Promise<void>, private readonly failed: (error: unknown) => void) {}

  kick(): void {
    if (this.closed()) return;
    if (this.#running) { this.#again = true; return; }
    this.#running = (async () => {
      do {
        this.#again = false;
        try { await this.turn(); }
        catch (error) { this.pending = true; this.failed(error); }
      } while (this.#again && !this.closed());
    })().finally(() => { this.#running = null; });
  }

  settled(): Promise<void> { return this.#running ?? Promise.resolve(); }
}

export class InputFollower {
  // 이 연결에서 다음에 물어도 되는 시각과 지금 간격(작업마다). 감독의 거절(답 없음)·pending에 바쁜 고리를 막는다.
  readonly #wait = new Map<string, { at: number; gap: number }>();
  // 이 연결에서 이미 실은 작업. 실은 뒤에는 같은 본문을 다시 싣지 않고 job_lookup으로 묻는다(재연결하면 새 따라잡기라 다시 싣는다).
  readonly #sent = new Set<string>();
  // 이 연결에서 끝과 안내를 함께 적는 데 실패한 횟수(작업마다).
  readonly #unnoticed = new Map<string, number>();
  // 이 연결에서 읽지 못한다고 이미 알린 잊기.
  readonly #unreadable = new Set<string>();
  readonly #inputs: Lane;
  readonly #forgets: Lane;
  // 접수의 질의가 던졌다. 그 행이 늦게 커밋될 수 있어 다음 박자에 한 번만 더 읽는다. 이미 돌던 바퀴가 지우지 않게 줄의 pending과 따로 둔다.
  #recheck = false;

  constructor(private readonly deps: InputFollowerDeps, private readonly channel: InputChannel) {
    const closed = () => channel.closed();
    const failed = (error: unknown) => deps.log('olive_link_input_failed', { error: error instanceof Error ? error.name : 'unknown' });
    this.#forgets = new Lane(closed, () => this.#driveForgets(), failed);
    // 잊기는 그 입력의 끝이 정해진 뒤에 실으므로 입력 줄의 한 바퀴 뒤에 깨운다. 기다리지는 않는다.
    this.#inputs = new Lane(closed, () => this.#driveInputs().finally(() => this.#forgets.kick()), failed);
  }

  // 기다리지 않는다. 이미 돌고 있으면 한 번 더 돌라고만 적는다. again이면 다음 박자에도 한 번 더 돈다.
  kick(again = false): void {
    if (this.channel.closed()) return;
    if (again) this.#recheck = true;
    this.#inputs.kick();
  }

  // 박자의 깨움. 남은 일이 있거나 다시 읽기로 한 줄만 깨운다. 새 행은 접수대가 kick으로 알리고(kickInputs), 인사 뒤에는 새 따라잡기가 처음부터 돈다.
  // 함정: 할 일 없이 박자마다 표를 읽으면 같은 DB를 쓰는 정지 따라잡기·받기 줄의 원장 읽기가 그만큼 밀려, 느린 환경에서 job_lookup 답이 시한을 넘겨
  // 연결이 닫힌다.
  poll(): void {
    if (this.#inputs.pending || this.#recheck) { this.#recheck = false; this.#inputs.kick(); }
    else if (this.#forgets.pending) this.#forgets.kick();
  }

  async settled(): Promise<void> {
    await this.#inputs.settled();
    await this.#forgets.settled();
  }

  // 열린 입력과 취소를 만든 차례대로 하나씩 본다. 감독의 답을 기다리는 동안 다른 입력과 취소는 싣지 않는다(정지 따라잡기와 같은 한 번에 하나).
  async #driveInputs(): Promise<void> {
    if (!this.channel.agreed()) return;
    const [inputs, cancels] = await Promise.all([openInputs(this.deps.db), openCancels(this.deps.db)]);
    if (!inputs || !cancels) { this.#inputs.pending = true; this.deps.log('olive_link_input_unreadable'); return; }
    this.#inputs.pending = inputs.length + cancels.length > 0;
    const items: Item[] = [...inputs.map(job => ({ kind: 'input' as const, job })), ...cancels.map(job => ({ kind: 'cancel' as const, job }))];
    items.sort((a, b) => a.job.createdAt - b.job.createdAt || RANK[a.kind] - RANK[b.kind]);
    await this.#each(items, item => item.job.jobId, item => item.kind === 'input' ? this.#input(item.job) : this.#cancel(item.job));
  }

  // 열린 잊기를 만든 차례대로 하나씩 본다.
  async #driveForgets(): Promise<void> {
    if (!this.channel.agreed()) return;
    const forgets = await openForgets(this.deps.db, jobId => {
      if (this.#unreadable.has(jobId)) return;
      this.#unreadable.add(jobId);
      this.deps.log('olive_link_forget_unreadable', { job: jobId });
    });
    this.#forgets.pending = forgets.length > 0;
    await this.#each(forgets, job => job.jobId, job => this.#forget(job));
  }

  async #each<T>(items: readonly T[], idOf: (item: T) => string, step: (item: T) => Promise<'settled' | 'waiting' | 'lost'>): Promise<void> {
    for (const item of items) {
      if (this.channel.closed() || !this.channel.agreed()) return;
      const wait = this.#wait.get(idOf(item));
      if (wait && this.deps.now() < wait.at) continue;
      if (await step(item) === 'lost') return;
    }
  }

  async #input(job: InputJob): Promise<'settled' | 'waiting' | 'lost'> {
    const now = this.deps.now();
    const ledger = await readStopLedger(this.deps.db);
    const generation = openGeneration(ledger);
    const sendable = now < job.expiresAt && job.expiresAt - now > INPUT_SEND_MARGIN_MS
      && (job.source !== 'alert' || now - job.receivedAt < ALERT_INPUT_SEND_MS);
    // 취소나 잊기가 적힌 입력은 감독에 새로 넣지 않는다(관리자가 거둔 부탁). 실은 적이 있으면 묻기만 하고, 감독이 큐에 넣었다고 답하면
    // 그 뒤 취소와 잊기가 실린다. 감독이 모르면 봉투 시한이 지난 뒤 lapsed로 끝낸다.
    // 실은 적이 없는 입력은 붙인 앞말이 잊혔는지도 본다. 실은 뒤에는 그 원문이 이미 감독에 갔을 수 있어 묻지 않는다: 잊기는 그때 있던 사본을 모두 적는다.
    const withdrawn = await inputWithdrawn(this.deps.db, job.jobId) || (job.lastExpiresAt === null && await inheritForget(this.deps.db, job, now));
    // 같은 본문을 실을 수 있는 동안: 거두지 않았고, 원장이 열렸고, 세대가 본문과 같고, 원문 만료까지 전송 여유가 남았고, 자동 진단이면 그 시한 안이다.
    if (!withdrawn && generation === job.stopGeneration && sendable && !this.#sent.has(job.jobId)) {
      return this.#send('front_input_jobs', job.jobId, 'input_submit', inputBody(job), job.requestDigest, outcome => outcome === 'queued' || outcome === 'refused', job);
    }
    // 한 번도 싣지 않았는데 다시는 같은 본문을 싣지 않는다(거뒀거나 세대가 바뀌었거나 원문이 여유 안으로 들어왔거나 자동 진단의 시한이 지났다): 감독은 그 작업을 모른다.
    const stale = withdrawn || (generation !== null && generation !== job.stopGeneration) || !sendable;
    if (job.lastExpiresAt === null) {
      if (stale) return this.#settle('front_input_jobs', job.jobId, 'lapsed', job);
      return 'waiting';
    }
    // 실은 적이 있으면 같은 job_id·request_digest로 묻는다(세대가 바뀐 뒤의 재전달은 옛 세대라 거절되므로 v2 규칙대로 조회).
    // unknown은 물은 때의 사실이라 시한 비교도 묻기 직전 시각으로 한다. 답을 받은 뒤의 시각이면 답이 늦는 사이 시한이 지나
    // 그 사이 받아들여진 옛 봉투를 놓친다.
    const askedAt = this.deps.now();
    const reply = await this.#lookup(job.jobId, 'input_submit', job.requestDigest, askedAt);
    if (reply === 'lost') return 'lost';
    const result = settledOutcome(reply, ['queued', 'refused']);
    if (result) return this.#settle('front_input_jobs', job.jobId, result, job);
    // 감독이 모르고, 다시 같은 본문을 싣지 않으며, 실은 봉투가 모두 감독 시계로도 시한을 지났다: 앞으로도 큐에 들 수 없다.
    if (isUnknown(reply) && stale && job.lastExpiresAt + CLOCK_SKEW_MS <= askedAt) return this.#settle('front_input_jobs', job.jobId, 'lapsed', job);
    // 감독이 모르지만 같은 본문을 다시 실을 수 있으면 이 연결에서도 다시 싣는다.
    if (isUnknown(reply) && !stale) this.#sent.delete(job.jobId);
    this.#backoff(job.jobId);
    return 'waiting';
  }

  // 취소는 감독이 그 입력을 queued로 확정한 뒤에만 싣는다. 실었다는 것만으로는 감독이 받았는지 모른다: 감독이 입력만 답 없이 거절하는 구간
  // (복원 1단계·접수 닫힘)에도 취소는 받으므로, 먼저 실린 취소가 not_found로 굳고 입력은 뒤에 queued가 될 수 있다.
  // 열린 입력은 #input이 새로 싣지 않고 끝을 정한다. 세대를 싣지 않으므로 접수가 닫혀도 같은 본문을 다시 실을 수 있다.
  async #cancel(job: CancelJob): Promise<'settled' | 'waiting' | 'lost'> {
    const input = await inputById(this.deps.db, job.inputJobId);
    if (!input) { this.deps.log('olive_link_input_unreadable'); return 'waiting'; }
    if (input.state === 'open') return 'waiting';
    // 감독 큐에 들지 않은 입력(refused·lapsed)에는 취소할 것이 없다. 싣지 않고 not_found로 끝낸다(033 front_input_cancels 주석).
    if (input.state === 'confirmed' && input.outcome !== 'queued') return this.#settle('front_input_cancels', job.jobId, 'not_found');
    if (!this.#sent.has(job.jobId)) {
      return this.#send('front_input_cancels', job.jobId, 'input_cancel', cancelBody(job), job.requestDigest, outcome => outcome === 'cancelled' || outcome === 'not_found');
    }
    const reply = await this.#lookup(job.jobId, 'input_cancel', job.requestDigest);
    if (reply === 'lost') return 'lost';
    const result = settledOutcome(reply, ['cancelled', 'not_found']);
    if (result) return this.#settle('front_input_cancels', job.jobId, result);
    if (isUnknown(reply)) this.#sent.delete(job.jobId);
    this.#backoff(job.jobId);
    return 'waiting';
  }

  // 잊기는 그 입력의 끝이 정해진 뒤에만 싣는다. 감독은 잊은 뒤에 온 같은 원문의 입력을 막지 못하므로, 먼저 실으면 잊은 말이 뒤늦게 큐에 든다.
  // 감독 큐에 들지 않은 입력(refused·lapsed)은 감독에 잊을 것이 없어 싣지 않는다. 세대를 싣지 않아 접수가 닫혀도 싣는다.
  async #forget(job: ForgetJob): Promise<'settled' | 'waiting' | 'lost'> {
    const input = await inputById(this.deps.db, job.inputJobId);
    if (!input) { this.deps.log('olive_link_input_unreadable'); return 'waiting'; }
    if (input.state === 'open') return 'waiting';
    if (input.outcome !== 'queued') return this.#settle('front_input_forgets', job.jobId, 'not_queued');
    if (!this.#sent.has(job.jobId)) {
      return this.#send('front_input_forgets', job.jobId, 'source_forgotten', forgetBody(job), job.requestDigest, outcome => outcome === 'recorded');
    }
    const reply = await this.#lookup(job.jobId, 'source_forgotten', job.requestDigest);
    if (reply === 'lost') return 'lost';
    const result = settledOutcome(reply, ['recorded']);
    if (result) return this.#settle('front_input_forgets', job.jobId, result);
    if (isUnknown(reply)) this.#sent.delete(job.jobId);
    this.#backoff(job.jobId);
    return 'waiting';
  }

  // 봉투의 시한을 행에 먼저 적고 싣는다. 적지 못하면 싣지 않는다.
  async #send(table: InputTable, jobId: string, action: string, body: Record<string, unknown>, requestDigest: string,
    known: (outcome: string) => boolean, input?: InputJob): Promise<'settled' | 'waiting' | 'lost'> {
    if (digestOf(body) !== requestDigest) { this.deps.log('olive_link_input_digest_mismatch', { action }); return 'waiting'; }
    const issuedAt = this.deps.now();
    if (!await raiseSent(this.deps.db, table, jobId, issuedAt + LINK_ENVELOPE_TTL_MS)) return 'waiting';
    const pending = this.channel.request(action, body, refOf(jobId, action, requestDigest), issuedAt);
    if (pending === null) return 'lost';
    this.#sent.add(jobId);
    const reply: Reply = await pending;
    if (reply === 'lost') return 'lost';
    const status = reply?.status as { state?: unknown; result?: { outcome?: unknown } } | undefined;
    const outcome = status?.state === 'confirmed' && typeof status.result?.outcome === 'string' && known(status.result.outcome) ? status.result.outcome : null;
    if (outcome) return this.#settle(table, jobId, outcome as never, input);
    // 감독이 모른다고 바로 답했으면 같은 본문을 다시 실을 수 있다. 시한(거절일 수 있다)과 pending은 다음에 job_lookup으로 묻는다.
    if (isUnknown(reply)) this.#sent.delete(jobId);
    this.#backoff(jobId);
    return 'waiting';
  }

  async #lookup(jobId: string, action: string, requestDigest: string, issuedAt = this.deps.now()): Promise<Reply> {
    const pending = this.channel.request('job_lookup', { job_id: jobId, action, request_digest: requestDigest }, refOf(jobId, action, requestDigest), issuedAt);
    if (pending === null) return 'lost';
    return pending;
  }

  async #settle(table: InputTable, jobId: string, outcome: Parameters<typeof settleJob>[3], input?: InputJob): Promise<'settled' | 'waiting'> {
    const unqueued = input && (outcome === 'refused' || outcome === 'lapsed') ? outcome : null;
    const failures = this.#unnoticed.get(jobId) ?? 0;
    const notice = failures < REFUSED_NOTICE_ATTEMPTS;
    let changed: boolean;
    if (input && unqueued) {
      let result: Unqueued;
      try { result = await settleUnqueued(this.deps.store, input, unqueued, this.deps.now(), notice); }
      catch (error) {
        // 여기서 던지면 바퀴가 끝나 뒤의 부탁과 경보 진단이 실리지 않는다. 이 작업만 물러선다. 실은 표시(#sent)는 두어 다음에는 묻는다.
        this.#unnoticed.set(jobId, failures + 1);
        this.deps.log('olive_link_input_failed', { error: error instanceof Error ? error.name : 'unknown' });
        this.#backoff(jobId);
        return 'waiting';
      }
      if (result === 'resent') { this.#backoff(jobId); return 'waiting'; }
      changed = result === 'settled';
    } else changed = await settleJob(this.deps.db, table, jobId, outcome, this.deps.now());
    this.#wait.delete(jobId);
    this.#sent.delete(jobId);
    this.#unnoticed.delete(jobId);
    if (changed) this.deps.log('olive_link_input_settled', { action: ACTIONS[table], outcome, ...(notice ? {} : { notice: 'skipped' }) });
    // 감독이 큐에 넣지 않은 입력의 원문은 더 쓸 곳이 없다.
    if (changed && input && unqueued) await this.deps.forget?.(input.sourceRef);
    return 'settled';
  }

  #backoff(jobId: string): void {
    const previous = this.#wait.get(jobId);
    const gap = previous ? Math.min(this.deps.resendMaxMs, previous.gap * 2) : this.deps.resendMinMs;
    this.#wait.set(jobId, { at: this.deps.now() + gap, gap });
  }
}

const isUnknown = (reply: Reply): boolean =>
  reply !== null && reply !== 'lost' && (reply.status as { state?: unknown } | undefined)?.state === 'unknown';
function settledOutcome<T extends string>(reply: Reply, names: readonly T[]): T | null {
  if (reply === null || reply === 'lost') return null;
  const status = reply.status as { state?: unknown; result?: { outcome?: unknown } } | undefined;
  const outcome = status?.state === 'confirmed' ? status.result?.outcome : undefined;
  return typeof outcome === 'string' && (names as readonly string[]).includes(outcome) ? outcome as T : null;
}

// 인사가 agreed가 될 때마다 감독의 실행 세대를 묻고, 받은 값을 아는 값과 v2 받아들이기 규칙으로 합쳐 더 높은 값만 033에 적는다.
// 아는 값 = 033 행과 032 released 확정 행의 최댓값(front-input-jobs.ts knownExecutionGeneration). 작은 답은 낮추지 않고 기록만 남긴다.
// 돌려주는 값은 이 연결이 받은 봉투를 검증할 실행 세대 권위 값이다(모르면 known: false).
// 아는 값을 읽지 못한 바퀴에서는 정하지 않고 모름을 돌려준다(묻지도 않는다): 아는 값 없이 받으면 되돌린 감독 장부의 작은 답이 권위 값이 되어
// 옛 실행의 봉투가 검증을 지난다. 다음 인사·재대조 때 다시 정한다.
export async function syncExecutionGeneration(deps: Pick<InputFollowerDeps, 'db' | 'log' | 'now'>, ask: () => Promise<number | null>): Promise<GenerationAuthority> {
  let known: GenerationAuthority;
  try { known = await knownExecutionGeneration(deps.db); }
  catch { deps.log('olive_link_execution_unreadable'); return { known: false }; }
  const answer = await ask();
  const adopted = adoptExecutionGeneration(known, answer === null ? { answered: false, cause: 'timeout' } : { answered: true, generation: answer });
  if (adopted.regressed) deps.log('olive_link_execution_regressed', { known: known.known ? known.current : null, answered: answer });
  const authority = adopted.authority;
  if (authority.known && (!known.known || authority.current > known.current)) {
    try { await raiseExecutionGeneration(deps.db, authority.current, deps.now()); }
    catch { deps.log('olive_link_execution_write_failed'); }
  }
  return authority;
}
