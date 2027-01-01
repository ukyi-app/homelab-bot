// 배운 문장을 아침마다 지식 저장소의 PR 하나로 올리는 길. FRONT_LEARN_PULL이 켜졌을 때만 front-learn.ts가 부른다. 병합은 사람만 한다.
// 문장의 글은 메모리와 GitHub에만 둔다. controls의 행과 기록에는 번호, 커밋, 결과 이름만 둔다.
// 모르면 쓰지 않는다: 묶음, main, PR 가운데 하나라도 읽지 못하면 GitHub에 보내는 쓰기가 없다.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { latestSlot } from './briefing.js';
import { gitBlobSha, newChangeBranchName, sha256Hex } from './change-contracts.js';
import type { ChangeTarget, PublicMetadata, WriterOutcome } from './change-contracts.js';
import { publicTraceId, scanPublicPayload } from './change-publication.js';
import { Denied } from './contracts.js';
import type { Clock } from './contracts.js';
import type { Database } from './database.js';
import { withdrawnOf } from './front-input-jobs.js';
import type { FrontLearn } from './front-learn.js';
import { EMPTY_STATE, LEARN_PULL_TITLE, NO_PULL, readLearnPull } from './front-learn-pull-state.js';
import type { LearnPullState } from './front-learn-pull-state.js';
import { LEARN_PULL_KEY } from './front-learn-types.js';
import type { LearnPullProblem, LearnedBundle, LearnedNote, LearnedPort, LearnedReading } from './front-learn-types.js';
import { codeOf, lockedStop, stopClosed } from './front-remember.js';
import { pullReader } from './front-remember-expiry.js';
import type { GitHubAppCredentials } from './github-app.js';
import { PublicationStopped, WriterReadError } from './github-writer.js';
import { KNOWLEDGE_BASE, KNOWLEDGE_FILE_MODE, authorAt, openKnowledge, stepCode, writeCommit } from './knowledge-write.js';
import type { TreeLeaf } from './knowledge-write.js';
import { LEARNED_PATH, charsOf, draftLearned, isFirstRead, parseLearned, targetPath } from './learned-file.js';
import type { LearnedDraft, LearnedLine } from './learned-file.js';
import type { Log } from './log.js';
import type { PolicyGate } from './policy.js';
import { assembledRisk, freeTextRisk, markers } from './public-check.js';
import { localDate } from './zoned-time.js';

// 하루 글보다 이만큼 먼저 올린다. 그 사이에 실패를 두 번 더 해 볼 수 있어야 한다.
export const LEARN_PULL_LEAD_MS = 10 * 60_000;
export const LEARN_PULL_RETRY_MS = 3 * 60_000;
export const LEARN_PULL_ATTEMPTS = 3;
// 아침이 아닐 때 열린 PR을 돌보는 간격. 지울 문장이 생겼는지, 관리자가 닫았는지 본다.
export const LEARN_PULL_CARE_MS = 10 * 60_000;
const TICK_MS = 30_000;
const RUN_MS = 120_000;
// 아침과 돌봄이 일하기 전에 쥐는 실행권(controls의 행 하나). 실행의 시한보다 길어야 도는 중에 다른 봇이 이어받지 않는다. 쥔 채 죽으면 시한 뒤에 다음 실행이 잇는다.
const LEASE_KEY = LEARN_PULL_KEY + '-run';
const LEASE_MS = RUN_MS + 30_000;
const REQUEST_MS = 10_000;
// 하루 글의 원본 시한(BRIEFING.sourceTimeoutMs) 안에 이 시간을 넘기면 문장 없이 수와 주소만 싣는다.
const NOTE_ASK_MS = 7_000;
// 한 번에 물을 수 있는 번호의 수와, 한 번에 알릴 수 있는 닫힌 번호의 수(올리브의 계약이 정한 상한).
const ASK_MAX = 40;
const REJECTED_MAX = 20;
const BRANCH_ROUNDS = 10;
// 읽은 것이 쓰기 직전에 달라져 처음부터 다시 짓는 횟수.
const PASSES = 6;

const BODY = `올리브가 관리자와 나눈 대화에서 배운 문장입니다. 아침마다 이 PR에 더하고, 30일이 지난 문장은 뺍니다.

병합하면 계속 기억합니다. 병합하지 않고 닫으면 여기 있는 문장은 쓰지 않고 다시 올리지 않습니다. "올리브가 정리한 말"은 관리자가 직접 쓴 말이 아니니 맞는지 봐 주세요.`;
const TARGET_KEY = { changeId: sha256Hex(Buffer.from('front-learn-pull')).slice(0, 32), generation: 1 };

export interface LearnPullPorts {
  readonly db: Pick<Database, 'query' | 'transaction'>;
  readonly gate: Pick<PolicyGate, 'authorize' | 'current'>;
  readonly source: { app: GitHubAppCredentials; repositoryId: number };
  readonly briefing: { time: string; timezone: string };
  readonly learned: LearnedPort;
  readonly now: Clock;
  readonly log: Log;
  readonly send: typeof fetch;
  readonly shutdown: AbortSignal;
}

