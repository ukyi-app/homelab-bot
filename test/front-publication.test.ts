import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PGlite } from '@electric-sql/pglite';
import { canonicalJson, gitBlobSha } from '../src/change-contracts.js';
import { gitTreeSha, isProtectedPath } from '../src/change-policy.js';
import type { BaseLeaf, ChangeRepositoryPolicy } from '../src/change-policy.js';
import { ConfigError, loadPublisherConfig } from '../src/config.js';
import type { Scope } from '../src/contracts.js';
import type { Database } from '../src/database.js';
import { inputByMessage, insertCancel, insertInput, raiseExecutionGeneration, settleJob } from '../src/front-input-jobs.js';
import { applyBundle, BundleRejected, readBundle } from '../src/front-publication-bundle.js';
import { FrontPublisher, PUBLICATION_REFUSALS, PUBLICATION_TEXT, publicationBranch } from '../src/front-publication.js';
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
async function setup(options: { policy?: Partial<ChangeRepositoryPolicy>; publish?: boolean; approved?: PublisherPorts['approved'] } = {}) {
  const local = await localDatabase();
  opened.push(local);
  const { db } = local;
  await raiseExecutionGeneration(db, 3, NOW);
  const clock = { t: NOW + 1_000 };
  const github = new FakeGitHub();
  const base = github.commitFiles({ 'README.md': '# 읽어보기\n', 'AGENTS.md': '# 지침\n', 'src/a.ts': 'export const a = 1;\n', 'docs/old.md': '옛 글\n', 'tool.sh': 'x\n' });
  github.refs.set('heads/main', base.sha);
  const contents = new Map<string, Buffer>();
  const link = { up: true, silent: false };
  const channel: ReplyChannel = { id: 1, open: () => link.up, execution: () => ({ known: false }), fetch: async (digest, offset): Promise<CandidateFetchOutcome> => {
    if (link.silent) return { answered: false, cause: 'timeout' };
    const bytes = contents.get(digest);
    const piece = bytes ? { state: 'chunk' as const, total: bytes.length, chunk_b64url: bytes.subarray(offset, offset + CANDIDATE_CHUNK_MAX_BYTES).toString('base64url') } : { state: 'unavailable' as const };
    return { answered: true, reply: { in_reply_to: randomUUID(), candidate_digest: digest, offset, piece } };
  } };
  const policy = { revision: 'fixture-v1', confirmedAt: NOW, owner: OWNER, guild: 'fixture-guild', conversationChannel: 'fixture-chat', notificationChannel: 'fixture-notifications', dmEnabled: false,
    services: [], change: { repositories: [repositoryPolicy(options.policy)] } } as unknown as Policy;
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const log = (event: string, fields: Record<string, unknown> = {}) => { logs.push({ event, fields }); };
  const now = () => { github.clock = clock.t; return clock.t; };
  const store = new Store(db, now);
  const ledger = new FrontReplies({ db, now, log, publish: options.publish ?? true });
  // 부를 때마다 새로 만들어 재시작 뒤처럼 메모리가 비어 있게 한다.
  const hook: { before?: (method: string, path: string) => Promise<void> } = {};
  const send: typeof fetch = async (input, init) => { await hook.before?.(init?.method ?? 'GET', new URL(String(input)).pathname); return github.send(input, init); };
  const step = () => new FrontPublisher({ db, link: { replyChannel: () => link.up ? channel : null }, gate: PolicyGate.fixed(policy, db, now), store, app: { appId: '12345', privateKey: FAKE_APP_KEY }, now, log, send,
    approved: options.approved, repositories: new Map([[REPO.id, REPO.fullName]]) }).step();
  const ask = async (bytes: Buffer, scope: Scope = THREAD, claimed = sha256(bytes)) => {
    contents.set(claimed, bytes);
    const messageId = String(messages++);
    await insertInput(db, { messageId, scope, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: clock.t, stopGeneration: 0 }, clock.t);
    const input = (await inputByMessage(db, messageId))!;
    await settleJob(db, 'front_input_jobs', input.jobId, 'queued', clock.t);
    return { input, ...await offer(claimed, input.jobId) };
  };
  const offer = async (digest: string, inputJobId: string | null, kind = 'pull_request') => {
    const body = { job_id: randomUUID(), kind, candidate_digest: digest, run_id: null, input_job_id: inputJobId, stop_generation: 0, execution_generation: 3 };
    const job = { job_id: body.job_id, action: 'publication_candidate', request_digest: digestOf(body) };
    return { digest, job, status: await ledger.receive(job, body) };
  };
  const row = async (jobId: string) => (await db.query<Record<string, unknown>>('SELECT state, outcome, refusal, retry_reason, pr_number, publish_repo::text AS repo, attempts FROM front_output_jobs WHERE job_id = $1', [jobId])).rows[0]!;
  const notices = async () => (await db.query<{ payload: { content: string; channel: string; replyTo: string } }>("SELECT payload FROM outbox WHERE idempotency_key LIKE 'front-publication:%' ORDER BY created_at, id")).rows.map(r => r.payload);
  return { db, clock, github, base, contents, link, logs, store, ledger, hook, step, ask, offer, row, notices };
}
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
  assert.deepEqual(s.github.leaves(commit.tree).map(leaf => leaf.path).sort(), ['AGENTS.md', 'README.md', 'src/a.ts', 'src/new.ts', 'tool.sh']);
  assert.ok(pull!.body!.endsWith('병합은 사람이 합니다.'));
  assert.ok(pull!.body!.includes(x.digest.slice(0, 12)));
  assert.doesNotMatch(pull!.body!, /@someone|#12/, '사람을 부르거나 이슈를 닫지 않는다');
  assert.deepEqual(s.github.mutations().map(item => item.path.split('/').at(-1)), ['blobs', 'blobs', 'trees', 'commits', 'refs', 'pulls']);
  assert.deepEqual((await s.notices()).map(n => [n.content, n.channel, n.replyTo]), [[`${PUBLICATION_TEXT.posted}\nhttps://github.com/${REPO.fullName}/pull/${pull!.number}`, THREAD.channel, x.input.messageId]]);
  assert.equal(await s.step(), false);
});

