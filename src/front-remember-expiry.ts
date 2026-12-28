// "기억해 둬"로 올린 PR의 뒤 정리: 만든 지 30일이 지나도록 병합되지 않은 PR을 닫고 그 브랜치를 지운다. 하루에 한 번 돌고 아무에게도 알리지 않는다.
// 스위치(FRONT_REMEMBER)가 켜졌을 때만 조립한다(main.ts). 병합된 PR은 닫지 않고 그 브랜치도 지우지 않는다.
// 기록과 DB에는 수, PR 번호와 만든 때, 고정된 이름만 둔다. PR의 제목과 글, 브랜치와 파일의 이름은 옮기지 않는다.
import { z } from 'zod';
import { isWritableChangeBranch, sha256Hex } from './change-contracts.js';
import type { ChangeTarget } from './change-contracts.js';
import { PublicReceipts } from './change-publication.js';
import type { Clock } from './contracts.js';
import type { Database } from './database.js';
import { PLACED_KEY, codeOf, lockedStop, stopClosed } from './front-remember.js';
import type { StopClosed } from './front-remember.js';
import { GitHubApi, GitHubAppAuth } from './github-app.js';
import type { GitHubAppCredentials } from './github-app.js';
import { PublicationStopped, WriterReadError, createGitHubWriter } from './github-writer.js';
import type { Log } from './log.js';
import { KNOWLEDGE_REPOSITORY, isMissing, knowledgeRepository } from './repository-knowledge.js';
import { GitHubError } from './review.js';

const DAY_MS = 86_400_000;
export const EXPIRY_AGE_MS = 30 * DAY_MS;
// 차례가 왔는지 보는 눈금. 마지막으로 돈 때는 DB에 있어 봇이 다시 떠도 하루가 차기 전에는 GitHub을 부르지 않는다.
export const EXPIRY_TICK_MS = 3_600_000;
// 한 번에 닫거나 지우는 PR의 수.
export const EXPIRY_BATCH = 10;
const PAGE = 100;
const LOOKUPS_MAX = 50;
const RUN_MS = 120_000;
const REQUEST_MS = 10_000;
const TARGET_KEY = { changeId: sha256Hex(Buffer.from('front-remember-expiry')).slice(0, 32), generation: 1 };

// 이 일이 이어 볼 것. pulls는 [PR 번호, 만든 때]이고 앞에 있는 것부터 한다. seen은 표식(PLACED_KEY)을 어디까지 옮겨 왔는지다.
// 닫힌 PR의 남은 브랜치는 열린 PR 목록에 나오지 않아, 여기 적힌 번호로만 찾는다.
const STATE_KEY = 'front-remember-expiry';
const State = z.object({ seen: z.number().int().nonnegative(), pulls: z.array(z.tuple([z.number().int().positive(), z.number()])) });

const Pull = z.object({
  number: z.number().int().positive(), state: z.enum(['open', 'closed']), merged_at: z.string().nullable(), created_at: z.string(),
  user: z.object({ login: z.string(), type: z.string() }).nullable(),
  head: z.object({ ref: z.string(), sha: z.string(), repo: z.object({ id: z.number().int() }).nullable() }), base: z.object({ ref: z.string(), repo: z.object({ id: z.number().int() }) }),
});
type Pull = z.infer<typeof Pull>;

