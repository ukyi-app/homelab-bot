import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PGlite } from '@electric-sql/pglite';
import { evaluateCi } from '../src/change-ci-policy.js';
import { canonicalJson, gitBlobSha } from '../src/change-contracts.js';
import { gitTreeSha, isProtectedPath } from '../src/change-policy.js';
import type { BaseLeaf, ChangeRepositoryPolicy } from '../src/change-policy.js';
import { ConfigError, loadPublisherConfig } from '../src/config.js';
import type { Scope } from '../src/contracts.js';
import type { Database } from '../src/database.js';
import { INPUT_RETENTION_MS, inputByMessage, insertCancel, insertInput, raiseExecutionGeneration, settleJob } from '../src/front-input-jobs.js';
import { applyBundle, BundleRejected, readBundle } from '../src/front-publication-bundle.js';
import { FrontPublisher, PUBLICATION_REFUSALS, PUBLICATION_TEXT, PULL_SETTLE_MS, publicationBranch } from '../src/front-publication.js';
import type { PublicationRefusal, PublisherPorts } from '../src/front-publication.js';
import { FrontReplies, PUBLICATION_WINDOW_MS } from '../src/front-replies.js';
import type { ReplyChannel } from '../src/front-reply-sender.js';
import { digestOf } from '../src/olive-control-canonical.js';
import type { CandidateFetchOutcome } from '../src/olive-control-candidates.js';
import { CANDIDATE_CHUNK_MAX_BYTES } from '../src/olive-control-limits.js';
import { PolicyGate } from '../src/policy.js';
import type { Policy } from '../src/policy.js';
import { commitStop, prepareStop } from '../src/stop-ledger.js';
import { Store } from '../src/store.js';
import { FakeGitHub, FAKE_APP_KEY, REPO, repositoryPolicy } from './change-github-fake.js';
import type { FaultMode } from './change-github-fake.js';
import { localDatabase } from './helpers.js';

// 올리브의 변경 후보 게시: 묶음 읽기(올리브의 표본과 대조), 하나라도 다르면 쓰기 0번, 끊긴 자리마다 이어 가기, 스레드 안내, 스위치.

const NOW = 1_800_000_000_000;
const OWNER = 'fixture-owner';
const THREAD: Scope = { kind: 'thread', guild: 'fixture-guild', channel: 'fixture-thread', parent: 'fixture-chat' };
const opened: { pg: PGlite }[] = [];
afterEach(async () => { for (const d of opened.splice(0)) await d.pg.close(); });
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

// ---- 묶음 ----

