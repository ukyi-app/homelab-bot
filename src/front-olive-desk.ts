// 말 입구(front-intake.ts)와 감독 링크 사이의 접수대. olive 링크를 켰을 때만 조립한다(main.ts). 꺼져 있으면 이 모듈의 어떤 것도 만들지 않고,
// 말 입구는 지금의 고정 안내 그대로다.
// 하는 것: 받은 말의 원문을 원문 보관소에 넣고 입력 행(033)을 배정하기, 취소 행을 적기, 보관소 정리 타이머와 준비 판정, 링크를 깨우기.
// 감독에 싣고 결과를 적는 일은 링크(olive-link-input.ts)가 한다. 이 모듈은 감독의 답을 기다리지 않는다(Gateway 이벤트 차례를 막지 않게).
import { contextBytes, gatherContext } from './front-context.js';
import type { ContextPiece, ContextSource } from './front-context.js';
import { repliedInput } from './front-forgets.js';
import { cancelByMessage, cancelTarget, inputByMessage, insertCancel, insertInput } from './front-input-jobs.js';
import type { InputJob, InputSource } from './front-input-jobs.js';
import { FrontRawBytesError, frontRawRequest } from './front-raw-bytes.js';
import { markCancelled, receivedMark } from './front-reactions.js';
import { FRONT_RAW_PURGE_EVERY_MS, FrontRawError, FrontRawStore } from './front-raw-store.js';
import type { FrontRawSettings } from './front-raw-config.js';
import type { FrontRawPurge, FrontRawStored } from './front-raw-store.js';
import type { FrontRawBytesVersion } from './front-raw-bytes.js';
import type { Scope } from './contracts.js';
import { useConnectionTimeouts } from './database.js';
import type { Database } from './database.js';
import type { Log } from './log.js';

// 보관소에서 접수대가 쓰는 면. 시험이 장애를 주입할 때만 바꾼다.
export type FrontRawPort = Pick<FrontRawStore, 'put' | 'read' | 'held' | 'forget' | 'purgeExpired' | 'metrics' | 'close'>;
// 링크에서 접수대가 쓰는 면.
export interface DeskLink {
  // 지금 연결이 인사를 마쳤고 정책이 같은가.
  agreed(): boolean;
  // 새 행이 생겼으니 싣기를 시도하라는 신호. 기다리지 않는다. again이면 행이 늦게 커밋될 수 있으니 다음 박자에도 한 번 더 읽는다.
  kickInputs(again?: boolean): void;
}
export interface DeskTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

// 운영 조립이 쓰는 보관소. 만들기만 하고 I/O는 없다(첫 연산이 폴더를 연다).
export const openFrontRaw = (settings: FrontRawSettings, now: () => number, log: Log): FrontRawPort =>
  new FrontRawStore({ dir: settings.dir, copyDir: settings.copyDir, now, log });

// 준비되지 않은 보관소를 다시 보는 간격. 준비된 뒤에는 정리 주기(1시간)만 돈다.
export const FRONT_RAW_PROBE_EVERY_MS = 60_000;
// 기동 때 봇 밖 정리 작업이나 끝나는 중인 앞 파드가 폴더 잠금을 쥐고 있으면(in_use) 이 간격으로 이만큼 다시 본다. 정리 작업은 몇 초면 끝나는데
// 다음 확인까지 기다리면 그동안 온 부탁이 모두 거절된다. 다 쓰면 위 간격으로 돌아간다.
export const FRONT_RAW_BUSY_RETRY_MS = 2_000;
export const FRONT_RAW_BUSY_RETRIES = 15;
const INPUT_FAULTS: ReadonlySet<string> = new Set(['too_large', 'empty', 'expired', 'expired_during_write', 'invalid_time']);

