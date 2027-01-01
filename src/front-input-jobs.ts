// 현관 링크의 입력 묶음 작업 표와 실행 세대 행(migrations/033_front_input_jobs.sql)의 읽기·쓰기.
// 말 입구(front-olive-desk.ts)가 행을 배정하고, 링크(olive-link-input.ts)가 그 행을 감독에 싣고 결과를 적는다.
// TLS·연결·원문 보관소 코드를 가져오지 않는다.
import { randomUUID } from 'node:crypto';
import type { Scope } from './contracts.js';
import type { Database } from './database.js';
import { eraseAskSql } from './front-shown.js';
import { digestOf } from './olive-control-canonical.js';
import type { GenerationAuthority } from './olive-control-generations.js';
import { INPUT_SOURCES } from './olive-control-inputs.js';

type Db = Pick<Database, 'query'>;

// 원문 보관소의 보존 기한과 같은 값(받은 때 + 정확히 168시간). 033의 CHECK와 같고, 시험이 보관소 상수와 같은지 본다.
export const INPUT_RETENTION_MS = 168 * 3_600_000;
// 출처가 alert인 입력을 받은 뒤 감독에 처음 실어도 되는 시간. 링크가 오래 끊겼다 이어진 뒤 지난 경보의 진단이 도는 것을 막는다.
export const ALERT_INPUT_SEND_MS = 5 * 60_000;
// admin은 관리자의 말, alert는 현관이 스스로 맡긴 경보 진단이다(alert-diagnosis.ts).
export type InputSource = typeof INPUT_SOURCES[number];
export type InputOutcome = 'queued' | 'refused' | 'lapsed';
export type CancelOutcome = 'cancelled' | 'not_found';
export type ForgetOutcome = 'recorded' | 'not_queued';

export interface InputJob {
  jobId: string;
  messageId: string;
  guildId: string | null;
  channelId: string;
  parentId: string | null;
  scopeKind: Scope['kind'];
  actorId: string;
  source: InputSource;
  sourceRef: string;
  sourceDigest: string;
  receivedAt: number;
  expiresAt: number;
  stopGeneration: number;
  requestDigest: string;
  state: 'open' | 'confirmed';
  outcome: InputOutcome | null;
  lastExpiresAt: number | null;
  createdAt: number;
}
export interface CancelJob {
  jobId: string;
  inputJobId: string;
  messageId: string;
  requestDigest: string;
  state: 'open' | 'confirmed';
  outcome: CancelOutcome | null;
  lastExpiresAt: number | null;
  createdAt: number;
}

// 효과 본문. 첫 배정 때 굳고 재전달은 같은 본문이라 같은 request_digest다. 원문은 싣지 않는다(참조·digest·만료만).
export function inputBody(job: Pick<InputJob, 'jobId' | 'stopGeneration' | 'source' | 'sourceRef' | 'sourceDigest' | 'expiresAt'>): Record<string, unknown> {
  return { job_id: job.jobId, stop_generation: job.stopGeneration, source: job.source,
    source_ref: { ref: job.sourceRef, digest: job.sourceDigest, expires_at: job.expiresAt } };
}
export const cancelBody = (job: Pick<CancelJob, 'jobId' | 'inputJobId'>): Record<string, unknown> =>
  ({ job_id: job.jobId, input_job_id: job.inputJobId });

