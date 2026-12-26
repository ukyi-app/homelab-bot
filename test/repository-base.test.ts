import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Policy } from '../src/policy.js';
import { BASE_RESPONSE_LIMIT_BYTES, repositoryBaseReader } from '../src/repository-base.js';
import type { RepositoryBasePorts } from '../src/repository-base.js';

// 저장소와 커밋은 꾸며 낸 값이다. 응답의 모양은 docs.github.com의 "Get a repository"와 "Get a branch" 예시를 따른다.
const NAME = 'example-org/example-app';
const COMMIT = '1a'.repeat(20);
const TREE = '2b'.repeat(20);
const REPOSITORY = { id: 4242, node_id: 'R_x', name: 'example-app', full_name: NAME, private: false, default_branch: 'main', url: `https://api.github.com/repos/${NAME}` };
const branchOf = (name: string) => ({ name, commit: { sha: COMMIT, node_id: 'C_x', commit: { message: '꾸며 낸 커밋', tree: { sha: TREE, url: 'https://api.github.com/x' }, url: 'https://api.github.com/x' }, parents: [] }, protected: true });
const json = (value: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(value), init);

interface Call { url: string; init: RequestInit }
function setup(over: Partial<RepositoryBasePorts> & { answer?: (path: string) => Response | Promise<Response>; baseBranches?: string[] } = {}) {
  const calls: Call[] = [];
  const logs: Record<string, unknown>[] = [];
  const answer = over.answer ?? (path => json(path.includes('/branches/') ? branchOf('main') : REPOSITORY));
  const policy = { change: { repositories: [{ repoId: 4242, fullName: NAME, baseBranches: over.baseBranches ?? ['release', 'main'] }] } } as unknown as Policy;
  const read = repositoryBaseReader({
    enabled: () => true, policy: async () => policy, log: (event, fields = {}) => { logs.push({ event, ...fields }); },
    send: (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return answer(new URL(url).pathname);
    }) as typeof fetch, ...over });
  return { read, calls, logs, paths: () => calls.map(call => new URL(call.url).pathname) };
}
const failed = { state: 'unavailable', reason: 'read_failed' };
const refused = { state: 'unavailable', reason: 'repository_not_allowed' };

test('기준: 정책에 있는 저장소의 기본 브랜치 끝 커밋과 그 트리를 한 응답에서 얻는다. 자격을 싣지 않고 리다이렉트를 따르지 않는다', async () => {
  const h = setup();
  assert.deepEqual(await h.read(NAME), { state: 'pinned', repository_id: 4242, commit: COMMIT, tree: TREE });
  assert.deepEqual(h.calls.map(call => call.url), [`https://api.github.com/repos/${NAME}`, `https://api.github.com/repos/${NAME}/branches/main`]);
  for (const { init } of h.calls) {
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'manual');
    assert.equal(new Headers(init.headers).has('authorization'), false);
    assert.ok(init.signal);
  }
  assert.deepEqual(h.logs, [{ event: 'olive_link_base', result: 'pinned' }]);
});

test('정책: 목록에 없는 저장소는 GitHub에 묻지 않고 거절한다. 대소문자가 다른 이름도 목록에 없다', async () => {
  const h = setup();
  for (const name of ['example-org/example-web', NAME.toUpperCase(), 'example-org/example-ap']) assert.deepEqual(await h.read(name), refused, name);
  const none = setup({ policy: async () => ({}) as unknown as Policy });
  assert.deepEqual(await none.read(NAME), refused);
  assert.deepEqual([h.calls.length, none.calls.length], [0, 0]);
});

test('막는 저장소: 정책에 있어도 이름이나 번호 하나만 맞으면 묻지 않고, 답과 기록이 정책에 없는 저장소와 같다', async () => {
  const unlisted = setup();
  const answer = await unlisted.read('example-org/example-web');
  for (const [fullName, repoId] of [['ukyi-app/olive', 4242], ['Ukyi-App/Olive', 4242], ['example-org/renamed', 1461465326]] as const) {
    const h = setup({ policy: async () => ({ change: { repositories: [{ repoId, fullName, baseBranches: ['main'] }] } }) as unknown as Policy,
      answer: path => json(path.includes('/branches/') ? branchOf('main') : { ...REPOSITORY, id: repoId, full_name: fullName }) });
    assert.deepEqual(await h.read(fullName), answer, fullName);
    assert.deepEqual([h.calls, h.logs], [[], unlisted.logs], fullName);
  }
});

test('기능 꺼짐: 정책과 GitHub를 보지 않고 not_configured다. 켜졌는지는 물을 때마다 본다', async () => {
  let on = false;
  const h = setup({ enabled: () => on });
  assert.deepEqual(await h.read(NAME), { state: 'unavailable', reason: 'not_configured' });
  assert.equal(h.calls.length, 0);
  on = true;
  assert.equal((await h.read(NAME)).state, 'pinned');
});

