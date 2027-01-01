import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { RateLimited } from '../src/contracts.js';
import { migrate, Postgres } from '../src/database.js';
import type { Database } from '../src/database.js';
import { DiscordProtocol, discordHttpApi } from '../src/discord-protocol.js';
import { inputByMessage, insertCancel, insertInput } from '../src/front-input-jobs.js';
import { FrontLearnMarks, LEARN_ASK_MS, LEARN_LOOK_MS, LEARN_MARK, LEARN_MARK_KEEP_MS } from '../src/front-learn-marks.js';
import { LEARN_MARK_KEY, LEARN_PULL_KEY } from '../src/front-learn-types.js';
import type { LearnedNote, LearnedRead } from '../src/front-learn-types.js';
import { fixture, localDatabase } from './helpers.js';

// 배움 표시. 단언은 Discord로 나간 요청과 관리자의 화면에 남은 반응, 감독에 간 물음, 남은 행으로 한다. 문장은 모두 꾸며 낸 것이다.
const CHAT = 'fixture-chat';
const SENTENCE = '온실의 창은 낮에만 연다.';
const MONTH = 2_592_000_000;
const noteId = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const opened: { pg: PGlite }[] = [];
afterEach(async () => { for (const d of opened.splice(0)) await d.pg.close(); });

// 봇의 전송(discordHttpApi)은 실물이고 그 아래 HTTP만 대역이다.
class FakeDiscord {
  readonly calls: string[] = [];
  readonly #on = new Set<string>();
  // 요청이 닿으면 부른다. 응답을 돌려주면 그것이 답이고 반응은 바뀌지 않는다. 던지면 연결 실패다.
  before: (call: string) => Response | void | Promise<Response | void> = () => {};
  // 반응이 바뀐 뒤 응답만 잃는다.
  lose = false;
  marked = (message: string) => this.#on.has(message);
  transport = (now: () => number) => discordHttpApi('fixture-token', async (url, init) => {
    const parts = String(url).slice('https://discord.com/api/v10'.length).split('/').map(decodeURIComponent);
    assert.deepEqual([parts[1], parts[2], parts[3], parts[5], parts[6], parts[7]], ['channels', CHAT, 'messages', 'reactions', LEARN_MARK, '@me']);
    const message = parts[4]!;
    const call = `${init!.method} ${message}`;
    this.calls.push(call);
    const answer = await this.before(call);
    if (answer) return answer;
    if (init!.method === 'PUT') this.#on.add(message); else this.#on.delete(message);
    if (this.lose) throw new Error('response_lost');
    return new Response(null, { status: 204 });
  }, now);
  take = () => this.calls.splice(0);
}

// 감독의 답. 지금 기다리는 문장과 지운 번호를 들고, 계약대로 물은 번호 가운데 지운 것만 erase에 싣는다.
class Learned {
  readonly asks: { rejected: readonly string[]; ask: readonly string[] }[] = [];
  readonly notes = new Map<string, LearnedNote>();
  readonly removed = new Set<string>();
  ledger = 'a1'.repeat(32);
  instead: 'held' | 'unknown' | undefined;
  learn(id: string, input: string, ...more: string[]): void {
    this.notes.set(id, { note_id: id, input_job_ids: [input, ...more], said_at: 1, expires_at: 1 + MONTH, kind: 'rule', grade: 'said', replaces: null, sentence: SENTENCE });
  }
  erase(...ids: string[]): void { for (const id of ids) { this.notes.delete(id); this.removed.add(id); } }
  fetch = async (asked: { rejected: readonly string[]; ask: readonly string[] }): Promise<LearnedRead> => {
    this.asks.push(asked);
    if (this.instead) return { kind: this.instead };
    return { kind: 'bundle', bundle: { v: 1, ledger: this.ledger, notes: [...this.notes.values()], erase: asked.ask.filter(id => this.removed.has(id)) } };
  };
}

