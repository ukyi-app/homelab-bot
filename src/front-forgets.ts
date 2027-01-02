// "잊어 줘"의 기록(migrations/041_front_input_forgets.sql): 잊을 말 찾기, 그 말과 사본이 든 말을 함께 적기, 감독에 알릴 행 읽기.
// 적는 순간부터 그 말은 나가지 않는다(front-input-jobs.ts의 withdrawnSql). 감독에는 링크(olive-link-input.ts)가 source_forgotten으로 알린다.
// 원문 파일을 지우고 끝을 알리는 것은 front-forget-runner.ts가 하고, 여기에는 그 차례가 쓰는 행 읽기와 적기만 있다.
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import type { Database, TransactionDeadline } from './database.js';
import { forgottenSql, inputById, inputByMessage } from './front-input-jobs.js';
import type { ForgetOutcome, InputJob } from './front-input-jobs.js';
import { digestOf } from './olive-control-canonical.js';
import { ERASE_ASK_KEY } from './store.js';

type Db = Pick<Database, 'query'>;

export interface ForgetJob {
  jobId: string;
  inputJobId: string;
  // 잊을 원문의 참조. 입력 행(033)의 값이다.
  sourceRef: string;
  requestMessageId: string;
  // asked는 관리자가 고른 말, copy는 그 사본이 들어 함께 잊는 말이다.
  cause: 'asked' | 'copy';
  requestDigest: string;
  state: 'open' | 'confirmed';
  outcome: ForgetOutcome | null;
  lastExpiresAt: number | null;
  createdAt: number;
}

// 효과 본문. 재전달은 같은 본문이라 같은 request_digest다. 참조 하나만 싣는다.
export const forgetBody = (job: Pick<ForgetJob, 'jobId' | 'sourceRef'>): Record<string, unknown> => ({ job_id: job.jobId, source_ref: job.sourceRef });

const at = z.string().regex(/^(0|[1-9][0-9]{0,15})$/).transform(Number).pipe(z.number().int());
const Row = z.object({
  jobId: z.uuidv4(), inputJobId: z.uuidv4(), sourceRef: z.string().startsWith('front-raw/'), requestMessageId: z.string().min(1), cause: z.enum(['asked', 'copy']),
  requestDigest: z.string().regex(/^[0-9a-f]{64}$/), state: z.enum(['open', 'confirmed']), outcome: z.enum(['recorded', 'not_queued']).nullable(),
  lastExpiresAt: at.nullable(), createdAt: at,
}).refine(row => (row.outcome === null) === (row.state === 'open'));

// 감독의 답을 아직 확정하지 않은 잊기. 만든 차례대로다. 꼴이 틀린 행은 빼고 그 작업의 ID를 unreadable로 알린다: 한 줄 때문에 다른 잊기가 멈추지 않는다.
// 빠진 행의 말도 거둔 것이다. 거둠은 행이 있는지로만 정한다(withdrawnSql).
export async function openForgets(db: Db, unreadable: (jobId: string) => void = () => {}): Promise<ForgetJob[]> {
  const rows = (await db.query<{ jobId: string }>('SELECT f.job_id AS "jobId", f.input_job_id AS "inputJobId", i.source_ref AS "sourceRef", f.request_message_id AS "requestMessageId", f.cause,'
    + ' f.request_digest AS "requestDigest", f.state, f.outcome, f.last_expires_at::text AS "lastExpiresAt", f.created_at::text AS "createdAt"'
    + " FROM front_input_forgets f JOIN front_input_jobs i ON i.job_id = f.input_job_id WHERE f.state = 'open' ORDER BY f.created_at, f.job_id")).rows;
  return rows.flatMap(row => {
    const parsed = Row.safeParse(row);
    if (parsed.success) return [parsed.data];
    unreadable(row.jobId);
    return [];
  });
}

