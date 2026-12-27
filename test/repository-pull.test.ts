import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadPublisherConfig } from '../src/config.js';
import { parsePullReply } from '../src/olive-control-pulls.js';
import { PolicyGate } from '../src/policy.js';
import type { Policy } from '../src/policy.js';
import { PUBLIC_RESPONSE_LIMIT_BYTES } from '../src/public-github-read.js';
import { repositoryPullReader } from '../src/repository-pull.js';
import type { RepositoryPullPorts } from '../src/repository-pull.js';
import { ReviewPolicySource } from '../src/review.js';
import type { ReviewContext } from '../src/review.js';

// 저장소, 번호, 커밋은 꾸며 낸 값이다. 응답의 모양은 docs.github.com의 "Get a repository", "Get a pull request", "Compare two commits", "Get a commit object" 예시를 따른다.
const NAME = 'example-org/example-app';
const NUMBER = 42;
const BASE = { commit: '1a'.repeat(20), tree: '2b'.repeat(20) };
const HEAD = { commit: '3c'.repeat(20), tree: '4d'.repeat(20) };
// 대상 브랜치의 끝. 갈라진 커밋(BASE)보다 앞서 있다.
const TIP = '5e'.repeat(20);
// 남이 쓴 글의 표식. 답과 기록 어디에도 나오면 안 된다.
const MARK = 'foreign-text-marker';
const REPOSITORY = { id: 4242, name: 'example-app', full_name: NAME, private: false, description: MARK };
const PULL = { number: NUMBER, state: 'open', draft: false, merged: false, title: MARK, body: MARK, user: { login: MARK, id: 9 }, labels: [{ name: MARK }],
  head: { label: MARK, ref: MARK, sha: HEAD.commit, repo: { ...REPOSITORY } }, base: { label: MARK, ref: 'main', sha: TIP, repo: { ...REPOSITORY } } };
// 커밋이 하나인 PR의 비교 둘째 쪽: files 칸이 없고 commits가 비어 있다.
const COMPARISON = { status: 'diverged', base_commit: { sha: TIP, commit: { message: MARK, tree: { sha: '8b'.repeat(20) } } },
  merge_base_commit: { sha: BASE.commit, commit: { message: MARK, tree: { sha: BASE.tree } } }, commits: [] };
const COMMIT = { sha: HEAD.commit, message: MARK, author: { name: MARK }, tree: { sha: HEAD.tree } };
const PINNED = { state: 'pinned', repository_id: 4242, draft: false, base: BASE, head: HEAD };
const no = (reason: string) => ({ state: 'unavailable', reason });
const json = (value: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(value), init);
const good = (path: string) => json(path.includes('/pulls/') ? PULL : path.includes('/compare/') ? COMPARISON : path.includes('/git/commits/') ? COMMIT : REPOSITORY);
const LISTED = { id: 4242, fullName: NAME, installationId: 1, visibility: 'public' };

interface Call { url: string; init: RequestInit }
// answer의 nth는 이 물음의 몇 번째 읽기인가(1부터).
function setup(over: Partial<RepositoryPullPorts> & { answer?: (path: string, nth: number) => Response | Promise<Response>; listed?: Record<string, unknown> } = {}) {
  const calls: Call[] = [];
  const logs: Record<string, unknown>[] = [];
  const answer = over.answer ?? good;
  const reader = repositoryPullReader({
    enabled: () => true, policy: async () => ({ review: { repositories: [{ ...LISTED, ...over.listed }] } }) as unknown as ReviewContext,
    log: (event, fields = {}) => { logs.push({ event, ...fields }); },
    send: (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return answer(new URL(url).pathname, calls.length);
    }) as typeof fetch, ...over });
  const read = async (repository = NAME, number = NUMBER, closed: AbortSignal = new AbortController().signal) => {
    const pull = await reader(repository, number, closed);
    // 어떤 답이든 계약의 해석기를 지나고, 남의 글이 답과 기록에 없다.
    parsePullReply({ in_reply_to: '00000000-0000-4000-8000-000000000001', repository: 'a/b', number: 1, pull });
    assert.equal(JSON.stringify([pull, logs]).includes(MARK), false);
    return pull;
  };
  return { read, calls, logs };
}
// 끊기 전에는 영영 답하지 않는다. AbortSignal.timeout의 타이머는 프로세스를 붙들지 않으므로 응답 대기가 대신 붙든다.
const hangUntilAborted = (signal: AbortSignal) => new Promise<Response>((_resolve, reject) => {
  const alive = setInterval(() => {}, 1000);
  signal.addEventListener('abort', () => { clearInterval(alive); reject(signal.reason as Error); });
});

