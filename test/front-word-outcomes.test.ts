import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import type { Database } from '../src/database.js';
import { insertInput } from '../src/front-input-jobs.js';
import { FrontWordOutcomes } from '../src/front-word-outcomes.js';
import { fixture, localDatabase, thread } from './helpers.js';

// 접수한 말의 끝을 세는 창과 박자, 실패와 기록. 갈래는 실제 발송기와 게시자를 거친 말로 front-reactions 시험이 본다.

const opened: { pg: PGlite }[] = [];
afterEach(async () => { for (const d of opened.splice(0)) await d.pg.close(); });
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// 한국 시각 2027-01-15 00:00.
const MIDNIGHT = Date.parse('2027-01-15T00:00:00+09:00');

async function setup() {
  const local = await localDatabase();
  opened.push(local);
  const { db } = local;
  const f = await fixture(db, { start: MIDNIGHT + 2 * HOUR });
  const clock = { at: f.now() };
  let ids = 0;
  const h = {
    db, clock,
    async word(at: number, spec: { receivedAt?: number; source?: 'admin' | 'alert' } = {}): Promise<string> {
      const jobId = randomUUID();
      assert.ok(await insertInput(db, { messageId: String(++ids), scope: thread, actorId: f.policy.owner, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64),
        receivedAt: spec.receivedAt ?? at, stopGeneration: 0, source: spec.source }, at, jobId));
      return jobId;
    },
    async posted(inputJobId: string, at: number, kind: string | null): Promise<string> {
      const jobId = randomUUID();
      await db.query('INSERT INTO front_output_jobs(job_id,action,request_digest,input_job_id,candidate_digest,purpose,stop_generation,execution_generation,received_at,'
        + "deadline_at,next_attempt_at,state,outcome,settled_at) VALUES ($1,'reply_candidate',$2,$3,$2,'answer',0,1,$4,$5,$4,'confirmed','posted',$4)", [jobId, 'b'.repeat(64), inputJobId, at, at + 168 * HOUR]);
      if (kind) await db.query('INSERT INTO controls(key, value) VALUES ($1, $2::jsonb)', [`front-reply-kind:${jobId}`, JSON.stringify({ kind, at })]);
      return jobId;
    },
    // 부를 때마다 봇이 새로 뜬 것과 같다.
    bot(over: Pick<Database, 'query'> = db) {
      const logs: [string, unknown][] = [];
      const words = new FrontWordOutcomes({ db: over, now: () => clock.at, log: (event, detail) => { logs.push([event, detail]); } });
      return { words, logs, count: async () => { await words.step(); return counts(words.metrics()); } };
    },
  };
  return h;
}
const counts = (text: string) => Object.fromEntries(text.trimEnd().split('\n').filter(Boolean).map(line => {
  const [, result, n] = /^homelab_bot_front_words\{result="([a-z]+)"\} (\d+)$/.exec(line)!;
  return [result, Number(n)];
}));
const ZERO = { answered: 0, notice: 0, cancelled: 0, forgotten: 0, unanswered: 0, unknown: 0 };

test('한국 시각 02:00의 창은 앞날 하루다: 실제로 받은 때가 0시 정각인 말부터 24시 앞의 말까지, 관리자의 말만 센다', async () => {
  const h = await setup();
  assert.deepEqual(await h.bot().count(), ZERO, '말이 없어도 모든 갈래를 낸다');
  const inside = [await h.word(MIDNIGHT - DAY), await h.word(MIDNIGHT - 1)];
  // 앞말을 붙인 말은 received_at만 며칠 앞이다.
  inside.push(await h.word(MIDNIGHT - HOUR, { receivedAt: MIDNIGHT - 4 * DAY }));
  await h.word(MIDNIGHT - DAY - 1);
  await h.word(MIDNIGHT);
  await h.word(MIDNIGHT - HOUR, { source: 'alert' });
  // 원문과 글이 지워진 7일 뒤의 말은 답이 있든 없든 창 밖이다.
  await h.posted(await h.word(MIDNIGHT - 8 * DAY), MIDNIGHT - 8 * DAY, null);
  const bot = h.bot();
  assert.deepEqual(await bot.count(), { ...ZERO, unanswered: 3 });
  assert.deepEqual(bot.logs.map(([, detail]) => (detail as { job: string }).job).sort(), inside.sort());
});

