import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import pg from 'pg';
import { PublicReceipts } from '../src/change-publication.js';
import type { EventInput } from '../src/contracts.js';
import { Postgres, migrate } from '../src/database.js';
import type { Database } from '../src/database.js';
import { CLOSE_WITHIN_MS, FrontClosePull } from '../src/front-close-pull.js';
import { FrontIntake, closeRequest } from '../src/front-intake.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import { publicationBranch } from '../src/front-publication.js';
import { CLOSE_PUBLISHED_ROUTE, WRITER_ROUTES, createGitHubWriter, writerRouteAllowed } from '../src/github-writer.js';
import type { ReadAdapter } from '../src/read.js';
import { dropDatabase } from './drop-database.js';
import { BOT_USER, FAKE_APP_KEY, FakeGitHub, REPO } from './change-github-fake.js';
import { NOW, OWNER, THREAD, bundleOf, nextMessageId, opened, setup as published } from './front-publication-harness.js';

// 거둔 부탁으로 올린 PR을 닫을지 묻기와 "닫아 줘". 게시 행과 물음은 진짜 DB에 있고 GitHub만 대역이다. 단언은 GitHub에 닿은 쓰기와 관리자가 볼 글로 한다.
const BOT = '900000000000000001';
const NAME = 'ukyi-app/homelab-smoke';
const link = (number: number) => `https://github.com/${NAME}/pull/${number}`;
const askText = (number: number) => `취소한 일로 올린 PR이 열려 있어요. 닫으려면 이 글에 답장으로 "닫아 줘"라고 써 주세요. ${link(number)}`;
const CLOSED = 'PR을 닫았어요.';
const ENDED = '이미 닫혔거나 병합된 PR이에요.';
const REFUSED = 'PR을 닫지 못했어요. GitHub에서 직접 닫아 주세요.';
const UNSURE = '닫혔는지 확인하지 못했어요. GitHub에서 봐 주세요.';
type Pull = FakeGitHub['pulls'][number];