test('두 커밋: 머리와 갈라진 커밋을 각각의 트리와 함께 답하고, 답하기 전에 PR을 다시 읽는다. 자격을 싣지 않고 리다이렉트를 따르지 않으며 읽기만 한다', async () => {
  const h = setup();
  assert.deepEqual(await h.read(), PINNED);
  const root = `https://api.github.com/repos/${NAME}`;
  assert.deepEqual(h.calls.map(call => call.url), [root, `${root}/pulls/42`, `${root}/compare/${TIP}...${HEAD.commit}?per_page=1&page=2`, `${root}/git/commits/${HEAD.commit}`, `${root}/pulls/42`]);
  for (const { init } of h.calls) {
    assert.deepEqual([init.method, init.redirect, init.body], ['GET', 'manual', undefined]);
    assert.equal(new Headers(init.headers).has('authorization'), false);
    assert.ok(init.signal);
  }
  assert.deepEqual(h.logs, [{ event: 'olive_link_pull', result: 'pinned' }]);
  const draft = setup({ answer: path => (path.includes('/pulls/') ? json({ ...PULL, draft: true }) : good(path)) });
  assert.deepEqual(await draft.read(), { ...PINNED, draft: true });
});

test('큰 PR: 비교의 첫 쪽이 상한을 넘어도 두 커밋을 답하고, 비교에 파일이 실려 와도 답과 기록에 싣지 않는다', async () => {
  const files = [{ filename: MARK, patch: 'x'.repeat(PUBLIC_RESPONSE_LIMIT_BYTES) }];
  const large = setup({ answer: (path, nth) => {
    const page = Number(new URL(large.calls[nth - 1]!.url).searchParams.get('page') ?? '1');
    return path.includes('/compare/') && page === 1 ? json({ ...COMPARISON, files }) : good(path);
  } });
  assert.deepEqual(await large.read(), PINNED);
  const carried = setup({ answer: path => (path.includes('/compare/') ? json({ ...COMPARISON, files: [{ filename: MARK, patch: MARK }] }) : good(path)) });
  assert.deepEqual(await carried.read(), PINNED);
});

test('이름을 이어받은 저장소: 번호가 정책과 다르면 저장소만 읽고 그 저장소의 PR은 요청하지 않는다', async () => {
  const other = { ...REPOSITORY, id: 4243 };
  const h = setup({ answer: path => (path.includes('/pulls/') ? json({ ...PULL, head: { ...PULL.head, repo: other }, base: { ...PULL.base, repo: other } }) : path === `/repos/${NAME}` ? json(other) : good(path)) });
  assert.deepEqual(await h.read(), no('read_failed'));
  assert.deepEqual(h.calls.map(call => new URL(call.url).pathname), [`/repos/${NAME}`]);
  assert.deepEqual(h.logs, [{ event: 'olive_link_pull', result: 'read_failed', code: 'repository_mismatch' }]);
});

test('정책: 목록에 없는 저장소는 GitHub에 묻지 않고 거절한다. 대소문자가 다른 이름도 목록에 없다', async () => {
  const h = setup();
  for (const name of ['example-org/example-web', NAME.toUpperCase(), 'example-org/example-ap']) assert.deepEqual(await h.read(name), no('repository_not_allowed'), name);
  assert.equal(h.calls.length, 0);
});

