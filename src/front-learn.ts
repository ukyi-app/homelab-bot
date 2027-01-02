// 올리브가 대화에서 배운 문장을 봇이 다루는 길의 조립. FRONT_LEARN이 켜졌을 때만 main.ts가 부른다.
// main.ts는 loops를 돌리고, note를 하루 글의 원본에 넣고, metrics를 링크의 지표에 잇는다.
import type { Clock } from './contracts.js';
import type { Database } from './database.js';
import type { DiscordRest } from './discord.js';
import { createLearnPull } from './front-learn-pull.js';
import type { LearnPullPorts } from './front-learn-pull.js';
import { FrontLearnMarks, LEARN_LOOK_MS } from './front-learn-marks.js';
import type { LearnedPort, LearnedReading } from './front-learn-types.js';
import type { Log } from './log.js';
import type { PolicyGate } from './policy.js';
import type { Store } from './store.js';

export interface FrontLearn {
  readonly loops: readonly { readonly name: string; readonly everyMs: number; readonly step: () => Promise<void> }[];
  // null은 읽지 못한 것이다. 스위치가 꺼져 실을 것이 없으면 note가 없다.
  readonly note: (() => Promise<LearnedReading | null>) | undefined;
  readonly metrics: () => string;
}
export interface FrontLearnPorts {
  readonly db: Pick<Database, 'query' | 'transaction'>;
  readonly store: Pick<Store, 'discordPauseUntil' | 'recordRateLimit'>;
  readonly gate: PolicyGate;
  // main.ts는 링크를 통째로 준다. 쓰는 면만 여기에 적는다: 링크와 접수대의 모듈은 가져올 수 있는 파일이 정해져 있다(test/olive-link-off.test.ts, test/front-raw-store.test.ts).
  readonly link: { agreed(): boolean; learnedFetch: LearnedPort['fetch'] };
  // 반응 루프의 전송이다. 답 발송의 것을 쓰면 반응이 받은 401 하나로 답까지 멈춘다.
  readonly discord: () => Pick<DiscordRest, 'addReaction' | 'removeOwnReaction'> | undefined;
  // FRONT_LEARN_PULL이 켜졌을 때만 있다.
  readonly pull: Pick<LearnPullPorts, 'source' | 'briefing'> | undefined;
  readonly now: Clock;
  readonly log: Log;
  readonly send: typeof fetch;
  readonly shutdown: AbortSignal;
}
export function createFrontLearn(ports: FrontLearnPorts): FrontLearn {
  const { db, store, gate, link, discord, now, log, send, shutdown } = ports;
  // 배움 표시와 하루 PR이 이 묻기를 함께 쓴다. 묻는 수의 상한은 링크가 하나로 센다(olive-link.ts의 LEARNED_ASK_RATE).
  const learned: LearnedPort = { fetch: asked => link.learnedFetch(asked) };
  const marks = new FrontLearnMarks({ db, store, gate, link, learned, discord, now, log, shutdown });
  const pull = ports.pull && createLearnPull({ ...ports.pull, db, gate, learned, now, log, send, shutdown });
  return { loops: [{ name: 'front_learn_mark', everyMs: LEARN_LOOK_MS, step: () => marks.step() }, ...pull?.loops ?? []], note: pull?.note, metrics: () => marks.metrics() + (pull?.metrics() ?? '') };
}
