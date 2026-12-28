// 감독의 저장소 기준 조회(base_lookup)에 답할 값을 만든다: 정책에 있고 쓰기를 막지 않은 저장소의 기본 브랜치 끝 커밋과 그 커밋의 트리.
// 읽는 자격과 상한은 public-github-read.ts에 있다.
import { z } from 'zod';
import { isWriteBlocked } from './blocked-repositories.js';
import type { Log } from './log.js';
import type { RepositoryBase } from './olive-control-bases.js';
import type { Policy } from './policy.js';
import { failureCode, ReadFailure, readPublicJson, readSignal, Sha } from './public-github-read.js';

export interface RepositoryBasePorts {
  // 옛 변경 기능이 조립됐거나 이 조회의 스위치(FRONT_BASE_LOOKUP)가 켜졌는가. 조립은 링크를 먼저 만들므로 물을 때마다 부른다.
  enabled: () => boolean;
  // 지금 정책. 읽지 못하면 던지고, 그때는 답하지 않는다(감독에는 모름).
  policy: () => Promise<Policy>;
  log: Log;
  send?: typeof fetch;
  timeoutMs?: number;
  shutdown?: AbortSignal;
}
export type RepositoryBaseReader = (repository: string, closed: AbortSignal) => Promise<RepositoryBase>;

const Repository = z.object({ id: z.number().int().positive(), full_name: z.string(), default_branch: z.string().min(1) });
const Branch = z.object({ name: z.string(), commit: z.object({ sha: Sha, commit: z.object({ tree: z.object({ sha: Sha }) }) }) });

export function repositoryBaseReader(ports: RepositoryBasePorts): RepositoryBaseReader {
  const send = ports.send ?? fetch;
  const done = (base: RepositoryBase, code?: string): RepositoryBase => {
    // 응답의 글과 저장소 이름은 남기지 않는다. code는 고정 코드이거나 오류의 종류 이름이다.
    ports.log('olive_link_base', { result: base.state === 'pinned' ? 'pinned' : base.reason, ...(code ? { code } : {}) });
    return base;
  };
  return async (repository, closed) => {
    if (!ports.enabled()) return done({ state: 'unavailable', reason: 'not_configured' });
    const allowed = (await ports.policy()).change?.repositories.find(item => item.fullName === repository);
    // 막는 저장소도 정책에 없는 저장소와 같은 값으로 답한다. 쓰지 못할 곳의 기준을 주지 않고, 막혔다는 사실도 따로 알리지 않는다.
    if (!allowed || isWriteBlocked(allowed.fullName, allowed.repoId)) return done({ state: 'unavailable', reason: 'repository_not_allowed' });
    const signal = readSignal(closed, ports);
    const readRepository = async () => Repository.parse(await readPublicJson(send, `/repos/${allowed.fullName}`, signal));
    try {
      const found = await readRepository();
      if (found.id !== allowed.repoId || found.full_name !== allowed.fullName) throw new ReadFailure('repository_mismatch');
      // 정책은 PR의 대상 브랜치도 정한다. 목록 밖의 브랜치에서 시작한 변경은 게시하지 못한다.
      const branch = found.default_branch;
      if (!allowed.baseBranches.includes(branch)) return done({ state: 'unavailable', reason: 'repository_not_allowed' }, 'default_branch');
      // 커밋과 트리를 한 응답에서 얻는다. 따로 읽으면 그 사이 브랜치가 움직여 둘이 어긋날 수 있다.
      const head = Branch.parse(await readPublicJson(send, `/repos/${allowed.fullName}/branches/${encodeURIComponent(branch)}`, signal));
      if (head.name !== branch) throw new ReadFailure('branch_mismatch');
      // 브랜치 응답에는 저장소 번호가 없다. 읽는 사이 이름이 다른 저장소로 넘어갔거나 기본 브랜치가 바뀌었으면 위 커밋은 물은 저장소의 기준이 아니다.
      // 바뀌었다가 이 읽기 전에 되돌아온 것은 놓친다. 저장소 이름과 기본 브랜치는 관리자만 바꿀 수 있어 받아들인다.
      const after = await readRepository();
      if (after.id !== found.id || after.full_name !== found.full_name || after.default_branch !== branch) throw new ReadFailure('repository_changed');
      return done({ state: 'pinned', repository_id: allowed.repoId, commit: head.commit.sha, tree: head.commit.commit.tree.sha });
    } catch (error) {
      return done({ state: 'unavailable', reason: 'read_failed' }, failureCode(error));
    }
  };
}
