import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { ConfigError, loadPublisherConfig } from '../src/config.js';
import { Denied } from '../src/contracts.js';
import type { EventInput, Scope } from '../src/contracts.js';
import { LOCK_WAIT_MS, Postgres, migrate } from '../src/database.js';
import type { Database } from '../src/database.js';
import { DiscordPublisher } from '../src/discord.js';
import { FrontDroppedWords } from '../src/front-dropped-words.js';
import { FORGET_TEXT, FrontForgetIntake, rememberedText } from '../src/front-forget-intake.js';
import { FRONT_TEXT, FrontIntake, rememberRequest } from '../src/front-intake.js';
import { FrontRemember, REMEMBER_ANSWER_MS, REMEMBER_DEADLINE_MS, REMEMBER_FILES_MAX, REMEMBER_TEXT, rememberText, rememberedFile } from '../src/front-remember.js';
import type { RememberPorts } from '../src/front-remember.js';
import { APP_ROUTES, assertAllowed } from '../src/github-app.js';
import { PublicReceipts } from '../src/change-publication.js';
import { WRITER_ROUTES, createGitHubWriter, writerRouteAllowed } from '../src/github-writer.js';
import { KNOWLEDGE_REPOSITORY } from '../src/repository-knowledge.js';
import { commitStop, prepareStop } from '../src/stop-ledger.js';
import { FAKE_APP_KEY, FakeGitHub, REPO } from './change-github-fake.js';
import { dropDatabase } from './drop-database.js';
import { fixture, localDatabase } from './helpers.js';
import { FRONT_DOOR_NS, makePki } from './olive-link-certs.js';
import { boot, breakable, publisherConfig, Trace, waitFor } from './t20-harness.js';

// "기억해 둬: 문장". 말 입구부터 가짜 GitHub과 발송함까지를 본다. 네트워크를 쓰지 않고, 키와 번호와 토큰은 꾸며 낸 값이다.
const opened: { close(): Promise<void> }[] = [];
afterEach(async () => { for (const db of opened.splice(0)) await db.close(); });

const BOT = '900000000000000001';
const OWNER = 'fixture-owner';
const NAME = 'ukyi-app/olive-knowledge';
const chat: Scope = { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-chat', parent: null };
const SAMPLE = '백업은 새벽 3시에 돈다';
const PATH = 'lessons/remembered/641338989406.md';
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const WRITES = { blob: /POST .*\/git\/blobs$/, tree: /POST .*\/git\/trees$/, commit: /POST .*\/git\/commits$/, ref: /POST .*\/git\/refs$/, pull: /POST .*\/pulls$/ };

// 비공개 저장소의 답과 설치 조회를 더한 가짜 GitHub. before는 요청이 닿기 직전에 불리고, 답을 돌려주면 그것이 답이다.
class Knowledge extends FakeGitHub {
  override repoFullName = NAME;
  repository: Record<string, unknown> = { id: REPO.id, full_name: NAME, private: true, visibility: 'private', default_branch: 'main' };
  before: (route: string, body: unknown) => Promise<Response | undefined | void> | Response | undefined | void = () => {};
  constructor(files: Record<string, string> = { 'INDEX.md': '# 색인\n', 'README.md': '# 안내\n', 'lessons/a.md': '글\n' }) {
    super();
    this.refs.set('heads/main', this.commitFiles(files).sha);
  }
  readonly fetch: typeof fetch = async (input, init = {}) => {
    const path = new URL(String(input)).pathname;
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) as unknown : undefined;
    init.signal?.throwIfAborted();
    const early = await this.before(method + ' ' + path, body);
    if (early) { this.sent.push({ method, path, authorization: '', body, init }); return early; }
    if (method === 'GET' && (path === '/repos/' + NAME || path === '/repos/' + NAME + '/installation')) {
      this.sent.push({ method, path, authorization: new Headers(init.headers).get('authorization') ?? '', body: undefined, init });
      return json(path.endsWith('/installation') ? { id: REPO.installationId } : this.repository);
    }
    return this.send(input, init);
  };
  get open() { return this.pulls.filter(pull => pull.state === 'open'); }
  // 병합: main에 그 PR의 트리를 놓는다.
  merge(number: number) {
    const pull = this.pulls.find(item => item.number === number)!;
    this.refs.set('heads/main', pull.head.sha);
    Object.assign(pull, { state: 'closed', merged_at: '2027-01-15T08:00:00Z' });
  }
}

async function setup(options: { github?: Knowledge; on?: boolean; ports?: Partial<RememberPorts>; query?: Database['query']; db?: Database } = {}) {
  const local = options.db ? { db: options.db } : await localDatabase();
  if ('pg' in local) opened.push(local.pg as PGlite);
  const f = await fixture(local.db);
  const github = options.github ?? new Knowledge();
  github.clock = f.now();
  const logs: unknown[] = [];
  const log = (event: string, fields?: Record<string, unknown>) => { logs.push({ event, ...fields }); };
  const submitted: string[] = [];
  const olive = { submit: async (m: { request: string }) => { submitted.push(m.request); return 'accepted' as const; }, cancel: async () => 'none' as const, intake: () => 'open' as const };
  const stopping = new AbortController();
  // 정지 원장만 못 읽는 DB를 만들 수 있게 말 입구와 기억이 같은 것을 쓴다.
  const broken = { stop: false };
  // 정지 원장에 공유 잠금을 잡은 트랜잭션마다, 그것을 열 때 남아 있던 시한.
  const permits: (number | undefined)[] = [];
  const guarded = (query: Database['query'], left?: number) => ((sql: string, params?: unknown[]) => {
    if (sql === 'LOCK TABLE front_stop_ledger IN SHARE MODE') permits.push(left);
    return broken.stop && sql.includes('front_stop_ledger') ? Promise.reject(new Error('fixture_unreadable')) : query(sql, params);
  }) as Database['query'];
  const db: Database = { query: guarded((sql, params) => local.db.query(sql, params)), transaction: (fn, deadline) => {
    const left = deadline && deadline.expiresAt - deadline.now();
    return local.db.transaction(tx => fn({ ...tx, query: guarded(tx.query, left) }), deadline);
  } };
  Object.assign(f.store, { db });
  const words = new FrontDroppedWords({ owner: OWNER, guild: 'fixture-guild', dmEnabled: false }, log);
  const dropped = { count: words.count.bind(words), seen: () => [words.metrics(), logs.filter(item => (item as { event: string }).event === 'front_word_dropped')] };
  const remember = new FrontRemember({ db, store: f.store, gate: f.gate, source: { app: { appId: '1', privateKey: FAKE_APP_KEY }, repositoryId: REPO.id }, now: f.now, log, send: github.fetch, shutdown: stopping.signal, dropped: dropped.count, ...options.ports });
  const forgets = new FrontForgetIntake({ db, store: f.store, now: f.now, log, kick: () => {}, pause: async () => {}, dropped: dropped.count });
  const front = new FrontIntake(f.store, f.gate, f.reader, undefined, log, olive, undefined, undefined, undefined, forgets, undefined, options.on === false ? undefined : remember);
  let ids = 1000;
  const message = (text: string, extra: Partial<EventInput> = {}): EventInput => ({ id: String(++ids), actor: OWNER, scope: chat, kind: 'message', text: '<@' + BOT + '> ' + text, mention: true, botUser: BOT, ...extra });
  const answers = async (id: string) => (await local.db.query<{ content: string }>("SELECT payload->>'content' AS content FROM outbox WHERE idempotency_key = $1", ['front:' + id])).rows.map(row => row.content);
  const say = async (text: string, extra: Partial<EventInput> = {}) => {
    const input = message(text, extra);
    const outcome = await front.receive(input);
    const result = outcome.outcome === 'remember' || outcome.outcome === 'forget' ? await outcome.result : outcome.outcome;
    return { id: input.id, input, result, answers: await answers(input.id) };
  };
  const stop = async () => { await prepareStop(f.store, 'fixture_admin'); await commitStop(f.store, 1, 'fixture_admin'); };
  const publisher = new DiscordPublisher(f.store, f.gate, f.rest, log, true, true);
  const deliver = async () => { while (await publisher.deliver()) { /* 발송함을 비운다 */ } return f.rest.messages.map(item => item.body.content.split('\n')[0]); };
  const marks = async () => (await local.db.query<{ key: string; value: unknown }>("SELECT key, value FROM controls WHERE key LIKE 'front-remember:%' ORDER BY key")).rows.map(row => [row.key.slice('front-remember:'.length), row.value]);
  return { db: local.db, f, github, logs, dropped, submitted, remember, front, message, say, answers, stop, stopping, broken, deliver, permits, marks };
}
const link = (pull: number) => 'https://github.com/' + NAME + '/pull/' + pull;
const added = (github: Knowledge, pull: number) => {
  const head = github.commits.get(github.pulls.find(item => item.number === pull)!.head.sha)!;
  const before = new Set(github.leaves(github.commits.get(head.parents[0]!)!.tree).map(leaf => leaf.path + leaf.blobSha));
  return github.leaves(head.tree).filter(leaf => !before.has(leaf.path + leaf.blobSha)).map(leaf => [leaf.path, github.blobs.get(leaf.blobSha)!.toString()]);
};

// ---- 말의 꼴과 파일

test('꼴: 글의 맨 앞에서 쌍점까지 있을 때만 맞고, 빈 문장도 맞아 거절 글로 간다', () => {
  for (const [text, sentence] of [['기억해 둬: ' + SAMPLE, SAMPLE], ['기억해둬:' + SAMPLE, SAMPLE], ['기억해 둬요: 가', '가'], ['기억해 두세요: 가', '가'], ['기억해 둬 주세요: 가', '가'], ['기억해 둬： 가', '가'],
    ['  기억해 둬 :\n가\n나  ', '가\n나'], ['기억해 둬: 하나. 둘. 셋.', '하나. 둘. 셋.'], ['기억해 둬:', ''], ['기억해 둬:  ', '']] as const) assert.equal(rememberRequest(text), sentence, text);
  for (const text of ['이거 기억해 둬', '기억해 둬', '기억해 둬 ' + SAMPLE, SAMPLE + '. 기억해 둬', '오늘의 번호는 7이야. 기억해줘', '기억해줘: 오늘의 번호는 7이야', '그때 기억해 둬: 라고 했잖아', '꼭 기억해 둬: 가', '']) assert.equal(rememberRequest(text), undefined, text);
});