test('봇이 쓰지 않는 저장소: 정책에 있어도 이름이나 번호 하나만 맞으면 묻지 않고, 답과 기록이 정책에 없는 저장소와 같다', async () => {
  const unlisted = setup();
  const answer = await unlisted.read('example-org/example-web');
  for (const [fullName, id] of [['ukyi-app/olive', 4242], ['example-org/renamed', 1461465326]] as const) {
    const h = setup({ listed: { fullName, id } });
    assert.deepEqual(await h.read(fullName), answer, fullName);
    assert.deepEqual([h.calls, h.logs], [[], unlisted.logs], fullName);
  }
});

test('꺼짐: 스위치가 꺼졌으면 정책과 GitHub를 보지 않고, 리뷰 정책이 없거나 비교 기준이 없으면 GitHub를 보지 않고 not_configured다', async () => {
  let on = false, policies = 0;
  const h = setup({ enabled: () => on, policy: async () => { policies++; return { review: { repositories: [LISTED] } } as unknown as ReviewContext; } });
  assert.deepEqual(await h.read(), no('not_configured'));
  assert.deepEqual([h.calls.length, policies], [0, 0]);
  on = true;
  assert.deepEqual(await h.read(), PINNED);
  // 실제 정책 판정(ReviewPolicySource)을 지난다.
  const base = { revision: 'policy-7', confirmedAt: 1, owner: '1', guild: '2', conversationChannel: '3', notificationChannel: '4', dmEnabled: false, services: [] };
  const review = { repositories: [LISTED], allowedBotAuthorIds: [], commentCommand: null, reviewDrafts: false, rereviewOnBaseMove: null, comparison: 'merge_base', reviewSince: 0, internalMarkers: [],
    input: { maxFiles: 20, maxFileBytes: 100_000, maxDiffBytes: 200_000, maxArchiveBytes: 1_000_000, maxBodyChars: 4000 }, publish: null, reconcile: { maxPages: 1, maxReviewsPerRun: 1 } };
  const through = (policy: object) => setup({ policy: () => new ReviewPolicySource(PolicyGate.fixed(policy as Policy, {} as never)).current() });
  assert.deepEqual(await through({ ...base, review }).read(), PINNED);
  for (const missing of [base, { ...base, review: { ...review, comparison: null } }, { ...base, review: {} }]) {
    const closed = through(missing);
    assert.deepEqual(await closed.read(), no('not_configured'));
    assert.equal(closed.calls.length, 0);
    assert.deepEqual(closed.logs, [{ event: 'olive_link_pull', result: 'not_configured', code: 'review_policy' }]);
  }
});

test('정책을 읽지 못하면 답을 지어내지 않고 던진다', async () => {
  const h = setup({ policy: async () => { throw new Error('policy_unavailable'); } });
  await assert.rejects(h.read(), /policy_unavailable/);
  assert.deepEqual([h.calls.length, h.logs], [0, []]);
});

test('비공개: 정책이 비공개라고 적은 저장소는 묻지 않고, 응답이 비공개라고 하거나 저장소가 보이지 않아도 repository_not_public이다', async () => {
  const listed = setup({ listed: { visibility: 'private' } });
  assert.deepEqual(await listed.read(), no('repository_not_public'));
  assert.equal(listed.calls.length, 0);
  const said = setup({ answer: () => json({ ...REPOSITORY, private: true }) });
  assert.deepEqual(await said.read(), no('repository_not_public'));
  assert.equal(said.calls.length, 1);
  // 저장소를 읽은 뒤 비공개로 바뀌었다.
  const turned = setup({ answer: path => (path.includes('/pulls/') ? json({ ...PULL, base: { ...PULL.base, repo: { ...REPOSITORY, private: true } } }) : good(path)) });
  assert.deepEqual(await turned.read(), no('repository_not_public'));
  assert.equal(turned.calls.length, 2);
  const hidden = setup({ answer: () => json({ message: MARK }, { status: 404 }) });
  assert.deepEqual(await hidden.read(), no('repository_not_public'));
  assert.equal(hidden.calls.length, 1);
});

