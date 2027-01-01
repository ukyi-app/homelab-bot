import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { PGlite } from '@electric-sql/pglite';
import { rememberedSource } from '../src/briefing-remembered.js';
import type { Database } from '../src/database.js';
import { createLearnPull } from '../src/front-learn-pull.js';
import type { LearnPullState } from '../src/front-learn-pull-state.js';
import type { LearnedNote, LearnedRead } from '../src/front-learn-types.js';
import { FrontRememberExpiry } from '../src/front-remember-expiry.js';
import { LEARNED_PATH, LEARNED_TOP, learnedLine, parseLearned } from '../src/learned-file.js';
import { commitStop, prepareStop } from '../src/stop-ledger.js';
import { FAKE_APP_KEY, FakeGitHub, REPO } from './change-github-fake.js';
import { fixture, localDatabase } from './helpers.js';

// 배운 문장을 아침마다 PR 하나로 올리는 길. 가짜 GitHub과 가짜 올리브와 PGlite로 본다. 네트워크를 쓰지 않고, 문장과 키와 번호는 지어낸 것이다.
const opened: { close(): Promise<void> }[] = [];
afterEach(async () => { for (const db of opened.splice(0)) await db.close(); });

const NAME = 'ukyi-app/olive-knowledge';
const R = '/repos/' + NAME;
const DAY = 86_400_000;
const MINUTE = 60_000;
const kst = (day: number, hour: number, minute = 0) => Date.UTC(2027, 0, day, hour - 9, minute);
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const job = (n: number) => uuid(900_000 + n);
const CANARY = '지어낸 온실';
const note = (n: number, extra: Partial<LearnedNote> = {}): LearnedNote => {
  const said_at = extra.said_at ?? kst(10, 12) + n;
  return { note_id: uuid(n), input_job_ids: [job(n)], said_at, expires_at: said_at + 30 * DAY, kind: 'rule', grade: 'said', replaces: null, sentence: CANARY + ' 문장 ' + n + '번이다.', ...extra };
};
const textOf = (...notes: LearnedNote[]) => LEARNED_TOP + notes.map(item => learnedLine(item)!.text + '\n').join('');

const BOT = { id: 777, login: 'fixture-writer[bot]', type: 'Bot' };
const HUMAN = { id: 5, login: 'fixture-owner', type: 'User' };
class Knowledge extends FakeGitHub {
  override repoFullName = NAME;
  before: (route: string) => Promise<Response | void> | Response | void = () => {};
  after: (route: string) => Promise<void> | void = () => {};
  readonly fetch: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const path = url.pathname + url.search;
    const method = init.method ?? 'GET';
    init.signal?.throwIfAborted();
    const early = await this.before(method + ' ' + path.replace(R, ''));
    const own = early ?? this.own(method, path, init);
    if (own) this.sent.push({ method, path, authorization: '', body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined, init });
    const answer = own ?? await this.send(input, init);
    // 열린 PR의 머리는 브랜치를 따라간다.
    for (const pull of this.pulls) if (pull.state === 'open') pull.head.sha = this.refs.get('heads/' + pull.head.ref) ?? pull.head.sha;
    await this.after(method + ' ' + path.replace(R, ''));
    return answer;
  };
  private own(method: string, path: string, init: RequestInit): Response | undefined {
    if (method === 'GET' && path === R + '/installation') return json({ id: REPO.installationId, app_slug: 'fixture-writer' });
    if (method === 'GET' && path === R) return json({ id: REPO.id, full_name: NAME, private: true, visibility: 'private' });
    if (path.startsWith(R + '/pulls?state=open&sort=created')) return json(this.pulls.filter(pull => pull.state === 'open'));
    const pull = /\/pulls\/(\d+)$/.exec(path);
    if (method === 'PATCH' && pull) {
      const row = this.pulls.find(item => item.number === Number(pull[1]))!;
      if (!row.merged_at) row.state = (JSON.parse(String(init.body)) as { state: 'closed' }).state;
      return json(row);
    }
    return undefined;
  }
  // 만든 이는 쓰기 App의 봇이다.
  override addPull(values: Parameters<FakeGitHub['addPull']>[0]) { return super.addPull({ user: BOT, created_at: new Date(this.clock).toISOString(), ...values } as typeof values); }
  get writes() { return this.mutations().map(item => item.method + ' ' + item.path.slice(R.length)); }
  files(ref: string): Record<string, string> { return Object.fromEntries(this.leaves(this.commits.get(this.refs.get('heads/' + ref)!)!.tree).map(leaf => [leaf.path, this.blobs.get(leaf.blobSha)!.toString()])); }
  put(ref: string, change: Record<string, string>, drop: string[] = []) {
    const head = this.refs.get('heads/' + ref)!;
    const files = { ...this.files(ref), ...change };
    for (const path of drop) delete files[path];
    this.refs.set('heads/' + ref, this.commitFiles(files, [head]).sha);
    for (const pull of this.pulls) if (pull.state === 'open' && pull.head.ref === ref) pull.head.sha = this.refs.get('heads/' + ref)!;
  }
  get open() { return this.pulls.filter(pull => pull.state === 'open'); }
  merge(number: number) {
    const pull = this.pulls.find(item => item.number === number)!;
    this.put('main', { [LEARNED_PATH]: this.files(pull.head.ref)[LEARNED_PATH]! });
    Object.assign(pull, { state: 'closed', merged_at: '2027-01-11T00:00:00Z' });
  }
  close(number: number) { this.pulls.find(item => item.number === number)!.state = 'closed'; }
}

// 묻는 길의 계약을 지키는 가짜 올리브. 닫으라고 한 번호는 notes에서 빠지고, erase는 물은 번호에서만 고른다.
class Olive {
  ledger = 'a'.repeat(64);
  notes: LearnedNote[] = [];
  erase = new Set<string>();
  asked: { rejected: readonly string[]; ask: readonly string[] }[] = [];
  refused = new Set<string>();
  answer: (at: number) => LearnedRead | undefined | Promise<LearnedRead | undefined> = () => undefined;
  constructor(private readonly now: () => number) {}
  readonly fetch = async (asked: { rejected: readonly string[]; ask: readonly string[] }): Promise<LearnedRead> => {
    for (const list of [asked.rejected, asked.ask]) assert.deepEqual(list, [...new Set(list)].sort());
    assert.ok(asked.rejected.length <= 20 && asked.ask.length <= 40);
    this.asked.push(asked);
    const early = await this.answer(this.asked.length);
    if (early) return early;
    for (const id of asked.rejected) this.refused.add(id);
    return { kind: 'bundle', bundle: { v: 1, ledger: this.ledger, notes: this.notes.filter(item => !this.refused.has(item.note_id) && !this.erase.has(item.note_id) && item.expires_at > this.now()), erase: asked.ask.filter(id => this.erase.has(id)) } };
  };
}

async function setup(main: string | null = LEARNED_TOP) {
  const local = await localDatabase();
  opened.push(local.pg as PGlite);
  const f = await fixture(local.db, { start: kst(11, 8, 39) });
  const github = new Knowledge();
  const seed = github.commitFiles({ 'INDEX.md': '# 색인\n', 'lessons/always/tone.md': '늘 읽는 글\n', 'runbooks/a.md': '다른 글\n', ...(main === null ? {} : { [LEARNED_PATH]: main }) });
  github.refs.set('heads/main', seed.sha);
  github.clock = f.now();
  const olive = new Olive(f.now);
  const logs: Record<string, unknown>[] = [];
  const stopping = new AbortController();
  // 상태를 적기 직전과 직후에 끼어든다. 죽은 봇은 DB에도 아무것도 하지 못한다.
  const hooks: { save: (when: 'before' | 'after') => void; any: () => void } = { save: () => {}, any: () => {} };
  const query: Database['query'] = async (sql, params) => {
    hooks.any();
    const saving = sql.startsWith('UPDATE controls');
    if (saving) hooks.save('before');
    const result = await local.db.query(sql, params);
    if (saving) hooks.save('after');
    return result as never;
  };
  const make = () => createLearnPull({ db: { query, transaction: local.db.transaction }, gate: f.gate, source: { app: { appId: '1', privateKey: FAKE_APP_KEY }, repositoryId: REPO.id }, briefing: { time: '08:50', timezone: 'Asia/Seoul' },
    learned: olive, now: f.now, log: (event, fields) => { logs.push({ event, ...fields }); }, send: github.fetch, shutdown: stopping.signal });
  let learn = make();
  const go = (at: number) => { f.advance(at - f.now()); f.policy.confirmedAt = f.now(); github.clock = f.now(); };
  // 눈금 하나. 앞 눈금의 요청은 지운다.
  const tick = async (at?: number) => { if (at !== undefined) go(at); github.sent = []; olive.asked = []; logs.length = 0; await learn.loops[0]!.step(); return logs[0]; };
  const state = async () => (await local.db.query<{ value: LearnPullState }>("SELECT value FROM controls WHERE key = 'front-learn-pull'")).rows[0]?.value;
  // 관리자가 그 말을 잊으라고 했다.
  const forget = async (n: number) => {
    await local.db.query("INSERT INTO front_input_jobs(job_id,message_id,guild_id,channel_id,scope_kind,actor_id,source,source_ref,source_digest,received_at,expires_at,stop_generation,request_digest,state,created_at) VALUES ($1,$2,'g','c','channel','a','admin',$3,$4,0,604800000,0,$4,'open',0)",
      [job(n), 'm' + n, 'front-raw/' + job(n), 'a'.repeat(64)]);
    await local.db.query("INSERT INTO front_input_forgets(job_id,input_job_id,request_message_id,cause,request_digest,state,created_at) VALUES ($1,$2,'f','asked',$3,'open',0)", [uuid(800_000 + n), job(n), 'a'.repeat(64)]);
  };
  const shown = () => github.open.map(pull => github.files(pull.head.ref)[LEARNED_PATH]);
  return { db: local.db, f, github, olive, logs, stopping, hooks, go, tick, state, forget, shown, note: () => learn.note!(), make, restart: () => { learn = make(); } };
}
type World = Awaited<ReturnType<typeof setup>>;
// 첫 아침에 PR 하나를 올려 둔 세계.
async function withPull(...notes: LearnedNote[]) {
  const h = await setup();
  h.olive.notes = notes;
  assert.equal((await h.tick(kst(11, 8, 40)))?.result, 'opened');
  return h;
}

