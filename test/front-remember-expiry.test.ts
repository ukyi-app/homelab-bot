import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import type { PGlite } from '@electric-sql/pglite';
import { rememberedSource } from '../src/briefing-remembered.js';
import { Denied } from '../src/contracts.js';
import type { Database } from '../src/database.js';
import { EXPIRY_AGE_MS, EXPIRY_BATCH, EXPIRY_TICK_MS, FrontRememberExpiry } from '../src/front-remember-expiry.js';
import type { RememberExpiryPorts } from '../src/front-remember-expiry.js';
import { PublicReceipts } from '../src/change-publication.js';
import { assertAllowed } from '../src/github-app.js';
import { createGitHubWriter, writerBodyAllowed, writerRouteAllowed } from '../src/github-writer.js';
import { commitStop, prepareStop } from '../src/stop-ledger.js';
import { Store } from '../src/store.js';
import { FAKE_APP_KEY, FakeGitHub, REPO } from './change-github-fake.js';
import { localDatabase } from './helpers.js';
import { closeLedgers, initLedger, ledgerAt } from './ledger-fixture.js';
import { boot, briefingTime, ProbeLedger, publisherConfig, stageBriefing, Trace, waitFor } from './t20-harness.js';

// "기억해 둬"로 올린 PR의 30일 정리. 가짜 GitHub과 PGlite로 본다. 네트워크를 쓰지 않고, 키와 번호와 이름은 꾸며 낸 값이다.
const opened: { close(): Promise<void> }[] = [];
afterEach(async () => { for (const db of opened.splice(0)) await db.close(); });

const NAME = 'ukyi-app/olive-knowledge';
const R = '/repos/' + NAME;
const DAY = 86_400_000;
const START = Date.UTC(2027, 0, 15, 3);
const APP = { login: 'fixture-writer[bot]', type: 'Bot' };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const branchOf = (n: number) => 'bot/change/c' + n.toString(16).padStart(24, '0');
type Row = ReturnType<FakeGitHub['addPull']> & { created_at: string; user: { id: number; login: string; type: string } | null };

class Knowledge extends FakeGitHub {
  override repoFullName = NAME;
  installation: Record<string, unknown> = { id: REPO.installationId, app_slug: 'fixture-writer' };
  repository: Record<string, unknown> = { id: REPO.id, full_name: NAME, private: true, visibility: 'private' };
  // before는 요청이 닿기 직전, after는 GitHub이 처리한 뒤다. 답을 돌려주거나 던지면 그것이 결과다.
  before: (route: string) => Promise<Response | void> | Response | void = () => {};
  after: (route: string) => void = () => {};
  readonly fetch: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const path = url.pathname + url.search;
    const method = init.method ?? 'GET';
    init.signal?.throwIfAborted();
    const early = await this.before(method + ' ' + path);
    const own = early ?? this.own(method, path, init);
    if (!own) return this.send(input, init);
    this.sent.push({ method, path, authorization: new Headers(init.headers).get('authorization') ?? '', body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined, init });
    this.after(method + ' ' + path);
    return own;
  };
  private own(method: string, path: string, init: RequestInit): Response | undefined {
    if (method === 'GET' && path === R + '/installation') return json(this.installation);
    if (method === 'GET' && path === R) return json(this.repository);
    if (path === R + '/pulls?state=open&sort=created&direction=asc&per_page=100') return json((this.pulls as Row[]).filter(pull => pull.state === 'open').sort((a, b) => a.created_at < b.created_at ? -1 : 1).slice(0, 100));
    const onto = /\/pulls\?state=open&base=([^&]+)&per_page=1$/.exec(path);
    if (method === 'GET' && onto) return json(this.pulls.filter(pull => pull.state === 'open' && pull.base.ref === onto[1] && pull.base.repo.id === REPO.id).slice(0, 1));
    const pull = /\/pulls\/(\d+)$/.exec(path);
    if (method === 'PATCH' && pull) {
      const row = this.pulls.find(item => item.number === Number(pull[1]))!;
      if (!row.merged_at) row.state = (JSON.parse(String(init.body)) as { state: 'closed' }).state;
      return json(row);
    }
    const ref = /\/git\/refs\/(heads\/.+)$/.exec(path);
    if (method === 'DELETE' && ref) return this.refs.delete(ref[1]!) ? new Response(null, { status: 204 }) : json({ message: 'Reference does not exist' }, 422);
    return undefined;
  }
  // 브랜치와 PR을 함께 만든다. age는 지금까지 지난 시간이다.
  plant(age: number, extra: Record<string, unknown> = {}, branch?: string): Row {
    const n = this.pulls.length + 1;
    const ref = branch ?? branchOf(n);
    const { sha } = this.commitFiles({ ['lessons/remembered/' + n + '.md']: 'PR ' + n });
    this.refs.set('heads/' + ref, sha);
    const pull = this.addPull({ title: '제목', head: { ref, sha, repo: { id: REPO.id } }, base: { ref: 'main', repo: { id: REPO.id } } });
    return Object.assign(pull, { created_at: new Date(this.clock - age).toISOString(), user: { id: 777, ...APP } }, extra) as Row;
  }
  get writes() { return this.mutations().map(item => item.method + ' ' + item.path.slice(R.length)); }
  has(pull: Row) { return this.refs.has('heads/' + pull.head.ref); }
}
const closing = (pull: Row) => 'PATCH /pulls/' + pull.number;
const deleting = (pull: Row) => 'DELETE /git/refs/heads/' + pull.head.ref;