// again: 읽은 것이 그사이 달라졌다. 처음부터 다시 짓는다.
type End = { kind: 'done'; result: string; problem?: LearnPullProblem; withheld?: number } | { kind: 'failed'; code: string } | { kind: 'again' };
type Last = Exclude<End, { kind: 'again' }>;
const AGAIN: End = { kind: 'again' };
const EDITED: End = { kind: 'done', result: 'edited_by_hand', problem: 'edited_by_hand' };
const fail = (code: string): Last & { kind: 'failed' } => ({ kind: 'failed', code });
// run은 쥔 실행권의 번호다. morning이 거짓이면 새 문장을 더하지 않는다. sources는 지금 올리는 문장의 근거가 된 말이다.
// check는 지금 보내려는 쓰기의 직전에 볼 것이고, halt는 그 쓰기를 보내지 않은 까닭이다.
interface Turn {
  readonly run: string; readonly morning: boolean; readonly day: string; readonly cut: AbortSignal; readonly until: number; readonly refusals: Set<number>;
  state: LearnPullState; sources: readonly string[]; check: (() => Promise<End | undefined>) | undefined; halt: End | undefined;
}
type Repository = Awaited<ReturnType<typeof openKnowledge>> & { target: ChangeTarget; pulls: ReturnType<typeof pullReader> };
// 번호로 읽은 PR의 지금. closed는 병합 없이 닫힌 것이고 head는 그때의 끝이다. unknown에서는 아무것도 바꾸지 않는다.
// 열린 PR의 head는 브랜치의 지금 끝이다: PR의 답에 적힌 머리는 늦게 따라올 수 있다.
type OpenPull = { kind: 'open'; number: number; head: string | undefined; base: string };
type Pull = OpenPull | { kind: 'merged' } | { kind: 'closed'; head: string } | { kind: 'unknown'; code: string };
interface Main { head: string; treeSha: string; leaves: TreeLeaf[]; blobSha: string; text: string; lines: LearnedLine[] }

const union = (...lists: (readonly string[])[]): string[] => [...new Set(lists.flat())].sort();
const Blob = z.object({ sha: z.string(), encoding: z.literal('base64'), content: z.string() });

export class LearnPull {
  // 다음에 해 볼 때. 다시 뜬 봇은 기다리지 않고 바로 본다.
  #retryAt = 0;
  #careAt = 0;
  constructor(private readonly ports: LearnPullPorts) {}