const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const BIGINT = /^(0|[1-9][0-9]{0,15})$/;
const count = (value: unknown, min: number): number | null | undefined => {
  if (value === null) return null;
  if (typeof value !== 'string' || !BIGINT.test(value)) return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= min ? n : undefined;
};
const text = (value: unknown, re: RegExp): string | undefined => typeof value === 'string' && re.test(value) ? value : undefined;
const ID = /^[0-9A-Za-z_-]{1,64}$/;
const REF = /^front-raw\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// 꼴이 틀린 행이 하나라도 있으면 표 전체를 읽지 못한 것으로 본다(모르는 행을 건너뛰고 판단하지 않는다).
function inputOf(row: Record<string, unknown>): InputJob | undefined {
  const jobId = text(row.job_id, UUID4); const messageId = text(row.message_id, ID); const channelId = text(row.channel_id, ID);
  const guildId = row.guild_id === null ? null : text(row.guild_id, ID); const parentId = row.parent_id === null ? null : text(row.parent_id, ID);
  const scopeKind = row.scope_kind === 'thread' || row.scope_kind === 'channel' || row.scope_kind === 'dm' ? row.scope_kind : undefined;
  const source = INPUT_SOURCES.find(name => name === row.source);
  const actorId = text(row.actor_id, ID); const sourceRef = text(row.source_ref, REF); const sourceDigest = text(row.source_digest, DIGEST);
  const requestDigest = text(row.request_digest, DIGEST);
  const receivedAt = count(row.received_at, 0); const expiresAt = count(row.expires_at, 0); const stopGeneration = count(row.stop_generation, 0);
  const lastExpiresAt = count(row.last_expires_at, 0); const createdAt = count(row.created_at, 0);
  if (!jobId || !messageId || !channelId || !actorId || !source || !sourceRef || !sourceDigest || !requestDigest) return undefined;
  if (guildId === undefined || parentId === undefined || !scopeKind || (scopeKind === 'dm') !== (guildId === null)
    || (scopeKind === 'thread') !== (parentId !== null)) return undefined;
  if (typeof receivedAt !== 'number' || typeof expiresAt !== 'number' || typeof stopGeneration !== 'number' || lastExpiresAt === undefined
    || typeof createdAt !== 'number' || expiresAt !== receivedAt + INPUT_RETENTION_MS) return undefined;
  if (row.state !== 'open' && row.state !== 'confirmed') return undefined;
  const outcome = row.outcome === null ? null : row.outcome === 'queued' || row.outcome === 'refused' || row.outcome === 'lapsed' ? row.outcome : undefined;
  if (outcome === undefined || (outcome === null) !== (row.state === 'open')) return undefined;
  return { jobId, messageId, guildId, channelId, parentId, scopeKind, actorId, source, sourceRef, sourceDigest, receivedAt, expiresAt, stopGeneration, requestDigest,
    state: row.state, outcome, lastExpiresAt, createdAt };
}
function cancelOf(row: Record<string, unknown>): CancelJob | undefined {
  const jobId = text(row.job_id, UUID4); const inputJobId = text(row.input_job_id, UUID4); const messageId = text(row.message_id, ID);
  const requestDigest = text(row.request_digest, DIGEST);
  const lastExpiresAt = count(row.last_expires_at, 0); const createdAt = count(row.created_at, 0);
  if (!jobId || !inputJobId || !messageId || !requestDigest || lastExpiresAt === undefined || typeof createdAt !== 'number') return undefined;
  if (row.state !== 'open' && row.state !== 'confirmed') return undefined;
  const outcome = row.outcome === null ? null : row.outcome === 'cancelled' || row.outcome === 'not_found' ? row.outcome : undefined;
  if (outcome === undefined || (outcome === null) !== (row.state === 'open')) return undefined;
  return { jobId, inputJobId, messageId, requestDigest, state: row.state, outcome, lastExpiresAt, createdAt };
}
function all<T>(rows: Record<string, unknown>[], of: (row: Record<string, unknown>) => T | undefined): T[] | null {
  const out = rows.map(of);
  return out.every((row): row is T => row !== undefined) ? out : null;
}

const INPUT_COLUMNS = 'job_id, message_id, guild_id, channel_id, parent_id, scope_kind, actor_id, source, source_ref, source_digest, received_at::text AS received_at,'
  + ' expires_at::text AS expires_at, stop_generation::text AS stop_generation, request_digest, state, outcome,'
  + ' last_expires_at::text AS last_expires_at, created_at::text AS created_at';
const INPUT_SELECT = `SELECT ${INPUT_COLUMNS} FROM front_input_jobs`;
const CANCEL_SELECT = 'SELECT job_id, input_job_id, message_id, request_digest, state, outcome, last_expires_at::text AS last_expires_at,'
  + ' created_at::text AS created_at FROM front_input_cancels';

// 입력을 받은 대화 범위. 말 입구가 받은 Scope 그대로라 같은 권한 검사(PolicyGate.authorize)에 다시 넣을 수 있다.
export const inputScope = (job: Pick<InputJob, 'guildId' | 'channelId' | 'parentId' | 'scopeKind'>): Scope =>
  ({ guild: job.guildId, channel: job.channelId, parent: job.parentId, kind: job.scopeKind });

// 질의 실패는 던진다(일시 장애는 부른 쪽이 다루게). 꼴이 틀린 행이면 null이다.
export async function inputByMessage(db: Db, messageId: string): Promise<InputJob | null | undefined> {
  const rows = (await db.query<Record<string, unknown>>(`${INPUT_SELECT} WHERE message_id = $1`, [messageId])).rows;
  if (rows.length === 0) return undefined;
  return all(rows, inputOf)?.[0] ?? null;
}