async function setup(given?: Database) {
  const local = given ? undefined : await localDatabase();
  if (local) opened.push(local);
  const db = given ?? local!.db;
  const f = await fixture(db);
  const logs: { event: string; fields: unknown }[] = [];
  const api = new FakeDiscord();
  const olive = new Learned();
  const link = { on: true, agreed: () => link.on };
  let ids = 8000;
  // 부를 때마다 봇이 다시 뜬 것과 같다. 메모리와 전송이 새것이다.
  const boot = (over: Database = db, stop = new AbortController().signal) => {
    const rest = new DiscordProtocol(api.transport(f.now), '900000000000000001', f.now);
    return new FrontLearnMarks({ db: over, store: f.store, gate: f.gate, link, learned: olive, discord: () => rest, now: f.now, log: (event, fields) => { logs.push({ event, fields }); }, shutdown: stop });
  };
  const first = boot();
  const h = {
    db, f, api, olive, link, logs, boot, bot: first,
    async said(source: 'admin' | 'alert' = 'admin', actorId = 'fixture-owner'): Promise<{ message: string; job: string }> {
      const message = String(ids++);
      await insertInput(db, { messageId: message, scope: { kind: 'channel', guild: 'fixture-guild', channel: CHAT, parent: null }, actorId, sourceRef: `front-raw/${randomUUID()}`,
        sourceDigest: 'e'.repeat(64), receivedAt: f.now(), stopGeneration: 0, source }, f.now());
      return { message, job: (await inputByMessage(db, message))!.jobId };
    },
    // 답 하나가 마지막 쪽까지 나갔다.
    async posted(job: string): Promise<void> {
      const id = randomUUID();
      await db.query('INSERT INTO front_output_jobs(job_id,action,request_digest,input_job_id,candidate_digest,purpose,stop_generation,execution_generation,received_at,deadline_at,next_attempt_at,page_count,state)'
        + " VALUES ($1,'reply_candidate',$2,$3,$2,'answer',0,3,$4,$5,$4,1,'open')", [id, 'b'.repeat(64), job, f.now(), f.now() + 3_600_000]);
      await db.query("UPDATE front_output_jobs SET state = 'confirmed', outcome = 'posted', settled_at = $2 WHERE job_id = $1", [id, f.now()]);
    },
    // 다음에 묻는 때까지 보낸 뒤 한 바퀴. 묻지 않는 바퀴는 look이다.
    async next(bot = first): Promise<void> { f.advance(LEARN_ASK_MS); await bot.step(); },
    async look(times = 1, bot = first): Promise<void> { for (let i = 0; i < times; i++) { f.advance(LEARN_LOOK_MS); await bot.step(); } },
    rows: async () => (await db.query<{ key: string; value: Record<string, unknown> }>(`SELECT key, value FROM controls WHERE key LIKE '${LEARN_MARK_KEY}%' ORDER BY key`)).rows
      .map(({ key, value }) => [key.slice(LEARN_MARK_KEY.length), value.step, value.notes]),
    async everything(): Promise<string> {
      const tables = (await db.query<{ name: string }>("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")).rows;
      const texts = await Promise.all(tables.map(async ({ name }) => JSON.stringify((await db.query(`SELECT t::text FROM "${name}" t`)).rows)));
      return texts.join('\n');
    },
  };
  return h;
}
// 요청이 나간 뒤 결과를 적는 문장에서 죽는 봇의 DB다.
const dying = (db: Database): Database => ({ query: (sql: string, params?: unknown[]) => /AND value = \$2/.test(sql) ? Promise.reject(new Error('gone')) : db.query(sql, params), transaction: db.transaction.bind(db) }) as Database;

test('배운 말에 표시를 하나 달고, 다시 떠도 또 달지 않으며, 번호가 지워지면 떼고 행을 지운다. 문장은 DB와 기록과 지표에 없다', async () => {
  const h = await setup();
  const [first, earlier] = [await h.said(), await h.said()];
  h.olive.learn(noteId(1), first.job, earlier.job);
  h.olive.learn(noteId(2), first.job);
  await h.bot.step();
  assert.deepEqual(h.api.take(), [`PUT ${first.message}`], '배운 턴의 말 하나에만 단다');
  assert.deepEqual(await h.rows(), [[first.message, 'on', [noteId(1), noteId(2)]]]);
  const stored = await h.everything();
  assert.ok(stored.includes(noteId(1)));
  const again = h.boot();
  await again.step();
  await h.look(2, again);
  assert.deepEqual(h.api.take(), []);
  assert.deepEqual(h.olive.asks.at(-1)!.ask, [noteId(1), noteId(2)]);
  h.olive.erase(noteId(1), noteId(2));
  await h.next(again);
  assert.deepEqual(h.api.take(), [`DELETE ${first.message}`]);
  assert.deepEqual([await h.rows(), h.api.marked(first.message)], [[], false]);
  for (const text of [stored, await h.everything(), JSON.stringify(h.logs), h.bot.metrics(), again.metrics()]) assert.equal(text.includes('온실'), false);
  assert.match(h.bot.metrics(), /homelab_bot_learn_fetch_total\{result="bundle"\} 1\n[^]*homelab_bot_learn_mark_total\{op="add",result="ok"\} 1\n/);
});

