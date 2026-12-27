// "잊어 줘"의 기록(migrations/041_front_input_forgets.sql): 잊을 말 찾기, 그 말과 사본이 든 말을 함께 적기, 감독에 알릴 행 읽기.
// 적는 순간부터 그 말은 나가지 않는다(front-input-jobs.ts의 withdrawnSql). 감독에는 링크(olive-link-input.ts)가 source_forgotten으로 알린다.
// 함정: 여기서 원문 파일은 지워지지 않는다.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database } from './database.js';
import { inputById, inputByMessage } from './front-input-jobs.js';
import type { ForgetOutcome, InputJob } from './front-input-jobs.js';
import { digestOf } from './olive-control-canonical.js';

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

// 감독의 답을 아직 확정하지 않은 잊기. 만든 차례대로다. 꼴이 틀린 행이 하나라도 있으면 null이다(모르는 행을 건너뛰고 판단하지 않는다).
export async function openForgets(db: Db): Promise<ForgetJob[] | null> {
  const rows = (await db.query('SELECT f.job_id AS "jobId", f.input_job_id AS "inputJobId", i.source_ref AS "sourceRef", f.request_message_id AS "requestMessageId", f.cause,'
    + ' f.request_digest AS "requestDigest", f.state, f.outcome, f.last_expires_at::text AS "lastExpiresAt", f.created_at::text AS "createdAt"'
    + " FROM front_input_forgets f JOIN front_input_jobs i ON i.job_id = f.input_job_id WHERE f.state = 'open' ORDER BY f.created_at, f.job_id")).rows;
  const parsed = z.array(Row).safeParse(rows);
  return parsed.success ? parsed.data : null;
}

// none: 이 대화에 그 사람의 그런 말이 없다. already: 이미 적었다. expired: 기한이 지나 원문이 정리됐거나 곧 정리된다.
export type ForgetTarget = { kind: 'none' } | { kind: 'already' } | { kind: 'expired' } | { kind: 'input'; input: InputJob };
// 답장이 가리킨 글로 잊을 말을 찾는다. messageId는 관리자의 말이거나 올리브의 답 글이고, 답 글이면 그 답을 부른 말이다.
// 같은 대화(channel_id)와 같은 사람의 말만 찾는다. 꼴이 틀린 행이면 던진다.
export async function forgetTarget(db: Db, who: { channelId: string; actorId: string; messageId: string }, now: number): Promise<ForgetTarget> {
  let input = await inputByMessage(db, who.messageId);
  if (input === undefined) {
    const answered = (await db.query<{ input_job_id: string }>('SELECT o.input_job_id FROM front_reply_pages p JOIN front_output_jobs o ON o.job_id = p.job_id WHERE p.external_id = $1 LIMIT 1',
      [who.messageId])).rows[0];
    if (answered) input = await inputById(db, answered.input_job_id);
  }
  if (input === null) throw new Error('front_input_jobs_malformed');
  if (!input || input.channelId !== who.channelId || input.actorId !== who.actorId) return { kind: 'none' };
  if ((await db.query('SELECT 1 FROM front_input_forgets WHERE input_job_id = $1', [input.jobId])).rows.length) return { kind: 'already' };
  return input.expiresAt <= now ? { kind: 'expired' } : { kind: 'input', input };
}

interface Marked { inputJobId: string; sourceRef: string; cause: ForgetJob['cause'] }
// 여러 줄을 한 문장으로 넣는다. 이미 적힌 말은 건너뛴다. 넣은 수를 돌려준다.
async function mark(db: Db, inputs: readonly Marked[], requestMessageId: string, now: number): Promise<number> {
  const jobs = inputs.map(input => ({ ...input, jobId: randomUUID() }));
  return (await db.query('INSERT INTO front_input_forgets(job_id,input_job_id,request_message_id,cause,request_digest,state,created_at)'
    + " SELECT job_id, input_job_id, $1, cause, request_digest, 'open', $2 FROM unnest($3::text[],$4::text[],$5::text[],$6::text[]) AS v(job_id,input_job_id,cause,request_digest)"
    + ' ON CONFLICT (input_job_id) DO NOTHING RETURNING job_id',
  [requestMessageId, now, jobs.map(job => job.jobId), jobs.map(job => job.inputJobId), jobs.map(job => job.cause), jobs.map(job => digestOf(forgetBody(job)))])).rows.length;
}