  async step(): Promise<void> {
    const { db, now, shutdown } = this.ports;
    // 정지 중에는 차례를 쓰지 않는다. 풀린 뒤의 눈금이 한다.
    if (shutdown.aborted || await stopClosed(db) || !this.#plan(await readLearnPull(db), now())) return;
    const run = randomUUID();
    const held = await db.query('INSERT INTO controls(key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value WHERE (controls.value->>\'until\')::bigint <= $3::bigint RETURNING key',
      [LEASE_KEY, JSON.stringify({ run, until: now() + LEASE_MS }), now()]);
    if (!held.rows.length) return;
    try { await this.#step(run); }
    // 놓지 못한 실행권은 시한이 지나면 풀린다.
    finally { await db.query("DELETE FROM controls WHERE key = $1 AND value->>'run' = $2", [LEASE_KEY, run]).catch(() => {}); }
  }

  // 아침 차례가 와 있으면 그 날짜. 꺼져 있었으면 그날 안에만 한다.
  #due(at: number): string | undefined {
    const { time, timezone } = this.ports.briefing;
    const day = localDate(latestSlot(at + LEARN_PULL_LEAD_MS, time, timezone), timezone);
    return localDate(at, timezone) <= day ? day : undefined;
  }

  #plan(state: LearnPullState | undefined, at: number): { morning: boolean; day: string } | undefined {
    const day = this.#due(at);
    if (day !== undefined && at >= this.#retryAt && state?.date !== day && !(state?.day === day && state.attempts >= LEARN_PULL_ATTEMPTS)) return { morning: true, day };
    if (state && at >= this.#careAt && (state.pull !== null || state.closing !== null || state.next !== null || state.rejected.length)) return { morning: false, day: localDate(at, this.ports.briefing.timezone) };
    return undefined;
  }

  async #step(run: string): Promise<void> {
    const { db, now, shutdown } = this.ports;
    const at = now();
    // 실행권을 쥔 뒤에 읽은 것만 믿는다. 그사이 다른 봇이 이 차례를 마쳤을 수 있다.
    const state = await readLearnPull(db);
    const plan = this.#plan(state, at);
    if (!plan) return;
    const { morning, day } = plan;
    const turn: Turn = { run, morning, day, cut: AbortSignal.any([shutdown, AbortSignal.timeout(RUN_MS)]), until: performance.now() + RUN_MS, refusals: new Set(), state: state ?? EMPTY_STATE, sources: [], check: undefined, halt: undefined };
    this.#careAt = at + LEARN_PULL_CARE_MS;
    if (!morning) { await this.#run(turn); return; }
    if (!state) await db.query('INSERT INTO controls(key, value) VALUES ($1, $2) ON CONFLICT DO NOTHING', [LEARN_PULL_KEY, JSON.stringify(EMPTY_STATE)]);
    // 하기 전에 센다. 도는 중에 죽는 일이 되풀이돼도 세 번에서 멈춘다.
    await this.#save(turn, turn.state.day === day ? { attempts: turn.state.attempts + 1 } : { day, attempts: 1, added: [], problem: null, withheld: 0 });
    const end = await this.#run(turn);
    this.#careAt = now() + LEARN_PULL_CARE_MS;
    if (end.kind === 'done') await this.#save(turn, { date: day, problem: end.problem ?? null, withheld: end.withheld ?? 0 });
    else {
      this.#retryAt = now() + LEARN_PULL_RETRY_MS;
      await this.#save(turn, { problem: 'failed' });
    }
  }

  // 실행권이 아직 이 실행의 것일 때만 적는다.
  async #save(turn: Turn, change: Partial<LearnPullState>): Promise<void> {
    const next = { ...turn.state, ...change };
    const saved = await this.ports.db.query("UPDATE controls SET value = $2::jsonb WHERE key = $1 AND EXISTS (SELECT 1 FROM controls WHERE key = $3 AND value->>'run' = $4) RETURNING key", [LEARN_PULL_KEY, JSON.stringify(next), LEASE_KEY, turn.run]);
    if (!saved.rows.length) throw new WriterReadError('run_lost');
    turn.state = next;
  }

  // 저장소를 확인해 연다. 하루 글의 읽기와 쓰는 실행이 함께 쓴다.
  async #open(cut: AbortSignal, refusals: Set<number>, authorizeWrite: () => Promise<void>): Promise<Repository> {
    const { source, now } = this.ports;
    const send: typeof fetch = async (target, init) => {
      cut.throwIfAborted();
      const response = await this.ports.send(target, { ...init, signal: AbortSignal.any([cut, AbortSignal.timeout(REQUEST_MS), ...(init?.signal ? [init.signal] : [])]) });
      if (!response.ok) refusals.add(Math.floor(response.status / 100));
      return response;
    };
    const opened = await openKnowledge({ source, send, now, authorizeWrite });
    return { ...opened, target: { key: TARGET_KEY, repoId: opened.bound.id }, pulls: pullReader(opened.bound, opened.api, opened.auth) };
  }

