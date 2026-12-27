// 감독의 답 글을 확정 거절했을 때 관리자에게 내는 고정 안내. 답 글 발송기(front-reply-sender.ts)와 출력 장부(front-replies.ts, 열린 답 글 상한)가 거절을 적는 트랜잭션 안에서 부른다:
// 거절과 안내 행이 함께 커밋되거나 함께 되돌려진다. 보내기는 게시자(DiscordPublisher)가 다른 현관 글과 같은 길로 한다.
// 막힌 글·걸린 값·사유 코드는 싣지 않는다. 여기 있는 고정 글만 나간다.
import type { Database } from './database.js';
import { inputById, inputScope, inputWithdrawn } from './front-input-jobs.js';
import { intakeOpen, readStopLedger } from './stop-ledger.js';
import { STOP_GATED_KEY } from './store.js';
import type { Store } from './store.js';

export const REPLY_NOTICE_TEXT = Object.freeze({
  secret: '답에 비밀로 보이는 값이 섞여 있어 그대로 보내지 않았어요. 값을 빼고 다시 물어봐 주세요.',
  undelivered: '답을 만들었지만 보내지 못했어요. 한 번 더 말해 주세요.',
  partial: '답의 뒷부분을 보내지 못했어요. 한 번 더 말해 주세요.',
});

// 거절 코드마다 낼 안내. null은 내지 않는다. 코드를 더하면 여기에 정하기 전에는 컴파일되지 않는다.
export const REPLY_NOTICES = Object.freeze({
  public_check: 'secret',
  front_reply_too_large: 'undelivered',
  front_reply_item_too_large: 'undelivered',
  front_reply_too_many_pages: 'undelivered',
  reply_malformed: 'undelivered',
  candidate_unavailable: 'undelivered',
  candidate_rejected: 'undelivered',
  page_mismatch: 'undelivered',
  page_blocked: 'undelivered',
  discord_rejected: 'undelivered',
  shape: 'undelivered',
  // 감독은 세대가 바뀐 답을 새 작업으로도 다시 내지 않는다. 여기서 말하지 않으면 답이 조용히 사라진다.
  generation_mismatch: 'undelivered',
  input_expired: 'undelivered',
  // 출력 장부가 받자마자 거절한다. 부를 때는 시작 글이 나간 부탁뿐이다(FrontReplies).
  open_limit: 'undelivered',
  front_reply_partial: 'partial',
  // 나갔는지 모르는 쪽이 있다. 이미 보이는 답에 "보내지 못했어요"라고 말할 수 있어 내지 않는다.
  front_reply_unresolved: null,
  // 보낼 곳을 모른다.
  unknown_input: null,
  input_refused: null,
  // 관리자가 거둔 부탁이다.
  input_withdrawn: null,
  intake_closed: null,
  denied: null,
  conversation: null,
} satisfies Record<string, keyof typeof REPLY_NOTICE_TEXT | null>);
export type ReplyRefusal = keyof typeof REPLY_NOTICES;

// 게시자는 보내기 직전에 지금 정책으로 다시 인가하고 이 칸을 그 판으로 덮어쓴다. 정리 박자의 거절에는 읽어 둔 정책이 없다.
const REVISION_AT_SEND = 'at-send';

export type NoticeStore = Pick<Store, 'enqueue'>;

// 거절을 적은 트랜잭션(tx) 안에서, 그 거절을 적은 뒤에 부른다. 키가 입력 메시지마다 하나라 재시작·같은 답의 다시 내기·같은 입력의
// 다른 답에도 행은 하나다. 넣은 뒤의 정지는 게시자의 발송 시작 기준점(store.dispatchDelivery)이 같은 키 머리로 막는다.
export async function noticeRefusal(tx: Database, store: NoticeStore, job: { jobId: string; inputJobId: string }, code: ReplyRefusal): Promise<void> {
  const notice = REPLY_NOTICES[code];
  if (notice === null) return;
  // 같은 입력의 두 답이 동시에 거절되면 서로를 아직 열린 답으로 보고 둘 다 넘길 수 있다. 입력 행을 잠가 차례를 세운다.
  await tx.query('SELECT 1 FROM front_input_jobs WHERE job_id = $1 FOR UPDATE', [job.inputJobId]);
  const input = await inputById(tx, job.inputJobId);
  // 읽지 못한 행에 던지면 거절까지 되돌려져 같은 답을 끝없이 다시 다룬다. 보낼 곳을 모르는 것으로 본다.
  if (!input || input.outcome === 'refused' || input.outcome === 'lapsed' || await inputWithdrawn(tx, input.jobId)) return;
  // 원장을 읽지 못했으면 넣어 두고 발송 시작 기준점의 판정에 맡긴다.
  const ledger = await readStopLedger(tx);
  if (ledger.state !== 'unreadable' && !intakeOpen(ledger)) return;
  // 열린 다른 답은 곧 나가거나 거절되며, 거절되면 그때 이 함수가 다시 불린다. 거절된 다른 답도 나갔는지 모르는 쪽이 있거나 쪽이 모두
  // 보이면(거절 뒤 표식으로 찾은 쪽) 내지 않는다. 결과 모름 쪽은 기한 뒤 blocked로 닫혀, 찾지 못했다는 marker_not_found로만 가려진다.
  // 시작 글은 다른 답으로 치지 않는다: 시작 글만 본 관리자는 답이 막힌 것을 이 안내로만 안다.
  const others = (await tx.query<{ silent: boolean; sent: boolean }>("SELECT o.state = 'open' OR o.outcome = 'posted' OR o.refusal = 'front_reply_unresolved'"
    + " OR COALESCE(bool_or(p.state IN ('sending','unknown') OR p.pause_reason = 'marker_not_found' AND p.state = 'blocked') OR bool_and(p.state = 'sent'), false) AS silent,"
    + " COALESCE(bool_or(p.state = 'sent'), false) AS sent FROM front_output_jobs o LEFT JOIN front_reply_pages p ON p.job_id = o.job_id"
    + " WHERE o.action = 'reply_candidate' AND o.purpose = 'answer' AND o.input_job_id = $1 AND o.job_id <> $2 GROUP BY o.job_id", [job.inputJobId, job.jobId])).rows;
  if (others.some(other => other.silent)) return;
  const pages = (await tx.query<{ state: string }>('SELECT DISTINCT state FROM front_reply_pages WHERE job_id = $1', [job.jobId])).rows.map(row => row.state);
  // 거절 뒤에도 sending·unknown으로 남은 쪽은 이미 Discord에 닿았을 수 있다(front_reply_unresolved와 같은 까닭).
  if (pages.includes('sending') || pages.includes('unknown')) return;
  // 다른 답의 앞쪽이 보이면 "보내지 못했어요"는 틀린다. 비밀 안내는 이번 답에 대한 말이라 그대로 맞다.
  const partial = pages.includes('sent') || (notice === 'undelivered' && others.some(other => other.sent));
  await store.enqueue({ key: `${STOP_GATED_KEY}${input.messageId}`, actor: input.actorId, scope: inputScope(input), revision: REVISION_AT_SEND,
    payload: { kind: 'message', channel: input.channelId, content: REPLY_NOTICE_TEXT[partial ? 'partial' : notice],
      classification: 'safe_summary', replyTo: input.messageId } }, tx);
}