// 고른 말과 그 사본이 든 말을 한 트랜잭션에 적는다. 이미 적힌 말은 세기만 하므로 두 번 불러도 한 벌이다.
// 사본은 앞말의 기록(035)으로 찾는다. 고른 말을 붙인 입력은 모두 넣고, 거기서부터는 답까지 붙인(with_reply) 입력만 따라간다: 답에는 앞말의 내용이
// 옮겨 있을 수 있지만, 말만 붙인 자리에는 그 말만 있다.
// 커밋한 뒤 새로 적을 것이 없을 때까지 다시 훑는다: 훑고 커밋하기 전에 저장돼 감독에 실린 사본은 이 기록도 inheritForget도 보지 못했다.
// 함정: 바깥 트랜잭션 안에서 부르면 다시 훑는 것이 커밋보다 앞서 그 사본을 놓친다.
export async function recordForget(db: Pick<Database, 'transaction'>, spec: { inputJobId: string; requestMessageId: string }, now: number): Promise<{ recorded: number; already: number }> {
  let recorded = 0;
  for (;;) {
    const pass = await recordReached(db, spec, now);
    recorded += pass.recorded;
    if (!pass.recorded) return { recorded, already: pass.found - recorded };
  }
}

async function recordReached(db: Pick<Database, 'transaction'>, spec: { inputJobId: string; requestMessageId: string }, now: number): Promise<{ recorded: number; found: number }> {
  return db.transaction(async tx => {
    // created_at 차례로 넣는다. 겹치는 두 기록이 같은 차례로 유일 키를 기다려 서로를 기다리지 않는다.
    const found = (await tx.query<Marked>('WITH RECURSIVE reached(job_id, cause) AS (SELECT $1::text, \'asked\' UNION'
      + " SELECT c.input_job_id, 'copy' FROM reached r JOIN front_input_context c ON c.from_input_job_id = r.job_id WHERE r.cause = 'asked' OR c.with_reply)"
      + ' SELECT i.job_id AS "inputJobId", i.source_ref AS "sourceRef", r.cause FROM reached r JOIN front_input_jobs i ON i.job_id = r.job_id ORDER BY i.created_at, i.job_id',
    [spec.inputJobId])).rows;
    if (!found.length) throw new Error('forget_input_missing');
    return { recorded: await mark(tx, found, spec.requestMessageId, now), found: found.length };
  });
}

// 이 입력에 붙은 앞말이 그사이 잊혔으면 이 입력도 잊은 것으로 적고 true다. 감독에 처음 싣기 직전에 본다.
// 까닭: 앞말을 읽어 간 뒤 입력 행을 넣기 전에 그 말의 잊기가 커밋되면, recordForget은 아직 없는 이 사본을 찾지 못한다.
export async function inheritForget(db: Db, input: Pick<InputJob, 'jobId' | 'sourceRef'>, now: number): Promise<boolean> {
  const origin = (await db.query<{ request_message_id: string }>('SELECT f.request_message_id FROM front_input_context c JOIN front_input_forgets f ON f.input_job_id = c.from_input_job_id'
    + " WHERE c.input_job_id = $1 AND (f.cause = 'asked' OR c.with_reply) ORDER BY f.created_at, f.job_id LIMIT 1", [input.jobId])).rows[0];
  if (!origin) return false;
  await mark(db, [{ inputJobId: input.jobId, sourceRef: input.sourceRef, cause: 'copy' }], origin.request_message_id, now);
  return true;
}