test('없는 번호: PR이 404이고 다시 읽은 저장소가 정책의 그 저장소일 때만 pull_not_found다. 그 사이 사라졌으면 repository_not_public, 읽지 못했거나 다른 저장소면 read_failed다', async () => {
  const withRepository = (again: () => Response) => setup({ answer: (path, nth) => (path.includes('/pulls/') ? json({}, { status: 404 }) : nth === 1 ? json(REPOSITORY) : again()) });
  const h = withRepository(() => json(REPOSITORY));
  assert.deepEqual(await h.read(), no('pull_not_found'));
  assert.deepEqual(h.calls.map(call => new URL(call.url).pathname), [`/repos/${NAME}`, `/repos/${NAME}/pulls/42`, `/repos/${NAME}`]);
  assert.deepEqual(await withRepository(() => json({}, { status: 404 })).read(), no('repository_not_public'));
  assert.deepEqual(await withRepository(() => json({ ...REPOSITORY, id: 9001 })).read(), no('read_failed'));
  assert.deepEqual(await withRepository(() => json({}, { status: 403 })).read(), no('read_failed'));
  assert.deepEqual(await withRepository(() => json({}, { status: 301 })).read(), no('read_failed'));
});

test('닫혔거나 병합된 PR과 fork에서 온 PR은 커밋을 읽지 않고 거절한다. 머리 저장소가 지워졌으면 fork로 본다', async () => {
  for (const [changed, reason] of [
    [{ state: 'closed' }, 'pull_closed'], [{ state: 'closed', merged: true }, 'pull_closed'],
    [{ head: { ...PULL.head, repo: { ...REPOSITORY, id: 77 } } }, 'pull_from_fork'], [{ head: { ...PULL.head, repo: null } }, 'pull_from_fork'],
  ] as const) {
    const h = setup({ answer: path => (path.includes('/pulls/') ? json({ ...PULL, ...changed }) : good(path)) });
    assert.deepEqual(await h.read(), no(reason), JSON.stringify(changed).slice(0, 60));
    assert.equal(h.calls.length, 2);
  }
});

test('도중에 바뀜: 두 커밋을 읽는 사이 새 커밋, 대상 브랜치, 초안, 닫힘이 바뀌면 읽은 커밋을 답하지 않고 pull_changed다', async () => {
  const changes = [
    { head: { ...PULL.head, sha: '6f'.repeat(20) } }, { base: { ...PULL.base, sha: '7a'.repeat(20) } }, { base: { ...PULL.base, ref: 'release' } },
    { draft: true }, { state: 'closed' }, { head: { ...PULL.head, repo: null } },
  ];
  for (const changed of changes) {
    const h = setup({ answer: (path, nth) => (nth === 5 ? json({ ...PULL, ...changed }) : good(path)) });
    assert.deepEqual(await h.read(), no('pull_changed'), JSON.stringify(changed).slice(0, 60));
    assert.equal(h.calls.length, 5);
    assert.deepEqual(h.logs, [{ event: 'olive_link_pull', result: 'pull_changed' }]);
  }
  // 제목과 본문만 바뀐 것은 커밋과 상관없다.
  const words = setup({ answer: (path, nth) => (nth === 5 ? json({ ...PULL, title: `${MARK} 2`, body: null }) : good(path)) });
  assert.deepEqual(await words.read(), PINNED);
});