async function setup(ports: Partial<RememberExpiryPorts> = {}) {
  const local = await localDatabase();
  opened.push(local.pg as PGlite);
  const github = new Knowledge();
  let at = START;
  github.clock = at;
  const logs: Record<string, unknown>[] = [];
  const stopping = new AbortController();
  // 정지 원장만 못 읽는 DB를 만들 수 있다.
  const broken = { stop: false };
  const guarded = (query: Database['query']) => ((sql: string, params?: unknown[]) =>
    broken.stop && sql.includes('front_stop_ledger') ? Promise.reject(new Error('fixture_unreadable')) : query(sql, params)) as Database['query'];
  const db: Database = { query: guarded((sql, params) => local.db.query(sql, params)), transaction: (fn, deadline) => local.db.transaction(tx => fn({ ...tx, query: guarded(tx.query) }), deadline) };
  const make = () => new FrontRememberExpiry({ db, source: { app: { appId: '1', privateKey: FAKE_APP_KEY }, repositoryId: REPO.id }, now: () => at, log: (event, fields) => { logs.push({ event, ...fields }); }, send: github.fetch, shutdown: stopping.signal, ...ports });
  let expiry = make();
  const pass = (ms: number) => { at += ms; github.clock = at; };
  // 처음 켠 때는 때만 적는다. 그 하루 뒤부터 돈다.
  await expiry.step();
  assert.deepEqual([github.sent, logs], [[], []]);
  pass(DAY);
  // 다음 하루의 차례. 앞 차례의 요청은 지운다.
  const round = async () => { github.sent = []; logs.length = 0; await expiry.step(); const [log] = logs; pass(DAY); return log; };
  const state = async () => (await local.db.query<{ value: { at: number; seen: number; pulls: [number, number][] } }>("SELECT value FROM controls WHERE key = 'front-remember-expiry'")).rows[0]!.value;
  const mark = (id: string, pull: number | null) => local.db.query('INSERT INTO controls(key, value) VALUES ($1, $2)', ['front-remember:' + id, JSON.stringify({ pull })]);
  const store = new Store(db, () => at);
  const stop = async () => { await prepareStop(store, 'fixture_admin'); await commitStop(store, 1, 'fixture_admin'); };
  return { db: local.db, github, logs, round, pass, state, mark, stop, store, broken, stopping, step: () => expiry.step(), restart: () => { expiry = make(); } };
}
const done = (count: Partial<Record<'open' | 'closed' | 'deleted' | 'kept' | 'failed', number>> = {}, extra: Record<string, unknown> = {}) =>
  ({ event: 'front_remember_expiry', result: 'done', open: 0, closed: 0, deleted: 0, kept: 0, failed: 0, ...count, ...extra });

// ---- 닫기와 지우기

test('30일이 지난 PR 하나: 닫기 하나와 지우기 하나가 그 차례로 나가고, 요청은 열셋이며 토큰은 모두 그 저장소 하나다', async () => {
  const h = await setup();
  const pull = h.github.plant(30 * DAY);
  assert.deepEqual(await h.round(), done({ open: 1, closed: 1, deleted: 1 }));
  const token = 'POST /app/installations/900/access_tokens';
  assert.deepEqual(h.github.sent.map(item => item.method + ' ' + item.path.replace(R, '')), ['GET /installation', token, 'GET ', token, 'GET /pulls?state=open&sort=created&direction=asc&per_page=100',
    'GET /pulls/41', token, 'PATCH /pulls/41', token, 'GET /pulls?state=all&head=ukyi-app:' + pull.head.ref + '&per_page=100', 'GET /git/ref/heads/' + pull.head.ref,
    'GET /pulls?state=open&base=' + pull.head.ref + '&per_page=1', 'DELETE /git/refs/heads/' + pull.head.ref]);
  assert.deepEqual(h.github.issued.map(item => [item.repositoryIds, item.permissions]), [{ contents: 'read' }, { contents: 'read', pull_requests: 'read' }, { contents: 'read', pull_requests: 'write' }, { contents: 'write' }].map(permissions => [[REPO.id], permissions]));
  assert.deepEqual(h.github.mutations().map(item => [item.method, item.body]), [['PATCH', { state: 'closed' }], ['DELETE', undefined]]);
  assert.deepEqual([pull.state, pull.merged_at, h.github.has(pull), (await h.state()).pulls], ['closed', null, false, []]);
});

test('할 일이 없는 날의 요청은 다섯이고 쓰기가 없다', async () => {
  const h = await setup();
  h.github.plant(3 * DAY);
  for (let day = 0; day < 2; day++) {
    assert.deepEqual(await h.round(), done({ open: 1 }));
    assert.deepEqual(h.github.sent.map(item => item.method + ' ' + item.path.replace(R, '')), ['GET /installation', 'POST /app/installations/900/access_tokens', 'GET ', 'POST /app/installations/900/access_tokens', 'GET /pulls?state=open&sort=created&direction=asc&per_page=100']);
  }
});

test('건드리지 않는다: 30일이 안 된 것, 다른 작성자, 다른 꼴의 브랜치, 다른 저장소의 가지, 병합된 것에는 쓰기가 없다. 곁의 지난 PR 하나는 정리한다', async () => {
  const h = await setup();
  const { github } = h;
  const old = 40 * DAY;
  const fork = { ref: branchOf(99), sha: 'a'.repeat(40), repo: { id: 9 } };
  const spared = [
    github.plant(30 * DAY - 1), github.plant(29 * DAY, { draft: true }),
    github.plant(old, { user: { id: 1, login: 'fixture-human', type: 'User' } }), github.plant(old, { user: { id: 2, login: 'fixture-other[bot]', type: 'Bot' } }),
    github.plant(old, { user: { id: 3, login: 'fixture-writer', type: 'User' } }), github.plant(old, { user: { id: 4, login: 'fixture-writer[bot]', type: 'User' } }), github.plant(old, { user: null }),
    github.plant(old, {}, 'bot/change/' + 'a'.repeat(32) + '/g1'), github.plant(old, {}, 'bot/change/c' + '0'.repeat(23)), github.plant(old, {}, 'feature/a'), github.plant(old, {}, branchOf(50) + '/x'),
    github.plant(old, { head: fork }), github.plant(old, { head: { ...fork, repo: null } }), github.plant(old, { created_at: '' }),
    github.plant(old, { state: 'closed', merged_at: '2027-01-01T00:00:00Z' }), github.plant(old, { state: 'closed', user: { id: 1, login: 'fixture-human', type: 'User' } }),
  ];
  // 표식이 있어도 PR을 읽어 다시 가른다.
  for (const [index, pull] of spared.entries()) await h.mark(String(index), pull.number);
  await h.mark('merged-before', null);
  const before = spared.map(pull => [pull.state, github.has(pull)]);
  const due = github.plant(old);
  assert.deepEqual(await h.round(), done({ open: 3, closed: 1, deleted: 1 }));
  assert.deepEqual(github.writes, [closing(due), deleting(due)]);
  assert.deepEqual(spared.map(pull => [pull.state, github.has(pull)]), before);
});