// controls에 함께 넣을 행 하나.
export interface ControlRow { key: string; value: object }
// 입력 하나를 배정한다. 같은 메시지 행이 이미 있으면 쓰지 않고 false다(두 처리가 겹쳐도 하나). 부른 쪽은 다시 읽어 실제 행을 쓴다.
// now는 말을 실제로 받은 때다(created_at). receivedAt은 붙인 앞말에 맞춰 그보다 이를 수 있다.
// context는 이 입력의 원문에 사본으로 든 앞 입력들이다(035). mark는 접수를 알릴 반응 행이다(front-reactions.ts).
// 둘 다 입력 행과 한 문장이라 함께 커밋되거나 함께 없고, 이미 배정한 메시지에는 쓰지 않는다.
// repliedTo는 답장한 글의 ID이고, 답장이 아니면 'none', 모르면 null이다. 지우기 확인을 켰을 때만 준다. 없으면 그 칸을 문장에 적지 않는다.
export async function insertInput(db: Db, spec: { messageId: string; scope: Scope; actorId: string; sourceRef: string; sourceDigest: string;
  receivedAt: number; stopGeneration: number; context?: readonly { inputJobId: string; withReply: boolean }[]; source?: InputSource; mark?: ControlRow; repliedTo?: string | null }, now: number, jobId: string = randomUUID()): Promise<boolean> {
  const source = spec.source ?? 'admin';
  const expiresAt = spec.receivedAt + INPUT_RETENTION_MS;
  const requestDigest = digestOf(inputBody({ jobId, stopGeneration: spec.stopGeneration, source, sourceRef: spec.sourceRef, sourceDigest: spec.sourceDigest, expiresAt }));
  const replied = spec.repliedTo !== undefined;
  const insert = 'INSERT INTO front_input_jobs(job_id,message_id,guild_id,channel_id,parent_id,scope_kind,actor_id,source,source_ref,source_digest,'
    + `received_at,expires_at,stop_generation,request_digest,state,created_at${replied ? ',reply_to_message_id' : ''}) VALUES ($1,$2,$12,$3,$13,$14,$4,$15,$5,$6,$7,$8,$9,$10,'open',$11${replied ? ',$16' : ''})`
    + ' ON CONFLICT (message_id) DO NOTHING RETURNING job_id';
  const params: unknown[] = [jobId, spec.messageId, spec.scope.channel, spec.actorId, spec.sourceRef, spec.sourceDigest, spec.receivedAt, expiresAt, spec.stopGeneration,
    requestDigest, now, spec.scope.guild, spec.scope.parent, spec.scope.kind, source, ...(replied ? [spec.repliedTo] : [])];
  const context = spec.context ?? [];
  const parts = [`ins AS (${insert})`];
  if (context.length) {
    const at = params.push(context.map(origin => origin.inputJobId), context.map(origin => origin.withReply));
    parts.push('ctx AS (INSERT INTO front_input_context(input_job_id, from_input_job_id, with_reply)'
      + ` SELECT ins.job_id, origin.job_id, origin.with_reply FROM ins, unnest($${at - 1}::text[], $${at}::boolean[]) AS origin(job_id, with_reply))`);
  }
  if (spec.mark) {
    const at = params.push(spec.mark.key, JSON.stringify(spec.mark.value));
    parts.push(`mark AS (INSERT INTO controls(key, value) SELECT $${at - 1}::text, $${at}::jsonb FROM ins ON CONFLICT DO NOTHING)`);
  }
  return (await db.query(`WITH ${parts.join(', ')} SELECT job_id FROM ins`, params)).rows.length === 1;
}

// 링크가 아직 확정하지 않은 행. 만든 차례대로다(취소는 그 입력 뒤에 만들어진다). 꼴이 틀린 행이 있으면 null.
export async function openInputs(db: Db): Promise<InputJob[] | null> {
  return all((await db.query<Record<string, unknown>>(`${INPUT_SELECT} WHERE state = 'open' ORDER BY created_at, job_id`)).rows, inputOf);
}
export async function openCancels(db: Db): Promise<CancelJob[] | null> {
  return all((await db.query<Record<string, unknown>>(`${CANCEL_SELECT} WHERE state = 'open' ORDER BY created_at, job_id`)).rows, cancelOf);
}
// 관리자가 거둔 입력인가: 취소했거나(033) 잊었다(041). 행이 열렸든 확정됐든 같다. 이 입력에서 나온 것은 어디로도 내지 않는다.
// 거둠을 보는 SQL은 모두 이 식을 쓴다. 한 표만 보는 자리가 생기면 잊은 말이 그리로 나간다. id는 입력 job_id의 SQL 식이다(값은 넣지 않는다).
// 확인 카드의 발송 시작(store.ts의 dispatchDelivery)만 forgottenSql을 쓴다: 취소한 부탁의 카드는 떠도 누르면 거둔 것으로 닫힌다.
export const forgottenSql = (id: string): string => `EXISTS (SELECT 1 FROM front_input_forgets w WHERE w.input_job_id = ${id})`;
export const withdrawnSql = (id: string): string =>
  `(EXISTS (SELECT 1 FROM front_input_cancels w WHERE w.input_job_id = ${id}) OR ${forgottenSql(id)})`;