export type SubmitResult = 'accepted' | 'unavailable';
// 새 부탁을 지금 받을 수 있는가. disconnected: 링크가 인사를 마치고 정책까지 맞은 연결이 없다. unprepared: 원문 보관소가 없거나 준비되지 않았다.
export type DeskIntake = 'open' | 'disconnected' | 'unprepared';
// marked: 적었고 글을 내지 않는다. 알리는 것은 반응 루프의 일이다(front-reactions.ts). recorded: 적었지만 답이 이미 나가 글로 알린다.
// unlearned: recorded와 같고, 거둔 말에 배움 표시가 있어 배운 문장도 빠진다.
// answered: 적지 않았다. 배우기를 켰고, 답이 나간 말까지 거두지는 않는 낱말의 답장이거나 새 글 "아니" 꼴이다. 보통 말로 넘긴다.
export type CancelResult = 'marked' | 'recorded' | 'unlearned' | 'answered' | 'already' | 'none';
export interface DeskMessage { messageId: string; channelId: string; actorId: string }
// reply는 답장으로 단 취소에만 있다. to는 답장한 글의 ID이고, 답장인 것만 알고 그 글을 모르면 null이다.
// ignore는 "무시해 줘"로 단 취소다. 거두는 것은 같고 글만 다르다. evenAnswered는 답이 이미 나간 말도 거두는 낱말이라는 뜻이고 ignore도 그렇다.
// unlessAnswered는 답이 나간 부탁이면 거두지 않는 새 글이다. 배우기를 켰을 때만 있다.
export interface DeskCancel extends DeskMessage { unlessAnswered?: true; reply?: { to: string | null; ignore?: true; evenAnswered?: true } }

type DeskSubmit = Omit<DeskMessage, 'channelId'> & { scope: Scope; request: string; quoted: readonly string[]; stopGeneration: number;
  source?: InputSource; context?: readonly ContextSource[] };

// 고른 부탁은 이미 답이나 실패 안내가 나갔다. 답이 나간 말까지 거두지는 않는 답장과 새 글 "아니" 꼴이면 적은 취소를 되돌린다.
class AlreadyAnswered extends Error {}

export class FrontOliveDesk {
  // 마지막 정리가 두 폴더를 끝까지 봤고, 남은 일이 없거나 보관소가 일부러 남긴 것뿐인가(FrontRawPurge.usable). 아니면 입력 갈래만 닫는다(정지·조회 확인은 링크가 계속한다).
  #ready = false;
  #purging: Promise<void> | null = null;
  #lastPurgeAt = -Infinity;
  #timer: unknown = null;
  #busyTimer: unknown = null;
  #busyLeft = FRONT_RAW_BUSY_RETRIES;
  #stopped = false;
  #link: DeskLink | null = null;
  // 잊기를 켰을 때만 있다. 삭제 원장을 다시 적용했는가를 답한다.
  #forgets: (() => boolean) | null = null;
  readonly #counts = { accepted: 0, unavailable: 0, putFailed: 0, cancels: 0 };

  // store가 null이면 보관소 설정이 없는 배치(폴더를 붙이기 전의 시험 환경)다. 입력 갈래는 늘 닫히고 정리 타이머도 없다.
  // inputVersion은 새로 저장하는 원문의 판이다. 이미 저장한 원문은 이 값과 상관없이 저장한 바이트 그대로 나간다.
  // learns는 배우기(FRONT_LEARN)를 켰는가다. 켜지면 답이 나간 말도 답장 "취소"와 "무시해 줘"로 거둔다: 그 말이 뒤의 답과 배운 문장에 더 쓰이지 않게 한다.
  constructor(private readonly db: Pick<Database, 'query' | 'transaction'>, private readonly store: FrontRawPort | null, private readonly now: () => number,
    private readonly log: Log, private readonly timers: DeskTimers, private readonly inputVersion: FrontRawBytesVersion = 1, readonly learns: boolean = false) {}