// none: 이 대화에 그 사람의 그런 말이 없다. ours: 봇이 쓴 글이다(답, 안내, 경보).
export type ForgetTarget = { kind: 'none' } | { kind: 'ours' } | { kind: 'input'; input: InputJob };
// 답장이 가리킨 글로 잊을 말을 찾는다. 관리자가 직접 쓴 말만 고른다: 답 글에서 그 답을 부른 말로 넘어가면, 관리자가 가리키지 않은 말이 되돌릴 수 없게 지워진다.
// 함정: 경보 진단의 입력은 message_id가 봇이 올린 경보 글이고 actor_id가 관리자다(alert-diagnosis.ts). source로 가른다.
// 같은 대화(channel_id)와 같은 사람의 말만 찾는다. 꼴이 틀린 행이면 던진다.
// 이미 잊었거나 기한이 지난 말도 input이다. 적을 것이 남았는지는 recordForget이 정한다.
export async function forgetTarget(db: Db, who: { channelId: string; actorId: string; messageId: string }): Promise<ForgetTarget> {
  const input = await inputByMessage(db, who.messageId);
  if (input === null) throw new Error('front_input_jobs_malformed');
  if (!input) {
    const ours = (await db.query('SELECT 1 WHERE EXISTS (SELECT 1 FROM front_reply_pages WHERE external_id = $1) OR EXISTS (SELECT 1 FROM outbox WHERE external_id = $1)', [who.messageId])).rows.length > 0;
    return { kind: ours ? 'ours' : 'none' };
  }
  if (input.channelId !== who.channelId || input.actorId !== who.actorId) return { kind: 'none' };
  return input.source === 'admin' ? { kind: 'input', input } : { kind: 'ours' };
}

// 답장으로 단 "취소"가 거둘 입력의 작업 ID. 대상의 판정은 forgetTarget이고, 잊기와 달리 봇의 글이면 그 글이 답한 말로 넘어간다: 진단을 멈추려는 관리자는
// 바로 앞에 보이는 시작 알림에 답장한다. 취소는 일을 멈출 뿐이라 가리킨 글과 거두는 말이 달라도 잃는 말이 없다.
// erases는 지우기 확인(FRONT_ERASE_ASK)을 켰는가다. 확인 글은 지울 말에 답장으로 달려 있어도 그 말의 답이 아니므로 넘어가지 않는다: 지우기를 그만두려는 "취소"가 그 말의 일을 멈춘다.
// 경보 글은 그 경보가 맡긴 진단이다. 찾지 못했거나 하나로 정해지지 않으면 null이다. 대화와 사람은 cancelTarget이 입력 행을 잠그며 본다.
export async function repliedInput(db: Db, who: { channelId: string; actorId: string; messageId: string }, erases = false): Promise<string | null> {
  const target = await forgetTarget(db, who);
  if (target.kind === 'input') return target.input.jobId;
  if (target.kind === 'none') return null;
  const rows = (await db.query<{ job_id: string }>('SELECT job_id FROM front_input_jobs WHERE message_id = $1'
    + ' UNION SELECT o.input_job_id FROM front_reply_pages p JOIN front_output_jobs o ON o.job_id = p.job_id WHERE p.external_id = $1'
    + " UNION SELECT i.job_id FROM outbox b JOIN front_input_jobs i ON i.message_id = b.payload->>'replyTo' WHERE b.external_id = $1" + (erases ? ' AND NOT starts_with(b.idempotency_key, $2)' : ''),
  [who.messageId, ...(erases ? [ERASE_ASK_KEY] : [])])).rows;
  return rows.length === 1 ? rows[0]!.job_id : null;
}