test('열려 있다가 병합된 PR은 닫지 않고 브랜치도 지우지 않으며, 다시 찾지 않는다', async () => {
  const h = await setup();
  const pull = h.github.plant(20 * DAY);
  await h.round();
  Object.assign(pull, { state: 'closed', merged_at: '2027-01-17T00:00:00Z' });
  h.pass(15 * DAY);
  // 목록을 읽은 뒤에 병합된 것도 같다.
  const late = h.github.plant(40 * DAY);
  h.github.after = route => { if (route.includes('state=open')) Object.assign(late, { state: 'closed', merged_at: '2027-02-01T00:00:00Z' }); };
  assert.deepEqual(await h.round(), done({ open: 1 }));
  assert.deepEqual([h.github.writes, h.github.has(pull), h.github.has(late), (await h.state()).pulls], [[], true, true, []]);
});

// ---- 답을 잃거나 실패한 때

test('닫기의 답을 잃음: 닫혔으면 다시 읽어 그 자리에서 지우고, 닿지 않았으면 지우지 않고 다음 날 둘 다 한다', async () => {
  const applied = await setup();
  const one = applied.github.plant(30 * DAY);
  applied.github.after = route => { if (route.startsWith('PATCH')) throw new Error('fixture_lost'); };
  assert.deepEqual(await applied.round(), done({ open: 1, closed: 1, deleted: 1 }));
  assert.deepEqual(applied.github.writes, [closing(one), deleting(one)]);

  const missed = await setup();
  const two = missed.github.plant(30 * DAY);
  missed.github.before = route => { if (route.startsWith('PATCH')) throw new Error('fixture_lost'); };
  assert.deepEqual(await missed.round(), done({ open: 1, failed: 1 }, { result: 'failed', code: 'pull_changed' }));
  assert.deepEqual([missed.github.writes, two.state, missed.github.has(two)], [[], 'open', true]);
  missed.github.before = () => {};
  assert.deepEqual(await missed.round(), done({ open: 1, closed: 1, deleted: 1 }));
  assert.deepEqual(missed.github.writes, [closing(two), deleting(two)]);
});

test('지우기가 실패함: 다음 날 닫기 없이 지우기만 다시 한다. 답만 잃었으면 다음 날 없는 것을 보고 끝낸다', async () => {
  const h = await setup();
  const pull = h.github.plant(30 * DAY);
  // 봇이 닫은 직후 죽어도 이을 수 있게, 닫기가 나갈 때 번호가 이미 DB에 있다.
  let kept: unknown;
  h.github.before = async route => {
    if (route.startsWith('PATCH')) kept = (await h.state()).pulls;
    return route.startsWith('DELETE') ? json({}, 500) : undefined;
  };
  assert.deepEqual(await h.round(), done({ open: 1, closed: 1, failed: 1 }, { result: 'failed', code: 'http_5xx' }));
  assert.deepEqual([pull.state, h.github.has(pull), kept], ['closed', true, [[41, Date.parse(pull.created_at)]]]);
  h.github.before = () => {};
  h.github.after = route => { if (route.startsWith('DELETE')) throw new Error('fixture_lost'); };
  // 봇이 다시 떠도 DB의 번호로 잇는다.
  h.restart();
  assert.deepEqual(await h.round(), done({ failed: 1 }, { result: 'failed', code: 'response_lost' }));
  assert.deepEqual([h.github.writes, h.github.has(pull)], [[deleting(pull)], false]);
  assert.deepEqual(await h.round(), done());
  assert.deepEqual([h.github.writes, (await h.state()).pulls], [[], []]);
});

test('관리자가 스스로 닫은 PR: 만든 지 30일이 지나야 브랜치를 지운다. 열린 목록에서 본 것과 표식만 있는 것 모두다', async () => {
  const h = await setup();
  const seen = h.github.plant(10 * DAY);
  await h.round();
  seen.state = 'closed';
  const unseen = h.github.plant(DAY / 2, { state: 'closed' });
  await h.mark('1001', unseen.number);
  await h.mark('1002', unseen.number);
  await h.round();
  assert.deepEqual([h.github.writes, (await h.state()).seen], [[], unseen.number]);
  h.pass(17 * DAY);
  // 29일째에는 PR을 읽지도 않는다.
  await h.round();
  assert.deepEqual([h.github.sent.length, h.github.writes], [5, []]);
  assert.deepEqual(await h.round(), done({ deleted: 1 }));
  assert.deepEqual(h.github.writes, [deleting(seen)]);
  h.pass(10 * DAY);
  assert.deepEqual(await h.round(), done({ deleted: 1 }));
  assert.deepEqual(h.github.writes, [deleting(unseen)]);
});

test('브랜치가 바뀌었거나 다른 PR이 쓰면 지우지 않는다', async () => {
  const cases: [string, (h: Awaited<ReturnType<typeof setup>>, pull: Row) => void, Record<string, unknown>, boolean][] = [
    ['다른 커밋으로 옮겨짐', (h, pull) => { h.github.refs.set('heads/' + pull.head.ref, 'b'.repeat(40)); }, done({ open: 1, closed: 1, kept: 1 }), false],
    ['PR의 머리도 함께 옮겨짐', (h, pull) => { h.github.refs.set('heads/' + pull.head.ref, 'b'.repeat(40)); pull.head = { ...pull.head, sha: 'b'.repeat(40) }; }, done({ open: 1, closed: 1, failed: 1 }, { result: 'failed', code: 'pull_changed' }), true],
    ['다시 열림', (_, pull) => { pull.state = 'open'; }, done({ open: 1, closed: 1, failed: 1 }, { result: 'failed', code: 'pull_changed' }), true],
    ['그 사이 병합됨', (_, pull) => { pull.merged_at = '2027-01-16T00:00:00Z'; }, done({ open: 1, closed: 1, failed: 1 }, { result: 'failed', code: 'pull_changed' }), true],
    ['다른 열린 PR이 씀', (h, pull) => { h.github.plant(DAY, { head: pull.head, user: { id: 1, login: 'fixture-human', type: 'User' } }); }, done({ open: 1, closed: 1, kept: 1 }), true],
    ['다른 병합된 PR의 것', (h, pull) => { h.github.plant(DAY, { head: pull.head, state: 'closed', merged_at: '2027-01-16T00:00:00Z' }); }, done({ open: 1, closed: 1, kept: 1 }), false],
  ];
  for (const [name, change, log, again] of cases) {
    const h = await setup();
    const pull = h.github.plant(30 * DAY);
    h.github.after = route => { if (route.startsWith('PATCH')) { h.github.after = () => {}; change(h, pull); } };
    assert.deepEqual(await h.round(), log, name);
    assert.deepEqual([h.github.writes, h.github.has(pull), (await h.state()).pulls.length], [[closing(pull)], true, again ? 1 : 0], name);
    await opened.pop()!.close();
  }
});

