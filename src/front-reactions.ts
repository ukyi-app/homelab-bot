// 현관이 부탁받은 말에 다는 반응. 받으면 👀, 답의 마지막 쪽이 게시로 확정되면 👀를 지우고 ✅를 단다. 답 없이 끝나면 👀만 지운다.
// 취소도 글 대신 반응으로 알린다: "취소"라고 쓴 말에 ✅, 거둔 부탁에 🚫.
// 접수대(front-olive-desk.ts)는 입력과 함께 행 하나만 적고, 반응 요청은 이 모듈의 루프만 보낸다. 그래서 반응이 느리거나 실패해도 부탁이 감독으로 가는 일은 기다리지 않는다.
// 끝났는지는 옮겨 적지 않고 입력·취소·답 글의 표(033·034)에서 읽는다. 봇이 꺼진 사이나 대조로 확정된 답도 다음 바퀴가 같은 판단으로 정리한다.
import { randomUUID } from 'node:crypto';
import { DiscordRejected, DiscordUnauthorized, RateLimited } from './contracts.js';
import type { Database } from './database.js';
import type { DiscordRest } from './discord.js';
import { FOLLOW_UP_MS, inputById, inputByMessage, inputScope, lockInput, PASSED_OVER_AFTER_MS, withdrawnSql } from './front-input-jobs.js';
import type { ControlRow, InputJob } from './front-input-jobs.js';
import { LEARN_MARK_KEY } from './front-learn-types.js';
import { REPLY_NOTICE_TEXT } from './front-reply-notice.js';
import { eraseAskSql, eraseNoticeKeySql, shownNoticeSql } from './front-shown.js';
import type { EraseAskState } from './front-shown.js';
import { errorInfo } from './log.js';
import type { Log } from './log.js';
import { REACTIONS } from './reactions.js';
import { STOP_GATED_KEY } from './store.js';
import type { Store } from './store.js';

// answered는 취소를 적은 "취소" 말에도 단다.
export const FRONT_MARKS = Object.freeze({ received: REACTIONS.received[0], answered: '✅', withdrawn: '🚫' });
// 👀를 달지 못할 때 대신 내는 접수 글.
export const ACCEPTED_TEXT = '부탁을 받았어요.';
// 취소 말에 ✅를 달지 못할 때 대신 내는 글. 답장으로 단 취소는 마지막 부탁이 아닐 수 있어 글이 따로다.
export const CANCELLED_TEXT = '마지막 부탁의 취소를 적었어요.';
export const CANCELLED_REPLIED_TEXT = '답장하신 부탁의 취소를 적었어요.';
// 답이나 안내가 이미 나갔거나 전에 취소한 부탁을 취소할 때 내는 글. 보내기가 늦어지는 사이 새 부탁이 올 수 있어 취소를 받은 때의 일로만 말한다. 접수대와 아래 루프가 같은 키로 먼저 넣는 쪽이 이기므로 두 곳의 글이 같아야 한다.
export const CANCELLED_AFTER_TEXT = '취소를 받았을 때 제 기록의 마지막 부탁은 이미 답이나 안내가 나갔거나 취소한 상태였어요. 남은 일이 있으면 멈추도록 취소를 적었어요.';
// "무시해 줘"로 답이 이미 나간 말을 거둘 때의 글. 거둬도 이미 나간 답과 지금 대화에 남은 말은 그대로라 그것까지 말한다.
export const IGNORED_TEXT = '이 말은 앞으로의 답에 쓰지 않아요. 이미 나간 답은 그대로 있고, 오늘 대화에는 새벽 4시까지 남을 수 있어요.';
// 거둔 말에 배움 표시가 있을 때 위의 글 뒤에 붙인다. 반응으로만 알린 취소에는 이 한 줄이 글이 된다.
export const UNLEARNED_TEXT = '그 말에서 배운 문장도 뺐어요.';
// 답이 이미 나간 말을 거둔 글. 접수대와 아래 루프가 이 함수 하나로 짓는다: 같은 키로 먼저 넣는 쪽이 이기므로 따로 지으면 봇이 죽은 때에만 글이 달라진다.
export const cancelledAfterText = ({ ignored, learned }: { ignored?: boolean | undefined; learned?: boolean | undefined }): string => withUnlearned(ignored ? IGNORED_TEXT : CANCELLED_AFTER_TEXT, learned);
const withUnlearned = (text: string, learned: boolean | undefined): string => learned ? `${text} ${UNLEARNED_TEXT}` : text;

// 행은 controls에 둔다. 함정: 머리를 `reaction:`으로 시작하면 옛 대화 경로의 동기화(reactions.ts)가 자기 행으로 읽는다.
const KEY = 'front-reaction:';
// 취소 하나가 알릴 것. 앞 판의 봇은 위의 머리로만 행을 찾으므로 이 행을 읽지 않는다: 그 꼴로 읽으면 취소 말에 접수 표시를 달거나 행을 지운다.
const CANCEL_KEY = 'front-cancel-mark:';
// 접수 글과 취소 글의 발송함 키 머리. 말 입구의 고정 안내와 같다(front-intake.ts).
const ACK_KEY = 'front:';
// 행 하나를 맞추는 동안 쥐는 시간. 요청 둘의 전송 제한보다 길어야 다른 봇이 같은 행을 함께 바꾸지 않는다.
export const LEASE_MS = 30_000;
// 받은 뒤 이 안에 👀(취소 말이면 ✅)를 달지 못하면 글로 대신한다.
export const MARK_WITHIN_MS = 30_000;
// 결과를 모르는 실패를 다시 하는 횟수. 끝의 정리는 더 오래 한다: 놓으면 끝난 부탁에 👀가 남는다.
export const ADD_ATTEMPTS = 3;
export const SETTLE_ATTEMPTS = 16;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 600_000;
// 401을 한 번 받은 전송은 다시 뜰 때까지 모든 요청을 거절한다(discordHttpApi). 정리할 행은 그동안 이 간격으로만 다시 본다.
export const UNAUTHORIZED_RETRY_MS = 60_000;
// 답 없이 넘어간 부탁을 찾는 간격. 답의 누적 이력 전체를 훑는 조회라 바퀴마다 하지 않는다.
export const PASSED_OVER_LOOK_MS = 10_000;
export { FOLLOW_UP_MS };
// 발송함의 거절 안내가 나갔는지 다시 보는 간격. 안내가 끝나지 않으면 만든 지 FOLLOW_UP_MS까지만 기다리고 그때 접수 글을 정한다.
export const NOTICE_LOOK_MS = 5_000;