interface Reached { inputJobId: string; sourceRef: string; cause: ForgetJob['cause'] }
interface Marked extends Reached { requestMessageId: string }
// 여러 줄을 한 문장으로 넣는다. 이미 적힌 말은 건너뛴다. 넣은 줄의 까닭을 돌려준다.
async function mark(db: Db, inputs: readonly Marked[], now: number): Promise<ForgetJob['cause'][]> {
  const jobs = inputs.map(input => ({ ...input, jobId: randomUUID() }));
  return (await db.query<{ cause: ForgetJob['cause'] }>('INSERT INTO front_input_forgets(job_id,input_job_id,request_message_id,cause,request_digest,state,created_at)'
    + " SELECT job_id, input_job_id, request_message_id, cause, request_digest, 'open', $1 FROM unnest($2::text[],$3::text[],$4::text[],$5::text[],$6::text[]) AS v(job_id,input_job_id,request_message_id,cause,request_digest)"
    + ' ON CONFLICT (input_job_id) DO NOTHING RETURNING cause',
  [now, jobs.map(job => job.jobId), jobs.map(job => job.inputJobId), jobs.map(job => job.requestMessageId), jobs.map(job => job.cause), jobs.map(job => digestOf(forgetBody(job)))])).rows.map(row => row.cause);
}

// recorded: 새로 적었다. already: 고른 말을 이미 잊었고 새로 적을 말이 없다.
// inputJobIds는 이번에 적은 입력이다. 읽은 뒤 inheritForget이 먼저 적은 말도 든다: 보여 준 것보다 늘었는지를 보는 쪽에는 많은 편이 안전하다.
export interface ForgetWritten { kind: 'recorded' | 'already'; copies: number; inputJobIds: readonly string[] }

// recordForget이 사본 표를 잠그거나 그 잠금을 기다리는 가장 긴 시간. 넘기면 서버가 트랜잭션을 끊고 아무것도 적히지 않는다.
// 그동안 앞말을 붙인 새 입력의 저장(insertInput)이 기다린다. 연결의 문장 시한(config.ts의 databasePoolConfig)보다 짧아야 기다리던 저장이 실패하지 않는다.
export const FORGET_HOLD_MS = 2_000;

// 고른 말과 그 사본이 든 말. 잊은 말도 들고 marked로 가른다. 만든 차례대로다.
export async function reachedInputs(db: Db, inputJobId: string): Promise<(Reached & { marked: boolean })[]> {
  return (await db.query<Reached & { marked: boolean }>('WITH RECURSIVE reached(job_id, cause) AS (SELECT $1::text, \'asked\' UNION'
    + " SELECT c.input_job_id, 'copy' FROM reached r JOIN front_input_context c ON c.from_input_job_id = r.job_id WHERE r.cause = 'asked' OR c.with_reply)"
    + ' SELECT i.job_id AS "inputJobId", i.source_ref AS "sourceRef", r.cause, f.job_id IS NOT NULL AS marked FROM reached r JOIN front_input_jobs i ON i.job_id = r.job_id'
    + ' LEFT JOIN front_input_forgets f ON f.input_job_id = i.job_id ORDER BY i.created_at, i.job_id',
  [inputJobId])).rows;
}