// ---- 하루 차례

test('첫 아침: 8시 40분에 문장 둘을 PR 하나로 올린다. 바뀐 파일은 하나이고, 기록과 상태에는 문장이 없다', async () => {
  const h = await setup();
  h.olive.notes = [note(1), note(2, { grade: 'arranged', kind: 'cause' })];
  assert.deepEqual([await h.tick(), await h.state(), h.github.sent], [undefined, undefined, []]);
  assert.deepEqual(await h.tick(kst(11, 8, 40)), { event: 'front_learn_pull', turn: 'morning', result: 'opened', notes: 2 });
  const [pull] = h.github.open;
  const ref = pull!.head.ref;
  assert.match(ref, /^bot\/change\/c[0-9a-f]{24}$/);
  assert.deepEqual(h.github.writes, ['POST /git/blobs', 'POST /git/trees', 'POST /git/commits', 'POST /git/refs', 'POST /pulls']);
  assert.deepEqual(h.github.mutations(/\/pulls$|commits$/).map(item => { const { title, body, message, base, draft } = item.body as Record<string, unknown>; return { title, body, message, base, draft }; }), [
    { title: undefined, body: undefined, message: '대화에서 배운 것', base: undefined, draft: undefined },
    { title: '대화에서 배운 것', message: undefined, base: 'main', draft: false, body: [
      '올리브가 관리자와 나눈 대화에서 배운 문장입니다. 아침마다 이 PR에 더하고, 30일이 지난 문장은 뺍니다.', '',
      '병합하면 계속 기억합니다. 병합하지 않고 닫으면 여기 있는 문장은 쓰지 않고 다시 올리지 않습니다. "올리브가 정리한 말"은 관리자가 직접 쓴 말이 아니니 맞는지 봐 주세요.'].join('\n') }]);
  assert.deepEqual(h.github.files(ref), { ...h.github.files('main'), [LEARNED_PATH]: textOf(...h.olive.notes) });
  assert.deepEqual(h.github.commits.get(h.github.refs.get('heads/' + ref)!)!.parents, [h.github.refs.get('heads/main')]);
  const state = (await h.state())!;
  assert.deepEqual({ ...state, base: null }, { v: 1, date: '2027-01-11', day: '2027-01-11', attempts: 1, ledger: h.olive.ledger, pull: pull!.number, branch: ref, head: pull!.head.sha, base: null, notes: [uuid(1), uuid(2)],
    added: [uuid(1), uuid(2)], rejected: [], next: null, problem: null, withheld: 0 });
  assert.ok(!JSON.stringify([h.logs, (await h.db.query('SELECT * FROM controls')).rows, (await h.db.query('SELECT * FROM audit')).rows]).includes(CANARY));
  // 그날은 다시 하지 않는다.
  assert.deepEqual([await h.tick(kst(11, 8, 41)), h.github.sent], [undefined, []]);
});

test('다음 아침: 같은 PR에 커밋을 더하고, 바뀐 것이 없으면 쓰지 않고, 기한이 지난 문장은 뺀다', async () => {
  const h = await withPull(note(1));
  const [pull] = h.github.open;
  const first = pull!.head.sha;
  h.olive.notes.push(note(2));
  assert.equal((await h.tick(kst(12, 8, 40)))?.result, 'extended');
  assert.deepEqual(h.github.writes, ['POST /git/blobs', 'POST /git/trees', 'POST /git/commits', 'PATCH /git/refs/heads/' + pull!.head.ref]);
  assert.deepEqual([h.github.pulls.length, h.shown(), h.github.commits.get(pull!.head.sha)!.parents], [1, [textOf(note(1), note(2))], [first]]);
  assert.deepEqual([(await h.state())!.added, (await h.state())!.notes], [[uuid(2)], [uuid(1), uuid(2)]]);
  assert.equal((await h.tick(kst(13, 8, 40)))?.result, 'unchanged');
  assert.deepEqual([h.github.writes, (await h.state())!.added], [[], []]);
  // 1번만 기한이 지났다. 그날의 아침까지는 그대로 둔다.
  h.olive.notes = [note(1, { said_at: kst(13, 9) - 30 * DAY }), note(2)];
  assert.equal((await h.tick(kst(13, 20)))?.result, 'kept');
  assert.equal((await h.tick(kst(14, 8, 40)))?.result, 'extended');
  assert.deepEqual(h.shown(), [textOf(note(2))]);
});

test('기한: 묶음에 아직 있어도 쓰는 때에 기한이 지났으면 올리지 않는다', async () => {
  const h = await setup();
  const old = note(1, { said_at: kst(11, 8, 40) - 30 * DAY });
  h.olive.answer = () => ({ kind: 'bundle', bundle: { v: 1, ledger: h.olive.ledger, notes: [old, note(2)], erase: [] } });
  assert.equal((await h.tick(kst(11, 8, 40)))?.result, 'opened');
  assert.deepEqual(h.shown(), [textOf(note(2))]);
});

test('병합되면 새로 시작한다: main에 든 문장은 다시 올리지 않고 거절로 알리지도 않으며, 새 문장이 있을 때만 새 PR을 연다', async () => {
  const h = await withPull(note(1));
  h.github.merge(h.github.open[0]!.number);
  assert.equal((await h.tick(kst(12, 8, 40)))?.result, 'nothing');
  assert.deepEqual([h.github.writes, (await h.state())!.pull, h.olive.refused.size], [[], null, 0]);
  h.olive.notes.push(note(2));
  assert.equal((await h.tick(kst(13, 8, 40)))?.result, 'opened');
  assert.deepEqual([h.shown(), h.github.pulls.length, h.olive.refused.size], [[textOf(note(1), note(2))], 2, 0]);
});

test('꺼져 있던 봇은 뜬 뒤 그날 안에 하고, 날이 바뀌면 앞 날의 것을 하지 않는다', async () => {
  const h = await setup();
  h.olive.notes = [note(1)];
  assert.deepEqual([await h.tick(kst(12, 0, 5)), h.github.sent], [undefined, []]);
  assert.equal((await h.tick(kst(12, 23, 50)))?.result, 'opened');
});

// ---- 모르면 쓰지 않는다

test('모름: 묶음이나 main이나 PR을 읽지 못하면 쓰기가 0번이고, 3분 간격으로 세 번 해 보고 그날은 그친다', async () => {
  const bad: [string, (h: World) => void][] = [
    ['답 없음', h => { h.olive.answer = () => ({ kind: 'unknown' }); }],
    ['대조 중', h => { h.olive.answer = () => ({ kind: 'held' }); }],
    ['마지막에 모름', h => { h.olive.answer = at => at === 2 ? { kind: 'unknown' } : undefined; }],
    ['main의 끝', h => { h.github.before = route => route.includes('/git/ref/heads/main') ? json({}, 500) : undefined; }],
    ['main의 글', h => { h.github.before = route => route.includes('/git/blobs/') ? json({}, 500) : undefined; }],
    ['덜 온 목록', h => { h.github.before = route => { const sha = /git\/trees\/(\w+)/.exec(route)?.[1]; if (sha) h.github.truncated.add(sha).add(sha + ':flat'); }; }],
    ['PR', h => { h.github.before = route => /^GET \/pulls\/\d+$/.test(route) ? json({}, 500) : undefined; }],
    ['없는 PR', h => { h.github.before = route => /^GET \/pulls\/\d+$/.test(route) ? json({}, 404) : undefined; }],
    ['어긋난 파일', h => { h.github.put('main', { [LEARNED_PATH]: LEARNED_TOP + '- 손으로 적은 줄\n' }); }],
    ['다른 저장소', h => { h.github.before = route => route === 'GET ' ? json({ id: 9, full_name: NAME, private: true, visibility: 'private' }) : undefined; }],
  ];
  for (const [name, break_] of bad) {
    const h = await withPull(note(1));
    h.olive.notes.push(note(2));
    break_(h);
    for (const [minute, tries] of [[40, 1], [42, 1], [43, 2], [45, 2], [46, 3], [49, 3]] as const) {
      await h.tick(kst(12, 8, minute));
      assert.deepEqual([h.github.writes, (await h.state())!.attempts, (await h.state())!.problem, (await h.state())!.date], [[], tries, 'failed', '2027-01-11'], name + ' ' + minute);
    }
    assert.deepEqual([h.shown().length, h.github.pulls.length, h.olive.refused.size], [1, 1, 0], name);
    await opened.pop()!.close();
  }
});

