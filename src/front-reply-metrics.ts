// 감독 답 글의 지표: 아직 끝나지 않은 답의 수와 나이(DB), 끝난 답의 누적 수(프로세스 안). olive 링크를 켰을 때만 낸다(main.ts).
// 라벨은 아래 고정 목록에서만 만든다. 작업 ID·글·사람·채널은 넣지 않는다.
import type { Database } from './database.js';
import { REPLY_NOTICES } from './front-reply-notice.js';

// 열린 답 글 하나는 정확히 한 상태다. 앞의 것이 이긴다: 결과 모름 쪽이 있으면 다음 시도가 앞날이어도 unknown이다.
// unknown: 결과를 모르는 쪽이 있다. sending: 보내는 중인 쪽이 있다. deferred: 다음 시도 시각이 앞날이다. pending: 지금 보낼 차례다.
export const OPEN_REPLY_STATES = ['pending', 'deferred', 'sending', 'unknown'] as const;
// 거절 까닭. 발송기의 거절 코드 표에서 파생하고, 표에 없는 낱말은 other 하나로 모은다.
export const REPLY_REFUSAL_REASONS: readonly string[] = Object.freeze([...Object.keys(REPLY_NOTICES), 'other']);

// 두 표의 행은 지우지 않아 계속 는다. 열린 행만 담은 부분 인덱스(front_output_jobs_open)로 좁힌 뒤 그 답의 쪽만 기본 키로 읽는다.
export const OPEN_REPLIES_QUERY = `
  SELECT CASE WHEN p.unknown THEN 'unknown' WHEN p.sending THEN 'sending' WHEN o.next_attempt_at > $1 THEN 'deferred' ELSE 'pending' END AS state,
    count(*)::text AS n, min(o.received_at)::text AS oldest
  FROM front_output_jobs o
  LEFT JOIN LATERAL (SELECT bool_or(g.state = 'unknown') AS unknown, bool_or(g.state = 'sending') AS sending FROM front_reply_pages g WHERE g.job_id = o.job_id) p ON true
  WHERE o.state = 'open' AND o.action = 'reply_candidate' GROUP BY 1`;

// 끝난 답은 두 곳에서 정해진다: 발송기(보냄·거절)와 출력 장부(받자마자 거절).
export interface ReplyResultSources {
  sender: { results(): { posted: number; refused: ReadonlyMap<string, number> } };
  ledger: { refusals(): ReadonlyMap<string, number> } | undefined;
}

export async function frontReplyMetrics(db: Pick<Database, 'query'>, now: number, { sender, ledger }: ReplyResultSources): Promise<string> {
  const rows = (await db.query<{ state: string; n: string; oldest: string }>(OPEN_REPLIES_QUERY, [now])).rows;
  const open = new Map(rows.map(row => [row.state, Number(row.n)]));
  const oldest = rows.length ? Math.max(0, (now - Math.min(...rows.map(row => Number(row.oldest)))) / 1000) : 0;
  const { posted, refused } = sender.results();
  const reasons = new Map<string, number>();
  for (const [code, n] of [...refused, ...(ledger?.refusals() ?? [])]) {
    const reason = REPLY_REFUSAL_REASONS.includes(code) ? code : 'other';
    reasons.set(reason, (reasons.get(reason) ?? 0) + n);
  }
  // 0인 계열도 늘 낸다. 처음 오를 때 생기는 계열은 increase()가 그 첫 하나를 놓친다.
  return OPEN_REPLY_STATES.map(state => `homelab_bot_front_replies{state="${state}"} ${open.get(state) ?? 0}\n`).join('')
    + `homelab_bot_front_reply_oldest_seconds ${oldest}\n`
    + `homelab_bot_front_reply_results_total{result="posted",reason="none"} ${posted}\n`
    + REPLY_REFUSAL_REASONS.map(reason => `homelab_bot_front_reply_results_total{result="refused",reason="${reason}"} ${reasons.get(reason) ?? 0}\n`).join('');
}