test('다른 것의 응답: 저장소의 번호나 이름, PR 번호, 비교의 기준, 커밋이 물은 것과 다르면 read_failed다', async () => {
  const cases: [number, unknown, string][] = [
    [1, { ...REPOSITORY, id: 4243 }, 'repository_mismatch'],
    [1, { ...REPOSITORY, full_name: 'example-org/renamed' }, 'repository_mismatch'],
    [2, { ...PULL, base: { ...PULL.base, repo: { ...REPOSITORY, id: 4243 } } }, 'repository_mismatch'],
    [2, { ...PULL, base: { ...PULL.base, repo: { ...REPOSITORY, full_name: 'example-org/renamed' } } }, 'repository_mismatch'],
    [2, { ...PULL, number: 43 }, 'pull_mismatch'],
    [3, { ...COMPARISON, base_commit: { sha: BASE.commit } }, 'compare_mismatch'],
    [4, { ...COMMIT, sha: BASE.commit }, 'commit_mismatch'],
    [5, { ...PULL, base: { ...PULL.base, repo: { ...REPOSITORY, id: 4243 } } }, 'repository_changed'],
    [5, { ...PULL, base: { ...PULL.base, repo: { ...REPOSITORY, private: true } } }, 'repository_changed'],
  ];
  for (const [at, wrong, code] of cases) {
    const h = setup({ answer: (path, nth) => (nth === at ? json(wrong) : good(path)) });
    assert.deepEqual(await h.read(), no('read_failed'), code);
    assert.equal(h.calls.length, at, code);
    assert.deepEqual(h.logs, [{ event: 'olive_link_pull', result: 'read_failed', code }]);
  }
});

test('GitHub의 오류·한도·리다이렉트와 규칙과 다른 응답은 어느 읽기에서든 read_failed이고, 응답의 글은 답과 기록에 없다', async () => {
  const bad: [string, () => Response | Promise<Response>][] = [
    ...[301, 302, 403, 429, 500].map(status => [`http ${status}`, () => new Response(MARK, { status, headers: { location: MARK } })] as [string, () => Response]),
    ['204', () => new Response(null, { status: 204 })],
    ['JSON 아님', () => new Response(`<html>${MARK}`)],
    ['빈 객체', () => json({})],
    ['끊김', () => Promise.reject(new TypeError(MARK))],
    ['크기 초과', () => json({ ...REPOSITORY, ...PULL, ...COMPARISON, ...COMMIT, pad: 'x'.repeat(PUBLIC_RESPONSE_LIMIT_BYTES) })],
  ];
  // 저장소와 처음 PR의 404는 까닭이 따로 있다.
  for (const at of [1, 2, 3, 4, 5]) {
    for (const [name, answer] of [...bad, ...(at <= 2 ? [] : [['http 404', () => new Response(MARK, { status: 404 })] as [string, () => Response]])]) {
      const h = setup({ answer: (path, nth) => (nth === at ? answer() : good(path)) });
      assert.deepEqual(await h.read(), no('read_failed'), `${at} ${name}`);
      assert.equal(h.calls.length, at, `${at} ${name}`);
    }
  }
});

test('시한과 닫힘: 물음 하나의 읽기를 모두 합쳐 재고, 연결이 닫히거나 종료하면 돌던 읽기를 끊고 더 읽지 않는다', async () => {
  // 읽기 하나는 시한 안에 끝나지만 다섯의 합은 넘는다.
  const slow = (async (url: string, init: RequestInit) => {
    await Promise.race([new Promise(resolve => { setTimeout(resolve, 200); }), hangUntilAborted(init.signal!)]);
    return good(new URL(url).pathname);
  }) as typeof fetch;
  assert.deepEqual(await setup({ send: slow, timeoutMs: 600 }).read(), no('read_failed'));
  for (const at of [1, 2, 3, 4, 5]) for (const by of ['closed', 'shutdown'] as const) {
    const stop = new AbortController();
    const h = setup({ ...(by === 'shutdown' ? { shutdown: stop.signal } : {}), answer: (path, nth) => {
      if (nth === at) { setImmediate(() => { stop.abort(); }); return hangUntilAborted(h.calls[nth - 1]!.init.signal!); }
      return good(path);
    } });
    assert.deepEqual(await h.read(NAME, NUMBER, by === 'closed' ? stop.signal : undefined), no('read_failed'), `${by} ${at}`);
    assert.equal(h.calls.length, at, `${by} ${at}`);
    assert.deepEqual(h.logs, [{ event: 'olive_link_pull', result: 'read_failed', code: 'AbortError' }], `${by} ${at}`);
  }
});