// 답 글의 갈래. start는 조사나 변경을 시작했다는 알림이라 뒤에 답이 더 온다. failed는 답하지 못했다는 안내다.
export type ReplyKind = 'answer' | 'start' | 'failed';
export const START_MAX_CHARS = 400;
const WORK = '(?:조사|진단|점검|분석|변경|수정|작업|고치기|고치는 일|살펴보기)';
const STARTED = new RegExp(`${WORK}(?:를|을)?\\s*(?:막|바로|지금|방금)?\\s*시작(?:했|할게|하겠|합니다|해요)|${WORK}(?:를|을)\\s*맡(?:겼|길게)`);
const LONGEST = /길면\s*(?:약\s*)?\d+\s*분/;
const WORKING = /조사|진단|고치|변경/;
// 올리브가 답 대신 보내는 고정 글의 앞머리. olive 저장소 src/session/turn-report.ts 의 FAILURE_NOTICES(턴이 오류로 끝남)와
// src/session/input.ts 의 WAITING_NOTICES·BLOCKED_NOTICE(말을 넣지 않음), 감독이 세션이 바뀌며 끊긴 말에 내는 안내다.
const NOT_ANSWERED = ['지금은 답하지 못했어요.', '지금은 답할 수 없어요.', '대화가 새로 시작돼 이 말의 답을 끝내지 못했어요.'];
// 목적 칸(purpose)이 start인 글은 이 판정을 쓰지 않고 시작으로 본다(goalOf). 함정: 목적 칸이 answer여도 답이라고 볼 수 없다. 시작 알림까지 answer로
// 보내는 감독이 있다. 그 시작 알림은 모델이 쓰므로 본체 지시가 넣으라는 말(시작했다는 것,
// 길면 몇 분)로 알아본다. 못 알아보면 ✅가 조사가 끝나기 전에 달리고, 답을 시작 알림으로 잘못 보면 ✅ 없이 FOLLOW_UP_MS 뒤 👀만 지워진다.
export function replyKind(text: string): ReplyKind {
  const said = text.trim();
  if (said === REPLY_NOTICE_TEXT.secret || NOT_ANSWERED.some(head => said.startsWith(head))) return 'failed';
  if (Array.from(said).length > START_MAX_CHARS) return 'answer';
  return STARTED.test(said) || (LONGEST.test(said) && WORKING.test(said)) ? 'start' : 'answer';
}

// eyes: maybe는 요청을 시작했지만 붙었는지 모른다는 뜻이다. 없는 반응을 지우는 것은 무해하므로 끝에서 on과 똑같이 지운다.
// seen: 👀가 붙은 것을 확인했다. told: 접수 글로 대신했거나, 답이나 안내, 시작 글이 이미 보여 대신할 까닭이 없었다. seen과 told가 둘 다 없으면 접수를 알린 적이 없다.
// 함정: told가 있으면 기다리는 동안 👀를 다시 달지 않는다. quiet가 기대는 규칙이고, 앞 판의 봇도 이 칸을 같은 뜻으로 읽는다.
// eyes로는 알 수 없다: 👀를 지운 뒤 ✅만 다시 하는 행도 eyes는 none이다.
// owed: 👀를 포기한 까닭. 거절 안내가 나가는지 기다리느라 접수 글을 아직 정하지 못했다. 그동안 👀를 다시 달지 않는다.
// kinds: 보통 답이 아닌 답 글의 작업 ID와 갈래.
interface Row { channel: string; since: number; next: number; attempt: number; eyes: 'none' | 'maybe' | 'on'; seen?: boolean; told?: boolean; owed?: FallbackReason; kinds?: Record<string, ReplyKind> }

// 취소 말 하나의 행. message는 키에 있고 input은 거둔 부탁의 작업 ID, target은 🚫를 달 말이다. 경보가 맡긴 진단에는 부탁한 말이 없어 null이다.
// step: text는 글로만 알릴 취소의 글, ack는 취소 말의 ✅, target은 거둔 부탁의 🚫, retract는 글로 대신한 뒤 붙었을 수 있는 ✅를 지우는 것이다. 🚫는 ✅가 붙은 뒤에만 단다:
// 글로 대신한 취소에 🚫까지 보이면 하나의 취소를 두 번 알린다. maybe는 ✅ 요청을 시작했지만 붙었는지 모른다는 뜻이다. replied는 답장으로 단 취소다.
// ignored는 "무시해 줘"로 단 취소다. learned는 취소를 적을 때 거둔 말에 배움 표시가 있었다는 뜻이다: 표시의 행은 취소를 본 다른 루프가 지우므로 글을 낼 때 다시 읽으면 늦다.
interface CancelRow { channel: string; input: string; target: string | null; since: number; next: number; attempt: number; step: 'text' | 'ack' | 'target' | 'retract'; maybe?: boolean; replied?: true; ignored?: true; learned?: true }