// 고른 말과 그 사본이 든 말을 한 트랜잭션에 적는다. 이미 적힌 말은 세기만 하므로 두 번 불러도 한 벌이다.
// 사본은 앞말의 기록(035)으로 찾는다. 고른 말을 붙인 입력은 모두 넣고, 거기서부터는 답까지 붙인(with_reply) 입력만 따라간다: 답에는 앞말의 내용이
// 옮겨 있을 수 있지만, 말만 붙인 자리에는 그 말만 있다.
// 사본 표를 먼저 잠가 사본을 붙이는 저장이 이 기록의 앞이나 뒤 한쪽에만 선다. 앞이면 여기서 찾고, 뒤면 처음 싣기 전에 inheritForget이 찾는다. 잊기끼리도 한 줄로 선다.
// 닿는 말은 만료를 보지 않고 적는다. 원문이 이미 없어도 그 글은 Discord에 남아 있고, 잊은 말인지는 행으로만 안다.
// told는 적은 것과 함께 커밋할 답을 넣는 쪽이다. 적은 뒤 따로 넣으면 그사이 죽었을 때 답 없이 잊고, 끝 알림이 이 답보다 먼저 나갈 수 있다. copies는 새로 적은 줄 가운데 사본의 수다.
// deadline은 부른 쪽의 더 이른 시한이다(버튼 누름의 응답 기한). FORGET_HOLD_MS보다 늦춰 주지는 않는다.
// 함정: 바깥 트랜잭션 안에서 부르면 시한이 걸리지 않고 잠금이 그 트랜잭션의 끝까지 남는다.
export async function recordForget(db: Pick<Database, 'transaction'>, spec: { inputJobId: string; requestMessageId: string }, now: number,
  told?: (tx: Database, written: ForgetWritten) => Promise<void>, deadline?: TransactionDeadline): Promise<{ recorded: number; already: number }> {
  const hold = performance.now() + FORGET_HOLD_MS;
  return db.transaction(async tx => {
    // 다음 문장이 잠금을 얻은 뒤의 모습을 읽는다. 앞에 다른 문장을 두지 않는다.
    await tx.query('LOCK TABLE front_input_context IN SHARE ROW EXCLUSIVE MODE');
    // created_at 차례로 넣는다. inheritForget이 같은 말을 먼저 넣고 있으면 그 커밋을 기다린다.
    const found = await reachedInputs(tx, spec.inputJobId);
    if (!found.length) throw new Error('forget_input_missing');
    const fresh = found.filter(row => !row.marked);
    const causes = await mark(tx, fresh.map(row => ({ ...row, requestMessageId: spec.requestMessageId })), now);
    const recorded = causes.length;
    // 사본으로 먼저 적힌 말을 직접 고르면 올린다. copy로 두면 inheritForget이 그 말만 붙인 늦은 사본을 잊은 것으로 보지 않는다.
    await tx.query("UPDATE front_input_forgets SET cause = 'asked' WHERE input_job_id = $1 AND cause = 'copy'", [spec.inputJobId]);
    await told?.(tx, { kind: recorded ? 'recorded' : 'already', copies: causes.filter(cause => cause === 'copy').length, inputJobIds: fresh.map(row => row.inputJobId) });
    return { recorded, already: found.length - recorded };
  }, { expiresAt: deadline ? Math.min(hold, performance.now() + deadline.expiresAt - deadline.now()) : hold, now: () => performance.now() });
}

// 이 입력에 붙은 앞말이 그사이 잊혔으면 이 입력도 잊은 것으로 적고 true다. 감독에 처음 싣기 직전에 본다.
// 까닭: 앞말을 읽어 간 뒤 입력 행을 넣기 전에 그 말의 잊기가 커밋되면, recordForget은 아직 없는 이 사본을 찾지 못한다.
export async function inheritForget(db: Db, input: Pick<InputJob, 'jobId' | 'sourceRef'>, now: number): Promise<boolean> {
  const origin = (await db.query<{ request_message_id: string }>('SELECT f.request_message_id FROM front_input_context c JOIN front_input_forgets f ON f.input_job_id = c.from_input_job_id'
    + " WHERE c.input_job_id = $1 AND (f.cause = 'asked' OR c.with_reply) ORDER BY f.created_at, f.job_id LIMIT 1", [input.jobId])).rows[0];
  if (!origin) return false;
  await mark(db, [{ inputJobId: input.jobId, sourceRef: input.sourceRef, cause: 'copy', requestMessageId: origin.request_message_id }], now);
  return true;
}