async function setup(database?: Database) {
  const s = await published({ policy: { fullName: NAME }, ...(database ? { database } : {}) });
  const { db, github, gate, store, log, now, clock } = s;
  github.repoFullName = NAME;
  // after는 GitHub이 처리한 뒤 답이 닿기 전이다. 던지면 답을 잃는다.
  const hook: { before: (route: string) => Response | void; after: (route: string) => Promise<void> | void } = { before: () => {}, after: () => {} };
  const writes: { route: string; body: unknown }[] = [];
  const send: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const route = `${init.method ?? 'GET'} ${url.pathname}`;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) as unknown : undefined;
    if (!route.startsWith('GET') && !route.endsWith('/access_tokens')) writes.push({ route, body });
    const early = hook.before(route);
    if (early) return early;
    const patched = /^PATCH .*\/pulls\/(\d+)$/.exec(route);
    const pull = patched && github.pulls.find(item => item.number === Number(patched[1]));
    if (pull) pull.state = 'closed';
    const response = pull ? Response.json(pull) : await github.send(input, init);
    await hook.after(route);
    return response;
  };
  const boot = (over: Pick<Database, 'query' | 'transaction'> = db) => new FrontClosePull({ db: over, store, gate, app: { appId: '12345', privateKey: FAKE_APP_KEY }, now, log, send, repositories: new Map([[REPO.id, NAME]]) });
  const closes = boot();
  const desk = new FrontOliveDesk(db, null, now, log, { setInterval: () => 0, clearInterval: () => {} });
  // 보통 말은 올리브가 받았다고 답한다. 받지 못하는 접수대면 건네지 않은 것과 가를 수 없다.
  desk.submit = async () => 'accepted';
  const intake = (on = true) => new FrontIntake(store, gate, {} as Pick<ReadAdapter, 'recent'>, undefined, log, desk, undefined, undefined, undefined, undefined, undefined, undefined, on ? closes : undefined);
  const say = (text: string, replyTo?: string, extra: Partial<EventInput> = {}): EventInput => ({ id: nextMessageId(), actor: OWNER, scope: THREAD, kind: 'message', text: `<@${BOT}> ${text}`, mention: true, botUser: BOT,
    ...(replyTo === undefined ? {} : { reply: true, replyToMessage: replyTo }), ...extra });
  const texts = async (message: string) => (await db.query<{ content: string }>("SELECT payload->>'content' AS content FROM outbox WHERE payload->>'replyTo' = $1 ORDER BY created_at, idempotency_key", [message])).rows.map(row => row.content);
  let bundles = 0;
  const h = {
    ...s, hook, writes, closes, boot, intake, say, texts,
    // 부탁 하나의 일로 PR이 올라갔다.
    async publish(review = false) {
      const asked = await s.ask(bundleOf(s.base, [{ path: 'src/a.ts', content: `export const a = ${++bundles};\n` }]));
      const jobId = asked.job.job_id;
      const { sha } = github.commitFiles({ 'src/a.ts': `export const a = ${bundles};\n` });
      const pull = github.addPull({ head: { ref: publicationBranch(asked.digest), sha, repo: { id: REPO.id } }, base: { ref: 'main', repo: { id: REPO.id } } });
      if (review) await db.query('INSERT INTO front_reviews(job_id, next_attempt_at) VALUES ($1, 0)', [jobId]);
      await h.posted(jobId, pull, sha);
      return { message: asked.input.messageId, input: asked.input.jobId, jobId, pull };
    },
    async posted(jobId: string, pull: Pull, head: string | null) {
      await db.query(`UPDATE front_output_jobs SET publish_repo = $2, pull_started_at = $3, head_sha = $4 WHERE job_id = $1`, [jobId, REPO.id, head === null ? null : clock.t, head]);
      await db.query("UPDATE front_output_jobs SET state = 'confirmed', outcome = 'posted', pr_number = $2, settled_at = $3 WHERE job_id = $1", [jobId, pull.number, clock.t]);
    },
    // 그 말에 답장으로 "취소"라고 쓴다.
    async cancel(message: string) { assert.equal((await intake().receive(say('취소', message))).outcome, 'cancel'); },
    // 물음이 Discord에 나갔다. 돌려주는 값은 그 글의 ID다.
    async delivered(message: string) {
      const id = nextMessageId();
      assert.equal((await db.query("UPDATE outbox SET state = 'sent', external_id = $2 WHERE idempotency_key = $1 RETURNING id", [`front-close-ask:${message}`, id])).rows.length, 1);
      return id;
    },
    // 물음까지 마친 부탁 하나.
    async asked() {
      const made = await h.publish();
      await h.cancel(made.message);
      await closes.step();
      return { ...made, question: await h.delivered(made.message) };
    },
    async close(question: string) {
      const message = say('닫아 줘', question);
      assert.equal((await intake().receive(message)).outcome, 'close_pull');
      return message;
    },
    pending: async () => (await db.query("SELECT 1 FROM controls WHERE starts_with(key, 'front-close-pull:')")).rows.length,
    stop: async (...phases: string[]) => { for (const phase of phases) await db.query("INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,$1,'cli',$2)", [phase, clock.t]); },
  };
  return h;
}
type Bed = Awaited<ReturnType<typeof setup>>;
// 경우가 많은 시험은 끝난 DB를 그때그때 닫는다. 시험이 끝날 때까지 열어 두면 메모리가 모자란다.
const done = async () => { for (const local of opened.splice(0)) await local.pg.close(); };

test('거둔 부탁의 PR이 열려 있으면 그 말에 한 번 묻고, 물음에 답장으로 온 "닫아 줘"에만 그 PR 하나를 닫는다. 브랜치는 남기고, 두 번째 "닫아 줘"에는 이미 닫혔다고 답한다', async () => {
  const h = await setup();
  const other = await h.publish();
  const made = await h.publish();
  await h.closes.step();
  assert.deepEqual(await h.texts(made.message), [], '거두지 않은 부탁은 묻지 않는다');
  await h.cancel(made.message);
  await h.closes.step();
  await h.closes.step();
  await h.boot().step();
  assert.deepEqual([await h.texts(made.message), await h.texts(other.message), h.writes], [[askText(made.pull.number)], [], []]);
  const question = await h.delivered(made.message);
  const message = await h.close(question);
  assert.deepEqual(h.writes, [], '말 입구는 GitHub을 부르지 않는다');
  await h.closes.step();
  assert.deepEqual(h.writes, [{ route: `PATCH /repos/${NAME}/pulls/${made.pull.number}`, body: { state: 'closed' } }]);
  // 같은 이벤트가 다시 와도 한 번이다.
  await h.intake().receive(message);
  await h.closes.step();
  const again = await h.close(question);
  await h.closes.step();
  assert.deepEqual([await h.texts(message.id), await h.texts(again.id), h.writes.length, other.pull.state, await h.pending()], [[CLOSED], [ENDED], 1, 'open', 0]);
});