test('두 번째 시도에서 되면 그날의 일을 마친다', async () => {
  const h = await setup();
  h.olive.notes = [note(1)];
  h.olive.answer = at => at === 1 ? { kind: 'held' } : undefined;
  assert.equal((await h.tick(kst(11, 8, 40)))?.code, 'unknown');
  h.olive.answer = () => undefined;
  assert.equal((await h.tick(kst(11, 8, 43)))?.result, 'opened');
  assert.deepEqual([(await h.state())!.problem, (await h.state())!.date, (await h.state())!.added], [null, '2027-01-11', [uuid(1)]]);
});

test('장부의 표식이 달라지면 열린 PR을 고치지도 닫지도 않는다. 그 PR이 닫히면 그 안의 문장은 거절이고, 새 표식으로 시작한다', async () => {
  const h = await withPull(note(1));
  h.olive.ledger = 'b'.repeat(64);
  h.olive.notes = [note(2)];
  assert.equal((await h.tick(kst(12, 8, 40)))?.result, 'ledger_changed');
  assert.deepEqual([h.github.writes, h.shown(), (await h.state())!.problem, (await h.state())!.ledger], [[], [textOf(note(1))], 'ledger_changed', 'a'.repeat(64)]);
  // 지울 것이 하나도 없는 장부여도 닫지 않는다.
  h.olive.notes = [];
  await h.tick(kst(13, 8, 40));
  assert.deepEqual([h.github.writes, h.github.open.length], [[], 1]);
  h.github.close(h.github.open[0]!.number);
  h.olive.notes = [note(1), note(2)];
  assert.equal((await h.tick(kst(14, 8, 40)))?.result, 'opened');
  assert.deepEqual([[...h.olive.refused], h.shown(), (await h.state())!.ledger], [[uuid(1)], [textOf(note(2))], 'b'.repeat(64)]);
});

test('번호가 40개를 넘으면 나눠 묻고, 답들의 표식이 다르면 섞지 않고 처음부터 다시 묻는다', async () => {
  const many = Array.from({ length: 45 }, (_, n) => note(n + 1, { sentence: '짧다 ' + n }));
  const h = await setup(textOf(...many));
  h.olive.erase = new Set([uuid(1), uuid(45)]);
  h.olive.answer = at => { if (at === 2) h.olive.ledger = 'b'.repeat(64); return undefined; };
  assert.equal((await h.tick(kst(11, 8, 40)))?.result, 'opened');
  assert.deepEqual(h.olive.asked.slice(0, 4).map(item => item.ask.length), [40, 5, 40, 5]);
  assert.deepEqual(h.shown(), [textOf(...many.slice(1, 44))]);
});

// ---- 누가 닫았는가

test('관리자가 닫은 PR: 아침을 기다리지 않고 그 번호를 알리고, 묶음에서 빠질 때까지 다시 알리며, 그 문장은 다시 올리지 않는다', async () => {
  const h = await withPull(note(1), note(2));
  h.github.close(h.github.open[0]!.number);
  // 모름과 대조 중은 확인이 아니다.
  h.olive.answer = () => ({ kind: 'held' });
  assert.equal((await h.tick(kst(11, 9)))?.code, 'unknown');
  assert.deepEqual([(await h.state())!.rejected, (await h.state())!.pull], [[uuid(1), uuid(2)], null]);
  // 하루 글이 방금 닫은 문장을 새로 배운 것으로 세지 않는다.
  assert.deepEqual(await h.note(), { sentences: [], hidden: 0, pull: null, withheld: 0, problem: null });
  h.olive.answer = () => undefined;
  assert.equal((await h.tick(kst(11, 9, 10)))?.result, 'kept');
  assert.deepEqual([h.olive.asked.map(item => item.rejected), (await h.state())!.rejected], [[[uuid(1), uuid(2)]], []]);
  // 알릴 것도 열린 PR도 없으면 아무것도 묻지 않는다.
  assert.deepEqual([await h.tick(kst(11, 12)), h.github.sent, h.olive.asked], [undefined, [], []]);
  h.olive.notes.push(note(3));
  assert.equal((await h.tick(kst(12, 8, 40)))?.result, 'opened');
  assert.deepEqual(h.shown(), [textOf(note(3))]);
});

test('관리자가 닫은 PR: 올리브가 그 번호를 아직 묶음에 실어도 올리지 않고 계속 알린다. main에 있는 번호는 거절이 아니다', async () => {
  const h = await withPull(note(1), note(2));
  h.github.close(h.github.open[0]!.number);
  h.github.put('main', { [LEARNED_PATH]: textOf(note(2)) });
  h.olive.answer = () => ({ kind: 'bundle', bundle: { v: 1, ledger: h.olive.ledger, notes: [note(1), note(2)], erase: [] } });
  assert.equal((await h.tick(kst(12, 8, 40)))?.result, 'nothing');
  assert.deepEqual([h.github.writes, h.olive.asked[0]!.rejected, (await h.state())!.rejected], [[], [uuid(1)], [uuid(1)]]);
});

test('남은 문장이 없는 PR은 비우고 나서 닫는다. 거절이 아니고, 같은 문장이 다시 오면 새 PR로 올린다', async () => {
  const h = await withPull(note(1));
  const ref = branchOf(h.github.open[0]!);
  h.olive.erase.add(uuid(1));
  assert.equal((await h.tick(kst(12, 8, 40)))?.result, 'closed');
  assert.deepEqual(h.github.writes, ['POST /git/blobs', 'POST /git/trees', 'POST /git/commits', 'PATCH /git/refs/heads/' + ref, 'PATCH /pulls/41']);
  assert.deepEqual([h.github.files(ref), h.github.open, (await h.state())!.pull, (await h.state())!.rejected], [h.github.files('main'), [], null, []]);
  h.olive.erase.clear();
  assert.equal((await h.tick(kst(13, 8, 40)))?.result, 'opened');
  assert.deepEqual([h.shown(), h.olive.refused.size], [[textOf(note(1))], 0]);
});

test('비운 뒤 닫지 못하고 끊긴 PR: 돌봄 차례가 닫고, 아침에 새로 올릴 문장이 있으면 닫지 않고 그 PR에 더한다', async () => {
  for (const fresh of [false, true]) {
    const h = await withPull(note(1));
    h.olive.erase.add(uuid(1));
    h.github.before = route => { if (route === 'PATCH /pulls/41') throw new Error('fixture_cut'); };
    assert.equal((await h.tick(kst(11, 12)))?.result, 'failed');
    assert.deepEqual([h.shown(), (await h.state())!.pull, (await h.state())!.notes], [[LEARNED_TOP], 41, []]);
    h.github.before = () => {};
    h.restart();
    if (fresh) h.olive.notes.push(note(2));
    assert.equal((await h.tick(fresh ? kst(12, 8, 40) : kst(11, 12, 10)))?.result, fresh ? 'extended' : 'closed');
    assert.deepEqual([h.shown(), h.github.pulls.length, h.olive.refused.size], [fresh ? [textOf(note(2))] : [], 1, 0]);
  }
});