  // 링크와 접수대는 서로를 가리킨다. 링크를 만든 뒤 한 번 잇는다.
  attach(link: DeskLink): void { this.#link = link; }
  // 잊기를 켠 봇이 뜰 때 한 번 잇는다. ready는 삭제 원장을 다시 적용했는가다(front-forget-runner.ts).
  attachForgets(ready: () => boolean): void { this.#forgets = ready; }

  start(): void {
    if (!this.store) { this.log('front_raw', { mode: 'unconfigured' }); return; }
    this.log('front_raw', { mode: 'configured' });
    void this.#probe();
    this.#timer = this.timers.setInterval(() => { void this.#probe(); }, FRONT_RAW_PROBE_EVERY_MS);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) this.timers.clearInterval(this.#timer);
    this.#timer = null;
    this.#endBusy();
    await this.#purging;
    if (this.store) await this.store.close().catch(error => this.#alert('close', error));
  }

  ready(): boolean { return this.#ready; }

  // submit이 새 입력을 받는 조건이자 "살아 있어?"의 답이 쓰는 판정이다. 받을 수 있다고 답한 뒤 부탁이 거절되지 않게 둘이 함께 쓴다.
  intake(): DeskIntake {
    if (!this.#link?.agreed()) return 'disconnected';
    return this.store && this.#ready ? 'open' : 'unprepared';
  }

  // 원문 조회 응답기(front-source-responder.ts)와 앞말 붙이기(front-history.ts)가 볼 보관소. 입력 갈래와 같은 준비 판정이고, 준비되지 않았으면 null이다(응답기는 답하지 않는다).
  // 같은 보관소 인스턴스라 읽기는 쓰기·정리·잊기와 한 줄로 차례로 돈다.
  // 함정: 여기를 삭제 원장으로 막지 않는다. 감독은 줄 맨 앞의 말에 답이 올 때까지 멈추므로, 답하지 않으면 뒤의 새 부탁까지 모두 만료된다.
  stored(): Pick<FrontRawPort, 'read' | 'held'> | null { return this.store && this.#ready ? this.store : null; }

  // 앞말(front-history.ts)이 읽을 보관소. 잊기를 켠 봇은 원장을 다시 적용하기 전에는 내주지 않는다: 복원으로 돌아온 잊은 말이 새 말에 붙을 수 있다.
  // 앞말이 없을 뿐 새 말은 그대로 간다.
  source(): Pick<FrontRawPort, 'read' | 'held'> | null { return this.#forgets && !this.#forgets() ? null : this.stored(); }

  // 그 입력에 관리자가 새로 쓴 말. gone은 만료됐거나 잊은 것이고, unready는 지금 읽을 수 없는 것이라 다시 물어도 된다. 취소와 정지는 부르는 쪽이 본다.
  async request(input: Pick<InputJob, 'sourceRef' | 'sourceDigest' | 'expiresAt'>): Promise<{ state: 'text'; text: string } | { state: 'gone' | 'unready' }> {
    const record = await this.stored()?.read(input.sourceRef);
    if (record === undefined) return { state: 'unready' };
    if (record === null) return { state: 'gone' };
    try {
      if (this.now() >= Math.min(input.expiresAt, record.expiresAt)) return { state: 'gone' };
      const text = record.digest === input.sourceDigest ? frontRawRequest(record.bytes) : null;
      // 적어 둔 지문과 다르거나 읽히지 않는 파일은 손상이다. 없는 것으로 확정하지 않는다.
      if (text === null) throw new Error('front_raw_record_mismatch');
      return { state: 'text', text };
    } finally { record.bytes.fill(0); }
  }

  // 받은 말 하나를 감독 입력으로 배정한다. 같은 메시지가 이미 배정됐으면 그 행을 그대로 쓴다(새 원문·새 job_id 없음).
  // 새로 배정하는 것은 링크가 인사를 마쳤고 보관소가 준비됐을 때뿐이다. 원장 열림과 권한·대화 범위는 부른 쪽(말 입구)이 먼저 본다.
  // 순서: 바이트 만들기 → 보관소 put(두 디스크와 fsync까지 끝나야 참조) → 행 넣기. 같은 메시지의 행이 다른 원문을 가리키면 방금 만든 원문을 잊는다.
  // 앞말이 든 행을 넣지 못했으면 앞말 없이 한 번 다시 한다(#store).
  // scope는 말 입구가 권한 검사를 마친 대화 범위 그대로다(033 행에 네 칸으로 남는다).
  // source는 관리자의 말이 아닐 때만 준다(front-input-jobs.ts).
  // context는 새 말에 붙일 자료를 읽는 쪽이다(front-context.ts). 이미 배정한 메시지와 지금 받을 수 없는 메시지에는 부르지 않는다.
  async submit(message: DeskSubmit): Promise<SubmitResult> {
    const existing = await inputByMessage(this.db, message.messageId);
    if (existing === null) throw new Error('front_input_jobs_malformed');
    if (existing) { this.#link?.kickInputs(); return 'accepted'; }
    if (!this.store || this.intake() !== 'open') { this.#counts.unavailable++; return 'unavailable'; }
    return this.#store(this.store, message, message.context?.length ? await gatherContext(message.context, this.log) : []);
  }

  async #store(store: FrontRawPort, message: DeskSubmit, pieces: readonly ContextPiece[]): Promise<SubmitResult> {
    let bytes: Buffer;
    let kept: readonly ContextPiece[];
    const arrivedAt = this.now();
    const usable = pieces.filter(piece => {
      if (piece.usableUntil === undefined || arrivedAt < piece.usableUntil) return true;
      this.log('front_context_skipped', { kind: piece.kind, reason: 'expired' });
      return false;
    });
    try { ({ bytes, kept } = contextBytes({ request: message.request, quoted: message.quoted }, usable, this.log, this.inputVersion)); }
    catch (error) {
      this.#counts.unavailable++;
      this.log('front_input_refused', { reason: error instanceof FrontRawBytesError ? error.reason : 'unknown' });
      return 'unavailable';
    }
    // 옮긴 말의 사본은 그 말의 만료를 넘겨 남으면 안 된다. 만료는 늘 received_at + 168시간이라(033 CHECK) 받은 때를 옮긴 말 가운데 가장 이른
    // 때로 적는다. 실제로 받은 때는 created_at에 남으므로 입력의 차례와 나이는 received_at이 아니라 created_at으로 본다.
    const receivedAt = Math.min(arrivedAt, ...kept.flatMap(piece => piece.receivedAt ?? []));
    let stored: FrontRawStored;
    try { stored = await store.put(bytes, receivedAt); }
    catch (error) {
      this.#counts.putFailed++;
      this.#counts.unavailable++;
      this.#alert('put', error);
      // 폴더·장치·공간 쪽 실패면 다음 확인까지 입력 갈래를 닫는다. 입력 하나의 꼴·시각 실패는 보관소가 준비되지 않았다는 뜻이 아니다.
      if (!(error instanceof FrontRawError && INPUT_FAULTS.has(error.reason)) && this.#ready) {
        this.#ready = false;
        this.log('front_raw_ready', { ready: false });
      }
      return 'unavailable';
    }
    let inserted: boolean;
    try {
      inserted = await insertInput(this.db, { messageId: message.messageId, scope: message.scope, actorId: message.actorId,
        sourceRef: stored.ref, sourceDigest: stored.digest, receivedAt, stopGeneration: message.stopGeneration, source: message.source,
        context: kept.flatMap(piece => piece.from ?? []),
        // 접수를 반응으로 알리는 것은 관리자의 말뿐이다. 스스로 맡긴 진단에는 반응할 말이 없다.
        ...((message.source ?? 'admin') === 'admin' ? { mark: receivedMark({ id: message.messageId, channel: message.scope.channel }, arrivedAt) } : {}) }, arrivedAt);
    } catch (error) {
      try {
        if (!kept.some(piece => piece.from?.length) || await inputByMessage(this.db, message.messageId).catch(() => null) !== undefined) throw error;
        // 앞말은 덤이라 그 출처를 적지 못해도 말은 받는다. 출처 없이는 사본을 둘 수 없으므로 옮긴 말이 든 조각을 모두 뺀다. 그래서 되풀이는 한 번뿐이다.
        // 뺀 조각의 onStored는 부르지 않는다. 다시 읽은 글이 빠졌는지를 말 입구가 그것으로 안다.
        this.log('front_context_skipped', { kind: 'history', reason: 'store', error: error instanceof Error ? error.name : 'unknown' });
        return await this.#store(store, message, pieces.filter(piece => !piece.from?.length));
      } finally {
        // 질의가 던져도 서버에서는 커밋됐거나 곧 커밋될 수 있다(커밋 응답 전에 연결이 끊김). 부른 쪽은 예외를 받아 다시 하지 않으므로 링크가 표에서 찾게 한다.
        this.#link?.kickInputs(true);
        await this.#forgetUnused(message.messageId, stored.ref);
      }
    }
    // 다른 처리가 같은 메시지를 먼저 배정했다. 그 행의 원문을 쓰고 이것은 참조가 나가지 않은 채 잊는다.
    if (!inserted) await this.forget(stored.ref);
    else for (const piece of kept) piece.onStored?.();
    this.#counts.accepted++;
    this.#link?.kickInputs();
    return 'accepted';
  }

  // 이 메시지의 행이 다른 원문을 가리킬 때만 이 원문을 잊는다. 행이 안 보이거나 읽지 못하면 이 원문의 행이 늦게 커밋될 수 있어 둔다:
  // 행이 가리키는 원문을 지우면 그 입력은 끝까지 원문 없이 남고, 행 없는 원문은 만료에 정리가 지운다.
  async #forgetUnused(messageId: string, ref: string): Promise<void> {
    const row = await inputByMessage(this.db, messageId).catch(() => null);
    if (row && row.sourceRef !== ref) await this.forget(ref);
  }

  // 취소 하나를 적는다. 접수가 닫혀도(정지 중) 받는다: 감독이 정지 중에도 받고 일을 줄이기만 한다. 링크의 인사·보관소와도 무관하다
  // (행은 지속 기록되고 링크가 인사를 마치면 싣는다). 가리키는 입력의 규칙은 cancelTarget(front-input-jobs.ts).
  // 답장으로 단 취소는 가리킨 부탁을 찾지 못했거나 그 부탁이 이미 끝났으면(이미 거둠, 배우기가 꺼졌을 때 답이 나감) none이다. 배우기를 켰을 때 답이 나간 말은 낱말에 따라 거두거나 answered다. 마지막 부탁으로 넘어가면 관리자가 고르지 않은 일을 거둔다.
  async cancel(message: DeskCancel): Promise<CancelResult> {
    const { reply, unlessAnswered } = message;
    const existing = await cancelByMessage(this.db, message.messageId);
    if (existing === null) throw new Error('front_input_cancels_malformed');
    // 같은 말이 다시 왔다. 그 말을 적은 처리가 알릴 것을 이미 정했으므로 글을 더하지 않는다.
    if (existing) return 'marked';
    const already = reply ? 'none' : 'already';
    const { result, inserted } = await this.db.transaction(async (tx): Promise<{ result: CancelResult; inserted?: true }> => {
      // Gateway는 같은 말을 다시 주지 않아, 입력 행을 기다리다 실패하면 취소가 사라진다.
      await useConnectionTimeouts(tx);
      const who = { channelId: message.channelId, actorId: message.actorId };
      const picked = reply ? reply.to === null ? null : await repliedInput(tx, { ...who, messageId: reply.to }) : undefined;
      if (picked === null) return { result: 'none' };
      const target = await cancelTarget(tx, who, this.now(), this.#forgets !== null, picked);
      if (target === null) throw new Error('front_input_jobs_malformed');
      // 보통 말로 넘긴 "아니요"는 그 자체가 입력이다. 겹쳐 뜬 봇에 같은 말이 다시 오면 마지막 부탁이 그 "아니요"이거나 그 뒤의 부탁이라, 여기서 멈추지 않으면 그것을 거둔다.
      if (this.learns && await inputByMessage(tx, message.messageId) !== undefined) return { result: 'answered' };
      if (target.kind === 'none') return { result: 'none' };
      // 앞에서 찾지 못한 이 말의 취소가 입력 행을 기다리는 사이 적혔을 수 있다.
      if (target.kind === 'cancelled') return { result: target.cancel.messageId === message.messageId ? 'marked' : already };
      const now = this.now();
      // 같은 메시지의 다른 처리나 같은 입력의 다른 취소가 먼저 적었을 수 있다.
      if (!await insertCancel(tx, { inputJobId: target.input.jobId, messageId: message.messageId }, now)) return { result: await cancelByMessage(tx, message.messageId) ? 'marked' : already };
      const { marked, learned } = await markCancelled(tx, { id: message.messageId, channel: message.channelId, learns: this.learns,
        ...(unlessAnswered ? { unlessAnswered } : {}), ...(reply ? { replied: true } : {}), ...(reply?.ignore ? { ignored: true } : {}) }, target.input, now);
      if (!marked && (unlessAnswered || reply && !(this.learns && (reply.ignore || reply.evenAnswered)))) throw new AlreadyAnswered();
      return { result: marked ? 'marked' : learned ? 'unlearned' : 'recorded', inserted: true };
    }).catch((error: unknown): { result: CancelResult; inserted?: true } => {
      if (error instanceof AlreadyAnswered) return { result: this.learns ? 'answered' : 'none' };
      throw error;
    });
    if (inserted) {
      this.#counts.cancels++;
      this.#link?.kickInputs();
    }
    return result;
  }

  // 감독이 거절했거나(refused) 보낼 수 없게 끝난(lapsed) 입력의 원문, 쓰지 않게 된 원문을 두 폴더에서 지운다.
  // 실패하면 경보만 남긴다: 원문은 자기 만료에 정리가 지운다.
  async forget(ref: string): Promise<boolean> {
    if (!this.store) return false;
    try { return await this.store.forget(ref); }
    catch (error) { this.#alert('forget', error); return false; }
  }

  // 잊은 말의 원문을 지우는 쪽(front-forget-runner.ts)이 쓸 보관소. 지우지 못하면 던지고, 파일이 원래 없던 것은 false다(forget은 둘을 가르지 않는다).
  // 준비 판정(#ready)을 보지 않는다: 사본 디스크가 빠져 준비되지 않은 동안에도 주 폴더의 원문은 지워야 하고, 폴더의 확인은 보관소가 지울 때마다 한다.
  // 보관소 설정이 없는 배치면 null이다.
  eraser(): Pick<FrontRawPort, 'forget'> | null { return this.store; }

  metrics(): string {
    return `homelab_bot_front_input_ready ${Number(this.#ready)}\n`
      + `homelab_bot_front_input_total{result="accepted"} ${this.#counts.accepted}\n`
      + `homelab_bot_front_input_total{result="unavailable"} ${this.#counts.unavailable}\n`
      + `homelab_bot_front_input_put_failed_total ${this.#counts.putFailed}\n`
      + `homelab_bot_front_input_cancels_total ${this.#counts.cancels}\n`
      + (this.store?.metrics() ?? '');
  }

  // 준비되지 않았으면 매번, 준비됐으면 정리 주기마다 정리를 돈다. 정리 결과가 준비 판정이다: 두 폴더의 표식·소유·권한·장치를 모두 확인하고
  // 끝까지 훑어 남은 일이 없거나 일부러 남긴 것뿐일 때만 준비다(같은 장치·표식 없음·여유 공간 없음은 모두 준비가 아니다). 정리는 한 번에 하나만 돈다.
  async #probe(): Promise<void> {
    if (this.#stopped || !this.store || this.#purging) return;
    if (this.#ready && this.now() - this.#lastPurgeAt < FRONT_RAW_PURGE_EVERY_MS) return;
    const store = this.store;
    this.#purging = (async () => {
      let result: FrontRawPurge | undefined;
      let busy = false;
      try { result = await store.purgeExpired(); }
      catch (error) {
        busy = error instanceof FrontRawError && error.reason === 'in_use';
        this.#alert('purge', error);
      }
      this.#retryBusy(busy);
      this.#lastPurgeAt = this.now();
      const ready = result?.complete === true || result?.usable === true;
      if (result && result.purged) this.log('front_raw_purged', { purged: result.purged });
      if (result && !result.complete) this.log('front_raw_alert', { op: 'purge', reason: 'incomplete', overdue: result.overdue, unreadable: result.unreadable });
      if (ready !== this.#ready) this.log('front_raw_ready', { ready });
      this.#ready = ready;
    })().finally(() => { this.#purging = null; });
    await this.#purging;
  }

  // 기동 뒤 첫 잠금을 잡을 때까지만 쓴다. 한 번 잡은 잠금은 close()까지 쥐므로 그 뒤의 in_use는 이 틈이 아니다.
  #retryBusy(busy: boolean): void {
    if (!busy) this.#busyLeft = 0;
    if (this.#busyLeft <= 0 || this.#stopped) { this.#endBusy(); return; }
    this.#busyLeft--;
    this.#busyTimer ??= this.timers.setInterval(() => { void this.#probe(); }, FRONT_RAW_BUSY_RETRY_MS);
  }
  #endBusy(): void {
    if (this.#busyTimer !== null) this.timers.clearInterval(this.#busyTimer);
    this.#busyTimer = null;
  }

  // 경보는 기존 길(구조화 기록 + 지표)로만 낸다. 사유·단계·폴더 역할·errno 이름만 싣고 원문·참조·digest는 싣지 않는다.
  #alert(op: string, error: unknown): void {
    if (error instanceof FrontRawError) {
      this.log('front_raw_alert', { op, reason: error.reason, stage: error.stage, ...(error.dir ? { dir: error.dir } : {}), ...(error.code ? { code: error.code } : {}) });
    } else this.log('front_raw_alert', { op, reason: 'unknown', error: error instanceof Error ? error.name : 'unknown' });
  }
}