test('파일: 지식 저장소의 검사와 함께 지키는 표본과 바이트까지 같다', () => {
  const sample = readFileSync('test/fixtures/olive-knowledge-remembered/641338989406.md');
  assert.deepEqual([sample.length, sha256(sample)], [157, 'c732869919dec5806fd94f8011182d79b77e284b9c40e55b2af25bc1c8ea6f50']);
  // KST로 2026-12-28이 시작한 때와 끝나기 직전. UTC로는 하루 앞이거나 같은 날이다.
  for (const at of [Date.UTC(2026, 11, 27, 15), Date.UTC(2026, 11, 28, 14, 59, 59)]) {
    const made = rememberedFile(SAMPLE, at);
    assert.equal(made.path, PATH);
    assert.deepEqual(made.content, sample);
  }
});

test('일곱 예시: 둘만 PR 하나씩을 만들고 나머지는 지금처럼 올리브로 간다. 문장이 셋이어도 파일과 PR은 하나다', async () => {
  const h = await setup();
  const ordinary = ['이거 기억해 둬', '백업은 새벽 3시에 돌아. 기억해 둬', '오늘의 번호는 7이야. 기억해줘', '기억해줘: 오늘의 번호는 7이야', '그때 기억해 둬: 라고 했잖아'];
  for (const text of ordinary) assert.equal((await h.say(text)).result, 'submitted', text);
  assert.deepEqual([h.submitted, h.github.sent], [ordinary, []]);
  const first = await h.say('기억해 둬: ' + SAMPLE);
  const second = await h.say('기억해 둬: 하나. 둘. 셋.');
  assert.deepEqual([first.result, second.result, h.submitted.length], ['opened', 'opened', ordinary.length]);
  assert.deepEqual(h.github.pulls.map(pull => [pull.number, pull.state, pull.base.ref, pull.draft]), [[41, 'open', 'main', false], [42, 'open', 'main', false]]);
  assert.deepEqual(added(h.github, 41), [[PATH, '---\nchecked_at: 2027-01-15\nrecheck_due: 2027-04-15\nsource: 관리자의 말\n---\n\n# 관리자가 기억해 두라고 한 말\n\n' + SAMPLE + '\n']]);
  assert.deepEqual(added(h.github, 42).map(([path, text]) => [path, text!.split('\n').at(-2)]), [['lessons/remembered/' + sha256('하나. 둘. 셋.').slice(0, 12) + '.md', '하나. 둘. 셋.']]);
  assert.deepEqual(first.answers, ['PR #41으로 올렸어요. 병합하면 그 뒤에 새로 시작하는 대화부터 알아요. ' + link(41)]);
});

test('관리 요청의 낱말이 든 문장도 올린다. 기억이 꺼져 있으면 그 글은 관리 요청이라 거절한다', async () => {
  const text = '기억해 둬: 계정 전환은 CLI로만 한다';
  const on = await setup();
  assert.deepEqual([(await on.say(text)).result, on.github.open.length], ['opened', 1]);
  const off = await setup({ on: false });
  const said = await off.say(text);
  assert.deepEqual([said.result, said.answers, off.github.sent], ['admin_refused', [FRONT_TEXT.adminOnly], []]);
});

// ---- 문장이 남는 자리

test('문장은 PR의 변경 내용에만 있다: 답, 기록, 지표, DB의 모든 행, PR 제목과 본문, 커밋 글, 브랜치 이름에 없고, GitHub이 오류에 문장을 되돌려 줘도 새지 않는다', async () => {
  const canary = '표식QZX7문장';
  const sentence = '백업은 ' + canary + ' 새벽에 돈다';
  // base64는 표식이 글의 몇째 바이트에서 시작하느냐에 따라 세 가지로 적힌다. 앞뒤 글과 섞이는 끝 글자는 뺀다.
  const base64 = [0, 1, 2].map(pad => { const bytes = Buffer.from(' '.repeat(pad) + canary); return bytes.toString('base64').slice(pad ? 4 : 0, Math.floor(bytes.length / 3) * 4); });
  const forms = [canary, encodeURIComponent(canary), JSON.stringify(canary).slice(1, -1), ...base64, ...base64.map(form => form.replaceAll('+', '-').replaceAll('/', '_'))];
  const hidden = (value: string) => !forms.some(form => value.includes(form));
  for (const before of ['', 'x', 'xx']) for (const encoded of [before + sentence, encodeURIComponent(before + sentence), Buffer.from(before + sentence).toString('base64'), Buffer.from(before + sentence).toString('base64url')]) assert.equal(hidden(encoded), false, encoded);
  const dump = async (db: Database) => {
    const tables = (await db.query<{ name: string }>("SELECT quote_ident(table_name) AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")).rows;
    const rows: string[] = [];
    for (const { name } of tables) rows.push(...(await db.query<{ row: string }>('SELECT row_to_json(t)::text AS row FROM ' + name + ' t')).rows.map(item => item.row));
    return rows;
  };
  const h = await setup();
  const said = await h.say('기억해 둬: ' + sentence);
  const again = await h.say('기억해 둬: ' + sentence);
  assert.deepEqual([said.result, again.result], ['opened', 'pending']);
  assert.ok(added(h.github, 41)[0]![1]!.includes(sentence));
  const blobs = h.github.mutations(WRITES.blob);
  assert.equal(blobs.length, 1);
  assert.ok(Buffer.from((blobs[0]!.body as { content: string }).content, 'base64').toString().includes(sentence));
  for (const sent of h.github.sent.filter(item => item !== blobs[0])) assert.ok(hidden(sent.path + JSON.stringify(sent.body ?? '')), sent.path);
  await h.deliver();

  // 오류를 하나씩 되돌려 준다. 상태 있는 거절, 스키마에 안 맞는 답, 던진 오류의 글에 모두 문장을 싣는다.
  const faults: (() => Response)[] = [() => json({ message: sentence }, 422), () => json({ message: sentence }, 500), () => json({ sha: sentence }, 201), () => { throw new Error(sentence); }];
  for (const [step, route] of Object.entries({ installation: /installation$/, token: /access_tokens$/, repository: /GET \/repos\/ukyi-app\/olive-knowledge$/, ...WRITES })) for (const fault of faults) {
    h.github.before = path => route.test(path) ? fault() : undefined;
    const failed = await h.say('기억해 둬: ' + sentence + step + faults.indexOf(fault));
    assert.ok(['failed', 'unknown'].includes(failed.result), step + ' ' + failed.result);
    assert.equal(failed.answers.length, 1);
  }
  await h.deliver();
  const rows = await dump(h.db);
  assert.ok(rows.some(row => row.includes('PR #41')));
  for (const text of [...rows, ...h.logs.map(item => JSON.stringify(item)), ...h.f.rest.messages.map(item => JSON.stringify(item))]) assert.ok(hidden(text), text.slice(0, 300));
  // 기록은 결과 이름과 고정 코드뿐이다.
  for (const item of h.logs as { event: string; code?: string }[]) if (item.event === 'front_remember') assert.match(item.code ?? 'none', /^[a-z0-9_]{1,60}$/);
  assert.equal(h.f.rest.messages[0]!.body.content.split('\n')[0], said.answers[0]);

  // 지표는 뜬 봇이 8080의 /metrics로 내보내는 글 전체를 본다. 올리고, 같은 문장에 답하고, GitHub이 문장을 되돌려 준 오류로 실패한 뒤다.
  const e = await entry(true, true);
  try {
    await waitFor(() => e.trace.count('commands_registered') === 1);
    let id = 800_002;
    const ended = async (text: string) => {
      const key = 'front:' + id;
      e.dispatch(String(id++), '기억해 둬: ' + text);
      await waitFor(async () => (await e.db.query('SELECT 1 FROM outbox WHERE idempotency_key = $1', [key])).rows.length === 1);
    };
    await ended(sentence);
    await ended(sentence);
    for (const route of [/installation$/, WRITES.blob]) for (const fault of faults) {
      e.github.before = path => route.test(path) ? fault() : undefined;
      await ended(sentence + id);
    }
    assert.deepEqual(e.trace.events.filter(item => item.name === 'front_remember').map(item => (item.detail as { result: string }).result), ['opened', 'pending', 'failed', 'failed', 'failed', 'failed', 'failed', 'unknown', 'unknown', 'unknown']);
    const response = await fetch('http://127.0.0.1:' + e.live.publisher.ports.app + '/metrics');
    const metrics = await response.text();
    assert.equal(response.status, 200);
    // 앞은 늘 있는 계열이고 뒤는 링크를 켜야 나오는 계열이다.
    for (const line of [/^homelab_bot_gateway_connected 1$/m, /^homelab_bot_front_input_total\{result="accepted"\} 0$/m]) assert.match(metrics, line);
    assert.ok(hidden(metrics), metrics);
  } finally { await e.live.close(); }
});