test('main의 배운 글을 사람이 고치면 열린 PR을 옮기지도 고치지도 닫지도 않고 알린다. 그 PR을 닫으면 거절이고, 병합하면 새로 시작한다', async () => {
  const other = note(50, { sentence: '다른 길로 병합된 문장이다.' });
  for (const merged of [false, true]) {
    const h = await withPull(note(1));
    // 다른 글만 바뀐 것은 상관없다.
    h.github.put('main', { 'runbooks/a.md': '고친 글\n' });
    assert.equal((await h.tick(kst(12, 8, 40)))?.result, 'unchanged');
    h.github.put('main', { [LEARNED_PATH]: textOf(other) });
    h.olive.notes.push(note(2));
    const before = (await h.state())!;
    for (const day of [13, 14]) {
      h.restart();
      assert.equal((await h.tick(kst(day, 8, 40)))?.result, 'edited_by_hand');
      const { date, day: on, ...rest } = (await h.state())!;
      assert.deepEqual([h.github.writes, h.github.open.map(pull => pull.number), { ...rest, date: before.date, day: before.day }], [[], [41], { ...before, problem: 'edited_by_hand' }], date + ' ' + on);
    }
    if (merged) h.github.merge(41); else h.github.close(41);
    assert.equal((await h.tick(kst(15, 8, 40)))?.result, 'opened');
    assert.deepEqual([h.github.pulls.length, h.shown(), [...h.olive.refused]], merged ? [2, [textOf(note(1), note(2))], []] : [2, [textOf(other, note(2))], [uuid(1)]]);
  }
});

test('PR을 읽은 뒤 main을 읽기 전에 병합되면 사람이 고친 것으로 말하지 않고 새로 시작한다', async () => {
  const h = await withPull(note(1));
  h.olive.notes.push(note(2));
  once(h, 'GET /pulls/41', () => h.github.merge(41));
  // 가짜의 병합은 브랜치를 그대로 두므로 열림으로 읽은 답 뒤에 main만 달라진다.
  assert.equal((await h.tick(kst(12, 8, 40)))?.result, 'opened');
  assert.deepEqual([h.shown(), h.olive.refused.size], [[textOf(note(1), note(2))], 0]);
});

test('사람이 손댄 PR은 건드리지 않는다: 커밋을 더했으면 더하지도 닫지도 않고, 병합하면 새로 시작한다', async () => {
  const h = await withPull(note(1));
  const [pull] = h.github.open;
  h.github.put(pull!.head.ref, { [LEARNED_PATH]: textOf({ ...note(1), sentence: '사람이 고친 문장이다.' }) });
  const touched = pull!.head.sha;
  h.olive.notes.push(note(2));
  for (const day of [12, 13]) {
    if (day === 13) h.olive.erase = new Set([uuid(1), uuid(2)]);
    assert.equal((await h.tick(kst(day, 8, 40)))?.result, 'edited_by_hand');
    assert.deepEqual([h.github.writes, pull!.state, pull!.head.sha, (await h.state())!.problem], [[], 'open', touched, 'edited_by_hand']);
  }
  h.olive.erase.clear();
  h.github.merge(pull!.number);
  assert.equal((await h.tick(kst(14, 8, 40)))?.result, 'opened');
  assert.deepEqual(h.shown(), [textOf({ ...note(1), sentence: '사람이 고친 문장이다.' }, note(2))]);
});

// ---- 사람이 그사이 바꾼 PR

const READ_MAIN = 'GET /git/ref/heads/main';
// 그 요청이 nth번째로 끝난 때 한 번만 끼어든다.
function once(h: World, route: string, act: () => void | Promise<void>, nth = 1) {
  let count = 0;
  h.github.after = async seen => { if (seen.startsWith(route) && ++count === nth) await act(); };
}
const humanPull = (h: World, ref: string, base: string) => h.github.addPull({ user: HUMAN, title: '사람이 연 PR', head: { ref, sha: h.github.refs.get('heads/' + ref)!, repo: { id: REPO.id } }, base: { ref: base, repo: { id: REPO.id } } } as never);
const branchOf = (pull: { head: { ref: string } }) => pull.head.ref;

test('사람이 봇의 브랜치로 연 PR은 바탕이 달라도 봇의 것이 아니다: 잇지도 고치지도 닫지도 않고 다른 브랜치로 새 PR을 올린다', async () => {
  // PR을 만들지 못하고 끊긴 사이, 그리고 만들기를 보내는 사이.
  for (const base of ['main', 'draft']) for (const late of [false, true]) {
    const h = await setup();
    h.olive.notes = [note(1)];
    const human = async () => { humanPull(h, (await h.state())!.next!.branch, base); };
    if (late) once(h, 'POST /git/refs', human);
    else h.github.before = route => { if (route === 'POST /pulls') throw new Error('fixture_cut'); };
    assert.equal((await h.tick(kst(11, 8, 40)))?.result, late ? 'opened' : 'failed');
    h.github.before = () => {};
    if (!late) {
      await human();
      assert.equal((await h.tick(kst(11, 8, 43)))?.result, 'opened');
    }
    const [theirs, own] = h.github.open;
    assert.deepEqual([h.github.open.length, (await h.state())!.pull, h.github.files(branchOf(own!))[LEARNED_PATH]], [2, own!.number, textOf(note(1))]);
    assert.notEqual(branchOf(own!), branchOf(theirs!));
    const head = theirs!.head.sha;
    h.olive.notes.push(note(2));
    assert.equal((await h.tick(kst(12, 8, 40)))?.result, 'extended');
    h.olive.erase = new Set([uuid(1), uuid(2)]);
    assert.equal((await h.tick(kst(13, 8, 40)))?.result, 'closed');
    assert.deepEqual([theirs!.state, theirs!.head.sha, h.github.refs.get('heads/' + branchOf(theirs!)), own!.state], ['open', head, head, 'closed']);
  }
});

test('열린 배움 PR의 브랜치로 사람이 다른 PR을 열면 그 브랜치를 옮기지 않고 PR도 닫지 않는다. 그 PR이 닫히면 잇는다', async () => {
  for (const late of [false, true]) for (const closing of [false, true]) {
    const h = await withPull(note(1));
    const [pull] = h.github.open;
    const head = pull!.head.sha;
    if (closing) h.olive.erase.add(uuid(1)); else h.olive.notes.push(note(2));
    const human = () => { humanPull(h, branchOf(pull!), 'draft'); };
    if (late) once(h, 'POST /git/commits', human); else human();
    assert.equal((await h.tick(kst(12, 8, 40)))?.result, 'edited_by_hand');
    assert.deepEqual([h.github.writes.filter(route => late ? route.startsWith('PATCH') : true), h.github.open.map(item => item.head.sha)], [[], [head, head]]);
    h.github.close(42);
    assert.equal((await h.tick(kst(13, 8, 40)))?.result, closing ? 'closed' : 'extended');
  }
});

test('비우기, 닫기, 커밋 더하기: 읽은 뒤에 사람이 커밋하거나 바탕을 바꾸면 보내지 않는다. 다시 떠도 같다', async () => {
  const touches: ((h: World) => void)[] = [
    h => h.github.put(branchOf(h.github.open[0]!), { 'runbooks/b.md': '사람이 더한 글\n' }),
    h => { h.github.open[0]!.base.ref = 'draft'; },
  ];
  // 둘째로 main을 읽은 때는 비운 PR을 닫기 직전이다.
  const moments: [boolean, string, number, string[]][] = [[true, READ_MAIN, 1, []], [true, READ_MAIN, 2, ['PATCH /git/refs']], [false, 'POST /git/commits', 1, []]];
  for (const touch of touches) for (const [emptied, route, nth, sent] of moments) {
    const h = await withPull(note(1));
    const [pull] = h.github.open;
    if (emptied) h.olive.erase.add(uuid(1)); else h.olive.notes.push(note(2));
    once(h, route, () => touch(h), nth);
    assert.equal((await h.tick(kst(12, 8, 40)))?.result, 'edited_by_hand');
    assert.deepEqual([pull!.state, h.github.writes.filter(item => item.startsWith('PATCH')).map(item => item.split('/heads')[0])], ['open', sent]);
    h.restart();
    assert.equal((await h.tick(kst(12, 9)))?.result, 'edited_by_hand');
    assert.deepEqual([pull!.state, h.github.writes], ['open', []]);
    await opened.pop()!.close();
  }
});

test('ref를 옮기기 직전에 같은 브랜치의 PR을 찾는 사이 관리자가 닫으면 ref를 옮기지 않는다. 그 안의 문장은 거절이고 다시 올리지 않는다', async () => {
  // 하나뿐인 문장을 빼느라 비우는 날과, 둘 가운데 하나만 빼는 날.
  for (const emptied of [true, false]) {
    const h = await withPull(...(emptied ? [note(1)] : [note(1), note(2)]));
    const all = (await h.state())!.notes;
    if (emptied) h.olive.erase.add(uuid(1)); else await h.forget(2);
    // 첫 번째는 blob을 보내기 직전이다.
    let lists = 0;
    h.github.before = route => { if (route.startsWith('GET /pulls?state=all') && ++lists === 2) h.github.close(41); };
    assert.equal((await h.tick(kst(12, 8, 40)))?.result, 'nothing');
    assert.deepEqual([h.github.writes, [...h.olive.refused].sort()], [['POST /git/blobs', 'POST /git/trees', 'POST /git/commits'], all]);
    h.olive.erase.clear();
    assert.equal((await h.tick(kst(13, 8, 40)))?.result, 'nothing');
    assert.deepEqual([h.github.writes, h.github.pulls.length], [[], 1]);
  }
});