// 접수한 말의 첫 행. 입력을 새로 넣는 문장이 함께 넣는다(insertInput). 이미 정리한 말이 다시 와도 새 행이 생기지 않는다.
export function receivedMark(message: { id: string; channel: string }, now: number): ControlRow {
  const row: Row = { channel: message.channel, since: now, next: 0, attempt: 0, eyes: 'none' };
  return { key: KEY + message.id, value: row };
}
// 아직 나가지 않은 접수 글을 거두고, 그 말을 접수를 알린 적 없는 것으로 되돌린다. 거절 안내를 넣는 트랜잭션이 부른다(front-refused-notice.ts):
// 둘 다 보이면 서로 어긋난다. 안내가 막히면 아래 루프가 접수 글을 다시 정한다. 이미 보내기 시작한 접수 글은 그대로 둔다.
export async function takeBackAck(tx: Pick<Database, 'query'>, message: { id: string; channel: string }, now: number): Promise<void> {
  const taken = (await tx.query("DELETE FROM outbox WHERE idempotency_key = $1 AND state = 'pending' AND payload->>'content' = $2 RETURNING id",
    [ACK_KEY + message.id, ACCEPTED_TEXT])).rows.length;
  if (!taken) return;
  const mark = receivedMark(message, now);
  await tx.query("INSERT INTO controls(key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = controls.value - 'told'", [mark.key, JSON.stringify(mark.value)]);
}
// 보통 답이 아닌 답 글을 적는다. 글은 발송기의 메모리에만 있으므로 보내기 전에 발송기가 부른다.
export async function noteReplyKind(db: Pick<Database, 'query'>, message: string, jobId: string, kind: ReplyKind): Promise<void> {
  if (kind === 'answer') return;
  await db.query("UPDATE controls SET value = value || jsonb_build_object('kinds', COALESCE(value->'kinds', '{}'::jsonb) || jsonb_build_object($2::text, $3::text)) WHERE key = $1",
    [KEY + message, jobId, kind]);
}

export interface Reply { jobId: string; purpose: string; state: string; outcome: string | null; receivedAt: number; settledAt: number | null }
// erase: 지우기 확인 글이 어디까지 갔는가. 그 글은 답 글의 표에 없지만, 나갔으면 나간 답으로, 막혔으면 막힌 답으로 본다.
interface Facts { expiresAt: number; ended: boolean; withdrawn: boolean; revoked: boolean; erase: EraseAskState | null; replies: Reply[] }
// cleared와 withdrawn은 둘 다 👀만 지운다. withdrawn은 관리자가 거뒀거나 권한이 없어진 끝이라 접수를 알린 적이 없어도 글로 알리지 않는다.
// quiet는 👀만 지우고 행은 남긴다: 목적 칸이 start인 글이 나간 부탁은 두 시간 뒤에도, 답 하나가 막힌 뒤에도 답이 더 올 수 있고, 그때 행이 없으면 ✅를 달 자리가 없다.
type Goal = 'waiting' | 'answered' | 'quiet' | 'cleared' | 'withdrawn';

// 답 글의 갈래를 정한다. 목적 칸으로 시작을 알린 부탁의 뒤 글은 낱말로 시작이라고 보지 않는다: 결과에도 "조사를 시작했을 때"가 들어간다.
export function kindsOf<K extends string = ReplyKind>(facts: Pick<Facts, 'replies'>, row: { kinds?: Record<string, K> } | undefined): { announcedAt: number; kindOf: (reply: Reply) => K | ReplyKind } {
  const announcedAt = Math.min(...facts.replies.filter(reply => reply.purpose === 'start' && reply.outcome === 'posted').map(reply => reply.receivedAt));
  return { announcedAt, kindOf: reply => {
    if (reply.purpose === 'start') return 'start';
    const kind = row?.kinds?.[reply.jobId] ?? 'answer';
    return kind === 'start' && reply.receivedAt >= announcedAt ? 'answer' : kind;
  } };
}
const calledOff = (facts: Facts | undefined): boolean => !facts || facts.revoked || facts.withdrawn;
function goalOf(facts: Facts | undefined, row: Row, passedOver: boolean, now: number): Goal {
  // 거둔 부탁에는 그사이 게시된 답이 있어도 ✅를 달지 않는다.
  if (!facts || calledOff(facts)) return 'withdrawn';
  const { announcedAt, kindOf } = kindsOf(facts, row);
  const open = facts.replies.some(reply => reply.state === 'open');
  // posted는 마지막 쪽까지 sent일 때만 적힌다(front-reply-sender.ts).
  if (!open && (facts.erase === 'asked' || facts.replies.some(reply => reply.outcome === 'posted' && kindOf(reply) === 'answer'))) return 'answered';
  if (facts.ended) return 'cleared';
  if (open) return 'waiting';
  if (now >= facts.expiresAt) return 'cleared';
  if (facts.erase === 'asking') return 'waiting';
  const over = announcedAt < Infinity ? 'quiet' : 'cleared';
  if (facts.erase || facts.replies.some(reply => kindOf(reply) !== 'start')) return over;
  if (!facts.replies.length) return passedOver ? 'cleared' : 'waiting';
  // 뒤의 답을 기다릴 까닭은 관리자가 본 시작 알림뿐이다. 게시가 거절된 시작 알림은 막힌 답과 같다.
  const started = facts.replies.filter(reply => reply.outcome === 'posted').map(reply => reply.settledAt ?? 0);
  return started.length && now - Math.max(...started) < FOLLOW_UP_MS ? 'waiting' : over;
}

// 관리자에게 보인 글인가. 말의 끝을 세는 질의(front-word-outcomes.ts)와 답장으로 단 취소가 함께 쓴다: 한쪽만 고치면 지표는 끝났다고 세는 부탁이 거둬진다. 인자는 표의 별칭이다.
// posted는 마지막 쪽까지 sent일 때만 적히므로 일부만 나갔거나 나갔는지 모르는 답은 아니다. 거절로 닫힌 뒤에 쪽을 모두 찾은 답은 나간 답이다.
export const shownReplySql = (o: string): string =>
  `(${o}.outcome = 'posted' OR ${o}.outcome = 'refused' AND ${o}.page_count = (SELECT count(*) FROM front_reply_pages p WHERE p.job_id = ${o}.job_id AND p.state = 'sent'))`;
