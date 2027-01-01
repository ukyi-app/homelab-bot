// "기억해 둬"로 올린 PR의 뒤 정리: 만든 지 30일이 지나도록 병합되지 않은 PR을 닫는다. 브랜치는 남긴다. 하루에 한 번 돌고 아무에게도 알리지 않는다.
// 스위치(FRONT_REMEMBER)가 켜졌을 때만 조립한다(main.ts). 이미 닫혔거나 병합된 PR은 건드리지 않는다.
// 기록과 DB에는 수, PR 번호와 만든 때, 고정된 이름만 둔다. PR의 제목과 글, 브랜치와 파일의 이름은 옮기지 않는다.
import { z } from 'zod';
import { isWritableChangeBranch, sha256Hex } from './change-contracts.js';
import type { ChangeTarget } from './change-contracts.js';
import { PublicReceipts } from './change-publication.js';
import type { Clock } from './contracts.js';
import type { Database } from './database.js';
import { learnPullOwner } from './front-learn-pull-state.js';
import { codeOf, lockedStop, stopClosed } from './front-remember.js';
import type { StopClosed } from './front-remember.js';
import { GitHubApi, GitHubAppAuth } from './github-app.js';
import type { BoundRepository, GitHubAppCredentials } from './github-app.js';
import { PublicationStopped, WriterReadError, createGitHubWriter } from './github-writer.js';
import type { Log } from './log.js';
import { KNOWLEDGE_REPOSITORY, isMissing, knowledgeRepository } from './repository-knowledge.js';
import { GitHubError } from './review.js';

const DAY_MS = 86_400_000;
export const EXPIRY_AGE_MS = 30 * DAY_MS;
// 차례가 왔는지 보는 눈금. 마지막으로 돈 때는 DB에 있어 봇이 다시 떠도 하루가 차기 전에는 GitHub을 부르지 않는다.
export const EXPIRY_TICK_MS = 3_600_000;
// 한 번에 닫는 PR의 수.
export const EXPIRY_BATCH = 10;
const PAGE = 100;
const RUN_MS = 120_000;
const REQUEST_MS = 10_000;
const TARGET_KEY = { changeId: sha256Hex(Buffer.from('front-remember-expiry')).slice(0, 32), generation: 1 };

// 이 일이 이어 볼 것. pulls는 [PR 번호, 만든 때]이고 앞에 있는 것부터 한다. 닫지 못했거나 닫기의 답을 잃은 PR은 다음 차례에 이 번호로 다시 읽는다.
const STATE_KEY = 'front-remember-expiry';
const State = z.object({ pulls: z.array(z.tuple([z.number().int().positive(), z.number()])) });

const Pull = z.object({
  number: z.number().int().positive(), state: z.enum(['open', 'closed']), created_at: z.string(), title: z.string(),
  user: z.object({ login: z.string(), type: z.string() }).nullable(),
  head: z.object({ ref: z.string(), sha: z.string(), repo: z.object({ id: z.number().int() }).nullable() }), base: z.object({ ref: z.string(), repo: z.object({ id: z.number().int() }) }),
});
type Pull = z.infer<typeof Pull>;
// 번호로 읽은 답. 병합된 때가 적혀 있으면 state가 아직 open이어도 병합된 PR이다. 때로 읽히지 않는 글은 받지 않는다: 병합된 것으로 보면 번호를 빼고 다시 보지 않는다.
const PullByNumber = Pull.extend({ merged_at: z.iso.datetime({ offset: true }).nullable() });