test('ref를 옮기기 직전의 마지막 읽기가 GitHub에 닿기 전에 관리자가 닫거나 사람이 같은 브랜치로 PR을 열었으면 어느 PR의 끝도 바뀌지 않는다', async () => {
  const day = async () => { const h = await withPull(note(1)); h.olive.notes.push(note(2)); return h; };
  const plain = await day();
  const routes: string[] = [];
  plain.github.before = route => { routes.push(route); };
  assert.equal((await plain.tick(kst(12, 8, 40)))?.result, 'extended');
  const last = routes.slice(0, routes.findIndex(route => route.startsWith('PATCH /git/refs'))).findLastIndex(route => route.startsWith('GET '));
  const acts = [(h: World) => { h.github.close(41); }, (h: World) => { humanPull(h, branchOf(h.github.open[0]!), 'draft'); }];
  for (const act of acts) {
    const h = await day();
    const ours = h.github.open[0]!;
    const [branch, head] = [branchOf(ours), ours.head.sha];
    let at = 0;
    h.github.before = () => { if (at++ === last) act(h); };
    await h.tick(kst(12, 8, 40));
    assert.ok(at > last);
    assert.deepEqual([h.github.refs.get('heads/' + branch), ...h.github.pulls.filter(pull => branchOf(pull) === branch).map(pull => pull.head.sha)].filter(sha => sha !== head), []);
    await opened.pop()!.close();
  }
});

test('커밋 더하기: 읽은 뒤에 관리자가 닫으면 ref를 옮기지 않고, 관리자가 보지 못한 문장은 거절로 알리지 않는다', async () => {
  const h = await withPull(note(1));
  const [pull] = h.github.open;
  h.olive.notes.push(note(2));
  once(h, 'POST /git/commits', () => h.github.close(pull!.number));
  assert.equal((await h.tick(kst(12, 8, 40)))?.result, 'opened');
  assert.deepEqual([h.github.writes.filter(route => route.startsWith('PATCH')), [...h.olive.refused], h.shown()], [[], [uuid(1)], [textOf(note(2))]]);
});

test('거절은 닫힌 PR의 파일에서 읽는다: 올리고 적지 못한 문장도 들고, main에 이미 있는 것은 빠지고, 읽지 못하면 그대로 둔다', async () => {
  const h = await withPull(note(1));
  const [pull] = h.github.open;
  h.olive.notes.push(note(2));
  // 커밋을 옮긴 뒤 상태를 적지 못하고 끊겼다. 그 뒤에 사람이 다른 글을 고치고, 줄의 꼴까지 깬 채 닫았다.
  once(h, 'PATCH /git/refs', () => { h.hooks.any = () => { throw new Error('fixture_died'); }; });
  await assert.rejects(h.tick(kst(12, 8, 40)));
  h.hooks.any = () => {};
  h.restart();
  h.github.put(branchOf(pull!), { 'runbooks/b.md': '사람이 더한 글\n', [LEARNED_PATH]: textOf(note(1), note(2)) + '손으로 적은 줄\n' });
  const touched = pull!.head.sha;
  assert.equal((await h.tick(kst(12, 8, 43)))?.result, 'edited_by_hand');
  h.github.close(pull!.number);
  // 닫힌 PR의 머리는 브랜치를 따라가지 않는다.
  h.github.put(branchOf(pull!), { [LEARNED_PATH]: LEARNED_TOP });
  assert.equal(pull!.head.sha, touched);
  const before = (await h.state())!;
  h.github.before = route => route === 'GET /git/commits/' + touched ? json({}, 500) : undefined;
  assert.equal((await h.tick(kst(12, 9)))?.result, 'failed');
  assert.deepEqual([await h.state(), h.olive.asked], [before, []]);
  h.github.before = () => {};
  await h.tick(kst(12, 9, 10));
  assert.deepEqual([[...h.olive.refused].sort(), (await h.state())!.pull, (await h.state())!.next], [[uuid(1), uuid(2)], null, null]);
  await h.tick(kst(13, 8, 40));
  assert.deepEqual([h.shown(), h.github.pulls.length], [[], 1]);
});

test('닫힌 PR은 언제나 거절이다: 닫힌 뒤에 장부가 바뀌었든, 함께 보았든, 마지막 물음에서 처음 보았든 그 문장을 알리고 다시 올리지 않는다', async () => {
  const h = await withPull(note(1));
  h.github.close(41);
  h.olive.answer = () => ({ kind: 'held' });
  await h.tick(kst(11, 9));
  assert.deepEqual((await h.state())!.rejected, [uuid(1)]);
  h.olive.answer = () => undefined;
  h.olive.ledger = 'b'.repeat(64);
  await h.tick(kst(11, 9, 10));
  assert.deepEqual([[...h.olive.refused], (await h.state())!.rejected], [[uuid(1)], []]);
  assert.equal((await h.tick(kst(12, 8, 40)))?.result, 'nothing');

  // 닫힌 것과 바뀐 표식을 함께 처음 보았다.
  const both = await withPull(note(1));
  both.github.close(41);
  both.olive.ledger = 'b'.repeat(64);
  await both.tick(kst(12, 8, 40));
  assert.deepEqual([[...both.olive.refused], both.github.pulls.length], [[uuid(1)], 1]);

  // 첫 blob 직전의 물음에서 처음 보았고, 그 뒤에 끊겼거나 바로 닫혔다.
  for (const cut of [true, false]) {
    const last = await withPull(note(1));
    last.olive.notes.push(note(2));
    last.olive.answer = at => {
      if (at !== 2) return undefined;
      last.olive.ledger = 'b'.repeat(64);
      if (cut) last.github.before = route => { if (route === 'GET /pulls/41') throw new Error('fixture_cut'); }; else last.github.close(41);
      return undefined;
    };
    assert.equal((await last.tick(kst(12, 8, 40)))?.result, cut ? 'failed' : 'opened');
    last.olive.answer = () => undefined;
    last.github.before = () => {};
    if (cut) {
      assert.deepEqual(last.github.writes, []);
      last.github.close(41);
      last.restart();
      assert.equal((await last.tick(kst(12, 8, 43)))?.result, 'opened');
    }
    assert.deepEqual([[...last.olive.refused], last.shown()], [[uuid(1)], [textOf(note(2))]]);
  }
});

test('하루 글 전에 돌봄 차례가 닫힘을 먼저 처리해도, 장부가 바뀐 것을 본 PR이어도 닫힌 문장은 하루 글에 없다', async () => {
  const h = await withPull(note(1));
  h.olive.ledger = 'b'.repeat(64);
  h.restart();
  assert.equal((await h.tick(kst(11, 8, 43)))?.result, 'ledger_changed');
  h.olive.ledger = 'a'.repeat(64);
  h.github.close(41);
  h.restart();
  await h.tick(kst(11, 8, 46));
  assert.deepEqual([(await h.state())!.added, [...h.olive.refused]], [[], [uuid(1)]]);
  h.go(kst(11, 8, 50));
  assert.deepEqual(await h.note(), { sentences: [], hidden: 0, pull: null, withheld: 0, problem: null });
});

test('병합 여부를 읽지 못하면 PR과 상태를 그대로 둔다', async () => {
  for (const change of [{ state: 'open', merged_at: 'bad-date' }, { state: 'closed', merged_at: 'bad-date' }, { state: 'closed', merged_at: undefined }, { user: HUMAN }]) {
    const h = await withPull(note(1));
    h.olive.notes.push(note(2));
    const before = (await h.state())!;
    h.github.before = route => route === 'GET /pulls/41' ? json({ ...h.github.pulls[0]!, ...change }) : undefined;
    assert.equal((await h.tick(kst(11, 12)))?.result, 'failed');
    assert.deepEqual([h.github.writes, await h.state(), h.olive.asked], [[], before, []], JSON.stringify(change));
    await opened.pop()!.close();
  }
});

test('만든 이를 읽지 못하면 모름이다: 적어 둔 쓰기를 그대로 두고, 열린 목록에서도 남의 PR로 보지 않는다', async () => {
  const h = await setup();
  h.olive.notes = [note(1)];
  once(h, 'POST /pulls', () => { h.hooks.any = () => { throw new Error('fixture_died'); }; });
  await assert.rejects(h.tick(kst(11, 8, 40)));
  h.hooks.any = () => {};
  h.github.close(41);
  h.github.before = route => route === 'GET /pulls/41' ? json({ ...h.github.pulls[0]!, user: null }) : undefined;
  h.restart();
  const { next } = (await h.state())!;
  // 죽은 봇이 쥔 실행권이 풀린 뒤다.
  assert.equal((await h.tick(kst(11, 8, 43)))?.code, 'pull_author_unknown');
  assert.deepEqual([h.github.writes, (await h.state())!.next, next!.notes], [[], next, [uuid(1)]]);
  h.github.before = () => {};
  await h.tick(kst(11, 8, 46));
  assert.deepEqual([h.github.pulls.length, [...h.olive.refused]], [1, [uuid(1)]]);

  // 관리자가 다시 연 PR이 목록에서만 만든 이 없이 온다.
  h.github.pulls[0]!.state = 'open';
  h.olive.notes.push(note(2));
  h.github.before = route => route.startsWith('GET /pulls?state=open') ? json(h.github.open.map(pull => ({ ...pull, user: null }))) : undefined;
  assert.equal((await h.tick(kst(12, 8, 40)))?.code, 'pull_author_unknown');
  assert.deepEqual([h.github.writes, h.github.open.map(pull => pull.number)], [[], [41]]);
});