// 답장으로 단 취소와 배우기를 켰을 때의 새 글 "아니" 꼴이 볼 끝: 답이나 실패 안내가 보였다. 함정: 목적 칸이 answer면 낱말로 시작 알림인지 가리지 않는다(replyKind). 답장은 부탁 하나를 고른 것이라,
// "조사를 시작했을 때 이미 복구된 상태였어요" 같은 답을 시작 알림으로 읽으면 끝난 부탁을 거둔다. 대가로 시작 알림까지 answer로 보내는 감독의 부탁은 답장으로 거둘 수 없다.
// 실패 안내는 발송함의 STOP_GATED_KEY 글이다. 접수 글(front:)은 안내가 아니다.
async function endingShown(tx: Pick<Database, 'query'>, input: Pick<InputJob, 'jobId' | 'messageId'>): Promise<boolean> {
  return (await tx.query(`SELECT 1 WHERE EXISTS (SELECT 1 FROM front_output_jobs o WHERE o.input_job_id = $1 AND o.action = 'reply_candidate' AND o.purpose = 'answer' AND ${shownReplySql('o')})`
    + ` OR EXISTS (SELECT 1 FROM outbox n WHERE n.idempotency_key = $2 AND ${shownNoticeSql('n')})`, [input.jobId, STOP_GATED_KEY + input.messageId])).rows.length > 0;
}

// 말마다의 입력과 그 답 글들. 한 문장이라 둘은 같은 때의 값이다. erases는 지우기 확인(FRONT_ERASE_ASK)을 켰는가다. 꺼져 있으면 그 표를 읽지 않는다.
async function readFacts(db: Pick<Database, 'query'>, messages: string[], erases = false): Promise<Map<string, Facts>> {
  const rows = (await db.query<{ message_id: string; expires_at: string; ended: boolean; withdrawn: boolean; revoked: boolean; erase?: EraseAskState | null;
    reply: string | null; purpose: string; state: string; outcome: string | null; received_at: string; settled_at: string | null }>(
    "SELECT i.message_id, i.expires_at::text AS expires_at, (i.outcome IS NOT NULL AND i.outcome <> 'queued') AS ended,"
    + ` ${withdrawnSql('i.job_id')} AS withdrawn,`
    + ' EXISTS (SELECT 1 FROM denied_actors d WHERE d.actor_id = i.actor_id) AS revoked,'
    + (erases ? ` ${eraseAskSql('i.job_id')} AS erase,` : '')
    + ' o.job_id AS reply, o.purpose, o.state, o.outcome, o.received_at::text AS received_at, o.settled_at::text AS settled_at FROM front_input_jobs i'
    + " LEFT JOIN front_output_jobs o ON o.input_job_id = i.job_id AND o.action = 'reply_candidate'"
    + ' WHERE i.message_id = ANY($1::text[])', [messages])).rows;
  const found = new Map<string, Facts>();
  for (const row of rows) {
    let facts = found.get(row.message_id);
    if (!facts) found.set(row.message_id, facts = { expiresAt: Number(row.expires_at), ended: row.ended, withdrawn: row.withdrawn, revoked: row.revoked, erase: row.erase ?? null, replies: [] });
    if (row.reply !== null) facts.replies.push({ jobId: row.reply, purpose: row.purpose, state: row.state, outcome: row.outcome, receivedAt: Number(row.received_at), settledAt: row.settled_at === null ? null : Number(row.settled_at) });
  }
  return found;
}

// 취소를 적는 트랜잭션이 취소와 함께 부른다(front-olive-desk.ts). marked는 반응으로 알릴 취소면 true, 답이 이미 나가 글로 알릴 취소면 false다.
// 글로 알릴 취소도 행을 적는다: 글은 접수대가 바로 넣지만, 그 앞에서 봇이 죽으면 Gateway가 같은 말을 다시 주지 않아 아무것도 남지 않는다.
// 함정: 반응 행을 잠근 뒤에 답을 읽어야 한다. 아래 루프는 그 행을 쥔 뒤에만 ✅를 단다. 먼저 쥐었으면 게시된 답이 여기서 보이고, 나중이면 ✅ 직전에 취소를 본다.
// 거꾸로면 ✅가 달린 부탁에 🚫까지 달린다. 입력 행을 잠근 채 불러야 다른 길(#tell, takeBackAck)과 잠그는 차례가 같다.
// 시작 글이 아닌 게시된 글은 실패 안내여도 나간 답으로 본다: 반응을 정리하면 갈래(kinds)가 행과 함께 사라져, 곧바로 취소했는지에 따라 알리는 꼴이 달라진다.
// learns는 배우기를 켰는가다. 꺼져 있으면 남은 배움 표시를 읽지 않는다.
export async function markCancelled(tx: Pick<Database, 'query'>, cancel: { id: string; channel: string; replied?: true; unlessAnswered?: true; ignored?: true; learns: boolean; erases?: boolean },
  input: Pick<InputJob, 'jobId' | 'messageId' | 'source'>, now: number): Promise<{ marked: boolean; learned: boolean }> {
  const row = (await tx.query<{ value: Row }>('SELECT value FROM controls WHERE key = $1 FOR UPDATE', [KEY + input.messageId])).rows[0]?.value;
  const facts = (await readFacts(tx, [input.messageId], cancel.erases)).get(input.messageId);
  if (!facts) throw new Error('front_input_jobs_malformed');
  const { kindOf } = kindsOf(facts, row);
  const answered = facts.erase === 'asked' || (cancel.replied || cancel.unlessAnswered ? facts.erase === 'noticed' || await endingShown(tx, input) : facts.replies.some(reply => reply.outcome === 'posted' && kindOf(reply) !== 'start'));
  const learned = cancel.learns && (await tx.query('SELECT 1 FROM controls WHERE key = $1', [LEARN_MARK_KEY + input.messageId])).rows.length > 0;
  const mark: CancelRow = { channel: cancel.channel, input: input.jobId, target: input.source === 'admin' ? input.messageId : null, since: now, next: 0, attempt: 0, step: answered ? 'text' : 'ack',
    ...(cancel.replied ? { replied: true } : {}), ...(cancel.ignored ? { ignored: true } : {}), ...(learned ? { learned: true } : {}) };
  await tx.query('INSERT INTO controls(key, value) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING', [CANCEL_KEY + cancel.id, JSON.stringify(mark)]);
  return { marked: !answered, learned };
}