// 삭제 원장에 적힌 참조 logged 가운데 이 DB에 잊기 행이 없는 말을 다시 잊은 것으로 적고, 적은 수를 돌려준다. DB를 잊기 전으로 되돌리면 행이 사라진다.
// 까닭: 파일을 다시 지우는 것만으로는 감독의 줄이 움직이지 않는다. 감독은 "줄 수 없음"을 받은 말을 맨 앞에 둔 채 만료까지 다시 묻고, source_forgotten을 받아야 다음 말로 넘어간다.
// 만료된 참조도 되살린다. 그 글은 Discord에 남아 있어, 잊은 말인지는 행으로만 안다.
// 원장에는 잊으라고 한 글이 없어 그 말의 글 ID를 대신 적는다. 어느 글에 답할지 모르므로 끝을 알린 표식을 함께 넣어 끝 알림을 내지 않는다.
// 까닭(cause)도 원장에 없다. 붙인 앞말 가운데 잊은 말이 있으면 copy로 적는다. 직접 고른 말일 수도 있지만, 사본을 asked로 적으면 그 말만 붙인 다른 부탁까지 inheritForget이 잊고
// 041의 트리거 때문에 내리지 못한다. copy는 관리자가 그 말을 다시 고르면 올라간다.
// 함정: 원장은 줄지 않으므로 뜰 때마다 참조 전부가 온다. 줄마다 넣지 않고 표마다 한 문장으로 넣는다: 잃은 행이 많으면 트랜잭션이 그 수만큼 길어진다.
export async function restoreForgets(db: Pick<Database, 'transaction'>, logged: readonly string[], now: number): Promise<number> {
  return db.transaction(async tx => {
    const lost = (await tx.query<Marked>('SELECT i.job_id AS "inputJobId", i.source_ref AS "sourceRef", i.message_id AS "requestMessageId",'
      + ' CASE WHEN EXISTS (SELECT 1 FROM front_input_context c JOIN front_input_jobs o ON o.job_id = c.from_input_job_id WHERE c.input_job_id = i.job_id'
      + ` AND (o.source_ref = ANY($1::text[]) OR ${forgottenSql('o.job_id')})) THEN 'copy' ELSE 'asked' END AS cause`
      + ` FROM front_input_jobs i WHERE i.source_ref = ANY($1::text[]) AND NOT ${forgottenSql('i.job_id')} ORDER BY i.created_at, i.job_id`, [logged])).rows;
    if (!lost.length) return 0;
    await mark(tx, lost, now);
    await tx.query("INSERT INTO controls(key, value) SELECT key, jsonb_build_object('at', $2::bigint, 'ledger', true) FROM unnest($1::text[]) AS key ON CONFLICT DO NOTHING",
      [lost.map(input => finishedKey(input.requestMessageId)), now]);
    return lost.length;
  });
}

// 그 부탁으로 적은 말 하나. 끝을 어디로 누구에게 알릴지 안다: 답장은 같은 대화의 글만 가리키고 사본도 같은 대화의 말이라 어느 줄이든 같은 대화와 사람이다.
export async function forgottenInput(db: Db, requestMessageId: string): Promise<InputJob> {
  const row = (await db.query<{ id: string }>('SELECT input_job_id AS id FROM front_input_forgets WHERE request_message_id = $1 ORDER BY created_at, job_id LIMIT 1', [requestMessageId])).rows[0];
  const input = row && await inputById(db, row.id);
  if (!input) throw new Error('forget_input_missing');
  return input;
}

// ---- 지우기의 차례(front-forget-runner.ts)가 쓰는 행