// 지식 저장소의 열린 PR과, 그 가운데 "기억해 둬"로 올린 것(ours)을 가르는 규칙. 30일 정리와 하루 글(briefing-remembered.ts)이 함께 쓴다. 읽기만 하고 요청은 다섯이다.
// 읽지 못하거나 가를 수 없으면 던진다. 빈 목록은 읽었는데 없다는 뜻이다. full이면 목록에 없는 PR이 더 있을 수 있다.
export async function knowledgePulls(source: RememberExpiryPorts['source'], send: typeof fetch, now: Clock) {
  const api = new GitHubApi(send, now);
  const auth = new GitHubAppAuth(source.app, api, now);
  const { bind, confirm } = knowledgeRepository(source, api, auth, now);
  const bound = await bind();
  await confirm(bound);
  // 이름을 모르면 어느 PR이 이 봇의 것인지 가를 수 없다.
  if (!bound.appSlug) throw new WriterReadError('author_unknown');
  const author = `${bound.appSlug}[bot]`;
  // 사람의 계정 이름에는 대괄호를 쓸 수 없어 이 이름은 App의 것뿐이다. 읽지 못한 칸이 있으면 봇의 것이 아니라고 본다.
  const ours = (pull: Pull) => pull.base.repo.id === bound.id && pull.head.repo?.id === bound.id && isWritableChangeBranch(pull.head.ref)
    && pull.user?.type === 'Bot' && pull.user.login === author && Number.isFinite(Date.parse(pull.created_at));
  const get = (suffix: string) => auth.withToken(bound, 'read', token => api.call('GET', `/repos/${KNOWLEDGE_REPOSITORY}/pulls${suffix}`, token));
  // 요청 하나로만 읽는다. 쪽을 넘기면 그 사이 닫힌 PR의 자리로 뒤의 PR이 밀려 어느 쪽에도 나오지 않는다. 오래된 것부터라 닫을 것이 먼저 온다.
  const open = z.array(Pull).parse(await get(`?state=open&sort=created&direction=asc&per_page=${PAGE}`));
  return { bound, get, ours, open, full: open.length >= PAGE };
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
interface Run { readonly cut: AbortSignal; readonly until: number; readonly refusals: Set<number>; closed: StopClosed; code?: string; full?: boolean; readonly count: { open: number; closed: number; deleted: number; kept: number; failed: number } }

export class FrontRememberExpiry {
  constructor(private readonly ports: RememberExpiryPorts) {}

  async step(): Promise<void> {
    const { db, now, log, shutdown } = this.ports;
    // 정지 중에는 차례를 쓰지 않는다. 풀린 뒤의 눈금이 한다.
    if (shutdown.aborted || await stopClosed(db)) return;
    const state = await this.#claim(now());
    if (!state) return;
    const ms = this.ports.runMs ?? RUN_MS;
    const run: Run = { cut: AbortSignal.any([shutdown, AbortSignal.timeout(ms)]), until: performance.now() + ms, refusals: new Set(), closed: undefined, count: { open: 0, closed: 0, deleted: 0, kept: 0, failed: 0 } };
    try { await this.#run(state, run); } catch (error) { run.code = codeOf(error, run.refusals); }
    if (run.cut.aborted) run.code = shutdown.aborted ? 'stopping' : 'timeout';
    log('front_remember_expiry', { result: run.closed ?? (run.code ? 'failed' : 'done'), ...run.count, ...(run.full ? { list: 'full' } : {}), ...(run.code ? { code: run.code } : {}) });
  }

  // 하루의 차례를 잡는다. 일하기 전에 적으므로 실패해도 다음 날 다시 한다. 처음 켠 때는 적기만 하고 하루 뒤에 시작한다.
  async #claim(at: number): Promise<z.infer<typeof State> | undefined> {
    const { db } = this.ports;
    await db.query("INSERT INTO controls(key, value) VALUES ($1, jsonb_build_object('at', $2::bigint, 'seen', 0, 'pulls', '[]'::jsonb)) ON CONFLICT DO NOTHING", [STATE_KEY, at]);
    const row = (await db.query<{ value: unknown }>("UPDATE controls SET value = value || jsonb_build_object('at', $2::bigint) WHERE key = $1 AND (value->>'at')::bigint <= $3::bigint RETURNING value", [STATE_KEY, at, at - DAY_MS])).rows[0];
    return row && State.parse(row.value);
  }
  async #save(seen: number, pulls: ReadonlyMap<number, number>): Promise<void> {
    await this.ports.db.query('UPDATE controls SET value = value || $2::jsonb WHERE key = $1', [STATE_KEY, JSON.stringify({ seen, pulls: [...pulls] })]);
  }

  async #run(state: z.infer<typeof State>, run: Run): Promise<void> {
    const { db, now, source } = this.ports;
    const { cut, count } = run;
    const send: typeof fetch = async (target, init) => {
      cut.throwIfAborted();
      const response = await this.ports.send(target, { ...init, signal: AbortSignal.any([cut, AbortSignal.timeout(REQUEST_MS), ...(init?.signal ? [init.signal] : [])]) });
      if (!response.ok) run.refusals.add(Math.floor(response.status / 100));
      return response;
    };
    // 읽지 못하거나 가를 수 없으면 여기서 던져 아무것도 건드리지 않는다.
    const { bound, get, ours, open, full } = await knowledgePulls(source, send, now);
    run.full = full;
    const read = async (number: number): Promise<Pull | null> => {
      const found = await get(`/${number}`).catch((error: unknown) => { if (isMissing(error)) return null; throw error; });
      if (found === null) return null;
      const pull = Pull.parse(found);
      // 다른 PR의 답으로 가르면 물은 번호의 PR을 닫는다.
      if (pull.number !== number) throw new WriterReadError('read_response_invalid');
      return pull;
    };

    // 열린 PR이 바탕으로 쓰는 브랜치. 지우면 그 PR이 바탕을 잃으므로 누가 언제 연 것이든 센다. 목록을 읽은 뒤에 생긴 것은 모른다.
    const bases = new Set(open.filter(pull => pull.base.repo.id === bound.id).map(pull => pull.base.ref));
    const pulls = new Map(state.pulls);
    // 한 번에 다 못 하면 오래된 것부터 한다.
    for (const pull of open.filter(ours)) { count.open++; pulls.set(pull.number, Date.parse(pull.created_at)); }
    // 하루가 차기 전에 관리자가 닫은 PR은 열린 목록에 한 번도 나오지 않는다. 답과 함께 남긴 표식으로 찾는다.
    const placed = (await db.query<{ pull: number }>("SELECT pull FROM (SELECT DISTINCT (value->>'pull')::int AS pull FROM controls WHERE starts_with(key, $1) AND jsonb_typeof(value->'pull') = 'number' AND value->'pull' > to_jsonb($2::int)) p ORDER BY pull LIMIT $3",
      [PLACED_KEY, state.seen, LOOKUPS_MAX])).rows.map(row => row.pull);
    for (const number of placed) {
      if (pulls.has(number)) continue;
      const pull = await read(number);
      if (pull && ours(pull) && pull.merged_at === null) pulls.set(number, Date.parse(pull.created_at));
    }
    const seen = placed.at(-1) ?? state.seen;
    // 닫기보다 먼저 적는다. 닫은 뒤 지우지 못하고 끝나면 이 번호로만 다시 찾는다.
    await this.#save(seen, pulls);

    const { expiry } = createGitHubWriter({ app: source.app, receipts: new PublicReceipts(), send, now, repositories: async () => ({ id: bound.id, fullName: bound.fullName, installationId: bound.installationId, baseBranches: [] }),
      authorizeWrite: () => this.#permit(run) });
    const target: ChangeTarget = { key: TARGET_KEY, repoId: bound.id };
    const fail = (code: string) => { count.failed++; run.code = code; return false; };
    // 참이면 이 PR에는 더 할 일이 없다.
    const settle = async (number: number): Promise<boolean> => {
      const pull = await read(number);
      if (!pull || !ours(pull) || pull.merged_at !== null) return true;
      if (now() - Date.parse(pull.created_at) < EXPIRY_AGE_MS) return false;
      let lost: string | undefined;
      if (pull.state === 'open') {
        const closed = await expiry.closePull({ target, number });
        if (closed.kind === 'confirmed') count.closed++;
        // 답을 잃은 닫기는 됐을 수 있다. deleteBranch가 PR을 다시 읽어 닫혔을 때만 지운다.
        else if (closed.kind === 'unknown') lost = closed.code;
        else return fail(closed.code);
      }
      // 목록이 가득 찬 날에는 보이지 않는 PR이 이 브랜치를 바탕으로 쓰는지 말할 수 없다. 다 보이는 날에 지운다.
      if (run.full || bases.has(pull.head.ref)) {
        // 여기서는 PR을 다시 읽지 않아, 답을 잃은 닫기가 됐는지 모른다.
        if (lost) return fail(lost);
        count.kept++;
        return false;
      }
      const gone = await expiry.deleteBranch({ target, number, branch: pull.head.ref, sha: pull.head.sha });
      if (gone.kind === 'confirmed') {
        if (lost) count.closed++;
        if (gone.value.deleted) count.deleted++;
        return true;
      }
      if (gone.code !== 'head_changed' && gone.code !== 'branch_merged' && gone.code !== 'branch_in_use') return fail(gone.code);
      count.kept++;
      // 함께 쓰는 열린 PR이 닫히면 지울 수 있다. 나머지 둘은 이 봇이 지울 브랜치가 아니다.
      return gone.code !== 'branch_in_use';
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
    if (due.length) await this.#save(seen, pulls);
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