// 지식 저장소의 PR을 읽고 이 봇이 만든 것(ours)을 가르는 규칙. 30일 정리, 하루 글(briefing-remembered.ts), 배운 문장의 PR(front-learn-pull.ts)이 함께 쓴다.
// 저장소는 부르는 쪽이 확인한 것이어야 한다. 읽지 못하거나 가를 수 없으면 던진다.
export function pullReader(bound: BoundRepository & { appSlug: string | undefined }, api: GitHubApi, auth: GitHubAppAuth) {
  // 이름을 모르면 어느 PR이 이 봇의 것인지 가를 수 없다.
  if (!bound.appSlug) throw new WriterReadError('author_unknown');
  const author = `${bound.appSlug}[bot]`;
  // 사람의 계정 이름에는 대괄호를 쓸 수 없어 이 이름은 App의 것뿐이다. 읽지 못한 칸이 있으면 봇의 것이 아니라고 본다.
  const ours = (pull: Pull) => pull.base.repo.id === bound.id && pull.head.repo?.id === bound.id && isWritableChangeBranch(pull.head.ref)
    && pull.user?.type === 'Bot' && pull.user.login === author && Number.isFinite(Date.parse(pull.created_at));
  const get = (suffix: string) => auth.withToken(bound, 'read', token => api.call('GET', `/repos/${KNOWLEDGE_REPOSITORY}/pulls${suffix}`, token));
  return {
    ours,
    // 요청 하나로만 읽는다. 오래된 것부터라 닫을 것이 먼저 온다. full이면 목록에 없는 PR이 더 있을 수 있다.
    async open() {
      const pulls = z.array(Pull).parse(await get(`?state=open&sort=created&direction=asc&per_page=${PAGE}`));
      return { pulls, full: pulls.length >= PAGE };
    },
    // null은 그 번호의 PR이 없는 것이다.
    async read(number: number): Promise<z.infer<typeof PullByNumber> | null> {
      const found = await get(`/${number}`).catch((error: unknown) => { if (isMissing(error)) return null; throw error; });
      if (found === null) return null;
      const pull = PullByNumber.parse(found);
      // 다른 PR의 답으로 가르면 물은 번호의 PR을 닫는다.
      if (pull.number !== number) throw new WriterReadError('read_response_invalid');
      return pull;
    },
  };
}
// 저장소를 확인하고 열린 PR을 읽는다. 읽기만 하고 요청은 다섯이다. 빈 목록은 읽었는데 없다는 뜻이다. 목록에 없는 PR은 이 차례에 보지 않을 뿐이다.
export async function knowledgePulls(source: RememberExpiryPorts['source'], send: typeof fetch, now: Clock) {
  const api = new GitHubApi(send, now);
  const auth = new GitHubAppAuth(source.app, api, now);
  const { bind, confirm } = knowledgeRepository(source, api, auth, now);
  const bound = await bind();
  await confirm(bound);
  const { ours, read, open } = pullReader(bound, api, auth);
  const { pulls, full } = await open();
  return { bound, read, ours, open: pulls, full };
}

export interface RememberExpiryPorts {
  readonly db: Pick<Database, 'query' | 'transaction'>;
  readonly source: { app: GitHubAppCredentials; repositoryId: number };
  readonly now: Clock;
  readonly log: Log;
  readonly send: typeof fetch;
  // 봇이 멈추기 시작했다. 하던 요청을 끊고 새로 시작하지 않는다. 끊긴 것은 다음 차례에 PR을 다시 읽어 잇는다.
  readonly shutdown: AbortSignal;
  readonly runMs?: number;
}
interface Run { readonly cut: AbortSignal; readonly until: number; readonly refusals: Set<number>; closed: StopClosed; code?: string; readonly count: { open: number; closed: number; failed: number } }

export class FrontRememberExpiry {
  constructor(private readonly ports: RememberExpiryPorts) {}

