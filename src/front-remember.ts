// "기억해 둬: 문장"을 받는 쪽: 관리자의 말을 그대로 비공개 지식 저장소의 새 파일 하나로 만들어 PR 하나로 올리고, 끝을 한 번 답한다.
// 스위치(FRONT_REMEMBER)가 켜졌을 때만 조립한다(main.ts). 모델도 감독도 거치지 않고, 병합은 사람만 한다.
// 문장은 그 PR의 변경 내용에만 둔다. 답, 기록, DB, PR의 제목과 본문, 커밋 글, 브랜치 이름에는 고정 글과 해시만 싣는다.
import { gitBlobSha, newChangeBranchName, sha256Hex } from './change-contracts.js';
import type { ChangeTarget, PublicMetadata, WriterOutcome, WriterPullSnapshot } from './change-contracts.js';
import { gitTreeSha } from './change-policy.js';
import { PublicReceipts, publicTraceId, scanPublicPayload } from './change-publication.js';
import { Denied, PolicyUnavailable } from './contracts.js';
import type { Clock, EventInput } from './contracts.js';
import type { Database } from './database.js';
import { handledSql } from './front-input-jobs.js';
import { FRONT_TEXT } from './front-intake.js';
import { GitHubApi, GitHubAppAuth } from './github-app.js';
import type { GitHubAppCredentials } from './github-app.js';
import { PublicationStopped, WriterReadError, createGitHubWriter } from './github-writer.js';
import type { GitHubWriterPort } from './github-writer.js';
import type { Log } from './log.js';
import type { PolicyGate } from './policy.js';
import { IDENTITY, freeTextRisk, markers } from './public-check.js';
import { KNOWLEDGE_FILES_MAX, KNOWLEDGE_REPOSITORY, causeOf, isKnowledgeFile, knowledgeRepository } from './repository-knowledge.js';
import { intakeOpen, readStopLedger } from './stop-ledger.js';
import type { Store } from './store.js';
import { localDate } from './zoned-time.js';

// 받은 때부터 GitHub의 일이 끝날 때까지의 시한. 앞 말을 기다린 시간도 든다. 넘기면 하던 요청을 끊고 아는 만큼만 답한다.
// 종료가 이 일을 기다리므로 이 시한과 답을 적는 시한(REMEMBER_ANSWER_MS)의 합이 전체 종료 기한(main.ts의 stopTimeoutMs)보다 짧아야 한다.
// 넘치면 올린 PR의 번호를 답하지 못한 채 DB가 닫힌다.
export const REMEMBER_DEADLINE_MS = 12_000;
export const REMEMBER_ANSWER_MS = 3_000;
// 쓰기 직전의 허가가 정지 원장의 잠금을 쥐는 가장 긴 시간. 그동안 정지를 거는 명령이 기다린다.
const PERMIT_MS = 3_000;
const ANSWER_ATTEMPTS = 3;
const ANSWER_RETRY_MS = 300;

export const REMEMBER_MAX_CHARS = 500;
// 읽는 쪽은 상한(KNOWLEDGE_FILES_MAX)을 넘으면 글을 하나도 읽지 못한다. 열린 PR은 세지 못하므로 그 몫을 남긴다.
export const REMEMBER_FILES_MAX = KNOWLEDGE_FILES_MAX - 8;
const RECHECK_DAYS = 90;
const DAY_MS = 86_400_000;
// 날짜는 저장소의 검사(tools/check.py)와 같은 시간대로 적는다.
const TIMEZONE = 'Asia/Seoul';
const FOLDER = 'lessons/remembered/';
const MODE = '100644';
const BASE = 'main';
// 닫은 PR의 브랜치는 다시 쓰지 않고 다음 차수의 이름을 쓴다. 병합한 뒤 지운 글을 같은 브랜치로 올리면 바뀐 것이 없는 PR이 된다.
const BRANCH_ROUNDS = 10;

const PULL_TITLE = '관리자가 기억해 두라고 한 말';
const PULL_BODY = '관리자가 Discord에서 `기억해 둬:` 뒤에 쓴 글을 그대로 옮겼습니다. 모델은 이 PR에 글을 쓰지 않았습니다. 봇은 이 문장이 맞는지, 다른 글과 어긋나는지, 어디서 옮겨 온 글인지 확인하지 않았습니다.';