test('묻지 않는 PR: 리뷰만 단 사람의 PR, 이미 끝난 PR, 봇이 만든 그대로가 아닌 PR, 거두지 않은 다른 부탁도 가리키는 PR, 오래전에 거둔 일', async () => {
  const change = (edit: (pull: Pull) => void) => async (h: Bed) => { const made = await h.publish(); edit(made.pull); await h.cancel(made.message); return made.message; };
  const cases: [string, (h: Bed) => Promise<string>][] = [
    ['리뷰만 단 PR', async h => { const made = await h.publish(true); await h.cancel(made.message); return made.message; }],
    ['닫힌 PR', change(pull => { pull.state = 'closed'; })],
    ['병합된 PR', change(pull => { pull.state = 'closed'; pull.merged_at = new Date(NOW).toISOString(); })],
    ['남이 만든 PR', change(pull => { pull.user = { id: BOT_USER + 1 }; })],
    ['다른 브랜치의 PR', change(pull => { pull.head.ref = `bot/change/c${'a'.repeat(24)}`; })],
    ['누가 커밋을 더한 PR', change(pull => { pull.head.sha = 'b'.repeat(40); })],
    ['올린 커밋을 모르는 PR', async h => {
      const asked = await h.ask(bundleOf(h.base, [{ path: 'src/a.ts', content: 'export const a = 9;\n' }]));
      const pull = h.github.addPull({ head: { ref: publicationBranch(asked.digest), sha: 'c'.repeat(40), repo: { id: REPO.id } }, base: { ref: 'main', repo: { id: REPO.id } } });
      await h.posted(asked.job.job_id, pull, null);
      await h.cancel(asked.input.messageId);
      return asked.input.messageId;
    }],
    ['거두지 않은 다른 부탁도 가리키는 PR', async h => {
      const made = await h.publish();
      await h.cancel(made.message);
      const row = await h.ask(bundleOf(h.base, [{ path: 'src/a.ts', content: 'export const a = 9;\n' }]));
      await h.posted(row.job.job_id, made.pull, made.pull.head.sha);
      return made.message;
    }],
    ['오래전에 거둔 일', async h => { const made = await h.publish(); await h.cancel(made.message); h.clock.t += 86_400_000; return made.message; }],
  ];
  for (const [name, make] of cases) {
    const h = await setup();
    const message = await make(h);
    await h.closes.step();
    assert.deepEqual([await h.texts(message), h.writes], [[], []], name);
    await done();
  }
});

test('정지 중에는 묻지 않고 풀린 뒤에 묻는다. PR을 읽지 못하면 뒤에 다시 읽어 묻는다', async () => {
  const h = await setup();
  const made = await h.publish();
  await h.cancel(made.message);
  await h.stop('stop_prepared', 'stopped');
  await h.closes.step();
  assert.deepEqual(await h.texts(made.message), []);
  await h.stop('release_prepared', 'released');
  h.hook.before = () => new Response('{}', { status: 503 });
  await h.closes.step();
  h.hook.before = () => {};
  await h.closes.step();
  assert.deepEqual(await h.texts(made.message), [], '곧바로 다시 읽지 않는다');
  h.clock.t += 30_000;
  await h.closes.step();
  assert.deepEqual(await h.texts(made.message), [askText(made.pull.number)]);
});