test('뜬 때가 달라도 같은 눈금으로 세고, 센 눈금은 다시 묻지 않는다', async () => {
  const h = await setup();
  await h.word(MIDNIGHT - DAY);
  await h.word(MIDNIGHT);
  let asked = 0;
  const bot = h.bot({ query: (sql, params) => { asked++; return h.db.query(sql, params); } });
  const seen = await bot.count();
  const once = asked;
  h.clock.at += 299_999;
  assert.deepEqual([await bot.count(), asked, await h.bot().count()], [{ ...ZERO, unanswered: 1 }, once, seen]);
  // 다음 눈금에서 첫 말은 나가고 0시 정각의 말이 들어온다.
  h.clock.at += 1;
  await bot.count();
  assert.ok(asked > once);
  assert.equal(bot.logs.length, 2);
});

test('갈래마다의 합이 접수한 수와 같고, 다시 뜬 봇도 같은 값을 낸다. 적힌 갈래가 없는 답은 짐작하지 않는다', async () => {
  const h = await setup();
  const at = MIDNIGHT - HOUR;
  for (const kind of ['answer', 'failed', 'start', null]) await h.posted(await h.word(at), at, kind);
  // 답이 여럿이어도 말은 하나로 센다. 모르는 답이 섞여도 확실한 답이 있으면 답한 말이다.
  const twice = await h.word(at);
  await h.posted(twice, at, 'answer');
  await h.posted(twice, at + 1, null);
  const expected = { ...ZERO, answered: 2, notice: 1, unanswered: 1, unknown: 1 };
  assert.deepEqual([await h.bot().count(), await h.bot().count()], [expected, expected]);
  const accepted = (await h.db.query<{ n: number }>('SELECT count(*)::int AS n FROM front_input_jobs')).rows[0]!.n;
  assert.equal(Object.values(expected).reduce((sum, n) => sum + n), accepted);
});

test('질의가 실패하면 옛 값 대신 지표를 빼고 한 줄을 남기며, 같은 눈금이어도 다시 세면 돌아온다', async () => {
  const h = await setup();
  await h.word(MIDNIGHT - HOUR);
  let broken = false;
  const bot = h.bot({ query: (sql, params) => { if (broken) throw Object.assign(new Error('Connection terminated: secret-host'), { code: '08006' }); return h.db.query(sql, params); } });
  assert.equal(bot.words.metrics(), '', '세기 전에는 0도 내지 않는다');
  await bot.count();
  broken = true;
  h.clock.at += 300_000;
  await bot.words.step();
  assert.equal(bot.words.metrics(), '');
  assert.deepEqual(bot.logs.slice(1), [['front_words_failed', { error: 'Error', code: '08006' }]]);
  broken = false;
  h.clock.at += 60_000;
  assert.deepEqual(await bot.count(), { ...ZERO, unanswered: 1 });
});

test('답도 안내도 없는 말은 프로세스마다 한 번, 작업 ID만 기록한다', async () => {
  const h = await setup();
  const lost = await h.word(MIDNIGHT - HOUR);
  await h.posted(await h.word(MIDNIGHT - HOUR), MIDNIGHT - HOUR, 'answer');
  const bot = h.bot();
  for (let i = 0; i < 3; i++) { await bot.count(); h.clock.at += 300_000; }
  assert.deepEqual(bot.logs, [['front_word_unanswered', { job: lost }]]);
  const again = h.bot();
  await again.count();
  assert.deepEqual(again.logs, bot.logs);
});

test('창보다 먼저 적힌 갈래만 지우고 다른 기록은 두며, 창의 첫 말의 답은 남는다', async () => {
  const h = await setup();
  const first = await h.word(MIDNIGHT - DAY);
  const kept = await h.posted(first, MIDNIGHT - DAY, 'answer');
  await h.posted(await h.word(MIDNIGHT - DAY - 1), MIDNIGHT - DAY - 1, 'answer');
  await h.db.query(`INSERT INTO controls(key, value) VALUES ('fixture-flag', 'false'), ('fixture-row', '{"at":"어제"}') ON CONFLICT DO NOTHING`);
  assert.deepEqual(await h.bot().count(), { ...ZERO, answered: 1 });
  assert.deepEqual((await h.db.query<{ key: string }>("SELECT key FROM controls WHERE key LIKE 'fixture-%' OR key LIKE 'front-reply-kind:%' ORDER BY key")).rows.map(row => row.key),
    ['fixture-flag', 'fixture-row', `front-reply-kind:${kept}`]);
});