test('번호가 모두 erase에 있을 때만 뗀다: 모름, held, 기다리는 문장에서 빠짐, 장부가 바뀜, 하나만 지움에는 그대로다', async () => {
  const h = await setup();
  const said = await h.said();
  h.olive.learn(noteId(1), said.job);
  h.olive.learn(noteId(2), said.job);
  await h.bot.step();
  h.api.take();
  const kept = async (why: string) => { await h.next(); assert.deepEqual([h.api.take(), h.api.marked(said.message), (await h.rows()).length], [[], true, 1], why); };
  for (const read of ['unknown', 'held'] as const) { h.olive.instead = read; await kept(read); }
  h.olive.instead = undefined;
  h.olive.erase(noteId(1));
  await kept('둘 가운데 하나');
  // 기한이 지났거나 병합됐거나 닫은 PR의 것이면 notes에도 erase에도 없다.
  h.olive.notes.clear();
  await kept('빠짐');
  h.olive.erase(noteId(2));
  h.olive.ledger = 'b2'.repeat(32);
  await kept('다른 장부');
  h.olive.ledger = 'a1'.repeat(32);
  await h.next();
  assert.deepEqual([h.api.take(), await h.rows()], [[`DELETE ${said.message}`], []]);
});

test('장부가 바뀌어도 그 번호를 새 장부에서 모두 보았으면 그 장부의 지움을 따른다', async () => {
  const h = await setup();
  const said = await h.said();
  h.olive.learn(noteId(1), said.job);
  await h.bot.step();
  h.olive.ledger = 'b2'.repeat(32);
  await h.next();
  h.olive.erase(noteId(1));
  await h.next();
  assert.deepEqual(h.api.take(), [`PUT ${said.message}`, `DELETE ${said.message}`]);
});

test('첫째 근거가 지금도 유효한 관리자의 말일 때만 단다: 경보, 권한을 잃은 사람, 거둔 말, 모르는 말에는 달지 않는다', async () => {
  const h = await setup();
  const [admin, alert, denied, withdrawn] = [await h.said(), await h.said('alert'), await h.said('admin', 'left-person'), await h.said()];
  await h.db.query("INSERT INTO denied_actors(actor_id, created_at) VALUES ('left-person', 0)");
  assert.ok(await insertCancel(h.db, { messageId: '9001', inputJobId: withdrawn.job }, h.f.now()));
  [alert, denied, withdrawn].forEach(({ job }, at) => { h.olive.learn(noteId(at + 1), job, admin.job); });
  h.olive.learn(noteId(4), randomUUID(), admin.job);
  await h.bot.step();
  assert.deepEqual([h.api.take(), await h.rows()], [[], []]);
  h.olive.learn(noteId(5), admin.job, alert.job);
  await h.next();
  assert.deepEqual(h.api.take(), [`PUT ${admin.message}`]);
});

test('적어 둔 뒤 보내기 전에 거둔 말에는 달지 않는다', async () => {
  const h = await setup();
  const said = await h.said();
  h.olive.learn(noteId(1), said.job);
  await h.f.store.recordRateLimit(new RateLimited(60_000, true));
  await h.bot.step();
  assert.deepEqual([h.api.take(), await h.rows()], [[], [[said.message, 'add', [noteId(1)]]]], '전체 제한 동안 기다린다');
  assert.ok(await insertCancel(h.db, { messageId: '9001', inputJobId: said.job }, h.f.now()));
  await h.look(5);
  assert.deepEqual([h.api.take(), await h.rows()], [[], []]);
});

test('다시 보낼 때마다 거둠과 권한을 본다: 첫 요청 뒤에 거둔 말에는 더 달지 않고, 붙었을 수 있는 행은 남겨 두었다가 번호가 지워지면 뗀다', async () => {
  for (const how of ['취소', '권한 철회'] as const) {
    const h = await setup();
    const said = await h.said();
    h.olive.learn(noteId(1), said.job);
    h.api.before = () => { throw new Error('no_connection'); };
    await h.bot.step();
    assert.deepEqual([h.api.take(), await h.rows()], [[`PUT ${said.message}`], [[said.message, 'add', [noteId(1)]]]], how);
    h.api.before = () => {};
    if (how === '취소') assert.ok(await insertCancel(h.db, { messageId: '9001', inputJobId: said.job }, h.f.now()));
    else await h.db.query("INSERT INTO denied_actors(actor_id, created_at) VALUES ('fixture-owner', 0)");
    await h.look(5);
    assert.deepEqual([h.api.take(), await h.rows()], [[], [[said.message, 'on', [noteId(1)]]]], how);
    h.olive.erase(noteId(1));
    await h.next();
    assert.deepEqual([h.api.take(), await h.rows()], [[`DELETE ${said.message}`], []], how);
  }
});

test('지금의 관리자가 한 말에만 단다: 앞 관리자의 말은 거부 행이 없어도 달지 않고, 정책을 읽지 못하는 동안에는 보내지 않고 기다린다', async () => {
  const h = await setup();
  const [former, said] = [await h.said('admin', 'former-owner'), await h.said()];
  h.olive.learn(noteId(1), former.job);
  h.olive.learn(noteId(2), said.job);
  h.f.setPolicyUnavailable(true);
  await h.bot.step();
  assert.deepEqual(h.api.take(), []);
  h.f.setPolicyUnavailable(false);
  await h.look(2);
  assert.deepEqual([h.api.take(), await h.rows()], [[`PUT ${said.message}`], [[said.message, 'on', [noteId(2)]]]]);
});

