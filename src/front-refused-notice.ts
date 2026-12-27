// 감독이 큐에 넣지 않은 부탁(감독의 거절 refused, 보내지 못하고 끝난 lapsed)의 끝을 적고, 관리자에게 고정 안내를 한 번 낸다.
// 끝과 안내 행은 한 트랜잭션이라 함께 커밋되거나 함께 되돌려진다. 안내는 열린 행을 닫는 그때만 넣으므로 이미 끝나 있던 행에는 나가지 않는다.
// 감독의 거절에는 까닭이 실리지 않는다(olive-control-inputs.ts의 InputSubmitResult). 그래서 글은 하나다.
import type { Database } from './database.js';
import { inputScope, inputWithdrawn, settleJob } from './front-input-jobs.js';
import type { InputJob } from './front-input-jobs.js';
import { FOLLOW_UP_MS, takeBackAck } from './front-reactions.js';
import { STOP_GATED_KEY } from './store.js';
import type { Store } from './store.js';

export const REFUSED_TEXT = '이 부탁은 지금 처리하지 못했어요. 잠시 뒤 다시 말해 주세요.';
// 부탁을 받은 뒤 이 안에 끝난 것에만 낸다. 봇이나 링크가 오래 끊겼다 이어지면 지난 부탁이 한꺼번에 끝나는데, 그때의 "지금"과 "잠시 뒤"는 틀린 말이다.
// 관리자가 답을 기다린다고 보는 가장 긴 시간과 같게 둔다.
export const REFUSED_NOTICE_WITHIN_MS = FOLLOW_UP_MS;

// 확정은 한 번뿐이다. 이미 확정된 행이면 false이고 안내도 넣지 않는다.
export async function settleUnqueued(store: Pick<Store, 'atomic'>, input: InputJob, outcome: 'refused' | 'lapsed', now: number): Promise<boolean> {
  return store.atomic(async scoped => {
    // 취소 행의 외래 키 확인과 접수 글(FrontReactions)이 같은 행의 잠금을 기다린다. 아래에서 읽은 것이 커밋까지 그대로다.
    await scoped.db.query('SELECT 1 FROM front_input_jobs WHERE job_id = $1 FOR UPDATE', [input.jobId]);
    if (!await settleJob(scoped.db, 'front_input_jobs', input.jobId, outcome, now)) return false;
    if (!await noticeDue(scoped.db, input, now)) return true;
    await takeBackAck(scoped.db, { id: input.messageId, channel: input.channelId }, now);
    // 게시자가 보내기 직전에 지금 정책으로 다시 인가하고 판을 덮어쓴다. 키는 답의 거절 안내(front-reply-notice.ts)와 같아 말마다 안내는 하나다.
    await scoped.enqueue({ key: STOP_GATED_KEY + input.messageId, actor: input.actorId, scope: inputScope(input), revision: 'at-send',
      payload: { kind: 'message', channel: input.channelId, content: REFUSED_TEXT, classification: 'safe_summary', replyTo: input.messageId } });
    return true;
  });
}

// 나이는 created_at(실제로 받은 때)으로 잰다. received_at은 붙인 앞말에 맞춰 당겨졌을 수 있다.
async function noticeDue(tx: Pick<Database, 'query'>, input: InputJob, now: number): Promise<boolean> {
  if (input.source !== 'admin' || now - input.createdAt >= REFUSED_NOTICE_WITHIN_MS) return false;
  // 답이 이미 보였는지는 묻지 않는다: 답 글은 입력이 queued로 확정된 뒤에만 나가고(front-reply-sender.ts), 여기 오는 입력은 방금까지 열려 있었다.
  if (await inputWithdrawn(tx, input.jobId)) return false;
  return !(await tx.query('SELECT 1 FROM denied_actors WHERE actor_id = $1', [input.actorId])).rows.length;
}
