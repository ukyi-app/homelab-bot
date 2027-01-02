import { afterEach } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { evaluateCi } from '../src/change-ci-policy.js';
import { canonicalJson, gitBlobSha } from '../src/change-contracts.js';
import { gitTreeSha } from '../src/change-policy.js';
import type { BaseLeaf, ChangeRepositoryPolicy } from '../src/change-policy.js';
import type { Scope } from '../src/contracts.js';
import type { Database } from '../src/database.js';
import { inputByMessage, insertInput, raiseExecutionGeneration, settleJob } from '../src/front-input-jobs.js';
import { FrontPublisher } from '../src/front-publication.js';
import type { PublisherPorts } from '../src/front-publication.js';
import { FrontReplies } from '../src/front-replies.js';
import type { ReplyChannel } from '../src/front-reply-sender.js';
import { digestOf } from '../src/olive-control-canonical.js';
import type { CandidateFetchOutcome } from '../src/olive-control-candidates.js';
import { CANDIDATE_CHUNK_MAX_BYTES } from '../src/olive-control-limits.js';
import { PolicyGate } from '../src/policy.js';
import type { Policy } from '../src/policy.js';
import { Store } from '../src/store.js';
import { FakeGitHub, FAKE_APP_KEY, REPO, repositoryPolicy } from './change-github-fake.js';
import { localDatabase } from './helpers.js';

// 게시기 시험의 틀: 가짜 GitHub, 가짜 감독 연결, PGlite. 게시 시험과 확인 카드를 이은 시험이 함께 쓴다.

export const NOW = 1_800_000_000_000;
export const OWNER = 'fixture-owner';
export const THREAD: Scope = { kind: 'thread', guild: 'fixture-guild', channel: 'fixture-thread', parent: 'fixture-chat' };
export const opened: { pg: PGlite }[] = [];
afterEach(async () => { for (const d of opened.splice(0)) await d.pg.close(); });
export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

// ---- 묶음 ----