test('관리자가 다시 연 PR: 그대로 두고 새로 열지 않으며, 30일 정리도 닫지 않는다. 끝나면 새로 시작한다', async () => {
  const reopen = (h: World) => { h.github.pulls[0]!.state = 'open'; };
  const h = await withPull(note(1));
  h.github.close(41);
  await h.tick(kst(11, 9));
  assert.deepEqual([(await h.state())!.pull, [...h.olive.refused]], [null, [uuid(1)]]);
  reopen(h);
  const expiry = new FrontRememberExpiry({ db: h.db, source: { app: { appId: '1', privateKey: FAKE_APP_KEY }, repositoryId: REPO.id }, now: () => h.f.now() + late, log: () => {}, send: h.github.fetch, shutdown: h.stopping.signal });
  let late = 0;
  await expiry.step();
  late = 31 * DAY;
  h.github.clock += late;
  await expiry.step();
  assert.equal(h.github.pulls[0]!.state, 'open');
  h.olive.notes.push(note(2));
  for (const day of [12, 13]) {
    assert.equal((await h.tick(kst(day, 8, 40)))?.result, 'edited_by_hand');
    assert.deepEqual([h.github.writes, h.github.open.map(pull => pull.number), (await h.state())!.pull, (await h.state())!.next], [[], [41], null, null]);
  }
  h.github.merge(41);
  assert.equal((await h.tick(kst(14, 8, 40)))?.result, 'opened');
  assert.deepEqual(h.shown(), [textOf(note(1), note(2))]);

  // 브랜치를 만드는 사이에 다시 열었다.
  const race = await withPull(note(1));
  race.github.close(41);
  race.olive.notes.push(note(2));
  once(race, 'POST /git/refs', () => reopen(race));
  assert.equal((await race.tick(kst(12, 8, 40)))?.result, 'edited_by_hand');
  assert.deepEqual([race.github.pulls.length, (await race.state())!.pull], [1, null]);

  // 목록이 가득 차면 없다고 말할 수 없다.
  const full = await setup();
  full.olive.notes = [note(1)];
  full.github.before = route => route.startsWith('GET /pulls?state=open') ? json(Array.from({ length: 100 }, (_, n) => ({ ...full.github.addPull({ user: HUMAN, head: { ref: 'bot/change/c' + String(n).padStart(24, '0'), sha: '0'.repeat(40), repo: { id: REPO.id } }, base: { ref: 'main', repo: { id: REPO.id } } } as never) }))) : undefined;
  assert.deepEqual([(await full.tick(kst(11, 8, 40)))?.code, full.github.writes], ['pull_list_incomplete', []]);
});

test('열린 PR의 문장은 첫 읽기 글이 길어져 상한을 넘어도 남고 거둔 문장만 빠진다. 새 문장은 싣지 않고, 관리자가 닫으면 거절이다', async () => {
  const h = await withPull(note(1), note(2));
  h.github.put('main', { 'lessons/always/tone.md': '가'.repeat(9_840) });
  await h.forget(2);
  h.olive.notes.push(note(3));
  for (const day of [12, 13]) {
    assert.equal((await h.tick(kst(day, 8, 40)))?.result, 'file_full');
    const { pull, notes, added, problem } = (await h.state())!;
    assert.deepEqual([h.shown(), h.github.writes.length, { pull, notes, added, problem }], [[textOf(note(1))], day === 12 ? 4 : 0, { pull: 41, notes: [uuid(1)], added: [], problem: 'file_full' }]);
  }
  h.github.close(41);
  h.github.put('main', { 'lessons/always/tone.md': '늘 읽는 글\n' });
  assert.equal((await h.tick(kst(14, 8, 40)))?.result, 'opened');
  assert.deepEqual([[...h.olive.refused], h.shown()], [[uuid(1)], [textOf(note(3))]]);
});

// ---- 빼기 차례

test('지울 문장이 열린 PR에 있으면 아침을 기다리지 않고 빼고, 이때 새 문장은 더하지 않는다', async () => {
  const h = await withPull(note(1), note(2));
  h.olive.notes.push(note(3));
  assert.equal((await h.tick(kst(11, 12)))?.result, 'kept');
  assert.deepEqual(h.github.writes, []);
  h.olive.erase.add(uuid(1));
  // 마지막으로 본 지 10분이 되지 않았다.
  assert.equal(await h.tick(kst(11, 12, 9)), undefined);
  assert.deepEqual(await h.tick(kst(11, 12, 10)), { event: 'front_learn_pull', turn: 'care', result: 'extended', notes: 1 });
  assert.deepEqual([h.shown(), (await h.state())!.added], [[textOf(note(2))], [uuid(1), uuid(2)]]);
});

test('거둔 말의 문장은 올리브가 아직 몰라도 열린 PR에서 뺀다', async () => {
  const h = await withPull(note(1), note(2));
  await h.forget(1);
  assert.equal((await h.tick(kst(11, 12)))?.result, 'extended');
  assert.deepEqual(h.shown(), [textOf(note(2))]);
});

// ---- 쓰기 직전

test('거둔 말: 읽는 사이에 거두면 그 문장이 든 어떤 쓰기도 나가지 않고, 그 문장 없이 다시 지어 올린다', async () => {
  // 마지막으로 묻는 때, 그리고 쓰기마다 그 바로 앞의 읽기나 쓰기가 끝난 때.
  const moments: [string, (h: World, withdraw: () => Promise<void>) => void][] = [
    ['마지막 묻기', (h, withdraw) => { h.olive.answer = async at => { if (at === 2) await withdraw(); return undefined; }; }],
    ['blob 직전', (h, withdraw) => { h.github.after = async route => { if (/^GET \/pulls\?state=all/.test(route)) await withdraw(); }; }],
    ['tree 직전', (h, withdraw) => { h.github.after = async route => { if (route === 'POST /git/blobs') await withdraw(); }; }],
    ['PR 직전', (h, withdraw) => { h.github.after = async route => { if (route === 'POST /git/refs') await withdraw(); }; }],
  ];
  for (const [name, arm] of moments) {
    const h = await setup();
    h.olive.notes = [note(1), note(2)];
    let gone = false, late: string[] = [];
    arm(h, async () => { if (!gone) { gone = true; await h.forget(1); h.github.sent = []; } });
    await h.tick(kst(11, 8, 40));
    late = h.github.mutations().map(item => JSON.stringify(item.body)).map(body => body.includes('"content"') ? Buffer.from((JSON.parse(body) as { content: string }).content, 'base64').toString() : body);
    assert.ok(gone && late.length, name);
    assert.ok(!late.some(body => body.includes('문장 1번')), name);
    assert.deepEqual([h.shown(), (await h.state())!.notes, h.olive.refused.size], [[textOf(note(2))], [uuid(2)], 0], name);
    await opened.pop()!.close();
  }
});

test('묶음이 쓰기 직전에 달라지면 아무것도 보내지 않고 처음부터 짓는다', async () => {
  const h = await setup();
  h.olive.notes = [note(1), note(2)];
  let sent = -1;
  h.olive.answer = at => { if (at === 2) { sent = h.github.writes.length; h.olive.notes = [note(2)]; } return undefined; };
  await h.tick(kst(11, 8, 40));
  assert.deepEqual([sent, h.olive.asked.length, h.shown()], [0, 4, [textOf(note(2))]]);
});

test('브랜치 이름을 찾는 사이에 올리브가 뺀 문장은 blob에 들지 않는다', async () => {
  const h = await setup();
  h.olive.notes = [note(1), note(2)];
  once(h, 'GET /pulls?state=all', () => { h.olive.notes = [note(2)]; });
  await h.tick(kst(11, 8, 40));
  const blobs = h.github.mutations(/blobs$/).map(item => Buffer.from((item.body as { content: string }).content, 'base64').toString());
  assert.deepEqual([blobs, h.olive.asked.length, h.shown()], [[textOf(note(2))], 4, [textOf(note(2))]]);
});

