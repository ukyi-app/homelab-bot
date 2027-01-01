// 배운 문장을 아침마다 지식 저장소의 PR 하나로 올리는 길. FRONT_LEARN_PULL이 켜졌을 때만 front-learn.ts가 부른다. 병합은 사람만 한다.
// 문장의 글은 메모리와 GitHub에만 둔다. controls의 행과 기록에는 번호, 커밋, 결과 이름만 둔다.
// 모르면 쓰지 않는다: 묶음, main, PR 가운데 하나라도 읽지 못하면 GitHub에 보내는 쓰기가 없다.
import { z } from 'zod';
import { latestSlot } from './briefing.js';
import { gitBlobSha, newChangeBranchName, sha256Hex } from './change-contracts.js';
import type { ChangeTarget, PublicMetadata, WriterPullSnapshot } from './change-contracts.js';
import { publicTraceId, scanPublicPayload } from './change-publication.js';
import { Denied } from './contracts.js';
import type { Clock } from './contracts.js';
import type { Database } from './database.js';
import { withdrawnOf } from './front-input-jobs.js';
import type { FrontLearn } from './front-learn.js';
import { EMPTY_STATE, NO_PULL, readLearnPull } from './front-learn-pull-state.js';
import type { LearnPullState } from './front-learn-pull-state.js';
import { LEARN_PULL_KEY } from './front-learn-types.js';
import type { LearnPullProblem, LearnedBundle, LearnedNote, LearnedPort, LearnedReading } from './front-learn-types.js';
import { codeOf, lockedStop, stopClosed } from './front-remember.js';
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
const REQUEST_MS = 10_000;
// 하루 글의 원본 시한(BRIEFING.sourceTimeoutMs) 안에 이 시간을 넘기면 문장 없이 수와 주소만 싣는다.
const NOTE_ASK_MS = 7_000;
// 한 번에 물을 수 있는 번호의 수와, 한 번에 알릴 수 있는 닫힌 번호의 수(올리브의 계약이 정한 상한).
const ASK_MAX = 40;
const REJECTED_MAX = 20;
const BRANCH_ROUNDS = 10;
// 읽은 것이 쓰기 직전에 달라져 처음부터 다시 짓는 횟수.
const PASSES = 4;

const TITLE = '대화에서 배운 것';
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
const fail = (code: string): Last & { kind: 'failed' } => ({ kind: 'failed', code });
// morning이 거짓이면 새 문장을 더하지 않는다. sources는 지금 올리는 문장의 근거가 된 말이고, withdrawn은 쓰기 직전에 그 말이 거둬졌다는 뜻이다.
interface Turn { readonly morning: boolean; readonly day: string; readonly cut: AbortSignal; readonly until: number; readonly refusals: Set<number>; state: LearnPullState; sources: readonly string[]; withdrawn: boolean }
type Repository = Awaited<ReturnType<typeof openKnowledge>> & { target: ChangeTarget };
// head는 열린 PR이면 브랜치의 지금 끝이고(PR의 답에 적힌 머리는 늦게 따라올 수 있다), 끝난 PR이면 그때의 머리다.
type Seen = WriterPullSnapshot & { head: string | undefined };
interface Main { head: string; treeSha: string; leaves: TreeLeaf[]; blobSha: string; text: string; lines: LearnedLine[] }

const isOpen = (pull: WriterPullSnapshot | null): boolean => pull !== null && pull.state === 'open' && !pull.merged;
const isRefused = (pull: WriterPullSnapshot | null): boolean => pull !== null && pull.state === 'closed' && !pull.merged;
const union = (...lists: (readonly string[])[]): string[] => [...new Set(lists.flat())].sort();
const Blob = z.object({ sha: z.string(), encoding: z.literal('base64'), content: z.string() });

export class LearnPull {
  #busy = false;
  // 다음에 해 볼 때. 다시 뜬 봇은 기다리지 않고 바로 본다.
  #retryAt = 0;
  #careAt = 0;
  constructor(private readonly ports: LearnPullPorts) {}

  async step(): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try { await this.#step(); } finally { this.#busy = false; }
  }