test('나가는 요청: 저장소 하나와 그 번호로 좁힌 토큰 셋, 읽기, 쓰기 다섯이 전부이고, PR의 글은 고정 글이다', async () => {
  const h = await setup();
  await h.say('기억해 둬: ' + SAMPLE);
  const repo = '/repos/' + NAME;
  const branch = h.github.pulls[0]!.head.ref;
  assert.match(branch, /^bot\/change\/c[0-9a-f]{24}$/);
  assert.deepEqual(h.github.sent.map(item => (item.method + ' ' + item.path).replaceAll(/[0-9a-f]{40}/g, 'SHA').replaceAll(branch, 'BRANCH')), ['GET ' + repo + '/installation', 'POST /app/installations/900/access_tokens', 'GET ' + repo,
    'POST /app/installations/900/access_tokens', 'GET ' + repo + '/git/ref/heads/main', 'GET ' + repo + '/git/commits/SHA', 'GET ' + repo + '/git/trees/SHA?recursive=1', 'GET ' + repo + '/pulls?state=all&head=ukyi-app:BRANCH&per_page=100', 'GET ' + repo + '/git/ref/heads/BRANCH',
    'POST /app/installations/900/access_tokens', 'POST ' + repo + '/git/blobs', 'POST ' + repo + '/git/trees', 'POST ' + repo + '/git/commits', 'POST ' + repo + '/git/refs', 'POST ' + repo + '/pulls']);
  assert.deepEqual(h.github.issued.map(item => [item.repositoryIds, item.permissions]), [[[REPO.id], { contents: 'read' }], [[REPO.id], { contents: 'read', pull_requests: 'write' }], [[REPO.id], { contents: 'write' }]]);
  assert.deepEqual([h.github.pulls[0]!.title, h.github.pulls[0]!.body], ['관리자가 기억해 두라고 한 말 (641338989406)',
    '관리자가 Discord에서 `기억해 둬:` 뒤에 쓴 글을 그대로 옮겼습니다. 모델은 이 PR에 글을 쓰지 않았습니다. 봇은 이 문장이 맞는지, 다른 글과 어긋나는지, 어디서 옮겨 온 글인지 확인하지 않았습니다.']);
});

// ---- 올리지 않는 때

test('거절: 비밀 꼴, 개인 정보, 인용, 빈 문장, 500자 초과, 쓸 수 없는 글자에는 GitHub 요청이 하나도 없다', async () => {
  const h = await setup();
  for (const secret of ['열쇠는 ghp_' + 'a'.repeat(36), '메일은 someone@example.com', '주소는 192.168.0.7', '<@123456789012345678>이 맡는다']) {
    const said = await h.say('기억해 둬: ' + secret);
    assert.deepEqual([said.result, said.answers], ['withheld', [REMEMBER_TEXT.withheld]], secret);
  }
  for (const text of ['기억해 둬:', '기억해 둬: \u200b', '기억해 둬: ' + '가'.repeat(501), '기억해 둬: 가\n> 옮긴 글', '> 옮긴 글\n기억해 둬: 가', '기억해 둬: 가\n>>> 옮긴 글\n나', '기억해 둬: 가\u0007나', '기억해 둬: 가\ud800']) {
    const said = await h.say('', { text: '<@' + BOT + '> ' + text }).then(async one => one.result === 'ignored' || one.result === 'submitted' ? h.say('', { text: text.replace('기억해', '<@' + BOT + '> 기억해') }) : one);
    assert.deepEqual([said.result, said.answers], ['refused', [REMEMBER_TEXT.refused]], text);
  }
  assert.deepEqual(h.github.sent, []);
  // 상한은 코드 포인트로 센다.
  assert.equal((await h.say('기억해 둬: ' + '🙂'.repeat(500))).result, 'opened');
});

test('정지: 원장이 닫혔거나 읽지 못하면 GitHub 요청이 없고 지금의 고정 안내로 답한다', async () => {
  const closed = await setup();
  await closed.stop();
  const said = await closed.say('기억해 둬: ' + SAMPLE);
  assert.deepEqual([said.result, said.answers, closed.github.sent], ['stopped', [FRONT_TEXT.stopped], []]);
  const unread = await setup();
  unread.broken.stop = true;
  const other = await unread.say('기억해 둬: ' + SAMPLE);
  assert.deepEqual([other.result, other.answers, unread.github.sent], ['unreadable', [FRONT_TEXT.unavailable], []]);
  assert.ok(unread.logs.some(item => (item as { event: string }).event === 'stop_ledger_unreadable'));
});

test('쓰기마다 정지와 권한을 다시 본다: 어느 쓰기 직전에 걸려도 그 쓰기부터 하나도 나가지 않는다', async () => {
  const order = Object.entries(WRITES);
  // 그 쓰기 바로 앞 요청이 GitHub에 닿은 때 건다.
  const previous: Record<string, RegExp> = { blob: /GET .*\/git\/ref\/heads\/bot/, tree: WRITES.blob, commit: WRITES.tree, ref: WRITES.commit, pull: WRITES.ref };
  for (const how of ['stop', 'unreadable', 'revoked'] as const) for (const [index, [step]] of order.entries()) {
    const h = await setup();
    let revoked = false;
    const authorize = h.f.gate.authorize.bind(h.f.gate);
    h.f.gate.authorize = async (...args) => { if (revoked) throw new Denied(); return authorize(...args); };
    h.github.before = async route => {
      if (!previous[step]!.test(route)) return;
      if (how === 'stop') await prepareStop(h.f.store, 'fixture_admin'); else if (how === 'unreadable') h.broken.stop = true; else revoked = true;
    };
    const said = await h.say('기억해 둬: ' + SAMPLE);
    assert.deepEqual(h.github.mutations().map(item => item.path.split('/').at(-1)), ['blobs', 'trees', 'commits', 'refs', 'pulls'].slice(0, index), how + ' ' + step);
    // 아무것도 닿지 않았을 때만 "저장된 것은 없어요"나 정지 안내를 말한다.
    const nothing = how === 'revoked' ? 'failed' : how === 'stop' ? 'stopped' : 'unreadable';
    assert.deepEqual([said.result, said.answers], index ? ['unknown', [REMEMBER_TEXT.unknown]] : [nothing, [REMEMBER_TEXT[nothing]]], how + ' ' + step);
    await opened.pop()!.close();
  }
});

// 그 쓰기의 권한 확인이 끝났지만 아직 돌아오지 않은 때에 한 번 끼어든다.
function duringAuthorize(h: Awaited<ReturnType<typeof setup>>, before: RegExp, run: () => Promise<unknown>) {
  let armed = false;
  h.github.before = route => { if (before.test(route)) armed = true; };
  const authorize = h.f.gate.authorize.bind(h.f.gate);
  h.f.gate.authorize = async (...args) => {
    const policy = await authorize(...args);
    if (armed) { armed = false; h.github.before = () => {}; await run(); }
    return policy;
  };
}
const BEFORE_BLOB = /GET .*\/git\/ref\/heads\/bot/;

test('권한을 확인하는 사이 정지가 확정되면 그 쓰기는 나가지 않는다: 첫 쓰기면 GitHub 쓰기 없이 정지 글로 답하고, PR 만들기면 PR이 없다', async () => {
  for (const [before, writes, result] of [[BEFORE_BLOB, [], 'stopped'], [WRITES.ref, ['blobs', 'trees', 'commits', 'refs'], 'unknown']] as const) {
    const h = await setup();
    duringAuthorize(h, before, h.stop);
    const said = await h.say('기억해 둬: ' + SAMPLE);
    assert.deepEqual([h.github.mutations().map(item => item.path.split('/').at(-1)), h.github.pulls, said.result, said.answers, await h.marks()], [writes, [], result, [REMEMBER_TEXT[result]], []]);
  }
});

test('쓰기 직전의 허가는 정지 명령이 잠금을 기다리는 시간보다 짧게 끝나고, 이 말의 남은 시한이 더 짧으면 그 안에 끝난다', async () => {
  const h = await setup();
  assert.equal((await h.say('기억해 둬: ' + SAMPLE)).result, 'opened');
  assert.equal(h.permits.length, Object.keys(WRITES).length);
  for (const left of h.permits) assert.ok(left !== undefined && left > 0 && left < LOCK_WAIT_MS, String(left));

  const late = await setup({ ports: { deadlineMs: 2_500 } });
  let first: number | undefined;
  // PR을 만들기 바로 앞에서 시한이 500ms 넘게 남지 않게 한다.
  late.github.before = async route => {
    first ??= performance.now();
    if (WRITES.ref.test(route)) while (performance.now() < first + 2_000) await new Promise(resolve => setTimeout(resolve, 10));
  };
  await late.say('기억해 둬: ' + SAMPLE);
  const last = late.permits.at(-1);
  assert.equal(late.permits.length, Object.keys(WRITES).length);
  assert.ok(last !== undefined && last > 0 && last <= 500, String(last));
});

