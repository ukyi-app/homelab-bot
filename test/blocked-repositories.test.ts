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

// 봇이 쓰지 않는 저장소 넷이다. 네트워크 대신 가짜 GitHub만 부르고, 나간 요청 수를 센다.
const BLOCKED = ['ukyi-app/homelab-bot', 'ukyi-app/olive', 'ukyi-app/homelab-app-template', 'ukyi-app/homelab-bot-ops'];
const TARGET: ChangeTarget = { key: { changeId: '0123456789abcdef0123456789abcdef', generation: 3 }, repoId: REPO.id };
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
function setup(fullName: string) {
  const github = new FakeGitHub();
  github.repoFullName = fullName;
  const io = createGitHubWriter({ app: { appId: '12345', privateKey: FAKE_APP_KEY }, receipts: new OpenReceipts(), repositories: async () => ({ ...REPO, fullName, baseBranches: ['main'] }),
    authorizeWrite: async () => {}, send: github.send, now: () => github.clock });
  return { github, io };
}
const WRITES: Record<string, (io: GitHubWriterIO) => Promise<{ kind: string; code?: string }>> = {
  'blob': ({ writer }) => writer.createBlobs({ target: TARGET, files: [FILE] }),
  'tree': ({ writer }) => writer.createTree({ target: TARGET, baseTree: sha('a'), entries: [ENTRY] }),
  '커밋': ({ writer }) => writer.createCommit({ target: TARGET, treeSha: sha('a'), parent: sha('b'), metadata: { message: '메시지\n', author: IDENTITY, committer: IDENTITY } }),
  '브랜치': ({ writer }) => writer.createRef({ target: TARGET, branch: BRANCH, sha: sha('a') }),
  '브랜치 갱신': ({ writer }) => writer.fastForwardBranch({ target: TARGET, branch: BRANCH, expectedHead: sha('a'), sha: sha('b') }),
  'PR': ({ writer }) => writer.createPull({ target: TARGET, branch: BRANCH, baseBranch: 'main', title: 't', body: 'b', draft: true }),
};
// 쓰기에 딸린 읽기다. PR 토큰(쓰기 권한 포함)을 받는 것과 자격 없는 것이 모두 있다.
const READS: Record<string, (io: GitHubWriterIO) => Promise<unknown>> = {
  '브랜치 읽기': ({ writer }) => writer.readBranchHead({ target: TARGET, branch: 'main' }),
  'PR 찾기': ({ writer }) => writer.findPulls({ target: TARGET, headBranch: BRANCH, baseBranch: 'main' }),
  '선행 읽기': ({ preflight }) => preflight.readBranchHead({ target: TARGET, branch: 'main' }),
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

test('막지 않는 저장소는 같은 호출이 GitHub에 닿는다', async () => {
  for (const [name, run] of Object.entries({ ...WRITES, ...READS })) {
    const { github, io } = setup('ukyi-app/homelab-smoke');
    await run(io);
    assert.ok(github.sent.length > 0, name);
  }
});

test('이름 대조: 표기만 다른 이름은 막고 이웃 이름은 막지 않는다', () => {
  for (const name of BLOCKED) for (const same of [name, name.toUpperCase(), `${name}.git`, `${name}.git.`, `${name}..`, `${name} `, ` ${name}`, name.replace('/', ' / '), name.replace('o', 'ｏ')]) assert.equal(isWriteBlocked(same), true, same);
  for (const name of ['ukyi-app/homelab', 'ukyi-app/homelab-smoke', 'ukyi-app/olive-notes', 'ukyi-app/homelab-bot-ops2', 'ukyi-app/.github', 'someone/olive']) assert.equal(isWriteBlocked(name), false, name);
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
  const gate = (fullName: string) => ({ current: async () => ({ revision: 'fixture-v1', change: { repositories: [repositoryPolicy({ fullName })] } }) }) as unknown as PolicyGate;
  for (const fullName of [...BLOCKED, 'ukyi-app/Homelab-Bot']) {
    const policies = changeRepositoryPolicies(gate(fullName));
    assert.equal(await policies(REPO.id), null, fullName);
    await assert.rejects(policyWriterRepositories(policies)(REPO.id), fullName);
  }
  assert.equal((await changeRepositoryPolicies(gate('ukyi-app/homelab-smoke'))(REPO.id))?.fullName, 'ukyi-app/homelab-smoke');
});