test('공개 검사: 걸린 문장만 빼고 올리고 수를 남긴다. 파일이 없으면 만들지 않고, 가득 차면 넘는 문장부터 미룬다', async () => {
  const h = await setup();
  h.olive.notes = [note(1, { sentence: '담당자는 someone@fixture.invalid 이다.' }), note(2)];
  await h.tick(kst(11, 8, 40));
  assert.deepEqual([h.shown(), (await h.state())!.withheld, (await h.state())!.problem], [[textOf(note(2))], 1, null]);

  const none = await setup(null);
  none.olive.notes = [note(1)];
  assert.equal((await none.tick(kst(11, 8, 40)))?.result, 'file_missing');
  assert.deepEqual([none.github.writes, (await none.state())!.problem, (await none.state())!.date], [[], 'file_missing', '2027-01-11']);

  const full = await setup();
  full.github.put('main', { 'lessons/always/tone.md': '가'.repeat(9_750) });
  full.olive.notes = [note(1), note(2), note(3)];
  assert.equal((await full.tick(kst(11, 8, 40)))?.result, 'file_full');
  assert.deepEqual([full.shown(), (await full.state())!.problem], [[textOf(note(1))], 'file_full']);
});

// ---- 정지, 종료, 겹침

test('정지 중에는 요청도 차례도 쓰지 않고, 쓰는 도중에 걸린 정지 뒤로는 쓰지 않는다', async () => {
  const h = await setup();
  h.olive.notes = [note(1)];
  h.github.after = async route => { if (route === 'POST /git/trees') { await prepareStop(h.f.store, 'fixture_admin'); await commitStop(h.f.store, 1, 'fixture_admin'); } };
  assert.equal((await h.tick(kst(11, 8, 40)))?.result, 'failed');
  assert.deepEqual(h.github.writes, ['POST /git/blobs', 'POST /git/trees']);
  const before = await h.state();
  assert.deepEqual([await h.tick(kst(11, 8, 43)), h.github.sent, h.olive.asked, await h.state()], [undefined, [], [], before]);
});

test('거부된 관리자면 쓰지 않는다. 종료가 시작되면 아무것도 하지 않는다', async () => {
  const h = await setup();
  h.olive.notes = [note(1)];
  await h.db.query("INSERT INTO denied_actors(actor_id,created_at) VALUES ('fixture-owner',0)");
  assert.equal((await h.tick(kst(11, 8, 40)))?.result, 'failed');
  assert.deepEqual(h.github.writes, []);
  h.stopping.abort();
  assert.deepEqual([await h.tick(kst(11, 8, 43)), h.github.sent], [undefined, []]);
});

test('한 번에 한 실행만 돈다. 봇 둘이 함께 떠 있어도 열린 PR은 하나다', async () => {
  const h = await setup();
  h.olive.notes = [note(1)];
  h.go(kst(11, 8, 40));
  const one = h.make();
  await Promise.all([one.loops[0]!.step(), one.loops[0]!.step()]);
  assert.deepEqual([h.logs.length, h.github.open.length], [1, 1]);
  const two = await setup();
  two.olive.notes = [note(1)];
  two.go(kst(11, 8, 40));
  await Promise.allSettled([two.make().loops[0]!.step(), two.make().loops[0]!.step()]);
  await two.tick(kst(11, 8, 43));
  assert.deepEqual([two.shown(), two.olive.refused.size], [[textOf(note(1))], 0]);
});

test('시차를 두고 뜬 봇: 실행권이 살아 있으면 둘째는 아무것도 하지 않고, 시한이 지나 이어받으면 첫째가 더 쓰지 않는다', async () => {
  for (const route of ['POST /git/blobs', 'POST /git/commits', 'POST /git/refs']) for (const expired of [false, true]) {
    const h = await setup();
    h.olive.notes = [note(1)];
    h.go(kst(11, 8, 40));
    const [one, two] = [h.make(), h.make()];
    let after = -1, left: unknown;
    once(h, route, async () => {
      const seen = [await h.state(), h.github.sent.length];
      if (expired) h.go(h.f.now() + 3 * MINUTE);
      await two.loops[0]!.step();
      if (!expired) assert.deepEqual([await h.state(), h.github.sent.length], seen, route);
      after = h.github.mutations().length;
      left = await h.state();
    });
    await Promise.allSettled([one.loops[0]!.step()]);
    assert.ok(after > 0, route);
    if (expired) assert.deepEqual([h.github.mutations().length, await h.state()], [after, left], route);
    await h.tick(kst(11, 9));
    assert.deepEqual([h.github.pulls.length, h.shown(), (await h.state())!.pull, h.olive.refused.size], [1, [textOf(note(1))], 41, 0], route + ' ' + expired);
    assert.equal((await h.db.query("SELECT 1 FROM controls WHERE key = 'front-learn-pull-run'")).rows.length, 0);
    await opened.pop()!.close();
  }
});

// ---- 걸음마다 끊기

// 이 길이 밖이나 DB에 남기는 걸음(GitHub 쓰기와 상태 저장)을 차례로 세어, cut번째의 직전이나 직후에 봇이 죽은 것으로 만든다. 죽은 뒤로는 아무것도 나가지 않는다.
function arm(h: World, cut: number, when: 'before' | 'after') {
  let step = 0, dead = false;
  const die = () => { dead = true; throw new Error('fixture_died'); };
  const pass = (at: 'before' | 'after') => { if (dead) die(); if (at === 'before') step++; if (step === cut && at === when) die(); };
  const write = (route: string) => !route.startsWith('GET ') && !route.includes('/app/');
  h.github.before = route => { if (dead) die(); if (write(route)) pass('before'); };
  h.github.after = route => { if (write(route)) pass('after'); };
  h.hooks.save = pass;
  h.hooks.any = () => { if (dead) die(); };
  h.olive.answer = () => { if (dead) die(); return undefined; };
  return { steps: () => step, revive: () => { h.github.before = () => {}; h.github.after = () => {}; h.hooks.save = () => {}; h.hooks.any = () => {}; h.olive.answer = () => undefined; h.restart(); } };
}
const SCENES: [string, (h: World) => void, LearnedNote[]][] = [
  ['첫 PR', h => { h.olive.notes = [note(1), note(2)]; }, [note(1), note(2)]],
  ['커밋 더하기', h => { h.olive.notes = [note(1), note(2)]; }, [note(1), note(2)]],
  ['빈 PR 닫기', h => { h.olive.erase.add(uuid(1)); }, []],
];
// 한 DB를 이어 쓴다. 장면마다 상태 행과 GitHub과 올리브를 새로 둔다.
async function scene(base: World, name: string): Promise<World> {
  await base.db.query("DELETE FROM controls WHERE starts_with(key, 'front-learn-pull')");
  base.github.before = () => {}; base.github.after = () => {}; base.hooks.save = () => {};
  base.github.pulls = [];
  base.github.faults = [];
  base.github.refs = new Map([['heads/main', base.github.commitFiles({ 'INDEX.md': '# 색인\n', [LEARNED_PATH]: LEARNED_TOP }).sha]]);
  Object.assign(base.olive, { notes: [note(1)], erase: new Set(), refused: new Set(), answer: () => undefined });
  base.restart();
  if (name !== '첫 PR') assert.equal((await base.tick(kst(11, 8, 40)))?.result, 'opened');
  base.go(kst(name === '첫 PR' ? 11 : 12, 8, 40));
  return base;
}
// 다시 뜬 봇이 아침의 남은 시도와 돌봄 차례를 마칠 때까지. 죽은 봇이 쥔 실행권이 풀리기를 기다리는 눈금 하나가 더 든다.
const settle = async (h: World) => { for (let n = 0; n < 6; n++) { await h.tick(); h.go(h.f.now() + 11 * MINUTE); } };

test('걸음마다 끊기: 어느 쓰기나 저장의 앞뒤에서 죽어도 다시 뜬 뒤 PR은 하나이고 문장이 그대로이며, 봇이 닫은 것을 거절로 알리지 않는다', async () => {
  const h = await setup();
  for (const [name, change, expected] of SCENES) {
    await scene(h, name);
    change(h);
    const whole = arm(h, 0, 'before');
    await h.tick();
    const steps = whole.steps();
    assert.ok(steps >= 5, name + ' ' + steps);
    for (let cut = 1; cut <= steps; cut++) for (const when of ['before', 'after'] as const) {
      const at = [name, cut, when].join(' ');
      await scene(h, name);
      change(h);
      const cutter = arm(h, cut, when);
      await h.tick().catch(() => {});
      assert.equal(cutter.steps(), cut, at);
      cutter.revive();
      await settle(h);
      const state = (await h.state())!;
      assert.deepEqual(h.shown(), expected.length ? [textOf(...expected)] : [], at);
      assert.deepEqual([state.pull, state.next, state.notes, h.olive.refused.size], [h.github.open[0]?.number ?? null, null, expected.map(item => item.note_id), 0], at);
    }
  }
});

