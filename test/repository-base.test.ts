import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadPublisherConfig } from '../src/config.js';
import type { Policy } from '../src/policy.js';
import { PUBLIC_RESPONSE_LIMIT_BYTES } from '../src/public-github-read.js';
import { repositoryBaseReader } from '../src/repository-base.js';
import type { RepositoryBasePorts } from '../src/repository-base.js';

// 저장소와 커밋은 꾸며 낸 값이다. 응답의 모양은 docs.github.com의 "Get a repository"와 "Get a branch" 예시를 따른다.
const NAME = 'example-org/example-app';
const COMMIT = '1a'.repeat(20);
const TREE = '2b'.repeat(20);
const REPOSITORY = { id: 4242, node_id: 'R_x', name: 'example-app', full_name: NAME, private: false, default_branch: 'main', url: `https://api.github.com/repos/${NAME}` };
const branchOf = (name: string) => ({ name, commit: { sha: COMMIT, node_id: 'C_x', commit: { message: '꾸며 낸 커밋', tree: { sha: TREE, url: 'https://api.github.com/x' }, url: 'https://api.github.com/x' }, parents: [] }, protected: true });
const json = (value: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(value), init);

interface Call { url: string; init: RequestInit }
// answer의 nth는 이 물음의 몇 번째 읽기인가(1부터). 같은 주소를 두 번 읽으므로 주소만으로는 가를 수 없다.
function setup(over: Partial<RepositoryBasePorts> & { answer?: (path: string, nth: number) => Response | Promise<Response>; baseBranches?: string[] } = {}) {
  const calls: Call[] = [];
  const logs: Record<string, unknown>[] = [];
  const answer = over.answer ?? (path => json(path.includes('/branches/') ? branchOf('main') : REPOSITORY));
  const policy = { change: { repositories: [{ repoId: 4242, fullName: NAME, baseBranches: over.baseBranches ?? ['release', 'main'] }] } } as unknown as Policy;
  const reader = repositoryBaseReader({
    enabled: () => true, policy: async () => policy, log: (event, fields = {}) => { logs.push({ event, ...fields }); },
    send: (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return answer(new URL(url).pathname, calls.length);
    }) as typeof fetch, ...over });
  const read = (repository: string, closed: AbortSignal = new AbortController().signal) => reader(repository, closed);
  return { read, calls, logs, paths: () => calls.map(call => new URL(call.url).pathname) };
}
const failed = { state: 'unavailable', reason: 'read_failed' };
const refused = { state: 'unavailable', reason: 'repository_not_allowed' };
// 끊기 전에는 영영 답하지 않는다. AbortSignal.timeout의 타이머는 프로세스를 붙들지 않으므로 응답 대기가 대신 붙든다.
const hangUntilAborted = (signal: AbortSignal) => new Promise<Response>((_resolve, reject) => {
  const alive = setInterval(() => {}, 1000);
  signal.addEventListener('abort', () => { clearInterval(alive); reject(signal.reason as Error); });
});

