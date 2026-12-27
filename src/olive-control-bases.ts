// 저장소 기준 묶음: 감독이 작성 작업의 기준(커밋과 그 트리)을 묻고(base_lookup) 현관이 GitHub에서 읽어 답한다(base_reply). 묻기에는
// 저장소 이름 하나만 있다: 브랜치·커밋·주소를 받으면 모델이나 작업자가 고른 기준을 현관이 확인해 준 것처럼 된다. 여기서는 받아도 되는
// 메시지인지만 가른다. 정책이 그 저장소를 허용하는지는 처리기(repository-base.ts)의 일이다.
import { byTag, int, isPlainObject, literal, object, oneOf, pattern, uuid } from './olive-control-schema.js';

// "소유 계정/저장소". 점뿐인 저장소 이름(`.`·`..`)은 경로에서 다른 자리를 뜻해 받지 않는다.
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
export const repository = pattern(REPOSITORY);
// 커밋과 트리의 Git 객체 이름(SHA-1) 전부. 줄인 이름은 받지 않는다.
export const object40 = pattern(/^[0-9a-f]{40}$/);

// repository_not_allowed: 정책이 허용하지 않는다. not_configured: 읽는 기능이 꺼졌다. read_failed: GitHub의 오류·한도나 규칙과 다른
// 응답이고 다시 물어도 된다. 오류의 원문·주소·상태 코드를 싣는 칸은 없다(닫힌 객체라 unknown_field).
export const BASE_UNAVAILABLE_REASONS = ['repository_not_allowed', 'not_configured', 'read_failed'] as const;
export type BaseUnavailableReason = (typeof BASE_UNAVAILABLE_REASONS)[number];
export type RepositoryBase =
  | { state: 'pinned'; repository_id: number; commit: string; tree: string }
  | { state: 'unavailable'; reason: BaseUnavailableReason };
export interface BaseLookup {
  repository: string;
}
export interface BaseReply extends BaseLookup {
  in_reply_to: string;
  base: RepositoryBase;
}

const base = byTag<RepositoryBase>('state', {
  pinned: object({ state: literal('pinned'), repository_id: int(1), commit: object40, tree: object40 }),
  unavailable: object({ state: literal('unavailable'), reason: oneOf(BASE_UNAVAILABLE_REASONS) }),
});

export const parseBaseLookup = (body: unknown): BaseLookup => object({ repository })(body, 'body');
export const parseBaseReply = (body: unknown): BaseReply => object({ in_reply_to: uuid, repository, base })(body, 'body');

// 답은 물은 저장소를 글자까지 되풀이해야 한다. 묻기의 본문을 보관하지 않은 기다리는 요청에는 어떤 답도 맞지 않는다.
export function baseAnswersLookup(lookupBody: unknown, reply: Readonly<Record<string, unknown>>): boolean {
  return isPlainObject(lookupBody) && typeof lookupBody.repository === 'string' && lookupBody.repository === reply.repository;
}