test('물은 뒤 닫기 직전까지 바뀐 것을 다시 본다: 하나라도 다르면 GitHub에 쓰지 않고 닫지 못했다고 답한다', async () => {
  type Asked = Awaited<ReturnType<Bed['asked']>>;
  const shared = async (h: Bed, made: Asked) => {
    const row = await h.ask(bundleOf(h.base, [{ path: 'src/a.ts', content: 'export const a = 9;\n' }]));
    await h.posted(row.job.job_id, made.pull, made.pull.head.sha);
  };
  const deny = (h: Bed) => h.db.query('INSERT INTO denied_actors(actor_id, created_at) VALUES ($1, $2)', [OWNER, h.clock.t]);
  const cases: [string, (h: Bed, made: Asked) => unknown, string?][] = [
    ['만든 이', (_, { pull }) => { pull.user = { id: BOT_USER + 1 }; }],
    ['브랜치', (_, { pull }) => { pull.head.ref = `bot/change/c${'a'.repeat(24)}`; }],
    ['끝 커밋', (_, { pull }) => { pull.head.sha = 'b'.repeat(40); }],
    ['병합됨', (_, { pull }) => { pull.state = 'closed'; pull.merged_at = new Date(NOW).toISOString(); }, ENDED],
    ['없는 PR', (h, { pull }) => { h.github.pulls.splice(h.github.pulls.indexOf(pull), 1); }],
    ['정지', h => h.stop('stop_prepared')],
    ['권한 철회', h => deny(h)],
    ['저장소의 쓰기 승인', h => { h.policy.change!.repositories[0]!.writerAccepted = false; }],
    ['다른 부탁도 가리킴', shared],
    ['2분이 지남', h => { h.clock.t += CLOSE_WITHIN_MS; }],
  ];
  for (const [name, edit, told = REFUSED] of cases) for (const when of ['처음', 'PR을 읽은 뒤', '정지 원장의 잠금을 기다리는 사이'] as const) {
    // PR 자체의 바뀜은 읽은 뒤에는 알 수 없다. 봇의 기록과 권한과 시한은 보내기 직전에 한 번 더 본다.
    if (when !== '처음' && !['정지', '권한 철회', '다른 부탁도 가리킴', '2분이 지남'].includes(name)) continue;
    const h = await setup();
    const made = await h.asked();
    const message = await h.close(made.question);
    let closes = h.closes;
    if (when === '처음') await edit(h, made);
    else if (when === 'PR을 읽은 뒤') h.hook.after = async route => { if (route === `GET /repos/${NAME}/pulls/${made.pull.number}`) await edit(h, made); };
    else {
      // 허가 트랜잭션의 첫 문장이 잠금이다. 그 앞의 확인은 모두 지난 뒤다.
      let waited = false;
      closes = h.boot({ query: h.db.query, transaction: async (fn, deadline) => {
        if (!waited) { waited = true; await edit(h, made); }
        return h.db.transaction(fn, deadline);
      } });
    }
    await closes.step();
    assert.deepEqual([h.writes, await h.texts(message.id), await h.pending()], [[], [told], 0], `${name} ${when}`);
    await done();
  }
});