// 접수 글을 낼 자리인가. no: 관리자가 이 부탁의 답 글이나 거절 안내를 봤거나 부탁을 거뒀다. 그 뒤에 온 접수 글은 새 부탁을 받은 것처럼 읽힌다.
// later: 거절 안내가 발송함에서 끝나지 않았다. 지금 접수 글을 내면 둘 다 나갈 수 있고, 안내를 본 것으로 치면 안내가 막혔을 때 아무것도 남지 않는다.
// 막힌 안내(blocked)는 다시 나가지 않으므로 없는 것과 같다. 기다릴 만큼 기다린 안내는 바깥 글 ID로 가른다: 있으면 게시됐고 확정만 못 한 것이다.
// 없으면 보였는지 알 수 없어 접수 글을 낸다. 안내가 실제로는 나갔거나 뒤늦게 나가 둘 다 보일 수 있지만, 아무것도 남지 않는 것보다 낫다.
// 지우기 확인을 켰으면(erases) 확인 글도 답 글로, 그것을 띄우지 못했다는 안내도 거절 안내로 본다.
async function ackDue(tx: Pick<Database, 'query'>, input: InputJob, now: number, erases = false): Promise<'yes' | 'no' | 'later'> {
  const { closed, state, posted, created_at: created } = (await tx.query<{ closed: boolean; state: string | null; posted: boolean; created_at: string | null }>(
    `SELECT (${withdrawnSql('$1')} OR EXISTS (SELECT 1 FROM denied_actors WHERE actor_id = $3)`
    + " OR EXISTS (SELECT 1 FROM front_output_jobs o JOIN front_reply_pages p ON p.job_id = o.job_id WHERE o.input_job_id = $1 AND p.state = 'sent')" + (erases ? ` OR ${eraseAskSql('$1')} IS NOT DISTINCT FROM 'asked'` : '') + ') AS closed,'
    + ` n.state, n.external_id IS NOT NULL AS posted, n.created_at::text AS created_at FROM (SELECT 1) one LEFT JOIN outbox n ON n.idempotency_key = ${erases ? `COALESCE(${eraseNoticeKeySql('$1')}, $2)` : '$2'}`,
    [input.jobId, STOP_GATED_KEY + input.messageId, input.actorId])).rows[0]!;
  if (closed || state === 'sent') return 'no';
  if (state === null || state === 'blocked') return 'yes';
  if (now - Number(created) < FOLLOW_UP_MS) return 'later';
  return posted ? 'no' : 'yes';
}

// 다른 키의 값을 숫자로 바꾸지 않게 형 변환은 CASE 안에서만 한다(실행기는 WHERE의 차례를 보장하지 않는다).
export const DUE = "CASE WHEN jsonb_typeof(value->'next') = 'number' THEN (value->>'next')::bigint <= $1 ELSE false END";
const FALLBACK_REASONS = ['forbidden', 'not_found', 'rejected', 'rate_limited', 'unauthorized', 'unknown', 'ended'] as const;
type FallbackReason = typeof FALLBACK_REASONS[number];
// 👀는 못 달았어도 끝에 ✅는 달 수 있는 까닭. 그 밖에는 채널이 반응을 거절했거나 이미 끝난 부탁이다.
const ANSWER_MARK_POSSIBLE: ReadonlySet<FallbackReason> = new Set(['rate_limited', 'unauthorized']);
// add_cancelled와 remove_cancelled는 취소 말의 ✅, add_withdrawn은 거둔 부탁의 🚫다.
const OPS = ['add_received', 'remove_received', 'add_answered', 'add_cancelled', 'remove_cancelled', 'add_withdrawn'] as const;
type Op = typeof OPS[number];
const RESULTS = ['ok', 'rejected', 'abandoned'] as const;
type Result = typeof RESULTS[number];

export interface FrontReactionPorts {
  db: Pick<Database, 'query' | 'transaction'>;
  store: Pick<Store, 'enqueue' | 'discordPauseUntil' | 'recordRateLimit'>;
  // 첫 READY 뒤에만 있다. 함정: 답 발송·수신과 전송(discordHttpApi)을 나눠 써야 한다. 함께 쓰면 반응이 받은 401 하나로 답 발송과 수신까지 멈춘다.
  discord: () => Pick<DiscordRest, 'addReaction' | 'removeOwnReaction'> | undefined;
  now: () => number;
  log: Log;
  // 배우기(FRONT_LEARN)를 켰는가.
  learns?: boolean;
  // 지우기 확인(FRONT_ERASE_ASK)을 켰는가.
  erases?: boolean;
}
interface Held<R extends Row | CancelRow = Row> { key: string; message: string; row: R; lease: string }
type Rest = Pick<DiscordRest, 'addReaction' | 'removeOwnReaction'>;

export class FrontReactions {
  readonly #fallbacks = new Map<FallbackReason, number>();
  readonly #results = new Map<string, number>();
  #passedOver: ReadonlySet<string> = new Set();
  #passedOverAt = -Infinity;
  constructor(private readonly ports: FrontReactionPorts) {}

