// 감독의 PR 고정 조회(pull_lookup)에 답할 값을 만든다: 리뷰 정책에 있는 공개 저장소의 열린 PR의 머리 커밋과, 대상 브랜치와 갈라진 커밋,
// 그리고 각각의 트리. 읽기만 한다. 읽는 자격과 상한은 public-github-read.ts에 있다.
// 물음 하나가 익명 읽기 다섯 번이다(저장소, PR, 비교, 머리 커밋, 다시 PR). 번호가 없으면 저장소, PR, 다시 저장소 세 번이다.
import { z } from 'zod';
import { isWriteBlocked } from './blocked-repositories.js';
import type { Log } from './log.js';
import type { PinnedPull } from './olive-control-pulls.js';
import { failureCode, ReadFailure, readPublicJson, readSignal, Sha } from './public-github-read.js';
import { ReviewDisabled } from './review.js';
import type { ReviewContext } from './review.js';

export interface RepositoryPullPorts {
  // 이 조회의 스위치(FRONT_PULL_LOOKUP). 옛 리뷰 스위치와 따로다.
  enabled: () => boolean;
  // 지금 리뷰 정책. 없거나 비교 기준을 정하지 않았으면 ReviewDisabled를 던지고, 정책을 읽지 못하면 다른 오류를 던진다(답하지 않는다, 감독에는 모름).
  policy: () => Promise<Pick<ReviewContext, 'review'>>;
  log: Log;
  send?: typeof fetch;
  timeoutMs?: number;
  shutdown?: AbortSignal;
}
export type RepositoryPullReader = (repository: string, number: number, closed: AbortSignal) => Promise<PinnedPull>;

const Id = z.number().int().positive();
const Repository = z.object({ id: Id, full_name: z.string(), private: z.boolean() });
// 제목, 본문, 작성자, 머리 브랜치 이름은 읽지도 않는다. 대상 브랜치 이름은 바뀌었는지 견주는 데만 쓴다.
const Pull = z.object({ number: Id, state: z.enum(['open', 'closed']), draft: z.boolean(),
  head: z.object({ sha: Sha, repo: z.object({ id: Id }).nullable() }), base: z.object({ sha: Sha, ref: z.string(), repo: Repository }) });
const Comparison = z.object({ base_commit: z.object({ sha: Sha }),
  merge_base_commit: z.object({ sha: Sha, commit: z.object({ tree: z.object({ sha: Sha }) }) }) });
const Commit = z.object({ sha: Sha, tree: z.object({ sha: Sha }) });