  // 아침 차례가 와 있으면 그 날짜. 꺼져 있었으면 그날 안에만 한다.
  #due(at: number): string | undefined {
    const { time, timezone } = this.ports.briefing;
    const day = localDate(latestSlot(at + LEARN_PULL_LEAD_MS, time, timezone), timezone);
    return localDate(at, timezone) <= day ? day : undefined;
  }

  async #step(): Promise<void> {
    const { db, now, shutdown, briefing } = this.ports;
    // 정지 중에는 차례를 쓰지 않는다. 풀린 뒤의 눈금이 한다.
    if (shutdown.aborted || await stopClosed(db)) return;
    const at = now();
    const state = await readLearnPull(db);
    const day = this.#due(at);
    if (day !== undefined && at >= this.#retryAt && state?.date !== day && !(state?.day === day && state.attempts >= LEARN_PULL_ATTEMPTS)) {
      if (!state) await db.query('INSERT INTO controls(key, value) VALUES ($1, $2) ON CONFLICT DO NOTHING', [LEARN_PULL_KEY, JSON.stringify(EMPTY_STATE)]);
      const turn = this.#turn(state ?? EMPTY_STATE, true, day);
      // 하기 전에 센다. 도는 중에 죽는 일이 되풀이돼도 세 번에서 멈춘다.
      await this.#save(turn, turn.state.day === day ? { attempts: turn.state.attempts + 1 } : { day, attempts: 1, added: [], problem: null, withheld: 0 });
      const end = await this.#run(turn);
      this.#careAt = now() + LEARN_PULL_CARE_MS;
      if (end.kind === 'done') await this.#save(turn, { date: day, problem: end.problem ?? null, withheld: end.withheld ?? 0 });
      else {
        this.#retryAt = now() + LEARN_PULL_RETRY_MS;
        await this.#save(turn, { problem: 'failed' });
      }
    } else if (state && at >= this.#careAt && (state.pull !== null || state.closing !== null || state.next !== null || state.rejected.length)) {
      this.#careAt = at + LEARN_PULL_CARE_MS;
      await this.#run(this.#turn(state, false, localDate(at, briefing.timezone)));
    }
  }
  #turn(state: LearnPullState, morning: boolean, day: string): Turn {
    return { morning, day, cut: AbortSignal.any([this.ports.shutdown, AbortSignal.timeout(RUN_MS)]), until: performance.now() + RUN_MS, refusals: new Set(), state, sources: [], withdrawn: false };
  }

  // 앞에서 읽은 값 그대로일 때만 바꾼다. 봇 둘이 잠깐 함께 떠 있어도 하려는 쓰기를 적는 것은 하나뿐이다.
  async #save(turn: Turn, change: Partial<LearnPullState>): Promise<void> {
    const next = { ...turn.state, ...change };
    const saved = await this.ports.db.query('UPDATE controls SET value = $2::jsonb WHERE key = $1 AND value = $3::jsonb RETURNING key', [LEARN_PULL_KEY, JSON.stringify(next), JSON.stringify(turn.state)]);
    if (!saved.rows.length) throw new WriterReadError('state_changed');
    turn.state = next;
  }

  async #run(turn: Turn): Promise<Last> {
    const { source, now, log, shutdown } = this.ports;
    const send: typeof fetch = async (target, init) => {
      turn.cut.throwIfAborted();
      const response = await this.ports.send(target, { ...init, signal: AbortSignal.any([turn.cut, AbortSignal.timeout(REQUEST_MS), ...(init?.signal ? [init.signal] : [])]) });
      if (!response.ok) turn.refusals.add(Math.floor(response.status / 100));
      return response;
    };
    let end: End = AGAIN;
    try {
      const opened = await openKnowledge({ source, send, now, authorizeWrite: () => this.#permit(turn) });
      const repository: Repository = { ...opened, target: { key: TARGET_KEY, repoId: opened.bound.id } };
      for (let pass = 0; pass < PASSES && end.kind === 'again'; pass++) {
        turn.sources = [];
        turn.withdrawn = false;
        end = await this.#pass(turn, repository);
      }
    } catch (error) { end = fail(codeOf(error, turn.refusals)); }
    const last = end.kind === 'done' ? end : fail(turn.cut.aborted ? shutdown.aborted ? 'stopping' : 'timeout' : end.kind === 'failed' ? end.code : 'unsettled');
    log('front_learn_pull', { turn: turn.morning ? 'morning' : 'care', ...(last.kind === 'failed' ? { result: 'failed', code: last.code } : { result: last.problem ?? last.result }), notes: turn.state.notes.length });
    return last;
  }

  // 쓰기마다 보내기 직전에 writer가 부른다. 정책은 파일이나 네트워크에서 읽으므로 잠금을 잡기 전에 본다.
  // 거둔 말은 정지 원장과 같은 트랜잭션에서 본다. 이 뒤에 거둔 말의 문장은 다음 돌봄 차례가 PR에서 뺀다.
  async #permit(turn: Turn): Promise<void> {
    const { db, gate } = this.ports;
    turn.cut.throwIfAborted();
    const policy = await gate.current();
    await gate.authorize(policy.owner, { guild: policy.guild, channel: policy.notificationChannel, parent: null, kind: 'channel' });
    const closed = await lockedStop(db, turn.until, async tx => {
      if ((await tx.query('SELECT 1 FROM denied_actors WHERE actor_id = $1', [policy.owner])).rows.length) throw new Denied();
      turn.withdrawn = (await withdrawnOf(tx, turn.sources)).size > 0;
    });
    turn.cut.throwIfAborted();
    if (closed || turn.withdrawn) throw new PublicationStopped();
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

  async #see({ writer, target }: Repository, number: number): Promise<Seen> {
    const pull = await writer.readPull({ target, number });
    if (!pull) throw new WriterReadError('pull_missing');
    return { ...pull, head: isOpen(pull) ? (await writer.readBranchHead({ target, branch: pull.headBranch }))?.sha : pull.headSha };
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

  // PR 하나를 상태에 올린다. 앞 PR이 열려 있으면 봇이 닫을 것으로 함께 적는다. 이미 병합 없이 닫혔으면 봇이 닫은 적이 없으므로 관리자의 거절이다.
  async #adopt(turn: Turn, repository: Repository, number: number): Promise<void> {
    const { state } = turn;
    const next = state.next!;
    const old = state.pull === null || state.pull === number ? null : await this.#see(repository, state.pull);
    await this.#save(turn, {
      pull: number, branch: next.branch, head: next.head, base: next.base, notes: next.notes, next: null,
      added: union(state.added, next.notes.filter(id => !state.notes.includes(id))),
      ...(isOpen(old) ? { closing: old!.number, closingHead: state.head } : {}), ...(isRefused(old) ? { rejected: union(state.rejected, state.notes) } : {}),
    });
  }

  async #pass(turn: Turn, repository: Repository): Promise<End> {
    const { writer, target } = repository;
    const { db, gate, now } = this.ports;

    // ---- 읽기와 대조. PR을 main보다 먼저 읽는다: 거꾸로면 그사이 병합된 문장이 main에도 PR에도 없는 것으로 보여 다시 올린다.
    let leftover = false;
    const { next } = turn.state;
    if (next && turn.state.pull !== null && next.branch === turn.state.branch) {
      // 열린 PR에 커밋을 더하던 중이었다.
      const { head } = await this.#see(repository, turn.state.pull);
      await this.#save(turn, head === next.head ? { head, base: next.base, added: union(turn.state.added, next.notes.filter(id => !turn.state.notes.includes(id))), notes: next.notes, next: null } : { next: null });
    } else if (next) {
      const pulls = await writer.findPulls({ target, headBranch: next.branch });
      const found = pulls.find(isOpen) ?? pulls[0];
      if (found) await this.#adopt(turn, repository, found.number);
      else {
        leftover = (await writer.readBranchHead({ target, branch: next.branch }))?.sha === next.head;
        if (!leftover) await this.#save(turn, { next: null });
      }
    }
    const closing = turn.state.closing === null ? null : await this.#see(repository, turn.state.closing);
    const pull = turn.state.pull === null ? null : await this.#see(repository, turn.state.pull);
    const main = await this.#main(repository);
    if (!main) return { kind: 'done', result: 'file_missing', problem: 'file_missing' };
    const inMain = new Set(main.lines.map(line => line.id));
    const asked = union([...inMain], turn.state.notes, turn.state.next?.notes ?? []);
    let bundle = await this.#ask(asked);
    if (!bundle) return fail('unknown');
    const same = turn.state.ledger === null || bundle.ledger === turn.state.ledger;
    // 장부가 새것이거나 사본에서 되살아났다. 묶음에 없는 번호가 지워진 것인지 알 수 없어 열린 PR을 그대로 둔다.
    if (!same && (isOpen(closing) || isOpen(pull))) return { kind: 'done', result: 'ledger_changed', problem: 'ledger_changed' };

    // ---- 앞 차례가 마치지 못한 것
    if (closing) {
      if (isOpen(closing)) {
        if (closing.head !== turn.state.closingHead) return { kind: 'done', result: 'edited_by_hand', problem: 'edited_by_hand' };
        const code = await this.#close(repository, closing.number);
        if (code) return fail(code);
      }
      await this.#save(turn, { closing: null, closingHead: null });
    }
    // 관리자가 끝낸 PR. 남은 브랜치보다 먼저 본다: 거절한 문장이 그 브랜치에 있으면 PR로 만들지 않아야 한다.
    if (pull && !isOpen(pull)) {
      await this.#save(turn, { ...NO_PULL, ...(isRefused(pull) && same ? { rejected: union(turn.state.rejected, turn.state.notes.filter(id => !inMain.has(id))) } : {}) });
    }
    if (leftover) {
      const { notes, base } = turn.state.next!;
      const live = new Map(bundle.notes.filter(note => note.expires_at > now()).map(note => [note.note_id, note]));
      const mine = notes.filter(id => !inMain.has(id));
      const sources = mine.flatMap(id => live.get(id)?.input_job_ids ?? []);
      // PR 없이 남은 브랜치의 문장이 그사이 거둬졌거나 기한이 지났으면 PR로 만들지 않는다. 브랜치는 두고 다음 이름으로 새로 짓는다.
      if (!same || base !== main.blobSha || mine.some(id => !live.has(id) || turn.state.rejected.includes(id)) || (await withdrawnOf(db, sources)).size) {
        await this.#save(turn, { next: null });
        return AGAIN;
      }
      turn.sources = sources;
      // 남은 브랜치의 내용은 그때의 것이다. PR을 연 뒤 지금 내용에 맞추는 것은 다음 바퀴가 한다.
      return await this.#openPull(turn, repository, await gate.current()) ?? AGAIN;
    }

    // ---- 관리자가 닫은 문장을 올리브에 알린다.
    const refused = new Set(turn.state.rejected);
    if (refused.size && !same) await this.#save(turn, { rejected: [] });
    else if (refused.size) {
      // 하루 글이 방금 닫은 문장을 새로 배운 것으로 말하지 않게 한다.
      await this.#save(turn, { added: turn.state.added.filter(id => !refused.has(id)) });
      const told = await this.#ask(asked, [...refused].sort().slice(0, REJECTED_MAX));
      if (!told) return fail('unknown');
      if (told.ledger !== bundle.ledger) return AGAIN;
      bundle = told;
      // 묶음에 그 번호가 없는 것을 본 뒤에만 알리기를 마친다.
      await this.#save(turn, { rejected: turn.state.rejected.filter(id => bundle!.notes.some(note => note.note_id === id)) });
    }
    const open = pull && isOpen(pull) ? pull : null;
    if (open && (open.head !== turn.state.head || open.baseBranch !== KNOWLEDGE_BASE)) return { kind: 'done', result: 'edited_by_hand', problem: 'edited_by_hand' };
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
      const code = await this.#close(repository, open.number);
      if (code) return fail(code);
      await this.#save(turn, { closing: null, closingHead: null });
      return end('closed');
    }
    const content = Buffer.from(draft.text);
    // main의 파일이 그대로면 열린 PR에 커밋을 더하고, 바뀌었으면 충돌하지 않게 새 PR로 옮긴다.
    const extend = open && main.blobSha === turn.state.base ? { parent: open.head!, ...await this.#leaves(repository, open.head!) } : null;
    if (extend?.leaves.find(leaf => leaf.path === LEARNED_PATH)?.blobSha === gitBlobSha(content)) return end('unchanged');

    // ---- 쓰기 직전. 읽는 사이에 묶음이 달라졌거나 기한이 지났거나 거둔 말이 있으면 아무것도 보내지 않고 처음부터 짓는다.
    const placed = safe.filter(note => draft.notes.includes(note.note_id));
    const latest = await this.#ask(asked);
    if (!latest) return fail('unknown');
    if (JSON.stringify(latest) !== JSON.stringify(bundle) || placed.some(note => note.expires_at <= now())) return AGAIN;
    turn.sources = placed.flatMap(note => note.input_job_ids);
    if ((await withdrawnOf(db, turn.sources)).size) return AGAIN;
    const wrote = await this.#write(turn, repository, { policy, main, draft, content, extend, ledger: bundle.ledger });
    return wrote ?? end(extend ? 'extended' : 'opened');
  }

  // 답을 잃었거나 거절된 닫기는 PR을 다시 읽어 가른다. 닫지 못했으면 그 코드다.
  async #close(repository: Repository, number: number): Promise<string | undefined> {
    const sent = await repository.expiry.closePull({ target: repository.target, number });
    if (sent.kind === 'confirmed' || (sent.kind !== 'not_sent' && !isOpen(await this.#see(repository, number)))) return undefined;
    return stepCode('close', sent);
  }

  // PR의 글, 브랜치, 파일을 한 번에 검사하고 영수증을 남긴다. 영수증이 없으면 쓰기 기관이 아무것도 보내지 않는다.
  #scan(repository: Repository, policy: Awaited<ReturnType<PolicyGate['current']>>, branch: string, at: number, content?: Buffer): boolean {
    const person = authorAt(at);
    const publication: PublicMetadata = { title: TITLE, body: BODY, commitMessage: TITLE, author: person, committer: person, draft: false };
    const scanned = scanPublicPayload({ paths: [LEARNED_PATH], files: content ? [{ path: LEARNED_PATH, content }] : [], publication, branch, marker: branch }, { internalMarkers: markers(policy) });
    if (scanned.ok) repository.receipts.record(TARGET_KEY, scanned.receipt);
    return scanned.ok;
  }

  // undefined면 모두 썼다. 거둔 말 때문에 멈춘 쓰기는 처음부터 다시 짓는다.
  async #write(turn: Turn, repository: Repository, { policy, main, draft, content, extend, ledger }: { policy: Awaited<ReturnType<PolicyGate['current']>>; main: Main; draft: LearnedDraft; content: Buffer;
    extend: { parent: string; treeSha: string; leaves: TreeLeaf[] } | null; ledger: string }): Promise<End | undefined> {
    const { writer, target } = repository;
    const stopped = (code: string) => turn.withdrawn ? AGAIN : fail(code);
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
    const commit = await writeCommit(writer, { target, parent: base.parent, baseTree: base.treeSha, leaves: base.leaves, files: [{ path: LEARNED_PATH, content }], message: TITLE, at }, call => call());
    if (!commit.ok) return stopped(commit.code);
    const { commitSha } = commit;
    await this.#save(turn, { next: { branch, head: commitSha, base: main.blobSha, notes: draft.notes, round }, ...(turn.state.pull === null ? { ledger } : {}) });
    if (extend) {
      const moved = await writer.fastForwardBranch({ target, branch, expectedHead: extend.parent, sha: commitSha });
      if (moved.kind !== 'confirmed') return stopped(stepCode('ref', moved));
      await this.#save(turn, { head: commitSha, base: main.blobSha, notes: draft.notes, next: null, added: union(turn.state.added, draft.notes.filter(id => !turn.state.notes.includes(id))) });
      return undefined;
    }
    const ref = await writer.createRef({ target, branch, sha: commitSha });
    if (!(ref.kind === 'confirmed' && ref.value.sha === commitSha) && (ref.kind === 'not_sent' || (await writer.readBranchHead({ target, branch }))?.sha !== commitSha)) return stopped(stepCode('ref', ref));
    // 앞 PR을 닫는 것은 상태를 처음부터 읽는 다음 바퀴가 한다.
    return await this.#openPull(turn, repository, policy) ?? (turn.state.closing === null ? undefined : AGAIN);
  }

  // 적어 둔 브랜치로 PR을 만들고 상태에 올린다. undefined면 올렸다.
  async #openPull(turn: Turn, repository: Repository, policy: Awaited<ReturnType<PolicyGate['current']>>): Promise<End | undefined> {
    const { writer, target } = repository;
    const { branch } = turn.state.next!;
    if (repository.receipts.branchOf(TARGET_KEY) !== branch && !this.#scan(repository, policy, branch, this.ports.now())) return fail('public_check');
    const sent = await writer.createPull({ target, branch, baseBranch: KNOWLEDGE_BASE, title: TITLE, body: BODY, draft: false });
    const made = sent.kind === 'confirmed' ? sent.value : sent.kind === 'not_sent' ? undefined : (await writer.findPulls({ target, headBranch: branch })).find(isOpen);
    if (!made) return turn.withdrawn ? AGAIN : fail(stepCode('pull', sent));
    await this.#adopt(turn, repository, made.number);
    return undefined;
  }

  // 08:50 글이 실을 것. 문장은 올리브에 다시 물어 고른다: 상태에는 번호만 있다.
  async note(): Promise<LearnedReading> {
    const { db, gate, now, briefing } = this.ports;
    const state = await readLearnPull(db) ?? EMPTY_STATE;
    const today = localDate(latestSlot(now(), briefing.time, briefing.timezone), briefing.timezone);
    // 그날 아침 차례가 끝나지 않았으면 added와 problem은 앞 날의 것이거나 아직 바뀌는 중이다.
    const added = state.date === today ? state.added : [];
    const reading: LearnedReading = { sentences: [], hidden: 0, pull: state.pull, withheld: state.withheld, problem: state.day === today ? state.problem : null };
    if (!added.length) return reading;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), NOTE_ASK_MS); });
    const bundle = await Promise.race([this.#ask(added), late]).finally(() => clearTimeout(timer));
    // 장부가 바뀌었으면 묶음에 없는 번호를 가를 수 없다. 올린 수만 말한다.
    if (!bundle || bundle.ledger !== state.ledger) return { ...reading, hidden: added.length };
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