export const REMEMBER_TEXT = Object.freeze({
  withheld: '비밀이나 개인 정보로 보이는 내용이 있어 올리지 않았어요. 비밀이면 Discord의 글도 지워 주세요.',
  refused: `올리지 않았어요. 인용 없이 \`기억해 둬: 문장\` 으로, ${REMEMBER_MAX_CHARS}자 안에서 다시 보내 주세요.`,
  full: '기억해 둔 글이 많아 더 올리지 않았어요. 여러 글을 하나로 합친 뒤 다시 말해 주세요.',
  failed: '지금은 올리지 못했어요. 저장된 것은 없어요. 잠시 뒤 다시 보내 주세요.',
  // 무엇이든 GitHub에 닿았을 수 있으면 이 글이다.
  unknown: '올라갔는지 확인하지 못했어요. 같은 문장을 다시 보내 주세요. 이미 올라갔으면 그 PR을 알려 드려요.',
  stopped: FRONT_TEXT.stopped,
  // 정지가 적힌 것은 아니라 정지 글을 쓰지 않는다(말 입구와 같다).
  unreadable: FRONT_TEXT.unavailable,
});
const SITE = `https://github.com/${KNOWLEDGE_REPOSITORY}`;
const url = (pull: number) => `${SITE}/pull/${pull}`;
type Placed = { kind: 'opened' | 'pending'; pull: number } | { kind: 'merged'; path: string };
type Ended = Placed | { kind: keyof typeof REMEMBER_TEXT; code?: string };
export function rememberText(ended: Ended): string {
  switch (ended.kind) {
    case 'opened': return `PR #${ended.pull}으로 올렸어요. 병합하면 그 뒤에 새로 시작하는 대화부터 알아요. ${url(ended.pull)}`;
    case 'pending': return `같은 문장이 PR #${ended.pull}에 이미 있어요. ${url(ended.pull)}`;
    case 'merged': return `이미 기억해 둔 문장이에요. ${SITE}/blob/${BASE}/${ended.path}`;
    default: return REMEMBER_TEXT[ended.kind];
  }
}

// 이 길로 올린 말의 표식. 이 말은 입력 행이 없어서, "잊어 줘"는 이 표식으로만 알아본다. 문장은 두지 않는다. pull이 null이면 그때 이미 병합된 글이었다.
export const PLACED_KEY = 'front-remember:';
export async function rememberedPull(db: Pick<Database, 'query'>, messageId: string): Promise<{ pull: number | null } | undefined> {
  const value = (await db.query<{ value: { pull?: unknown } }>('SELECT value FROM controls WHERE key = $1', [PLACED_KEY + messageId])).rows[0]?.value;
  return value && { pull: typeof value.pull === 'number' ? value.pull : null };
}

// 저장소의 검사가 이름과 문장의 해시를 대조한다. 해시를 잰 문장과 파일에 든 문장이 한 글자라도 다르면 그 PR은 병합하지 못한다.
export function rememberedFile(sentence: string, at: number): { path: string; content: Buffer } {
  const content = ['---', `checked_at: ${localDate(at, TIMEZONE)}`, `recheck_due: ${localDate(at + RECHECK_DAYS * DAY_MS, TIMEZONE)}`, 'source: 관리자의 말', '---', '',
    '# 관리자가 기억해 두라고 한 말', '', sentence, ''].join('\n');
  return { path: `${FOLDER}${sha256Hex(Buffer.from(sentence)).slice(0, 12)}.md`, content: Buffer.from(content) };
}
// 줄바꿈과 탭 말고의 제어 문자, 짝이 없는 대리 코드, 눈에 보이는 글자가 없는 글은 저장소의 글이 될 수 없다.
const UNWRITABLE = /[\p{Cs}]|[^\P{Cc}\n\t]/u;
const VISIBLE = /[^\s\p{Cf}]/u;
const writable = (sentence: string) => VISIBLE.test(sentence) && !UNWRITABLE.test(sentence) && [...sentence].length <= REMEMBER_MAX_CHARS;