test('걸음마다 끊기: 죽은 사이 관리자가 열린 PR을 닫았으면 그 안의 문장은 거절로 알리고 다시 올리지 않는다', async () => {
  const h = await setup();
  for (const [name, change] of SCENES) {
    await scene(h, name);
    change(h);
    const whole = arm(h, 0, 'before');
    await h.tick();
    for (let cut = 1; cut <= whole.steps(); cut++) for (const when of ['before', 'after'] as const) {
      const at = [name, cut, when].join(' ');
      await scene(h, name);
      change(h);
      const cutter = arm(h, cut, when);
      await h.tick().catch(() => {});
      const main = new Set(parseLearned(h.github.files('main')[LEARNED_PATH]!)!.map(line => line.id));
      const seen = new Set(h.github.open.flatMap(pull => parseLearned(h.github.files(pull.head.ref)[LEARNED_PATH]!)!.map(line => line.id)).filter(id => !main.has(id)));
      const last = h.github.pulls.length;
      for (const pull of h.github.open) h.github.close(pull.number);
      cutter.revive();
      await settle(h);
      assert.deepEqual([...seen].filter(id => !h.olive.refused.has(id)), [], at);
      for (const pull of h.github.pulls.slice(last)) for (const line of parseLearned(h.github.files(pull.head.ref)[LEARNED_PATH]!)!) assert.ok(!seen.has(line.id), at);
    }
  }
});

test('답을 잃은 쓰기: 쓰기마다 답만 사라져도 다음 시도가 이어서 마치고 PR은 하나다', async () => {
  const h = await setup();
  for (const [name, change, expected] of SCENES) for (const route of [/POST .*git\/blobs/, /POST .*git\/trees/, /POST .*git\/commits/, /(?:POST|PATCH) .*git\/refs/, /POST .*\/pulls$/]) {
    await scene(h, name);
    change(h);
    h.github.fail(route, 'lose_response');
    await h.tick();
    await settle(h);
    assert.deepEqual([h.shown(), h.olive.refused.size], [expected.length ? [textOf(...expected)] : [], 0], name + ' ' + route.source);
  }
});

test('답을 잃은 쓰기: 닫기의 답이 사라져도 다시 읽어 닫힌 것을 알고, 거절로 알리지 않는다', async () => {
  const h = await withPull(note(1));
  h.olive.erase.add(uuid(1));
  let lost = false;
  h.github.after = route => { if (!lost && /^PATCH \/pulls\/\d+$/.test(route)) { lost = true; throw new Error('fixture_response_lost'); } };
  assert.equal((await h.tick(kst(12, 8, 40)))?.result, 'closed');
  assert.deepEqual([lost, h.github.open.length, (await h.state())!.pull, h.olive.refused.size], [true, 0, null, 0]);
});

test('하려는 쓰기를 적기 전에는 브랜치도 PR도 만들지 않는다', async () => {
  const h = await setup();
  for (const [name, change] of SCENES) {
    await scene(h, name);
    change(h);
    const noted: unknown[] = [];
    h.github.before = async route => { if (/^(?:POST|PATCH) \/git\/refs/.test(route)) noted.push((await h.state())!.next?.head === (h.github.sent.length ? [...h.github.commits.keys()].at(-1) : '')); };
    await h.tick();
    assert.deepEqual(noted, [true], name);
  }
});

// ---- 같은 저장소의 다른 길

test('30일 정리와 하루 글의 "기억해 둬" 목록은 이 PR을 건너뛴다. 곁의 "기억해 둬" PR은 닫고 싣는다', async () => {
  const h = await withPull(note(1));
  const [mine] = h.github.open;
  const user = { id: 777, login: 'fixture-writer[bot]', type: 'Bot' };
  const ref = 'bot/change/c' + '0'.repeat(23) + '1';
  h.github.refs.set('heads/' + ref, h.github.refs.get('heads/main')!);
  const pull = h.github.addPull({ head: { ref, sha: h.github.refs.get('heads/main')!, repo: { id: REPO.id } }, base: { ref: 'main', repo: { id: REPO.id } } });
  for (const row of [mine!, pull]) Object.assign(row, { user, created_at: new Date(kst(11, 9)).toISOString() });
  const ports = { db: h.db, source: { app: { appId: '1', privateKey: FAKE_APP_KEY }, repositoryId: REPO.id }, now: h.f.now, log: () => {}, send: h.github.fetch, shutdown: h.stopping.signal };
  assert.deepEqual((await rememberedSource(ports).read()).pulls.map(item => item.number), [pull.number]);
  const expiry = new FrontRememberExpiry(ports);
  await expiry.step();
  // 앞서 도는 동안 번호를 목록에 적어 두었더라도 닫지 않는다.
  await h.db.query("UPDATE controls SET value = value || $1::jsonb WHERE key = 'front-remember-expiry'", [JSON.stringify({ pulls: [[mine!.number, kst(11, 9)]] })]);
  h.go(kst(11, 10) + 31 * DAY);
  await expiry.step();
  assert.deepEqual([mine!.state, pull.state], ['open', 'closed']);
});

test('배움 PR을 켠 적이 없는 봇은 제목이 같은 "기억해 둬" PR도 목록에 싣고 30일 뒤에 닫는다', async () => {
  const h = await setup();
  const pulls = ['대화에서 배운 것', '기억해 둘 것(지어낸 이름)'].map((title, n) => {
    const ref = 'bot/change/c' + String(n).padStart(24, '0');
    h.github.refs.set('heads/' + ref, h.github.refs.get('heads/main')!);
    return h.github.addPull({ title, head: { ref, sha: h.github.refs.get('heads/main')!, repo: { id: REPO.id } }, base: { ref: 'main', repo: { id: REPO.id } } });
  });
  const ports = { db: h.db, source: { app: { appId: '1', privateKey: FAKE_APP_KEY }, repositoryId: REPO.id }, now: h.f.now, log: () => {}, send: h.github.fetch, shutdown: h.stopping.signal };
  assert.deepEqual((await rememberedSource(ports).read()).pulls.map(item => item.number), pulls.map(pull => pull.number));
  const expiry = new FrontRememberExpiry(ports);
  await expiry.step();
  h.go(h.f.now() + 31 * DAY);
  await expiry.step();
  assert.deepEqual(pulls.map(pull => pull.state), ['closed', 'closed']);
});

// ---- 하루 글이 읽는 것

test('하루 글의 원본: 오늘 올린 문장과 근거의 작업 ID를 주고, 병합된 것은 수로만, 지운 것과 거둔 것은 빼고, 모르면 수와 PR만 준다', async () => {
  const h = await setup();
  assert.deepEqual(await h.note(), { sentences: [], hidden: 0, pull: null, withheld: 0, problem: null });
  h.olive.notes = [note(1), note(2, { grade: 'arranged' }), note(3), note(4)];
  await h.tick(kst(11, 8, 40));
  const base = { hidden: 0, pull: 41, withheld: 0, problem: null };
  const said = (n: number, arranged = false) => ({ text: note(n).sentence, arranged, inputs: [job(n)] });
  h.go(kst(11, 8, 50));
  assert.deepEqual(await h.note(), { ...base, sentences: [said(1), said(2, true), said(3), said(4)] });
  await h.forget(1);
  h.olive.erase.add(uuid(3));
  h.olive.notes = h.olive.notes.filter(item => item.note_id !== uuid(4));
  assert.deepEqual(await h.note(), { ...base, sentences: [said(2, true)], hidden: 1 });
  h.olive.answer = () => ({ kind: 'unknown' });
  assert.deepEqual(await h.note(), { ...base, sentences: [], hidden: 4 });
  // 다음 날 아침 차례가 끝나지 않았으면 어제 올린 것을 새것으로 말하지 않는다.
  for (const minute of [40, 43, 46]) await h.tick(kst(12, 8, minute));
  h.go(kst(12, 8, 50));
  assert.deepEqual(await h.note(), { ...base, sentences: [], problem: 'failed' });
});

test('하루 글의 원본: 짓기 직전에 PR을 읽어, 닫힌 PR의 문장은 싣지 않고 모르면 수만 싣고 병합됐으면 주소를 뺀다', async () => {
  const none = { sentences: [], hidden: 0, pull: null, withheld: 0, problem: null };
  const h = await withPull(note(1));
  h.go(kst(11, 8, 50));
  for (const break_ of [() => json({}, 500), () => json({ ...h.github.pulls[0]!, merged_at: 'bad-date' })]) {
    h.github.before = route => route === 'GET /pulls/41' ? break_() : undefined;
    assert.deepEqual(await h.note(), { ...none, hidden: 1, pull: 41 });
  }
  h.github.before = () => {};
  h.github.sent = [];
  h.github.close(41);
  assert.deepEqual([await h.note(), h.github.writes], [none, []]);
  const merged = await withPull(note(1));
  merged.github.merge(41);
  merged.go(kst(11, 8, 50));
  assert.deepEqual(await merged.note(), { ...none, sentences: [{ text: note(1).sentence, arranged: false, inputs: [job(1)] }] });
});