test('떼기는 묶음을 받은 바퀴에만 보낸다: 그때 보내지 못했으면 held와 모름에는 기다리고, 다음 묶음의 장부가 다르면 그 번호가 erase에 있어도 떼지 않는다', async () => {
  for (const restarted of [true, false]) for (const changed of [true, false]) {
    const why = JSON.stringify({ restarted, changed });
    const h = await setup();
    const said = await h.said();
    h.olive.learn(noteId(1), said.job);
    await h.bot.step();
    h.olive.erase(noteId(1));
    h.f.advance(LEARN_ASK_MS);
    await h.f.store.recordRateLimit(new RateLimited(60_000, true));
    await h.bot.step();
    const kept = [[said.message, 'on', [noteId(1)]]];
    assert.deepEqual([h.api.take(), await h.rows()], [[`PUT ${said.message}`], kept], why);
    const bot = restarted ? h.boot() : h.bot;
    for (const read of ['held', 'unknown'] as const) {
      h.olive.instead = read;
      await h.next(bot);
      await h.look(5, bot);
      assert.deepEqual(h.api.take(), [], why + read);
    }
    h.olive.instead = undefined;
    if (changed) h.olive.ledger = 'b2'.repeat(32);
    await h.next(bot);
    assert.deepEqual([h.api.take(), await h.rows()], changed ? [[], kept] : [[`DELETE ${said.message}`], []], why);
    await h.next(bot);
    assert.deepEqual([h.api.take(), h.api.marked(said.message)], [[], changed], why);
  }
});

test('떼지 못한 사이 다시 이어진 감독이 그 문장이 살아 있는 장부로 돌아왔으면 표시는 남는다. 끊긴 것을 보지 못했어도 같다', async () => {
  for (const merged of [false, true]) {
    const h = await setup();
    const said = await h.said();
    h.olive.learn(noteId(1), said.job);
    await h.bot.step();
    h.olive.erase(noteId(1));
    h.api.take();
    h.api.before = () => { throw new Error('no_connection'); };
    await h.next();
    assert.deepEqual(h.api.take(), [`DELETE ${said.message}`]);
    h.api.before = () => {};
    h.olive.ledger = 'b2'.repeat(32);
    h.olive.removed.clear();
    // 병합된 문장은 살아 있어도 notes에 없다.
    if (!merged) h.olive.learn(noteId(1), said.job);
    await h.look(3);
    await h.next();
    assert.deepEqual([h.api.take(), h.api.marked(said.message), (await h.rows()).length], [[], true, 1], String(merged));
  }
});

test('떼는 요청을 보내다 죽은 사이 장부가 바뀌었으면, 쥐는 시간이 끝난 뒤에도 표시는 남는다', async () => {
  const h = await setup();
  const said = await h.said();
  h.olive.learn(noteId(1), said.job);
  await h.bot.step();
  h.olive.erase(noteId(1));
  h.api.before = () => { throw new Error('no_connection'); };
  await h.boot(dying(h.db)).step();
  assert.deepEqual(h.api.take(), [`PUT ${said.message}`, `DELETE ${said.message}`]);
  h.api.before = () => {};
  h.olive.ledger = 'b2'.repeat(32);
  h.olive.removed.clear();
  const next = h.boot();
  await next.step();
  await h.look(3, next);
  await h.next(next);
  assert.deepEqual([h.api.take(), h.api.marked(said.message)], [[], true]);
});

test('첫 문장은 지워지고 둘째 문장을 배운 묶음을 저장하지 못해도 표시는 남고, 둘째까지 지워지면 뗀다. 다시 묻기 전에 둘째가 병합돼도 같다', async () => {
  for (const merged of [false, true]) {
    const h = await setup();
    const said = await h.said();
    h.olive.learn(noteId(1), said.job);
    await h.bot.step();
    h.olive.erase(noteId(1));
    h.api.before = () => { throw new Error('no_connection'); };
    await h.next();
    h.api.before = () => {};
    assert.deepEqual(h.api.take(), [`PUT ${said.message}`, `DELETE ${said.message}`]);
    h.olive.learn(noteId(2), said.job);
    let first = true;
    const again = h.boot({ ...h.db, transaction: (fn, deadline) => {
      if (!first) return h.db.transaction(fn, deadline);
      first = false;
      return Promise.reject(Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }));
    } });
    await again.step();
    await h.look(5, again);
    assert.deepEqual([h.api.take(), await h.rows()], [[], [[said.message, 'on', [noteId(1)]]]]);
    // 병합된 문장은 살아 있어도 notes에 없다.
    if (merged) h.olive.notes.clear();
    await h.next(again);
    assert.deepEqual([h.api.take(), h.api.marked(said.message), await h.rows()], [[], true, [[said.message, 'on', [noteId(1), noteId(2)]]]], String(merged));
    h.olive.erase(noteId(2));
    await h.next(again);
    assert.deepEqual([h.api.take(), h.api.marked(said.message), await h.rows()], [[`DELETE ${said.message}`], false, []], String(merged));
  }
});