test('다른 열린 PR의 바탕인 브랜치는 닫기만 하고 남기며, 그 PR이 닫힌 다음 차례에 지운다. 작성자와 나이는 보지 않는다', async () => {
  const human = { user: { id: 1, login: 'fixture-human', type: 'User' } };
  for (const [name, age, extra] of [['사람의 새 PR', DAY, human], ['사람의 오래된 PR', 40 * DAY, human], ['봇의 새 PR', DAY, {}]] as const) {
    const h = await setup();
    const pull = h.github.plant(31 * DAY);
    const onto = h.github.plant(age, { ...extra, base: { ref: pull.head.ref, repo: { id: REPO.id } } }, name.startsWith('사람') ? 'topic' : undefined);
    const open = name.startsWith('사람') ? 1 : 2;
    assert.deepEqual(await h.round(), done({ open, closed: 1, kept: 1 }), name);
    assert.deepEqual([h.github.writes, pull.state, onto.state, h.github.has(pull)], [[closing(pull)], 'closed', 'open', true], name);
    // 닫힌 뒤의 차례도 바탕으로 쓰는 동안은 남긴다. 할 일이 없는 날의 다섯에 PR 읽기 하나와 지우기 전의 확인 다섯이 더 나간다.
    assert.deepEqual(await h.round(), done({ open: open - 1, kept: 1 }), name);
    assert.deepEqual([h.github.sent.length, h.github.writes], [11, []], name);
    onto.state = 'closed';
    assert.deepEqual(await h.round(), done({ deleted: 1 }), name);
    assert.deepEqual(h.github.writes, [deleting(pull)], name);
    await opened.pop()!.close();
  }
});

test('바탕으로 쓰는 브랜치의 PR에서 닫기의 답을 잃으면 다시 읽어 닫힌 것을 세고, 브랜치는 남긴다', async () => {
  const h = await setup();
  const pull = h.github.plant(30 * DAY);
  h.github.plant(DAY, { user: { id: 1, login: 'fixture-human', type: 'User' }, base: { ref: pull.head.ref, repo: { id: REPO.id } } }, 'topic');
  h.github.after = route => { if (route.startsWith('PATCH')) throw new Error('fixture_lost'); };
  assert.deepEqual(await h.round(), done({ open: 1, closed: 1, kept: 1 }));
  assert.deepEqual([h.github.writes, h.github.has(pull), (await h.state()).pulls.length], [[closing(pull)], true, 1]);
});

test('번호로 읽은 답이 다른 PR이면 읽지 못한 것으로 보고, 그 번호로는 닫지도 지우지도 않는다', async () => {
  // 표식의 번호를 가를 때와 닫기 직전 모두다. 답은 닫을 때가 된 봇의 PR이다.
  for (const [name, wrong] of [['표식을 가를 때부터', 1], ['닫기 직전만', 2]] as const) {
    const h = await setup();
    const due = h.github.plant(31 * DAY);
    const other = h.github.plant(DAY, name === '표식을 가를 때부터' ? { user: { id: 1, login: 'fixture-human', type: 'User' } } : { state: 'closed', created_at: new Date(START - 31 * DAY).toISOString() });
    await h.mark('1001', other.number);
    let reads = 0;
    h.github.before = route => route.endsWith('/pulls/' + other.number) && route.startsWith('GET') && ++reads >= wrong ? json({ ...due, state: 'open' }) : undefined;
    const log = await h.round();
    assert.deepEqual([h.github.writes.filter(item => item === closing(other) || item === deleting(other)), other.state, h.github.has(other)], [[], wrong === 1 ? 'open' : 'closed', true], name);
    assert.deepEqual([log?.result, log?.code], ['failed', 'read_response_invalid'], name);
    assert.equal(reads, wrong, name);
    await opened.pop()!.close();
  }
});

// ---- 정지, 주기, 상한

test('정지 중에는 요청이 하나도 없고 차례도 쓰지 않아, 풀리면 하루를 기다리지 않고 한다. 원장을 못 읽어도 같다', async () => {
  const h = await setup();
  const pull = h.github.plant(30 * DAY);
  await h.stop();
  await h.step();
  await h.db.query("INSERT INTO front_stop_ledger(generation, phase, actor, recorded_at) VALUES (1, 'release_prepared', 'fixture_admin', 1), (1, 'released', 'fixture_admin', 1)");
  h.broken.stop = true;
  await h.step();
  assert.deepEqual([h.github.sent, h.logs], [[], []]);
  h.broken.stop = false;
  await h.step();
  assert.deepEqual(h.github.writes, [closing(pull), deleting(pull)]);
});

