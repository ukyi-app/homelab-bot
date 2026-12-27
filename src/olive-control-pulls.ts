// PR 고정 묶음: 감독이 리뷰할 PR의 두 커밋과 그 트리를 묻고(pull_lookup) 현관이 GitHub에서 읽어 답한다(pull_reply). 묻기에는 저장소 이름과
// 번호만 있다: 커밋이나 브랜치를 받으면 모델이나 작업자가 고른 커밋을 현관이 확인해 준 것처럼 된다. 답에는 남이 쓴 글(제목, 본문, 작성자,
// 브랜치 이름)을 싣는 칸이 없다. 여기서는 받아도 되는 메시지인지만 가른다. 무엇을 답하는지는 처리기(repository-pull.ts)의 일이다.
import { object40, repository } from './olive-control-bases.js';
import { bool, byTag, int, isPlainObject, literal, object, oneOf, uuid } from './olive-control-schema.js';

// 다시 물어도 되는 것은 pull_changed(읽는 사이에 바뀜)와 read_failed(GitHub의 오류·한도나 규칙과 다른 응답)뿐이다. 까닭마다의 뜻은 olive의
// src/contract/v2.md "PR 고정 조회"에 있다. 오류의 원문·주소·상태 코드를 싣는 칸은 없다(닫힌 객체라 unknown_field).
export const PULL_UNAVAILABLE_REASONS = [
  'repository_not_allowed', 'repository_not_public', 'not_configured', 'pull_not_found', 'pull_closed', 'pull_from_fork', 'pull_changed', 'read_failed',
] as const;
export type PullUnavailableReason = (typeof PULL_UNAVAILABLE_REASONS)[number];
export interface PullCommit {
  commit: string;
  tree: string;
}
// pinned는 열린 PR만 뜻한다. base는 대상 브랜치의 끝이 아니라 머리와 갈라진 커밋(merge base)이다.
export type PinnedPull =
  | { state: 'pinned'; repository_id: number; draft: boolean; base: PullCommit; head: PullCommit }
  | { state: 'unavailable'; reason: PullUnavailableReason };
export interface PullLookup {
  repository: string;
  number: number;
}
export interface PullReply extends PullLookup {
  in_reply_to: string;
  pull: PinnedPull;
}

const number = int(1);
const commit = object({ commit: object40, tree: object40 });
const pull = byTag<PinnedPull>('state', {
  pinned: object({ state: literal('pinned'), repository_id: int(1), draft: bool, base: commit, head: commit }),
  unavailable: object({ state: literal('unavailable'), reason: oneOf(PULL_UNAVAILABLE_REASONS) }),
});

export const parsePullLookup = (body: unknown): PullLookup => object({ repository, number })(body, 'body');
export const parsePullReply = (body: unknown): PullReply => object({ in_reply_to: uuid, repository, number, pull })(body, 'body');

// 답은 물은 저장소와 번호를 그대로 되풀이해야 한다. 묻기의 본문을 보관하지 않은 기다리는 요청에는 어떤 답도 맞지 않는다.
export function pullAnswersLookup(lookupBody: unknown, reply: Readonly<Record<string, unknown>>): boolean {
  return isPlainObject(lookupBody) && typeof lookupBody.repository === 'string' && lookupBody.repository === reply.repository
    && typeof lookupBody.number === 'number' && lookupBody.number === reply.number;
}