test('거절: 하나라도 다르면 GitHub 쓰기가 0번이고 까닭을 스레드에 말한다', async () => {
  type S = Awaited<ReturnType<typeof setup>>;
  const cases: [string, PublicationRefusal, (s: S) => Buffer | Promise<Buffer>, Parameters<typeof setup>[0]?][] = [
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
test('승인 자리: 참을 돌려줘도 writer가 보호 경로를 다시 막아 아무것도 올라가지 않는다', async () => {
  const seen: unknown[] = [];
  const s = await setup({ approved: async candidate => { seen.push(candidate.paths); return true; } });
  const x = await s.ask(bundleOf(s.base, [{ path: 'AGENTS.md', content: '새 지침\n' }, { path: 'src/a.ts', content: 'x\n' }]));
  await s.step();
  assert.deepEqual(seen, [['AGENTS.md']]);
  assert.equal((await s.row(x.job.job_id)).refusal, 'github_rejected');
  assert.deepEqual(s.github.mutations(), []);
});

test('이어 가기: 어느 요청이 잠깐 실패하거나 응답을 잃어도 열린 채 다시 하고, 브랜치와 PR은 하나다', async () => {
  const places = [/GET .*\/compare\//, /GET .*\/git\/trees\//, /POST .*access_tokens/, /POST .*\/git\/blobs/, /POST .*\/git\/trees/, /POST .*\/git\/commits/, /POST .*\/git\/refs/, /POST .*\/pulls/, /GET .*\/pulls/];
  const modes: FaultMode[] = [{ status: 502 }, { status: 429, headers: { 'retry-after': '30' } }, 'rate_limited', 'lose_response', 'reset_before_apply'];
  const s = await setup();
  let round = 0;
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
test('기한: 연결이 없어도 끝내고, 이미 생긴 PR은 있다고, 없는 것은 없다고, 읽지 못하면 모른다고 말한다', async () => {
  const s = await setup();
  s.link.silent = true;
  const waiting = await s.ask(bundleOf(s.base, CHANGES));
  await s.step();
  assert.equal((await s.row(waiting.job.job_id)).retry_reason, 'fetch_unknown');
  s.link.up = false;
  s.clock.t += PUBLICATION_WINDOW_MS;
  await s.step();
  assert.equal((await s.row(waiting.job.job_id)).refusal, 'expired');
  s.link.silent = false;
  for (const [fault, outcome] of [[undefined, null], [{ status: 502 }, 'unresolved']] as const) {
    s.link.up = true;
    const x = await s.ask(bundleOf(s.base, [{ path: 'src/a.ts', content: `${outcome}\n` }]), { ...THREAD, channel: `fixture-${outcome}` });
    s.github.fail(/POST .*\/pulls/, 'lose_response');
    s.github.fail(/GET .*\/pulls/, { status: 502 }, 1);
    // 앞의 두 읽기(이 후보의 PR, 스레드의 앞 PR)를 지난 뒤의 되읽기만 실패시킨다.
    s.github.faults.at(-1)!.remaining = 0;
    s.hook.before = async (method, path) => { if (method === 'POST' && path.endsWith('/pulls')) s.github.faults.at(-1)!.remaining = 1; };
    await s.step();
    s.hook.before = undefined;
    assert.equal((await s.row(x.job.job_id)).state, 'open');
    s.link.up = false;
    s.clock.t += PUBLICATION_WINDOW_MS;
    if (fault) s.github.fail(/GET .*\/pulls/, fault);
    await s.step();
    const row = await s.row(x.job.job_id);
    assert.deepEqual([row.outcome, row.refusal], outcome ? ['not_posted', outcome] : ['posted', null]);
  }
});

// ---- 받기와 스위치 ----

test('받기: 꺼져 있으면 예전과 같은 행으로 바로 끝내고, 켜져도 PR이 아닌 후보와 모르는 입력은 열지 않는다', async () => {
  const off = await setup({ publish: false });
  const x = await off.ask(bundleOf(off.base, CHANGES));
  assert.deepEqual(x.status, { state: 'confirmed', result: { outcome: 'not_posted' } });
  const { received_at, settled_at, job_id, request_digest, ...rest } = (await off.db.query<Record<string, unknown>>('SELECT * FROM front_output_jobs WHERE job_id = $1', [x.job.job_id])).rows[0]!;
  assert.deepEqual(rest, { action: 'publication_candidate', input_job_id: null, candidate_digest: null, purpose: null, stop_generation: 0, execution_generation: 3, deadline_at: null, page_count: null,
    next_attempt_at: null, attempts: 0, retry_reason: null, retry_count: 0, state: 'confirmed', outcome: 'not_posted', refusal: 'out_of_scope', publish_repo: null, pr_number: null });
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
  await insert({ state: 'confirmed', outcome: 'not_posted', refusal: 'out_of_scope', settled_at: 1 });
  for (const bad of [{}, { ...addressed, deadline_at: null }, { ...addressed, candidate_digest: null }, { ...addressed, page_count: 1 }, { ...addressed, pr_number: 7, publish_repo: 1 }, { ...addressed, purpose: 'answer' },
    { ...addressed, ...posted }, { ...addressed, ...posted, pr_number: 7 }, { ...addressed, ...posted, outcome: 'not_posted', pr_number: 7, publish_repo: 1 }, { ...addressed, action: 'progress_update' }]) {
    await assert.rejects(insert(bad), /check constraint/, JSON.stringify(bad));
  }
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