test('"닫아 줘"는 봇의 그 물음에 같은 사람이 같은 대화에서 단 답장일 때만 받는다. 나머지는 보통 말이다', async () => {
  for (const text of ['닫아 줘', '닫아줘요', '닫아 주세요.', '닫아', '이거 닫아 줘', 'PR 닫아 줘', 'pr을 닫아 줘!']) assert.equal(closeRequest(text), true, text);
  for (const text of ['닫지 마', '닫아도 돼?', '이 이슈 닫아 줘', '닫아 줘. 그리고 다시 올려 줘', '12번 닫아 줘']) assert.equal(closeRequest(text), false, text);
  const h = await setup();
  const made = await h.asked();
  const ordinary: [string, EventInput, boolean?][] = [
    ['답장이 아님', h.say('닫아 줘')],
    ['거둔 말에 단 답장', h.say('닫아 줘', made.message)],
    ['모르는 글에 단 답장', h.say('닫아 줘', nextMessageId())],
    ['가리킨 글을 모르는 답장', h.say('닫아 줘', undefined, { reply: true })],
    ['다른 대화', h.say('닫아 줘', made.question, { scope: { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-chat', parent: null } })],
    ['문장', h.say('닫아도 돼?', made.question)],
    ['멘션을 떼면 인용이 되는 글', h.say('', made.question, { text: `닫아 줘\n<@${BOT}> >>> 라고 쓰면 어떻게 돼?` })],
    ['꺼진 봇', h.say('닫아 줘', made.question), false],
  ];
  for (const [name, message, on = true] of ordinary) assert.equal((await h.intake(on).receive(message)).outcome, 'submitted', name);
  // 관리자가 바뀐 뒤 새 관리자가 옛 관리자의 물음에 답장했다.
  h.policy.owner = 'another-owner';
  assert.equal((await h.intake().receive(h.say('닫아 줘', made.question, { actor: 'another-owner' }))).outcome, 'submitted');
  await h.closes.step();
  assert.deepEqual([h.writes, await h.pending()], [[], 0]);
});

test('정지 중의 "닫아 줘"는 정지 안내로 답하고 닫지 않는다', async () => {
  const h = await setup();
  const made = await h.asked();
  await h.stop('stop_prepared');
  const message = h.say('닫아 줘', made.question);
  assert.equal((await h.intake().receive(message)).outcome, 'intake_closed');
  await h.closes.step();
  assert.deepEqual([h.writes, await h.texts(message.id)], [[], ['올리브가 정지 중이라 지금은 부탁을 받을 수 없어요.']]);
});

test('닫기의 답을 잃거나 보낸 뒤 봇이 죽으면 다시 보내지 않고 확인하지 못했다고 답한다. 보내기 전의 실패는 다시 하고, 시한이 지나면 닫지 못했다고 답한다', async () => {
  const lost = await setup();
  const first = await lost.asked();
  const message = await lost.close(first.question);
  lost.hook.after = route => { if (route.startsWith('PATCH')) throw new Error('response_lost'); };
  await lost.closes.step();
  await lost.closes.step();
  assert.deepEqual([lost.writes.length, await lost.texts(message.id), await lost.pending()], [1, [UNSURE], 0]);

  await done();
  const dead = await setup();
  const second = await dead.asked();
  const killed = await dead.close(second.question);
  let gone = false;
  dead.hook.after = route => { if (route.startsWith('PATCH')) gone = true; };
  const refuse = () => { if (gone) throw new Error('fixture_killed'); };
  await dead.boot({ query: async (sql, params) => { refuse(); return dead.db.query(sql, params) as never; }, transaction: async (fn, deadline) => { refuse(); return dead.db.transaction(fn, deadline); } }).step().catch(() => {});
  assert.deepEqual([gone, await dead.texts(killed.id)], [true, []]);
  dead.hook.after = () => {};
  dead.clock.t += 120_000;
  await dead.boot().step();
  assert.deepEqual([dead.writes.length, await dead.texts(killed.id), await dead.pending()], [1, [UNSURE], 0]);

  for (const recovers of [true, false]) {
    await done();
    const h = await setup();
    const made = await h.asked();
    const asked = await h.close(made.question);
    h.hook.before = route => route.startsWith('GET') ? new Response('{}', { status: 503 }) : undefined;
    await h.closes.step();
    assert.deepEqual([h.writes, await h.texts(asked.id), await h.pending()], [[], [], 1]);
    // 늦게 되살아나면 GitHub이 멀쩡해도 닫지 않는다.
    h.hook.before = () => {};
    h.clock.t += recovers ? 5_000 : CLOSE_WITHIN_MS;
    await h.closes.step();
    assert.deepEqual([h.writes.length, await h.texts(asked.id), await h.pending()], recovers ? [1, [CLOSED], 0] : [0, [REFUSED], 0]);
  }
});

// HOMELAB_TEST_PG_SOCKET(유닉스 소켓 디렉터리)이 없으면 건너뛴다.
const socket = process.env.HOMELAB_TEST_PG_SOCKET;
const skip = socket ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)';

test('실제 PostgreSQL 두 연결: 한 봇이 닫기의 답을 커밋하는 사이 같은 "닫아 줘"가 다른 봇에 다시 들어와도 닫기는 한 번만 보낸다', { skip, timeout: 60_000 }, async () => {
  const admin = new pg.Pool({ host: socket, user: 'postgres', database: 'postgres', max: 1 });
  const name = `close_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const pool = new pg.Pool({ host: socket, user: 'postgres', database: name, max: 6 });
  try {
    const db = new Postgres(pool);
    await migrate(db);
    const h = await setup(db);
    const made = await h.asked();
    const message = await h.close(made.question);
    // 첫 닫기는 답을 잃고 PR은 열린 채다. 다시 보내면 쓰기가 둘이 된다.
    h.hook.before = route => route.startsWith('PATCH') ? new Response('{}', { status: 502 }) : undefined;
    let reached!: () => void;
    let release!: () => void;
    const paused = new Promise<void>(resolve => { reached = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    // 행을 지우고 답을 적은 트랜잭션을 커밋 앞에서 멈춘다.
    const first = h.boot({ query: (sql, params) => db.query(sql, params), transaction: (fn, deadline) => db.transaction(async tx => {
      const value = await fn(tx);
      if ((await tx.query('SELECT 1 FROM outbox WHERE idempotency_key = $1', [`front:${message.id}`])).rows.length) { reached(); await gate; }
      return value;
    }, deadline) }).step();
    await paused;
    const again = h.intake().receive(message);
    while (!(await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", [name])).rows.length) await new Promise(resolve => setTimeout(resolve, 10));
    release();
    await first;
    assert.equal((await again).outcome, 'close_pull');
    assert.equal(await h.pending(), 1, '다시 들어온 말의 행이 지운 자리에 생긴다');
    await h.boot().step();
    assert.deepEqual([h.writes.length, await h.texts(message.id), await h.pending()], [1, [UNSURE], 0]);
  } finally {
    await pool.end();
    await dropDatabase(admin, name);
    await admin.end();
  }
});

test('닫는 경로: 스위치를 켠 쓰기 기관에만 homelab-smoke의 PR 닫기 하나가 더 열리고, 꺼진 봇의 쓰기 기관은 토큰도 받지 않고 거절한다', async () => {
  assert.equal(CLOSE_PUBLISHED_ROUTE, 'PATCH /repos/ukyi-app/homelab-smoke/pulls/[1-9][0-9]{0,9}');
  assert.equal(WRITER_ROUTES.includes(CLOSE_PUBLISHED_ROUTE) || writerRouteAllowed('PATCH', `/repos/${NAME}/pulls/41`), false);
  for (const [name, closePublished, expected] of [[NAME, undefined, 0], ['fixture-org/fixture-repo', true, 0], [NAME, true, 1]] as const) {
    const github = new FakeGitHub();
    github.repoFullName = name;
    const requests: string[] = [];
    const { expiry } = createGitHubWriter({ app: { appId: '12345', privateKey: FAKE_APP_KEY }, receipts: new PublicReceipts(), now: () => github.clock, authorizeWrite: async () => {}, ...(closePublished ? { closePublished } : {}),
      repositories: async () => ({ id: REPO.id, fullName: name, installationId: REPO.installationId, baseBranches: ['main'] }),
      send: async (input, init) => { requests.push(`${init?.method} ${new URL(String(input)).pathname}`); return github.send(input, init); } });
    const outcome = await expiry.closePull({ target: { key: { changeId: 'a'.repeat(32), generation: 1 }, repoId: REPO.id }, number: 41 });
    assert.deepEqual(requests.filter(route => route.startsWith('PATCH')).length, expected, name);
    if (!expected) assert.deepEqual([outcome, requests], [{ kind: 'not_sent', code: 'route_denied' }, []], name);
  }
  // 그 선택을 주는 파일은 닫기 모듈 하나이고, 그 모듈은 스위치를 켰을 때만 만든다.
  const src = new URL('../../src/', import.meta.url);
  const text = (file: string) => readFileSync(new URL(file, src), 'utf8');
  const files = readdirSync(src).filter(file => file.endsWith('.ts'));
  assert.deepEqual(files.filter(file => /closePublished: true/.test(text(file))), ['front-close-pull.ts']);
  assert.deepEqual(files.filter(file => text(file).includes('new FrontClosePull(')), ['main.ts']);
  assert.match(text('main.ts'), /const closePull = config\.frontClosePull && config\.frontWriterApp \? new FrontClosePull\(/);
});