// 이 메시지를 현관이 이미 다뤘는가. 답 글(front:<ID>), 글 없이 반응만 단 접수, 취소, 잊기의 행으로 안다. id는 메시지 ID의 SQL 식이다.
export const handledSql = (id: string): string => `(EXISTS (SELECT 1 FROM outbox WHERE idempotency_key = 'front:' || ${id}::text) OR EXISTS (SELECT 1 FROM front_input_jobs WHERE message_id = ${id})`
  + ` OR EXISTS (SELECT 1 FROM front_input_cancels WHERE message_id = ${id}) OR EXISTS (SELECT 1 FROM front_input_forgets WHERE request_message_id = ${id}))`;
// 이 메시지의 입력에 다른 입력의 말이 사본으로 들었는가(035).
export async function carriesContext(db: Db, messageId: string): Promise<boolean> {
  return (await db.query('SELECT 1 FROM front_input_context c JOIN front_input_jobs i ON i.job_id = c.input_job_id WHERE i.message_id = $1 LIMIT 1', [messageId])).rows.length > 0;
}
// 준 작업 ID 가운데 거둔 말의 것.
export async function withdrawnOf(db: Db, inputJobIds: readonly string[]): Promise<Set<string>> {
  if (!inputJobIds.length) return new Set();
  return new Set((await db.query<{ id: string }>(`SELECT j.id FROM unnest($1::text[]) AS j(id) WHERE ${withdrawnSql('j.id')}`, [inputJobIds])).rows.map(row => row.id));
}
export async function inputWithdrawn(db: Db, inputJobId: string): Promise<boolean> {
  return (await db.query(`SELECT 1 WHERE ${withdrawnSql('$1')}`, [inputJobId])).rows.length > 0;
}
// 입력에서 나온 것을 내보내는 트랜잭션이 거둠을 읽기 전에 거는 잠금. 잊기와 취소의 외래 키 확인(KEY SHARE)과 부딪혀 거두기는 이 트랜잭션의 앞이나 뒤 한쪽에만 선다.
// FOR NO KEY UPDATE로 낮추면 외래 키 확인과 부딪히지 않아 거둠을 읽은 뒤 커밋하기 전에 잊기가 끼어든다.
// 함정: 거둠은 이 문장 다음의 문장으로 읽는다. 한 문장으로 합치면 잠금을 기다리기 전의 모습을 읽는다.
// 함정: 출력 행(front_output_jobs, front_reviews)을 함께 잠그면 그 뒤에, 카드·controls·발송함의 행은 이 뒤에 잠근다. 차례가 엇갈리면 서로를 기다린다.
// 함정: 네트워크를 기다리는 동안 쥐지 않는다. 보내기 시작을 적고 커밋한 뒤에 보내거나, 기다림 없는 전송을 마치고 커밋한다.
export async function lockInput(tx: Db, jobId: string): Promise<void> {
  await tx.query('SELECT 1 FROM front_input_jobs WHERE job_id = $1 FOR UPDATE', [jobId]);
}
// 잠그고, 잠근 뒤의 행과 거둠을 읽는다. input은 inputById와 같다.
// 겹치면 취소가 이긴다: 아직 커밋되지 않은 취소도 여기서 기다려, 커밋되면 거둔 것으로 읽고 되돌려지면 읽지 않는다. 잠금 시한을 넘기면 던지므로, 부른 쪽은 보내지 않은 것으로 두고 다시 한다.
export async function holdInput(tx: Db, jobId: string): Promise<{ input: InputJob | null | undefined; withdrawn: boolean }> {
  await lockInput(tx, jobId);
  const rows = (await tx.query<Record<string, unknown>>(`SELECT ${INPUT_COLUMNS}, ${withdrawnSql('i.job_id')} AS withdrawn FROM front_input_jobs i WHERE job_id = $1`, [jobId])).rows;
  return { input: rows.length ? all(rows, inputOf)?.[0] ?? null : undefined, withdrawn: rows[0]?.withdrawn === true };
}
export async function inputById(db: Db, jobId: string): Promise<InputJob | null | undefined> {
  const rows = (await db.query<Record<string, unknown>>(`${INPUT_SELECT} WHERE job_id = $1`, [jobId])).rows;
  if (rows.length === 0) return undefined;
  return all(rows, inputOf)?.[0] ?? null;
}