test('기준: 정책에 있는 저장소의 기본 브랜치 끝 커밋과 그 트리를 한 응답에서 얻고, 답하기 전에 저장소를 다시 읽는다. 자격을 싣지 않고 리다이렉트를 따르지 않는다', async () => {
  const h = setup();
  assert.deepEqual(await h.read(NAME), { state: 'pinned', repository_id: 4242, commit: COMMIT, tree: TREE });
  assert.deepEqual(h.calls.map(call => call.url), [`https://api.github.com/repos/${NAME}`, `https://api.github.com/repos/${NAME}/branches/main`, `https://api.github.com/repos/${NAME}`]);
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

test('읽는 사이 이름이 다른 저장소로 넘어가면 그 저장소의 커밋을 이 번호로 답하지 않고 read_failed다', async () => {
  const other = { ...branchOf('main'), commit: { ...branchOf('main').commit, sha: 'c'.repeat(40), commit: { tree: { sha: 'd'.repeat(40) } } } };
  // from: 이름이 넘어간 뒤의 첫 읽기. 2는 브랜치부터 남의 것이고, 3은 브랜치까지는 우리 것이다.
  for (const from of [2, 3]) for (const moved of [{ id: 9001 }, { full_name: 'example-org/renamed' }]) {
    const h = setup({ answer: (path, nth) => json(path.includes('/branches/') ? (nth >= from ? other : branchOf('main')) : { ...REPOSITORY, ...(nth >= from ? moved : {}) }) });
    assert.deepEqual(await h.read(NAME), failed, `${from} ${JSON.stringify(moved)}`);
    assert.deepEqual(h.logs, [{ event: 'olive_link_base', result: 'read_failed', code: 'repository_changed' }]);
  }
});

test('읽는 사이 기본 브랜치가 바뀌면 옛 브랜치의 커밋을 답하지 않고 read_failed다. 새 브랜치가 정책에 있어도 같고, 정책 밖이면 다음 물음이 거절된다', async () => {
  for (const next of ['next', 'release']) {
    const h = setup({ answer: (path, nth) => json(path.includes('/branches/') ? branchOf('main') : { ...REPOSITORY, default_branch: nth === 1 ? 'main' : next }) });
    assert.deepEqual(await h.read(NAME), failed, next);
    assert.deepEqual(h.logs, [{ event: 'olive_link_base', result: 'read_failed', code: 'repository_changed' }]);
    if (next === 'next') assert.deepEqual(await h.read(NAME), refused);
  }
});

test('빈 기본 브랜치는 정책 거절이 아니라 규칙과 다른 응답이다(read_failed)', async () => {
  const h = setup({ answer: () => json({ ...REPOSITORY, default_branch: '' }) });
  assert.deepEqual(await h.read(NAME), failed);
  assert.equal(h.calls.length, 1);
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
    ['크기 초과', () => json({ ...REPOSITORY, ...branch, pad: 'x'.repeat(PUBLIC_RESPONSE_LIMIT_BYTES) })],
  ];
  for (const at of [1, 2, 3]) {
    for (const [name, answer] of bad) {
      const h = setup({ answer: (path, nth) => (nth === at ? answer() : good(path)) });
      assert.deepEqual(await h.read(NAME), failed, `${at} ${name}`);
      assert.equal(h.calls.length, at, `${at} ${name}`);
      assert.equal(JSON.stringify(h.logs).includes('example'), false, `${at} ${name}`);
    }
  }
  for (const wrong of [branchOf('other'), { ...branch, commit: { ...branch.commit, sha: COMMIT.slice(0, 7) } }, { ...branch, commit: { ...branch.commit, commit: {} } }]) {
    const h = setup({ answer: path => json(path.includes('/branches/') ? wrong : REPOSITORY) });
    assert.deepEqual(await h.read(NAME), failed);
  }
});

test('멈춤: 시한이 지나거나 종료 신호가 오면 기다리던 읽기를 끊고 read_failed다. 정책을 읽지 못하면 답을 지어내지 않고 던진다', async () => {
  let given: AbortSignal | undefined;
  const hang = ((_url: string, init: RequestInit) => { given = init.signal!; return hangUntilAborted(given); }) as typeof fetch;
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

test('시한: 읽기마다가 아니라 물음 하나의 읽기를 모두 합쳐 잰다', async () => {
  // 읽기 하나는 시한 안에 끝나지만 셋의 합은 넘는다.
  const slow = (async (url: string, init: RequestInit) => {
    await Promise.race([new Promise(resolve => { setTimeout(resolve, 200); }), hangUntilAborted(init.signal!)]);
    return json(url.includes('/branches/') ? branchOf('main') : REPOSITORY);
  }) as typeof fetch;
  assert.deepEqual(await setup({ send: slow, timeoutMs: 500 }).read(NAME), failed);
});

test('닫힌 연결: 돌던 읽기를 끊고 다음 읽기를 시작하지 않는다. 정책을 읽는 사이 닫혔으면 하나도 읽지 않는다', async () => {
  for (const at of [1, 2, 3]) {
    const hung = new AbortController();
    const h = setup({ answer: (path, nth) => {
      if (nth === at) { setImmediate(() => { hung.abort(); }); return hangUntilAborted(h.calls[nth - 1]!.init.signal!); }
      return json(path.includes('/branches/') ? branchOf('main') : REPOSITORY);
    } });
    assert.deepEqual(await h.read(NAME, hung.signal), failed, `돌던 읽기 ${at}`);
    assert.equal(h.calls.length, at, `돌던 읽기 ${at}`);
    // 시한이 아니라 닫힘이 끊었다.
    assert.deepEqual(h.logs, [{ event: 'olive_link_base', result: 'read_failed', code: 'AbortError' }], `돌던 읽기 ${at}`);
  }
  for (const at of [1, 2]) {
    // 응답이 온 바로 그때 닫힌다.
    const between = new AbortController();
    const h = setup({ answer: (path, nth) => {
      if (nth === at) between.abort();
      return json(path.includes('/branches/') ? branchOf('main') : REPOSITORY);
    } });
    assert.deepEqual(await h.read(NAME, between.signal), failed, `읽기 ${at} 뒤`);
    assert.equal(h.calls.length, at, `읽기 ${at} 뒤`);
  }
  const early = new AbortController();
  const h = setup({ policy: async () => { early.abort(); return { change: { repositories: [{ repoId: 4242, fullName: NAME, baseBranches: ['main'] }] } } as unknown as Policy; } });
  assert.deepEqual(await h.read(NAME, early.signal), failed);
  assert.equal(h.calls.length, 0);
});

test('설정: 링크가 꺼지면 읽지 않고, 기본은 꺼짐이며, on과 off 밖의 값이면 기동을 거절한다. 켜도 옛 스위치와 게시 스위치는 꺼진 그대로다', () => {
  const env = { DATABASE_URL: 'postgresql://u:p@db/x', DISCORD_BOT_TOKEN: 't', GRAFANA_READER_TOKEN: 't', HEALTHCHECKS_PING_URL: 'https://hc.example/x', GITHUB_REVIEW_WEBHOOK_SECRET: 'fixture-webhook-secret',
    WORKER_URL: 'http://worker:8080/', GRAFANA_URL: 'http://grafana/', KUBERNETES_API_URL: 'https://k8s/',
    WORKER_CONTROL_PRIVATE_KEY: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    RUNTIME_POLICIES: JSON.stringify({ revision: 'r1', owner: '100000000000000001', guild: '100000000000000002', conversationChannel: '100000000000000003', notificationChannel: '100000000000000004', dmEnabled: false, services: ['homelab-bot'] }) };
  const linked = { OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm', OLIVE_LINK_SUPERVISOR_HOST: 'supervisor.olive-system.svc', OLIVE_LINK_SUPERVISOR_PORT: '8443', OLIVE_LINK_SUPERVISOR_NAMESPACE: 'olive-system',
    OLIVE_LINK_SUPERVISOR_DNS_NAME: 'supervisor.olive-system.svc', OLIVE_LINK_FRONT_DOOR_NAMESPACE: 'homelab-bot', OLIVE_LINK_POLICY_REVISION: 'policy-7', OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt',
    OLIVE_LINK_TLS_KEY_FILE: '/t/key', OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' };
  const load = (extra: Record<string, string>) => loadPublisherConfig({ ...env, ...extra }, Date.now());
  assert.equal(load({ FRONT_BASE_LOOKUP: 'yes' }).frontBaseLookup, undefined);
  assert.equal('frontBaseLookup' in load({ ...linked }), false);
  assert.equal('frontBaseLookup' in load({ ...linked, FRONT_BASE_LOOKUP: 'off' }), false);
  const on = load({ ...linked, FRONT_BASE_LOOKUP: 'on' });
  assert.deepEqual([on.frontBaseLookup, on.changePr, on.taskLane, on.reviewEnabled, on.frontPublication, on.frontReview, on.frontApproval, on.frontPullLookup],
    [true, null, null, false, undefined, undefined, undefined, undefined]);
  for (const value of ['true', 'ON', '']) {
    assert.throws(() => load({ ...linked, FRONT_BASE_LOOKUP: value }), (error: unknown) => error instanceof ConfigError && error.problems.includes('FRONT_BASE_LOOKUP(invalid)'), value);
  }
});

test('정적: 읽는 쪽을 만드는 곳은 조립 하나이고, 옛 변경 기능이 조립됐거나 스위치가 켜졌을 때만 켜진다', () => {
  const src = fileURLToPath(new URL('../../src/', import.meta.url));
  const importers = readdirSync(src).filter(name => name.endsWith('.ts') && readFileSync(src + name, 'utf8').includes("from './repository-base.js'")).sort();
  assert.deepEqual(importers, ['main.ts', 'olive-link.ts']);
  assert.match(readFileSync(`${src}olive-link.ts`, 'utf8'), /import type \{ RepositoryBaseReader \} from '\.\/repository-base\.js'/);
  assert.match(readFileSync(`${src}main.ts`, 'utf8'), /bases: repositoryBaseReader\(\{ enabled: \(\) => change !== undefined \|\| config\.frontBaseLookup === true, policy: \(\) => gate\.current\(\)/);
});