test('둘째 문장의 묶음을 저장하지 못하고 장부까지 바뀌어도, 첫 문장만 지워진 말의 표시는 남는다', async () => {
  const h = await setup();
  const said = await h.said();
  h.olive.learn(noteId(1), said.job);
  await h.bot.step();
  h.olive.learn(noteId(2), said.job);
  let first = true;
  const again = h.boot({ ...h.db, transaction: (fn, deadline) => {
    if (!first) return h.db.transaction(fn, deadline);
    first = false;
    return Promise.reject(Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }));
  } });
  await again.step();
  assert.deepEqual([h.api.take(), first, await h.rows()], [[`PUT ${said.message}`], false, [[said.message, 'on', [noteId(1)]]]]);
  // 둘째는 병합돼 notes에서 빠졌고, 새 장부는 첫째만 기다린다고 답한다.
  h.olive.notes.delete(noteId(2));
  h.olive.ledger = 'b2'.repeat(32);
  await h.next(again);
  h.olive.erase(noteId(1));
  await h.next(again);
  assert.deepEqual([h.api.take(), h.api.marked(said.message)], [[], true]);
});

test('저장하지 못한 번호만으로는 새 표시를 만들지 않는다', async () => {
  const h = await setup();
  const said = await h.said();
  h.olive.learn(noteId(1), said.job);
  let first = true;
  const bot = h.boot({ ...h.db, transaction: (fn, deadline) => {
    if (!first) return h.db.transaction(fn, deadline);
    first = false;
    return Promise.reject(Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }));
  } });
  await bot.step();
  h.olive.erase(noteId(1));
  await h.next(bot);
  await h.look(2, bot);
  assert.deepEqual([h.api.take(), await h.rows()], [[], []]);
});

test('떼는 요청의 결과를 적지 못하고 죽은 사이 배운 둘째 문장은, 곧 병합돼도 행에 남아 표시를 지킨다', async () => {
  const h = await setup();
  const said = await h.said();
  h.olive.learn(noteId(1), said.job);
  await h.bot.step();
  h.olive.erase(noteId(1));
  h.api.before = () => { throw new Error('no_connection'); };
  await h.boot(dying(h.db)).step();
  assert.deepEqual(h.api.take(), [`PUT ${said.message}`, `DELETE ${said.message}`]);
  h.api.before = () => {};
  h.olive.learn(noteId(2), said.job);
  const again = h.boot();
  await again.step();
  h.olive.notes.clear();
  await h.next(again);
  assert.deepEqual([h.api.take(), h.api.marked(said.message)], [[], true]);
});

test('다는 요청의 결과를 적지 못하고 죽은 사이 지워진 문장의 표시는 다시 달지 않고, 다음 묶음에서 뗀다', async () => {
  const h = await setup();
  const said = await h.said();
  h.olive.learn(noteId(1), said.job);
  h.api.before = () => { throw new Error('no_connection'); };
  await h.boot(dying(h.db)).step();
  assert.deepEqual(h.api.take(), [`PUT ${said.message}`]);
  h.api.before = () => {};
  h.olive.erase(noteId(1));
  const again = h.boot();
  await again.step();
  await h.look(3, again);
  assert.deepEqual([h.api.take(), (await h.rows())[0]![1]], [[], 'on']);
  await h.next(again);
  assert.deepEqual([h.api.take(), await h.rows()], [[`DELETE ${said.message}`], []]);
});

test('떼는 요청이 기다리라는 답을 받으면 그때까지는 새 답이 나가도 다시 보내지 않는다', async () => {
  const h = await setup();
  const said = await h.said();
  h.olive.learn(noteId(1), said.job);
  await h.bot.step();
  h.olive.erase(noteId(1));
  h.api.before = () => Response.json({ retry_after: 60, global: false }, { status: 429 });
  await h.next();
  assert.deepEqual(h.api.take(), [`PUT ${said.message}`, `DELETE ${said.message}`]);
  h.api.before = () => {};
  await h.posted(said.job);
  await h.look();
  assert.deepEqual(h.api.take(), []);
  await h.next();
  assert.deepEqual([h.api.take(), await h.rows()], [[`DELETE ${said.message}`], []]);
});

test('묶음을 저장하지 못해도 물은 것이다: 바퀴마다 되묻지 않고 다음 때에 다시 묻는다', async () => {
  const h = await setup();
  const said = await h.said();
  h.olive.learn(noteId(1), said.job);
  let locked = true;
  const bot = h.boot({ ...h.db, transaction: (fn, deadline) => locked ? Promise.reject(Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })) : h.db.transaction(fn, deadline) });
  await bot.step();
  await h.look(5, bot);
  assert.deepEqual([h.olive.asks.length, await h.rows()], [1, []]);
  locked = false;
  await h.next(bot);
  assert.deepEqual([h.olive.asks.length, h.api.take()], [2, [`PUT ${said.message}`]]);
});