test('기본 브랜치가 정책의 대상 브랜치에 없으면 거절하고 그 브랜치를 읽지 않는다. 빗금이 든 이름은 한 마디로 읽는다', async () => {
  const h = setup({ baseBranches: ['release'] });
  assert.deepEqual(await h.read(NAME), refused);
  assert.equal(h.calls.length, 1);
  const slashed = setup({ baseBranches: ['team/next'], answer: path => json(path.includes('/branches/') ? branchOf('team/next') : { ...REPOSITORY, default_branch: 'team/next' }) });
  assert.equal((await slashed.read(NAME)).state, 'pinned');
  assert.equal(slashed.paths()[1], `/repos/${NAME}/branches/team%2Fnext`);
});

test('응답의 저장소가 정책과 다르면 read_failed다: 숫자 ID, 이름', async () => {
  for (const other of [{ id: 4243 }, { full_name: 'example-org/renamed' }]) {
    const h = setup({ answer: path => json(path.includes('/branches/') ? branchOf('main') : { ...REPOSITORY, ...other }) });
    assert.deepEqual(await h.read(NAME), failed, JSON.stringify(other));
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.logs, [{ event: 'olive_link_base', result: 'read_failed', code: 'repository_mismatch' }]);
  }
});

test('GitHub의 오류·한도·리다이렉트와 규칙과 다른 응답은 모두 read_failed이고, 응답의 글은 답과 기록에 없다', async () => {
  const secret = 'https://example.invalid/leak';
  const good = (path: string) => json(path.includes('/branches/') ? branchOf('main') : REPOSITORY);
  const branch = branchOf('main');
  const bad: [string, () => Response | Promise<Response>][] = [
    ...[301, 302, 403, 404, 429, 500].map(status => [`http ${status}`, () => new Response(secret, { status, headers: { location: secret } })] as [string, () => Response]),
    ['204', () => new Response(null, { status: 204 })],
    ['301인데 본문은 바른 값', () => json({ ...REPOSITORY, ...branch }, { status: 301 })],
    ['JSON 아님', () => new Response(`<html>${secret}`)],
    ['빈 객체', () => json({})],
    ['끊김', () => Promise.reject(new TypeError(secret))],
    ['크기 초과', () => json({ ...REPOSITORY, ...branch, pad: 'x'.repeat(BASE_RESPONSE_LIMIT_BYTES) })],
  ];
  for (const at of ['repository', 'branch']) {
    for (const [name, answer] of bad) {
      const h = setup({ answer: path => (path.includes('/branches/') === (at === 'branch') ? answer() : good(path)) });
      assert.deepEqual(await h.read(NAME), failed, `${at} ${name}`);
      assert.equal(h.calls.length, at === 'branch' ? 2 : 1, `${at} ${name}`);
      assert.equal(JSON.stringify(h.logs).includes('example'), false, `${at} ${name}`);
    }
  }
  for (const wrong of [branchOf('other'), { ...branch, commit: { ...branch.commit, sha: COMMIT.slice(0, 7) } }, { ...branch, commit: { ...branch.commit, commit: {} } }]) {
    const h = setup({ answer: path => json(path.includes('/branches/') ? wrong : REPOSITORY) });
    assert.deepEqual(await h.read(NAME), failed);
  }
});

test('멈춤: 시한이 지나거나 종료 신호가 오면 기다리던 읽기를 끊고 read_failed다. 정책을 읽지 못하면 답을 지어내지 않고 던진다', async () => {
  // 끊기 전에는 영영 답하지 않는다. AbortSignal.timeout의 타이머는 프로세스를 붙들지 않으므로 응답 대기가 대신 붙든다.
  let given: AbortSignal | undefined;
  const hang = ((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    given = init.signal!;
    const alive = setInterval(() => {}, 1000);
    init.signal!.addEventListener('abort', () => { clearInterval(alive); reject(init.signal!.reason as Error); });
  })) as typeof fetch;
  assert.deepEqual(await setup({ send: hang, timeoutMs: 20 }).read(NAME), failed);
  const stop = new AbortController();
  const h = setup({ shutdown: stop.signal, send: hang });
  const waiting = h.read(NAME);
  await new Promise(resolve => { setImmediate(resolve); });
  stop.abort();
  assert.equal(given!.aborted, true);
  assert.deepEqual(await waiting, failed);
  const unreadable = setup({ policy: async () => { throw new Error('policy_unavailable'); } });
  await assert.rejects(unreadable.read(NAME), /policy_unavailable/);
  assert.equal(unreadable.calls.length, 0);
});

test('정적: 읽는 쪽을 만드는 곳은 조립 하나이고, 변경 기능과 같은 조건으로 켜진다', () => {
  const src = fileURLToPath(new URL('../../src/', import.meta.url));
  const importers = readdirSync(src).filter(name => name.endsWith('.ts') && readFileSync(src + name, 'utf8').includes("from './repository-base.js'")).sort();
  assert.deepEqual(importers, ['main.ts', 'olive-link.ts']);
  assert.match(readFileSync(`${src}olive-link.ts`, 'utf8'), /import type \{ RepositoryBaseReader \} from '\.\/repository-base\.js'/);
  assert.match(readFileSync(`${src}main.ts`, 'utf8'), /bases: repositoryBaseReader\(\{ enabled: \(\) => change !== undefined, policy: \(\) => gate\.current\(\)/);
});
