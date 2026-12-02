import { readFile } from 'node:fs/promises';
import pg from 'pg';

export interface QueryResult<T> { rows: T[] }
// discard: 기한이 지나면 봇 쪽에서도 그 DB 연결을 버린다(서버가 세션을 끝내 쥔 잠금을 놓게). 서버 응답이 봇에 늦게 오는 동안에도
// 잠금 보유 시간이 기한을 넘지 않게 하는 쪽(원장 표 잠금을 쥐는 링크 트랜잭션)만 켠다. now는 단조 시계여야 타이머와 어긋나지 않는다.
export interface TransactionDeadline { expiresAt: number; now: () => number; discard?: boolean }
export function remaining(deadline: TransactionDeadline): number {
  const ms = Math.floor(deadline.expiresAt - deadline.now());
  if (ms <= 0) throw new Error('inbox_deadline');
  return ms;
}
export interface Database {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  transaction<T>(fn: (tx: Database) => Promise<T>, deadline?: TransactionDeadline): Promise<T>;
}
export class Postgres implements Database {
  constructor(private readonly pool: pg.Pool) {}
  async query<T>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
    return await this.pool.query(sql, params) as unknown as QueryResult<T>;
  }
  async transaction<T>(fn: (tx: Database) => Promise<T>, deadline?: TransactionDeadline): Promise<T> {
    const client = await this.pool.connect();
    // transaction_timeout은 세션을 끊는다(FATAL). 대여 중인 클라이언트의 error를 듣는 쪽이 없으면 uncaught로 프로세스가 죽는다.
    // 끊긴 클라이언트는 release 때 풀이 버리므로 여기서는 받아 두기만 한다.
    const sessionLost = () => {};
    client.on('error', sessionLost);
    let discarded = false;
    let discardTimer: ReturnType<typeof setTimeout> | undefined;
    const budget = async () => {
      if (deadline) {
        await client.query(`SET LOCAL statement_timeout = '${Math.min(1500, remaining(deadline))}ms'`);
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
        discardTimer = setTimeout(() => { discarded = true; client.release(new Error('transaction_deadline')); }, remaining(deadline));
      }
      await client.query("SET LOCAL statement_timeout = '1500ms'");
      await client.query("SET LOCAL lock_timeout = '1000ms'");
      const value = await fn(tx);
      await budget();
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      clearTimeout(discardTimer);
      client.removeListener('error', sessionLost);
      if (!discarded) client.release();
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
  '030_change_branch_trace.sql', '031_front_stop_ledger.sql', '032_front_link_jobs.sql']);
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
