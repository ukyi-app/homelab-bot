// 배운 문장을 아침마다 지식 저장소의 PR 하나로 올리는 길. FRONT_LEARN_PULL이 켜졌을 때만 front-learn.ts가 부른다.
import type { Clock } from './contracts.js';
import type { Database } from './database.js';
import type { FrontLearn } from './front-learn.js';
import type { LearnedPort } from './front-learn-types.js';
import type { GitHubAppCredentials } from './github-app.js';
import type { Log } from './log.js';
import type { PolicyGate } from './policy.js';

export interface LearnPullPorts {
  readonly db: Pick<Database, 'query' | 'transaction'>;
  readonly gate: PolicyGate;
  readonly source: { app: GitHubAppCredentials; repositoryId: number };
  readonly briefing: { time: string; timezone: string };
  readonly learned: LearnedPort;
  readonly now: Clock;
  readonly log: Log;
  readonly send: typeof fetch;
  readonly shutdown: AbortSignal;
}
// undefined면 돌릴 루프도, 하루 글에 실을 것도 없다.
export function createLearnPull(_ports: LearnPullPorts): FrontLearn | undefined { return undefined; }