export interface RememberAsk { sentence: string; quoted: boolean }
// repeated: 이미 다룬 글이 다시 왔다. 올리지도 답하지도 않았다.
export type RememberHeard = Ended['kind'] | 'repeated';
export interface RememberPorts {
  readonly db: Pick<Database, 'query' | 'transaction'>;
  readonly store: Pick<Store, 'enqueue'>;
  readonly gate: Pick<PolicyGate, 'authorize' | 'current'>;
  // 쓰기 App과 지식 저장소의 번호(FRONT_KNOWLEDGE_REPOSITORY_ID). 저장소의 이름은 코드에만 있다.
  readonly source: { app: GitHubAppCredentials; repositoryId: number };
  readonly now: Clock;
  readonly log: Log;
  readonly send: typeof fetch;
  // 봇이 멈추기 시작했다. 아직 시작하지 않은 말은 GitHub을 부르지 않고 답한다.
  readonly shutdown: AbortSignal;
  readonly deadlineMs?: number;
}
// left: 쓰기가 하나라도 GitHub에 닿았을 수 있다. closed: 쓰기 직전에 본 정지.
// until: cut이 울리는 때(performance.now()의 값).
interface Run { readonly cut: AbortSignal; readonly until: number; left: boolean; closed?: StopClosed }

// 정지 원장이 닫혔는가. undefined면 열려 있다.
export type StopClosed = 'stopped' | 'unreadable' | undefined;
export async function stopClosed(db: Pick<Database, 'query'>): Promise<StopClosed> {
  const ledger = await readStopLedger(db);
  return intakeOpen(ledger) ? undefined : ledger.state === 'unreadable' ? 'unreadable' : 'stopped';
}
// 쓰기 직전에 정지 원장을 잠그고 다시 본다. until은 부른 일의 시한이다(performance.now()의 값). also는 열려 있을 때 같은 트랜잭션에서 볼 것이다.
// 공유 잠금은 적는 중인 정지를 기다리게 한다. GitHub의 응답은 잠금을 놓고 기다리므로, 이 COMMIT 뒤에 걸린 정지는 이 쓰기를 막지 못한다.
export async function lockedStop(db: Pick<Database, 'transaction'>, until: number, also?: (tx: Database) => Promise<void>): Promise<StopClosed> {
  // 원장을 보기 전에 끝난 트랜잭션은 원장을 읽지 못한 것이다.
  let closed = 'unreadable' as StopClosed;
  try {
    await db.transaction(async tx => {
      await tx.query('LOCK TABLE front_stop_ledger IN SHARE MODE');
      closed = await stopClosed(tx);
      if (!closed) await also?.(tx);
    }, { expiresAt: Math.min(until, performance.now() + PERMIT_MS), now: () => performance.now(), discard: true });
  } catch (error) { if (!closed) throw error; }
  return closed;
}

export class FrontRemember {
  // 하나씩 차례로 한다. 같은 문장 둘을 함께 하면 서로의 PR을 보지 못한다.
  #tail: Promise<unknown> = Promise.resolve();
  constructor(private readonly ports: RememberPorts) {}

  // 권한과 대화 범위, 부름은 말 입구(front-intake.ts)가 먼저 본다. 부른 쪽은 기다리지 않아도 된다: 거절되지 않고, 종료는 idle로 기다린다.
  receive(input: EventInput, asked: RememberAsk, revision: string): Promise<RememberHeard> {
    const cut = new AbortController();
    const ms = this.ports.deadlineMs ?? REMEMBER_DEADLINE_MS;
    const timer = setTimeout(() => cut.abort(), ms);
    const run: Run = { cut: cut.signal, until: performance.now() + ms, left: false };
    const done = this.#tail.then(() => this.#one(input, asked, revision, run)).finally(() => clearTimeout(timer));
    this.#tail = done;
    return done;
  }
  async idle(): Promise<void> { await this.#tail; }

  async #one(input: EventInput, asked: RememberAsk, revision: string, run: Run): Promise<RememberHeard> {
    const { cut } = run;
    const refusals = new Set<number>();
    const late = new Promise<Ended>(resolve => {
      const end = () => resolve({ kind: 'failed', code: 'timeout' });
      if (cut.aborted) end(); else cut.addEventListener('abort', end, { once: true });
    });
    const work = this.#work(input, asked, run, refusals).catch((error: unknown): Ended => ({ kind: 'failed', code: codeOf(error, refusals) }));
    let ended = await Promise.race([work, late]);
    if (ended === null) return 'repeated';
    if (ended.kind === 'failed' && run.left) ended = { ...ended, kind: 'unknown' };
    else if (ended.kind === 'failed' && run.closed) ended = { kind: run.closed };
    if (ended.kind === 'unreadable') this.ports.log('stop_ledger_unreadable');
    this.ports.log('front_remember', { result: ended.kind, ...('code' in ended && ended.code ? { code: ended.code } : {}) });
    await this.#answer(input, revision, ended);
    return ended.kind;
  }