test('도는 사이 걸린 정지: 읽는 중이면 쓰기가 없고, 닫은 뒤면 지우지 않는다', async () => {
  for (const how of ['stop', 'unreadable'] as const) for (const [when, writes] of [[/state=open/, 0], [/GET .*\/pulls\/41$/, 0], [/^PATCH/, 1], [/GET .*\/git\/ref\//, 1]] as const) {
    const h = await setup();
    const pull = h.github.plant(30 * DAY);
    h.github.plant(30 * DAY);
    h.github.before = async route => {
      if (!when.test(route) || when.source === '^PATCH') return;
      if (how === 'stop') await prepareStop(h.store, 'fixture_admin'); else h.broken.stop = true;
    };
    // 닫기가 닿은 뒤에 건다.
    let after: Promise<unknown> | undefined;
    if (when.source === '^PATCH') h.github.before = async route => { if (route.includes('state=all')) after = how === 'stop' ? prepareStop(h.store, 'fixture_admin') : Promise.resolve(h.broken.stop = true); await after; };
    const log = await h.round();
    assert.deepEqual([h.github.writes, log?.result, h.github.has(pull)], [[closing(pull)].slice(0, writes), how === 'stop' ? 'stopped' : 'unreadable', true], how + ' ' + when);
    await opened.pop()!.close();
  }
});

test('주기: 처음 켠 때와 다시 뜬 때는 부르지 않고, 하루가 차면 한 번 돈다. 실패한 날도 다음 날을 기다린다', async () => {
  const h = await setup();
  h.github.plant(DAY);
  h.github.before = () => json({ message: 'x' }, 500);
  await h.step();
  assert.deepEqual([h.github.sent.length, h.logs], [1, [done({}, { result: 'failed', code: 'http_5xx' })]]);
  for (let hour = 0; hour < 23; hour++) { h.pass(EXPIRY_TICK_MS); h.restart(); await h.step(); }
  assert.equal(h.github.sent.length, 1);
  h.github.before = () => {};
  h.pass(EXPIRY_TICK_MS);
  // 두 봇이 함께 떠 있어도 그 날의 차례는 하나다.
  await Promise.all([h.step(), h.step()]);
  assert.deepEqual([h.github.sent.length, h.logs.length], [6, 2]);
});

test('한 번에 정한 수만 하고 나머지는 다음 날 한다. 늘 실패하는 것이 앞을 막지 않는다', async () => {
  const h = await setup();
  const pulls = Array.from({ length: EXPIRY_BATCH + 2 }, () => h.github.plant(31 * DAY));
  const stuck = new Set(h.github.pulls.map(pull => pull.head.ref));
  h.github.before = route => route.startsWith('DELETE') && [...stuck].some(ref => route.endsWith(ref)) ? json({}, 403) : undefined;
  const first = await h.round();
  assert.deepEqual([first?.closed, first?.failed, h.github.count(/^PATCH/)], [EXPIRY_BATCH, EXPIRY_BATCH, EXPIRY_BATCH]);
  const second = await h.round();
  assert.deepEqual([second?.closed, second?.failed, pulls.filter(pull => pull.state === 'open').length], [2, EXPIRY_BATCH, 0]);
  stuck.clear();
  await h.round(); await h.round();
  assert.deepEqual([pulls.filter(pull => h.github.has(pull)), (await h.state()).pulls], [[], []]);
});

test('한도에 걸리면 그 날은 멈춘다', async () => {
  const h = await setup();
  for (let n = 0; n < 3; n++) h.github.plant(31 * DAY);
  h.github.before = route => route.startsWith('PATCH') ? new Response('{}', { status: 429 }) : undefined;
  assert.deepEqual(await h.round(), done({ open: 3, failed: 1 }, { result: 'failed', code: 'rate_limited' }));
  assert.equal(h.github.count(/^PATCH/), 1);
});

test('목록에 오지 않은 열린 PR이 바탕으로 쓰는 브랜치도 남긴다. 지우기 직전에 묻고, 그 PR이 닫힌 다음 차례에 지운다', async () => {
  const human = { user: { id: 1, login: 'fixture-human', type: 'User' } };
  // 한 쪽을 채우지 않은 짧은 목록과, 100개를 채워 뒤가 잘린 목록 모두다.
  for (const [name, others] of [['짧은 목록', 0], ['가득 찬 목록', 99]] as const) {
    const h = await setup();
    const pull = h.github.plant(31 * DAY);
    const onto = h.github.plant(DAY, { ...human, base: { ref: pull.head.ref, repo: { id: REPO.id } } }, 'topic');
    for (let n = 0; n < others; n++) h.github.plant(10 * DAY, human, 'topic-' + n);
    h.github.before = route => route.includes('sort=created') ? json(h.github.pulls.filter(item => item.state === 'open' && item !== onto)) : undefined;
    assert.deepEqual(await h.round(), done({ open: 1, closed: 1, kept: 1 }), name);
    assert.deepEqual([h.github.writes, pull.state, h.github.has(pull), (await h.state()).pulls.map(([number]) => number)], [[closing(pull)], 'closed', true, [pull.number]], name);
    onto.state = 'closed';
    assert.deepEqual(await h.round(), done({ deleted: 1 }), name);
    assert.deepEqual([h.github.writes, (await h.state()).pulls], [[deleting(pull)], []], name);
    await opened.pop()!.close();
  }
});

test('목록이 100개로 가득 찬 날에도 바탕으로 쓰는 열린 PR이 없으면 그날 지운다. 다른 저장소가 바탕인 PR은 막지 않는다', async () => {
  const h = await setup();
  const pull = h.github.plant(31 * DAY);
  const human = { user: { id: 1, login: 'fixture-human', type: 'User' } };
  h.github.plant(DAY, { ...human, base: { ref: pull.head.ref, repo: { id: 9 } } }, 'topic');
  for (let n = 0; n < 99; n++) h.github.plant(DAY, human, 'topic-' + n);
  assert.deepEqual(await h.round(), done({ open: 1, closed: 1, deleted: 1 }));
  assert.deepEqual([h.github.writes, (await h.state()).pulls], [[closing(pull), deleting(pull)], []]);
});

test('바탕으로 쓰는 PR이 있는지 읽지 못하면 지우지 않고 다음 날 다시 묻는다: 200이 아님, 다음 쪽이 남음, 배열이 아님', async () => {
  for (const [code, answer] of [['read_http_206', () => json([], 206)], ['read_http_404', () => json({}, 404)], ['read_http_500', () => json([], 500)], ['read_rate_limited', () => json([], 429)],
    ['pull_list_incomplete', () => new Response('[]', { headers: nextPage })], ['read_response_invalid', () => json({ message: 'x' })], ['read_response_lost', () => { throw new Error('fixture_lost'); }]] as const) {
    const h = await setup();
    const pull = h.github.plant(31 * DAY);
    h.github.before = route => route.includes('&base=') ? answer() : undefined;
    assert.deepEqual(await h.round(), done({ open: 1, closed: 1, failed: 1 }, { result: 'failed', code }));
    assert.deepEqual([h.github.writes, h.github.has(pull)], [[closing(pull)], true], code);
    h.github.before = () => {};
    assert.deepEqual(await h.round(), done({ deleted: 1 }), code);
    await opened.pop()!.close();
  }
});

// GitHub이 다음 쪽이 있을 때 붙이는 표시.
const nextPage = { link: '<https://api.github.com/repositories/4242/pulls?page=2>; rel="next", <https://api.github.com/repositories/4242/pulls?page=3>; rel="last"' };

test('같은 브랜치를 머리로 쓰는 열린 PR이 덜 온 답에서 빠져도 지우지 않고, 온전한 답을 받은 차례에 가른다: 부분 응답, 다음 쪽이 남음', async () => {
  const human = { user: { id: 1, login: 'fixture-human', type: 'User' } };
  for (const [code, init] of [['read_http_206', { status: 206 }], ['pull_list_incomplete', { status: 200, headers: nextPage }]] as const) {
    const h = await setup();
    const pull = h.github.plant(31 * DAY);
    const sharing = h.github.plant(15 * DAY, { ...human, head: pull.head, base: { ref: 'release', repo: { id: REPO.id } } }, 'topic');
    for (let n = 0; n < 98; n++) h.github.plant(10 * DAY, human, 'topic-' + n);
    h.github.before = route => route.includes('&head=') ? new Response(JSON.stringify([pull]), init) : undefined;
    const log = await h.round();
    assert.deepEqual([h.github.writes, h.github.has(pull), (await h.state()).pulls.map(([number]) => number)], [[closing(pull)], true, [pull.number]], code);
    assert.deepEqual(log, done({ open: 1, closed: 1, failed: 1 }, { result: 'failed', code }));
    h.github.before = () => {};
    assert.deepEqual(await h.round(), done({ kept: 1 }), code);
    sharing.state = 'closed';
    assert.deepEqual(await h.round(), done({ deleted: 1 }), code);
    await opened.pop()!.close();
  }
});

test('가를 수 없으면 쓰지 않는다: App의 이름을 모름, 저장소가 다르거나 공개임, 토큰이 요청과 다름, 목록의 꼴이 다름', async () => {
  const good = { id: REPO.id, full_name: NAME, private: true, visibility: 'private' };
  const cases: [string, (github: Knowledge) => void][] = [
    ['author_unknown', github => { github.installation = { id: 900 }; }], ['author_unknown', github => { github.installation = { id: 900, app_slug: 7 }; }],
    ['repository_mismatch', github => { github.repository = { ...good, id: 9 }; }], ['repository_mismatch', github => { github.repository = { ...good, full_name: 'ukyi-app/other' }; }],
    ['repository_public', github => { github.repository = { ...good, private: false, visibility: 'public' }; }],
    ['permission_mismatch', github => { github.tokenOverride = asked => json({ token: 'ghs_fixturewrong', expires_at: new Date(github.clock + 3_600_000).toISOString(), permissions: { ...asked.permissions, administration: 'write' }, repositories: [{ id: REPO.id, full_name: NAME }] }, 201); }],
    ['unknown', github => { github.before = route => route.includes('state=open') ? json([{ ...github.pulls[0], state: 'odd' }]) : undefined; }],
  ];
  for (const [code, change] of cases) {
    const h = await setup();
    h.github.plant(40 * DAY);
    change(h.github);
    assert.deepEqual([(await h.round())?.code, h.github.writes], [code, []]);
    await opened.pop()!.close();
  }
});

// ---- 허용 목록

test('허용 목록: 지식 저장소의 닫기와 그 꼴의 브랜치 지우기만 열리고, 본문은 정확히 하나다. 다른 저장소면 토큰도 받지 않는다', async () => {
  const branch = branchOf(1);
  assert.ok(writerRouteAllowed('PATCH', R + '/pulls/41') && writerRouteAllowed('DELETE', R + '/git/refs/heads/' + branch));
  for (const [method, path] of [['PATCH', '/repos/ukyi-app/olive-knowledge2/pulls/41'], ['PATCH', '/repos/ukyi-app/other/pulls/41'], ['PATCH', '/repos/other/olive-knowledge/pulls/41'], ['PATCH', R + '/pulls/0'], ['PATCH', R + '/pulls/41/merge'], ['PATCH', R + '/pulls/41?x=1'], ['PATCH', R + '/issues/41'],
    ['DELETE', '/repos/ukyi-app/other/git/refs/heads/' + branch], ['DELETE', R + '/git/refs/heads/main'], ['DELETE', R + '/git/refs/heads/' + branch + '/x'], ['DELETE', R + '/git/refs/heads/' + branch.slice(0, -1)], ['DELETE', R + '/git/refs/heads/bot/change/' + 'a'.repeat(32) + '/g1'], ['DELETE', R], ['DELETE', R + '/pulls/41']] as const) assert.equal(writerRouteAllowed(method, path), false, method + ' ' + path);
  // 목록은 지식 저장소의 첫 쪽만 읽는다.
  const list = '/pulls?state=open&sort=created&direction=asc&per_page=100';
  assert.doesNotThrow(() => assertAllowed('GET', R + list));
  for (const path of [R + list + '&page=2', '/repos/ukyi-app/other' + list, R + '2' + list]) assert.throws(() => assertAllowed('GET', path), Denied, path);
  // 지우기 직전의 물음은 이 저장소의 그 꼴 브랜치 하나에만, 열린 PR 한 건만 묻는다.
  const onto = (ref: string, state = 'open', tail = '&per_page=1') => '/pulls?state=' + state + '&base=' + ref + tail;
  assert.ok(writerRouteAllowed('GET', R + onto(branch)));
  for (const path of ['/repos/ukyi-app/other' + onto(branch), '/repos/other/olive-knowledge' + onto(branch), R + '2' + onto(branch), R + onto('main'), R + onto(branch.slice(0, -1)), R + onto(branch + '0'), R + onto(branch + '/x'), R + onto('bot/change/' + 'a'.repeat(32) + '/g1'),
    R + onto(branch, 'all'), R + onto(branch, 'closed'), R + onto(branch, 'open', ''), R + onto(branch, 'open', '&per_page=100'), R + onto(branch, 'open', '&per_page=1&page=2')]) assert.equal(writerRouteAllowed('GET', path), false, path);
  assert.equal(writerBodyAllowed('PATCH', R + '/pulls/41', { state: 'closed' }), true);
  for (const body of [{ state: 'open' }, { state: 'closed', title: 'x' }, { state: 'closed', base: 'main' }, { title: 'x' }, {}, undefined, null, { sha: 'a'.repeat(40), force: false }]) assert.equal(writerBodyAllowed('PATCH', R + '/pulls/41', body), false, JSON.stringify(body));
  assert.deepEqual([{}, { sha: 'x' }, undefined].map(body => writerBodyAllowed('DELETE', R + '/git/refs/heads/' + branch, body)), [true, false, false]);

  const target = { key: { changeId: 'a'.repeat(32), generation: 1 }, repoId: REPO.id };
  const io = (github: FakeGitHub, fullName: string) => createGitHubWriter({ app: { appId: '1', privateKey: FAKE_APP_KEY }, receipts: new PublicReceipts(), send: github.send, now: () => github.clock, authorizeWrite: async () => {},
    repositories: async () => ({ id: REPO.id, fullName, installationId: REPO.installationId, baseBranches: ['main'] }) }).expiry;
  const github = new Knowledge();
  const denied = { kind: 'not_sent', code: 'route_denied' };
  for (const [name, number, ref] of [['ukyi-app/other', 41, branch], [NAME, 0, 'main'], [NAME, 1.5, branch + '/../../main']] as const) {
    assert.deepEqual([await io(github, name).closePull({ target, number }), await io(github, name).deleteBranch({ target, number, branch: ref, sha: 'a'.repeat(40) })], [denied, denied], name);
  }
  assert.deepEqual(github.sent, []);
});

// ---- 시한과 종료

test('종료와 시한: 도는 요청을 끊고 곧 끝나며, 그 뒤로 새 요청이 없다. 다음 차례가 잇는다', async () => {
  for (const [code, ports] of [['stopping', {}], ['timeout', { runMs: 300 }]] as const) for (const at of [/state=open/, /^PATCH/]) {
    const github = new Knowledge();
    const h = await setup({ ...ports, send: (input, init) => {
      const route = (init?.method ?? 'GET') + ' ' + String(input);
      if (!at.test(route)) return github.fetch(input, init);
      if (code === 'stopping') setTimeout(() => h.stopping.abort(), 20);
      return new Promise((_, reject) => { init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }); });
    } });
    github.clock = h.github.clock;
    const pull = github.plant(30 * DAY);
    github.plant(30 * DAY);
    const started = Date.now();
    await h.step();
    assert.ok(Date.now() - started < 3_000);
    const sent = github.sent.length;
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual([github.sent.length, github.writes, h.logs.map(item => item.code), pull.state], [sent, [], [code], 'open']);
    // 멈춘 봇은 다시 불려도 시작하지 않는다.
    h.pass(DAY);
    if (code === 'stopping') { await h.step(); assert.equal(github.sent.length, sent); }
    await opened.pop()!.close();
  }
});