const socket = process.env.HOMELAB_TEST_PG_SOCKET;
const needsPostgres = { skip: socket ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)' };
async function realDatabase() {
  const admin = new pg.Pool({ host: socket, user: 'postgres', database: 'postgres', max: 1 });
  const name = `remember_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const pool = new pg.Pool({ host: socket, user: 'postgres', database: name, max: 6 });
  // 시한이 지난 연결을 버리는 사이 서버가 보낸 종료 알림은 풀의 오류로 온다. main.ts의 풀처럼 받아 두지 않으면 시험이 가끔 떨어진다.
  pool.on('error', () => {});
  return { admin, name, db: new Postgres(pool), close: async () => { await pool.end(); await dropDatabase(admin, name); await admin.end(); } };
}
test('실제 PostgreSQL: 다른 연결이 적는 중인 정지는 끝나기를 기다려 보고, 원장이 끝내 잠겨 있으면 읽지 못한 것으로 답한다. 둘 다 GitHub 쓰기가 없다', needsPostgres, async () => {
  const { admin, name, db, close } = await realDatabase();
  try {
    await migrate(db);
    const waiting = async () => (await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", [name])).rows.length > 0;
    // 잠금을 쥔 채 seen이 참이 될 때까지, 길어야 most ms를 둔다.
    const hold = async (h: Awaited<ReturnType<typeof setup>>, stops: boolean, most: number, seen: () => Promise<boolean>) => {
      let locked!: () => void;
      const ready = new Promise<void>(resolve => { locked = resolve; });
      const done = db.transaction(async tx => {
        await tx.query('LOCK TABLE front_stop_ledger IN SHARE ROW EXCLUSIVE MODE');
        if (stops) await tx.query("INSERT INTO front_stop_ledger(generation, phase, actor, recorded_at) VALUES (1, 'stop_prepared', 'fixture_admin', $1)", [h.f.now()]);
        locked();
        for (const from = performance.now(); performance.now() - from < most && !await seen();) await new Promise(resolve => setTimeout(resolve, 5));
      });
      await ready;
      return { done };
    };
    for (const [stops, most, seen, result] of [[false, 1_500, async () => false, 'unreadable'], [true, 500, waiting, 'stopped']] as const) {
      const h = await setup({ db });
      let holder: { done: Promise<unknown> } | undefined;
      duringAuthorize(h, BEFORE_BLOB, async () => { holder = await hold(h, stops, most, seen); });
      const input = h.message('기억해 둬: ' + SAMPLE, { id: stops ? '2001' : '2002' });
      const ended = await h.remember.receive(input, { sentence: SAMPLE, quoted: false }, 'fixture-v1');
      assert.ok(holder);
      await holder.done;
      assert.deepEqual([ended, await h.answers(input.id), h.github.mutations()], [result, [REMEMBER_TEXT[result]], []]);
    }
  } finally { await close(); }
});

test('실제 PostgreSQL: 허가가 원장의 잠금을 쥔 채 DB의 응답이 1.5초 늦어도 다른 연결의 정지 준비는 성공하고, 그 쓰기는 나가지 않는다', needsPostgres, async () => {
  const { db, close } = await realDatabase();
  try {
    await migrate(db);
    let stopped: Promise<string> | undefined;
    // 허가의 마지막 조회가 서버에서 끝난 뒤 그 답만 늦춘다. 서버는 다음 명령을 기다리며 잠금을 쥐고 있다.
    const slow: Database = { query: (sql, params) => db.query(sql, params), transaction: (fn, deadline) => db.transaction(tx => fn({ ...tx, query: async <T>(sql: string, params?: unknown[]) => {
      const answer = await tx.query<T>(sql, params);
      if (!stopped && sql.includes('FROM denied_actors')) {
        stopped = prepareStop(h.f.store, 'fixture_admin').then(step => step.outcome, (error: { code?: string }) => 'failed ' + error.code);
        await new Promise(resolve => setTimeout(resolve, 1_500));
      }
      return answer;
    } }), deadline) };
    const h = await setup({ db: slow });
    const input = h.message('기억해 둬: ' + SAMPLE);
    const ended = await h.remember.receive(input, { sentence: SAMPLE, quoted: false }, 'fixture-v1');
    assert.deepEqual([await stopped, h.github.mutations(), ended, await h.answers(input.id)], ['changed', [], 'failed', [REMEMBER_TEXT.failed]]);
    assert.deepEqual((await db.query('SELECT generation::text, phase FROM front_stop_ledger')).rows, [{ generation: '1', phase: 'stop_prepared' }]);
  } finally { await close(); }
});

// 읽는 글이 count개인 저장소. README와 틀은 세지 않는 파일이다.
const files = (count: number) => ({ 'INDEX.md': '색인', 'README.md': '안내', 'templates/a.md': '틀', ...Object.fromEntries(Array.from({ length: count - 1 }, (_, n) => ['runbooks/' + n + '.md', String(n)])) });
test('파일 수: 읽는 글이 56개면 쓰지 않고, 55개면 올린다. 읽지 않는 파일은 세지 않는다', async () => {
  assert.equal(REMEMBER_FILES_MAX, 56);
  const full = await setup({ github: new Knowledge(files(56)) });
  const said = await full.say('기억해 둬: ' + SAMPLE);
  assert.deepEqual([said.result, said.answers, full.github.mutations()], ['full', [REMEMBER_TEXT.full], []]);
  assert.equal((await (await setup({ github: new Knowledge(files(55)) })).say('기억해 둬: ' + SAMPLE)).result, 'opened');
  // 잘린 목록으로는 상한도, 같은 글이 있는지도 알 수 없다.
  const cut = await setup();
  const tree = cut.github.commits.get(cut.github.refs.get('heads/main')!)!.tree;
  cut.github.truncated.add(tree).add(tree + ':flat');
  assert.deepEqual([(await cut.say('기억해 둬: ' + SAMPLE)).answers, cut.github.mutations()], [[REMEMBER_TEXT.failed], []]);
});

test('파일 수가 상한이어도 이미 올린 문장은 그 자리를 알려 준다: 열린 PR이면 그 번호, main에 있으면 그 파일이다. 새 파일이 필요한 말만 많다고 답하고, 어느 쪽도 쓰지 않는다', async () => {
  const h = await setup({ github: new Knowledge(files(55)) });
  assert.equal((await h.say('기억해 둬: ' + SAMPLE)).result, 'opened');
  const main = (all: Record<string, string>) => { h.github.refs.set('heads/main', h.github.commitFiles(all, [h.github.refs.get('heads/main')!]).sha); };
  main(files(REMEMBER_FILES_MAX));
  const writes = h.github.mutations().length;
  const pending = await h.say('기억해 둬: ' + SAMPLE);
  assert.deepEqual([pending.result, pending.answers], ['pending', [rememberText({ kind: 'pending', pull: 41 })]]);
  assert.deepEqual((await h.say('기억해 둬: 다른 문장')).answers, [REMEMBER_TEXT.full]);
  // 닫은 PR의 문장은 새 파일이 필요하다.
  h.github.pulls[0]!.state = 'closed';
  assert.deepEqual((await h.say('기억해 둬: ' + SAMPLE)).answers, [REMEMBER_TEXT.full]);
  main({ ...files(REMEMBER_FILES_MAX), [PATH]: rememberedFile(SAMPLE, h.f.now()).content.toString() });
  assert.deepEqual((await h.say('기억해 둬: ' + SAMPLE)).answers, [rememberText({ kind: 'merged', path: PATH })]);
  assert.equal(h.github.mutations().length, writes);
});

test('저장소: 번호나 이름이 다르거나 공개이거나 공개인지 알 수 없으면 쓰지 않는다', async () => {
  const good = { id: REPO.id, full_name: NAME, private: true, visibility: 'private' };
  for (const repository of [{ ...good, id: 9 }, { ...good, full_name: 'ukyi-app/other' }, { ...good, private: false, visibility: 'public' }, { ...good, visibility: 'public' }, { id: REPO.id, full_name: NAME }]) {
    const h = await setup();
    h.github.repository = repository;
    const said = await h.say('기억해 둬: ' + SAMPLE);
    assert.deepEqual([said.result, said.answers, h.github.mutations()], ['failed', [REMEMBER_TEXT.failed], []], JSON.stringify(repository));
    await opened.pop()!.close();
  }
  assert.equal(KNOWLEDGE_REPOSITORY, NAME);
});

test('토큰: 받은 저장소나 권한이 요청과 정확히 같지 않으면 어느 토큰이든 쓰지 않는다', async () => {
  const repositories = [{ id: REPO.id, full_name: NAME }];
  const wrong: ((asked: Record<string, string>) => Record<string, unknown>)[] = [
    asked => ({ permissions: { ...asked, administration: 'write' }, repositories }), asked => ({ permissions: { ...asked, contents: asked.contents === 'read' ? 'write' : 'read' }, repositories }),
    asked => ({ permissions: asked, repositories: [{ id: 9, full_name: NAME }] }), asked => ({ permissions: asked, repositories: [{ id: REPO.id, full_name: 'ukyi-app/other' }] }),
    asked => ({ permissions: asked, repositories: [...repositories, { id: 9, full_name: 'ukyi-app/other' }] }), asked => ({ permissions: asked })];
  for (const nth of [1, 2, 3]) for (const answer of wrong) {
    const h = await setup();
    let count = 0;
    h.github.before = (route, body) => route.includes('access_tokens') && ++count === nth
      ? json({ token: 'ghs_fixturewrong', expires_at: new Date(h.f.now() + 3_600_000).toISOString(), ...answer((body as { permissions: Record<string, string> }).permissions) }, 201) : undefined;
    assert.deepEqual([(await h.say('기억해 둬: ' + SAMPLE)).result, h.github.mutations(), count], ['failed', [], nth], nth + ' ' + wrong.indexOf(answer));
    await opened.pop()!.close();
  }
});

// ---- 같은 문장

test('같은 문장: 두 번 보내거나 함께 보내도 열린 PR은 하나이고, 다시 온 같은 글에는 아무것도 하지 않는다', async () => {
  const h = await setup();
  const [one, two] = await Promise.all([h.say('기억해 둬: ' + SAMPLE), h.say('기억해 둬:  ' + SAMPLE + '\n')]);
  assert.deepEqual([one.result, two.result, h.github.pulls.length], ['opened', 'pending', 1]);
  assert.deepEqual(two.answers, ['같은 문장이 PR #41에 이미 있어요. ' + link(41)]);
  const sent = h.github.sent.length;
  const outcome = await h.front.receive(one.input);
  assert.ok(outcome.outcome === 'remember');
  assert.deepEqual([await outcome.result, h.github.sent.length, await h.answers(one.id)], ['repeated', sent, one.answers]);
});

test('답을 잃어도 열린 PR은 하나다: PR이 만들어졌으면 찾아 그 번호를 답하고, 찾지 못하면 모른다고 답한 뒤 다시 보낼 때 그 PR을 알려 준다', async () => {
  const found = await setup();
  found.github.fail(WRITES.pull, 'lose_response');
  assert.deepEqual([(await found.say('기억해 둬: ' + SAMPLE)).answers, found.github.pulls.length], [[rememberText({ kind: 'opened', pull: 41 })], 1]);
  const unsure = await setup();
  unsure.github.fail(WRITES.pull, 'lose_response');
  let asked = 0;
  unsure.github.before = route => /GET .*\/pulls$/.test(route) && ++asked === 2 ? json({}, 502) : undefined;
  assert.deepEqual((await unsure.say('기억해 둬: ' + SAMPLE)).answers, [REMEMBER_TEXT.unknown]);
  assert.deepEqual([(await unsure.say('기억해 둬: ' + SAMPLE)).answers, unsure.github.pulls.length], [[rememberText({ kind: 'pending', pull: 41 })], 1]);
});

test('답을 잃어도: 쓰기마다 답만 사라지거나 GitHub이 거절해도 다시 보내면 열린 PR 하나로 끝난다', async () => {
  for (const [step, route] of Object.entries(WRITES)) for (const mode of ['lose_response', 'reset_before_apply', { status: 500 }, { status: 403 }] as const) {
    const h = await setup();
    h.github.fail(route, mode);
    const first = await h.say('기억해 둬: ' + SAMPLE);
    // 첫 쓰기가 거절됐을 때만 남은 것이 없다고 말한다.
    const label = step + ' ' + JSON.stringify(mode);
    if (typeof mode === 'object' && mode.status === 403 && step === 'blob') assert.deepEqual(first.answers, [REMEMBER_TEXT.failed], label);
    else assert.ok(['unknown', 'opened'].includes(first.result), label);
    // 날이 바뀐 뒤에도 앞서 연 PR을 알아본다.
    h.f.advance(3 * 86_400_000);
    h.github.clock = h.f.now();
    await h.say('기억해 둬: ' + SAMPLE);
    assert.deepEqual([h.github.open.length, h.github.pulls.length], [1, 1], label);
    // main과 PR의 브랜치. PR만 못 만들었으면 그때의 브랜치가 하나 남는다.
    assert.equal(h.github.refs.size, step === 'pull' && mode !== 'lose_response' ? 3 : 2, label);
    await opened.pop()!.close();
  }
});

// 브랜치를 main에 files를 더한 커밋으로 옮긴다. earlier를 주면 그것을 더한 커밋을 사이에 둔다. 열린 PR의 머리는 GitHub에서처럼 브랜치를 따라간다.
function rewrite(github: Knowledge, name: string, files: Record<string, string>, earlier?: Record<string, string>, modes?: Record<string, string>) {
  const main = github.refs.get('heads/main')!;
  const kept = Object.fromEntries(github.leaves(github.commits.get(main)!.tree).map(leaf => [leaf.path, github.blobs.get(leaf.blobSha)!.toString()]));
  const parent = earlier ? github.commitFiles({ ...kept, ...earlier }, [main]).sha : main;
  const { sha } = github.commitFiles({ ...kept, ...earlier, ...files }, [parent], modes);
  github.refs.set('heads/' + name, sha);
  for (const pull of github.open) if (pull.head.ref === name) pull.head.sha = sha;
}
const branchOf = (github: Knowledge) => [...github.refs.keys()].find(name => name.startsWith('heads/bot/'))!.slice('heads/'.length);

test('PR 없이 남은 브랜치는 이 문장의 것이든 아니든 다시 쓰지 않고, 건드리지도 않는다. 다음 이름의 브랜치로 새로 올린다', async () => {
  for (const how of ['그대로', '커밋이 더 있음', '다른 글']) {
    const h = await setup();
    h.github.fail(WRITES.pull, 'reset_before_apply');
    assert.equal((await h.say('기억해 둬: ' + SAMPLE)).result, 'unknown', how);
    const stale = branchOf(h.github);
    if (how === '커밋이 더 있음') h.github.moveBase(stale);
    if (how === '다른 글') rewrite(h.github, stale, { 'lessons/other.md': '다른 글\n' });
    const kept = h.github.refs.get('heads/' + stale);
    const from = h.github.mutations().length;
    const said = await h.say('기억해 둬: ' + SAMPLE);
    assert.deepEqual([said.answers, h.github.pulls.length], [[rememberText({ kind: 'opened', pull: 41 })], 1], how);
    const { head } = h.github.pulls[0]!;
    assert.notEqual(head.ref, stale, how);
    assert.deepEqual([h.github.refs.get('heads/' + stale), h.github.commits.get(head.sha)!.parents, added(h.github, 41).map(([path]) => path)], [kept, [h.github.refs.get('heads/main')], [PATH]], how);
    assert.deepEqual(h.github.mutations().slice(from).map(item => item.method + ' ' + item.path.split('/').at(-1)), ['POST blobs', 'POST trees', 'POST commits', 'POST refs', 'POST pulls'], how);
    assert.equal((await h.say('기억해 둬: ' + SAMPLE)).result, 'pending', how);
    await opened.pop()!.close();
  }
});

test('이 문장의 브랜치가 남아 있는 것을 보고도 올리지 못하면 저장된 것이 없다고 하지 않는다: 이름을 다 썼을 때, 다음 이름을 읽지 못했을 때, 첫 쓰기가 거절됐을 때', async () => {
  const LEFT = '지금은 PR을 올리지 못했어요. 문장이 든 브랜치가 GitHub에 남아 있을 수 있어요.';
  for (const [how, leftovers, code] of [['이름을 다 씀', 10, 'branch_rounds_exhausted'], ['읽기 실패', 1, 'read_http_502'], ['쓰기 거절', 1, 'blob_http_403']] as const) {
    const h = await setup();
    for (let n = 0; n < leftovers; n++) {
      h.github.fail(WRITES.pull, 'reset_before_apply');
      assert.equal((await h.say('기억해 둬: ' + SAMPLE)).result, 'unknown', how);
    }
    assert.equal(h.github.refs.size, 1 + leftovers, how);
    const writes = h.github.mutations().length;
    let listed = 0;
    if (how === '읽기 실패') h.github.before = route => /GET .*\/pulls$/.test(route) && ++listed === 2 ? json({}, 502) : undefined;
    if (how === '쓰기 거절') h.github.fail(WRITES.blob, { status: 403 });
    h.logs.length = 0;
    const said = await h.say('기억해 둬: ' + SAMPLE);
    assert.deepEqual([said.answers, h.logs, await h.marks()], [[LEFT], [{ event: 'front_remember', result: 'leftover', code }], []], how);
    assert.equal(h.github.mutations().length - writes, how === '쓰기 거절' ? 1 : 0, how);
    await opened.pop()!.close();
  }
});

test('이 문장의 PR이 닫힌 것만 보고 다음 이름을 읽지 못해도 저장된 것이 없다고 하지 않는다', async () => {
  const h = await setup();
  assert.equal((await h.say('기억해 둬: ' + SAMPLE)).result, 'opened');
  h.github.pulls[0]!.state = 'closed';
  h.github.refs.delete('heads/' + branchOf(h.github));
  const marks = await h.marks();
  const writes = h.github.mutations().length;
  let listed = 0;
  h.github.before = route => /GET .*\/pulls$/.test(route) && ++listed === 2 ? json({}, 502) : undefined;
  const said = await h.say('기억해 둬: ' + SAMPLE);
  assert.deepEqual([said.result, said.answers], ['leftover', ['지금은 PR을 올리지 못했어요. 문장이 든 브랜치가 GitHub에 남아 있을 수 있어요.']]);
  assert.deepEqual([h.github.mutations().length - writes, await h.marks()], [0, marks]);
});

test('답을 잃은 PR 요청이 늦게 처리돼도, 다시 보낼 때 그 PR이 보이면 새로 열지 않고 그 PR을 안내한다', async () => {
  const h = await setup();
  h.github.fail(WRITES.pull, 'reset_before_apply');
  assert.equal((await h.say('기억해 둬: ' + SAMPLE)).result, 'unknown');
  const name = branchOf(h.github);
  h.github.addPull({ head: { ref: name, sha: h.github.refs.get('heads/' + name)!, repo: { id: REPO.id } }, base: { ref: 'main', repo: { id: REPO.id } } });
  assert.deepEqual([(await h.say('기억해 둬: ' + SAMPLE)).answers, h.github.pulls.length], [[rememberText({ kind: 'pending', pull: 41 })], 1]);
});

test('연 PR의 머리가 확인한 커밋이 아니거나 바탕이 main이 아니면 올렸다고 하지 않고 표식도 없다. 다시 보내면 그 문장의 PR을 새로 연다', async () => {
  for (const how of ['answered', 'lost', 'base']) {
    const h = await setup();
    if (how === 'lost') h.github.fail(WRITES.pull, 'lose_response');
    let once = true;
    h.github.before = route => {
      if (!WRITES.pull.test(route) || !once) return;
      once = false;
      const name = branchOf(h.github);
      if (how !== 'base') return rewrite(h.github, name, { 'lessons/other.md': '다른 글\n' });
      return json(h.github.addPull({ head: { ref: name, sha: h.github.refs.get('heads/' + name)!, repo: { id: REPO.id } }, base: { ref: 'other', repo: { id: REPO.id } } }), 201);
    };
    const said = await h.say('기억해 둬: ' + SAMPLE);
    assert.deepEqual([said.result, said.answers, h.github.pulls.length, await h.marks()], ['unknown', [REMEMBER_TEXT.unknown], 1, []], how);
    const again = await h.say('기억해 둬: ' + SAMPLE);
    assert.deepEqual([again.answers, added(h.github, 42).map(([path]) => path), await h.marks()], [[rememberText({ kind: 'opened', pull: 42 })], [PATH], [[again.id, { pull: 42 }]]], how);
    await opened.pop()!.close();
  }
});

test('앞서 열린 PR: 머리에 이 문장의 파일이 그대로 있을 때만 이미 있다고 답한다. 없거나 고쳐졌으면 새 PR을 열고, 읽지 못하면 모른다고 답하며 쓰지 않는다', async () => {
  const h = await setup();
  await h.say('기억해 둬: ' + SAMPLE);
  const name = h.github.pulls[0]!.head.ref;
  const from = h.github.sent.length;
  assert.equal((await h.say('기억해 둬: ' + SAMPLE)).result, 'pending');
  const repo = '/repos/' + NAME;
  // 앞의 여덟은 새 문장과 같다. 끝의 둘이 그 PR의 머리 커밋과 그 트리다.
  assert.deepEqual(h.github.sent.slice(from).map(item => (item.method + ' ' + item.path).replaceAll(/[0-9a-f]{40}/g, 'SHA').replaceAll(name, 'BRANCH')), ['GET ' + repo + '/installation', 'POST /app/installations/900/access_tokens', 'GET ' + repo,
    'POST /app/installations/900/access_tokens', 'GET ' + repo + '/git/ref/heads/main', 'GET ' + repo + '/git/commits/SHA', 'GET ' + repo + '/git/trees/SHA?recursive=1', 'GET ' + repo + '/pulls?state=all&head=ukyi-app:BRANCH&per_page=100',
    'GET ' + repo + '/git/commits/SHA', 'GET ' + repo + '/git/trees/SHA?recursive=1']);

  const writes = h.github.mutations().length;
  const marks = await h.marks();
  const head = h.github.pulls[0]!.head.sha;
  const { tree } = h.github.commits.get(head)!;
  h.github.before = route => route.endsWith('/git/commits/' + head) ? json({}, 502) : undefined;
  const failed = await h.say('기억해 둬: ' + SAMPLE);
  h.github.before = () => {};
  h.github.truncated.add(tree).add(tree + ':flat');
  const cut = await h.say('기억해 둬: ' + SAMPLE);
  h.github.truncated.clear();
  for (const said of [failed, cut]) assert.deepEqual([said.result, said.answers], ['unknown', [REMEMBER_TEXT.unknown]]);
  assert.deepEqual([h.github.mutations().length, await h.marks()], [writes, marks]);

  const content = rememberedFile(SAMPLE, h.f.now()).content.toString();
  for (const [how, files, modes] of [['고침', { [PATH]: content + '덧붙인 글\n' }, {}], ['파일 없음', { 'lessons/other.md': content }, {}], ['보통 파일이 아님', { [PATH]: content }, { [PATH]: '120000' }]] as const) {
    const one = await setup();
    await one.say('기억해 둬: ' + SAMPLE);
    rewrite(one.github, one.github.pulls[0]!.head.ref, files, undefined, modes);
    assert.deepEqual((await one.say('기억해 둬: ' + SAMPLE)).answers, [rememberText({ kind: 'opened', pull: 42 })], how);
    // 새 PR은 하나만 는다.
    assert.deepEqual([(await one.say('기억해 둬: ' + SAMPLE)).answers, one.github.open.length], [[rememberText({ kind: 'pending', pull: 42 })], 2], how);
    await opened.pop()!.close();
  }
});

test('앞서 열린 PR에 다른 변경이 함께 있거나 main이 앞서 나가도, 이 문장이 그대로 있으면 이미 있다고 답하고 쓰지 않는다', async () => {
  for (const how of ['앞선 커밋에 다른 글', '같은 커밋에 다른 글', 'main만 나아감']) {
    const h = await setup();
    await h.say('기억해 둬: ' + SAMPLE);
    const name = branchOf(h.github);
    const sentence = { [PATH]: rememberedFile(SAMPLE, h.f.now()).content.toString() };
    const other = { 'lessons/other.md': '다른 글\n' };
    if (how === 'main만 나아감') h.github.moveBase('main'); else if (how === '같은 커밋에 다른 글') rewrite(h.github, name, { ...sentence, ...other }); else rewrite(h.github, name, sentence, other);
    const writes = h.github.mutations().length;
    assert.deepEqual([(await h.say('기억해 둬: ' + SAMPLE)).answers, h.github.mutations().length], [[rememberText({ kind: 'pending', pull: 41 })], writes], how);
    await opened.pop()!.close();
  }
});

test('PR 목록을 읽은 뒤 그 PR의 머리와 main이 함께 움직여도 답은 참이다: 그 번호의 PR이 있고, 읽은 머리에 이 문장이 있다', async () => {
  const h = await setup();
  await h.say('기억해 둬: ' + SAMPLE);
  const pull = h.github.pulls[0]!;
  const sentence = { [PATH]: rememberedFile(SAMPLE, h.f.now()).content.toString() };
  rewrite(h.github, pull.head.ref, sentence, { 'lessons/first.md': '첫 글\n' });
  const seen = pull.head.sha;
  let moved = false;
  h.github.before = route => {
    if (moved || !route.endsWith('/git/commits/' + seen)) return;
    moved = true;
    h.github.moveBase(pull.head.ref);
    pull.head.sha = h.github.refs.get('heads/' + pull.head.ref)!;
    h.github.refs.set('heads/main', h.github.commits.get(seen)!.parents[0]!);
  };
  const writes = h.github.mutations().length;
  const said = await h.say('기억해 둬: ' + SAMPLE);
  assert.deepEqual([moved, said.answers, h.github.mutations().length], [true, [rememberText({ kind: 'pending', pull: 41 })], writes]);
  assert.deepEqual([pull.state, h.github.leaves(h.github.commits.get(seen)!.tree).filter(leaf => leaf.path === PATH).map(leaf => h.github.blobs.get(leaf.blobSha)!.toString())], ['open', [sentence[PATH]]]);
});

test('닫은 PR의 문장은 새 PR로 올리고, 병합한 문장은 이미 있다고 답하며, 병합한 뒤 지운 문장은 다시 올린다', async () => {
  const h = await setup();
  await h.say('기억해 둬: ' + SAMPLE);
  h.github.pulls[0]!.state = 'closed';
  assert.equal((await h.say('기억해 둬: ' + SAMPLE)).answers[0], rememberText({ kind: 'opened', pull: 42 }));
  h.github.merge(42);
  const writes = h.github.mutations().length;
  const merged = await h.say('기억해 둬: ' + SAMPLE);
  assert.deepEqual([merged.result, merged.answers, h.github.mutations().length], ['merged', ['이미 기억해 둔 문장이에요. https://github.com/' + NAME + '/blob/main/' + PATH], writes]);
  // 지우는 PR까지 병합했다. 앞 브랜치의 커밋은 이제 main의 이력이라, 그 브랜치로 열면 바뀐 것이 없는 PR이 된다.
  const deleted = h.github.commitFiles({ 'INDEX.md': '# 색인\n', 'lessons/a.md': '글\n' }, [h.github.refs.get('heads/main')!]);
  h.github.refs.set('heads/main', deleted.sha);
  assert.equal((await h.say('기억해 둬: ' + SAMPLE)).result, 'opened');
  assert.deepEqual([h.github.open.map(pull => pull.number), h.github.commits.get(h.github.open[0]!.head.sha)!.parents, added(h.github, 43).map(([path]) => path)], [[43], [deleted.sha], [PATH]]);
});

// ---- 병합하는 길이 없다

test('병합하는 길이 없다: 두 모듈이 보낼 수 있는 쓰기를 모두 모아도 병합, 자동 병합, main에 쓰기가 없고, 지우기가 없으며, PR 고치기는 지식 저장소의 것 하나다', () => {
  const REPOSITORY = /^\/repos\/\(\?!.*?\]\+\/\(\?!.*?\]\+/;
  const writes = [...WRITER_ROUTES, ...APP_ROUTES].filter(route => !route.startsWith('GET ')).map(route => { const [method, ...path] = route.split(' '); return method + ' ' + path.join(' ').replace(REPOSITORY, 'REPO'); });
  assert.deepEqual([...new Set(writes)].sort(), ['PATCH /repos/ukyi-app/olive-knowledge/pulls/[1-9][0-9]{0,9}', 'PATCH REPO/git/refs/heads/bot/change/c[0-9a-f]{24}', 'POST /app/installations/[1-9][0-9]{0,15}/access_tokens', 'POST REPO/git/blobs', 'POST REPO/git/commits', 'POST REPO/git/refs', 'POST REPO/git/trees',
    'POST REPO/pulls', 'POST REPO/pulls/[1-9][0-9]{0,15}/reviews']);
  const repo = '/repos/' + NAME;
  for (const [method, path] of [['PUT', repo + '/pulls/41/merge'], ['POST', repo + '/pulls/41/merge'], ['PUT', repo + '/pulls/41/update-branch'], ['POST', repo + '/merges'], ['POST', repo + '/merge-upstream'], ['POST', '/graphql'], ['PATCH', '/repos/ukyi-app/other/pulls/41'],
    ['PATCH', repo + '/git/refs/heads/main'], ['PUT', repo + '/contents/lessons/a.md'], ['DELETE', repo + '/git/refs/heads/main'], ['PATCH', repo]] as const) {
    assert.equal(writerRouteAllowed(method, path), false, method + ' ' + path);
    assert.throws(() => assertAllowed(method, path), Denied, method + ' ' + path);
  }
});

test('병합하는 길이 없다: 브랜치 만들기의 이름에 main을 주면 보내지 않고, PR은 저절로 병합되는 값을 싣지 않는다', async () => {
  const github = new Knowledge();
  const receipts = new PublicReceipts();
  const { writer } = createGitHubWriter({ app: { appId: '1', privateKey: FAKE_APP_KEY }, receipts, send: github.fetch, now: () => github.clock, authorizeWrite: async () => {},
    repositories: async () => ({ id: REPO.id, fullName: NAME, installationId: REPO.installationId, baseBranches: ['main'] }) });
  const target = { key: { changeId: 'a'.repeat(32), generation: 1 }, repoId: REPO.id };
  assert.deepEqual(await writer.createRef({ target, branch: 'main', sha: 'a'.repeat(40) }), { kind: 'not_sent', code: 'branch_not_allowed' });
  assert.deepEqual(await writer.fastForwardBranch({ target, branch: 'main', expectedHead: 'a'.repeat(40), sha: 'b'.repeat(40) }), { kind: 'not_sent', code: 'branch_not_allowed' });
  assert.deepEqual(github.sent, []);
  const h = await setup();
  const main = h.github.refs.get('heads/main');
  await h.say('기억해 둬: ' + SAMPLE);
  assert.deepEqual(Object.keys(h.github.mutations(WRITES.pull)[0]!.body as object).sort(), ['base', 'body', 'draft', 'head', 'maintainer_can_modify', 'title']);
  assert.equal(h.github.refs.get('heads/main'), main);
});

// ---- 시한, 종료, 답

test('시한: 답이 오지 않으면 요청을 끊고 아는 만큼 답하며, 그 뒤로는 쓰지 않는다. 앞 말을 기다린 말도 자기 시한을 지킨다', async () => {
  const hang = (signal: AbortSignal) => new Promise<never>((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
  for (const [route, result] of [[/installation$/, 'failed'], [WRITES.blob, 'unknown'], [WRITES.pull, 'unknown']] as const) {
    const h = await setup({ ports: { deadlineMs: 300 } });
    const inner = h.github.fetch;
    const send: typeof fetch = (input, init) => route.test((init?.method ?? 'GET') + ' ' + new URL(String(input)).pathname) ? hang(init!.signal!) : inner(input, init);
    Object.assign((h.remember as unknown as { ports: { send: typeof fetch } }).ports, { send });
    const started = Date.now();
    const [one, two] = await Promise.all([h.say('기억해 둬: ' + SAMPLE), h.say('기억해 둬: 다른 문장')]);
    assert.ok(Date.now() - started < 2_000);
    assert.deepEqual([one.result, one.answers], [result, [REMEMBER_TEXT[result]]]);
    // 뒷말의 시한은 앞말보다 늦게 재기 시작해, 그 틈에 쓰기 하나를 보냈으면 모름이다.
    assert.ok(two.result === 'failed' || two.result === 'unknown', two.result);
    assert.deepEqual(two.answers, [REMEMBER_TEXT[two.result]]);
    const writes = h.github.mutations().length;
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual([h.github.mutations().length, h.github.pulls.length], [writes, 0]);
    await opened.pop()!.close();
  }
});

test('종료: 멈추기 시작한 뒤의 말은 GitHub을 부르지 않고 답하고, 하던 말은 idle이 끝까지 기다린다. 시한의 합은 전체 종료 기한보다 짧다', async () => {
  const h = await setup();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let reached!: () => void;
  const waiting = new Promise<void>(resolve => { reached = resolve; });
  h.github.before = async route => { if (WRITES.blob.test(route)) { reached(); await held; } };
  const first = h.say('기억해 둬: ' + SAMPLE);
  await waiting;
  h.stopping.abort();
  const second = h.say('기억해 둬: 다른 문장');
  let idle = false;
  const waited = new Promise(resolve => setTimeout(resolve, 20)).then(() => h.remember.idle()).then(() => { idle = true; });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(idle, false);
  release();
  await waited;
  assert.deepEqual([(await first).result, (await second).result, h.github.pulls.length], ['opened', 'failed', 1]);
  // main.ts의 전체 기한 20초에서 뒤 정리(보낸 글 확인)의 3초를 뺀 값.
  assert.ok(REMEMBER_DEADLINE_MS + REMEMBER_ANSWER_MS < 17_000);
});

test('답을 적지 못하면 다시 하고, 표식은 답과 함께만 남는다', async () => {
  const local = await localDatabase();
  opened.push(local.pg as PGlite);
  let broken = 1;
  const db: Database = { query: local.db.query, transaction: (fn, deadline) => local.db.transaction(async tx => fn({ ...tx, query: async (sql: string, params?: unknown[]) => {
    if (sql.includes('INSERT INTO controls') && broken-- > 0) throw new Error('fixture_lost');
    return tx.query(sql, params);
  } } as Database), deadline) };
  const h = await setup({ ports: { db } });
  // 답과 표식이 한 DB에 있게 발송함도 이쪽으로 돌린다.
  Object.assign(h.f.store, { db });
  const input = h.message('기억해 둬: ' + SAMPLE);
  assert.equal(await h.remember.receive(input, { sentence: SAMPLE, quoted: false }, 'fixture-v1'), 'opened');
  assert.equal((await local.db.query('SELECT 1 FROM outbox')).rows.length, 1);
  assert.deepEqual((await local.db.query("SELECT key, value FROM controls WHERE key LIKE 'front-remember:%'")).rows, [{ key: 'front-remember:' + input.id, value: { pull: 41 } }]);
  assert.deepEqual(h.logs.filter(item => (item as { event: string }).event === 'front_remember_answer_failed'), [{ event: 'front_remember_answer_failed', attempt: 1, error: 'Error' }]);
  assert.deepEqual(h.dropped.seen(), NONE);
});

const DROPPED = 'homelab_bot_front_words_dropped_total';
const NONE = [`${DROPPED} 0\n`, []];
const ONE = [`${DROPPED} 1\n`, [{ event: 'front_word_dropped', reason: 'error' }]];
const TWO = [`${DROPPED} 2\n`, [{ event: 'front_word_dropped', reason: 'error' }, { event: 'front_word_dropped', reason: 'error' }]];
const cuttable = async () => {
  const local = await localDatabase();
  opened.push(local.pg as PGlite);
  const cut = breakable(local.db, () => true, () => new Error('Connection terminated to fixture-host'));
  cut.state.broken = false;
  return cut;
};

test('받지 못한 말: DB의 모든 질의가 실패해 답을 적지 못한 말만 말마다 하나 센다. 올린 말, 실패 답이 저장된 말, 이미 다룬 글은 세지 않는다', async () => {
  const cut = await cuttable();
  const h = await setup({ db: cut.db });
  const hear = (input: EventInput, sentence = SAMPLE) => h.remember.receive(input, { sentence, quoted: false }, 'fixture-v1');
  const done = h.message('');
  assert.deepEqual([await hear(done), await hear(done), h.dropped.seen()], ['opened', 'repeated', NONE]);
  h.github.before = () => json({}, 500);
  const told = h.message('');
  assert.deepEqual([await hear(told, '다른 문장'), await h.answers(told.id), h.dropped.seen()], ['failed', [REMEMBER_TEXT.failed], NONE]);
  h.github.before = () => {};
  const sent = h.github.sent.length;
  const lost = h.message('');
  cut.state.broken = true;
  // 같은 이벤트가 두 번 온다.
  assert.deepEqual(await Promise.all([hear(lost, '다른 문장'), hear(lost, '다른 문장')]), ['failed', 'failed']);
  cut.state.broken = false;
  assert.deepEqual([await h.answers(lost.id), h.github.sent.length, h.dropped.seen()], [[], sent, ONE]);
  // 같은 처리기가 잃은 다음 말도 센다.
  const next = h.message('');
  cut.state.broken = true;
  assert.equal(await hear(next, '다른 문장'), 'failed');
  cut.state.broken = false;
  assert.deepEqual([await h.answers(next.id), h.dropped.seen()], [[], TWO]);
});

test('받지 못한 말: PR이 열렸는데 답만 적지 못해도 하나 오른다. GitHub에 다시 쓰지 않고, 같은 문장을 다시 보내면 그 PR을 알려 준다', async () => {
  const cut = await cuttable();
  const h = await setup({ db: cut.db });
  // PR을 만드는 요청에는 쓰기 허가를 마친 뒤 닿는다.
  h.github.before = route => { if (WRITES.pull.test(route)) cut.state.broken = true; };
  const lost = h.message('');
  assert.equal(await h.remember.receive(lost, { sentence: SAMPLE, quoted: false }, 'fixture-v1'), 'opened');
  cut.state.broken = false;
  const writes = h.github.mutations().length;
  assert.deepEqual(h.github.mutations().map(item => item.path.split('/').at(-1)), ['blobs', 'trees', 'commits', 'refs', 'pulls']);
  assert.deepEqual([await h.answers(lost.id), await h.marks(), h.github.open.length, h.github.count(WRITES.pull), h.dropped.seen()], [[], [], 1, 1, ONE]);
  const again = await h.say('기억해 둬: ' + SAMPLE);
  assert.deepEqual([again.result, again.answers, h.github.mutations().length, h.github.open.length], ['pending', [rememberText({ kind: 'pending', pull: 41 })], writes, 1]);
  assert.deepEqual([await h.marks(), h.dropped.seen()], [[[again.id, { pull: 41 }]], ONE]);
});

// ---- 잊어 줘

test('"잊어 줘": 이 길로 올린 말이면 PR 번호로, 이미 병합된 글이었으면 파일을 지우라고 답하고, 올리지 못한 말은 전과 같다. GitHub은 부르지 않는다', async () => {
  const h = await setup();
  const said = await h.say('기억해 둬: ' + SAMPLE);
  const again = await h.say('기억해 둬: ' + SAMPLE);
  h.github.merge(41);
  const merged = await h.say('기억해 둬: ' + SAMPLE);
  const refused = await h.say('기억해 둬:');
  const sent = h.github.sent.length;
  const forget = (id: string) => h.say('잊어 줘', { reply: true, replyToMessage: id });
  const text = '이 말은 지식 저장소의 PR #41에 있어요. 아직 병합하지 않았으면 PR #41을 닫아 주세요. 병합했으면 그 파일을 지우는 PR을 병합하고, 그다음 새 대화에서 확인해 주세요. GitHub의 기록에는 계속 남아요.';
  for (const id of [said.id, again.id]) { const one = await forget(id); assert.deepEqual([one.result, one.answers], ['remembered', [text]]); }
  assert.deepEqual((await forget(merged.id)).answers, [rememberedText(null)]);
  assert.deepEqual((await forget(refused.id)).answers, [FORGET_TEXT.none]);
  assert.deepEqual([h.github.sent.length, (await h.db.query('SELECT 1 FROM front_input_forgets')).rows], [sent, []]);
});

// ---- 꺼짐과 스위치

test('꺼짐: "기억해 둬: …"는 바이트까지 다른 보통 말과 같게 올리브로 가고, GitHub 요청도 기록도 표식도 없다', async () => {
  const h = await setup({ on: false });
  assert.deepEqual([(await h.say('기억해 둬: ' + SAMPLE)).result, (await h.say('배포 봐 줘')).result], ['submitted', 'submitted']);
  assert.deepEqual([h.submitted, h.github.sent, h.logs], [['기억해 둬: ' + SAMPLE, '배포 봐 줘'], [], []]);
  assert.deepEqual((await h.db.query("SELECT 1 FROM outbox UNION ALL SELECT 1 FROM controls WHERE key LIKE 'front-remember%'")).rows, []);
});

const BASE_ENV = { DATABASE_URL: 'postgresql://u:p@db/x', DISCORD_BOT_TOKEN: 't', GRAFANA_READER_TOKEN: 't', HEALTHCHECKS_PING_URL: 'https://hc.example/x', GITHUB_REVIEW_WEBHOOK_SECRET: 'fixture-webhook-secret',
  WORKER_URL: 'http://worker:8080/', GRAFANA_URL: 'http://grafana/', KUBERNETES_API_URL: 'https://k8s/', WORKER_CONTROL_PRIVATE_KEY: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  RUNTIME_POLICIES: JSON.stringify({ revision: 'r1', owner: '100000000000000001', guild: '100000000000000002', conversationChannel: '100000000000000003', notificationChannel: '100000000000000004', dmEnabled: false, services: ['homelab-bot'] }) };
const LINK_ENV = { OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm', OLIVE_LINK_SUPERVISOR_HOST: 'supervisor.olive-system.svc', OLIVE_LINK_SUPERVISOR_PORT: '8443', OLIVE_LINK_SUPERVISOR_NAMESPACE: 'olive-system',
  OLIVE_LINK_SUPERVISOR_DNS_NAME: 'supervisor.olive-system.svc', OLIVE_LINK_FRONT_DOOR_NAMESPACE: 'homelab-bot', OLIVE_LINK_POLICY_REVISION: 'policy-7', OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt',
  OLIVE_LINK_TLS_KEY_FILE: '/t/key', OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' };
const PEM = FAKE_APP_KEY.export({ type: 'pkcs8', format: 'pem' }).toString();
const LOOKUP_ENV = { GITHUB_REVIEW_APP_ID: '1', GITHUB_REVIEW_APP_PRIVATE_KEY: PEM, FRONT_KNOWLEDGE_LOOKUP: 'on', FRONT_KNOWLEDGE_REPOSITORY_ID: '5150' };
const WRITER_ENV = { GITHUB_WRITER_APP_ID: '2', GITHUB_WRITER_APP_PRIVATE_KEY: PEM };

test('스위치: 없거나 off면 꺼짐이고, on은 링크와 지식 글 조회와 쓰기 App 키 둘이 있어야 하며, 그 밖의 값은 기동을 거절한다. 다른 스위치를 켜지 않는다', () => {
  const load = (extra: Record<string, string>) => loadPublisherConfig({ ...BASE_ENV, ...extra }, Date.now());
  const problems = (extra: Record<string, string>): readonly string[] => { try { load(extra); } catch (error) { assert.ok(error instanceof ConfigError); return error.problems; } return []; };
  const all = { ...LINK_ENV, ...LOOKUP_ENV, ...WRITER_ENV };
  for (const env of [all, {}]) for (const off of [{}, { FRONT_REMEMBER: 'off' }] as Record<string, string>[]) assert.equal('frontRemember' in load({ ...env, ...off }), false);
  const on = load({ ...all, FRONT_REMEMBER: 'on' });
  assert.deepEqual([on.frontRemember?.app.appId, on.frontRemember?.repositoryId, on.frontPublication, on.frontWriterApp, on.changePr, on.frontForget], ['2', 5150, undefined, undefined, null, undefined]);
  for (const value of ['', 'ON', 'true', 'post']) for (const env of [all, {}]) assert.deepEqual(problems({ ...env, FRONT_REMEMBER: value }), ['FRONT_REMEMBER(invalid)'], value);
  assert.deepEqual(problems({ FRONT_REMEMBER: 'on' }), ['FRONT_REMEMBER(on requires OLIVE_LINK, FRONT_KNOWLEDGE_LOOKUP=on, GITHUB_WRITER_APP_ID, GITHUB_WRITER_APP_PRIVATE_KEY)']);
  assert.deepEqual(problems({ ...LINK_ENV, ...LOOKUP_ENV, FRONT_REMEMBER: 'on' }), ['FRONT_REMEMBER(on requires GITHUB_WRITER_APP_ID, GITHUB_WRITER_APP_PRIVATE_KEY)']);
  assert.deepEqual(problems({ ...all, FRONT_KNOWLEDGE_LOOKUP: 'off', FRONT_REMEMBER: 'on' }), ['FRONT_REMEMBER(on requires FRONT_KNOWLEDGE_LOOKUP=on)']);
  // 같은 키를 쓰는 스위치를 함께 켜도 틀린 키는 한 번만 적힌다.
  const bad = problems({ ...all, GITHUB_WRITER_APP_ID: 'x', FRONT_PUBLICATION: 'on', CHANGE_PR_ENABLED: 'true', FRONT_REMEMBER: 'on' });
  assert.equal(bad.filter(problem => problem === 'GITHUB_WRITER_APP_ID(invalid)').length, 1);
});

// linked면 운영처럼 감독 링크도 켠다. 감독에는 닿지 못한다.
async function entry(on: boolean, linked = false, wrap: (db: Database) => Database = db => db) {
  const local = await localDatabase();
  opened.push(local.pg as PGlite);
  const github = new Knowledge();
  github.clock = Date.now();
  const trace = new Trace();
  const pki = makePki();
  const leaf = pki.frontDoor();
  const files: Record<string, string> = { '/t/ca': pki.ca.pem, '/t/crt': leaf.pem, '/t/key': leaf.keyPem, '/v/sign': generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    '/v/sup': generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString() };
  const { oliveLink } = loadPublisherConfig({ ...BASE_ENV, ...LINK_ENV, OLIVE_LINK_FRONT_DOOR_NAMESPACE: FRONT_DOOR_NS }, Date.now());
  const live = await boot(wrap(local.db), publisherConfig({ ...(on ? { frontRemember: { app: { appId: '2', privateKey: FAKE_APP_KEY }, repositoryId: REPO.id } } : {}), ...(linked ? { oliveLink } : {}) }), trace, { send: github.fetch, stopTimeoutMs: 20_000,
    oliveLink: { periods: { reconnectMinMs: 60_000, materialReloadMs: 60_000 }, connect: () => { throw new Error('no supervisor in this test'); }, readFile: path => files[path]! } }, { userId: BOT });
  const dispatch = (id: string, text: string) => live.gw.dispatch(live.gw.latest, Number(id) - 800_000, 'MESSAGE_CREATE', { id, type: 0, channel_id: chat.channel, guild_id: 'fixture-guild', author: { id: OWNER }, content: '<@' + BOT + '> ' + text, mentions: [{ id: BOT }] });
  return { db: local.db, github, trace, live, dispatch };
}
const ours = (github: Knowledge) => github.sent.filter(item => item.path.includes('olive-knowledge') || item.path.startsWith('/app/'));

test('진입점: 켜면 말 하나가 PR 하나가 되고, 멈출 때는 올리는 중인 PR을 기다려 번호까지 답한다', async () => {
  const e = await entry(true);
  let stopping: Promise<void> | undefined;
  try {
    assert.deepEqual(e.trace.events.filter(item => item.name === 'front_remember_mode').map(item => item.detail), [{ mode: 'on' }]);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    e.github.before = async route => { if (WRITES.pull.test(route)) await held; };
    await waitFor(() => e.trace.count('commands_registered') === 1);
    e.dispatch('800002', '기억해 둬: ' + SAMPLE);
    await waitFor(() => e.github.count(WRITES.ref) === 1);
    stopping = e.live.publisher.stop();
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(e.trace.count('publisher_stopped'), 0);
    release();
    await stopping;
    assert.deepEqual((await e.db.query("SELECT payload->>'content' AS content FROM outbox WHERE idempotency_key = 'front:800002'")).rows, [{ content: rememberText({ kind: 'opened', pull: 41 }) }]);
  } finally { await stopping; await e.live.close(); }
});

test('진입점: PR을 연 뒤 DB가 끊겨 답을 적지 못하면 받지 못한 말이 하나 오르고, 같은 이벤트가 다시 와서 접수가 던져도 하나다', async () => {
  let down = false;
  const e = await entry(true, false, db => breakable(db, () => down, () => new Error('Connection terminated')).db);
  const lines = async () => (await (await fetch(`http://127.0.0.1:${e.live.publisher.ports.app}/metrics`)).text()).split('\n').filter(line => line.startsWith(DROPPED));
  try {
    await waitFor(() => e.trace.count('commands_registered') === 1);
    assert.deepEqual(await lines(), [`${DROPPED} 0`]);
    e.github.before = route => { if (WRITES.pull.test(route)) down = true; };
    e.dispatch('800002', '기억해 둬: ' + SAMPLE);
    await waitFor(() => e.trace.count('front_remember_answer_failed') === 3);
    assert.equal(e.trace.count('front_word_dropped'), 1);
    e.live.gw.dispatch(e.live.gw.latest, 3, 'MESSAGE_CREATE', { id: '800002', type: 0, channel_id: chat.channel, guild_id: 'fixture-guild', author: { id: OWNER }, content: '<@' + BOT + '> 기억해 둬: ' + SAMPLE, mentions: [{ id: BOT }] });
    await waitFor(() => e.trace.count('discord_event_failed') === 1);
    down = false;
    assert.deepEqual([await lines(), e.trace.events.filter(item => item.name === 'front_word_dropped').map(item => item.detail), e.github.open.length], [[`${DROPPED} 1`], [{ reason: 'error' }], 1]);
  } finally { down = false; await e.live.close(); }
});

test('진입점: 끄면 기동 기록도 GitHub 요청도 없고 "기억해 둬: …"는 보통 말의 답을 받는다', async () => {
  const e = await entry(false);
  try {
    await waitFor(() => e.trace.count('commands_registered') === 1);
    e.dispatch('800002', '기억해 둬: ' + SAMPLE);
    await waitFor(async () => (await e.db.query("SELECT 1 FROM outbox WHERE idempotency_key = 'front:800002'")).rows.length === 1);
    assert.deepEqual((await e.db.query("SELECT payload->>'content' AS content FROM outbox WHERE idempotency_key = 'front:800002'")).rows, [{ content: FRONT_TEXT.unavailable }]);
    assert.deepEqual([ours(e.github), e.trace.events.filter(item => item.name.startsWith('front_remember'))], [[], []]);
  } finally { await e.live.close(); }
});