// 뒤에 온 입력의 첫 답이 닿은 때부터 앞 입력을 답 없이 넘어간 것으로 볼 때까지의 여유. 올리브 감독이 받아 둔 앞 입력의 답이 전송에 실패해
// 뒤의 답보다 늦게 오는 구간을 덮는다: 다시 내기는 64초 이하로 쉬며 묻기와 싣기를 하고 한 번에 25초까지 기다려, 연결이 살아 있으면 3분 안에 닿는다.
export const PASSED_OVER_AFTER_MS = 10 * 60_000;
// 시작 알림 뒤의 답을 기다리는 시간. 지나면 접수 표시는 👀를 거두고 waitingInputs는 세지 않는다. 본체가 결과를 기다리는 가장 긴 시간(변경과 리뷰를 이어서 할 때)보다 길다.
export const FOLLOW_UP_MS = 2 * 3_600_000;
// 답 없이 넘어간 말을 하는 일로 알리는 기간. 넘어간 말은 원문이 만료될 때까지 끝나지 않으므로, 가르지 않으면 물을 때마다 며칠 전 말을 되풀이한다.
// 하루가 지나도 답이 필요하면 관리자가 이미 다시 물었다고 본다.
const PASSED_OVER_SHOWN_MS = 24 * 3_600_000;
// 한 사람의 입력 가운데 현관이 아직 답을 끝내지 못한 것의 수. 글·참조·대화 ID는 고르지 않는다.
// 끝난 것: 취소가 적힘, 잊음, 감독이 거절함(refused)·보내지 못하고 끝남(lapsed), 만료됨(그 뒤에는 답 글을 보내지 않는다), 답 글이 확정됨(나갔거나 거절됨).
// 감독은 답 없이 넘어간 입력을 알려 오지 않는다. 그래서 뒤의 입력에 온 답으로 안다: 감독은 받은 차례대로 하나씩 세션에 넣고, 답은 지금 처리하는
// 입력의 것만 받는다. 사람·대화·출처가 달라도 줄은 하나다. 뒤의 입력에 답이 왔으면 대화는 앞 입력에 답하지 않고 넘어갔다.
// 함정: 알 수 있는 것은 거기까지다. 앞 입력이 맡긴 작업(진단, 코드 고치기)은 대화와 따로 돌아 아직 끝나지 않았을 수 있다.
// 함정: "뒤"는 앞 입력의 접수가 확정된 뒤에 받은 입력이다. created_at끼리나 settled_at끼리 견주면 접수 답을 놓쳐 다시 실은 입력에서 감독의 차례와 어긋난다.
// 함정: 뒤의 입력에 답이 오기 전에는 넘어갔어도 기다리는 것으로 센다. 여유가 지난 뒤에도 연결이 거듭 끊기면 늦은 답이 올 수 있고, 오면 passedOver에서 빠진다.
// 첫 답 뒤에 이어지는 일은 여기에 없다.
// 시작 글(purpose start)은 답이 아니다: 시작 글만 나간 입력은 FOLLOW_UP_MS까지 기다리는 것으로 세고, 넘어간 것으로 보지 않는다. 뒤의 입력에 닿은 시작 글은
// 답처럼 앞 입력이 넘어갔다는 근거다.
export interface WaitingInputs {
  // 관리자의 말. elsewhere·unconfirmed·arrived는 그 가운데 다른 대화의 것, 감독이 받았다는 확정이 없는 것, 답이 왔고 보내기가 끝나지 않은 것이다.
  requests: number; elsewhere: number; unconfirmed: number; arrived: number;
  // 가장 오래된 말을 실제로 받은 때. received_at은 붙인 앞말에 맞춰 당겨질 수 있어 created_at으로 본다.
  oldestAt: number | null;
  // 관리자의 말 가운데 답 없이 다음 입력으로 넘어간 것. 위의 수에는 들지 않는다. PASSED_OVER_SHOWN_MS 안에 받은 것만 세고, 없으면 null이다.
  passedOver: { requests: number; elsewhere: number; oldestAt: number; newestAt: number } | null;
  // 현관이 스스로 맡긴 경보 진단. 답 없이 넘어간 것을 가르지 않는다.
  alerts: number;
}
// erases는 지우기 확인(FRONT_ERASE_ASK)을 켰는가다. 켰으면 확인 글도 답 글처럼 센다: 그 글이나 대신 내는 안내를 보내는 중이면 답이 도착한 부탁이고, 어느 쪽이든 나갔거나
// 둘 다 나가지 못하고 끝났으면 세지 않는다. 올리브는 그 부탁에 글을 더 보내지 않아, 끝난 것을 세면 만료될 때까지 줄지 않는다.
export async function waitingInputs(db: Db, who: { actorId: string; channelId: string }, now: number, erases = false): Promise<WaitingInputs> {
  const open = erases ? 'COALESCE(e.sending, a.open)' : 'a.open';
  // waiting은 MATERIALIZED여야 한다: 펼쳐지면 passed_over를 쓰는 집계마다 answered의 전체 이력 조인이 되풀이된다.
  const row = (await db.query<Record<string, unknown>>("WITH replies AS (SELECT input_job_id, bool_or(state = 'open') FILTER (WHERE purpose = 'answer') AS open, min(received_at) AS first_at,"
    + " bool_or(purpose = 'start' AND outcome IS DISTINCT FROM 'refused') AS started, max(settled_at) FILTER (WHERE purpose = 'start' AND outcome = 'posted') AS started_at"
    + " FROM front_output_jobs WHERE action = 'reply_candidate' GROUP BY input_job_id),"
    + ' answered AS (SELECT max(i.created_at) AS at FROM replies a JOIN front_input_jobs i ON i.job_id = a.input_job_id WHERE a.first_at <= $4),'
    + ' waiting AS MATERIALIZED (SELECT i.source, i.channel_id, i.created_at, ' + open + ' IS TRUE AS arrived,'
    + ` (i.state = 'open' AND a.input_job_id IS NULL${erases ? ' AND e.sending IS NULL' : ''}) AS unconfirmed,`
    + ` (i.source = 'admin' AND ${open} IS NULL AND a.started IS NOT TRUE AND i.settled_at < (SELECT at FROM answered)) IS TRUE AS passed_over, i.created_at > $6 AS recent`
    + ' FROM front_input_jobs i LEFT JOIN replies a ON a.input_job_id = i.job_id'
    + (erases ? ` CROSS JOIN LATERAL (SELECT ${eraseAskSql('i.job_id')} IN ('asking','noticing') AS sending) e` : '')
    + ` WHERE i.actor_id = $1 AND i.expires_at > $3 AND (i.state = 'open' OR i.outcome = 'queued') AND ${open} IS NOT FALSE`
    + ` AND (${open} IS NOT NULL OR a.started_at IS NULL OR a.started_at > $5)`
    + ` AND NOT ${withdrawnSql('i.job_id')})`
    + " SELECT (count(*) FILTER (WHERE source = 'admin' AND NOT passed_over))::text AS requests, (count(*) FILTER (WHERE source = 'admin' AND NOT passed_over AND channel_id <> $2))::text AS elsewhere,"
    + " (count(*) FILTER (WHERE source = 'admin' AND unconfirmed))::text AS unconfirmed,"
    + " (count(*) FILTER (WHERE source = 'admin' AND arrived))::text AS arrived, (min(created_at) FILTER (WHERE source = 'admin' AND NOT passed_over))::text AS oldest,"
    + " (count(*) FILTER (WHERE passed_over AND recent))::text AS passed_over, (count(*) FILTER (WHERE passed_over AND recent AND channel_id <> $2))::text AS passed_elsewhere,"
    + " (min(created_at) FILTER (WHERE passed_over AND recent))::text AS passed_oldest, (max(created_at) FILTER (WHERE passed_over AND recent))::text AS passed_newest,"
    + " (count(*) FILTER (WHERE source = 'alert'))::text AS alerts FROM waiting", [who.actorId, who.channelId, now, now - PASSED_OVER_AFTER_MS, now - FOLLOW_UP_MS, now - PASSED_OVER_SHOWN_MS])).rows[0];
  const [requests, elsewhere, unconfirmed, arrived, alerts, passed, passedElsewhere] = [row?.requests, row?.elsewhere, row?.unconfirmed, row?.arrived, row?.alerts,
    row?.passed_over, row?.passed_elsewhere].map(value => count(value, 0));
  const [oldestAt, passedOldest, passedNewest] = [row?.oldest, row?.passed_oldest, row?.passed_newest].map(value => count(value, 0));
  if (typeof requests !== 'number' || typeof elsewhere !== 'number' || typeof unconfirmed !== 'number' || typeof arrived !== 'number'
    || typeof alerts !== 'number' || oldestAt === undefined || (oldestAt === null) !== (requests === 0)
    || typeof passed !== 'number' || typeof passedElsewhere !== 'number') throw new Error('waiting_inputs_malformed');
  const counts = { requests, elsewhere, unconfirmed, arrived, oldestAt, alerts };
  if (passed === 0) return { ...counts, passedOver: null };
  if (typeof passedOldest !== 'number' || typeof passedNewest !== 'number') throw new Error('waiting_inputs_malformed');
  return { ...counts, passedOver: { requests: passed, elsewhere: passedElsewhere, oldestAt: passedOldest, newestAt: passedNewest } };
}