  async #run(turn: Turn): Promise<Last> {
    const { log, shutdown } = this.ports;
    let end: End = AGAIN;
    try {
      const repository = await this.#open(turn.cut, turn.refusals, () => this.#permit(turn));
      for (let pass = 0; pass < PASSES && end.kind === 'again'; pass++) {
        turn.sources = [];
        end = await this.#pass(turn, repository);
      }
    } catch (error) { end = fail(codeOf(error, turn.refusals)); }
    const last = end.kind === 'done' ? end : fail(turn.cut.aborted ? shutdown.aborted ? 'stopping' : 'timeout' : end.kind === 'failed' ? end.code : 'unsettled');
    log('front_learn_pull', { turn: turn.morning ? 'morning' : 'care', ...(last.kind === 'failed' ? { result: 'failed', code: last.code } : { result: last.problem ?? last.result }), notes: turn.state.notes.length });
    return last;
  }

  // 쓰기마다 보내기 직전에 writer가 부른다. 그 쓰기의 확인(check)과 정책은 네트워크를 읽으므로 잠금을 잡기 전에 본다.
  // 실행권과 거둔 말은 정지 원장과 같은 트랜잭션에서 본다. 이 뒤에 거둔 말의 문장은 다음 돌봄 차례가 PR에서 뺀다.
  async #permit(turn: Turn): Promise<void> {
    const { db, gate } = this.ports;
    turn.cut.throwIfAborted();
    turn.halt = await turn.check?.().catch((error: unknown) => fail(codeOf(error, turn.refusals)));
    if (turn.halt) throw new PublicationStopped();
    const policy = await gate.current();
    await gate.authorize(policy.owner, { guild: policy.guild, channel: policy.notificationChannel, parent: null, kind: 'channel' });
    const closed = await lockedStop(db, turn.until, async tx => {
      if ((await tx.query('SELECT 1 FROM denied_actors WHERE actor_id = $1', [policy.owner])).rows.length) throw new Denied();
      if (!(await tx.query("SELECT 1 FROM controls WHERE key = $1 AND value->>'run' = $2", [LEASE_KEY, turn.run])).rows.length) turn.halt = fail('run_lost');
      else if ((await withdrawnOf(tx, turn.sources)).size) turn.halt = AGAIN;
    });
    turn.cut.throwIfAborted();
    if (closed || turn.halt) throw new PublicationStopped();
  }
  // 쓰기는 모두 여기로 보낸다. check가 무엇을 돌려주면 보내지 않고, 부른 쪽은 turn.halt로 그 까닭을 안다.
  async #put<T>(turn: Turn, call: () => Promise<WriterOutcome<T>>, check?: Turn['check']): Promise<WriterOutcome<T>> {
    Object.assign(turn, { check, halt: undefined });
    try { return await call(); } finally { turn.check = undefined; }
  }

  // 번호가 많으면 나눠 묻는다. 그사이 장부가 바뀌었으면 답을 섞지 않고 처음부터 다시 묻는다. null은 모르는 것이다.
  async #ask(ids: readonly string[], rejected: readonly string[] = []): Promise<LearnedBundle | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const parts: LearnedBundle[] = [];
      for (let from = 0; from === 0 || from < ids.length; from += ASK_MAX) {
        const read = await this.ports.learned.fetch({ rejected, ask: ids.slice(from, from + ASK_MAX) });
        if (read.kind !== 'bundle') return null;
        parts.push(read.bundle);
      }
      const last = parts.at(-1)!;
      if (parts.every(part => part.ledger === last.ledger)) return { ...last, erase: union(...parts.map(part => part.erase)) };
    }
    return null;
  }

  // 이 길이 PR을 읽는 자리는 여기뿐이다. 이 봇이 이 저장소에 만든 PR만 가른다.
  async #look({ pulls, writer, target }: Repository, number: number, refusals: ReadonlySet<number>): Promise<Pull> {
    try {
      const pull = await pulls.read(number);
      if (!pull || !pulls.ours(pull)) return { kind: 'unknown', code: pull ? 'pull_not_ours' : 'pull_missing' };
      if (pull.merged_at !== null) return { kind: 'merged' };
      if (pull.state === 'closed') return { kind: 'closed', head: pull.head.sha };
      return { kind: 'open', number, base: pull.base.ref, head: (await writer.readBranchHead({ target, branch: pull.head.ref }))?.sha };
    } catch (error) { return { kind: 'unknown', code: codeOf(error, refusals) }; }
  }
  // 모르면 던져 그 시도를 그친다.
  async #known(turn: Turn, repository: Repository, number: number): Promise<Exclude<Pull, { kind: 'unknown' }>> {
    const pull = await this.#look(repository, number, turn.refusals);
    if (pull.kind === 'unknown') throw new WriterReadError(pull.code);
    return pull;
  }
  // 그 브랜치에서 연 PR. 사람도 이 봇의 브랜치로 PR을 열 수 있어 만든 이까지 본다: mine은 이 봇이 만든 것이고, taken은 누구의 것이든 있다는 뜻이다.
  async #onBranch({ writer, target, pulls }: Repository, branch: string): Promise<{ mine: number | undefined; taken: boolean }> {
    const found = await writer.findPulls({ target, headBranch: branch });
    for (const { number } of found) {
      const pull = await pulls.read(number);
      if (!pull) throw new WriterReadError('pull_missing');
      if (pulls.ours(pull)) return { mine: number, taken: true };
    }
    return { mine: undefined, taken: found.length > 0 };
  }
  // 닫기, ref 옮기기, PR 만들기를 보내기 직전에 본다. undefined면 처음 본 그대로다.
  // seen이 null이면 열린 PR이 없다고 아는 것이다. 이 길의 PR이 열려 있으면(관리자가 다시 연 것) 번호만 적는다. head를 적지 않아 끝날 때까지 손댄 PR로 남는다.
  async #still(turn: Turn, repository: Repository, seen: OpenPull | null): Promise<End | undefined> {
    if (seen) {
      const pull = await this.#known(turn, repository, seen.number);
      if (pull.kind !== 'open') return AGAIN;
      return pull.head === seen.head && pull.base === seen.base ? undefined : EDITED;
    }
    const { pulls, full } = await repository.pulls.open();
    const found = pulls.find(pull => repository.pulls.ours(pull) && pull.title === LEARN_PULL_TITLE && pull.head.ref !== turn.state.next?.branch);
    if (!found) return full ? fail('pull_list_incomplete') : undefined;
    await this.#save(turn, { ...NO_PULL, pull: found.number, next: null });
    return EDITED;
  }
  async #text({ read, bound }: Repository, sha: string): Promise<string> {
    const blob = await read(Blob, bound, `/git/blobs/${sha}`);
    const bytes = Buffer.from(blob.content, 'base64');
    if (blob.sha !== sha || gitBlobSha(bytes) !== sha) throw new WriterReadError('read_response_invalid');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  }
  async #leaves({ writer, target }: Repository, commit: string): Promise<{ treeSha: string; leaves: TreeLeaf[] }> {
    const found = await writer.readCommit({ target, sha: commit });
    const tree = found && await writer.readTreeLeaves({ target, sha: found.treeSha });
    if (!tree?.complete) throw new WriterReadError('tree_unreadable');
    return { treeSha: found!.treeSha, leaves: tree.leaves };
  }
  // 닫힌 PR의 배운 문장 파일. 파일이 없으면 빈 글이다.
  async #closedText(repository: Repository, commit: string): Promise<string> {
    const leaf = (await this.#leaves(repository, commit)).leaves.find(item => item.path === LEARNED_PATH);
    return leaf ? this.#text(repository, leaf.blobSha) : '';
  }
  // null은 그 파일이 없는 것이다. 읽었는데 꼴이 어긋난 것은 던진다.
  async #main(repository: Repository): Promise<Main | null> {
    const head = await repository.writer.readBranchHead({ target: repository.target, branch: KNOWLEDGE_BASE });
    if (!head) throw new WriterReadError('tree_unreadable');
    const tree = await this.#leaves(repository, head.sha);
    const leaf = tree.leaves.find(item => item.path === LEARNED_PATH);
    if (!leaf) return null;
    const text = await this.#text(repository, leaf.blobSha);
    const lines = parseLearned(text);
    if (!lines || leaf.mode !== KNOWLEDGE_FILE_MODE) throw new WriterReadError('file_malformed');
    return { head: head.sha, ...tree, blobSha: leaf.blobSha, text, lines };
  }

  // 적어 둔 브랜치의 PR을 상태에 올린다. 앞 PR이 있으면 봇이 닫을 것으로 함께 적는다: 끝난 PR은 이보다 먼저 상태에서 빠진다.
  async #adopt(turn: Turn, number: number): Promise<void> {
    const { state } = turn;
    const next = state.next!;
    await this.#save(turn, {
      pull: number, branch: next.branch, head: next.head, base: next.base, notes: next.notes, next: null,
      added: union(state.added, next.notes.filter(id => !state.notes.includes(id) && !state.rejected.includes(id))),
      ...(state.pull === null || state.pull === number ? {} : { closing: state.pull, closingHead: state.head }),
    });
  }

  async #pass(turn: Turn, repository: Repository): Promise<End> {
    const { writer, target } = repository;
    const { db, gate, now } = this.ports;

    // ---- 읽기와 대조. PR을 main보다 먼저 읽는다: 거꾸로면 그사이 병합된 문장이 main에도 PR에도 없는 것으로 보여 다시 올린다.
    const closing = turn.state.closing === null ? null : await this.#known(turn, repository, turn.state.closing);
    const pull = turn.state.pull === null ? null : await this.#known(turn, repository, turn.state.pull);
    const open = pull?.kind === 'open' ? pull : null;
    const main = await this.#main(repository);
    if (!main) return { kind: 'done', result: 'file_missing', problem: 'file_missing' };
    const inMain = new Set(main.lines.map(line => line.id));
    const { next } = turn.state;
    const adding = next !== null && turn.state.pull !== null && next.branch === turn.state.branch;
    if (pull && !open) {
      // 관리자가 끝낸 PR. 병합 없이 닫았으면 그때 그 파일에 있던 번호가 거절이다. 저장한 목록에는 관리자가 보지 못한 문장이 있거나 본 문장이 빠졌을 수 있다.
      // 번호는 글에서 그대로 찾는다: 사람이 줄의 꼴을 깬 채 닫았어도 읽어야 한다.
      const text = pull.kind === 'closed' && !turn.state.ledgerChanged ? await this.#closedText(repository, pull.head) : '';
      const rejected = union(turn.state.rejected, union(turn.state.notes, next?.notes ?? []).filter(id => text.includes(id) && !inMain.has(id)));
      // 하루 글이 방금 닫은 문장을 새로 배운 것으로 말하지 않게 한다.
      await this.#save(turn, { ...NO_PULL, rejected, added: turn.state.added.filter(id => !rejected.includes(id)), ...(adding ? { next: null } : {}) });
    } else if (open && next && adding) {
      // 열린 PR에 커밋을 더하던 중이었다. 끝이 둘 다 아니면 사람이 커밋한 것이라, 무엇까지 올렸는지 알 수 있게 next를 남긴다.
      if (open.head === next.head) await this.#save(turn, { head: next.head, base: next.base, added: union(turn.state.added, next.notes.filter(id => !turn.state.notes.includes(id))), notes: next.notes, next: null });
      else if (open.head === turn.state.head) await this.#save(turn, { next: null });
    }
    let leftover = false;
    if (next && !adding) {
      const { mine, taken } = await this.#onBranch(repository, next.branch);
      if (mine !== undefined) {
        await this.#adopt(turn, mine);
        return AGAIN;
      }
      // 사람이 그 브랜치로 PR을 열었으면 그 PR과 브랜치는 사람의 것이다. 다음 이름으로 새로 짓는다.
      leftover = !taken && (await writer.readBranchHead({ target, branch: next.branch }))?.sha === next.head;
      if (!leftover) await this.#save(turn, { next: null });
    }

    // ---- 묶음. 관리자가 닫은 문장도 함께 알린다.
    const asked = union([...inMain], turn.state.notes, turn.state.next?.notes ?? []);
    const refused = new Set(turn.state.rejected);
    const told = [...refused].sort().slice(0, REJECTED_MAX);
    const bundle = await this.#ask(asked, told);
    if (!bundle) return fail('unknown');
    // 알린 번호가 묶음에 없는 것을 본 뒤에만 알리기를 마친다.
    if (refused.size) await this.#save(turn, { rejected: turn.state.rejected.filter(id => !told.includes(id) || bundle.notes.some(note => note.note_id === id)) });
    const same = !turn.state.ledgerChanged && (turn.state.ledger === null || bundle.ledger === turn.state.ledger);
    // 장부가 새것이거나 사본에서 되살아났다. 묶음에 없는 번호가 지워진 것인지 알 수 없어 열린 PR을 그대로 둔다.
    if (!same && (open || closing?.kind === 'open')) {
      if (open) await this.#save(turn, { ledgerChanged: true });
      return { kind: 'done', result: 'ledger_changed', problem: 'ledger_changed' };
    }

    // ---- 앞 차례가 마치지 못한 것
    if (closing) {
      if (closing.kind === 'open') {
        if (closing.head !== turn.state.closingHead || closing.base !== KNOWLEDGE_BASE) return EDITED;
        const stop = await this.#close(turn, repository, closing);
        if (stop) return stop;
      }
      await this.#save(turn, { closing: null, closingHead: null });
    }
    if (open && (open.head !== turn.state.head || open.base !== KNOWLEDGE_BASE)) return EDITED;
    if (leftover) {
      const { notes, base } = turn.state.next!;
      const live = new Map(bundle.notes.filter(note => note.expires_at > now()).map(note => [note.note_id, note]));
      const mine = notes.filter(id => !inMain.has(id));
      const sources = mine.flatMap(id => live.get(id)?.input_job_ids ?? []);
      // PR 없이 남은 브랜치의 문장이 그사이 거둬졌거나 기한이 지났으면 PR로 만들지 않는다. 브랜치는 두고 다음 이름으로 새로 짓는다.
      if (!same || base !== main.blobSha || mine.some(id => !live.has(id) || refused.has(id)) || (await withdrawnOf(db, sources)).size) {
        await this.#save(turn, { next: null });
        return AGAIN;
      }
      turn.sources = sources;
      // 남은 브랜치의 내용은 그때의 것이다. PR을 연 뒤 지금 내용에 맞추는 것은 다음 바퀴가 한다.
      return await this.#openPull(turn, repository, await gate.current(), open) ?? AGAIN;
    }
    const { erase } = bundle;
    const gone = await withdrawnOf(db, bundle.notes.flatMap(note => note.input_job_ids));
    const withdrawn = (note: LearnedNote) => note.input_job_ids.some(id => gone.has(id));
    // 아침이 아니면 열린 PR에서 급히 뺄 것이 있을 때만 고친다. 기한만 지난 문장은 아침에 뺀다.
    const drop = new Set([...erase, ...refused, ...bundle.notes.filter(withdrawn).map(note => note.note_id)]);
    if (!turn.morning && !(open && turn.state.notes.some(id => drop.has(id)))) return { kind: 'done', result: 'kept' };

    // ---- 새 내용
    const policy = await gate.current();
    const at = now();
    const wanted = bundle.notes.filter(note => note.expires_at > at && !refused.has(note.note_id) && !inMain.has(note.note_id) && (turn.morning || turn.state.notes.includes(note.note_id)));
    const live = wanted.filter(note => !withdrawn(note));
    const safe = live.filter(note => freeTextRisk([note.sentence, targetPath(note) ?? ''].join('\n'), policy) === null);
    const withheld = live.length - safe.length;
    let beside = 0;
    for (const leaf of main.leaves) if (leaf.mode === KNOWLEDGE_FILE_MODE && isFirstRead(leaf.path)) beside += charsOf(await this.#text(repository, leaf.blobSha));
    const draft = draftLearned(main.lines, safe, erase, beside);
    if (!draft) return fail('sentence_malformed');
    const end = (result: string): End => ({ kind: 'done', result, withheld, ...(draft.full ? { problem: 'file_full' } : {}) });

    if (draft.text === main.text) {
      if (!open) return end('nothing');
      // 남은 문장이 없다. 봇이 닫는 것이라 거절이 아니다.
      await this.#save(turn, { ...NO_PULL, closing: open.number, closingHead: turn.state.head });
      const stop = await this.#close(turn, repository, open);
      if (stop) return stop;
      await this.#save(turn, { closing: null, closingHead: null });
      return end('closed');
    }
    // 브랜치부터 만들어 놓고 멈추지 않게 짓기 전에도 본다. PR을 만들기 직전에 다시 본다.
    const reopened = open ? undefined : await this.#still(turn, repository, null);
    if (reopened) return reopened;
    const content = Buffer.from(draft.text);
    // main의 파일이 그대로면 열린 PR에 커밋을 더하고, 바뀌었으면 충돌하지 않게 새 PR로 옮긴다.
    const extend = open && main.blobSha === turn.state.base ? { parent: open.head!, ...await this.#leaves(repository, open.head!) } : null;
    if (extend?.leaves.find(leaf => leaf.path === LEARNED_PATH)?.blobSha === gitBlobSha(content)) return end('unchanged');

    const placed = safe.filter(note => draft.notes.includes(note.note_id));
    turn.sources = placed.flatMap(note => note.input_job_ids);
    // 첫 blob을 보내기 직전에 본다. 짓는 사이에 묶음이 달라졌거나 기한이 지났으면 아무것도 보내지 않고 처음부터 짓는다.
    const fresh = async () => {
      const latest = await this.#ask(asked);
      if (!latest) return fail('unknown');
      return JSON.stringify(latest) !== JSON.stringify(bundle) || placed.some(note => note.expires_at <= now()) ? AGAIN : undefined;
    };
    const wrote = await this.#write(turn, repository, { policy, main, draft, content, open, extend, ledger: bundle.ledger, fresh });
    return wrote ?? end(extend ? 'extended' : 'opened');
  }

  // undefined면 닫혔다. 답을 잃었거나 거절된 닫기는 PR을 다시 읽어 가른다.
  async #close(turn: Turn, repository: Repository, seen: OpenPull): Promise<End | undefined> {
    const { expiry, target } = repository;
    const { number } = seen;
    const sent = await this.#put(turn, () => expiry.closePull({ target, number }), () => this.#still(turn, repository, seen));
    if (sent.kind === 'confirmed' || (sent.kind !== 'not_sent' && (await this.#known(turn, repository, number)).kind !== 'open')) return undefined;
    return turn.halt ?? fail(stepCode('close', sent));
  }

  // PR의 글, 브랜치, 파일을 한 번에 검사하고 영수증을 남긴다. 영수증이 없으면 쓰기 기관이 아무것도 보내지 않는다.
  #scan(repository: Repository, policy: Awaited<ReturnType<PolicyGate['current']>>, branch: string, at: number, content?: Buffer): boolean {
    const person = authorAt(at);
    const publication: PublicMetadata = { title: LEARN_PULL_TITLE, body: BODY, commitMessage: LEARN_PULL_TITLE, author: person, committer: person, draft: false };
    const scanned = scanPublicPayload({ paths: [LEARNED_PATH], files: content ? [{ path: LEARNED_PATH, content }] : [], publication, branch, marker: branch }, { internalMarkers: markers(policy) });
    if (scanned.ok) repository.receipts.record(TARGET_KEY, scanned.receipt);
    return scanned.ok;
  }

  // undefined면 모두 썼다. fresh는 첫 blob의 직전에 볼 것이다.
  async #write(turn: Turn, repository: Repository, { policy, main, draft, content, open, extend, ledger, fresh }: { policy: Awaited<ReturnType<PolicyGate['current']>>; main: Main; draft: LearnedDraft; content: Buffer;
    open: OpenPull | null; extend: { parent: string; treeSha: string; leaves: TreeLeaf[] } | null; ledger: string; fresh: () => Promise<End | undefined> }): Promise<End | undefined> {
    const { writer, target } = repository;
    const stopped = (code: string) => turn.halt ?? fail(code);
    const at = this.ports.now();
    let branch = extend ? turn.state.branch! : undefined;
    let round = 0;
    for (; !branch && round < BRANCH_ROUNDS; round++) {
      const name = newChangeBranchName(undefined, () => publicTraceId('change', `learned:${turn.day}:${round}`).slice(1));
      if (!(await writer.findPulls({ target, headBranch: name })).length && !await writer.readBranchHead({ target, branch: name })) { branch = name; break; }
    }
    if (!branch) return fail('branch_rounds_exhausted');
    if (!this.#scan(repository, policy, branch, at, content)) return fail('public_check');
    const base = extend ?? { parent: main.head, treeSha: main.treeSha, leaves: main.leaves };
    let first: Turn['check'] = fresh;
    const commit = await writeCommit(writer, { target, parent: base.parent, baseTree: base.treeSha, leaves: base.leaves, files: [{ path: LEARNED_PATH, content }], message: LEARN_PULL_TITLE, at }, call => {
      const check = first;
      first = undefined;
      return this.#put(turn, call, check);
    });
    if (!commit.ok) return stopped(commit.code);
    const { commitSha } = commit;
    await this.#save(turn, { next: { branch, head: commitSha, base: main.blobSha, notes: draft.notes, round }, ...(turn.state.pull === null ? { ledger } : {}) });
    if (extend) {
      const moved = await this.#put(turn, () => writer.fastForwardBranch({ target, branch, expectedHead: extend.parent, sha: commitSha }), () => this.#still(turn, repository, open));
      // 쓰기 기관도 보내기 전에 브랜치의 끝을 본다. 봇이 올린 커밋이 아니면 사람의 것이다.
      if (moved.kind !== 'confirmed') return turn.halt ?? (moved.code === 'head_changed' ? EDITED : fail(stepCode('ref', moved)));
      await this.#save(turn, { head: commitSha, base: main.blobSha, notes: draft.notes, next: null, added: union(turn.state.added, draft.notes.filter(id => !turn.state.notes.includes(id))) });
      return undefined;
    }
    const ref = await this.#put(turn, () => writer.createRef({ target, branch, sha: commitSha }));
    if (!(ref.kind === 'confirmed' && ref.value.sha === commitSha) && (ref.kind === 'not_sent' || (await writer.readBranchHead({ target, branch }))?.sha !== commitSha)) return stopped(stepCode('ref', ref));
    // 앞 PR을 닫는 것은 상태를 처음부터 읽는 다음 바퀴가 한다.
    return await this.#openPull(turn, repository, policy, open) ?? (turn.state.closing === null ? undefined : AGAIN);
  }

  // 적어 둔 브랜치로 PR을 만들고 상태에 올린다. undefined면 올렸다.
  async #openPull(turn: Turn, repository: Repository, policy: Awaited<ReturnType<PolicyGate['current']>>, open: OpenPull | null): Promise<End | undefined> {
    const { writer, target } = repository;
    const { branch } = turn.state.next!;
    if (repository.receipts.branchOf(TARGET_KEY) !== branch && !this.#scan(repository, policy, branch, this.ports.now())) return fail('public_check');
    const sent = await this.#put(turn, () => writer.createPull({ target, branch, baseBranch: KNOWLEDGE_BASE, title: LEARN_PULL_TITLE, body: BODY, draft: false }), () => this.#still(turn, repository, open));
    const made = sent.kind === 'confirmed' ? sent.value.number : sent.kind === 'not_sent' ? undefined : (await this.#onBranch(repository, branch)).mine;
    if (made === undefined) return turn.halt ?? fail(stepCode('pull', sent));
    await this.#adopt(turn, made);
    return undefined;
  }

  // 하루 글을 짓기 직전의 PR. 쓰지 않는다.
  async #peek(number: number, cut: AbortSignal): Promise<Pull> {
    const refusals = new Set<number>();
    try { return await this.#look(await this.#open(cut, refusals, async () => { throw new Denied(); }), number, refusals); }
    catch (error) { return { kind: 'unknown', code: codeOf(error, refusals) }; }
  }

  // 08:50 글이 실을 것. 문장은 올리브에 다시 물어 고른다: 상태에는 번호만 있다.
  async note(): Promise<LearnedReading> {
    const { db, gate, now, briefing, shutdown } = this.ports;
    const state = await readLearnPull(db) ?? EMPTY_STATE;
    const today = localDate(latestSlot(now(), briefing.time, briefing.timezone), briefing.timezone);
    // 그날 아침 차례가 끝나지 않았으면 added와 problem은 앞 날의 것이거나 아직 바뀌는 중이다.
    const added = state.date === today ? state.added : [];
    const reading: LearnedReading = { sentences: [], hidden: 0, pull: state.pull, withheld: state.withheld, problem: state.day === today ? state.problem : null };
    if (state.pull === null && !added.length) return reading;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), NOTE_ASK_MS); });
    const pull = state.pull === null ? null : this.#peek(state.pull, AbortSignal.any([shutdown, AbortSignal.timeout(NOTE_ASK_MS)]));
    const read = await Promise.race([Promise.all([added.length ? this.#ask(added) : null, pull]), late]).finally(() => clearTimeout(timer));
    const [bundle, seen] = read ?? [null, null];
    // 병합하지 않고 닫은 PR의 문장은 싣지 않는다. 돌봄 차례가 아직 보지 못한 것일 수 있다.
    if (seen?.kind === 'closed') return { ...reading, pull: null };
    if (seen?.kind === 'merged') reading.pull = null;
    // PR을 읽지 못했으면 닫힌 것일 수 있고, 장부가 바뀌었으면 묶음에 없는 번호를 가를 수 없다. 올린 수만 말한다.
    if (!bundle || seen?.kind === 'unknown' || bundle.ledger !== state.ledger) return { ...reading, hidden: added.length };
    const policy = await gate.current();
    const notes = new Map<string, LearnedNote>(bundle.notes.map(note => [note.note_id, note]));
    const gone = await withdrawnOf(db, added.flatMap(id => notes.get(id)?.input_job_ids ?? []));
    const kept = added.filter(id => !bundle.erase.includes(id) && !notes.get(id)?.input_job_ids.some(job => gone.has(job)));
    for (const note of bundle.notes.filter(item => kept.includes(item.note_id))) {
      if (assembledRisk(note.sentence, policy) === null) reading.sentences.push({ text: note.sentence, arranged: note.grade === 'arranged', inputs: note.input_job_ids });
    }
    return { ...reading, hidden: kept.length - reading.sentences.length };
  }
}

export function createLearnPull(ports: LearnPullPorts): FrontLearn {
  const pull = new LearnPull(ports);
  return { loops: [{ name: 'front_learn_pull', everyMs: TICK_MS, step: () => pull.step() }], note: () => pull.note(), metrics: () => '' };
}