  async step(): Promise<void> {
    const { db, now, log, shutdown } = this.ports;
    // 정지 중에는 차례를 쓰지 않는다. 풀린 뒤의 눈금이 한다.
    if (shutdown.aborted || await stopClosed(db)) return;
    const state = await this.#claim(now());
    if (!state) return;
    const ms = this.ports.runMs ?? RUN_MS;
    const run: Run = { cut: AbortSignal.any([shutdown, AbortSignal.timeout(ms)]), until: performance.now() + ms, refusals: new Set(), closed: undefined, count: { open: 0, closed: 0, failed: 0 } };
    try { await this.#run(state, run); } catch (error) { run.code = codeOf(error, run.refusals); }
    if (run.cut.aborted) run.code = shutdown.aborted ? 'stopping' : 'timeout';
    log('front_remember_expiry', { result: run.closed ?? (run.code ? 'failed' : 'done'), ...run.count, ...(run.code ? { code: run.code } : {}) });
  }

  // 하루의 차례를 잡는다. 일하기 전에 적으므로 실패해도 다음 날 다시 한다. 처음 켠 때는 적기만 하고 하루 뒤에 시작한다.
  async #claim(at: number): Promise<z.infer<typeof State> | undefined> {
    const { db } = this.ports;
    await db.query("INSERT INTO controls(key, value) VALUES ($1, jsonb_build_object('at', $2::bigint, 'pulls', '[]'::jsonb)) ON CONFLICT DO NOTHING", [STATE_KEY, at]);
    const row = (await db.query<{ value: unknown }>("UPDATE controls SET value = value || jsonb_build_object('at', $2::bigint) WHERE key = $1 AND (value->>'at')::bigint <= $3::bigint RETURNING value", [STATE_KEY, at, at - DAY_MS])).rows[0];
    return row && State.parse(row.value);
  }
  async #save(pulls: ReadonlyMap<number, number>): Promise<void> {
    await this.ports.db.query('UPDATE controls SET value = value || $2::jsonb WHERE key = $1', [STATE_KEY, JSON.stringify({ pulls: [...pulls] })]);
  }

  async #run(state: z.infer<typeof State>, run: Run): Promise<void> {
    const { now, source } = this.ports;
    const { cut, count } = run;
    const send: typeof fetch = async (target, init) => {
      cut.throwIfAborted();
      const response = await this.ports.send(target, { ...init, signal: AbortSignal.any([cut, AbortSignal.timeout(REQUEST_MS), ...(init?.signal ? [init.signal] : [])]) });
      if (!response.ok) run.refusals.add(Math.floor(response.status / 100));
      return response;
    };
    // 읽지 못하거나 가를 수 없으면 여기서 던져 아무것도 건드리지 않는다.
    // 배운 문장의 PR은 그 길이 아침마다 고치고 스스로 닫는다. 여기서 닫으면 아직 기한이 남은 문장까지 관리자가 거절한 것이 된다.
    const learned = await learnPullOwner(this.ports.db);
    const { bound, read, ours: byBot, open } = await knowledgePulls(source, send, now);
    const ours = (pull: Pull) => byBot(pull) && !learned(pull);

    const pulls = new Map(state.pulls);
    // 한 번에 다 못 하면 오래된 것부터 한다.
    for (const pull of open.filter(ours)) { count.open++; pulls.set(pull.number, Date.parse(pull.created_at)); }

    const { expiry } = createGitHubWriter({ app: source.app, receipts: new PublicReceipts(), send, now, repositories: async () => ({ id: bound.id, fullName: bound.fullName, installationId: bound.installationId, baseBranches: [] }),
      authorizeWrite: () => this.#permit(run) });
    const target: ChangeTarget = { key: TARGET_KEY, repoId: bound.id };
    const fail = (code: string) => { count.failed++; run.code = code; return false; };
    // 참이면 이 PR에는 더 할 일이 없다.
    const settle = async (number: number): Promise<boolean> => {
      const pull = await read(number);
      if (!pull || !ours(pull) || pull.state !== 'open' || pull.merged_at !== null) return true;
      if (now() - Date.parse(pull.created_at) < EXPIRY_AGE_MS) return false;
      const closed = await expiry.closePull({ target, number });
      // 답을 잃은 닫기는 됐을 수 있다. 번호를 남겨 다음 차례에 다시 읽는다.
      if (closed.kind !== 'confirmed') return fail(closed.code);
      count.closed++;
      return true;
    };
    const due = [...pulls].filter(([, created]) => now() - created >= EXPIRY_AGE_MS).slice(0, EXPIRY_BATCH);
    for (const [number, created] of due) {
      if (cut.aborted || run.closed) break;
      let limited = false;
      const done = await settle(number).catch((error: unknown) => { limited = error instanceof GitHubError && error.status === 429; return fail(codeOf(error, run.refusals)); });
      // 못 한 것은 뒤로 보낸다. 늘 실패하는 PR이 앞을 차지해 나머지가 밀리지 않게 한다.
      pulls.delete(number);
      if (!done) pulls.set(number, created);
      if (limited || run.code?.endsWith('rate_limited')) break;
    }
    if (due.length) await this.#save(pulls);
  }

  // 쓰기마다 보내기 직전에 writer가 부른다. 사람의 말에서 시작한 일이 아니라 권한을 물을 사람이 없다. 관리자가 정한 규칙이고 저장소를 넓히지 않으므로,
  // 봇 전체를 멈추는 정지와 이 일의 시한만 본다. 저장소의 번호와 비공개는 이 차례의 처음에 확인했다.
  async #permit(run: Run): Promise<void> {
    run.cut.throwIfAborted();
    run.closed = await lockedStop(this.ports.db, run.until);
    run.cut.throwIfAborted();
    if (run.closed) throw new PublicationStopped();
  }
}