// 취소가 가리키는 입력: 같은 대화(channel_id)·같은 사람의 가장 최근 입력 하나, 단 원문 만료 전인 것만. 답장으로 단 취소는 답장이 가리킨 입력 하나다(picked).
// 차례는 created_at이다: received_at은 붙인 앞말에 맞춰 과거로 당겨질 수 있어, 그 차례로 고르면 마지막이 아닌 부탁을 거둔다.
// 만료는 하나를 고른 뒤에 본다: 당겨진 입력은 더 오래된 입력보다 먼저 만료될 수 있어, 만료로 먼저 거르면 옛 부탁으로 넘어간다.
// 그 입력이 이미 끝났거나(refused·lapsed), 잊기를 켰을 때(forgets) 잊은 말이면 취소할 것이 없다. 더 오래된 입력으로 넘어가지 않는다: "아니" 한 번이 관리자가 보지 않은
// 옛 부탁을 거두지 않게, 답장이 아닌 취소는 늘 그 대화의 마지막 부탁 하나만 가리킨다.
export type CancelTarget = { kind: 'none' } | { kind: 'cancelled'; cancel: CancelJob } | { kind: 'input'; input: InputJob };
// 취소를 적는 트랜잭션 안에서 부른다. 고른 입력 행을 잠그고 잠근 뒤의 값을 돌려준다: 감독의 거절(front-refused-notice.ts)이 같은 행을 잠가,
// 거절이 먼저면 여기서 그 끝이 보이고 취소가 먼저면 거절 쪽이 취소를 본다. 잠그지 않으면 취소의 답과 거절 안내가 둘 다 나간다.
// FOR NO KEY UPDATE: 거절의 FOR UPDATE와는 부딪히고, 취소 행을 넣을 때의 외래 키 확인(KEY SHARE)과는 부딪히지 않는다. FOR UPDATE면 입력을 잠그지 않고
// 취소를 넣는 다른 봇(배포가 겹친 앞 판)과 서로 기다린다: 그쪽은 유일 키를 쥐고 입력 행을, 이쪽은 입력 행을 쥐고 유일 키를 기다린다.
// picked는 답장이 가리킨 입력이다(front-forgets.ts의 repliedInput). 있으면 마지막 부탁을 찾지 않고 그 입력만 본다. 대화와 사람이 다르면 취소할 것이 없다.
export async function cancelTarget(db: Db, scope: { channelId: string; actorId: string }, now: number, forgets: boolean, picked?: string): Promise<CancelTarget | null> {
  const mine = `${INPUT_SELECT} WHERE channel_id = $1 AND actor_id = $2`;
  const rows = (await (picked === undefined
    ? db.query<Record<string, unknown>>(`${mine} ORDER BY created_at DESC, job_id DESC LIMIT 1 FOR NO KEY UPDATE`, [scope.channelId, scope.actorId])
    : db.query<Record<string, unknown>>(`${mine} AND job_id = $3 FOR NO KEY UPDATE`, [scope.channelId, scope.actorId, picked]))).rows;
  if (rows.length === 0) return { kind: 'none' };
  const input = all(rows, inputOf)?.[0];
  if (!input) return null;
  if (input.expiresAt <= now) return { kind: 'none' };
  // 잠근 뒤의 문장으로 읽는다. 위의 SELECT에 합치면 잠금을 기다리기 전의 모습을 읽는다.
  if (forgets && (await db.query(`SELECT 1 WHERE ${forgottenSql('$1')}`, [input.jobId])).rows.length) return { kind: 'none' };
  const cancels = (await db.query<Record<string, unknown>>(`${CANCEL_SELECT} WHERE input_job_id = $1`, [input.jobId])).rows;
  if (cancels.length) {
    const cancel = all(cancels, cancelOf)?.[0];
    return cancel ? { kind: 'cancelled', cancel } : null;
  }
  if (input.outcome === 'refused' || input.outcome === 'lapsed') return { kind: 'none' };
  return { kind: 'input', input };
}
export async function cancelByMessage(db: Db, messageId: string): Promise<CancelJob | null | undefined> {
  const rows = (await db.query<Record<string, unknown>>(`${CANCEL_SELECT} WHERE message_id = $1`, [messageId])).rows;
  if (rows.length === 0) return undefined;
  return all(rows, cancelOf)?.[0] ?? null;
}
// 취소 하나를 적는다. 같은 메시지나 같은 입력의 취소가 이미 있으면 쓰지 않고 false다.
export async function insertCancel(db: Db, spec: { inputJobId: string; messageId: string }, now: number, jobId: string = randomUUID()): Promise<boolean> {
  const requestDigest = digestOf(cancelBody({ jobId, inputJobId: spec.inputJobId }));
  const rows = (await db.query("INSERT INTO front_input_cancels(job_id,input_job_id,message_id,request_digest,state,created_at) VALUES ($1,$2,$3,$4,'open',$5)"
    + ' ON CONFLICT DO NOTHING RETURNING job_id', [jobId, spec.inputJobId, spec.messageId, requestDigest, now])).rows;
  return rows.length === 1;
}