  // 한 바퀴에 말 하나만 맞춘다: 요청이 줄줄이 시간을 넘겨도 루프가 종료 신호를 제때 본다. 맞출 말이 있었으면 true.
  async step(): Promise<boolean> {
    const rest = this.ports.discord();
    if (!rest) return false;
    const now = this.ports.now();
    const due = (await this.ports.db.query<{ key: string; value: Row | CancelRow }>(`SELECT key, value FROM controls WHERE (key LIKE '${KEY}%' OR key LIKE '${CANCEL_KEY}%') AND ${DUE} ORDER BY (value->>'next')::bigint, key`, [now])).rows;
    if (!due.length || await this.ports.store.discordPauseUntil() > now) return false;
    const waiting = due.flatMap(({ key }) => key.startsWith(KEY) ? [key.slice(KEY.length)] : []);
    const facts = waiting.length ? await readFacts(this.ports.db, waiting, this.ports.erases) : new Map<string, never>();
    await this.#lookPassedOver([...facts].flatMap(([message, { replies }]) => replies.length ? [] : [message]), now);
    // 할 때가 먼저 된 말부터 본다. 키 순서로 보면 429를 되풀이해 받는 말 몇이 뒤의 접수와 취소를 계속 밀어낸다.
    for (const { key, value } of due) {
      if (key.startsWith(CANCEL_KEY)) {
        if (await this.#cancelled(rest, key, value as CancelRow)) return true;
        continue;
      }
      const message = key.slice(KEY.length);
      const row = value as Row;
      const goal = goalOf(facts.get(message), row, this.#passedOver.has(message), now);
      if (goal === 'waiting' && (row.eyes === 'on' || row.told)) continue;
      if (goal === 'quiet' && row.eyes === 'none' && row.told) continue;
      // quiet의 told는 지우기 전에 적는다. 👀를 지우는 사이 새 답이 열려 다시 기다리게 돼도 👀를 또 달지 않는다.
      const lease = await this.#claim(key, row, goal === 'quiet' ? { told: true } : goal === 'waiting' && !row.owed ? { eyes: 'maybe' } : {});
      if (lease === null) continue;
      const held = { key, message, row, lease };
      try {
        if (goal === 'waiting') await (row.owed ? this.#tell(held, row.owed, row.eyes) : this.#receive(rest, held));
        // 접수를 알린 적 없이 끝났다. 붙었을 수 있는 👀가 있으면 행이 남아 다음 바퀴가 지운다.
        else if (goal === 'cleared' && !row.seen && !row.told) await this.#tell(held, row.owed ?? 'ended', row.eyes);
        else await this.#settle(rest, held, goal);
      }
      catch (error) { this.ports.log('front_reaction_failed', errorInfo(error)); }
      return true;
    }
    return false;
  }

  metrics(): string {
    return FALLBACK_REASONS.map(reason => `homelab_bot_front_ack_fallback_total{reason="${reason}"} ${this.#fallbacks.get(reason) ?? 0}\n`).join('')
      + OPS.flatMap(op => RESULTS.map(result => `homelab_bot_front_reaction_total{op="${op}",result="${result}"} ${this.#results.get(`${op}|${result}`) ?? 0}\n`)).join('');
  }

  // 답 없이 넘어간 입력은 감독이 알려 오지 않아 뒤의 입력에 온 답 글(시작 글도)로 안다. 판단과 여유는 waitingInputs(front-input-jobs.ts)와 같다.
  async #lookPassedOver(unanswered: string[], now: number): Promise<void> {
    if (!unanswered.length || now - this.#passedOverAt < PASSED_OVER_LOOK_MS) return;
    this.#passedOver = new Set((await this.ports.db.query<{ message_id: string }>('SELECT message_id FROM front_input_jobs WHERE message_id = ANY($1::text[])'
      + ' AND settled_at < (SELECT max(i.created_at) FROM front_output_jobs o JOIN front_input_jobs i ON i.job_id = o.input_job_id'
      + " WHERE o.action = 'reply_candidate' AND o.received_at <= $2)", [unanswered, now - PASSED_OVER_AFTER_MS])).rows.map(row => row.message_id));
    this.#passedOverAt = now;
  }