test('묻는 때: 처음, 새 답이 나간 뒤, 10분마다다. 모름에도 그사이 되묻지 않고, 연결이 없으면 묻지 않다가 이어지면 바로 묻는다', async () => {
  const h = await setup();
  const said = await h.said();
  const asked = () => h.olive.asks.splice(0).length;
  h.link.on = false;
  await h.look(3);
  assert.equal(asked(), 0);
  h.link.on = true;
  h.olive.instead = 'unknown';
  await h.look();
  assert.equal(asked(), 1);
  await h.look(10);
  assert.equal(asked(), 0);
  await h.posted(said.job);
  await h.look();
  assert.equal(asked(), 1);
  await h.look(LEARN_ASK_MS / LEARN_LOOK_MS - 1);
  assert.equal(asked(), 0);
  await h.look();
  assert.equal(asked(), 1);
  // 연결이 끊긴 사이에 나간 답은 이어진 뒤에 묻는다.
  h.link.on = false;
  await h.posted(said.job);
  await h.look();
  h.link.on = true;
  assert.equal(asked(), 0);
  await h.look();
  assert.equal(asked(), 1);
});

test('ask의 차례: 열린 PR, 가장 최근의 표시, 나머지는 돌아가며 40개까지다. 한 말의 번호는 나누지 않고, PR의 상태는 읽기만 하며 닫은 번호는 싣지 않는다', async () => {
  const h = await setup();
  const mark = (message: number, notes: number[], since: number) => h.db.query('INSERT INTO controls(key, value) VALUES ($1, $2::jsonb)', [LEARN_MARK_KEY + message,
    JSON.stringify({ channel: CHAT, notes: notes.map(noteId), since: h.f.now() - since, next: 0, attempt: 0, step: 'on', ledger: h.olive.ledger })]);
  // 말 스물둘에 번호가 둘씩이다. 가장 최근의 것은 키의 차례로 가운데에 있다.
  for (let i = 0; i < 22; i++) await mark(5000 + i, [100 + 2 * i, 101 + 2 * i], i === 11 ? 1 : 1000 + i);
  const state = JSON.stringify({ v: 1, pull: 12, notes: Array.from({ length: 17 }, (_, at) => noteId(at + 1)), rejected: [noteId(90)] });
  await h.db.query('INSERT INTO controls(key, value) VALUES ($1, $2::jsonb)', [LEARN_PULL_KEY, state]);
  const pairs = (...marks: number[]) => marks.flatMap(i => [noteId(100 + 2 * i), noteId(101 + 2 * i)]);
  const pull = Array.from({ length: 17 }, (_, at) => noteId(at + 1));
  await h.bot.step();
  assert.deepEqual(h.olive.asks.at(-1), { rejected: [], ask: [...pull, ...pairs(11, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9)] });
  // 답을 받지 못한 물음은 차례를 넘기지 않는다.
  h.olive.instead = 'unknown';
  await h.next();
  h.olive.instead = undefined;
  await h.next();
  const turn = [...pull, ...pairs(11, 10, 12, 13, 14, 15, 16, 17, 18, 19, 20)];
  assert.deepEqual(h.olive.asks.slice(-2).map(({ ask }) => ask), [turn, turn]);
  await h.next();
  assert.deepEqual(h.olive.asks.at(-1)!.ask, [...pull, ...pairs(11, 21, 0, 1, 2, 3, 4, 5, 6, 7, 8)]);
  assert.deepEqual((await h.db.query<{ same: boolean }>('SELECT value = $2::jsonb AS same FROM controls WHERE key = $1', [LEARN_PULL_KEY, state])).rows, [{ same: true }]);
  // 닫힌 PR의 번호는 묻지 않는다.
  await h.db.query("UPDATE controls SET value = value || '{\"pull\":null}' WHERE key = $1", [LEARN_PULL_KEY]);
  await h.next();
  assert.equal(h.olive.asks.at(-1)!.ask.includes(noteId(1)), false);
});