// ---- 남기는 것과 조립

const CANARY = '표식QZX7제목';
test('제목, 본문, 브랜치와 오류의 글은 기록과 DB에 없다. 남는 것은 수와 PR 번호와 고정된 이름이다', async () => {
  const h = await setup();
  const text = { title: CANARY, body: CANARY };
  const first = h.github.plant(30 * DAY, text);
  const all: string[] = [];
  const rounds = [() => {}, () => { h.github.before = route => /^(PATCH|DELETE)/.test(route) ? json({ message: CANARY }, 422) : undefined; }, () => { h.github.before = () => { throw new Error(CANARY); }; },
    () => { h.github.before = route => route.includes('/pulls') ? json({ message: CANARY, state: CANARY }) : undefined; }, () => { h.github.before = () => {}; h.github.after = route => { if (/^(PATCH|DELETE)/.test(route)) throw new Error(CANARY); }; }];
  for (const prepare of rounds) { prepare(); h.github.plant(30 * DAY, text); all.push(JSON.stringify(await h.round())); }
  assert.ok(first.state === 'closed' && h.github.count(/^PATCH/) > 0);
  const rows = (await h.db.query<{ row: string }>('SELECT row_to_json(t)::text AS row FROM controls t')).rows.map(item => item.row);
  assert.ok(rows.length > 0);
  for (const item of [...all, ...rows]) for (const hidden of [CANARY, encodeURIComponent(CANARY), 'bot/change', '제목', 'lessons/']) assert.ok(!item.includes(hidden), item);
  for (const item of all) assert.match((JSON.parse(item) as { code?: string }).code ?? 'none', /^[a-z0-9_]{1,60}$/);
});

