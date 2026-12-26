import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isWriteBlocked } from '../src/blocked-repositories.js';
import { gitBlobSha } from '../src/change-contracts.js';
import type { ChangeKey, ChangeTarget } from '../src/change-contracts.js';
import { PublicReceipts } from '../src/change-publication.js';
import { changeRepositoryPolicies } from '../src/change-runtime.js';
import { createGitHubWriter, policyWriterRepositories, writerRouteAllowed } from '../src/github-writer.js';
import type { GitHubWriterIO } from '../src/github-writer.js';
import type { PublicScan } from '../src/outbound.js';
import type { PolicyGate } from '../src/policy.js';
import { FAKE_APP_KEY, FakeGitHub, REPO, repositoryPolicy } from './change-github-fake.js';

// 봇이 쓰지 않는 저장소 넷과 GitHub 저장소 ID다. 구현의 표를 가져다 쓰면 줄이 빠지거나 ID가 틀려도 함께 바뀌므로 여기 따로 적는다.
// 네트워크 대신 가짜 GitHub만 부르고, 나간 요청 수를 센다.
const BLOCKED_IDS = { 'ukyi-app/homelab-bot': 1424026326, 'ukyi-app/olive': 1461465326, 'ukyi-app/homelab-app-template': 1265300299, 'ukyi-app/homelab-bot-ops': 1424026433 };
const BLOCKED = Object.keys(BLOCKED_IDS);
const targetOf = (repoId: number): ChangeTarget => ({ key: { changeId: '0123456789abcdef0123456789abcdef', generation: 3 }, repoId });
const BRANCH = `bot/change/c${'0123456789ab'.repeat(2)}`;
const sha = (seed: string) => seed.repeat(40);
const CONTENT = Buffer.from('export {};\n');
const FILE = { path: 'src/a.ts', content: CONTENT, blobSha: gitBlobSha(CONTENT) };
const ENTRY = { path: 'src/a.ts', mode: '100644' as const, blobSha: FILE.blobSha };
const IDENTITY = { name: 'fixture-writer[bot]', email: 'fixture-writer[bot]@users.noreply.github.com', date: '2026-01-02T03:04:05Z' };
// 공개 검사와 브랜치 소유는 통과시킨다. 거절이 저장소 때문임을 보려는 것이다.
class OpenReceipts extends PublicReceipts {
  override scanFor(): PublicScan { return () => null; }
  override branchOf(_key: ChangeKey): string | undefined { return BRANCH; }
}
function setup(fullName: string, id = REPO.id) {
  const github = new FakeGitHub();
  github.repoFullName = fullName;
  const io = createGitHubWriter({ app: { appId: '12345', privateKey: FAKE_APP_KEY }, receipts: new OpenReceipts(), repositories: async () => ({ ...REPO, id, fullName, baseBranches: ['main'] }),
    authorizeWrite: async () => {}, send: github.send, now: () => github.clock });
  return { github, io };
}
const WRITES: Record<string, (io: GitHubWriterIO, target?: ChangeTarget) => Promise<{ kind: string; code?: string }>> = {
  'blob': ({ writer }, target = targetOf(REPO.id)) => writer.createBlobs({ target, files: [FILE] }),
  'tree': ({ writer }, target = targetOf(REPO.id)) => writer.createTree({ target, baseTree: sha('a'), entries: [ENTRY] }),
  '커밋': ({ writer }, target = targetOf(REPO.id)) => writer.createCommit({ target, treeSha: sha('a'), parent: sha('b'), metadata: { message: '메시지\n', author: IDENTITY, committer: IDENTITY } }),
  '브랜치': ({ writer }, target = targetOf(REPO.id)) => writer.createRef({ target, branch: BRANCH, sha: sha('a') }),
  '브랜치 갱신': ({ writer }, target = targetOf(REPO.id)) => writer.fastForwardBranch({ target, branch: BRANCH, expectedHead: sha('a'), sha: sha('b') }),
  'PR': ({ writer }, target = targetOf(REPO.id)) => writer.createPull({ target, branch: BRANCH, baseBranch: 'main', title: 't', body: 'b', draft: true }),
};
// 쓰기에 딸린 읽기다. PR 토큰(쓰기 권한 포함)을 받는 것과 자격 없는 것이 모두 있다.
const READS: Record<string, (io: GitHubWriterIO, target?: ChangeTarget) => Promise<unknown>> = {
  '브랜치 읽기': ({ writer }, target = targetOf(REPO.id)) => writer.readBranchHead({ target, branch: 'main' }),
  'PR 찾기': ({ writer }, target = targetOf(REPO.id)) => writer.findPulls({ target, headBranch: BRANCH, baseBranch: 'main' }),
  '선행 읽기': ({ preflight }, target = targetOf(REPO.id)) => preflight.readBranchHead({ target, branch: 'main' }),
};

for (const blocked of BLOCKED) {
  test(`막는 저장소 ${blocked}: 정책이 허용해도 HTTP 0번, 토큰 발급 0번이다`, async () => {
    for (const fullName of [blocked, blocked.toUpperCase(), `${blocked}.git`, `${blocked}.GIT`, `${blocked}.`, ` ${blocked} `]) {
      for (const [name, run] of Object.entries(WRITES)) {
        const { github, io } = setup(fullName);
        assert.deepEqual(await run(io), { kind: 'not_sent', code: 'repository_denied' }, `${fullName} ${name}`);
        assert.deepEqual([github.sent.length, github.tokenPosts], [0, 0], `${fullName} ${name}`);
      }
      for (const [name, run] of Object.entries(READS)) {
        const { github, io } = setup(fullName);
        await assert.rejects(run(io), { message: 'repository_denied' }, `${fullName} ${name}`);
        assert.equal(github.sent.length, 0, `${fullName} ${name}`);
      }
    }
  });
}