// 원문 지우기나 원장 기록이 남은 말 하나. 감독의 답을 기다리는지는 여기서 보지 않는다.
export interface Erasure { jobId: string; sourceRef: string; receivedAt: number; forgottenAt: number; removed: boolean; recorded: boolean }
const UNERASED = '(f.raw_removed_at IS NULL OR f.ledger_recorded_at IS NULL)';
// 지우기가 남은 행의 차례에서 한 자리.
export type ErasurePlace = Pick<Erasure, 'jobId' | 'forgottenAt'>;
// 지금 남은 행의 마지막 자리. 남은 것이 없으면 null이다.
export async function lastErasure(db: Db): Promise<ErasurePlace | null> {
  const row = (await db.query<{ jobId: string; forgottenAt: string }>(`SELECT f.job_id AS "jobId", f.created_at::text AS "forgottenAt" FROM front_input_forgets f WHERE ${UNERASED}`
    + ' ORDER BY f.created_at DESC, f.job_id DESC LIMIT 1')).rows[0];
  return row ? { jobId: row.jobId, forgottenAt: Number(row.forgottenAt) } : null;
}
// after 다음부터 end까지 만든 차례대로 limit개. after가 null이면 처음부터다.
export async function pendingErasures(db: Db, after: ErasurePlace | null, end: ErasurePlace, limit: number): Promise<Erasure[]> {
  const rows = (await db.query<Omit<Erasure, 'receivedAt' | 'forgottenAt'> & { receivedAt: string; forgottenAt: string }>('SELECT f.job_id AS "jobId", i.source_ref AS "sourceRef",'
    + ' i.received_at::text AS "receivedAt", f.created_at::text AS "forgottenAt", f.raw_removed_at IS NOT NULL AS removed, f.ledger_recorded_at IS NOT NULL AS recorded'
    + ` FROM front_input_forgets f JOIN front_input_jobs i ON i.job_id = f.input_job_id WHERE ${UNERASED} AND (f.created_at, f.job_id) > ($1::bigint, $2::text) AND (f.created_at, f.job_id) <= ($3::bigint, $4::text)`
    + ' ORDER BY f.created_at, f.job_id LIMIT $5', [after?.forgottenAt ?? -1, after?.jobId ?? '', end.forgottenAt, end.jobId, limit])).rows;
  return rows.map(row => ({ ...row, receivedAt: Number(row.receivedAt), forgottenAt: Number(row.forgottenAt) }));
}
export async function countErasures(db: Db): Promise<number> {
  return Number((await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM front_input_forgets f WHERE ${UNERASED}`)).rows[0]!.n);
}
// 두 칸은 한 번만 채워진다(041의 트리거). 이미 채운 행이면 아무것도 하지 않는다.
export async function markErasure(db: Db, jobId: string, done: 'raw_removed_at' | 'ledger_recorded_at', now: number): Promise<void> {
  await db.query(`UPDATE front_input_forgets SET ${done} = $2 WHERE job_id = $1 AND ${done} IS NULL`, [jobId, now]);
}

// 끝을 알린 부탁의 표식. controls에 두고 지우지 않는다: 끝난 부탁에도 늦은 사본의 행이 더해져(inheritForget) 다시 끝나므로, 행만 봐서는 알렸는지 모른다.
// 값의 ledger는 같은 사실을 삭제 원장에도 적었는지다. DB를 되돌리면 표식과 발송함이 함께 되감기므로, 이미 알렸다는 근거는 원장에만 남는다.
const FINISHED_KEY = 'front-forget-finished:';
// 표식의 열쇠이자 원장 항목의 ID.
export const finishedKey = (requestMessageId: string): string => FINISHED_KEY + requestMessageId;
const COMPLETE = "(f.state = 'confirmed' AND f.raw_removed_at IS NOT NULL AND f.ledger_recorded_at IS NOT NULL)";
// 부탁 하나의 끝을 정하는 말 f 전부에서 고른다: 그 부탁이 적은 말과, 잊은 말끼리의 사본 관계(035)로 이어진 말. 말 하나는 처음 적은 부탁의 행으로만 있어,
// 그 부탁의 행만 보면 다른 부탁이 먼저 적은 원문이 남아 있어도 끝난 것이 된다. 대가는 이어진 다른 말까지 지운 뒤에야 끝을 알리는 것이다.
// request는 SQL 식이다(값은 넣지 않는다).
const ofRequest = (request: string, columns: string): string =>
  `(WITH RECURSIVE linked(id) AS (SELECT input_job_id FROM front_input_forgets WHERE request_message_id = ${request} UNION`
  + ' SELECT g.input_job_id FROM linked l JOIN front_input_context c ON l.id IN (c.input_job_id, c.from_input_job_id) JOIN front_input_forgets g ON g.input_job_id IN (c.input_job_id, c.from_input_job_id))'
  + ` SELECT ${columns} FROM linked JOIN front_input_forgets f ON f.input_job_id = linked.id JOIN front_input_jobs i ON i.job_id = f.input_job_id)`;
// 이어진 행이 모두 끝났는데 아직 알리지 않은 부탁과 그 원문의 참조.
// 함정: 지운 파일이 복원으로 돌아와도 raw_removed_at은 비울 수 없어(041의 트리거) 행만 봐서는 모른다. 알리기 전에 이 참조를 다시 지운다.
export interface FinishedForget { requestMessageId: string; sourceRefs: string[] }
export async function unannouncedForgets(db: Db): Promise<FinishedForget[]> {
  return (await db.query<FinishedForget>('SELECT r.id AS "requestMessageId", t."sourceRefs" FROM (SELECT f.request_message_id AS id, min(f.created_at) AS at FROM front_input_forgets f'
    + ' WHERE NOT EXISTS (SELECT 1 FROM controls c WHERE c.key = $1 || f.request_message_id) GROUP BY f.request_message_id) r'
    + ` CROSS JOIN LATERAL ${ofRequest('r.id', `array_agg(i.source_ref) AS "sourceRefs", bool_and(${COMPLETE}) AS complete`)} t WHERE t.complete ORDER BY r.at, r.id`, [FINISHED_KEY])).rows;
}
// 다 끝내지 못한 부탁의 수: 감독의 답, 지우기, 원장 가운데 남은 것이 있거나 끝을 알리지 못했다. 끝을 알린 뒤 더해진 늦은 사본도 지울 때까지 센다.
export async function countOpenRequests(db: Db): Promise<number> {
  return Number((await db.query<{ n: string }>('SELECT count(DISTINCT f.request_message_id)::text AS n FROM front_input_forgets f'
    + ` WHERE NOT ${COMPLETE} OR NOT EXISTS (SELECT 1 FROM controls c WHERE c.key = $1 || f.request_message_id)`, [FINISHED_KEY])).rows[0]!.n);
}
// 표식과 announce를 한 트랜잭션에 넣는다. announce가 던지면 표식도 없던 것이 되어 다음에 다시 한다. 이미 알렸거나 끝나지 않은 행이 있으면 false다.
// announce가 null이면 표식만 넣는다: 원장에 이미 알린 기록이 있는 부탁이다.
export async function announceForget(db: Pick<Database, 'transaction'>, requestMessageId: string, now: number, announce: ((tx: Database, requestMessageId: string) => Promise<void>) | null): Promise<boolean> {
  return db.transaction(async tx => {
    const first = (await tx.query('INSERT INTO controls(key, value) SELECT $1 || $2::text, jsonb_build_object(\'at\', $3::bigint, \'ledger\', $4::boolean)'
      + ` WHERE ${ofRequest('$2', `bool_and(${COMPLETE})`)} ON CONFLICT DO NOTHING RETURNING key`,
    [FINISHED_KEY, requestMessageId, now, announce === null])).rows.length === 1;
    if (first && announce) await announce(tx, requestMessageId);
    return first;
  });
}
// 알렸지만 그 사실을 원장에 아직 적지 못한 부탁의 글 ID.
export async function unloggedFinishes(db: Db): Promise<string[]> {
  return (await db.query<{ id: string }>("SELECT substr(key, length($1) + 1) AS id FROM controls WHERE starts_with(key, $1) AND value->'ledger' = 'false'::jsonb ORDER BY key", [FINISHED_KEY])).rows.map(row => row.id);
}
export async function markFinishLogged(db: Db, requestMessageId: string): Promise<void> {
  await db.query("UPDATE controls SET value = value || '{\"ledger\":true}'::jsonb WHERE key = $1", [finishedKey(requestMessageId)]);
}