type Change = { path: string; content?: string | Buffer; change?: 'deleted' | 'mode_changed'; mode?: string };
interface Edits { title?: string; body?: string; repository?: number; baseCommit?: string; baseTree?: string; resultTree?: string }
function bundleOf(base: { sha: string; tree: string; leaves: BaseLeaf[] }, changes: Change[], edits: Edits = {}): Buffer {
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

const FIXTURES = new URL('../../test/fixtures/olive-change-bundle/', import.meta.url);
test('묶음 표본: 올리브가 받는 묶음은 받고 거절하는 묶음은 거절한다. 결과 트리도 진짜 git의 값과 같다', () => {
  const raw = readFileSync(new URL('bundles.json', FIXTURES));
  assert.match(readFileSync(new URL('SOURCE.md', FIXTURES), 'utf8'), new RegExp(`^${sha256(raw)}  bundles\\.json$`, 'm'));
  const fixture = JSON.parse(raw.toString()) as { repository: number; base: { path: string; mode: string; blob: string }[]; samples: { name: string; expect: string; bytes_b64: string; repository?: number; title?: string }[] };
  const base = fixture.base.map(leaf => ({ path: leaf.path, mode: leaf.mode, blobSha: leaf.blob }));
  for (const sample of fixture.samples) {
    let verdict = 'ok';
    try {
      const bundle = readBundle(Buffer.from(sample.bytes_b64, 'base64'), new Set([sample.repository ?? fixture.repository]));
      if (bundle.head.entries.some(entry => isProtectedPath(entry.path, null))) verdict = 'protected_path';
      else applyBundle(bundle, base);
      if (sample.expect === 'ok') assert.equal(bundle.head.title, sample.title, sample.name);
    } catch (error) { if (!(error instanceof BundleRejected)) throw error; verdict = error.fault; }
    if (sample.expect === 'ok' || sample.expect === 'protected_path') assert.equal(verdict, sample.expect, sample.name);
    else assert.notEqual(verdict, 'ok', sample.name);
  }
});
test('묶음의 이름: 다른 파일로 열리는 이름과 자리가 부딪히는 변경은 읽지 않는다', () => {
  const github = new FakeGitHub();
  const base = github.commitFiles({ 'Docs/a.md': 'a\n', 'src/a.ts': 'a\n' });
  const fault = (changes: Change[], edits?: Edits) => {
    try { applyBundle(readBundle(bundleOf(base, changes, edits), new Set([REPO.id])), base.leaves); return 'ok'; } catch (error) { return (error as BundleRejected).fault; }
  };
  assert.equal(fault([{ path: 'src/b.ts' }]), 'ok');
  for (const path of ['GITHUB~1/x', '.git::$INDEX_ALLOCATION/x', 'git~1/config', 'src/nul.txt', 'src/a\u200b.ts', 'src/a?.ts', 'src/a.', '../x', `src/${'a'.repeat(256)}`]) assert.equal(fault([{ path }]), 'path', path);
  for (const path of ['docs/b.md', 'SRC/a.ts', 'src/A.ts', 'src/a.ts/b']) assert.equal(fault([{ path }], { resultTree: base.tree }), 'path_conflict', path);
  assert.equal(fault([{ path: 'src/b.bin', content: Buffer.from([0, 1]) }]), 'content_binary');
});

// ---- 게시 ----

const CHANGES: Change[] = [{ path: 'src/a.ts', content: 'export const a = 2;\n' }, { path: 'src/new.ts', content: 'export const n = 1;\n' }, { path: 'docs/old.md', change: 'deleted' }];
let messages = 8000;
// 게시를 막지 않는 자동 검사 하나. 승인값은 이 파일만 있는 .github에서 계산한다.
const WORKFLOW = 'name: build\non:\n  pull_request:\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n';
const WORKFLOW_PATH = '.github/workflows/build.yml';
const CI = { approvedFingerprint: '0'.repeat(64), reusable: [], pushBranches: ['main'] };
const WORKFLOW_BLOB = gitBlobSha(Buffer.from(WORKFLOW));
const CI_POLICY = { ...CI, approvedFingerprint: (evaluateCi({ files: [{ path: WORKFLOW_PATH, mode: '100644', blobSha: WORKFLOW_BLOB }], workflows: [{ path: WORKFLOW_PATH, blobSha: WORKFLOW_BLOB, text: WORKFLOW }], reusable: [] }, CI) as { fingerprint: string }).fingerprint };
const BASE_FILES = { [WORKFLOW_PATH]: WORKFLOW, 'README.md': '# 읽어보기\n', 'AGENTS.md': '# 지침\n', 'src/a.ts': 'export const a = 1;\n', 'docs/old.md': '옛 글\n', 'tool.sh': 'x\n' };
interface Ids { job: string; run: string; input: string }
async function setup(options: { policy?: Partial<ChangeRepositoryPolicy>; publish?: boolean; approval?: PublisherPorts['approval']; database?: Database } = {}) {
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
  const ledger = new FrontReplies({ db, now, log, publish: options.publish ?? true });
  // before·after: GitHub 요청의 앞과 뒤. transaction: 게시기의 트랜잭션이 시작되기 직전. query: 게시기의 트랜잭션 밖 질의가 DB에 닿기 직전.
  const hook: { before?: (method: string, path: string) => Promise<void>; after?: (method: string, path: string) => Promise<void>; transaction?: () => Promise<void>; query?: (sql: string) => Promise<void> } = {};
  const publisherDb: Pick<Database, 'query' | 'transaction'> = { query: async (sql, params) => { await hook.query?.(sql); return db.query(sql, params); }, transaction: async (fn, deadline) => { await hook.transaction?.(); return db.transaction(fn, deadline); } };
  const send: typeof fetch = async (input, init) => { const at = [init?.method ?? 'GET', new URL(String(input)).pathname] as const; await hook.before?.(...at); const response = await github.send(input, init); await hook.after?.(...at); return response; };
  const publisher = (time: () => number = now) => new FrontPublisher({ db: publisherDb, link: { replyChannel: () => link.up ? channelOf(link.id) : null }, gate: PolicyGate.fixed(policy, db, now), store, app: { appId: '12345', privateKey: FAKE_APP_KEY }, now: time, log, send,
    approval: options.approval, repositories: new Map([[REPO.id, REPO.fullName]]) });
  // 부를 때마다 새로 만들어 재시작 뒤처럼 메모리가 비어 있게 한다. 다른 게시기의 요청 도중에 부르면 겹쳐 뜬 다른 봇이다.
  const step = () => publisher().step();
  const ask = async (make: Buffer | ((ids: Ids) => Buffer), scope: Scope = THREAD, claim?: string, receivedAt = clock.t) => {
    const messageId = String(messages++);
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
  return { db, clock, github, base, contents, link, logs, store, ledger, hook, publisher, step, ask, offer, row, notices, checks };
}
type Setup = Awaited<ReturnType<typeof setup>>;
// 정한 요청의 바로 앞이나 뒤에서 한 번만 끼어든다. 끼어든 일이 다시 요청을 보내도 되부르지 않는다.
function interrupt(s: Setup, when: 'before' | 'after', place: RegExp, run: () => Promise<unknown>): void {
  s.hook[when] = async (method, path) => {
    if (!place.test(`${method} ${path}`)) return;
    s.hook[when] = undefined;
    await run();
  };
}
const BRANCH_READ = /^GET .*\/git\/ref\/heads\/bot\//;
const BRANCH_MADE = /^POST .*\/git\/refs$/;
const PULL_MADE = /^POST .*\/pulls$/;
const pullLink = (number: number) => `\nhttps://github.com/${REPO.fullName}/pull/${number}`;
const branches = (github: FakeGitHub) => [...github.refs.keys()].filter(name => name.startsWith('heads/bot/'));

test('게시: 확인을 지난 후보로 브랜치와 초안 PR 하나를 만들고, main이 앞서 나가도 그대로 올린다', async () => {
  const s = await setup();
  const x = await s.ask(bundleOf(s.base, CHANGES, { body: '## Summary\n\n@someone 이 말한 값을 고쳤다. Closes #12\n' }));
  assert.deepEqual(x.status, { state: 'pending' });
  s.github.moveBase();
  assert.equal(await s.step(), true);
  const [pull] = s.github.pulls;
  assert.deepEqual(await s.ledger.lookup(x.job), { state: 'confirmed', result: { outcome: 'posted', pr_number: pull!.number } });
  assert.equal(s.github.pulls.length, 1);
  assert.deepEqual([pull!.draft, pull!.base.ref, pull!.head.ref], [true, 'main', publicationBranch(x.digest)]);
  assert.deepEqual(branches(s.github), [`heads/${publicationBranch(x.digest)}`]);
  const commit = s.github.commits.get(pull!.head.sha)!;
  assert.deepEqual(commit.parents, [s.base.sha]);
  assert.deepEqual(s.github.leaves(commit.tree).map(leaf => leaf.path).sort(), [WORKFLOW_PATH, 'AGENTS.md', 'README.md', 'src/a.ts', 'src/new.ts', 'tool.sh']);
  assert.ok(pull!.body!.endsWith('병합은 사람이 합니다.'));
  assert.ok(pull!.body!.includes(x.digest.slice(0, 12)));
  assert.ok(pull!.body!.includes(`커밋 \`${pull!.head.sha.slice(0, 12)}\` 하나`), '확인한 범위를 커밋으로 밝힌다');
  assert.doesNotMatch(pull!.body!, /@someone|#12/, '사람을 부르거나 이슈를 닫지 않는다');
  assert.deepEqual(s.github.mutations().map(item => item.path.split('/').at(-1)), ['blobs', 'blobs', 'trees', 'commits', 'refs', 'pulls']);
  assert.deepEqual((await s.notices()).map(n => [n.content, n.channel, n.replyTo]), [[`${PUBLICATION_TEXT.posted}\nhttps://github.com/${REPO.fullName}/pull/${pull!.number}`, THREAD.channel, x.input.messageId]]);
  assert.equal(await s.step(), false);
});

test('거절: 하나라도 다르면 GitHub 쓰기가 0번이고 까닭을 스레드에 말한다', async () => {
  const cases: [string, PublicationRefusal, (s: Setup) => Buffer | Promise<Buffer>, Parameters<typeof setup>[0]?][] = [
    ['결과 트리', 'bundle_invalid', s => bundleOf(s.base, CHANGES, { resultTree: s.base.tree })],
    ['기준 트리', 'base_mismatch', s => bundleOf(s.base, CHANGES, { baseTree: 'b'.repeat(40) })],
    ['없는 기준 커밋', 'base_mismatch', s => bundleOf(s.base, CHANGES, { baseCommit: 'c'.repeat(40) })],
    ['다른 저장소', 'bundle_invalid', s => bundleOf(s.base, CHANGES, { repository: REPO.id + 1 })],
    ['보호 경로', 'protected_path', s => bundleOf(s.base, [{ path: 'AGENTS.md', content: '새 지침\n' }])],
    ['범위 밖', 'path_not_allowed', s => bundleOf(s.base, [{ path: 'tool.sh', content: '새\n' }])],
    ['비밀', 'public_check', s => bundleOf(s.base, [{ path: 'src/a.ts', content: `const t = 'ghp_${'Z'.repeat(36)}';\n` }])],
    ['본문의 내부 표식', 'public_check', s => bundleOf(s.base, CHANGES, { body: 'fixture-corp-host 에서 봤다' })],
    ['조상이 아닌 기준', 'base_not_ancestor', s => { const side = s.github.commitFiles({ 'src/a.ts': 'side\n' }, [s.base.sha]); return bundleOf(side, [{ path: 'src/a.ts', content: 'x\n' }]); }],
    ['이력이 다른 기준', 'base_not_ancestor', s => { const alone = s.github.commitFiles({ 'src/a.ts': 'alone\n' }); return bundleOf(alone, [{ path: 'src/a.ts', content: 'x\n' }]); }],
    ['심볼릭 링크가 있는 기준', 'bundle_invalid', s => { const linked = s.github.commitFiles({ 'src/a.ts': 'a\n', ln: 'src' }, [], { ln: '120000' }); s.github.refs.set('heads/main', linked.sha); return bundleOf(linked, [{ path: 'src/a.ts', content: 'x\n' }]); }],
    ['쓰기를 확인하지 않은 저장소', 'repository_denied', s => bundleOf(s.base, CHANGES), { policy: { writerAccepted: false } }],
    ['정책 밖의 기본 브랜치', 'repository_denied', s => { s.github.defaultBranch = 'trunk'; s.github.refs.set('heads/trunk', s.base.sha); return bundleOf(s.base, CHANGES); }],
  ];
  for (const [name, code, make, options] of cases) {
    const s = await setup(options);
    const x = await s.ask(await make(s));
    await s.step();
    assert.deepEqual([(await s.row(x.job.job_id)).refusal, (await s.row(x.job.job_id)).outcome], [code, 'not_posted'], name);
    assert.deepEqual(s.github.mutations(), [], name);
    assert.deepEqual((await s.notices()).map(n => n.content), [PUBLICATION_TEXT[PUBLICATION_REFUSALS[code]!]], name);
    await opened.pop()!.pg.close();
  }
});
test('거절: 지문이 다른 내용, 거둔 부탁, 정지, 줄 수 없는 내용', async () => {
  const s = await setup();
  const forged = await s.ask(bundleOf(s.base, CHANGES), THREAD, 'd'.repeat(64));
  await s.step();
  assert.equal((await s.row(forged.job.job_id)).refusal, 'candidate_rejected');
  const gone = await s.ask(bundleOf(s.base, CHANGES));
  s.contents.clear();
  await s.step();
  assert.equal((await s.row(gone.job.job_id)).refusal, 'candidate_unavailable');
  const withdrawn = await s.ask(bundleOf(s.base, CHANGES));
  await insertCancel(s.db, { inputJobId: withdrawn.input.jobId, messageId: String(messages++) }, s.clock.t);
  await s.step();
  assert.equal((await s.row(withdrawn.job.job_id)).refusal, 'input_withdrawn');
  assert.equal((await s.notices()).length, 2, '거둔 부탁에는 말하지 않는다');
  const stopped = await s.ask(bundleOf(s.base, CHANGES));
  await prepareStop(s.store, 'fixture_admin');
  await commitStop(s.store, 1, 'fixture_admin');
  await s.step();
  assert.equal((await s.row(stopped.job.job_id)).refusal, 'intake_closed');
  assert.deepEqual(s.github.mutations(), []);
  assert.ok((await s.notices()).some(n => n.content === PUBLICATION_TEXT.stopped));
});
test('승인 자리: 승인이 없으면 거절하고, 있어도 writer가 보호 경로를 다시 막아 승인을 쓰지 않은 채 아무것도 올라가지 않는다', async () => {
  for (const [answer, code] of [[null, 'protected_path'], ['card', 'github_rejected']] as const) {
    const seen: unknown[] = [];
    let spent = 0;
    const s = await setup({ approval: { look: async candidate => { seen.push([candidate.repository, candidate.base, candidate.files]); return answer; }, spend: async () => { spent++; return { spent: true, until: Infinity }; } } });
    const x = await s.ask(bundleOf(s.base, [{ path: 'AGENTS.md', content: '새 지침\n' }, { path: 'src/a.ts', content: 'x\n' }]));
    await s.step();
    assert.deepEqual(seen, [[REPO.fullName, 'main', ['AGENTS.md', 'src/a.ts']]]);
    assert.equal((await s.row(x.job.job_id)).refusal, code);
    assert.deepEqual([s.github.mutations(), spent], [[], 0]);
  }
});

test('이어 가기: 어느 요청이 잠깐 실패하거나 응답을 잃어도 열린 채 다시 하고, 브랜치와 PR은 하나다', async () => {
  const places = [/GET .*\/compare\//, /GET .*\/git\/trees\//, /POST .*access_tokens/, /POST .*\/git\/blobs/, /POST .*\/git\/trees/, /POST .*\/git\/commits/, /POST .*\/git\/refs/, /POST .*\/pulls/, /GET .*\/pulls/, /GET .*\/git\/blobs\//];
  const modes: FaultMode[] = [{ status: 502 }, { status: 429, headers: { 'retry-after': '30' } }, 'rate_limited', 'refused', 'lose_response', 'reset_before_apply'];
  const s = await setup();
  let round = 0;
  let posts = 0;
  for (const place of places) for (const mode of modes) {
    const name = `${place} ${JSON.stringify(mode)}`;
    s.clock.t += 120_000;
    const scope: Scope = { ...THREAD, channel: `fixture-thread-${++round}` };
    const x = await s.ask(bundleOf(s.base, [{ path: 'src/a.ts', content: `export const a = ${round + 100};\n` }]), scope);
    const before = s.github.pulls.length;
    s.github.fail(place, mode);
    await s.step();
    const first = await s.row(x.job.job_id);
    if (first.state === 'open') {
      assert.deepEqual(await s.ledger.lookup(x.job), { state: 'pending' }, name);
      s.clock.t += 60_000;
      await s.step();
    } else assert.equal(mode, 'lose_response', `${name}: 응답을 잃은 쓰기만 다시 읽어 바로 확정한다`);
    // PR 요청이 닿았는지 모르면 다시 보내지 않고 찾는다. 끝내 없으면 없다고 말하고 끝낸다.
    if (place.source.startsWith('POST') && place.test('POST /pulls') && (mode === 'reset_before_apply' || typeof mode === 'object' && mode.status === 502)) {
      assert.deepEqual([(await s.row(x.job.job_id)).retry_reason, s.github.count(PULL_MADE)], ['pull_unknown', ++posts], name);
      s.clock.t += PULL_SETTLE_MS;
      await s.step();
      assert.deepEqual([(await s.row(x.job.job_id)).refusal, s.github.pulls.length], ['create_lost', before], name);
      assert.equal((await s.notices()).at(-1)!.content, PUBLICATION_TEXT.lost, name);
      continue;
    }
    posts = s.github.count(PULL_MADE);
    assert.equal((await s.row(x.job.job_id)).outcome, 'posted', name);
    assert.equal(s.github.pulls.length, before + 1, name);
    assert.equal(branches(s.github).length, round, name);
  }
});
test('이어 가기: 브랜치나 PR을 만든 직후 죽어도 다음 시도가 그대로 잇는다', async () => {
  for (const place of [/\/git\/refs$/, /\/pulls$/]) {
    const s = await setup();
    const x = await s.ask(bundleOf(s.base, CHANGES));
    // 쓰기는 GitHub에 닿았고 결과를 적기 전에 프로세스가 끝난 꼴: 그 뒤의 읽기와 DB 쓰기가 모두 없다.
    let dead = false;
    s.hook.before = async () => { if (dead) throw new Error('dead'); };
    const post = s.github.send;
    Object.assign(s.github, { send: async (input: string, init: RequestInit) => { const response = await post(input, init); if (init.method === 'POST' && place.test(new URL(input).pathname)) { dead = true; throw new TypeError('dead'); } return response; } });
    await s.step();
    assert.equal((await s.row(x.job.job_id)).state, 'open');
    s.hook.before = undefined;
    Object.assign(s.github, { send: post });
    s.clock.t += 60_000;
    await s.step();
    assert.equal((await s.row(x.job.job_id)).outcome, 'posted', String(place));
    assert.equal(s.github.pulls.length, 1, String(place));
    assert.equal(s.github.mutations(/\/git\/refs$/).length, 1, '이미 있는 브랜치를 그대로 쓴다');
  }
});
test('이미 있는 브랜치: 다른 커밋이면 덮지 않고, 브랜치가 없는데 422면 까닭을 단정하지 않고 끝낸다', async () => {
  const s = await setup();
  const taken = await s.ask(bundleOf(s.base, CHANGES));
  s.github.refs.set(`heads/${publicationBranch(taken.digest)}`, s.base.sha);
  await s.step();
  assert.equal((await s.row(taken.job.job_id)).refusal, 'branch_taken');
  assert.deepEqual(s.github.mutations(), []);
  const refused = await s.ask(bundleOf(s.base, [CHANGES[0]!]));
  s.github.fail(/POST .*\/git\/refs/, { status: 422 });
  await s.step();
  assert.equal((await s.row(refused.job.job_id)).refusal, 'github_rejected');
  assert.equal(s.github.pulls.length, 0);
});
test('같은 후보와 같은 스레드: 같은 후보는 한 PR로 답하고, 열린 PR이 있는 스레드의 다른 후보는 만들지 않고 그 주소를 말한다', async () => {
  const s = await setup();
  const first = await s.ask(bundleOf(s.base, CHANGES));
  await s.step();
  const number = s.github.pulls[0]!.number;
  assert.deepEqual((await s.offer(first.digest, first.input.jobId)).status, { state: 'pending' });
  s.clock.t += 5_000;
  await s.step();
  assert.equal(s.github.pulls.length, 1);
  assert.deepEqual((await s.db.query("SELECT pr_number FROM front_output_jobs WHERE outcome = 'posted'")).rows, [{ pr_number: number }, { pr_number: number }]);
  const again = await s.ask(bundleOf(s.base, [CHANGES[0]!]));
  await s.step();
  assert.equal((await s.row(again.job.job_id)).refusal, 'duplicate_pull');
  assert.ok((await s.notices()).some(n => n.content === `${PUBLICATION_TEXT.duplicate}\nhttps://github.com/${REPO.fullName}/pull/${number}`));
  const elsewhere = await s.ask(bundleOf(s.base, [CHANGES[1]!]), { ...THREAD, channel: 'fixture-other' });
  await s.step();
  assert.equal((await s.row(elsewhere.job.job_id)).outcome, 'posted');
  s.github.pulls[0]!.state = 'closed';
  const closed = await s.ask(bundleOf(s.base, [CHANGES[2]!]));
  await s.step();
  assert.equal((await s.row(closed.job.job_id)).outcome, 'posted', '닫힌 PR은 막지 않는다');
});
test('쓰기 직전 확인: 만드는 사이에 정지하면 남은 쓰기를 보내지 않는다', async () => {
  const s = await setup();
  const x = await s.ask(bundleOf(s.base, CHANGES));
  s.hook.before = async (method, path) => {
    if (method !== 'POST' || !path.endsWith('/git/commits')) return;
    await prepareStop(s.store, 'fixture_admin');
    await commitStop(s.store, 1, 'fixture_admin');
  };
  await s.step();
  assert.equal((await s.row(x.job.job_id)).refusal, 'intake_closed');
  assert.deepEqual([branches(s.github), s.github.pulls], [[], []]);
});
test('기한: 시작하지 않은 행은 연결이 없어도 끝낸다. 쓰기 직전에 지났으면 보내지 않는다', async () => {
  const s = await setup();
  s.link.silent = true;
  const waiting = await s.ask(bundleOf(s.base, CHANGES));
  await s.step();
  assert.equal((await s.row(waiting.job.job_id)).retry_reason, 'fetch_unknown');
  s.link.up = false;
  s.clock.t += PUBLICATION_WINDOW_MS;
  await s.step();
  assert.equal((await s.row(waiting.job.job_id)).refusal, 'expired');
  const late = await setup();
  const x = await late.ask(bundleOf(late.base, CHANGES));
  late.clock.t += PUBLICATION_WINDOW_MS - 1_000;
  interrupt(late, 'after', BRANCH_MADE, async () => { late.clock.t += 1_000; });
  await late.step();
  assert.equal((await late.row(x.job.job_id)).refusal, 'expired');
  assert.deepEqual([branches(late.github).length, late.github.count(PULL_MADE)], [1, 0]);
});

// ---- 리뷰가 재현한 순서 ----

test('ids: 작업·실행·입력 ID가 제목, 본문, 경로, 내용에 있으면 쓰기가 0번이다. 앞 행의 ID와 줄여 적은 꼴도 같다', async () => {
  const s = await setup();
  const cases: [string, (ids: Ids) => Buffer][] = [
    ['실행 ID와 제목', ids => bundleOf(s.base, CHANGES, { title: `fix: ${ids.run}` })],
    ['작업 ID와 본문', ids => bundleOf(s.base, CHANGES, { body: `작업 ${ids.job} 의 결과` })],
    ['입력 ID와 경로', ids => bundleOf(s.base, [{ path: `docs/${ids.input}.md` }])],
    ['실행 ID와 내용', ids => bundleOf(s.base, [{ path: 'src/a.ts', content: `// ${ids.run}\n` }])],
    ['대시 없는 작업 ID', ids => bundleOf(s.base, CHANGES, { body: ids.job.replaceAll('-', '') })],
    ['앞 8자', ids => bundleOf(s.base, CHANGES, { title: `fix: run ${ids.run.slice(0, 8)}` })],
  ];
  for (const [name, make] of cases) {
    const x = await s.ask(make);
    await s.step();
    assert.equal((await s.row(x.job.job_id)).refusal, 'public_check', name);
  }
  const first = await s.ask(ids => bundleOf(s.base, CHANGES, { title: `fix: ${ids.run}` }));
  await s.step();
  const again = await s.offer(first.digest, first.input.jobId);
  await s.step();
  assert.equal((await s.row(again.job.job_id)).refusal, 'public_check', '같은 후보를 다른 실행이 다시 냈다');
  assert.deepEqual(s.github.mutations(), []);
  const clean = await s.ask(bundleOf(s.base, CHANGES));
  await s.step();
  assert.equal((await s.row(clean.job.job_id)).outcome, 'posted');
  const sent = JSON.stringify(s.github.mutations().map(item => [item.path, item.body]));
  for (const id of Object.values(clean.ids)) assert.ok(!sent.includes(id) && !sent.includes(id.replaceAll('-', '')));
});

test('withdrawal: PR 요청의 허가보다 먼저 커밋된 취소는 PR을 막고, 시작한 뒤의 취소는 이미 보낸 PR을 알린다', async () => {
  const s = await setup();
  const x = await s.ask(bundleOf(s.base, CHANGES));
  let cancelled = false;
  // 브랜치가 생긴 뒤 게시기의 다음 트랜잭션은 PR 요청의 허가다.
  s.hook.transaction = async () => {
    if (cancelled || !branches(s.github).length) return;
    cancelled = true;
    await insertCancel(s.db, { inputJobId: x.input.jobId, messageId: String(messages++) }, s.clock.t);
  };
  await s.step();
  assert.deepEqual([cancelled, (await s.row(x.job.job_id)).refusal, s.github.pulls.length, await s.notices()], [true, 'input_withdrawn', 0, []]);
  const later = await setup();
  const y = await later.ask(bundleOf(later.base, CHANGES));
  interrupt(later, 'before', PULL_MADE, () => insertCancel(later.db, { inputJobId: y.input.jobId, messageId: String(messages++) }, later.clock.t));
  await later.step();
  assert.deepEqual([(await later.row(y.job.job_id)).outcome, later.github.pulls.length, (await later.notices()).length], ['posted', 1, 1]);
});

test('overlap-closed, overlap-open: 두 봇이 겹쳐도 한 행은 한 시도만 쥐고, 선점을 넘긴 시도는 더 쓰지 않는다', async () => {
  for (const [name, wait, close] of [['선점이 살아 있다', 0, false], ['overlap-open', 121_000, false], ['overlap-closed', 121_000, true]] as const) {
    const s = await setup();
    const x = await s.ask(bundleOf(s.base, CHANGES));
    let other: boolean | undefined;
    interrupt(s, 'before', BRANCH_READ, async () => {
      s.clock.t += wait;
      other = await s.step();
      if (close) s.github.pulls[0]!.state = 'closed';
    });
    await s.step();
    assert.equal(other, wait > 0, name);
    assert.deepEqual([s.github.pulls.length, (await s.row(x.job.job_id)).pr_number], [1, s.github.pulls[0]!.number], name);
    assert.deepEqual((await s.notices()).map(n => n.content), [PUBLICATION_TEXT.posted + pullLink(s.github.pulls[0]!.number)], name);
  }
});

test('overlap-closed: 넘겨받은 시도가 PR 요청을 시작했으면 결과를 아직 몰라도 앞 시도는 요청을 보내지 않는다', async () => {
  const s = await setup();
  const x = await s.ask(bundleOf(s.base, CHANGES));
  interrupt(s, 'before', BRANCH_READ, async () => { s.clock.t += 121_000; s.github.fail(PULL_MADE, { status: 502 }); await s.step(); });
  await s.step();
  const row = await s.row(x.job.job_id);
  assert.deepEqual([row.state, row.started, row.retry_reason, s.github.count(PULL_MADE)], ['open', true, 'pull_unknown', 1]);
});

test('overlap-expired: 쓰고 있는 시도의 기한을 다른 봇이 끝내지 않고, 끝낸 뒤에는 PR을 열지 않는다', async () => {
  const s = await setup();
  const x = await s.ask(bundleOf(s.base, CHANGES));
  s.clock.t += PUBLICATION_WINDOW_MS - 1_000;
  let other: boolean | undefined;
  interrupt(s, 'before', PULL_MADE, async () => { s.clock.t += 2_000; other = await s.step(); });
  await s.step();
  assert.deepEqual([other, (await s.row(x.job.job_id)).outcome, s.github.pulls.length], [false, 'posted', 1]);
  const late = await setup();
  const y = await late.ask(bundleOf(late.base, CHANGES));
  interrupt(late, 'before', BRANCH_READ, async () => { late.clock.t += PUBLICATION_WINDOW_MS + 1; await late.step(); });
  await late.step();
  assert.deepEqual([(await late.row(y.job.job_id)).refusal, late.github.pulls.length, (await late.notices()).map(n => n.content)], ['expired', 0, [PUBLICATION_TEXT.expired]]);
});

test('재시작: PR 요청을 보낸 뒤 결과를 적지 못하고 죽으면 선점이 끝난 뒤 찾아서 같은 행에 채운다', async () => {
  const s = await setup();
  const x = await s.ask(bundleOf(s.base, CHANGES));
  interrupt(s, 'after', PULL_MADE, async () => { s.hook.transaction = async () => { throw new Error('dead'); }; });
  await assert.rejects(s.step(), /dead/);
  s.hook.transaction = undefined;
  s.clock.t += 60_000;
  assert.equal(await s.step(), false);
  s.clock.t += 60_000;
  await s.step();
  assert.deepEqual([(await s.row(x.job.job_id)).pr_number, s.github.count(PULL_MADE)], [s.github.pulls[0]!.number, 1]);
});

test('retarget: 첫 PR의 대상 브랜치가 바뀌어도 같은 후보의 PR은 하나이고 같은 번호로 답한다', async () => {
  const s = await setup();
  const first = await s.ask(bundleOf(s.base, CHANGES));
  await s.step();
  s.github.pulls[0]!.base.ref = 'release';
  const again = await s.offer(first.digest, first.input.jobId);
  await s.step();
  assert.deepEqual([s.github.pulls.length, (await s.row(again.job.job_id)).pr_number], [1, s.github.pulls[0]!.number]);
  // 번호를 적기 전에 답을 잃은 PR도 찾는다. 남이 같은 브랜치로 연 PR은 우리 것이 아니다.
  const lost = await setup();
  const x = await lost.ask(bundleOf(lost.base, CHANGES));
  lost.github.fail(PULL_MADE, 'lose_response');
  interrupt(lost, 'before', PULL_MADE, async () => lost.github.fail(/GET .*\/pulls/, { status: 502 }));
  await lost.step();
  const made = lost.github.pulls[0]!;
  made.base.ref = 'release';
  lost.github.addPull({ head: { ...made.head }, base: { ref: 'main', repo: { id: REPO.id } }, user: { id: 1 } });
  lost.clock.t += 60_000;
  await lost.step();
  assert.deepEqual([(await lost.row(x.job.job_id)).pr_number, lost.github.count(PULL_MADE)], [made.number, 1]);
});

test('moveHead: 브랜치가 확인한 커밋이 아니면 PR을 요청하지 않고, 요청과 함께 움직였으면 확인하지 않은 커밋이 있다고 말한다', async () => {
  for (const place of ['made', 'posting'] as const) {
    const s = await setup();
    const x = await s.ask(bundleOf(s.base, CHANGES));
    const move = async () => {
      const [name] = branches(s.github);
      const moved = s.github.commitFiles({ ...BASE_FILES, 'later.txt': '남의 글\n' }, [s.github.refs.get(name!)!]);
      s.github.refs.set(name!, moved.sha);
    };
    if (place === 'made') interrupt(s, 'after', BRANCH_MADE, move); else interrupt(s, 'before', PULL_MADE, move);
    await s.step();
    const row = await s.row(x.job.job_id);
    if (place === 'made') assert.deepEqual([row.refusal, s.github.pulls.length], ['branch_taken', 0]);
    else {
      assert.equal(row.pr_number, s.github.pulls[0]!.number);
      assert.deepEqual((await s.notices()).map(n => n.content), [PUBLICATION_TEXT.unverified + pullLink(s.github.pulls[0]!.number)]);
    }
  }
});

test('timeout-1020000: 답을 잃은 위치부터 이어 받고, 예산이 다시 차도 이어 받는다', async () => {
  const line = '값을 적은 줄이다. 0123456789 abcdefghij\n';
  for (const size of [1_020_000, 45_000]) {
    const s = await setup();
    const bytes = bundleOf(s.base, [{ path: 'src/big.txt', content: line.repeat(Math.ceil(size / Buffer.byteLength(line))) }]);
    const x = await s.ask(bytes);
    s.link.lose = CANDIDATE_CHUNK_MAX_BYTES;
    const publisher = s.publisher();
    for (let round = 0; round < 20 && (await s.row(x.job.job_id)).state === 'open'; round++) { await publisher.step(); s.clock.t += 10_000; }
    assert.equal((await s.row(x.job.job_id)).outcome, 'posted', String(size));
    const pieces = Array.from({ length: Math.ceil(bytes.length / CANDIDATE_CHUNK_MAX_BYTES) }, (_, i) => i * CANDIDATE_CHUNK_MAX_BYTES);
    assert.deepEqual(s.link.asked, [0, CANDIDATE_CHUNK_MAX_BYTES, ...pieces.slice(1)], String(size));
  }
  // 연결이 바뀌면 앞 연결에서 받은 조각을 쓰지 않는다.
  const s = await setup();
  await s.ask(bundleOf(s.base, [{ path: 'src/big.txt', content: line.repeat(900) }]));
  s.link.lose = CANDIDATE_CHUNK_MAX_BYTES;
  const publisher = s.publisher();
  await publisher.step();
  s.link.id = 2;
  s.clock.t += 10_000;
  await publisher.step();
  assert.deepEqual(s.link.asked, [0, CANDIDATE_CHUNK_MAX_BYTES, 0, CANDIDATE_CHUNK_MAX_BYTES]);
});

test('raw-expired: 부탁의 원문이 만료돼도 후보의 기한은 그대로라 게시한다', async () => {
  const s = await setup();
  const x = await s.ask(bundleOf(s.base, CHANGES), THREAD, undefined, s.clock.t - INPUT_RETENTION_MS + 10);
  s.clock.t += 15;
  await s.step();
  assert.equal((await s.row(x.job.job_id)).outcome, 'posted');
});

test('lost-read403, lost-deadline, lost-restart: 만든 PR을 조회하지 못하면 기한이 지나도 거절하지 않고 확인을 한 번 부탁한 뒤, 찾으면 번호를 채운다', async () => {
  for (const status of [403, 502]) for (const late of [false, true]) {
    const name = `${status} ${late}`;
    const s = await setup();
    const x = await s.ask(bundleOf(s.base, CHANGES));
    s.github.fail(PULL_MADE, 'lose_response');
    interrupt(s, 'before', PULL_MADE, async () => s.github.fail(/GET .*\/pulls/, { status }, late ? 3 : 1));
    await s.step();
    if (late) {
      s.link.up = false;
      for (const wait of [PUBLICATION_WINDOW_MS, 60_000]) { s.clock.t += wait; await s.step(); }
    }
    assert.deepEqual(await s.ledger.lookup(x.job), { state: 'pending' }, name);
    assert.deepEqual([await s.notices(), await s.checks()], [[], late ? [PUBLICATION_TEXT.unresolved] : []], name);
    s.clock.t += 60_000;
    await s.step();
    const [pull] = s.github.pulls;
    assert.deepEqual(await s.ledger.lookup(x.job), { state: 'confirmed', result: { outcome: 'posted', pr_number: pull!.number } }, name);
    assert.deepEqual([s.github.pulls.length, s.github.count(PULL_MADE), (await s.notices()).length], [1, 1, 1], name);
  }
});

test('lost-closed: 답을 잃은 사이 닫힌 PR은 번호로 답하되 병합해 달라고 하지 않는다', async () => {
  const s = await setup();
  const x = await s.ask(bundleOf(s.base, CHANGES));
  s.github.fail(PULL_MADE, 'lose_response');
  interrupt(s, 'before', PULL_MADE, async () => s.github.fail(/GET .*\/pulls/, { status: 502 }));
  await s.step();
  s.github.pulls[0]!.state = 'closed';
  s.clock.t += 60_000;
  await s.step();
  assert.equal((await s.row(x.job.job_id)).pr_number, s.github.pulls[0]!.number);
  assert.deepEqual((await s.notices()).map(n => n.content), [PUBLICATION_TEXT.found + pullLink(s.github.pulls[0]!.number)]);
});

test('overlap-thread: 같은 스레드의 두 후보와 같은 지문의 두 부탁은 다른 봇이 동시에 다뤄도 한 PR이다', async () => {
  for (const same of [false, true]) {
    const s = await setup();
    const a = await s.ask(bundleOf(s.base, CHANGES));
    // 먼저 받은 행부터 고른다. 같은 시각이면 차례가 정해지지 않는다.
    s.clock.t += 1;
    const b = same ? await s.ask(bundleOf(s.base, CHANGES), { ...THREAD, channel: 'fixture-other' }) : await s.ask(bundleOf(s.base, [CHANGES[0]!]));
    interrupt(s, 'before', BRANCH_READ, () => s.step());
    await s.step();
    assert.deepEqual([(await s.row(a.job.job_id)).outcome, (await s.row(b.job.job_id)).retry_reason], ['posted', 'thread_busy']);
    s.clock.t += 60_000;
    await s.step();
    const row = await s.row(b.job.job_id);
    assert.deepEqual([s.github.pulls.length, row.refusal, row.pr_number], same ? [1, null, s.github.pulls[0]!.number] : [1, 'duplicate_pull', null]);
  }
  // 답을 잃어 PR이 있는지 모르는 동안에도 같은 스레드의 다른 후보는 기다린다.
  const s = await setup();
  const a = await s.ask(bundleOf(s.base, CHANGES));
  s.github.fail(PULL_MADE, { status: 502 });
  await s.step();
  const b = await s.ask(bundleOf(s.base, [CHANGES[0]!]));
  await s.step();
  assert.deepEqual([(await s.row(a.job.job_id)).started, (await s.row(b.job.job_id)).retry_reason, s.github.count(PULL_MADE)], [true, 'thread_busy', 1]);
});

test('overlap-revived: 선점이 끝난 사이 다른 행이 PR을 만들고 확정했으면, 앞 시도는 선점을 늘릴 수 있었어도 PR을 더 요청하지 않는다', async () => {
  // 갱신이 DB를 기다리는 동안 선점이 끝난 봇과, 시계가 2초 뒤져 끝난 줄 모르는 봇. 앞은 갱신에서, 뒤는 PR 요청의 허가에서 멈춘다.
  for (const [slow, reason] of [[false, 'claim_lost'], [true, 'thread_busy']] as const) for (const same of [true, false]) {
    const name = `${reason} ${same ? '같은 지문' : '같은 스레드의 다른 후보'}`;
    const s = await setup();
    const a = await s.ask(bundleOf(s.base, CHANGES));
    s.clock.t += 1;
    const b = same ? await s.ask(bundleOf(s.base, CHANGES), { ...THREAD, channel: 'fixture-other' }) : await s.ask(bundleOf(s.base, [CHANGES[0]!]));
    let behind = 0;
    // 다른 봇은 앞 선점이 끝나기 1초 전에 다른 행을 고르고, 끝난 뒤 차례를 얻어 확정까지 마친다.
    const overtake = async () => {
      interrupt(s, 'before', /^GET .*\/compare\//, async () => { s.clock.t += 2_000; behind = slow ? 2_000 : 0; });
      assert.equal(await s.step(), true, name);
      assert.equal((await s.row(b.job.job_id)).outcome, 'posted', name);
      // 같은 지문이면 열린 PR이 있는 동안에는 GitHub이 둘째를 거절하므로 닫아야 둘째가 생길 수 있다.
      if (same) s.github.pulls[0]!.state = 'closed';
    };
    // 차례를 얻은 뒤의 첫 PR 조회다.
    interrupt(s, 'before', /^GET .*\/pulls$/, async () => {
      if (!slow) s.clock.t += 119_000;
      else interrupt(s, 'before', BRANCH_READ, async () => { s.clock.t += 119_000; await overtake(); });
    });
    let held = false;
    s.hook.query = async sql => { if (slow || held || !sql.startsWith('UPDATE front_output_jobs SET lease_until')) return; held = true; await overtake(); };
    await s.publisher(() => s.clock.t - behind).step();
    const { number } = s.github.pulls[0]!;
    assert.deepEqual([held, s.github.pulls.length, s.github.count(PULL_MADE)], [!slow, 1, 1], name);
    assert.deepEqual([(await s.row(a.job.job_id)).state, (await s.row(a.job.job_id)).retry_reason], ['open', reason], name);
    s.clock.t += 60_000;
    await s.step();
    const row = await s.row(a.job.job_id);
    assert.deepEqual([row.refusal, row.pr_number, s.github.pulls.length], same ? [null, number, 1] : ['duplicate_pull', null, 1], name);
    await opened.pop()!.pg.close();
  }
});

test('같은 스레드의 열린 PR은 오래된 것까지 찾는다', async () => {
  const s = await setup();
  const first = await s.ask(bundleOf(s.base, CHANGES));
  await s.step();
  for (let i = 1; i <= 24; i++) {
    const pull = s.github.addPull({ state: 'closed', head: { ref: `bot/change-${i}`, sha: s.base.sha, repo: { id: REPO.id } }, base: { ref: 'main', repo: { id: REPO.id } } });
    await s.db.query("INSERT INTO front_output_jobs(job_id,action,request_digest,input_job_id,candidate_digest,stop_generation,execution_generation,received_at,deadline_at,next_attempt_at,state,outcome,settled_at,publish_repo,pr_number)"
      + " VALUES ($1,'publication_candidate',$2,$3,$4,0,3,$5,$6,$5,'confirmed','posted',$6,$7,$8)", [randomUUID(), 'a'.repeat(64), first.input.jobId, sha256(Buffer.from(String(i))), s.clock.t, s.clock.t + i, REPO.id, pull.number]);
  }
  s.clock.t += 1_000;
  const x = await s.ask(bundleOf(s.base, [CHANGES[0]!]));
  await s.step();
  assert.equal((await s.row(x.job.job_id)).refusal, 'duplicate_pull');
  assert.equal((await s.notices()).at(-1)!.content, PUBLICATION_TEXT.duplicate + pullLink(s.github.pulls[0]!.number));
});

test('disconnect, advance: 만드는 사이 감독 연결이 닫히면 새 연결에서 내용을 다시 확인한 뒤 잇고, 실행 세대가 오르면 끝낸다', async () => {
  const s = await setup();
  const x = await s.ask(bundleOf(s.base, CHANGES));
  interrupt(s, 'after', BRANCH_MADE, async () => { s.link.up = false; });
  await s.step();
  assert.deepEqual([(await s.row(x.job.job_id)).retry_reason, s.github.pulls.length], ['disconnected', 0]);
  s.clock.t += 60_000;
  assert.equal(await s.step(), false);
  Object.assign(s.link, { up: true, id: 2 });
  await s.step();
  assert.deepEqual([(await s.row(x.job.job_id)).outcome, s.github.pulls.length, s.link.asked], ['posted', 1, [0, 0]]);
  const advance = await setup();
  const y = await advance.ask(bundleOf(advance.base, CHANGES));
  interrupt(advance, 'after', BRANCH_MADE, () => raiseExecutionGeneration(advance.db, 4, advance.clock.t));
  await advance.step();
  assert.deepEqual([(await advance.row(y.job.job_id)).refusal, advance.github.pulls.length], ['generation_mismatch', 0]);
});

test('rollback: 게시를 끈 이 버전도 posted 행의 번호와 열린 행을 그대로 답한다', async () => {
  const s = await setup();
  const done = await s.ask(bundleOf(s.base, CHANGES));
  await s.step();
  const open = await s.ask(bundleOf(s.base, [CHANGES[0]!]));
  const off = new FrontReplies({ db: s.db, now: () => s.clock.t, log: () => {}, publish: false });
  assert.deepEqual(await off.lookup(done.job), { state: 'confirmed', result: { outcome: 'posted', pr_number: s.github.pulls[0]!.number } });
  assert.deepEqual(await off.lookup(open.job), { state: 'pending' });
});

test('자동 검사 정책: 기준이나 기본 브랜치의 .github가 승인값과 다르면 쓰기가 0번이고 까닭을 말한다', async () => {
  const other = WORKFLOW.replace('echo ok', 'echo changed');
  const s = await setup();
  const changed = s.github.commitFiles({ ...BASE_FILES, [WORKFLOW_PATH]: other }, [s.base.sha]);
  s.github.refs.set('heads/main', changed.sha);
  for (const base of [changed, s.base]) {
    const x = await s.ask(bundleOf(base, CHANGES));
    await s.step();
    assert.equal((await s.row(x.job.job_id)).refusal, 'ci_policy', base === changed ? '기준' : '기본 브랜치');
    assert.equal((await s.notices()).at(-1)!.content, PUBLICATION_TEXT.ci);
  }
  assert.deepEqual(s.github.mutations(), []);
  assert.match(String(s.logs.find(l => l.event === 'olive_publication_ci_unapproved')!.fields.fingerprint), /^[0-9a-f]{64}$/, '관리자가 승인값을 정할 때 본다');
});

// ---- 받기와 스위치 ----

test('받기: 꺼져 있으면 예전과 같은 행으로 바로 끝내고, 켜져도 PR이 아닌 후보와 모르는 입력은 열지 않는다', async () => {
  const off = await setup({ publish: false });
  const x = await off.ask(bundleOf(off.base, CHANGES));
  assert.deepEqual(x.status, { state: 'confirmed', result: { outcome: 'not_posted' } });
  const { received_at, settled_at, job_id, request_digest, ...rest } = (await off.db.query<Record<string, unknown>>('SELECT * FROM front_output_jobs WHERE job_id = $1', [x.job.job_id])).rows[0]!;
  assert.deepEqual(rest, { action: 'publication_candidate', input_job_id: null, candidate_digest: null, purpose: null, stop_generation: 0, execution_generation: 3, deadline_at: null, page_count: null,
    next_attempt_at: null, attempts: 0, retry_reason: null, retry_count: 0, state: 'confirmed', outcome: 'not_posted', refusal: 'out_of_scope', publish_repo: null, pr_number: null,
    run_id: null, lease_until: null, pull_started_at: null, head_sha: null });
  assert.deepEqual([await off.step(), await off.notices(), off.github.sent], [false, [], []]);
  const on = await setup();
  assert.deepEqual((await on.offer('e'.repeat(64), null)).status, { state: 'confirmed', result: { outcome: 'not_posted' } });
  assert.deepEqual((await on.offer('e'.repeat(64), randomUUID())).status, { state: 'confirmed', result: { outcome: 'not_posted' } });
  assert.deepEqual((await on.offer('e'.repeat(64), null, 'knowledge_pull_request')).status, { state: 'confirmed', result: { outcome: 'not_posted' } });
});
test('이관 037: 게시 행은 열거나 PR 번호로 확정할 수 있고, 반쯤 채운 행과 번호 없는 posted는 거절한다', async () => {
  const local = await localDatabase();
  opened.push(local);
  const insert = (values: Record<string, unknown>) => {
    const row: Record<string, unknown> = { job_id: randomUUID(), action: 'publication_candidate', request_digest: 'a'.repeat(64), stop_generation: 0, execution_generation: 1, received_at: 1, state: 'open', ...values };
    return local.db.query(`INSERT INTO front_output_jobs(${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
  };
  const addressed = { input_job_id: randomUUID(), candidate_digest: 'b'.repeat(64), next_attempt_at: 1, deadline_at: 2 };
  const posted = { state: 'confirmed', outcome: 'posted', settled_at: 2 };
  await insert(addressed);
  await insert({ ...addressed, ...posted, publish_repo: 1, pr_number: 7 });
  const started = { publish_repo: 1, pull_started_at: 3, head_sha: 'c'.repeat(40) };
  await insert({ ...addressed, ...started, lease_until: 9, run_id: randomUUID() });
  await insert({ state: 'confirmed', outcome: 'not_posted', refusal: 'out_of_scope', settled_at: 1 });
  for (const bad of [{}, { ...addressed, deadline_at: null }, { ...addressed, candidate_digest: null }, { ...addressed, page_count: 1 }, { ...addressed, pr_number: 7, publish_repo: 1 }, { ...addressed, purpose: 'answer' },
    { ...addressed, ...posted }, { ...addressed, ...posted, pr_number: 7 }, { ...addressed, ...posted, outcome: 'not_posted', pr_number: 7, publish_repo: 1 }, { ...addressed, action: 'progress_update' },
    { ...addressed, ...started, head_sha: null }, { ...addressed, ...started, publish_repo: null }, { ...addressed, ...started, head_sha: 'c' }, { ...addressed, run_id: 'fixture' }, { ...addressed, ...posted, publish_repo: 1, pr_number: 7, lease_until: 9 },
    { ...addressed, action: 'reply_candidate', deadline_at: null, purpose: 'answer', lease_until: 9 }, { state: 'confirmed', outcome: 'not_posted', refusal: 'out_of_scope', settled_at: 1, run_id: randomUUID() }]) {
    await assert.rejects(insert(bad), /check constraint/, JSON.stringify(bad));
  }
});
test('이관 037의 잠금: 읽기까지 막는 트랜잭션은 행을 검증하지 않고, 검증하는 트랜잭션은 읽기와 쓰기를 막지 않는다', async () => {
  const { pg } = await localDatabase();
  opened.push({ pg });
  const [first, second, rest] = readFileSync(new URL('../../migrations/037_front_publications.sql', import.meta.url), 'utf8').split(/^COMMIT;$/m);
  assert.equal(rest!.trim(), '');
  const added = async () => (await pg.query<{ v: boolean }>("SELECT convalidated AS v FROM pg_constraint WHERE conname IN ('front_output_jobs_outcomes','front_output_jobs_openable','front_output_jobs_addressed','front_output_jobs_publication')")).rows.map(r => r.v);
  await pg.exec(first!);
  assert.deepEqual(await added(), [false, false, false, false]);
  await pg.exec('COMMIT');
  await pg.exec(second!);
  const held = (await pg.query<{ mode: string }>("SELECT mode FROM pg_locks WHERE relation = 'front_output_jobs'::regclass AND granted")).rows.map(r => r.mode);
  assert.ok(held.includes('ShareUpdateExclusiveLock') && !held.some(mode => ['AccessExclusiveLock', 'ExclusiveLock', 'ShareRowExclusiveLock', 'ShareLock'].includes(mode)), held.join());
  await pg.exec('COMMIT');
  assert.deepEqual(await added(), [true, true, true, true]);
});
test('설정: 링크가 꺼지면 읽지 않고, 기본은 꺼짐이며, 쓰기 App 없이 켜거나 다른 값이면 기동을 거절한다', () => {
  const pem = (key: ReturnType<typeof generateKeyPairSync>['privateKey']) => (key as unknown as { export(o: object): string }).export({ type: 'pkcs8', format: 'pem' });
  const env = { DATABASE_URL: 'postgresql://u:p@db/x', DISCORD_BOT_TOKEN: 't', GRAFANA_READER_TOKEN: 't', HEALTHCHECKS_PING_URL: 'https://hc.example/x', GITHUB_REVIEW_WEBHOOK_SECRET: 'fixture-webhook-secret',
    WORKER_URL: 'http://worker:8080/', GRAFANA_URL: 'http://grafana/', KUBERNETES_API_URL: 'https://k8s/', WORKER_CONTROL_PRIVATE_KEY: pem(generateKeyPairSync('ed25519').privateKey as never),
    RUNTIME_POLICIES: JSON.stringify({ revision: 'r1', owner: '100000000000000001', guild: '100000000000000002', conversationChannel: '100000000000000003', notificationChannel: '100000000000000004', dmEnabled: false, services: ['homelab-bot'] }) };
  const linked = { OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm', OLIVE_LINK_SUPERVISOR_HOST: 'supervisor.olive-system.svc', OLIVE_LINK_SUPERVISOR_PORT: '8443', OLIVE_LINK_SUPERVISOR_NAMESPACE: 'olive-system',
    OLIVE_LINK_SUPERVISOR_DNS_NAME: 'supervisor.olive-system.svc', OLIVE_LINK_FRONT_DOOR_NAMESPACE: 'homelab-bot', OLIVE_LINK_POLICY_REVISION: 'policy-7', OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt',
    OLIVE_LINK_TLS_KEY_FILE: '/t/key', OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' };
  const writer = { CHANGE_PR_ENABLED: 'true', GITHUB_WRITER_APP_ID: '12345', GITHUB_WRITER_APP_PRIVATE_KEY: pem(FAKE_APP_KEY as never) };
  const load = (extra: Record<string, string>) => loadPublisherConfig({ ...env, ...extra }, Date.now()).frontPublication;
  assert.equal(load({ FRONT_PUBLICATION: 'yes' }), undefined);
  assert.equal(load({ ...linked, ...writer }), undefined);
  assert.equal(load({ ...linked, ...writer, FRONT_PUBLICATION: 'off' }), undefined);
  assert.equal(load({ ...linked, ...writer, FRONT_PUBLICATION: 'on' }), true);
  const problem = (extra: Record<string, string>, text: RegExp) => assert.throws(() => load({ ...linked, ...extra }), (error: unknown) => error instanceof ConfigError && error.problems.some(item => text.test(item)));
  problem({ ...writer, FRONT_PUBLICATION: 'true' }, /^FRONT_PUBLICATION\(invalid\)$/);
  problem({ FRONT_PUBLICATION: 'on' }, /^FRONT_PUBLICATION\(on requires/);
  problem({ CHANGE_PR_ENABLED: 'true', FRONT_PUBLICATION: 'on' }, /^FRONT_PUBLICATION\(on requires/);
  // 게시기는 스위치가 켜졌을 때만 만든다. 꺼진 봇에는 게시 루프도 GitHub 쓰기 객체도 더 생기지 않는다.
  const main = readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');
  assert.equal(main.match(/new FrontPublisher\(/g)?.length, 1);
  assert.match(main, /const writerApp = config\.frontPublication \? /);
  assert.match(main, /publish: config\.frontPublication === true/);
});

// ---- 실제 PostgreSQL(HOMELAB_TEST_PG_SOCKET, 유닉스 소켓). 없으면 건너뛴다. PGlite는 연결이 하나라 잠금을 기다리는 순서를 보지 못한다.
const PG_SOCKET = process.env.HOMELAB_TEST_PG_SOCKET;
test('실제 PostgreSQL: PR 요청의 허가가 입력을 잠근 동안 온 취소는 시작이 커밋될 때까지 기다린다', { skip: PG_SOCKET ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)' }, async () => {
  const pg = (await import('pg')).default;
  const { Postgres, migrate } = await import('../src/database.js');
  const admin = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: 'postgres', max: 1 });
  const name = `front_publication_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  let pool: import('pg').Pool | undefined;
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    pool = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: name, max: 4 });
    pool.on('error', () => {});
    const real = new Postgres(pool);
    await migrate(real);
    let cancel: Promise<boolean> | undefined;
    const seen: string[] = [];
    const database: Database = { query: (sql, params) => real.query(sql, params), transaction: (fn, deadline) => real.transaction(tx => fn({ ...tx, transaction: tx.transaction, query: async (sql, params) => {
      const result = await tx.query(sql, params);
      if (/^LOCK TABLE front_stop_ledger/.test(sql) && branches(s.github).length && !cancel) {
        cancel = insertCancel(real, { inputJobId: x.input.jobId, messageId: String(messages++) }, s.clock.t).then(made => { seen.push('cancel'); return made; });
        await new Promise(resolve => setTimeout(resolve, 200));
        seen.push('permit');
      }
      return result as never;
    } } as Database), deadline) };
    const s: Setup = await setup({ database });
    const x = await s.ask(bundleOf(s.base, CHANGES));
    await s.step();
    await cancel;
    assert.deepEqual(seen, ['permit', 'cancel']);
    assert.deepEqual([(await s.row(x.job.job_id)).outcome, s.github.pulls.length], ['posted', 1]);
  } finally {
    await pool?.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
    await admin.end();
  }
});