test('달기의 실패: 거절이거나 세 번 모두 결과를 모르면 행을 단 것으로 두고 다시 떠도 더 달지 않는다. 말이 없다는 답이면 행을 지운다', async () => {
  const h = await setup();
  const [refused, lost, missing] = [await h.said(), await h.said(), await h.said()];
  h.olive.learn(noteId(1), refused.job);
  h.api.before = () => new Response(null, { status: 403 });
  await h.bot.step();
  assert.deepEqual([h.api.take(), await h.rows()], [[`PUT ${refused.message}`], [[refused.message, 'on', [noteId(1)]]]]);
  h.olive.learn(noteId(2), lost.job);
  h.api.before = () => {};
  h.api.lose = true;
  await h.next();
  await h.look(2);
  assert.deepEqual(h.api.take(), Array(3).fill(`PUT ${lost.message}`));
  h.api.lose = false;
  const given = [[refused.message, 'on', [noteId(1)]], [lost.message, 'on', [noteId(2)]]];
  for (const bot of [h.bot, h.boot()]) {
    await h.next(bot);
    await h.look(3, bot);
    assert.deepEqual([h.api.take(), h.api.marked(lost.message), await h.rows()], [[], true, given]);
  }
  assert.match(h.bot.metrics(), /op="add",result="rejected"\} 1\n[^]*op="add",result="abandoned"\} 1\n/);
  h.olive.learn(noteId(3), missing.job);
  h.api.before = () => new Response(null, { status: 404 });
  await h.next();
  assert.deepEqual([h.api.take(), await h.rows()], [[`PUT ${missing.message}`], given]);
});

test('달기의 응답을 모두 잃은 뒤 거둔 말의 표시는 묶음이 지우라고 할 때 떼고, 떼지 못하면 다음 물음에서 다시 뗀다', async () => {
  const h = await setup();
  const said = await h.said();
  h.olive.learn(noteId(1), said.job);
  h.api.lose = true;
  await h.bot.step();
  await h.look(2);
  assert.deepEqual(h.api.take(), Array(3).fill(`PUT ${said.message}`));
  h.api.lose = false;
  assert.ok(await insertCancel(h.db, { messageId: '9001', inputJobId: said.job }, h.f.now()));
  await h.look(3);
  assert.deepEqual([h.api.take(), h.api.marked(said.message)], [[], true]);
  h.olive.erase(noteId(1));
  h.api.before = () => { throw new Error('no_connection'); };
  await h.next();
  await h.look(3);
  assert.deepEqual([h.api.take(), h.api.marked(said.message)], [[`DELETE ${said.message}`], true]);
  h.api.before = () => {};
  await h.next();
  assert.deepEqual([h.api.take(), h.api.marked(said.message), await h.rows()], [[`DELETE ${said.message}`], false, []]);
});

test('달던 말의 문장이 지워지면 더 달지 않는다: 보낸 적이 없으면 행만 지우고, 붙었을 수 있으면 다음 묶음에서라도 뗀다', async () => {
  const h = await setup();
  const [sent, unsent] = [await h.said(), await h.said()];
  h.olive.learn(noteId(1), sent.job);
  h.api.lose = true;
  await h.bot.step();
  h.api.lose = false;
  assert.deepEqual([h.api.take(), (await h.rows())[0]![1]], [[`PUT ${sent.message}`], 'add']);
  await h.f.store.recordRateLimit(new RateLimited(2 * LEARN_ASK_MS + 60_000, true));
  h.olive.learn(noteId(2), unsent.job);
  await h.next();
  assert.deepEqual((await h.rows()).map(row => row[1]), ['add', 'add']);
  h.olive.erase(noteId(1), noteId(2));
  await h.next();
  assert.deepEqual(await h.rows(), [[sent.message, 'on', [noteId(1)]]]);
  await h.look(8);
  assert.deepEqual([h.api.take(), h.api.marked(sent.message)], [[], true]);
  await h.next();
  assert.deepEqual([h.api.take(), h.api.marked(sent.message), await h.rows()], [[`DELETE ${sent.message}`], false, []]);
});

test('제한과 401은 시도로 세지 않고 그 바퀴를 멈춘다. 떼기는 물음마다 한 번이고, 실패하면 행이 남고, 없는 반응이면 뗀 것이다', async () => {
  const h = await setup();
  const [one, two] = [await h.said(), await h.said()];
  h.olive.learn(noteId(1), one.job);
  h.olive.learn(noteId(2), two.job);
  h.api.before = () => Response.json({ retry_after: 1, global: false }, { status: 429 });
  await h.bot.step();
  await h.look(4);
  assert.equal(h.api.take().length, 5, '바퀴마다 하나만 보낸다');
  h.api.before = () => new Response(null, { status: 401 });
  await h.look();
  await h.look(3);
  assert.equal(h.api.take().length, 1, '401을 받은 전송은 더 보내지 않는다');
  h.api.before = () => {};
  const again = h.boot();
  await h.look(6, again);
  assert.deepEqual(h.api.take().sort(), [`PUT ${one.message}`, `PUT ${two.message}`]);
  h.olive.erase(noteId(1), noteId(2));
  const three = await h.said();
  h.olive.learn(noteId(3), three.job);
  h.api.before = () => Response.json({ retry_after: 1, global: false }, { status: 429 });
  await h.next(again);
  assert.deepEqual([h.api.take(), (await h.rows()).map(row => row[1])], [[`DELETE ${one.message}`], ['on', 'on', 'add']], '나머지 떼기도 달기도 그만둔다');
  h.api.before = () => {};
  await h.look(1, again);
  assert.deepEqual(h.api.take(), [`PUT ${three.message}`]);
  h.api.before = call => { if (call.endsWith(two.message)) return new Response(null, { status: 404 }); throw new Error('no_connection'); };
  for (let i = 0; i < 3; i++) { await h.next(again); await h.look(3, again); }
  assert.deepEqual(h.api.take().sort(), [...Array(3).fill(`DELETE ${one.message}`), `DELETE ${two.message}`]);
  assert.deepEqual((await h.rows()).map(row => row[0]), [one.message, three.message]);
  assert.match(again.metrics(), /op="remove",result="ok"\} 1\n[^]*op="remove",result="abandoned"\} 3\n/);
});