  // 행을 쥔다. 👀를 달 때는 붙었을 수 있다고 먼저 적는다: 요청 뒤에 죽어도 끝에서 지운다.
  // 발송기(noteReplyKind)와 거절 안내(takeBackAck)는 행을 읽은 뒤 입력과 답 글의 상태를 읽기 전에 행을 바꿀 수 있다. 행 전체가 읽은 그대로일 때만 쥔다:
  // 옛 행과 새 상태를 합치면 실패 안내가 답으로 보이거나, 거둔 접수 글을 알린 것으로 쳐 아무 글도 남지 않는다. 바뀌었으면 다음 바퀴가 새로 판단한다.
  async #claim<R extends Row | CancelRow>(key: string, row: R, patch: Partial<R>): Promise<string | null> {
    const now = this.ports.now();
    const lease = randomUUID();
    const held = (await this.ports.db.query('UPDATE controls SET value = value || $3::jsonb WHERE key = $1 AND value = $2::jsonb RETURNING key',
      [key, JSON.stringify(row), JSON.stringify({ next: now + LEASE_MS, lease, ...patch })])).rows.length === 1;
    return held ? lease : null;
  }
  // 이 바퀴가 바꾼 칸만 덮는다. kinds는 그 사이 발송기가 더했을 수 있다.
  async #write<R extends Row | CancelRow>(held: Held<R>, patch: Partial<R>, db: Pick<Database, 'query'> = this.ports.db): Promise<boolean> {
    return (await db.query("UPDATE controls SET value = (value - 'lease') || $3::jsonb WHERE key = $1 AND value->>'lease' = $2 RETURNING key",
      [held.key, held.lease, JSON.stringify(patch)])).rows.length === 1;
  }
  async #drop(held: Pick<Held, 'key' | 'lease'>, db: Pick<Database, 'query'> = this.ports.db): Promise<boolean> {
    return (await db.query("DELETE FROM controls WHERE key = $1 AND value->>'lease' = $2 RETURNING key", [held.key, held.lease])).rows.length === 1;
  }

  async #receive(rest: Pick<DiscordRest, 'addReaction'>, held: Held): Promise<void> {
    const { row } = held;
    try { await rest.addReaction(row.channel, held.message, FRONT_MARKS.received); } catch (error) {
      const missed = await this.#missed(error, row, 'add_received');
      const eyes = missed.unsure ? 'maybe' : row.eyes;
      if (missed.tell) return this.#tell(held, missed.tell, eyes);
      await this.#write(held, { eyes, attempt: missed.attempt, next: missed.next });
      return;
    }
    this.#count('add_received', 'ok');
    await this.#write(held, { eyes: 'on', seen: true, attempt: 0, next: 0 });
  }

  // 접수의 👀와 취소 말의 ✅를 달지 못했다. tell은 글로 대신할 까닭이고, 없으면 next에 다시 한다. unsure는 붙었을 수 있다는 뜻이다.
  async #missed(error: unknown, row: Pick<Row, 'since' | 'attempt'>, op: Op): Promise<{ unsure: boolean; tell: FallbackReason } | { unsure: boolean; tell?: undefined; next: number; attempt: number }> {
    if (error instanceof DiscordRejected) {
      this.#count(op, 'rejected');
      return { unsure: false, tell: error.status === 403 ? 'forbidden' : error.status === 404 ? 'not_found' : 'rejected' };
    }
    // 글은 다른 전송으로 나가므로 반응만 401이면 닿는다. 토큰이 정말 죽었으면 글도 발송함에서 기다린다.
    if (error instanceof DiscordUnauthorized) return { unsure: false, tell: 'unauthorized' };
    if (error instanceof RateLimited) {
      // 전체 제한에는 대신할 글도 나가지 못한다. 풀린 뒤 반응을 단다.
      const until = await this.#limited(error);
      return !error.global && until > row.since + MARK_WITHIN_MS ? { unsure: false, tell: 'rate_limited' } : { unsure: false, next: until, attempt: row.attempt };
    }
    const attempt = row.attempt + 1;
    const next = this.ports.now() + retryAfter(attempt);
    return attempt >= ADD_ATTEMPTS || next > row.since + MARK_WITHIN_MS ? { unsure: true, tell: 'unknown' } : { unsure: true, next, attempt };
  }

  // 취소 하나를 한 걸음 옮긴다. 다른 봇이 쥐었으면 false다. 다시 떠도 같은 걸음부터 한다: 이미 달린 반응을 또 달거나 없는 반응을 지우는 것은 무해하다.
  // 거둔 부탁의 👀는 그 부탁의 행이 따로 지운다.
  async #cancelled(rest: Rest, key: string, row: CancelRow): Promise<boolean> {
    const lease = await this.#claim(key, row, row.step === 'ack' ? { maybe: true } : {});
    if (lease === null) return false;
    // 켜져 있을 때 적힌 취소를 꺼진 봇이 이어받을 수 있다. 행을 쥐는 대조가 저장된 행 전체를 보므로 쥔 뒤에 지운다.
    if (!this.ports.learns) { delete row.learned; delete row.ignored; }
    const held: Held<CancelRow> = { key, message: key.slice(CANCEL_KEY.length), row, lease };
    try {
      if (row.step === 'retract') {
        if (await this.#request(held, 'remove_cancelled', () => rest.removeOwnReaction(row.channel, held.message, FRONT_MARKS.answered), { absent: true })) await this.#drop(held);
      } else if (await this.#revoked(row.input)) await this.#drop(held);
      else if (row.step === 'text') await this.#tellCancelled(held, null, false);
      else if (row.step === 'ack') await this.#acknowledge(rest, held);
      else if (row.target === null || await this.#request(held, 'add_withdrawn', () => rest.addReaction(row.channel, row.target!, FRONT_MARKS.withdrawn))) await this.#drop(held);
    } catch (error) { this.ports.log('front_reaction_failed', errorInfo(error)); }
    return true;
  }
  async #acknowledge(rest: Rest, held: Held<CancelRow>): Promise<void> {
    const { row } = held;
    try { await rest.addReaction(row.channel, held.message, FRONT_MARKS.answered); } catch (error) {
      const missed = await this.#missed(error, row, 'add_cancelled');
      const maybe = missed.unsure || row.maybe === true;
      if (missed.tell) return this.#tellCancelled(held, missed.tell, maybe);
      await this.#write(held, { maybe, attempt: missed.attempt, next: missed.next });
      return;
    }
    this.#count('add_cancelled', 'ok');
    const next: Partial<CancelRow> = { step: 'target', attempt: 0, next: 0 };
    if (!row.learned) { await this.#write(held, next); return; }
    // ✅가 붙었으므로 이 말에 대신할 글은 더 나가지 않는다. 그래서 대신하는 글과 같은 키를 써도 겹치지 않고, 다시 떠도 한 번만 나간다.
    await this.ports.db.transaction(async tx => {
      const input = await inputById(tx, row.input);
      if (!input) throw new Error('front_input_jobs_malformed');
      if (await this.#write(held, next, tx)) await this.#enqueue(tx, held.message, input, UNLEARNED_TEXT);
    });
  }
  // 취소 글을 낸다. 행의 끝과 글을 한 트랜잭션에 적고 키가 접수대의 글과 같아 다시 떠도 한 번만 나간다. reason은 ✅를 대신할 때의 까닭이다.
  async #tellCancelled(held: Held<CancelRow>, reason: FallbackReason | null, maybe: boolean): Promise<void> {
    const told = await this.ports.db.transaction(async tx => {
      const input = await inputById(tx, held.row.input);
      if (!input) throw new Error('front_input_jobs_malformed');
      if (!await (maybe ? this.#write(held, { step: 'retract', attempt: 0, next: 0 }, tx) : this.#drop(held, tx))) return false;
      await this.#enqueue(tx, held.message, input, !reason ? cancelledAfterText(held.row) : withUnlearned(held.row.replied ? CANCELLED_REPLIED_TEXT : CANCELLED_TEXT, held.row.learned));
      return true;
    });
    if (told && reason) this.#fellBack(reason);
  }
  async #revoked(jobId: string): Promise<boolean> {
    return (await this.ports.db.query('SELECT 1 FROM front_input_jobs i JOIN denied_actors d ON d.actor_id = i.actor_id WHERE i.job_id = $1', [jobId])).rows.length > 0;
  }
  // 대신하는 글. 게시자가 보내기 직전에 지금 정책으로 다시 인가하고 판을 덮어쓴다.
  async #enqueue(tx: Database, message: string, input: InputJob, content: string): Promise<void> {
    await this.ports.store.enqueue({ key: ACK_KEY + message, actor: input.actorId, scope: inputScope(input), revision: 'at-send',
      payload: { kind: 'message', channel: input.channelId, content, classification: 'safe_summary', replyTo: message } }, tx);
  }
  #fellBack(reason: FallbackReason): void {
    this.#fallbacks.set(reason, (this.#fallbacks.get(reason) ?? 0) + 1);
    this.ports.log('front_ack_fallback', { reason });
  }

  // 접수 글로 대신한다. 행의 표시와 글을 한 트랜잭션에 적고 글의 키가 말마다 하나라, 다시 떠도 한 번만 나간다. 답이나 안내가 이미 보였으면 표시만 한다.
  // 거절 안내가 아직 끝나지 않았으면 행을 두고 다음에 다시 본다.
  async #tell(held: Held, reason: FallbackReason, eyes: Row['eyes']): Promise<void> {
    // 지울 👀도 달 ✅도 없으면 행을 남길 까닭이 없다.
    const done = eyes === 'none' && !ANSWER_MARK_POSSIBLE.has(reason);
    const told = await this.ports.db.transaction(async tx => {
      const input = await inputByMessage(tx, held.message);
      if (!input) throw new Error('front_input_jobs_malformed');
      // 감독의 거절이 같은 때 적히면 거절 안내와 접수 글이 서로를 보지 못하고 둘 다 나간다. 입력 행을 잠가 차례를 세운다.
      // 잠그기 전에 읽은 input에서는 바뀌지 않는 칸만 쓴다.
      await lockInput(tx, input.jobId);
      const now = this.ports.now();
      const due = await ackDue(tx, input, now, this.ports.erases);
      if (due === 'later') {
        // 끝난 부탁은 까닭을 적지 않는다: 그사이 새 답이 열리면 👀를 다시 단다.
        await this.#write(held, { eyes, next: now + NOTICE_LOOK_MS, ...(reason === 'ended' ? {} : { owed: reason }) }, tx);
        return false;
      }
      if (!await (done ? this.#drop(held, tx) : this.#write(held, { told: true, eyes, attempt: 0, next: 0 }, tx)) || due === 'no') return false;
      await this.#enqueue(tx, held.message, input, ACCEPTED_TEXT);
      return true;
    });
    if (told) this.#fellBack(reason);
  }

  // 👀를 지우고, 답했으면 ✅를 단 뒤 행을 지운다(quiet면 남긴다). 중간에 죽으면 처음부터 다시 해도 결과가 같다.
  async #settle(rest: Rest, held: Held, goal: Exclude<Goal, 'waiting'>): Promise<void> {
    const { row, message } = held;
    const quiet = goal === 'quiet';
    if (row.eyes !== 'none' && !await this.#request(held, 'remove_received', () => rest.removeOwnReaction(row.channel, message, FRONT_MARKS.received),
      { patch: { eyes: row.eyes }, absent: row.eyes === 'maybe', keep: quiet })) return;
    if (quiet) { await this.#write(held, { eyes: 'none', attempt: 0, next: 0 }); return; }
    // 👀를 지우는 요청을 기다리는 사이 관리자가 부탁을 거뒀을 수 있다.
    if (goal === 'answered' && !calledOff((await readFacts(this.ports.db, [message], this.ports.erases)).get(message))
      && !await this.#request(held, 'add_answered', () => rest.addReaction(row.channel, message, FRONT_MARKS.answered), { patch: { eyes: 'none' } })) return;
    await this.#drop(held);
  }
  // 다음으로 넘어가도 되면 true. 아니면 다시 할 때(patch도 함께)를 적었거나 행을 놓았다. keep이면 횟수를 다 써도 놓지 않고 처음부터 다시 센다.
  // absent는 지울 반응이 처음부터 없었을 수 있다는 뜻이다.
  async #request<R extends Row | CancelRow>(held: Held<R>, op: Op, send: () => Promise<void>, { patch, absent = false, keep = false }: { patch?: Partial<R>; absent?: boolean; keep?: boolean } = {}): Promise<boolean> {
    const again = (next: number, attempt = held.row.attempt) => this.#write<Row | CancelRow>(held, { ...patch, attempt, next });
    try { await send(); } catch (error) {
      if (error instanceof DiscordRejected) {
        // 붙었는지 모르던 반응이 없다는 답은 바라던 결과다.
        this.#count(op, absent && error.status === 404 ? 'ok' : 'rejected');
        return true;
      }
      if (error instanceof RateLimited) { await again(await this.#limited(error)); return false; }
      if (error instanceof DiscordUnauthorized) { await again(this.ports.now() + UNAUTHORIZED_RETRY_MS); return false; }
      const attempt = held.row.attempt + 1;
      if (attempt >= SETTLE_ATTEMPTS && keep) await again(this.ports.now() + RETRY_MAX_MS, 0);
      else if (attempt >= SETTLE_ATTEMPTS) { this.#count(op, 'abandoned'); await this.#drop(held); }
      else await again(this.ports.now() + retryAfter(attempt), attempt);
      return false;
    }
    this.#count(op, 'ok');
    return true;
  }
  // 채널 한정 제한은 적지 않는다: 그 기록은 같은 채널의 답 게시까지 멈추는데, 반응과 글의 제한은 따로다.
  async #limited(error: RateLimited): Promise<number> {
    if (error.global) await this.ports.store.recordRateLimit(error);
    return this.ports.now() + Math.max(RETRY_MIN_MS, error.retryAfterMs);
  }
  #count(op: Op, result: Result): void {
    const key = `${op}|${result}`;
    this.#results.set(key, (this.#results.get(key) ?? 0) + 1);
    if (result !== 'ok') this.ports.log('front_reaction_dropped', { op, result });
  }
}
export const retryAfter = (attempt: number) => Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (attempt - 1));
