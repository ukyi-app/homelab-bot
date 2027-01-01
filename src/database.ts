import { readFile } from 'node:fs/promises';
import pg from 'pg';

export interface QueryResult<T> { rows: T[] }
// discard: 기한이 지나면 봇 쪽에서도 그 DB 연결을 버린다(서버가 세션을 끝내 쥔 잠금을 놓게). 서버 응답이 봇에 늦게 오는 동안에도
// 잠금 보유 시간이 기한을 넘지 않게 하는 쪽(원장 표 잠금을 쥐는 트랜잭션)만 켠다. now는 단조 시계여야 타이머와 어긋나지 않는다.
// commitIf: COMMIT을 내기 바로 앞, 마지막 DB 왕복이 끝난 뒤의 동기 구간에서 부른다. 거짓이면 COMMIT 대신 되돌리고 CommitWithdrawn을
// 던진다. 트랜잭션 안의 마지막 확인과 COMMIT 사이에도 기한 설정(SET LOCAL)의 응답을 기다리므로, 그 사이 사라질 수 있는 근거는 여기서 본다.
export interface TransactionDeadline { expiresAt: number; now: () => number; discard?: boolean; commitIf?: () => boolean }
// 기한 때문에 끝난 실패: 기한이 지나 질의를 멈췄거나, 버림 타이머가 연결을 버려 기다리던 질의가 실패했다. 부른 쪽은 이것으로 기한 만료와
// 진짜 DB 실패를 가른다. 버린 연결에서 나는 오류(소켓 끊김 등)는 겉으로 보통 DB 오류와 같아 이 표시 없이는 가를 수 없다.
// 메시지는 기한 확인을 메시지로 보는 쪽(inbox_deadline)과 같게 둔다.
export class DeadlineExceeded extends Error {
  constructor() { super('inbox_deadline'); }
}
// 버리는 연결이 닫히기를 기다리는 상한. 이 동안 풀의 한 자리를 쥐므로, 수신 처리의 마감(contracts.ts의 inboxTimeoutMs)과 봇 종료의 풀 닫기 상한(main.ts)보다 짧아야
// 닫힘이 오지 않는 연결 때문에 다음 일이나 종료가 실패하지 않는다. 산 서버의 닫힘은 몇 ms면 온다.
export const DISCARD_CLOSE_MS = 500;
export class CommitWithdrawn extends Error {
  constructor() { super('commit_withdrawn'); }
}
export function remaining(deadline: TransactionDeadline): number {
  const ms = Math.floor(deadline.expiresAt - deadline.now());
  if (ms <= 0) throw new DeadlineExceeded();
  return ms;
}
// transaction()이 잠금 하나를 기다리는 시한과 문장 하나의 시한.
export const LOCK_WAIT_MS = 1_000;
const STATEMENT_MS = 1_500;
export interface Database {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  transaction<T>(fn: (tx: Database) => Promise<T>, deadline?: TransactionDeadline): Promise<T>;
}
// transaction()의 짧은 잠금·문장 시한을 그 트랜잭션에서만 연결의 기본값으로 되돌린다. 기본값은 풀 설정(config.ts의 databasePoolConfig)과 서버가 정하고
// 트랜잭션 밖의 query도 그 값으로 돈다. 실패하면 다시 할 쪽이 없어 잠금을 오래 기다려서라도 적어야 하는 쓰기만 첫 문장으로 부른다.
// 함정: deadline을 준 트랜잭션은 문장마다 문장 시한을 다시 걸어 이 값이 남지 않는다.
export async function useConnectionTimeouts(tx: Pick<Database, 'query'>): Promise<void> {
  await tx.query('SET LOCAL statement_timeout TO DEFAULT');
  await tx.query('SET LOCAL lock_timeout TO DEFAULT');
}
// lock(LOCK TABLE 문장)만 waitMs까지 기다리게 하고, 그 뒤의 문장은 transaction()의 시한으로 돈다. 문장 시한은 잠금을 기다리는 시간도 세므로
// 함께 늘린다. 서버는 문장을 시작할 때의 값으로 문장 시한을 걸고 도중에 바꿔도 그 문장에는 듣지 않는다. 그래서 늘리기는 잠금보다 앞선 문장이고,
// 되돌리기는 잠금과 한 문장(DO)이다: 따로 보내면 되돌리는 문장이 잠금을 쥔 채 늘린 시한으로 돈다.
// DO는 매개변수를 받지 않아 lock이 SQL에 그대로 들어간다. 코드에 적힌 글만 넘긴다. deadline을 준 트랜잭션에는 쓰지 않는다(위와 같은 함정).
export async function withLockWait(tx: Pick<Database, 'query'>, waitMs: number, lock: string): Promise<void> {
  const limits = (lockMs: number, statementMs: number) =>
    `set_config('lock_timeout', '${lockMs}ms', true), set_config('statement_timeout', '${statementMs}ms', true)`;
  await tx.query(`SELECT ${limits(waitMs, waitMs + STATEMENT_MS)}`);
  await tx.query(`DO $$ BEGIN ${lock}; PERFORM ${limits(LOCK_WAIT_MS, STATEMENT_MS)}; END $$`);
}
// 서버 세션이 닫힌 뒤에 풀의 자리를 비운다. pg-pool의 release(오류)는 닫힘을 기다리지 않고 자리를 비워, 바로 온 대여가 새 연결을 열면
// 서버의 접속이 잠깐 풀 크기를 넘는다. onError는 부른 쪽이 걸어 둔 error 리스너다. 닫는 중의 오류도 듣는 쪽이 없으면 프로세스가 죽으므로
// 풀이 자기 리스너를 거는 release 바로 앞에서야 뗀다.
function closeThenRelease(client: pg.PoolClient, onError: () => void): void {
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    client.removeListener('error', onError);
    client.release(new Error('transaction_deadline'));
  };
  const timer = setTimeout(() => {
    release();
    // 풀은 소켓이 닫혀야 줄 선 대여를 깨우고 pool.end()를 끝낸다. 닫힘이 오지 않은 소켓은 여기서 끊어 그 신호를 낸다.
    client.connection.stream.destroy();
  }, DISCARD_CLOSE_MS);
  // 이미 끊긴 연결이면 콜백이 이 호출 안에서 바로 온다.
  client.end(release);
}
export class Postgres implements Database {
  constructor(private readonly pool: pg.Pool) {}
  async query<T>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
    return await this.pool.query(sql, params) as unknown as QueryResult<T>;
  }
  async transaction<T>(fn: (tx: Database) => Promise<T>, deadline?: TransactionDeadline): Promise<T> {
    const client = await this.pool.connect();
    // 버림 기한은 빌린 직후, 첫 SQL(BEGIN)을 보내기 전에 건다. BEGIN의 응답부터 늦게 오면 그 뒤에 건 타이머는 끝내 걸리지 않아,
    // 기한이 지나도 연결이 풀로 돌아가지 않고 같은 풀의 다른 일이 빌릴 칸을 잃는다. 빌리는 사이 기한이 다 갔으면 아무것도 보내지 않고 돌려준다.
    const discardIn = deadline?.discard ? Math.floor(deadline.expiresAt - deadline.now()) : null;
    if (discardIn !== null && discardIn <= 0) {
      client.release();
      throw new DeadlineExceeded();
    }
    // transaction_timeout은 세션을 끊는다(FATAL). 대여 중인 클라이언트의 error를 듣는 쪽이 없으면 uncaught로 프로세스가 죽는다.
    // 여기서는 끊긴 것을 적어 두기만 하고, 연결은 아래 release에서 버린다.
    let lostSession = false, failed = false;
    const sessionLost = () => { lostSession = true; };
    client.on('error', sessionLost);
    let discarded = false;
    const discardTimer = discardIn === null ? undefined
      : setTimeout(() => { discarded = true; client.release(new Error('transaction_deadline')); }, discardIn);
    const budget = async () => {
      if (deadline) {
        await client.query(`SET LOCAL statement_timeout = '${Math.min(STATEMENT_MS, remaining(deadline))}ms'`);
        remaining(deadline);
      }
    };
    const tx: Database = {
      query: async <R>(sql: string, params: unknown[] = []) => {
        await budget();
        const result = await client.query(sql, params) as unknown as QueryResult<R>;
        if (deadline) remaining(deadline);
        return result;
      },
      transaction: () => { throw new Error('nested_transaction'); },
    };
    try {
      await client.query('BEGIN');
      // PostgreSQL 18 (platform contract) also bounds COMMIT and time between statements.
      if (deadline) await client.query(`SET LOCAL transaction_timeout = '${remaining(deadline)}ms'`);
      if (deadline?.discard) {
        // transaction_timeout은 서버가 문장을 끝내고 봇의 다음 명령을 기다리는 동안(idle in transaction)에도 센다. 같은 값을 idle 시한에도
        // 두어 서버 판이 transaction_timeout을 모를 때도 잠금을 놓게 한다. 봇 쪽 타이머는 그 연결을 버려(release(오류) = 풀에서 빼고 끊음)
        // 기다리던 질의를 실패시킨다.
        await client.query(`SET LOCAL idle_in_transaction_session_timeout = '${remaining(deadline)}ms'`);
      }
      await client.query(`SET LOCAL statement_timeout = '${STATEMENT_MS}ms'`);
      await client.query(`SET LOCAL lock_timeout = '${LOCK_WAIT_MS}ms'`);
      const value = await fn(tx);
      await budget();
      if (deadline?.commitIf && !deadline.commitIf()) throw new CommitWithdrawn();
      await client.query('COMMIT');
      return value;
    } catch (error) {
      // 버렸는지는 ROLLBACK을 기다리기 전에 본다: 기한 전의 진짜 실패 뒤 ROLLBACK을 기다리는 사이 버림 타이머가 끝나도 그 실패는 그대로 던진다.
      const lost = discarded;
      failed = true;
      await client.query('ROLLBACK').catch(() => {});
      throw lost ? new DeadlineExceeded() : error;
    } finally {
      clearTimeout(discardTimer);
      // statement_timeout과 transaction_timeout이 함께 울리면 PostgreSQL은 앞의 것만 오류로 내고 뒤의 표시를 세션에 남긴다. ROLLBACK은 이 표시를
      // 지우지 않아, 같은 연결의 다음 기한 트랜잭션이 자기 기한 전에 끊길 수 있다. 봇에서는 남았는지 볼 수 없어 실패하면 늘 버린다.
      // 닫힘은 기다리지 않는다: 부른 쪽은 원래 오류를 바로 받는다.
      if (!discarded && deadline && (failed || lostSession)) closeThenRelease(client, sessionLost);
      else {
        client.removeListener('error', sessionLost);
        if (!discarded) client.release();
      }
    }
  }
}
// 파일마다 자기 버전을 같은 transaction 안에서 schema_migrations에 남긴다. 새 파일은 이 목록에도 더한다
// (시험이 디렉터리와 대조한다).
export const MIGRATIONS = Object.freeze(['001_foundation.sql', '002_denial_revision.sql', '003_recovery_controls.sql',
  '004_delivery_services.sql', '005_delivery_order.sql', '006_alert_services.sql', '007_execution_boundaries.sql',
  '008_pr_review.sql', '009_codex_bridge.sql', '010_memory_briefing.sql', '011_reconcile_backoff.sql',
  '012_deletion_ledger_generation.sql', '013_task_lane.sql', '015_task_wait_reason.sql', '016_external_task_links.sql',
  '017_change_pr.sql', '018_change_runtime.sql', '019_raw_input_retention.sql', '020_raw_text_retention.sql', '021_proposals.sql',
  '022_model_pause.sql', '023_review_request.sql', '024_question_options.sql', '025_change_guidance.sql',
  '026_change_self_fix.sql', '027_change_amendment.sql', '028_model_accounts.sql', '029_outbound_digest.sql',
  '030_change_branch_trace.sql', '031_front_stop_ledger.sql', '032_front_link_jobs.sql',
  '033_front_input_jobs.sql', '034_front_output_jobs.sql', '035_front_input_context.sql',
  '036_alert_diagnosis.sql', '037_front_publications.sql', '038_front_approval.sql',
  '039_front_reviews.sql', '040_shown_digest.sql', '041_front_input_forgets.sql', '042_front_buttons.sql']);
export const migrationVersion = (file: string) => Number.parseInt(file.slice(0, 3), 10);
export async function appliedMigrations(db: Database): Promise<Set<number>> {
  const table = (await db.query<{ name: string | null }>("SELECT to_regclass('schema_migrations')::text AS name")).rows[0];
  if (!table?.name) return new Set();
  return new Set((await db.query<{ version: number }>('SELECT version FROM schema_migrations')).rows.map(r => Number(r.version)));
}
// 차트의 마이그레이션 Job은 매 sync마다 돈다(D-22). 적용된 버전은 건너뛴다. 006처럼 데이터를 바꾸는 파일이
// 다시 돌면 그 순간 대기 중인 전달을 막는다(위험 5). 반환값은 이번에 적용한 버전이다.
export async function migrate(db: Database): Promise<number[]> {
  const applied = await appliedMigrations(db);
  const ran: number[] = [];
  for (const file of MIGRATIONS) {
    const version = migrationVersion(file);
    if (applied.has(version)) continue;
    await db.query(await readFile(new URL(`../../migrations/${file}`, import.meta.url), 'utf8'));
    ran.push(version);
  }
  return ran;
}