  // null은 이미 다룬 글이다.
  async #work(input: EventInput, { sentence, quoted }: RememberAsk, run: Run, refusals: Set<number>): Promise<Ended | null> {
    const { db, gate, now, source, shutdown } = this.ports;
    if ((await db.query(`SELECT 1 WHERE ${handledSql('$1')}`, [input.id])).rows.length) return null;
    const closed = await stopClosed(db);
    if (closed) return { kind: closed };
    if (quoted || !writable(sentence)) return { kind: 'refused' };
    const policy = await gate.current();
    if (freeTextRisk(sentence, policy)) return { kind: 'withheld' };
    if (shutdown.aborted) return { kind: 'failed', code: 'stopping' };

    const send: typeof fetch = async (target, init) => {
      const response = await this.ports.send(target, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, run.cut]) : run.cut });
      if (!response.ok) refusals.add(Math.floor(response.status / 100));
      return response;
    };
    const api = new GitHubApi(send, now);
    const { bind, confirm } = knowledgeRepository(source, api, new GitHubAppAuth(source.app, api, now), now);
    const bound = await bind();
    await confirm(bound);
    // 토큰과 영수증을 다음 말과 나눠 쓰지 않게 말마다 새로 만든다.
    const receipts = new PublicReceipts();
    const { writer } = createGitHubWriter({ app: source.app, receipts, send, now, repositories: async () => ({ ...bound, baseBranches: [BASE] }),
      authorizeWrite: () => this.#permit(input, run) });

    const hash = sha256Hex(Buffer.from(sentence));
    const target: ChangeTarget = { key: { changeId: hash.slice(0, 32), generation: 1 }, repoId: bound.id };
    const at = now();
    const { path, content } = rememberedFile(sentence, at);
    const head = await writer.readBranchHead({ target, branch: BASE });
    const base = head && await writer.readCommit({ target, sha: head.sha });
    const tree = base && await writer.readTreeLeaves({ target, sha: base.treeSha });
    if (!head || !tree?.complete) return { kind: 'failed', code: 'tree_unreadable' };
    if (tree.leaves.some(leaf => leaf.path === path)) return { kind: 'merged', path };
    if (tree.leaves.filter(isKnowledgeFile).length >= REMEMBER_FILES_MAX) return { kind: 'full' };

    const opened = (pulls: readonly WriterPullSnapshot[]) => pulls.find(pull => pull.state === 'open' && pull.baseBranch === BASE);
    const open = async (branch: string) => opened(await writer.findPulls({ target, headBranch: branch }));
    // 먼저 열려 있던 PR이 이 문장의 것인가. 관리자가 GitHub에서 고쳤을 수 있다. 읽지 못하고 끝나면 이미 올라간 문장일 수 있어 답은 모름이다.
    const holds = async (pull: WriterPullSnapshot): Promise<boolean> => {
      const before = run.left;
      run.left = true;
      const same = await onlyAdds(writer, target, pull.headSha, path, sentence, at);
      if (same === undefined) throw new WriterReadError('pull_unverified');
      run.left = before;
      return same;
    };
    let branch: string | undefined;
    // 그 브랜치의 끝으로 확인한 커밋. PR의 머리가 이 값일 때만 이 문장의 PR이다.
    let sha: string | undefined;
    for (let round = 0; round < BRANCH_ROUNDS && !branch; round++) {
      const name = newChangeBranchName(undefined, () => publicTraceId('change', `remember:${hash}:${round}`).slice(1));
      const pulls = await writer.findPulls({ target, headBranch: name });
      const found = opened(pulls);
      if (found && await holds(found)) return { kind: 'pending', pull: found.number };
      // 고쳐진 PR이면 모른다고 하지 않고 새로 연다: 모름은 다시 보내라는 답이라, 그 PR이 열려 있는 동안 몇 번을 보내도 끝나지 않는다.
      if (pulls.length) continue;
      const left = await writer.readBranchHead({ target, branch: name });
      if (left && !await onlyAdds(writer, target, left.sha, path, sentence, at)) continue;
      sha = left?.sha;
      branch = name;
    }
    if (!branch) return { kind: 'failed', code: 'branch_rounds_exhausted' };

    const person = { ...IDENTITY, date: new Date(Math.floor(at / 1000) * 1000).toISOString().replace('.000Z', 'Z') };
    const title = `${PULL_TITLE} (${hash.slice(0, 12)})`;
    const publication: PublicMetadata = { title, body: PULL_BODY, commitMessage: title, author: person, committer: person, draft: false };
    const scanned = scanPublicPayload({ paths: [path], files: [{ path, content }], publication, branch, marker: branch }, { internalMarkers: markers(policy) });
    if (!scanned.ok) return { kind: 'withheld' };
    receipts.record(target.key, scanned.receipt);

    if (sha === undefined) {
      const blobSha = gitBlobSha(content);
      const blob = await put(run, () => writer.createBlobs({ target, files: [{ path, content, blobSha }] }));
      if (blob.kind !== 'confirmed') return failed('blob', blob);
      const wrote = await put(run, () => writer.createTree({ target, baseTree: base!.treeSha, entries: [{ path, mode: MODE, blobSha }] }));
      if (wrote.kind !== 'confirmed') return failed('tree', wrote);
      // 앞 목록에 이 파일 하나만 더한 트리인지 직접 계산해 본다.
      if (wrote.value.treeSha !== gitTreeSha([...tree.leaves, { path, mode: MODE, blobSha }])) return { kind: 'failed', code: 'tree_mismatch' };
      const commit = await put(run, () => writer.createCommit({ target, treeSha: wrote.value.treeSha, parent: head.sha, metadata: { message: publication.commitMessage, author: person, committer: person } }));
      if (commit.kind !== 'confirmed') return failed('commit', commit);
      const { commitSha, treeSha, parents } = commit.value;
      if (treeSha !== wrote.value.treeSha || parents.length !== 1 || parents[0] !== head.sha) return { kind: 'failed', code: 'commit_mismatch' };
      const name = branch;
      const ref = await put(run, () => writer.createRef({ target, branch: name, sha: commitSha }));
      // 답을 잃었거나 이름이 이미 있다고 하면 브랜치를 읽어 본다. 다른 커밋이면 다른 봇이 같은 문장을 올리는 중일 수 있다.
      if (!(ref.kind === 'confirmed' && ref.value.sha === commitSha) && (ref.kind === 'not_sent' || (await writer.readBranchHead({ target, branch }))?.sha !== commitSha)) {
        const other = await open(branch);
        return other && await holds(other) ? { kind: 'pending', pull: other.number } : failed('ref', ref);
      }
      sha = commitSha;
    }
    const name = branch;
    const pull = await put(run, () => writer.createPull({ target, branch: name, baseBranch: BASE, title: publication.title, body: publication.body, draft: publication.draft }));
    // 답만 잃었거나 이미 열려 있다고 거절된 PR이 있을 수 있다. 브랜치가 남아 있으므로 못 찾으면 모름이다.
    run.left = true;
    const made = pull.kind === 'confirmed' ? opened([pull.value]) : pull.kind === 'not_sent' ? undefined : await open(branch);
    // PR은 만드는 순간의 브랜치 끝을 싣는다. 확인한 뒤에 브랜치가 옮겨졌으면 이 문장이 없는 PR이다.
    return made?.headSha === sha ? { kind: 'opened', pull: made.number } : failed('pull', pull);
  }

  // 쓰기마다 보내기 직전에 writer가 부른다. GitHub을 기다리는 사이에 걸린 정지와 거둔 권한은 여기서만 잡힌다.
  // 정책은 파일이나 네트워크에서 읽으므로 잠금을 잡기 전에 본다. 거부된 사람은 트랜잭션 안에서 다시 본다.
  async #permit(input: EventInput, run: Run): Promise<void> {
    run.cut.throwIfAborted();
    await this.ports.gate.authorize(input.actor, input.scope);
    const closed = await lockedStop(this.ports.db, run.until, async tx => {
      if ((await tx.query('SELECT 1 FROM denied_actors WHERE actor_id = $1', [input.actor])).rows.length) throw new Denied();
    });
    run.cut.throwIfAborted();
    run.closed = closed;
    if (closed) throw new PublicationStopped();
    run.left = true;
  }

  // PR 번호의 표식과 답은 함께 적거나 함께 적지 않는다. 다른 처리가 먼저 답했으면 표식도 남기지 않는다.
  async #answer(input: EventInput, revision: string, ended: Ended): Promise<void> {
    const until = Date.now() + REMEMBER_ANSWER_MS;
    const placed = 'pull' in ended ? { pull: ended.pull } : ended.kind === 'merged' ? { pull: null } : undefined;
    const write = () => this.ports.db.transaction(async tx => {
      const first = await this.ports.store.enqueue({ key: `front:${input.id}`, actor: input.actor, scope: input.scope, revision,
        payload: { kind: 'message', channel: input.scope.channel, content: rememberText(ended), classification: 'safe_summary', replyTo: input.id } }, tx);
      if (first && placed) await tx.query('INSERT INTO controls(key, value) VALUES ($1, $2) ON CONFLICT DO NOTHING', [PLACED_KEY + input.id, JSON.stringify(placed)]);
    }, { expiresAt: until, now: Date.now });
    for (let attempt = 1; attempt <= ANSWER_ATTEMPTS && Date.now() < until; attempt++) {
      // 풀에서 연결을 기다리는 시간은 트랜잭션의 시한 밖이라 따로 끊는다.
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('answer_timeout')), Math.max(0, until - Date.now())); });
      try { await Promise.race([write(), late]); return; }
      catch (error) { this.ports.log('front_remember_answer_failed', { attempt, error: error instanceof Error ? error.name : 'unknown' }); }
      finally { clearTimeout(timer); }
      if (attempt < ANSWER_ATTEMPTS) await new Promise(resolve => { setTimeout(resolve, ANSWER_RETRY_MS); });
    }
  }
}

