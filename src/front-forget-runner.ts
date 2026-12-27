// 잊은 말(front-forgets.ts)의 원문을 두 폴더에서 지우고 삭제 원장에 적는다. 셋(원장, 지우기, 감독의 답)이 모두 찬 부탁은 끝을 한 번 알린다.
// 모든 단계는 두 번 해도 같다. 실패한 단계는 행의 빈 칸으로 남고, 다음 박자나 다시 뜬 봇이 그 칸부터 이어 한다.
// 지우는 대상은 잊기 행과 원장에 적힌 참조뿐이고 폴더를 훑지 않는다. 경로는 원문 보관소(front-raw-store.ts)가 참조로 만든다.
// 이 모듈에는 타이머가 없다. 조립하는 쪽이 뜰 때 reapply를, FORGET_TICK_MS마다 tick을 부르고, 원장과 보관소를 닫기 전에 도는 tick을 기다린다.
import type { Clock } from './contracts.js';
import type { Database } from './database.js';
import { LedgerError } from './deletion-ledger.js';
import type { DeletionLedger } from './deletion-ledger.js';
import { announceForget, countErasures, markErasure, pendingErasures, unannouncedForgets } from './front-forgets.js';
import type { Erasure } from './front-forgets.js';
import { FRONT_RAW_REF, FrontRawError, frontRawExpiresAt } from './front-raw-store.js';
import type { FrontRawStore } from './front-raw-store.js';
import type { Log } from './log.js';

// 다시 하는 간격. 잊은 말은 적은 순간부터 나가지 않아 서두를 까닭이 없고, 실패는 대개 디스크나 원장이라 사람이 고칠 때까지 이어진다.
// 접수대가 준비되지 않은 보관소를 다시 보는 간격(FRONT_RAW_PROBE_EVERY_MS)과 같은 1분이다.
export const FORGET_TICK_MS = 60_000;
// 한 박자에 볼 행의 수. 행마다 원장 전체를 다시 읽고 디스크 셋의 fsync를 기다리며, 보관소는 한 줄로 돌아 그동안 새 말의 저장이 뒤에 선다.
// 대개 부탁 하나의 행(고른 말과 그 사본)은 한 박자에 끝난다.
export const FORGET_BATCH = 20;

export interface ForgetPorts {
  readonly db: Pick<Database, 'query' | 'transaction'>;
  readonly now: Clock;
  readonly log: Log;
  // 접수대의 eraser. 지우지 못하면 던지고, 파일이 원래 없던 것은 성공이다. 보관소가 없으면 null이고 행은 열린 채 남는다.
  readonly raw: () => Pick<FrontRawStore, 'forget'> | null;
  // 옛 기억과 함께 쓰는 원장(memory.ts). 옛 기억 코드는 기억 표에 없는 ID를 만나면 아무것도 바꾸지 않는다.
  readonly ledger: Pick<DeletionLedger, 'append' | 'has' | 'entries'>;
  // 부탁 하나의 행이 모두 끝난 트랜잭션에서 부른다. 던지면 그 트랜잭션이 되돌아가고 다음 박자에 다시 부른다.
  // 함정: 되돌릴 수 없는 일(Discord 쓰기)을 여기서 바로 하면 다시 부를 때 두 번 나간다. tx로 발송함에 넣는다.
  readonly finished: (tx: Database, requestMessageId: string) => Promise<void>;
}
// done은 이번에 지우기와 원장이 모두 끝난 행, left는 둘 가운데 하나라도 남은 행의 수다. 감독의 답만 기다리는 행은 세지 않는다.
export interface ForgetTick { done: number; left: number }
// applied는 이번에 실제로 지운 파일이 있던 항목, left는 지우지 못해 tick이 다시 할 항목의 수다.
export interface ForgetReapply { applied: number; left: number }

type Step = 'ledger' | 'raw' | 'finish' | 'reapply';
class RawUnavailable extends Error {}
const reasonOf = (error: unknown): string => error instanceof LedgerError || error instanceof FrontRawError ? error.reason
  : error instanceof RawUnavailable ? 'unavailable' : error instanceof Error ? error.name : 'unknown';

export class FrontForgetRunner {
  // 다음 박자가 이어 볼 자리. 늘 처음부터 보면 지우지 못하는 행이 FORGET_BATCH개만 되어도 뒤의 행이 차례를 얻지 못한다.
  #after: Erasure | null = null;
  #running: Promise<ForgetTick> | null = null;
  // 원장에는 있는데 아직 지우지 못한 참조. DB를 되돌려 행이 없으면 다시 할 근거가 이것뿐이다.
  readonly #unapplied = new Set<string>();
  #failures = new Map<string, number>();