export type InputTable = 'front_input_jobs' | 'front_input_cancels' | 'front_input_forgets';
// 봉투를 싣기 전에 그 봉투의 시한을 적는다(낮추지 않는다). 적지 못하면 싣지 않는다: 시한을 모르는 봉투가 나가면 lapsed 판정이 이르다.
export async function raiseSent(db: Db, table: InputTable, jobId: string, expiresAt: number): Promise<boolean> {
  const rows = (await db.query(`UPDATE ${table} SET last_expires_at = GREATEST(COALESCE(last_expires_at, 0), $2) WHERE job_id = $1 AND state = 'open' RETURNING job_id`,
    [jobId, expiresAt])).rows;
  return rows.length === 1;
}
// 확정은 한 번뿐이다. 이미 확정된 행이면 false(앞선 확정이 이긴다).
export async function settleJob(db: Db, table: InputTable, jobId: string, outcome: InputOutcome | CancelOutcome | ForgetOutcome, now: number): Promise<boolean> {
  const rows = (await db.query(`UPDATE ${table} SET state = 'confirmed', outcome = $2, settled_at = $3 WHERE job_id = $1 AND state = 'open' RETURNING job_id`,
    [jobId, outcome, now])).rows;
  return rows.length === 1;
}

// 현관이 아는 실행 세대: 033의 행과 032의 released 확정 행(release_commit의 execution_generation) 중 큰 값. 둘 다 없으면 모름이다.
// 읽지 못하면 던진다(모르는 값을 지어내지 않는다).
export async function knownExecutionGeneration(db: Db): Promise<GenerationAuthority> {
  const row = (await db.query<{ seen: string | null; released: string | null }>("SELECT (SELECT generation::text FROM front_execution_generation) AS seen,"
    + " (SELECT max(execution_generation)::text FROM front_link_jobs WHERE action = 'release_commit' AND outcome = 'released') AS released")).rows[0];
  const values = [row?.seen ?? null, row?.released ?? null].map(value => count(value, 1));
  if (values.some(value => value === undefined)) throw new Error('execution_generation_malformed');
  const known = values.filter((value): value is number => typeof value === 'number');
  return known.length ? { known: true, current: Math.max(...known), prepared: null } : { known: false };
}
// 본 값을 적는다. 이미 같거나 큰 값이 있으면 아무것도 바꾸지 않는다(033 트리거도 낮추기를 거절한다).
export async function raiseExecutionGeneration(db: Db, generation: number, now: number): Promise<boolean> {
  const rows = (await db.query('INSERT INTO front_execution_generation(singleton,generation,observed_at) VALUES (true,$1,$2)'
    + ' ON CONFLICT (singleton) DO UPDATE SET generation = EXCLUDED.generation, observed_at = EXCLUDED.observed_at'
    + ' WHERE front_execution_generation.generation < EXCLUDED.generation RETURNING generation', [generation, now])).rows;
  return rows.length === 1;
}