for (const [blocked, id] of Object.entries(BLOCKED_IDS)) {
  test(`막는 저장소 ${blocked}의 ID ${id}: 이름이 바뀌어도 HTTP 0번, 토큰 발급 0번이다`, async () => {
    for (const [name, run] of Object.entries(WRITES)) {
      const { github, io } = setup('ukyi-app/renamed', id);
      assert.deepEqual(await run(io, targetOf(id)), { kind: 'not_sent', code: 'repository_denied' }, name);
      assert.equal(github.sent.length, 0, name);
    }
    for (const [name, run] of Object.entries(READS)) {
      const { github, io } = setup('ukyi-app/renamed', id);
      await assert.rejects(run(io, targetOf(id)), { message: 'repository_denied' }, name);
      assert.equal(github.sent.length, 0, name);
    }
  });
}

test('토큰 응답의 이름과 ID 짝이 정책과 다르면 그 토큰으로 아무것도 보내지 않는다', async () => {
  const smoke = { id: REPO.id, full_name: 'ukyi-app/homelab-smoke' };
  for (const repository of [{ ...smoke, id: BLOCKED_IDS['ukyi-app/olive'] }, { ...smoke, full_name: 'ukyi-app/olive' }]) {
    for (const [name, run] of Object.entries(WRITES)) {
      const { github, io } = setup(smoke.full_name);
      github.tokenOverride = body => new Response(JSON.stringify({ token: 'ghs_fixture', expires_at: new Date(github.clock + 3_600_000).toISOString(),
        permissions: body.permissions, repositories: [repository] }), { status: 201 });
      assert.deepEqual(await run(io), { kind: 'not_sent', code: 'token_repository_mismatch' }, name);
      assert.deepEqual(github.sent.filter(item => !item.path.endsWith('/access_tokens')), [], name);
    }
  }
});

test('막지 않는 저장소는 같은 호출이 GitHub에 닿는다', async () => {
  for (const [name, run] of Object.entries({ ...WRITES, ...READS })) {
    const { github, io } = setup('ukyi-app/homelab-smoke');
    await run(io);
    assert.ok(github.sent.length > 0, name);
  }
});

test('이름 대조: 표기만 다른 이름은 막고 이웃 이름은 막지 않는다', () => {
  for (const name of BLOCKED) for (const same of [name, name.toUpperCase(), `${name}.git`, `${name}.git.`, `${name}..`, `${name} `, ` ${name}`, name.replace('/', ' / '), name.replace('o', 'ｏ')]) assert.equal(isWriteBlocked(same, null), true, same);
  for (const name of ['ukyi-app/homelab', 'ukyi-app/homelab-smoke', 'ukyi-app/olive-notes', 'ukyi-app/homelab-bot-ops2', 'ukyi-app/.github', 'someone/olive']) for (const id of [null, REPO.id]) assert.equal(isWriteBlocked(name, id), false, name);
});

test('이름이 바뀐 저장소: 옛 이름으로 적힌 정책은 토큰 응답의 지금 이름과 달라 쓰기가 나가지 않는다', async () => {
  const { github, io } = setup('ukyi-app/old-name');
  github.repoFullName = 'ukyi-app/olive';
  for (const run of Object.values(WRITES)) assert.equal((await run(io)).kind, 'not_sent');
  assert.equal(github.sent.filter(item => !item.path.endsWith('/access_tokens')).length, 0);
});

test('숫자 ID로 저장소를 부르는 경로는 writer의 허용 표에 없다', () => {
  for (const path of ['/repositories/4242/git/blobs', '/repositories/4242/git/refs', '/repositories/4242/pulls', '/repositories/4242/issues/1/comments']) assert.equal(writerRouteAllowed('POST', path), false, path);
});

// 변경 흐름은 저장소를 숫자 ID로도 받는다. 그 ID가 막는 저장소의 정책이면 정책이 없는 것과 같다.
test('변경 저장소 정책: 막는 저장소는 숫자 ID로 물어도 정책이 없고 writer도 거절한다', async () => {
  const gate = (fullName: string, repoId = REPO.id) => ({ current: async () => ({ revision: 'fixture-v1', change: { repositories: [repositoryPolicy({ fullName, repoId })] } }) }) as unknown as PolicyGate;
  for (const fullName of [...BLOCKED, 'ukyi-app/Homelab-Bot']) {
    const policies = changeRepositoryPolicies(gate(fullName));
    assert.equal(await policies(REPO.id), null, fullName);
    await assert.rejects(policyWriterRepositories(policies)(REPO.id), fullName);
  }
  for (const id of Object.values(BLOCKED_IDS)) {
    const policies = changeRepositoryPolicies(gate('ukyi-app/renamed', id));
    assert.equal(await policies(id), null, String(id));
  }
  assert.equal((await changeRepositoryPolicies(gate('ukyi-app/homelab-smoke'))(REPO.id))?.fullName, 'ukyi-app/homelab-smoke');
});