  constructor(private readonly ports: ForgetPorts) {}

  // 겹쳐 부르면 도는 것을 함께 기다린다. DB를 읽지 못하면 던지고, 한 행이나 한 부탁의 실패는 던지지 않고 남긴다.
  tick(): Promise<ForgetTick> {
    return this.#running ??= this.#round().finally(() => { this.#running = null; });
  }

  // 원장에 적힌 원문을 다시 지운다. 받은 지 7일이 지난 것은 보관소의 정리가 지우므로 보지 않는다. 옛 기억의 항목은 참조의 꼴이 아니라 고르지 않는다.
  // 원장을 읽지 못하면 던진다. 그때는 무엇을 지울지 모르므로 부르는 쪽이 다시 불러야 한다.
  async reapply(): Promise<ForgetReapply> {
    const now = this.ports.now();
    for (const entry of await this.ports.ledger.entries()) {
      if (FRONT_RAW_REF.test(entry.memoryId) && frontRawExpiresAt(entry.createdAt) > now) this.#unapplied.add(entry.memoryId);
    }
    const applied = await this.#applyLedger();
    this.#report();
    return { applied, left: this.#unapplied.size };
  }

  async #round(): Promise<ForgetTick> {
    const { db } = this.ports;
    await this.#applyLedger();
    const rows = await pendingErasures(db, this.#after, FORGET_BATCH);
    this.#after = rows.length === FORGET_BATCH ? rows.at(-1)! : null;
    let done = 0;
    for (const row of rows) if (await this.#erase(row)) done++;
    // 감독의 답은 링크가 따로 적으므로, 이번에 지운 것이 없어도 끝난 부탁이 있을 수 있다.
    for (const id of await unannouncedForgets(db)) await this.#step('finish', () => announceForget(db, id, this.ports.now(), this.ports.finished));
    const left = await countErasures(db);
    this.#report();
    if (done) this.ports.log('front_forget_erased', { done, left });
    return { done, left };
  }

  // 원장이 먼저다: 지운 뒤 적기 전에 DB가 되돌아가면 다시 지울 근거가 없다. 그래도 원장의 실패가 지우기를 막지는 않는다.
  async #erase(row: Erasure): Promise<boolean> {
    const { db, ledger, now } = this.ports;
    const recorded = row.recorded || await this.#step('ledger', async () => {
      // 앞의 append가 답을 잃었거나 행에 적기 전에 봇이 죽었으면 항목이 이미 있다. has는 그 항목의 내구성까지 확인한다.
      if (!await ledger.has(row.sourceRef, row.receivedAt)) await ledger.append({ memoryId: row.sourceRef, createdAt: row.receivedAt, deletedAt: row.forgottenAt });
      await markErasure(db, row.jobId, 'ledger_recorded_at', now());
    });
    const removed = row.removed || await this.#step('raw', async () => {
      await this.#remove(row.sourceRef);
      await markErasure(db, row.jobId, 'raw_removed_at', now());
    });
    return recorded && removed;
  }

  async #applyLedger(): Promise<number> {
    let applied = 0;
    for (const ref of [...this.#unapplied]) {
      await this.#step('reapply', async () => {
        if (await this.#remove(ref)) applied++;
        this.#unapplied.delete(ref);
      });
    }
    return applied;
  }

  async #remove(ref: string): Promise<boolean> {
    const raw = this.ports.raw();
    if (!raw) throw new RawUnavailable();
    return raw.forget(ref);
  }

  async #step(step: Step, run: () => Promise<unknown>): Promise<boolean> {
    try { await run(); return true; } catch (error) {
      const key = `${step}:${reasonOf(error)}`;
      this.#failures.set(key, (this.#failures.get(key) ?? 0) + 1);
      return false;
    }
  }

  // 디스크 하나가 빠지면 모든 행이 같은 까닭으로 실패하므로 까닭마다 수만 한 줄로 남긴다. 참조와 글 ID는 싣지 않는다.
  #report(): void {
    if (!this.#failures.size) return;
    this.ports.log('front_forget_failed', { failures: Object.fromEntries(this.#failures) });
    this.#failures = new Map();
  }
}