export function repositoryPullReader(ports: RepositoryPullPorts): RepositoryPullReader {
  const send = ports.send ?? fetch;
  const done = (pull: PinnedPull, code?: string): PinnedPull => {
    // 응답의 글, 저장소 이름, 번호는 남기지 않는다. code는 고정 코드이거나 오류의 종류 이름이다.
    ports.log('olive_link_pull', { result: pull.state === 'pinned' ? 'pinned' : pull.reason, ...(code ? { code } : {}) });
    return pull;
  };
  return async (repository, number, closed) => {
    if (!ports.enabled()) return done({ state: 'unavailable', reason: 'not_configured' });
    let review: ReviewContext['review'];
    try { ({ review } = await ports.policy()); } catch (error) {
      if (error instanceof ReviewDisabled) return done({ state: 'unavailable', reason: 'not_configured' }, 'review_policy');
      throw error;
    }
    const allowed = review.repositories.find(item => item.fullName === repository);
    // 리뷰도 PR에 글을 쓰는 일이라 봇이 쓰지 않는 저장소는 게시에서 반드시 거절된다. 정책에 없는 저장소와 같은 값으로 답한다.
    if (!allowed || isWriteBlocked(allowed.fullName, allowed.id)) return done({ state: 'unavailable', reason: 'repository_not_allowed' });
    if (allowed.visibility !== 'public') return done({ state: 'unavailable', reason: 'repository_not_public' });
    const signal = readSignal(closed, ports);
    const read = (path: string) => readPublicJson(send, `/repos/${allowed.fullName}${path}`, signal);
    const isAllowed = (found: z.infer<typeof Repository>) => found.id === allowed.id && found.full_name === allowed.fullName;
    const readPull = async () => Pull.parse(await read(`/pulls/${number}`));
    // 정책의 그 공개 저장소가 맞으면 null, 아니면 거절하는 답이다.
    const refusedRepository = async (): Promise<PinnedPull | null> => {
      let found: z.infer<typeof Repository>;
      try { found = Repository.parse(await read('')); } catch (error) {
        if (error instanceof ReadFailure && error.status === 404) return done({ state: 'unavailable', reason: 'repository_not_public' }, 'http_404');
        throw error;
      }
      if (!isAllowed(found)) throw new ReadFailure('repository_mismatch');
      return found.private ? done({ state: 'unavailable', reason: 'repository_not_public' }) : null;
    };
    try {
      // PR보다 먼저 본다: 이름을 다른 저장소가 이어받았으면 정책에 없는 저장소의 PR 본문까지 받게 된다.
      const refused = await refusedRepository();
      if (refused) return refused;
      let first: z.infer<typeof Pull>;
      try { first = await readPull(); } catch (error) {
        // 404는 번호가 없는 것과 그 사이 저장소가 보이지 않게 된 것을 가르지 않는다. 저장소를 다시 읽어 가른다.
        if (error instanceof ReadFailure && error.status === 404) return await refusedRepository() ?? done({ state: 'unavailable', reason: 'pull_not_found' });
        throw error;
      }
      if (!isAllowed(first.base.repo)) throw new ReadFailure('repository_mismatch');
      if (first.number !== number) throw new ReadFailure('pull_mismatch');
      if (first.base.repo.private) return done({ state: 'unavailable', reason: 'repository_not_public' });
      // 병합된 PR도 state는 closed다.
      if (first.state !== 'open') return done({ state: 'unavailable', reason: 'pull_closed' });
      // 지워진 fork는 머리 저장소가 null이다. 같은 저장소임을 확인할 수 없으면 fork로 본다.
      if (first.head.repo?.id !== allowed.id) return done({ state: 'unavailable', reason: 'pull_from_fork' });
      // 둘째 쪽을 읽는다: 파일의 차이(files)는 첫 쪽에만 실리고 큰 PR의 응답을 상한 위로 키운다. 커밋이 모자라도 commits만 빈 200이다.
      const compared = Comparison.parse(await read(`/compare/${first.base.sha}...${first.head.sha}?per_page=1&page=2`));
      if (compared.base_commit.sha !== first.base.sha) throw new ReadFailure('compare_mismatch');
      const head = Commit.parse(await read(`/git/commits/${first.head.sha}`));
      if (head.sha !== first.head.sha) throw new ReadFailure('commit_mismatch');
      const after = await readPull();
      // 커밋 응답에는 저장소 번호가 없다. 읽는 사이 이름이 다른 저장소로 넘어갔으면 위 커밋은 물은 저장소의 것이 아니다.
      if (!isAllowed(after.base.repo) || after.base.repo.private) throw new ReadFailure('repository_changed');
      // Pull은 견줄 칸만 담으므로 통째로 견준다: 새 커밋, 대상 브랜치, 초안, 닫힘 가운데 하나라도 바뀌었으면 위 두 커밋을 지금의 PR로 답하지 않는다.
      if (JSON.stringify(after) !== JSON.stringify(first)) return done({ state: 'unavailable', reason: 'pull_changed' });
      const base = compared.merge_base_commit;
      return done({ state: 'pinned', repository_id: allowed.id, draft: first.draft, base: { commit: base.sha, tree: base.commit.tree.sha },
        head: { commit: head.sha, tree: head.tree.sha } });
    } catch (error) {
      return done({ state: 'unavailable', reason: 'read_failed' }, failureCode(error));
    }
  };
}