// 어제 돈 것으로 적어 두고 봇을 띄운다.
async function entry(on: boolean, hold: (...args: Parameters<typeof fetch>) => Promise<Response> | undefined = () => undefined) {
  const local = await localDatabase();
  opened.push(local.pg as PGlite);
  const github = new Knowledge();
  github.clock = Date.now();
  const pull = github.plant(EXPIRY_AGE_MS + DAY, { title: CANARY });
  await local.db.query("INSERT INTO controls(key, value) VALUES ('front-remember-expiry', $1)", [JSON.stringify({ at: Date.now() - DAY, seen: 0, pulls: [] })]);
  const trace = new Trace();
  const live = await boot(local.db, publisherConfig(on ? { frontRemember: { app: { appId: '2', privateKey: FAKE_APP_KEY }, repositoryId: REPO.id } } : {}), trace, { send: (input, init) => hold(input, init) ?? github.fetch(input, init), stopTimeoutMs: 20_000 });
  return { github, pull, trace, live };
}
const ours = (github: Knowledge) => github.sent.filter(item => item.path.includes('olive-knowledge') || item.path.startsWith('/app/'));

test('진입점: 켠 봇은 하루가 찬 차례를 돌리고, 기록과 지표에 제목이 없다', async () => {
  const e = await entry(true);
  try {
    await waitFor(() => e.trace.count('front_remember_expiry') === 1);
    assert.deepEqual([e.github.writes, e.pull.state], [[closing(e.pull), deleting(e.pull)], 'closed']);
    const metrics = await (await fetch('http://127.0.0.1:' + e.live.publisher.ports.app + '/metrics')).text();
    assert.match(metrics, /^homelab_bot_gateway_connected/m);
    assert.ok(!metrics.includes(CANARY));
    assert.ok(!JSON.stringify(e.trace.events).includes(CANARY));
  } finally { await e.live.close(); }
});

test('진입점: 멈출 때 도는 요청을 끊어 종료가 그 시한을 기다리지 않는다', async () => {
  const e = await entry(true, (input, init) => String(input).includes('state=open') ? new Promise((_, reject) => { init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }); }) : undefined);
  await waitFor(() => e.github.count(/^GET .*olive-knowledge$/) === 1);
  const from = Date.now();
  await e.live.close();
  assert.ok(Date.now() - from < 5_000);
  assert.deepEqual([e.github.writes, e.trace.events.filter(item => item.name === 'front_remember_expiry').map(item => (item.detail as { code: string }).code)], [[], ['stopping']]);
});

test('진입점: 끈 봇은 30일이 지난 PR이 있고 하루가 찼어도 GitHub 요청과 기록이 없다', async () => {
  const e = await entry(false);
  try {
    await waitFor(() => e.trace.count('commands_registered') === 1);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.deepEqual([ours(e.github), e.trace.events.filter(item => item.name.startsWith('front_remember')), e.pull.state], [[], [], 'open']);
  } finally { await e.live.close(); }
});

// ---- 하루 글의 "배운 것" 원본

