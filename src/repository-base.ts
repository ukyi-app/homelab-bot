// 감독의 저장소 기준 조회(base_lookup)에 답할 값을 만든다: 정책에 있고 쓰기를 막지 않은 저장소의 기본 브랜치 끝 커밋과 그 커밋의 트리.
// 익명으로 읽는다. 작성 작업자도 자격 없이 공개 압축본을 받으므로, App 토큰으로만 보이는 저장소를 답하면 작업자가 시작하지 못한다.
// 함정: 익명 한도는 출구 IP당 시간 60회이고 다른 공개 읽기와 나눠 쓴다. 넘으면 read_failed이고 다른 자격으로 넘어가지 않는다.
import { z } from 'zod';
import { isWriteBlocked } from './blocked-repositories.js';
import type { Log } from './log.js';
import type { RepositoryBase } from './olive-control-bases.js';
import type { Policy } from './policy.js';

export interface RepositoryBasePorts {
  // 변경 기능이 켜졌는가. 조립은 링크를 먼저 만들므로 물을 때마다 부른다.
  enabled: () => boolean;
  // 지금 정책. 읽지 못하면 던지고, 그때는 답하지 않는다(감독에는 모름).
  policy: () => Promise<Policy>;
  log: Log;
  send?: typeof fetch;
  timeoutMs?: number;
  shutdown?: AbortSignal;
}
// closed는 물은 연결이 닫혔다는 신호다. 답할 곳이 없어진 물음이 익명 한도를 더 쓰지 않게 돌던 읽기를 끊는다.
export type RepositoryBaseReader = (repository: string, closed: AbortSignal) => Promise<RepositoryBase>;

const API = 'https://api.github.com';
// 물음 하나의 읽기를 모두 합친 시한. 감독이 답을 기다리는 시간보다 짧아야 실패가 모름이 아니라 read_failed로 간다.
export const BASE_READ_TIMEOUT_MS = 15_000;
export const BASE_RESPONSE_LIMIT_BYTES = 1024 * 1024;

const Sha = z.string().regex(/^[0-9a-f]{40}$/);
const Repository = z.object({ id: z.number().int().positive(), full_name: z.string(), default_branch: z.string().min(1) });
const Branch = z.object({ name: z.string(), commit: z.object({ sha: Sha, commit: z.object({ tree: z.object({ sha: Sha }) }) }) });

class ReadFailure extends Error {}

async function readJson(send: typeof fetch, path: string, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  // 이름이 바뀐 저장소는 301로 옛 이름에서 새 이름을 가리킨다. 따라가면 정책에 없는 저장소를 읽게 된다.
  const response = await send(`${API}${path}`, { method: 'GET', redirect: 'manual', signal,
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'homelab-bot', 'x-github-api-version': '2022-11-28' } });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new ReadFailure(`http_${response.status}`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > BASE_RESPONSE_LIMIT_BYTES) throw new ReadFailure('response_limit');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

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
    const signal = AbortSignal.any([closed, AbortSignal.timeout(ports.timeoutMs ?? BASE_READ_TIMEOUT_MS), ...(ports.shutdown ? [ports.shutdown] : [])]);
    const readRepository = async () => Repository.parse(await readJson(send, `/repos/${allowed.fullName}`, signal));
    try {
      const found = await readRepository();
      if (found.id !== allowed.repoId || found.full_name !== allowed.fullName) throw new ReadFailure('repository_mismatch');
      // 정책은 PR의 대상 브랜치도 정한다. 목록 밖의 브랜치에서 시작한 변경은 게시하지 못한다.
      const branch = found.default_branch;
      if (!allowed.baseBranches.includes(branch)) return done({ state: 'unavailable', reason: 'repository_not_allowed' }, 'default_branch');
      // 커밋과 트리를 한 응답에서 얻는다. 따로 읽으면 그 사이 브랜치가 움직여 둘이 어긋날 수 있다.
      const head = Branch.parse(await readJson(send, `/repos/${allowed.fullName}/branches/${encodeURIComponent(branch)}`, signal));
      if (head.name !== branch) throw new ReadFailure('branch_mismatch');
      // 브랜치 응답에는 저장소 번호가 없다. 읽는 사이 이름이 다른 저장소로 넘어갔거나 기본 브랜치가 바뀌었으면 위 커밋은 물은 저장소의 기준이 아니다.
      // 바뀌었다가 이 읽기 전에 되돌아온 것은 놓친다. 저장소 이름과 기본 브랜치는 관리자만 바꿀 수 있어 받아들인다.
      const after = await readRepository();
      if (after.id !== found.id || after.full_name !== found.full_name || after.default_branch !== branch) throw new ReadFailure('repository_changed');
      return done({ state: 'pinned', repository_id: allowed.repoId, commit: head.commit.sha, tree: head.commit.commit.tree.sha });
    } catch (error) {
      return done({ state: 'unavailable', reason: 'read_failed' }, error instanceof ReadFailure ? error.message : error instanceof Error ? error.name : 'unknown');
    }
  };
}