// 오류의 글은 옮기지 않는다. WriterReadError의 글은 github-writer.ts가 정한 고정 코드다.
export const codeOf = (error: unknown, refusals: ReadonlySet<number>): string => error instanceof WriterReadError ? error.message
  : error instanceof PolicyUnavailable ? 'policy_unavailable' : error instanceof Denied ? 'authorization_revoked' : causeOf(error, refusals);
const failed = (step: string, outcome: WriterOutcome<unknown>): Ended => ({ kind: 'failed', code: 'code' in outcome ? `${step}_${outcome.code}` : `${step}_mismatch` });
// 보내지 않았거나 GitHub이 거절한 쓰기는 남은 것이 없다. 답을 잃은 쓰기는 남았을 수 있다.
async function put<T>(run: Run, call: () => Promise<WriterOutcome<T>>): Promise<WriterOutcome<T>> {
  const before = run.left;
  const outcome = await call();
  if (outcome.kind === 'not_sent' || (outcome.kind === 'rejected' && outcome.status >= 400)) run.left = before;
  return outcome;
}
// 그 커밋이 이 문장의 파일 하나만 더한 것인가. undefined는 읽지 못해 모르는 것이다.
// PR 없이 남은 브랜치가 그러면 이어서 PR만 연다: 앞 PR 요청이 늦게 처리돼도 열린 PR은 하나다.
// 파일에는 만든 날짜가 들어서, 다시 볼 날이 지나지 않은 날짜마다 견준다.
async function onlyAdds(writer: GitHubWriterPort, target: ChangeTarget, sha: string, path: string, sentence: string, at: number): Promise<boolean | undefined> {
  const commit = await writer.readCommit({ target, sha });
  if (commit && commit.parents.length !== 1) return false;
  const parent = commit && await writer.readCommit({ target, sha: commit.parents[0]! });
  const [after, before] = commit && parent ? await Promise.all([commit, parent].map(item => writer.readTreeLeaves({ target, sha: item.treeSha }))) : [];
  if (!after?.complete || !before?.complete) return undefined;
  if (after.leaves.length !== before.leaves.length + 1) return false;
  const known = new Set(before.leaves.map(leaf => `${leaf.mode} ${leaf.blobSha} ${leaf.path}`));
  const added = after.leaves.filter(leaf => !known.has(`${leaf.mode} ${leaf.blobSha} ${leaf.path}`));
  return added.length === 1 && added[0]!.path === path && added[0]!.mode === MODE
    && Array.from({ length: RECHECK_DAYS + 1 }, (_, days) => gitBlobSha(rememberedFile(sentence, at - days * DAY_MS).content)).includes(added[0]!.blobSha);
}