test('요청 앞뒤 어디서 죽어도 다시 떠서 마친다: 단 표시는 하나이고, 그사이 지워진 문장의 표시는 떼진다', async () => {
  for (const erased of [false, true]) {
    const h = await setup();
    const said = await h.said();
    h.olive.learn(noteId(1), said.job);
    await h.boot(dying(h.db)).step();
    assert.deepEqual([h.api.take(), h.api.marked(said.message), (await h.rows())[0]![1]], [[`PUT ${said.message}`], true, 'add']);
    if (erased) h.olive.erase(noteId(1));
    h.f.advance(60_000);
    const again = h.boot(dying(h.db));
    await again.step();
    assert.deepEqual([h.api.take(), h.api.marked(said.message)], [[`${erased ? 'DELETE' : 'PUT'} ${said.message}`], !erased]);
    h.f.advance(60_000);
    const last = h.boot();
    await last.step();
    await h.look(3, last);
    assert.equal(h.api.take().length, 1);
    assert.deepEqual([h.api.marked(said.message), await h.rows()], erased ? [false, []] : [true, [[said.message, 'on', [noteId(1)]]]]);
  }
});

test('봇 둘이 겹쳐도 요청은 하나다. 보내는 중에 지움을 받으면 달기를 멈추고 다음 물음이 뗀다', async () => {
  const h = await setup();
  const said = await h.said();
  h.olive.learn(noteId(1), said.job);
  const other = h.boot();
  let inside: Promise<void> | undefined;
  h.api.before = async call => {
    if (!call.startsWith('PUT') || inside) return;
    h.olive.erase(noteId(1));
    inside = other.step();
    await inside;
  };
  await h.bot.step();
  assert.deepEqual([h.api.take(), (await h.rows())[0]![1]], [[`PUT ${said.message}`], 'on']);
  await h.next();
  assert.deepEqual([h.api.take(), await h.rows()], [[`DELETE ${said.message}`], []]);
});

test('단 표시의 행은 31일 뒤에 지우고 표시는 그대로 둔다. 종료 신호 뒤에는 보내지 않는다', async () => {
  const h = await setup();
  const [said, late] = [await h.said(), await h.said()];
  h.olive.learn(noteId(1), said.job);
  await h.bot.step();
  h.olive.notes.clear();
  h.f.advance(LEARN_MARK_KEEP_MS - 1);
  await h.bot.step();
  assert.equal((await h.rows()).length, 1);
  h.f.advance(1);
  await h.bot.step();
  assert.deepEqual([h.api.take(), h.api.marked(said.message), await h.rows()], [[`PUT ${said.message}`], true, []]);
  h.olive.learn(noteId(2), late.job);
  await h.boot(h.db, AbortSignal.abort()).step();
  assert.deepEqual([h.api.take(), (await h.rows())[0]![1]], [[], 'add']);
});

// ---- 실제 PostgreSQL: 다른 연결이 적는 중인 취소는 연결이 하나인 PGlite로 볼 수 없다.
const socket = process.env.HOMELAB_TEST_PG_SOCKET;
test('실제 PostgreSQL: 적히는 중인 취소가 있으면 끝나기를 기다려 보고, 커밋되면 달지 않는다', { skip: socket ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)' }, async () => {
  const admin = new pg.Pool({ host: socket, user: 'postgres', database: 'postgres', max: 1 });
  const name = `learn_marks_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const pool = new pg.Pool({ host: socket, user: 'postgres', database: name, max: 4 });
  try {
    const db = new Postgres(pool);
    await migrate(db);
    const h = await setup(db);
    const said = await h.said();
    h.olive.learn(noteId(1), said.job);
    let step: Promise<void> | undefined;
    await db.transaction(async tx => {
      assert.ok(await insertCancel(tx, { messageId: '9001', inputJobId: said.job }, h.f.now()));
      let done = false;
      step = h.bot.step().finally(() => { done = true; });
      while (!done && !(await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", [name])).rows.length) await new Promise(resolve => setTimeout(resolve, 2));
    });
    await step;
    assert.deepEqual([h.api.take(), await h.rows(), h.logs], [[], [], []]);
  } finally {
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  }
});