test('설정: 링크가 꺼지면 읽지 않고, 기본은 꺼짐이며, on과 off 밖의 값이면 기동을 거절한다. 옛 리뷰 스위치와 상관없다', () => {
  const env = { DATABASE_URL: 'postgresql://u:p@db/x', DISCORD_BOT_TOKEN: 't', GRAFANA_READER_TOKEN: 't', HEALTHCHECKS_PING_URL: 'https://hc.example/x', GITHUB_REVIEW_WEBHOOK_SECRET: 'fixture-webhook-secret',
    WORKER_URL: 'http://worker:8080/', GRAFANA_URL: 'http://grafana/', KUBERNETES_API_URL: 'https://k8s/',
    WORKER_CONTROL_PRIVATE_KEY: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    RUNTIME_POLICIES: JSON.stringify({ revision: 'r1', owner: '100000000000000001', guild: '100000000000000002', conversationChannel: '100000000000000003', notificationChannel: '100000000000000004', dmEnabled: false, services: ['homelab-bot'] }) };
  const linked = { OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm', OLIVE_LINK_SUPERVISOR_HOST: 'supervisor.olive-system.svc', OLIVE_LINK_SUPERVISOR_PORT: '8443', OLIVE_LINK_SUPERVISOR_NAMESPACE: 'olive-system',
    OLIVE_LINK_SUPERVISOR_DNS_NAME: 'supervisor.olive-system.svc', OLIVE_LINK_FRONT_DOOR_NAMESPACE: 'homelab-bot', OLIVE_LINK_POLICY_REVISION: 'policy-7', OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt',
    OLIVE_LINK_TLS_KEY_FILE: '/t/key', OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' };
  const load = (extra: Record<string, string>) => loadPublisherConfig({ ...env, ...extra }, Date.now());
  assert.equal(load({ FRONT_PULL_LOOKUP: 'yes' }).frontPullLookup, undefined);
  assert.equal(load({ ...linked }).frontPullLookup, undefined);
  assert.equal(load({ ...linked, FRONT_PULL_LOOKUP: 'off' }).frontPullLookup, undefined);
  const on = load({ ...linked, FRONT_PULL_LOOKUP: 'on' });
  assert.deepEqual([on.frontPullLookup, on.reviewEnabled], [true, false]);
  for (const value of ['true', 'ON', '']) {
    assert.throws(() => load({ ...linked, FRONT_PULL_LOOKUP: value }), (error: unknown) => error instanceof ConfigError && error.problems.includes('FRONT_PULL_LOOKUP(invalid)'), value);
  }
});

test('정적: 읽는 쪽을 만드는 곳은 조립 하나이고 스위치와 리뷰 정책으로만 켜지며, 읽는 모듈에는 GET 하나뿐이다', () => {
  const src = fileURLToPath(new URL('../../src/', import.meta.url));
  const text = (name: string) => readFileSync(src + name, 'utf8');
  const importersOf = (module: string) => readdirSync(src).filter(name => name.endsWith('.ts') && text(name).includes(`from './${module}.js'`)).sort();
  assert.deepEqual(importersOf('repository-pull'), ['main.ts', 'olive-link.ts']);
  assert.match(text('olive-link.ts'), /import type \{ RepositoryPullReader \} from '\.\/repository-pull\.js'/);
  assert.match(text('main.ts'), /pulls: repositoryPullReader\(\{ enabled: \(\) => config\.frontPullLookup === true, policy: \(\) => new ReviewPolicySource\(gate\)\.current\(\)/);
  assert.deepEqual(importersOf('public-github-read'), ['repository-base.ts', 'repository-pull.ts']);
  assert.deepEqual(text('public-github-read.ts').match(/method: '[A-Z]+'/g), ["method: 'GET'"]);
});
