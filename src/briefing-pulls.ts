import { z } from 'zod';
import type { PullSource } from './briefing.js';
import { call } from './read-transports.js';
import { wholeResponse } from './whole-reading.js';

// 하루 글의 "기다리는 PR" 원본. 공개 저장소의 열린 PR을 자격 없이 읽는다: 리뷰 App의 키는 리뷰를 켰을 때만 쓰고, 여기 필요한 것은 공개된 값뿐이다.
// 함정: 익명 한도는 출구 IP당 시간 60회이고 저장소 기준 조회(repository-base.ts)와 나눠 쓴다. 넘으면 읽지 못한 것이다.
export const PULL_REPOSITORIES: readonly string[] = Object.freeze(['ukyi-app/homelab', 'ukyi-app/homelab-bot']);
// 글의 원본 시간 제한(BRIEFING.sourceTimeoutMs)보다 짧게 끊어 늦은 요청이 뒤에 남지 않게 한다.
const PULLS_TIMEOUT_MS = 8000;
const PAGE = 100;
const Pull = z.object({ number: z.number().int().positive(), title: z.string(), draft: z.boolean().optional(),
  created_at: z.string(), base: z.object({ repo: z.object({ full_name: z.string() }) }) });

export function pullSources(send: typeof fetch): PullSource[] {
  return PULL_REPOSITORIES.map(fullName => ({ repository: fullName.split('/')[1]!, async read() {
    const pulls = z.array(Pull).parse(await call(send, `https://api.github.com/repos/${fullName}/pulls?state=open&sort=created&direction=asc&per_page=${PAGE}`,
      { method: 'GET', signal: AbortSignal.timeout(PULLS_TIMEOUT_MS),
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'homelab-bot', 'x-github-api-version': '2022-11-28' } }, wholeResponse));
    if (pulls.some(pull => pull.base.repo.full_name !== fullName)) throw new Error('unexpected_repository');
    // 쪽이 가득 차면 뒤에 더 있을 수 있어 수를 말할 수 없다.
    if (pulls.length >= PAGE) throw new Error('too_many_pulls');
    // 초안은 올린 쪽이 아직 고치는 중이라 관리자를 기다리지 않는다.
    return pulls.filter(pull => !pull.draft).map(({ number, title, created_at }) => {
      const openedAt = Date.parse(created_at);
      if (!Number.isFinite(openedAt)) throw new Error('unexpected_time');
      return { number, title, openedAt };
    });
  } }));
}