export type Change = { path: string; content?: string | Buffer; change?: 'deleted' | 'mode_changed'; mode?: string };
export interface Edits { title?: string; body?: string; repository?: number; baseCommit?: string; baseTree?: string; resultTree?: string }
export function bundleOf(base: { sha: string; tree: string; leaves: BaseLeaf[] }, changes: Change[], edits: Edits = {}): Buffer {
  const leaves = new Map(base.leaves.map(leaf => [leaf.path, leaf]));
  const contents: Buffer[] = [];
  const entries = [...changes].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path))).map(({ path, content, change, mode = '100644' }) => {
    const old = leaves.get(path);
    if (change === 'deleted') { leaves.delete(path); return { change, path, mode: old!.mode, blob: old!.blobSha }; }
    if (change === 'mode_changed') { leaves.set(path, { ...old!, mode }); return { change, path, mode, blob: old!.blobSha }; }
    const bytes = Buffer.from(content ?? '새 줄\n');
    contents.push(bytes);
    leaves.set(path, { path, mode, blobSha: gitBlobSha(bytes) });
    return { change: old ? 'modified' : 'added', path, mode, blob: gitBlobSha(bytes), size: bytes.length };
  });
  const head = Buffer.from(canonicalJson({ format: 'olive-change-bundle/v1', repository: edits.repository ?? REPO.id, base_commit: edits.baseCommit ?? base.sha, base_tree: edits.baseTree ?? base.tree,
    result_tree: edits.resultTree ?? gitTreeSha([...leaves.values()]), title: edits.title ?? 'fix: 값을 고친다', body: edits.body ?? '## Summary\n\n값을 고쳤다.\n', entries }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(head.length);
  return Buffer.concat([length, head, ...contents]);
}

export const CHANGES: Change[] = [{ path: 'src/a.ts', content: 'export const a = 2;\n' }, { path: 'src/new.ts', content: 'export const n = 1;\n' }, { path: 'docs/old.md', change: 'deleted' }];
let messages = 8000;
// Discord처럼 쓴 차례대로 커지는 글 ID.
export const nextMessageId = (): string => String(messages++);
// 게시를 막지 않는 자동 검사 하나. 승인값은 이 파일만 있는 .github에서 계산한다.
export const WORKFLOW = 'name: build\non:\n  pull_request:\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n';
export const WORKFLOW_PATH = '.github/workflows/build.yml';
const CI = { approvedFingerprint: '0'.repeat(64), reusable: [], pushBranches: ['main'] };
const WORKFLOW_BLOB = gitBlobSha(Buffer.from(WORKFLOW));
const CI_POLICY = { ...CI, approvedFingerprint: (evaluateCi({ files: [{ path: WORKFLOW_PATH, mode: '100644', blobSha: WORKFLOW_BLOB }], workflows: [{ path: WORKFLOW_PATH, blobSha: WORKFLOW_BLOB, text: WORKFLOW }], reusable: [] }, CI) as { fingerprint: string }).fingerprint };
export const BASE_FILES = { [WORKFLOW_PATH]: WORKFLOW, 'README.md': '# 읽어보기\n', 'AGENTS.md': '# 지침\n', 'src/a.ts': 'export const a = 1;\n', 'docs/old.md': '옛 글\n', 'tool.sh': 'x\n' };
export interface Ids { job: string; run: string; input: string }
export async function setup(options: { policy?: Partial<ChangeRepositoryPolicy>; publish?: boolean; forgets?: boolean; feedback?: boolean; approval?: (parts: Pick<PublisherPorts, 'log' | 'now'> & { db: Database; store: Store; policy: Policy; gate: PolicyGate }) => PublisherPorts['approval']; database?: Database } = {}) {
  let db = options.database!;
  if (!db) { const local = await localDatabase(); opened.push(local); db = local.db; }
  await raiseExecutionGeneration(db, 3, NOW);
  const clock = { t: NOW + 1_000 };
  const github = new FakeGitHub();
  const base = github.commitFiles(BASE_FILES);
  github.refs.set('heads/main', base.sha);
  const contents = new Map<string, Buffer>();
  // lose: 그 위치를 한 번만 답하지 않는다. asked: 물은 위치.
  const link = { id: 1, up: true, silent: false, lose: undefined as number | undefined, asked: [] as number[] };
  const channelOf = (id: number): ReplyChannel => ({ id, open: () => link.up && link.id === id, execution: () => ({ known: false }), fetch: async (digest, offset): Promise<CandidateFetchOutcome> => {
    link.asked.push(offset);
    if (link.lose === offset) { link.lose = undefined; return { answered: false, cause: 'timeout' }; }
    if (link.silent) return { answered: false, cause: 'timeout' };
    const bytes = contents.get(digest);
    const piece = bytes ? { state: 'chunk' as const, total: bytes.length, chunk_b64url: bytes.subarray(offset, offset + CANDIDATE_CHUNK_MAX_BYTES).toString('base64url') } : { state: 'unavailable' as const };
    return { answered: true, reply: { in_reply_to: randomUUID(), candidate_digest: digest, offset, piece } };
  } });
  const policy = { revision: 'fixture-v1', confirmedAt: NOW, owner: OWNER, guild: 'fixture-guild', conversationChannel: 'fixture-chat', notificationChannel: 'fixture-notifications', dmEnabled: false,
    services: [], change: { repositories: [repositoryPolicy({ ci: CI_POLICY, ...options.policy })] } } as unknown as Policy;
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const log = (event: string, fields: Record<string, unknown> = {}) => { logs.push({ event, fields }); };
  const now = () => { github.clock = clock.t; return clock.t; };
  const store = new Store(db, now);
  const gate = PolicyGate.fixed(policy, db, now);
  const approval = options.approval?.({ db, store, now, log, policy, gate });
  const ledger = new FrontReplies({ db, now, log, publish: options.publish ?? true });
  // before·after: GitHub 요청의 앞과 뒤. transaction: 게시기의 트랜잭션이 시작되기 직전. query: 게시기의 트랜잭션 밖 질의가 DB에 닿기 직전.
  const hook: { before?: (method: string, path: string) => Promise<void>; after?: (method: string, path: string) => Promise<void>; transaction?: () => Promise<void>; query?: (sql: string) => Promise<void> } = {};
  const publisherDb: Pick<Database, 'query' | 'transaction'> = { query: async (sql, params) => { await hook.query?.(sql); return db.query(sql, params); }, transaction: async (fn, deadline) => { await hook.transaction?.(); return db.transaction(fn, deadline); } };
  const send: typeof fetch = async (input, init) => { const at = [init?.method ?? 'GET', new URL(String(input)).pathname] as const; await hook.before?.(...at); const response = await github.send(input, init); await hook.after?.(...at); return response; };
  const publisher = (time: () => number = now) => new FrontPublisher({ db: publisherDb, link: { replyChannel: () => link.up ? channelOf(link.id) : null }, gate, store, app: { appId: '12345', privateKey: FAKE_APP_KEY }, now: time, log, send,
    forgets: options.forgets, feedback: options.feedback, approval, repositories: new Map([[REPO.id, REPO.fullName]]) });
  // 부를 때마다 새로 만들어 재시작 뒤처럼 메모리가 비어 있게 한다. 다른 게시기의 요청 도중에 부르면 겹쳐 뜬 다른 봇이다.
  const step = () => publisher().step();
  const ask = async (make: Buffer | ((ids: Ids) => Buffer), scope: Scope = THREAD, claim?: string, receivedAt = clock.t) => {
    const messageId = nextMessageId();
    await insertInput(db, { messageId, scope, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt, stopGeneration: 0 }, receivedAt);
    const input = (await inputByMessage(db, messageId))!;
    await settleJob(db, 'front_input_jobs', input.jobId, 'queued', clock.t);
    const ids: Ids = { job: randomUUID(), run: randomUUID(), input: input.jobId };
    const bytes = typeof make === 'function' ? make(ids) : make;
    const claimed = claim ?? sha256(bytes);
    contents.set(claimed, bytes);
    return { input, ids, ...await offer(claimed, input.jobId, 'pull_request', ids) };
  };
  const offer = async (digest: string, inputJobId: string | null, kind = 'pull_request', ids: Pick<Ids, 'job' | 'run'> = { job: randomUUID(), run: randomUUID() }) => {
    const body = { job_id: ids.job, kind, candidate_digest: digest, run_id: ids.run, input_job_id: inputJobId, stop_generation: 0, execution_generation: 3 };
    const job = { job_id: body.job_id, action: 'publication_candidate', request_digest: digestOf(body) };
    return { digest, job, status: await ledger.receive(job, body) };
  };
  const row = async (jobId: string) => (await db.query<Record<string, unknown>>('SELECT state, outcome, refusal, retry_reason, pr_number, pull_started_at IS NOT NULL AS started, lease_until::text AS lease FROM front_output_jobs WHERE job_id = $1', [jobId])).rows[0]!;
  const notices = async () => (await db.query<{ payload: { content: string; channel: string; replyTo: string } }>("SELECT payload FROM outbox WHERE idempotency_key LIKE 'front-publication:%' ORDER BY created_at, id")).rows.map(r => r.payload);
  const checks = async () => (await db.query<{ content: string }>("SELECT payload->>'content' AS content FROM outbox WHERE idempotency_key LIKE 'front-publication-check:%'")).rows.map(r => r.content);
  return { db, policy, gate, now, log, clock, github, base, contents, link, logs, store, ledger, hook, publisher, step, ask, offer, row, notices, checks };
}
export type Setup = Awaited<ReturnType<typeof setup>>;
// 정한 요청의 바로 앞이나 뒤에서 한 번만 끼어든다. 끼어든 일이 다시 요청을 보내도 되부르지 않는다.
export function interrupt(s: Setup, when: 'before' | 'after', place: RegExp, run: () => Promise<unknown>): void {
  s.hook[when] = async (method, path) => {
    if (!place.test(`${method} ${path}`)) return;
    s.hook[when] = undefined;
    await run();
  };
}
export const BRANCH_READ = /^GET .*\/git\/ref\/heads\/bot\//;
export const BRANCH_MADE = /^POST .*\/git\/refs$/;
export const PULL_MADE = /^POST .*\/pulls$/;
export const pullLink = (number: number) => `\nhttps://github.com/${REPO.fullName}/pull/${number}`;
export const branches = (github: FakeGitHub) => [...github.refs.keys()].filter(name => name.startsWith('heads/bot/'));