const LISTING = ['GET /installation', 'POST /app/installations/900/access_tokens', 'GET ', 'POST /app/installations/900/access_tokens', 'GET /pulls?state=open&sort=created&direction=asc&per_page=100'];
const routes = (github: Knowledge) => ours(github).map(item => item.method + ' ' + item.path.replace(R, ''));

test('하루 글의 원본: 읽기 다섯으로 봇의 열린 PR만 번호와 닫힐 때로 돌려주고, 읽지 못하면 빈 목록이 아니라 던진다', async () => {
  const github = new Knowledge();
  github.clock = START;
  const stopping = new AbortController();
  const source = rememberedSource({ source: { app: { appId: '1', privateKey: FAKE_APP_KEY }, repositoryId: REPO.id }, send: github.fetch, now: () => START, shutdown: stopping.signal });
  assert.deepEqual(await source.read(), { pulls: [], more: false });
  const mine = [github.plant(29 * DAY, { title: CANARY }), github.plant(DAY)];
  const human = github.plant(DAY, { user: { id: 1, login: 'fixture-human', type: 'User' } });
  github.plant(DAY, {}, 'feature/a');
  github.plant(DAY, { state: 'closed' });
  github.sent = [];
  assert.deepEqual(await source.read(), { more: false, pulls: mine.map(pull => ({ number: pull.number, openedAt: Date.parse(pull.created_at), closesAt: Date.parse(pull.created_at) + EXPIRY_AGE_MS })) });
  assert.deepEqual([routes(github), github.writes], [LISTING, []]);

  // 한 쪽이 가득 차면 더 있을 수 있다고 함께 알리고, 거기에 봇의 것이 없으면 없다고 하지 않는다.
  const full = (row: Row) => { github.before = route => route.includes('state=open') ? json(Array.from({ length: 100 }, () => row)) : undefined; };
  full(mine[0]!);
  const many = await source.read();
  assert.deepEqual([many.pulls.length, many.more], [100, true]);
  for (const [change, reason] of [
    [() => { github.before = route => route.includes('state=open') ? json({}, 500) : undefined; }, /./],
    [() => { full(human); }, /list_full/],
    [() => { github.before = () => {}; github.installation = { id: 900 }; }, /author_unknown/],
  ] as const) { change(); await assert.rejects(source.read(), reason); }
  github.sent = [];
  stopping.abort();
  await assert.rejects(source.read());
  assert.deepEqual(github.sent, []);
});

// 어제 회차를 만들어 두어 오늘 글이 바로 나오게 한다. 30일 정리는 하루가 차지 않아 돌지 않으므로 지식 저장소의 요청은 모두 하루 글의 것이다.
async function noteOf(on: boolean) {
  await mkdir('.local', { recursive: true });
  const local = await localDatabase();
  opened.push(local.pg as PGlite);
  const github = new Knowledge();
  github.clock = Date.now();
  github.plant(40 * DAY, { title: CANARY });
  const time = briefingTime();
  await stageBriefing(local.db, publisherConfig(), time, 1);
  const { dir } = await initLedger('front-remember-note');
  const trace = new Trace();
  const live = await boot(local.db, publisherConfig({ memory: { ledgerDir: dir, acceptGeneration: null }, briefing: { time, timezone: 'UTC' }, ...(on ? { frontRemember: { app: { appId: '2', privateKey: FAKE_APP_KEY }, repositoryId: REPO.id } } : {}) }), trace,
    { ledger: new ProbeLedger(ledgerAt(dir, local.db), trace), observations: [], send: async (input, init) => {
      if (!/olive-knowledge|\/app\/installations/.test(String(input))) throw new Error('fixture_offline');
      return github.fetch(input, init);
    } });
  try {
    await waitFor(() => live.rest.sent.length === 1);
    await new Promise(resolve => setTimeout(resolve, 300));
    const metrics = await (await fetch('http://127.0.0.1:' + live.publisher.ports.app + '/metrics')).text();
    const rows = (await local.db.query<{ row: string }>("SELECT row_to_json(t)::text AS row FROM controls t UNION ALL SELECT row_to_json(r)::text FROM briefing_runs r UNION ALL SELECT row_to_json(o)::text FROM briefing_observations o UNION ALL SELECT row_to_json(a)::text FROM audit a")).rows.map(item => item.row);
    return { note: live.rest.sent[0]!.content, github, kept: [metrics, ...rows, ...trace.events.filter(item => item.name !== 'discord_send').map(item => JSON.stringify(item))] };
  } finally { await live.close(); await closeLedgers(); await rm(dir, { recursive: true, force: true }); }
}

test('진입점: 켠 봇의 하루 글은 읽기 다섯으로 "배운 것"을 싣고, 끈 봇은 GitHub 요청 없이 그 줄만 빠진 같은 글을 보낸다', async () => {
  const off = await noteOf(false), on = await noteOf(true);
  const body = ['→ 기다리는 PR: homelab, homelab-bot 저장소의 PR은 확인하지 못했어요.', '→ 밤사이: 밤사이 경보는 확인하지 못했어요.',
    '→ 살펴본 것: 백업은 확인하지 못했어요. 인증서는 확인하지 못했어요. 디스크는 확인하지 못했어요. 예약 작업은 확인하지 못했어요.', '→ 계정: 계정 상태는 확인하지 못했어요.'];
  // 어제 회차는 보내지 못한 날로 적힌다. 날짜와 시각은 봇이 뜬 때를 따르므로 두 글이 다를 수 있어 글마다 따로 읽는다.
  const delivery = (note: string) => {
    const last = note.split('\n\n').at(-1)!;
    assert.match(last, /^→ 글 배달: \d+월 \d+일 글은 보내지 못했어요\./);
    return last;
  };
  assert.equal(off.note, ['**확인된 할 일은 없지만, 확인하지 못한 것이 8개 있어요.**', ...body, delivery(off.note)].join('\n\n'));
  assert.deepEqual(ours(off.github), []);
  assert.equal(on.note, ['**봐 주실 PR이 1개 있어요. 확인하지 못한 것도 8개 있어요.**', '→ 배운 것: 병합을 기다리는 PR 1개(#41). 병합하시면 기억해요. #41은 곧 닫혀요.', ...body, delivery(on.note)].join('\n\n'));
  assert.deepEqual([routes(on.github), on.github.writes], [LISTING, []]);
  for (const item of on.kept) assert.ok(!item.includes(CANARY) && !item.includes('#41') && !/"(pull|number)":\s*41\b/.test(item), item);
});
