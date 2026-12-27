import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { ConfigError, databasePoolConfig, loadPublisherConfig } from '../src/config.js';
import { RateLimited } from '../src/contracts.js';
import type { Scope } from '../src/contracts.js';
import { migrate, MIGRATIONS, migrationVersion, Postgres } from '../src/database.js';
import type { Database } from '../src/database.js';
import { DiscordProtocol, discordHttpApi } from '../src/discord-protocol.js';
import { DiscordPublisher } from '../src/discord.js';
import { inputByMessage, insertInput, raiseExecutionGeneration, settleJob } from '../src/front-input-jobs.js';
import { FrontReplies } from '../src/front-replies.js';
import { FrontReplySender } from '../src/front-reply-sender.js';
import type { ReplyChannel } from '../src/front-reply-sender.js';
import { runMigrations } from '../src/migrate-main.js';
import { digestOf } from '../src/olive-control-canonical.js';
import { SENT_LOOKUP, SentLookup } from '../src/sent-lookup.js';
import { Store } from '../src/store.js';
import { fixture, localDatabase } from './helpers.js';
import { boot as bootLive, publisherConfig, Trace, waitFor } from './t20-harness.js';

// 봇이 올린 글을 ref 줄 없이 찾기. 단언은 Discord로 나간 요청, 장부의 결과, 지표와 기록으로 한다.
// 가짜 Discord는 전송층 아래(HTTP)에 서고, 앞뒤 공백을 다듬고, 지워진 말의 답장 칸을 비우고, 같은 nonce의 글을 다시 만들지 않는다.

const BOT = '900000000000000001';
const OWNER = 'fixture-owner';
const OTHER = '900000000000000002';
const CHAT: Scope = { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-chat', parent: null };
const EPOCH = 1_420_070_400_000;
const MIN = 60_000;
const opened: { close(): Promise<void> }[] = [];
// PGlite 하나가 수백 MB를 쥔다. 시험마다 닫는다.
afterEach(async () => { for (const db of opened.splice(0)) await db.close(); });

// PGlite는 연결이 하나라 두 트랜잭션이 겹치지 않는다. 겹치는 일은 실제 PostgreSQL(18)로 본다. HOMELAB_TEST_PG_SOCKET이 없으면 건너뛴다.
const socket = process.env.HOMELAB_TEST_PG_SOCKET;
const skip = socket ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)';
async function postgres(): Promise<Database> {
  const admin = new pg.Pool({ host: socket, user: 'postgres', database: 'postgres', max: 1 });
  const name = `sentlookup_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const pool = new pg.Pool(databasePoolConfig(`postgresql://postgres@localhost/${name}?host=${encodeURIComponent(socket!)}`, { max: 5 }));
  opened.push({ close: async () => {
    await pool.end();
    for (let attempt = 0; ; attempt++) {
      try { await admin.query(`DROP DATABASE ${name}`); break; } catch (error) {
        if (attempt >= 50 || !/being accessed by other users/.test((error as Error).message)) throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    await admin.end();
  } });
  await runMigrations(pool);
  return new Postgres(pool);
}
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

interface Posted { id: string; channel_id: string; author: { id: string; bot?: true }; content: string; type: number; nonce?: string;
  message_reference?: { type: number; message_id: string }; webhook_id?: string; edited_timestamp?: string | null; message_snapshots?: unknown[] }
type Fate = 'lost' | 'never' | 'rate' | undefined;
class FakeDiscord {
  readonly posts: Posted[] = [];
  // 전송층에 닿은 그대로의 요청.
  readonly calls: { method: string; path: string; body?: string }[] = [];
  readonly gone = new Set<string>();
  // 다음 POST의 끝: 글은 생겼는데 응답을 잃음, 글이 생기지 않고 실패, 429.
  fate: Fate;
  // 다음 GET을 429로 거절한다.
  rateGet = false;
  brokenGets = false;
  // GET마다 거절할지 정한다. 값은 상태 코드다.
  refuseGet: ((query: URLSearchParams) => 429 | 503 | undefined) | undefined;
  // 자기 글의 이벤트가 오는 때. 나중이면 flush()가 보낸다.
  events: 'before' | 'after' | 'never' = 'before';
  // 참이면 ref 줄을 뗀 글로 둔다. ref 줄을 달지 않는 판이 올린 글과 같다.
  bare = false;
  emit: (message: Posted) => Promise<void> = async () => {};
  hold: (() => Promise<void>) | undefined;
  // GET의 답을 붙잡는다. 글을 다 읽은 뒤에 부른다.
  holdGet: ((kind: 'new' | 'ref') => Promise<void>) | undefined;
  readonly #late: Posted[] = [];
  #seq = 0n;
  constructor(private readonly now: () => number) {}
  put(author: string, content: string, extra: Partial<Posted> = {}, at = this.now()): Posted {
    const row: Posted = { id: String((BigInt(at - EPOCH) << 22n) + this.#seq++), channel_id: CHAT.channel, author: { id: author, ...(author === BOT ? { bot: true } : {}) },
      content, type: extra.message_reference ? 19 : 0, edited_timestamp: null, ...extra };
    this.posts.push(row);
    return row;
  }
  async flush(): Promise<void> { for (const message of this.#late.splice(0)) await this.emit(message); }
  take() { return this.calls.splice(0); }
  gets() { return this.take().filter(call => call.method === 'GET').map(call => new URLSearchParams(call.path.split('?')[1]).has('after') ? 'new' : 'ref'); }
  api = () => discordHttpApi('fixture-token', async (url, init) => {
    const target = new URL(String(url));
    const path = String(url).slice('https://discord.com/api/v10'.length);
    this.calls.push({ method: init!.method!, path, ...(init!.body ? { body: init!.body as string } : {}) });
    const channel = decodeURIComponent(/\/channels\/([^/]+)\/messages$/.exec(target.pathname)![1]!);
    const limited = () => Response.json({ retry_after: 2, global: false }, { status: 429 });
    if (init!.method === 'GET') {
      if (this.rateGet) { this.rateGet = false; return limited(); }
      if (this.brokenGets) return new Response(null, { status: 503 });
      const refused = this.refuseGet?.(target.searchParams);
      if (refused) return refused === 429 ? limited() : new Response(null, { status: refused });
      const [before, after] = [target.searchParams.get('before'), target.searchParams.get('after')];
      const rows = this.posts.filter(row => row.channel_id === channel && (!before || BigInt(row.id) < BigInt(before)) && (!after || BigInt(row.id) > BigInt(after)))
        .sort((a, b) => BigInt(a.id) < BigInt(b.id) ? 1 : -1);
      const limit = Number(target.searchParams.get('limit'));
      await this.holdGet?.(after ? 'new' : 'ref');
      return Response.json(after ? rows.slice(-limit) : rows.slice(0, limit));
    }
    const fate = this.fate;
    this.fate = undefined;
    if (fate === 'rate') return limited();
    if (fate === 'never') throw new Error('socket hang up');
    const sent = JSON.parse(init!.body as string) as { content: string; nonce: string; enforce_nonce: boolean; message_reference?: { message_id: string } };
    assert.equal(sent.enforce_nonce, true);
    const same = this.posts.find(row => row.nonce === sent.nonce);
    if (same) return Response.json(same);
    const content = (this.bare ? sent.content.replace(/\n-# ref:[0-9a-f]{24}$/, '') : sent.content).trim();
    if (!content) return new Response(null, { status: 400 });
    const replied = sent.message_reference && !this.gone.has(sent.message_reference.message_id) ? { message_reference: { type: 0, message_id: sent.message_reference.message_id } } : {};
    const message = this.put(BOT, content, { channel_id: channel, nonce: sent.nonce, ...replied });
    if (this.events === 'before') await this.emit(message);
    else if (this.events === 'after') this.#late.push(message);
    await this.hold?.();
    if (fate === 'lost') throw new Error('response_lost');
    return Response.json(message);
  }, this.now);
}

async function setup(options: { lookup?: boolean; withoutRef?: boolean; db?: Database } = {}) {
  let db = options.db;
  if (!db) {
    const local = await localDatabase();
    opened.push(local.pg);
    db = local.db;
  }
  return harness(db, options);
}
async function harness(db: Database, options: { lookup?: boolean; withoutRef?: boolean }) {
  const f = await fixture(db);
  await raiseExecutionGeneration(db, 3, f.now());
  const sqls: string[] = [];
  const spy: Database = { query: (sql, p) => { sqls.push(sql); return db.query(sql, p); },
    transaction: (fn, deadline) => db.transaction(tx => fn({ query: (sql, p) => { sqls.push(sql); return tx.query(sql, p); }, transaction: tx.transaction }), deadline) };
  const discord = new FakeDiscord(f.now);
  const logs: { event: string; fields?: Record<string, unknown> }[] = [];
  const log = (event: string, fields?: Record<string, unknown>) => { logs.push({ event, fields }); };
  const contents = new Map<string, Buffer>();
  const channel: ReplyChannel = { id: 1, open: () => true, execution: () => ({ known: false }), fetch: async (digest, offset) => ({ answered: true, reply: {
    in_reply_to: randomUUID(), candidate_digest: digest, offset, piece: { state: 'chunk', total: contents.get(digest)!.length, chunk_b64url: contents.get(digest)!.toString('base64url') } } }) };
  const ledger = new FrontReplies({ db, now: f.now, log });
  const net = { online: true };
  const intake: unknown[] = [];
  // 부를 때마다 새로 만들면 봇이 다시 뜬 것과 같다.
  const boot = (on = options.lookup !== false, withoutRef = options.withoutRef === true) => {
    let protocol: DiscordProtocol;
    const lookup = on ? new SentLookup({ db: spy, discord: () => protocol, store: f.store, online: () => net.online, now: f.now, log }) : undefined;
    lookup?.connected();
    protocol = new DiscordProtocol(discord.api(), BOT, f.now, lookup);
    discord.emit = message => protocol.gateway('MESSAGE_CREATE', { ...message, guild_id: 'fixture-guild' }, { receive: async input => { intake.push(input); } });
    const sender = new FrontReplySender({ db: spy, link: { replyChannel: () => channel }, gate: f.gate, store: f.store, discord: () => protocol, now: f.now, log, lookup, withoutRef });
    const publisher = new DiscordPublisher(f.store, f.gate, protocol, log, false, false, lookup, withoutRef);
    return { lookup: lookup!, protocol, sender, publisher };
  };
  let bot = boot();
  let asked = 7000;
  const h = {
    db, f, discord, logs, sqls, net, intake, contents, boot,
    get lookup() { return bot.lookup; },
    get bot() { return bot; },
    restart(on?: boolean, withoutRef?: boolean) { bot = boot(on, withoutRef); },
    async ask(): Promise<string> {
      const messageId = String((BigInt(f.now() - EPOCH) << 22n) + BigInt(asked++));
      await insertInput(db, { messageId, scope: CHAT, actorId: OWNER, sourceRef: 'front-raw/' + randomUUID(), sourceDigest: 'a'.repeat(64), receivedAt: f.now(), stopGeneration: 0 }, f.now());
      await settleJob(db, 'front_input_jobs', (await inputByMessage(db, messageId))!.jobId, 'queued', f.now());
      return messageId;
    },
    async offer(message: string, text: string): Promise<string> {
      const bytes = Buffer.from(JSON.stringify({ v: 1, text }));
      contents.set(sha256(bytes), bytes);
      const body = { job_id: randomUUID(), input_job_id: (await inputByMessage(db, message))!.jobId, purpose: 'answer', candidate_digest: sha256(bytes), stop_generation: 0, execution_generation: 3 };
      assert.deepEqual(await ledger.receive({ job_id: body.job_id, action: 'reply_candidate', request_digest: digestOf(body) }, body), { state: 'pending' });
      return body.job_id;
    },
    async send(): Promise<void> { for (let i = 0; i < 20 && await bot.sender.step(); i++) { /* 한 바퀴씩 */ } },
    async say(key: string, content: string, extra: Record<string, unknown> = {}): Promise<void> {
      await f.store.enqueue({ key, actor: OWNER, scope: CHAT, revision: 'fixture-v1', payload: { kind: 'message', channel: CHAT.channel, content, classification: 'safe_summary', ...extra } });
    },
    async publish(): Promise<void> { for (let i = 0; i < 20 && await bot.publisher.deliver(); i++) { /* 한 바퀴씩 */ } },
    async reconcile(): Promise<void> { await bot.publisher.reconcile(); await bot.sender.sweep(); },
    // 기한이 된 글을 모두 센다. nonce가 온 글은 한 박자에 하나씩 센다.
    async count(posts: number): Promise<void> { for (let i = 0; i < posts; i++) await bot.lookup.step(); },
    // 결과 모름 글의 찾는 범위가 끝나고 다음 찾기 간격도 지난 때로 간다.
    async later(ms = 2 * MIN): Promise<void> { f.advance(ms); await h.reconcile(); },
    pages: async (job?: string) => (await db.query<Record<string, unknown>>('SELECT page_index, state, external_id, sent_digest, shown_digest FROM front_reply_pages WHERE $1::text IS NULL OR job_id = $1 ORDER BY created_at, job_id, page_index', [job ?? null])).rows,
    outbox: async () => (await db.query<Record<string, unknown>>('SELECT idempotency_key AS key, state, external_id, shown_digest FROM outbox ORDER BY created_at, idempotency_key')).rows,
    metric: (name: string) => bot.lookup.metrics().split('\n').filter(line => line.startsWith('homelab_bot_sent_lookup_' + name)),
    seen: (event: string) => logs.filter(row => row.event === event).map(row => row.fields),
  };
  return h;
}
type Harness = Awaited<ReturnType<typeof setup>>;
// 같은 때 넣은 발송함 글이 나가는 차례는 정해져 있지 않다.
const ordered = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).sort();
const same = (kind: string, by = 'response', author = 'same') => ({ kind, by, nonce: 'same', reason: 'none', author });
const missing = (kind: string, reason: string, author: string, by = 'response') => ({ kind, by, nonce: 'missing', reason, author });

// ---- 응답을 잃지 않은 보통 게시

test('보통 게시: 켜든 끄든 나가는 요청이 같은 바이트이고, 끈 봇은 새 칸을 읽지도 적지도 않는다', async () => {
  const marker = (key: string) => sha256(key).slice(0, 24);
  const runs = [];
  for (const lookup of [false, true]) {
    const h = await setup({ lookup });
    const id = await h.ask();
    const job = await h.offer(id, '가'.repeat(1700) + '\n\n' + '나'.repeat(300));
    await h.send();
    await h.say('plain', '알림이에요');
    await h.publish();
    await h.say('reply', '{ "a": 1 }', { replyTo: id });
    await h.publish();
    await h.reconcile();
    const post = (content: string, nonce: string, more: string) =>
      ({ method: 'POST', path: '/channels/fixture-chat/messages', body: '{"content":' + JSON.stringify(content) + ',"nonce":"' + nonce + '","enforce_nonce":true,' + more + '}' });
    const [first, next, plain, reply] = [marker('olive-reply:' + job + ':0'), marker('olive-reply:' + job + ':1'), marker('plain'), marker('reply')];
    const quoted = ',"message_reference":{"message_id":"' + id + '","fail_if_not_exists":false}';
    assert.deepEqual(h.discord.take(), [
      post('가'.repeat(1700) + '\n\n\n-# ref:' + first, first, '"allowed_mentions":{"parse":[],"replied_user":false}' + quoted),
      post('나'.repeat(300) + '\n-# ref:' + next, next, '"allowed_mentions":{"parse":[]}'),
      post('알림이에요\n-# ref:' + plain, plain, '"allowed_mentions":{"parse":[]}'),
      post('{"ref":"' + reply + '","data":{"a":1}}', reply, '"allowed_mentions":{"parse":[],"replied_user":false}' + quoted),
    ], String(lookup));
    runs.push(h);
    assert.deepEqual([...await h.pages(), ...await h.outbox()].map(row => row.shown_digest !== null), Array(4).fill(lookup));
    assert.deepEqual(h.intake, [], '자기 글은 수신으로 넘어가지 않는다');
  }
  assert.deepEqual(runs[0]!.sqls.filter(sql => sql.includes('shown_digest')), []);
  assert.deepEqual(runs[0]!.logs.filter(row => row.event.startsWith('sent_lookup')), []);
});

test('보통 게시를 센다: nonce가 응답보다 먼저 오든 나중에 오든 같은 글이면 same이고, 글마다 작성자로도 한 번 찾아 견준다. 글, 메시지 ID, 채널은 싣지 않는다', async () => {
  for (const events of ['before', 'after'] as const) {
    const h = await setup();
    h.discord.events = events;
    const id = await h.ask();
    await h.offer(id, '가'.repeat(1700) + '\n\n' + '나'.repeat(300));
    await h.send();
    await h.say('plain', '알림이에요');
    await h.say('reply', '답장이에요', { replyTo: id });
    await h.publish();
    await h.discord.flush();
    h.f.advance(SENT_LOOKUP.waitMs - 1);
    await h.count(4);
    assert.deepEqual(h.seen('sent_lookup_post'), [], '둘째 글이 늦게 올 수 있어 기한까지 기다린다');
    assert.deepEqual(h.discord.gets(), []);
    h.f.advance(1);
    await h.count(5);
    assert.deepEqual(ordered(h.seen('sent_lookup_post')), ordered(['reply_first', 'reply_next', 'outbox_plain', 'outbox_reply'].map(kind => same(kind))), events);
    assert.deepEqual(h.discord.gets(), Array(4).fill('new'));
    const out = h.lookup.metrics() + JSON.stringify(h.logs.filter(row => row.event.startsWith('sent_lookup')));
    for (const secret of ['알림이에요', '답장이에요', CHAT.channel, id, ...h.discord.posts.flatMap(row => [row.id, row.nonce!])]) assert.equal(out.includes(secret), false, secret);
    assert.match(h.lookup.metrics(), /^homelab_bot_sent_lookup_posts_total\{kind="reply_first",by="response",nonce="same",reason="none",author="same"\} 1$/m);
  }
});

test('nonce가 돌아오지 않은 글: 까닭을 가르고, 글마다 조회 한 번으로 하나로 가려지는지 본다', async () => {
  const cases: [string, (h: Harness) => void][] = [
    ['timeout', () => {}],
    ['offline', h => { h.net.online = false; }],
    ['new_session', h => h.lookup.connected()],
  ];
  for (const [reason, cut] of cases) {
    const h = await setup();
    h.discord.events = 'never';
    const id = await h.ask();
    await h.offer(id, '가'.repeat(1700) + '\n\n' + '나'.repeat(300));
    await h.send();
    await h.say('plain', '알림이에요');
    await h.say('json', '{ "a": 1 }', { replyTo: id });
    await h.publish();
    h.discord.take();
    cut(h);
    h.f.advance(SENT_LOOKUP.waitMs - 1);
    await h.lookup.step();
    assert.deepEqual(h.seen('sent_lookup_post'), []);
    h.f.advance(1);
    await h.lookup.step();
    assert.deepEqual(ordered(h.seen('sent_lookup_post')), ordered(['reply_first', 'reply_next', 'outbox_plain', 'outbox_reply'].map(kind => missing(kind, reason, 'same'))), reason);
    assert.deepEqual(h.discord.gets(), Array(4).fill('new'));
    await h.lookup.step();
    assert.deepEqual(h.discord.gets(), []);
  }
});

test('봇이 다시 뜸: 멈추는 봇은 기다리던 글을 지금 확인해 적고, 새 봇이 ref로 찾은 글도 restarted로 센다', async () => {
  const h = await setup();
  await h.say('zero', '영');
  await h.publish();
  await h.lookup.close(1_000);
  assert.deepEqual(h.seen('sent_lookup_post'), [same('outbox_plain', 'response', 'unchecked')], 'nonce가 이미 온 글은 조회하지 않고 적는다');
  assert.deepEqual(h.discord.gets(), []);
  h.logs.splice(0);
  h.discord.events = 'never';
  await h.say('one', '하나');
  await h.publish();
  await h.lookup.close(1_000);
  assert.deepEqual(h.seen('sent_lookup_post'), [missing('outbox_plain', 'restarted', 'same')]);
  await h.say('two', '둘');
  h.discord.fate = 'lost';
  await h.publish();
  h.restart();
  await h.later();
  h.f.advance(SENT_LOOKUP.waitMs);
  await h.lookup.step();
  assert.deepEqual(h.seen('sent_lookup_post').slice(1), [missing('outbox_plain', 'restarted', 'same', 'ref')]);
});

test('두 방법이 다른 글을 짚으면 ref와 응답을 따르고 different와 까닭을 적는다', async () => {
  const h = await setup();
  h.discord.events = 'never';
  h.discord.hold = async () => {
    const own = h.discord.posts.at(-1)!;
    await h.discord.emit({ ...own, id: String(BigInt(own.id) + 5n) });
  };
  await h.say('one', '하나');
  await h.publish();
  h.discord.hold = async () => {
    const own = h.discord.posts.at(-1)!;
    await h.discord.emit(own);
    await h.discord.emit({ ...own, id: String(BigInt(own.id) + 5n) });
  };
  await h.say('two', '둘');
  await h.publish();
  h.f.advance(SENT_LOOKUP.waitMs);
  await h.count(2);
  assert.deepEqual(h.seen('sent_lookup_post').map(row => [row!.nonce, row!.reason]), [['different', 'other_message'], ['different', 'two_messages']]);
  assert.deepEqual((await h.outbox()).map(row => row.external_id), h.discord.posts.map(row => row.id));
});

test('같은 nonce의 둘째 글이 응답 뒤에 늦게 와도 어긋남으로 한 번만 센다', async () => {
  const h = await setup();
  await h.say('one', '하나');
  await h.publish();
  const own = h.discord.posts[0]!;
  h.f.advance(SENT_LOOKUP.waitMs - 1);
  await h.lookup.step();
  await h.discord.emit({ ...own, id: String(BigInt(own.id) + 5n) });
  for (let i = 0; i < 2; i++) { h.f.advance(SENT_LOOKUP.waitMs); await h.lookup.step(); }
  assert.deepEqual(h.seen('sent_lookup_post'), [{ kind: 'outbox_plain', by: 'response', nonce: 'different', reason: 'two_messages', author: 'same' }]);
  assert.equal((await h.outbox())[0]!.external_id, own.id);
});

test('다시 보낸 글: 첫 시도부터 한 시간이 지나거나 기억이 가득 차도 ID를 안 때부터 60초를 채워, 그 안에 온 둘째 글을 어긋남으로 한 번만 센다', async () => {
  for (const crowded of [false, true]) {
    const h = await setup();
    const start = h.f.now();
    const until = (seconds: number) => h.f.advance(start + seconds * 1_000 - h.f.now());
    const other = (i: number) => h.lookup.seen({ id: '5', channel: CHAT.channel, nonce: i.toString(16).padStart(24, '0') });
    h.discord.fate = 'rate';
    await h.say('one', '하나');
    await h.publish();
    assert.equal(h.discord.posts.length, 0);
    if (crowded) for (let i = 1; i < SENT_LOOKUP.entries; i++) other(i);
    until(3_590);
    await h.publish();
    const own = h.discord.posts[0]!;
    assert.equal((await h.outbox())[0]!.external_id, own.id);
    if (crowded) other(0);
    for (let at = 3_595; at < 3_650; at += 5) {
      until(at);
      if (at === 3_605) await h.discord.emit({ ...own, id: String(BigInt(own.id) + 5n) });
      await h.lookup.step();
      assert.deepEqual(h.seen('sent_lookup_post'), [], `${crowded} ${at}`);
    }
    for (const at of [3_650, 3_655]) { until(at); await h.lookup.step(); }
    assert.deepEqual(h.seen('sent_lookup_post'), [{ kind: 'outbox_plain', by: 'response', nonce: 'different', reason: 'two_messages', author: 'same' }]);
  }
});

test('다시 보낸 두 글이 겹치고 기억이 가득 차도, 먼저 응답받은 글 때문에 다른 글이 받은 이벤트를 잃지 않는다', async () => {
  const h = await setup();
  const start = h.f.now();
  const until = (seconds: number) => h.f.advance(start + seconds * 1_000 - h.f.now());
  const other = (i: number) => h.lookup.begin(i.toString(16).padStart(24, '0'));
  const a = { ref: { table: 'outbox', id: 'a' }, kind: 'outbox_plain', nonce: 'a'.repeat(24), channel: 'fixture-a' } as const;
  const b = { ref: { table: 'reply', jobId: 'b', index: 0 }, kind: 'reply_first', nonce: 'b'.repeat(24), channel: 'fixture-b' } as const;
  // 첫 시도는 둘 다 429를 받아 begin만 남긴다.
  h.lookup.begin(a.nonce);
  until(1);
  h.lookup.begin(b.nonce);
  for (let i = 1; i <= SENT_LOOKUP.entries - 2; i++) { until(i * 3); other(i); }
  until(3_000);
  h.lookup.begin(a.nonce);
  until(3_001);
  h.lookup.begin(b.nonce);
  h.lookup.seen({ id: '200', channel: a.channel, nonce: a.nonce });
  h.lookup.seen({ id: '201', channel: b.channel, nonce: b.nonce });
  until(3_002);
  h.lookup.placed(a, '200', 'response');
  until(3_003);
  other(0);
  until(3_004);
  h.lookup.placed(b, '202', 'response');
  until(3_010);
  h.lookup.seen({ id: '202', channel: b.channel, nonce: b.nonce });
  until(3_065);
  await h.count(2);
  assert.deepEqual(h.seen('sent_lookup_post').map(row => [row!.kind, row!.nonce, row!.reason]), [['outbox_plain', 'same', 'none'], ['reply_first', 'different', 'two_messages']]);
});

test('기억이 가득 차면 빈 기록부터 버린다: 다른 글을 다시 보내기 시작해도, 이벤트를 받고 ref 찾기를 기다리는 글의 어긋남을 한 번 센다', async () => {
  const h = await setup();
  const other = (i: number) => h.lookup.begin(i.toString(16).padStart(24, '0'));
  const a = 'a'.repeat(24);
  const b = { ref: { table: 'reply', jobId: 'b', index: 0 }, kind: 'reply_first', nonce: 'b'.repeat(24), channel: 'fixture-b' } as const;
  // a는 429를 받아 다시 보내기를 기다리고, b는 응답을 잃었다.
  h.lookup.begin(a);
  h.lookup.begin(b.nonce);
  for (let i = 1; i <= SENT_LOOKUP.entries - 2; i++) other(i);
  h.lookup.seen({ id: '201', channel: b.channel, nonce: b.nonce });
  h.lookup.begin(a);
  other(0);
  h.lookup.seen({ id: '202', channel: b.channel, nonce: b.nonce });
  h.lookup.placed(b, '202', 'ref');
  h.f.advance(SENT_LOOKUP.waitMs);
  await h.count(2);
  assert.deepEqual(h.seen('sent_lookup_post').map(row => [row!.kind, row!.nonce, row!.reason]), [['reply_first', 'different', 'two_messages']]);
});

test('첫 시도부터 한 시간이 되기 직전에 다시 보낸 글은 응답을 기다리는 사이 한 시간이 지나도 받은 이벤트를 잃지 않는다', async () => {
  const h = await setup();
  const a = { ref: { table: 'outbox', id: 'a' }, kind: 'outbox_plain', nonce: 'a'.repeat(24), channel: 'fixture-a' } as const;
  h.lookup.begin(a.nonce);
  h.f.advance(SENT_LOOKUP.keepMs - 1_000);
  h.lookup.begin(a.nonce);
  h.lookup.seen({ id: '201', channel: a.channel, nonce: a.nonce });
  h.f.advance(1_000);
  await h.lookup.step();
  h.lookup.placed(a, '202', 'response');
  h.lookup.seen({ id: '202', channel: a.channel, nonce: a.nonce });
  h.f.advance(SENT_LOOKUP.waitMs);
  await h.count(2);
  assert.deepEqual(h.seen('sent_lookup_post').map(row => [row!.kind, row!.nonce, row!.reason]), [['outbox_plain', 'different', 'two_messages']]);
});

// ---- nonce가 온 글을 작성자로도 찾기

test('nonce가 온 글의 작성자 찾기는 결과만 적는다: 무엇이 나와도 한 번만 찾고, 글의 상태와 보낸 수는 그대로다', async () => {
  const text = '알림이에요';
  const cases: [string, number, (h: Harness) => unknown][] = [
    ['same', 1, () => {}],
    // 장부의 ID와 다른 글 하나만 조건에 맞는다.
    ['different', 1, h => { h.discord.posts.splice(0); h.discord.put(BOT, text); }],
    ['none', 1, h => h.discord.posts.splice(0)],
    ['many', 1, h => h.discord.put(BOT, text)],
    ['rival', 0, async h => {
      await h.say('twin', text);
      await h.db.query("UPDATE outbox SET state = 'sending', dispatch_started = true, shown_digest = $1 WHERE idempotency_key = 'twin'", [sha256(text)]);
    }],
    ['failed', 1, h => { h.discord.brokenGets = true; }],
  ];
  for (const [author, gets, change] of cases) {
    const h = await setup();
    await h.say('plain', text);
    await h.publish();
    await change(h);
    const rows = async () => (await h.db.query('SELECT * FROM outbox ORDER BY idempotency_key')).rows;
    const before = await rows();
    h.discord.take();
    h.f.advance(SENT_LOOKUP.waitMs);
    await h.lookup.step();
    assert.deepEqual(h.seen('sent_lookup_post'), [same('outbox_plain', 'response', author)], author);
    h.f.advance(SENT_LOOKUP.retryMs);
    await h.lookup.step();
    assert.equal(h.seen('sent_lookup_post').length, 1, author);
    assert.deepEqual(h.discord.take().map(call => call.method), Array(gets).fill('GET'), author);
    assert.deepEqual(await rows(), before, author);
    assert.deepEqual([...h.seen('sent_lookup_filled'), ...h.seen('sent_lookup_undecided')], [], author);
  }
});

test('세는 조회는 10분에 열다섯 번까지다. 넘친 글은 nonce가 왔으면 바로 unchecked로 적고 안 왔으면 미루며, 결과 모름 글은 그래도 찾는다', async () => {
  for (const events of ['before', 'never'] as const) {
    const h = await setup();
    h.discord.events = events;
    for (let i = 0; i < 17; i++) await h.say('n' + i, '알림 ' + i);
    await h.publish();
    assert.equal(h.discord.posts.length, 17);
    h.discord.take();
    h.f.advance(SENT_LOOKUP.waitMs);
    await h.count(15);
    const row = (author: string) => events === 'before' ? same('outbox_plain', 'response', author) : missing('outbox_plain', 'timeout', author);
    assert.deepEqual(ordered(h.seen('sent_lookup_post')), ordered([...Array(15).fill(row('same')), ...(events === 'before' ? Array(2).fill(row('unchecked')) : [])]), events);
    assert.equal(h.discord.gets().length, 15);
    h.discord.bare = true;
    h.discord.events = 'never';
    h.discord.fate = 'lost';
    await h.say('lost', '잃은 알림');
    await h.publish();
    await h.later();
    assert.deepEqual(h.seen('sent_lookup_filled'), [{ kind: 'outbox_plain', by: 'author' }], events);
    h.f.advance(SENT_LOOKUP.requestWindowMs);
    await h.lookup.step();
    assert.deepEqual(ordered(h.seen('sent_lookup_post').slice(15)), ordered(Array(2).fill(row(events === 'before' ? 'unchecked' : 'same'))), events);
  }
});

test('nonce가 온 글을 찾다 429를 받으면 채널을 쉬게 하고 unchecked로 적는다. 쉬는 동안의 글은 조회하지 않고, 쉰 뒤에는 다시 찾는다', async () => {
  const h = await setup();
  for (const key of ['a', 'b', 'c']) await h.say(key, '알림 ' + key);
  await h.publish();
  h.discord.take();
  h.f.advance(SENT_LOOKUP.waitMs);
  h.discord.rateGet = true;
  await h.lookup.step();
  assert.ok(await h.f.store.discordPauseUntil(CHAT.channel) > h.f.now());
  assert.deepEqual(h.seen('sent_lookup_post'), [same('outbox_plain', 'response', 'unchecked')]);
  await h.lookup.step();
  assert.equal(h.discord.gets().length, 1);
  h.f.advance(5_000);
  await h.lookup.step();
  assert.equal(h.discord.gets().length, 1);
  assert.deepEqual(h.seen('sent_lookup_post').map(row => row!.author), ['unchecked', 'unchecked', 'same']);
  assert.deepEqual((await h.outbox()).map(row => row.state), ['sent', 'sent', 'sent']);
});

// ---- 응답을 잃음

test('응답을 잃고 ref로 찾음: nonce가 먼저 오든 나중에 오든 안 오든 지금처럼 ref로 확정하고, 새 찾기의 조회는 없다. 옛 꼴 [ref:…]도 같다', async () => {
  for (const events of ['before', 'after', 'never'] as const) {
    const h = await setup();
    h.discord.events = events;
    const id = await h.ask();
    h.discord.fate = 'lost';
    const job = await h.offer(id, '답이에요');
    await h.send();
    h.discord.fate = 'lost';
    await h.say('old', '옛 글이에요');
    await h.publish();
    const old = h.discord.posts.at(-1)!;
    old.content = old.content.replace(/\n-# ref:([0-9a-f]{24})$/, '\n\n[ref:$1]');
    await h.discord.flush();
    h.discord.take();
    await h.later(2_000);
    assert.deepEqual(h.discord.gets(), ['ref', 'ref'], events);
    assert.deepEqual([(await h.pages(job))[0]!.external_id, (await h.outbox())[0]!.external_id], h.discord.posts.map(row => row.id));
    h.f.advance(SENT_LOOKUP.waitMs);
    await h.count(2);
    assert.deepEqual(ordered(h.seen('sent_lookup_post')), ordered(['outbox_plain', 'reply_first'].map(kind => events === 'never' ? missing(kind, 'timeout', 'same', 'ref') : same(kind, 'ref'))), events);
    assert.equal(h.discord.posts.length, 2);
  }
});

test('응답을 잃고 ref로도 못 찾음: nonce가 왔으면 바로 그 글로, 안 왔으면 범위가 끝난 뒤 작성자, 답장, digest로 메운다. 다시 보내지 않는다', async () => {
  for (const events of ['before', 'after', 'never'] as const) {
    const h = await setup();
    h.discord.bare = true;
    h.discord.events = events;
    const id = await h.ask();
    h.discord.fate = 'lost';
    const job = await h.offer(id, '  답이에요');
    await h.send();
    h.discord.fate = 'lost';
    await h.say('plain', '알림이에요 ');
    await h.publish();
    await h.discord.flush();
    h.discord.take();
    await h.later(2_000);
    const by = events === 'never' ? 'author' : 'nonce';
    if (events === 'never') {
      assert.deepEqual(h.discord.gets(), ['ref', 'ref'], '범위가 끝나기 전에는 찾지 않는다');
      assert.equal((await h.pages(job))[0]!.state, 'unknown');
      await h.later();
      assert.deepEqual(h.discord.gets(), ['ref', 'new', 'ref', 'new']);
    } else assert.deepEqual(h.discord.gets(), ['ref', 'ref']);
    assert.deepEqual([(await h.pages(job))[0]!.external_id, (await h.outbox())[0]!.external_id], h.discord.posts.map(row => row.id), events);
    assert.deepEqual(h.seen('sent_lookup_filled'), [{ kind: 'outbox_plain', by }, { kind: 'reply_first', by }]);
    assert.equal(h.discord.posts.length, 2);
  }
});

for (const [where, open, off] of [['PGlite', undefined, false], ['실제 PostgreSQL', postgres, skip]] as const) {
test(`글이 같은 둘(${where}): 쌍둥이가 아직 보내는 중이거나 결과를 모르면 가로채지 않고 모름이다. 쌍둥이의 ID가 적힌 뒤에는 자기 글만 가져간다`, { skip: off }, async () => {
  for (const mine of ['lost', 'never'] as const) {
    const h = await setup({ db: await open?.() });
    h.discord.bare = true;
    h.discord.events = 'never';
    h.discord.fate = mine;
    await h.say('a', '같은 알림');
    await h.publish();
    h.f.advance(3 * MIN);
    let release!: () => void;
    let arrived!: () => void;
    const reached = new Promise<void>(resolve => { arrived = resolve; });
    h.discord.hold = () => { arrived(); return new Promise<void>(resolve => { release = resolve; }); };
    await h.say('b', '같은 알림');
    const sending = h.publish();
    await reached;
    h.discord.take();
    await h.reconcile();
    assert.deepEqual(h.discord.gets(), ['ref'], '가를 수 없으면 조회도 하지 않는다');
    assert.deepEqual((await h.outbox()).map(row => row.state), ['unknown', 'sending']);
    assert.deepEqual(h.seen('sent_lookup_undecided'), [{ kind: 'outbox_plain', reason: 'rival' }]);
    release();
    await sending;
    await h.later();
    const [a, b] = await h.outbox();
    assert.equal(b!.external_id, h.discord.posts.at(-1)!.id);
    assert.deepEqual([a!.state, a!.external_id], mine === 'lost' ? ['sent', h.discord.posts[0]!.id] : ['unknown', null], mine);
  }
});
}

test('글이 같은 둘 모두 응답을 잃으면 둘 다 모름으로 남는다. 답장 대상이 달라도 원래 말이 지워졌을 수 있어 가르지 않는다', async () => {
  const h = await setup();
  h.discord.bare = true;
  h.discord.events = 'never';
  const jobs = [];
  for (let i = 0; i < 2; i++) {
    h.discord.fate = 'lost';
    jobs.push(await h.offer(await h.ask(), '네, 됐어요.'));
    await h.send();
  }
  await h.later();
  for (const job of jobs) assert.equal((await h.pages(job))[0]!.state, 'unknown');
  assert.equal(h.discord.posts.length, 2);
  assert.deepEqual(h.seen('sent_lookup_undecided').map(row => row!.reason), ['rival', 'rival']);
});

for (const [where, open, off] of [['PGlite', undefined, false], ['실제 PostgreSQL', postgres, skip]] as const) {
test(`확정 직전에 상태가 바뀌면 확정하지 않는다(${where}): 찾은 글이 다른 행의 것이 됐거나 같은 글을 보내는 행이 생겼다`, { skip: off }, async () => {
  for (const change of ['taken', 'rival'] as const) {
    const h = await setup({ db: await open?.() });
    h.discord.bare = true;
    h.discord.events = 'never';
    await h.say('b', '같은 알림');
    await h.publish();
    const other = h.discord.posts.pop()!;
    await h.db.query("UPDATE outbox SET external_id = '1' WHERE idempotency_key = 'b'");
    h.discord.fate = 'lost';
    await h.say('a', '같은 알림');
    await h.publish();
    const found = h.discord.posts.at(-1)!;
    const claimable = h.lookup.claimable.bind(h.lookup);
    // 찾기와 확정 사이에 다른 행이 바뀐다. 실제 PostgreSQL에서는 확정하는 트랜잭션이 열린 뒤 다른 연결이 커밋한다.
    h.lookup.claimable = async (tx, ...rest) => {
      await (open ? h.db : tx).query("UPDATE outbox SET external_id = $1, state = $2 WHERE idempotency_key = 'b'", change === 'taken' ? [found.id, 'sent'] : [null, 'sending']);
      return claimable(tx, ...rest);
    };
    await h.later();
    assert.equal((await h.outbox()).find(row => row.key === 'a')!.external_id, null, change);
    assert.deepEqual(h.seen('sent_lookup_filled'), []);
    assert.ok(other.id !== found.id);
  }
});

test(`확정 직전에 쌍둥이가 찾은 글을 자기 글로 확정하면(${where}) 재확인의 어느 조회 앞뒤에서 커밋되든 두 행이 같은 글을 갖지 않는다`, { skip: off }, async () => {
  // after번째 조회가 끝난 뒤 커밋한다. 0은 모든 조회의 앞이다.
  for (const after of [0, 1, 2]) {
    const h = await setup({ db: await open?.() });
    h.discord.bare = true;
    h.discord.events = 'never';
    await h.say('b', '같은 알림');
    await h.publish();
    h.discord.posts.pop();
    await h.db.query("UPDATE outbox SET external_id = '1' WHERE idempotency_key = 'b'");
    h.discord.fate = 'lost';
    await h.say('a', '같은 알림');
    await h.publish();
    const found = h.discord.posts.at(-1)!;
    const claimable = h.lookup.claimable.bind(h.lookup);
    let committed = false;
    h.lookup.claimable = async (tx, ...rest) => {
      const other = open ? h.db : tx;
      await other.query("UPDATE outbox SET external_id = NULL, state = 'sending' WHERE idempotency_key = 'b'");
      let asked = 0;
      const settle = async () => {
        if (asked++ !== after) return;
        await other.query("UPDATE outbox SET external_id = $1, state = 'sent' WHERE idempotency_key = 'b'", [found.id]);
        committed = true;
      };
      await settle();
      return claimable({ query: async <T>(sql: string, p?: unknown[]) => {
        const result = await tx.query<T>(sql, p);
        await settle();
        return result;
      } }, ...rest);
    };
    await h.later();
    assert.equal(committed, true);
    assert.deepEqual((await h.outbox()).map(row => [row.key, row.state, row.external_id]).sort(), [['a', 'unknown', null], ['b', 'sent', found.id]], String(after));
    assert.deepEqual(h.seen('sent_lookup_filled'), []);
  }
});
}

test('확정 직전에 nonce 기록이 바뀌면 확정하지 않는다: 찾은 뒤 같은 nonce의 다른 글이 왔다', async () => {
  for (const by of ['nonce', 'author'] as const) {
    const h = await setup();
    h.discord.bare = true;
    h.discord.events = by === 'nonce' ? 'before' : 'never';
    h.discord.fate = 'lost';
    const job = await h.offer(await h.ask(), '답이에요');
    await h.send();
    h.discord.fate = 'lost';
    await h.say('plain', '알림이에요');
    await h.publish();
    const find = h.lookup.find.bind(h.lookup);
    h.lookup.find = async post => {
      const found = await find(post);
      const own = h.discord.posts.find(row => row.nonce === post.nonce)!;
      if (found) await h.discord.emit({ ...own, id: String(BigInt(own.id) + 5n) });
      return found;
    };
    await h.later();
    assert.deepEqual([(await h.pages(job))[0]!, (await h.outbox())[0]!].map(row => [row.state, row.external_id]), Array(2).fill(['unknown', null]), by);
    assert.deepEqual(h.seen('sent_lookup_filled'), []);
    const reason = by === 'nonce' ? 'two_messages' : 'other_message';
    assert.deepEqual(h.seen('sent_lookup_undecided'), [{ kind: 'outbox_plain', reason }, { kind: 'reply_first', reason }]);
  }
});

// 기한이 지난 답을 발송 루프와 정리 박자가 함께 마지막으로 찾는다. GET은 둘이 모일 때까지 붙잡는다.
for (const [where, open, off] of [['PGlite', undefined, false], ['실제 PostgreSQL', postgres, skip]] as const) {
test(`기한 직전에 결과를 모르게 된 쪽을 두 루프가 함께 찾아도 한 번만 확정하고 한 번만 센다(${where})`, { skip: off }, async () => {
  for (const by of ['ref', 'author'] as const) {
    let contended = false;
    let first = true;
    const real = await open?.();
    // 먼저 쪽을 바꾼 트랜잭션은 다른 연결이 그 행의 잠금을 기다릴 때까지 커밋하지 않는다.
    const db: Database | undefined = real && { query: (sql, p) => real.query(sql, p), transaction: (fn, deadline) => real.transaction(tx => fn({ transaction: tx.transaction,
      query: async <T>(sql: string, p?: unknown[]) => {
        const result = await tx.query<T>(sql, p);
        if (first && sql.startsWith("UPDATE front_reply_pages SET state = 'sent', external_id = $3 WHERE")) {
          first = false;
          for (let i = 0; i < 40 && !contended; i++) {
            contended = (await real.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows.length > 0;
            await new Promise(resolve => setTimeout(resolve, 10));
          }
        }
        return result;
      } }), deadline) };
    const h = await setup({ db });
    h.discord.bare = by === 'author';
    h.discord.events = by === 'author' ? 'never' : 'before';
    const job = await h.offer(await h.ask(), '답이에요');
    const deadline = Number((await h.db.query<{ at: string }>('SELECT deadline_at::text AS at FROM front_output_jobs')).rows[0]!.at);
    h.f.advance(deadline - h.f.now() - 10_000);
    h.discord.fate = 'lost';
    await h.send();
    assert.equal((await h.pages(job))[0]!.state, 'unknown');
    h.f.advance(2 * MIN);
    let waiting: (() => void)[] = [];
    h.discord.holdGet = () => new Promise(resolve => {
      waiting.push(resolve);
      if (waiting.length === 2) { for (const go of waiting) go(); waiting = []; }
    });
    h.discord.take();
    await Promise.all([h.bot.sender.step(), h.bot.sender.sweep()]);
    h.discord.holdGet = undefined;
    assert.deepEqual(h.discord.gets(), by === 'ref' ? ['ref', 'ref'] : ['ref', 'ref', 'new', 'new'], '둘 다 찾았다');
    if (real) assert.equal(contended, true, '두 트랜잭션이 같은 쪽에서 겹쳤다');
    h.f.advance(SENT_LOOKUP.waitMs);
    await h.lookup.step();
    assert.deepEqual([(await h.pages(job))[0]!.state, (await h.pages(job))[0]!.external_id], ['sent', h.discord.posts[0]!.id]);
    assert.match(h.bot.sender.metrics(), /^homelab_bot_olive_reply_reconciled_total 1$/m);
    assert.deepEqual(h.seen('sent_lookup_post'), by === 'ref' ? [same('reply_first', 'ref')] : []);
    assert.deepEqual(h.seen('sent_lookup_filled'), by === 'ref' ? [] : [{ kind: 'reply_first', by: 'author' }]);
  }
});
}

test('발송함 글을 ref로 찾는 사이 다른 대조가 이미 확정하고 셌으면 다시 세지 않는다', async () => {
  const h = await setup();
  h.discord.fate = 'lost';
  await h.say('plain', '알림이에요');
  await h.publish();
  const held: (() => void)[] = [];
  h.discord.holdGet = () => new Promise(resolve => { held.push(resolve); });
  const [one, two] = [h.bot.publisher.reconcile(), h.bot.publisher.reconcile()];
  await waitFor(() => held.length === 2);
  h.discord.holdGet = undefined;
  held[0]!();
  await Promise.race([one, two]);
  for (const late of [held[1]!, () => {}]) {
    h.f.advance(SENT_LOOKUP.waitMs);
    await h.lookup.step();
    late();
    await Promise.all(late === held[1] ? [one, two] : []);
  }
  h.f.advance(SENT_LOOKUP.waitMs);
  await h.lookup.step();
  assert.deepEqual(h.seen('sent_lookup_post'), [same('outbox_plain', 'ref')]);
});

test('다른 행의 표식이 달린 글은 본문이 표식까지 같아도 가져가지 않는다: 나가지 않은 답이 접수 글로 확정되지 않는다', async () => {
  for (const form of ['tail', 'old', 'json'] as const) {
    const h = await setup();
    h.discord.events = 'never';
    const id = await h.ask();
    h.discord.fate = 'lost';
    await h.say('ack', form === 'json' ? '{ "a": 1 }' : '부탁을 받았어요.', { replyTo: id });
    await h.publish();
    const ack = h.discord.posts[0]!;
    if (form === 'old') ack.content = ack.content.replace(/\n-# ref:([0-9a-f]{24})$/, '\n\n[ref:$1]');
    h.f.advance(3_000);
    h.discord.fate = 'never';
    const job = await h.offer(id, ack.content);
    await h.send();
    h.restart();
    h.f.advance(90_000);
    // 두 루프는 따로 돈다. 접수의 ID가 아직 비어 있을 때 답을 먼저 찾는다.
    await h.bot.sender.sweep();
    await h.bot.publisher.reconcile();
    await h.later();
    assert.deepEqual((await h.outbox()).map(row => [row.state, row.external_id]), [['sent', ack.id]], form);
    assert.deepEqual((await h.pages(job)).map(row => [row.state, row.external_id]), [['unknown', null]], form);
    assert.equal(h.discord.take().filter(call => call.method === 'POST').length, 2, '접수와 답을 한 번씩 보낸 뒤로 더 보내지 않는다');
  }
});

test('비슷한 남의 글은 가져가지 않는다: 자기 글이 올라가지 않았으면 모름이다', async () => {
  const text = '네, 됐어요.';
  const decoys: [string, (h: Harness, asked: string) => Posted][] = [
    ['다른 사람', (h, id) => h.discord.put(OTHER, text, { message_reference: { type: 0, message_id: id } })],
    ['webhook', (h, id) => h.discord.put(BOT, text, { webhook_id: '5', message_reference: { type: 0, message_id: id } })],
    ['고친 글', (h, id) => h.discord.put(BOT, text, { edited_timestamp: '2027-01-15T08:00:00Z', message_reference: { type: 0, message_id: id } })],
    ['다른 말에 단 답장', h => h.discord.put(BOT, text, { message_reference: { type: 0, message_id: '1' } })],
    ['전달한 글', (h, id) => h.discord.put(BOT, text, { type: 0, message_reference: { type: 1, message_id: id }, message_snapshots: [{}] })],
    ['글자가 다름', (h, id) => h.discord.put(BOT, text + '!', { message_reference: { type: 0, message_id: id } })],
    ['다른 표식이 달림', (h, id) => h.discord.put(BOT, text + '\n-# ref:' + '0'.repeat(24), { message_reference: { type: 0, message_id: id } })],
    ['범위보다 앞', (h, id) => h.discord.put(BOT, text, { message_reference: { type: 0, message_id: id } }, h.f.now() - 2 * MIN)],
    ['범위보다 뒤', (h, id) => h.discord.put(BOT, text, { message_reference: { type: 0, message_id: id } }, h.f.now() + 2 * MIN)],
    ['다른 채널', (h, id) => h.discord.put(BOT, text, { channel_id: 'fixture-notifications', message_reference: { type: 0, message_id: id } })],
  ];
  const h = await setup();
  h.discord.events = 'never';
  for (const [name, decoy] of decoys) {
    h.f.advance(20 * MIN);
    const id = await h.ask();
    h.discord.fate = 'never';
    const job = await h.offer(id, text);
    await h.send();
    decoy(h, id);
    await h.later(3 * MIN);
    assert.deepEqual([(await h.pages(job))[0]!.state, h.seen('sent_lookup_undecided').at(-1)!.reason], ['unknown', 'none'], name);
    // 다음 경우의 쌍둥이가 되지 않게 글을 하나씩 다르게 두는 대신 이 행의 범위를 앞으로 민다.
    await h.db.query('UPDATE front_reply_pages SET available_at = 0, reconcile_after = 9000000000000 WHERE job_id = $1', [job]);
    h.discord.posts.splice(0);
  }
});

test('원래 말이 지워진 답: 올라가기 전에 지워져 답장 칸이 없는 글은 가져가고, 답장이 아닌 발송함 글에 답장 글은 가져가지 않는다', async () => {
  const h = await setup();
  h.discord.bare = true;
  h.discord.events = 'never';
  const id = await h.ask();
  h.discord.gone.add(id);
  h.discord.fate = 'lost';
  const job = await h.offer(id, '답이에요');
  await h.send();
  h.discord.fate = 'never';
  await h.say('plain', '알림이에요');
  await h.publish();
  h.discord.put(BOT, '알림이에요', { message_reference: { type: 0, message_id: '1' } });
  await h.later();
  assert.equal(h.discord.posts[0]!.message_reference, undefined);
  assert.equal((await h.pages(job))[0]!.external_id, h.discord.posts[0]!.id);
  assert.equal((await h.outbox())[0]!.state, 'unknown');
});

test('여러 쪽 답: 뒤 쪽은 앞 쪽의 글 뒤에서 찾고, 줄바꿈으로 끝난 쪽도 다듬은 글로 견준다', async () => {
  const h = await setup();
  h.discord.bare = true;
  h.discord.events = 'never';
  const id = await h.ask();
  const job = await h.offer(id, '가'.repeat(1700) + '\n\n' + '나'.repeat(1700) + '\n');
  // 첫 쪽이 올라간 뒤 둘째 쪽의 응답을 잃는다. 첫 쪽보다 먼저 올라간 같은 글은 범위 밖이다.
  h.discord.hold = async () => {
    h.discord.hold = undefined;
    h.discord.fate = 'lost';
    h.discord.posts.unshift({ ...h.discord.posts[0]!, id: String(BigInt(h.discord.posts[0]!.id) - 1n), nonce: '0', content: '나'.repeat(1700), message_reference: undefined });
  };
  await h.send();
  assert.deepEqual((await h.pages(job)).map(page => page.state), ['sent', 'unknown']);
  await h.later();
  const pages = await h.pages(job);
  assert.deepEqual(pages.map(page => page.state), ['sent', 'sent']);
  assert.deepEqual(pages.map(page => page.external_id), h.discord.posts.slice(1).map(row => row.id));
  assert.deepEqual(h.seen('sent_lookup_filled'), [{ kind: 'reply_next', by: 'author' }]);
});

test('끝 공백: 켜든 끄든 떼지 않고 쪽을 적는다. 끝 공백을 뗀 쪽으로 적힌 답은 켜든 끄든 그 꼴로 이어 보낸다', async () => {
  const text = '답이에요\n\n';
  for (const lookup of [false, true]) {
    const h = await setup({ lookup });
    h.discord.fate = 'rate';
    const job = await h.offer(await h.ask(), text);
    await h.send();
    const full = h.discord.take()[0]!.body!;
    assert.equal((JSON.parse(full) as { content: string }).content.split('\n-# ref:')[0], text);
    const digest = async () => (await h.db.query<{ page_digest: string }>('SELECT page_digest FROM front_reply_pages')).rows[0]!.page_digest;
    assert.equal(await digest(), sha256(text), '앞 이미지가 견주는 값');
    // 끝 공백을 떼는 판이 쪽을 적고 429를 받은 행과 같다. 트리거는 적은 digest를 바꾸지 않으므로 잠시 끈다.
    const trimmed = full.replace('\\n\\n\\n-# ref:', '\\n-# ref:');
    assert.notEqual(trimmed, full);
    await h.db.query('ALTER TABLE front_reply_pages DISABLE TRIGGER front_reply_pages_guard');
    await h.db.query('UPDATE front_reply_pages SET page_digest = $2, sent_digest = $3 WHERE job_id = $1', [job, sha256(text.trimEnd()), sha256(trimmed)]);
    await h.db.query('ALTER TABLE front_reply_pages ENABLE TRIGGER front_reply_pages_guard');
    h.f.advance(5_000);
    await h.send();
    assert.deepEqual(h.discord.take().map(call => call.body), [trimmed]);
    assert.equal((await h.pages(job))[0]!.state, 'sent');
  }
  // 공백뿐인 쪽은 Discord가 앞을 다듬어 ref 줄만 남는다.
  const blank = await setup();
  blank.discord.events = 'never';
  await blank.offer(await blank.ask(), ' \n ');
  await blank.send();
  assert.match(blank.discord.posts[0]!.content, /^-# ref:/);
  blank.f.advance(SENT_LOOKUP.waitMs);
  await blank.lookup.step();
  assert.deepEqual(blank.seen('sent_lookup_post'), [missing('reply_first', 'timeout', 'same')]);
});

test('429로 미룬 쪽: ref 없는 본문의 digest가 적혀 있으면 그 본문으로 잇는다. 그 밖에는 켜든 끄든 ref 없는 글이 나가지 않는다', async () => {
  for (const lookup of [false, true]) {
    for (const recorded of ['bare', 'other'] as const) {
      const h = await setup({ lookup });
      h.discord.fate = 'rate';
      const job = await h.offer(await h.ask(), '답이에요');
      await h.send();
      const marked = h.discord.take()[0]!.body!;
      const bare = marked.replace(/\\n-# ref:[0-9a-f]{24}/, '');
      assert.notEqual(bare, marked);
      // ref 줄을 달지 않는 판이 429를 받고 남긴 행과 같다. 트리거는 한 번 적은 digest를 바꾸지 않으므로 잠시 끈다.
      await h.db.query('ALTER TABLE front_reply_pages DISABLE TRIGGER front_reply_pages_guard');
      await h.db.query('UPDATE front_reply_pages SET sent_digest = $2 WHERE job_id = $1', [job, sha256(recorded === 'bare' ? bare : bare + ' ')]);
      await h.db.query('ALTER TABLE front_reply_pages ENABLE TRIGGER front_reply_pages_guard');
      h.f.advance(5_000);
      await h.send();
      assert.deepEqual(h.discord.take().map(call => call.body), recorded === 'bare' ? [bare] : [], recorded);
    }
  }
});

// ---- 상한과 실패

test('범위를 다 보지 못하면 하나를 찾았어도 모름이고, 조회는 한 번의 찾기에 열 쪽, 10분에 서른 번을 넘지 않는다', async () => {
  const h = await setup();
  h.discord.bare = true;
  h.discord.events = 'never';
  h.discord.fate = 'lost';
  await h.say('a', '알림이에요');
  await h.publish();
  for (let i = 0; i < 1_100; i++) h.discord.put(OTHER, '말');
  h.discord.take();
  const spent = [];
  for (let i = 0; i < 5; i++) { h.f.advance(MIN + 5_000); await h.reconcile(); spent.push(h.discord.gets().filter(kind => kind === 'new').length); }
  assert.deepEqual(spent, [10, 10, 10, 0, 0]);
  assert.deepEqual(h.seen('sent_lookup_undecided').map(row => row!.reason), ['incomplete', 'incomplete', 'incomplete', 'budget', 'budget']);
  assert.equal((await h.outbox())[0]!.state, 'unknown');
  assert.match(h.lookup.metrics(), /^homelab_bot_sent_lookup_requests_total 30$/m);
});

test('새 찾기의 GET이 429면 채널을 쉬고 나중에 다시 한다. 견주는 글은 미루고, 결과 모름 글은 모름으로 둔다', async () => {
  const h = await setup();
  h.discord.events = 'never';
  await h.say('a', '알림이에요');
  await h.publish();
  h.f.advance(SENT_LOOKUP.waitMs);
  h.discord.rateGet = true;
  await h.lookup.step();
  assert.ok(await h.f.store.discordPauseUntil(CHAT.channel) > h.f.now());
  assert.deepEqual(h.seen('sent_lookup_post'), []);
  h.f.advance(SENT_LOOKUP.waitMs);
  await h.lookup.step();
  assert.deepEqual(h.seen('sent_lookup_post'), [missing('outbox_plain', 'timeout', 'same')]);
});

test('견주는 글의 확인이 쌍둥이나 조회 실패에 막히면 다시 보고, 5분이 지나도 그대로면 그 결과를 적는다', async () => {
  for (const [block, stuck] of [['rival', 'rival'], ['broken', 'failed']] as const) {
    for (const clears of [true, false]) {
      const h = await setup();
      h.discord.events = 'never';
      await h.say('b', '같은 알림');
      await h.publish();
      const twin = async (state: string, id: string | null) => { await h.db.query("UPDATE outbox SET state = $1, external_id = $2 WHERE idempotency_key = 'b'", [state, id]); };
      const id = h.discord.posts[0]!.id;
      h.restart();
      await h.say('a', '같은 알림');
      await h.publish();
      if (block === 'rival') await twin('sending', null); else h.discord.brokenGets = true;
      h.f.advance(SENT_LOOKUP.waitMs);
      await h.lookup.step();
      assert.deepEqual(h.seen('sent_lookup_post'), [], block);
      if (clears) { await twin('sent', id); h.discord.brokenGets = false; }
      h.f.advance(SENT_LOOKUP.retryMs);
      await h.lookup.step();
      assert.deepEqual(h.seen('sent_lookup_post'), [missing('outbox_plain', 'timeout', clears ? 'same' : stuck)], block + clears);
      await opened.pop()!.close();
    }
  }
});

test('nonce 기록의 상한: 수를 넘기면 오래된 것부터, 한 시간이 지나면 버리고, 기다리던 글은 버린 까닭을 적는다. 남의 nonce는 쌓지 않는다', async () => {
  const h = await setup();
  h.discord.events = 'never';
  await h.say('a', '알림이에요');
  await h.publish();
  for (const nonce of ['x', 7, null, 'A'.repeat(24)]) h.lookup.seen({ id: '5', channel: CHAT.channel, nonce });
  for (let i = 0; i < SENT_LOOKUP.entries - 1; i++) h.lookup.seen({ id: '5', channel: CHAT.channel, nonce: i.toString(16).padStart(24, '0') });
  assert.deepEqual(h.seen('sent_lookup_post'), []);
  h.lookup.seen({ id: '5', channel: CHAT.channel, nonce: 'f'.repeat(24) });
  assert.deepEqual(h.seen('sent_lookup_post'), [missing('outbox_plain', 'evicted', 'unchecked')]);
  // 한 시간이 지난 nonce로는 확정하지 않는다.
  h.discord.bare = true;
  h.discord.events = 'before';
  h.discord.fate = 'lost';
  await h.say('b', '다른 알림');
  await h.publish();
  h.f.advance(SENT_LOOKUP.keepMs);
  await h.lookup.step();
  await h.reconcile();
  assert.deepEqual(h.seen('sent_lookup_filled'), [{ kind: 'outbox_plain', by: 'author' }]);
});

test('자기 글의 이벤트만 읽는다: webhook 글과 남의 글의 nonce는 무시하고, 정수 nonce를 단 사람의 글도 전처럼 받는다', async () => {
  const h = await setup();
  h.discord.bare = true;
  h.discord.events = 'never';
  h.discord.fate = 'never';
  await h.say('a', '알림이에요');
  await h.publish();
  const nonce = sha256('a').slice(0, 24);
  const at = String(BigInt(h.f.now() - EPOCH) << 22n);
  const base = { id: at, channel_id: CHAT.channel, content: '알림이에요', type: 0, nonce };
  await h.discord.emit({ ...base, author: { id: OTHER, bot: true } });
  await h.discord.emit({ ...base, author: { id: BOT, bot: true }, webhook_id: '5' });
  await h.later();
  assert.equal((await h.outbox())[0]!.state, 'unknown');
  assert.deepEqual(h.intake, []);
});

// ---- ref 줄을 달지 않는 봇(FRONT_POST_REF=off)

const markerOf = (key: string) => sha256(key).slice(0, 24);
const contentsOf = (calls: { method: string; body?: string }[]) => calls.filter(call => call.method === 'POST').map(call => (JSON.parse(call.body!) as { content: string }).content);
const refusals = async (h: Harness) => (await h.db.query<{ refusal: string | null }>('SELECT refusal FROM front_output_jobs ORDER BY received_at, job_id')).rows.map(row => row.refusal);

test('ref를 끈 봇: 답의 모든 쪽과 발송함 글에 ref가 없고 그 밖의 바이트는 그대로다. 다시 직렬화해도 같은 JSON 글은 저장한 글자 그대로 나가고, 모두 작성자, 답장, digest로 가려진다', async () => {
  const h = await setup({ withoutRef: true });
  h.discord.events = 'never';
  const id = await h.ask();
  const job = await h.offer(id, '가'.repeat(1700) + '\n\n' + '나'.repeat(300));
  await h.send();
  const button = { id: 'list', label: '목록', style: 'primary' };
  for (const [key, content, extra] of [['plain', '알림이에요\n', {}], ['call', '확인해 주세요', { ownerCall: true }], ['reply', '{"a":1}', { replyTo: id }],
    ['long', '다'.repeat(1700) + '\n' + '라'.repeat(300), { buttons: [button] }]] as const) {
    await h.say(key, content, extra);
    await h.publish();
  }
  const post = (content: string, nonce: string, more: string) =>
    ({ method: 'POST', path: '/channels/fixture-chat/messages', body: '{"content":' + JSON.stringify(content) + ',"nonce":"' + nonce + '","enforce_nonce":true,' + more + '}' });
  const quoted = ',"message_reference":{"message_id":"' + id + '","fail_if_not_exists":false}';
  assert.deepEqual(h.discord.take(), [
    post('가'.repeat(1700) + '\n\n', markerOf('olive-reply:' + job + ':0'), '"allowed_mentions":{"parse":[],"replied_user":false}' + quoted),
    post('나'.repeat(300), markerOf('olive-reply:' + job + ':1'), '"allowed_mentions":{"parse":[]}'),
    post('알림이에요\n', markerOf('plain'), '"allowed_mentions":{"parse":[]}'),
    post('<@' + OWNER + '> 확인해 주세요', markerOf('call'), '"allowed_mentions":{"parse":[],"users":["' + OWNER + '"]}'),
    post('{"a":1}', markerOf('reply'), '"allowed_mentions":{"parse":[],"replied_user":false}' + quoted),
    post('다'.repeat(1700) + '\n', markerOf('long'), '"allowed_mentions":{"parse":[]}'),
    post('라'.repeat(300), markerOf('long:page:2'), '"allowed_mentions":{"parse":[]},"components":[{"type":1,"components":[{"type":2,"style":1,"label":"목록","custom_id":"list"}]}]'),
  ]);
  h.f.advance(SENT_LOOKUP.waitMs);
  await h.lookup.step();
  h.f.advance(SENT_LOOKUP.waitMs);
  await h.lookup.step();
  assert.deepEqual(h.seen('sent_lookup_post').map(row => row!.author), Array(7).fill('same'));
});

test('ref를 끈 봇의 끝 공백과 공백뿐인 답: 쪽은 ref를 단 봇과 같게 나눠 적고, 공백뿐인 쪽만 ref를 단 봇과 같은 바이트로 나간다. 시작 알림 뒤의 공백뿐인 답도 조용히 끝나지 않는다', async () => {
  for (const [text, contents] of [['답이에요\n\n', ['답이에요\n\n']], ['가'.repeat(1799) + '\n\n', ['가'.repeat(1799) + '\n', null]], [' \n ', [null]]] as const) {
    const runs = [];
    for (const withoutRef of [false, true]) {
      const h = await setup({ withoutRef });
      const id = await h.ask();
      await h.offer(id, '조사를 시작했어요.');
      await h.send();
      h.discord.take();
      const job = await h.offer(id, text);
      await h.send();
      assert.deepEqual([(await h.pages(job)).every(row => row.state === 'sent'), await refusals(h)], [true, [null, null]]);
      await h.publish();
      const digests = (await h.db.query('SELECT page_digest FROM front_reply_pages WHERE job_id = $1 ORDER BY page_index', [job])).rows;
      runs.push({ digests, contents: contentsOf(h.discord.take()).map(content => content.replaceAll(markerOf('olive-reply:' + job + ':0'), 'M0').replaceAll(markerOf('olive-reply:' + job + ':1'), 'M1')) });
    }
    const [marked, bare] = runs;
    assert.deepEqual(bare!.digests, marked!.digests);
    assert.deepEqual(bare!.contents, contents.map((content, i) => content ?? marked!.contents[i]));
    assert.ok(marked!.contents.every((content, i) => content.endsWith('\n-# ref:M' + i)));
  }
});

test('남의 ref를 옮긴 쪽: ref를 끈 봇도 자기 ref를 달아, 옛 행이 그 글을 가져가지 않고 새 글은 확정되어 뒤 쪽까지 나간다', async () => {
  const quotes: [string, (ref: string) => string][] = [['지금 꼬리', ref => '인용\n원문\n-# ref:' + ref], ['옛 꼬리', ref => '인용 [ref:' + ref + ']'], ['JSON 포장', ref => ' {"ref":"' + ref + '","data":{"a":1}}']];
  for (const kind of ['답', '발송함 글'] as const) for (const [shape, quote] of quotes) {
    const name = kind + ' ' + shape;
    const h = await setup();
    h.discord.events = 'never';
    h.discord.fate = 'lost';
    const old = kind === '답' ? await h.offer(await h.ask(), '원문') : '';
    if (kind === '답') await h.send(); else { await h.say('old', '원문'); await h.publish(); }
    h.restart(true, true);
    h.discord.events = 'before';
    h.discord.fate = 'lost';
    h.f.advance(1_000);
    const ref = markerOf(kind === '답' ? 'olive-reply:' + old + ':0' : 'old');
    const text = quote(ref) + '\n' + '나'.repeat(1800);
    const job = kind === '답' ? await h.offer(await h.ask(), text) : '';
    if (kind === '답') await h.send(); else { await h.say('new', text); await h.publish(); }
    const [a, b] = h.discord.posts;
    for (let i = 0; i < 2; i++) await h.later();
    if (kind === '답') await h.send(); else await h.publish();
    const rows = kind === '답' ? [...await h.pages(old), ...await h.pages(job)] : await h.outbox();
    assert.deepEqual(rows.map(row => [row.state, row.external_id]), [a, b, h.discord.posts[2]].map(row => ['sent', row?.id]), name);
    assert.equal(h.discord.posts[2]!.content, '나'.repeat(1800), name);
    assert.ok(b!.content.endsWith('\n-# ref:' + markerOf(kind === '답' ? 'olive-reply:' + job + ':0' : 'new')) || (JSON.parse(b!.content) as { ref: string }).ref === markerOf('new'), name);
    await opened.pop()!.close();
  }
});

test('ref 없이 보낸 글은 받은 nonce부터 본다: 채널을 읽는 GET이 거듭 실패하거나 429여도 확정하고 뒤 쪽을 보낸다', async () => {
  for (const block of ['503', '429'] as const) {
    const h = await setup();
    // ref를 달고 나가 결과를 모르는 앞 글. GET을 먼저 써서 429를 받는다.
    h.discord.events = 'never';
    h.discord.fate = 'never';
    await h.offer(await h.ask(), '앞 답이에요');
    await h.send();
    h.discord.fate = 'never';
    await h.say('old', '앞 알림이에요');
    await h.publish();
    h.restart(true, true);
    h.discord.events = 'before';
    h.f.advance(1_000);
    h.discord.fate = 'lost';
    const job = await h.offer(await h.ask(), '가'.repeat(1700) + '\n' + '나'.repeat(300));
    await h.send();
    h.discord.fate = 'lost';
    await h.say('new', '새 알림이에요');
    await h.publish();
    if (block === '503') h.discord.brokenGets = true;
    for (let i = 0; i < 4; i++) { if (block === '429') h.discord.rateGet = true; h.f.advance(1_000); await h.reconcile(); }
    h.f.advance(5_000);
    await h.send();
    assert.deepEqual((await h.pages(job)).map(row => [row.state, row.external_id]), [['sent', h.discord.posts[0]!.id], ['sent', h.discord.posts[2]?.id]], block);
    assert.deepEqual((await h.outbox()).filter(row => row.key === 'new').map(row => [row.state, row.external_id]), [['sent', h.discord.posts[1]!.id]], block);
    assert.deepEqual(ordered(h.seen('sent_lookup_filled')), ordered([{ kind: 'reply_first', by: 'nonce' }, { kind: 'outbox_plain', by: 'nonce' }]), block);
    await opened.pop()!.close();
  }
});

test('nonce부터 볼지는 지금 설정이 아니라 보낸 바이트가 정한다: 설정을 바꾼 뒤 429로 미룬 쪽을 다시 보내 응답을 잃은 때', async () => {
  for (const bareFirst of [true, false]) {
    const h = await setup({ withoutRef: bareFirst });
    h.discord.fate = 'rate';
    const job = await h.offer(await h.ask(), '답이에요');
    await h.send();
    h.restart(true, !bareFirst);
    h.f.advance(5_000);
    h.discord.fate = 'lost';
    await h.send();
    h.discord.take();
    await h.reconcile();
    assert.deepEqual([(await h.pages(job)).map(row => [row.state, row.external_id]), h.discord.gets()], [[['sent', h.discord.posts[0]!.id]], bareFirst ? [] : ['ref']]);
  }
});

test('nonce가 짚은 글이 다른 행에 이미 적혔으면 ref 없이 보낸 글도 확정하지 않는다', async () => {
  const h = await setup({ withoutRef: true });
  await h.say('other', '다른 알림');
  await h.publish();
  h.discord.fate = 'lost';
  const job = await h.offer(await h.ask(), '답이에요');
  await h.send();
  h.discord.fate = 'lost';
  await h.say('new', '새 알림이에요');
  await h.publish();
  const [, answer, notice] = h.discord.posts;
  await h.db.query("UPDATE outbox SET external_id = $1 WHERE idempotency_key = 'other'", [answer!.id]);
  await h.reconcile();
  assert.deepEqual((await h.pages(job)).map(row => [row.state, row.external_id]), [['unknown', null]]);
  assert.deepEqual((await h.outbox()).filter(row => row.key === 'new').map(row => row.external_id), [notice!.id]);
});

// 앞 이미지가 적는 digest. 앞 이미지의 식은 바뀌지 않으므로 src의 것을 부르지 않고 여기 적는다.
function digestBefore(text: string): string {
  let value: unknown;
  try { value = JSON.parse(text); } catch { /* JSON이 아닌 글 */ }
  return sha256((value !== null && typeof value === 'object' ? JSON.stringify(value) : text).trim());
}

test('ref를 끈 봇의 JSON 글: 다시 직렬화하면 글자가 달라지는 쪽만 ref를 단 봇과 같은 바이트로 나간다. ref 없는 쪽의 digest는 다듬은 글자 그대로이고 앞 이미지가 재는 값과 같다', async () => {
  const marked = ['{ "a": 1 }', '\u00a0{ "a": 1 }\n', '[1e400]', '[1.0]', '{"a":1,"a":2}', '["\\u0040"]', '{"b":1,"1":2}', '[ ]'];
  const bare = ['답이에요\n', '{"a":1}', '\u00a0{"a":1}\n', '\ufeff[null]', ' [1,2] ', '1e400', ' "글" ', '[1e400', '{답}'];
  for (const kind of ['답', '발송함 글'] as const) {
    const runs = [];
    for (const withoutRef of [false, true]) {
      const h = await setup({ withoutRef });
      const keys: string[] = [];
      for (const [i, text] of [...marked, ...bare].entries()) {
        if (kind === '답') { keys.push('olive-reply:' + await h.offer(await h.ask(), text) + ':0'); await h.send(); }
        else { keys.push('k' + i); await h.say('k' + i, text); await h.publish(); }
        h.f.advance(1);
      }
      const contents = contentsOf(h.discord.take()).map((content, i) => content.replace(markerOf(keys[i]!), 'M'));
      runs.push({ contents, digests: (kind === '답' ? await h.pages() : await h.outbox()).map(row => row.shown_digest) });
    }
    const [on, off] = runs;
    assert.deepEqual(off!.contents, [...on!.contents.slice(0, marked.length), ...bare], kind);
    assert.ok(on!.contents.every(content => content.includes('M')), kind);
    assert.deepEqual(off!.digests.slice(marked.length), bare.map(text => sha256(text.trim())), kind);
    for (const { digests } of runs) assert.deepEqual(digests, [...marked, ...bare].map(digestBefore), kind);
  }
});

test('429로 미룬 JSON 쪽을 앞 이미지가 이어 보내 결과를 잃어도, 같은 입력의 다른 답이 그 글을 가져가지 않고 뒤 쪽까지 나간다', async () => {
  const h = await setup({ withoutRef: true });
  h.discord.events = 'never';
  const id = await h.ask();
  const text = '\u00a0{ "a": 1 }\n';
  h.discord.fate = 'rate';
  const a = await h.offer(id, text + '나'.repeat(1800));
  await h.send();
  // 앞 이미지: 미룬 바이트 그대로 보내고 자기 식으로 잰 digest를 적는다.
  h.restart(true, false);
  h.f.advance(5_000);
  h.discord.fate = 'lost';
  await h.send();
  const [first, again] = h.discord.take().filter(call => call.method === 'POST');
  assert.deepEqual(again, first);
  await h.db.query('UPDATE front_reply_pages SET shown_digest = $2 WHERE job_id = $1 AND page_index = 0', [a, digestBefore(text)]);
  h.restart(true, true);
  h.f.advance(100);
  h.discord.fate = 'never';
  const b = await h.offer(id, '{"a":1}');
  await h.send();
  for (let i = 0; i < 2; i++) await h.later();
  h.f.advance(MIN);
  await h.send();
  assert.deepEqual((await h.pages(b)).map(row => [row.state, row.external_id]), [['unknown', null]]);
  assert.deepEqual((await h.pages(a)).map(row => [row.state, row.external_id]), [['sent', h.discord.posts[0]!.id], ['sent', h.discord.posts[1]?.id]]);
});

test('다시 직렬화하면 같아지는 다른 JSON 두 쪽([1e400]과 [null])이 함께 응답과 nonce를 잃어도 저마다 자기 글을 찾고 뒤 쪽이 나간다', async () => {
  for (const kind of ['답', '발송함 글'] as const) {
    const h = await setup({ withoutRef: true });
    h.discord.events = 'never';
    for (const [key, text] of [['a', '[1e400]\n' + '가'.repeat(1800)], ['b', '[null]\n' + '나'.repeat(1800)]] as const) {
      h.discord.fate = 'lost';
      if (kind === '답') { await h.offer(await h.ask(), text); await h.send(); } else { await h.say(key, text); await h.publish(); }
      h.f.advance(1_000);
    }
    const heads = h.discord.posts.map(row => row.id);
    for (let i = 0; i < 2; i++) await h.later();
    if (kind === '답') await h.send(); else await h.publish();
    const rows = kind === '답' ? await h.pages() : await h.outbox();
    assert.deepEqual(rows.map(row => row.state), Array(4).fill('sent'), kind);
    assert.deepEqual([rows[0]!.external_id, rows[2]!.external_id], heads, kind);
    assert.deepEqual(h.discord.posts.slice(2).map(row => row.content), ['가'.repeat(1800), '나'.repeat(1800)], kind);
  }
});

test('앞 행이 대조마다 429를 받아도 ref를 끈 봇은 이미 받은 nonce가 짚는 뒤 행을 확정하고 뒤 쪽을 보낸다', async () => {
  const tail = '나'.repeat(1800);
  // 둘째 GET만 429인 때(첫 대조는 5초 뒤), 모든 GET이 429인 때, 뒤 행이 ref를 단 JSON 쪽인 때.
  for (const kind of ['답', '발송함 글'] as const) for (const [name, wait, head, refuse] of [
    ['둘째 GET', 5_000, '머리\n', (query: URLSearchParams) => query.has('before') ? 429 : undefined],
    ['모든 GET', 2 * MIN, '머리\n', () => 429],
    ['ref를 단 뒤 행', 2 * MIN, '{ "a": 1 }\n', () => 429]] as [string, number, string, NonNullable<FakeDiscord['refuseGet']>][]) {
    const h = await setup({ withoutRef: true });
    for (let i = 0; i < 110; i++) h.discord.put(OTHER, '남의 글 ' + i);
    h.f.advance(5 * MIN);
    h.discord.events = 'never';
    h.discord.fate = 'lost';
    if (kind === '답') { await h.offer(await h.ask(), '앞 글이에요'); await h.send(); } else { await h.say('a', '앞 글이에요'); await h.publish(); }
    h.f.advance(1_000);
    h.discord.events = 'before';
    h.discord.fate = 'lost';
    const job = kind === '답' ? await h.offer(await h.ask(), head + tail) : '';
    if (kind === '답') await h.send(); else { await h.say('b', head + tail); await h.publish(); }
    const first = h.discord.posts.at(-1)!;
    h.discord.refuseGet = refuse;
    h.f.advance(wait);
    await h.reconcile();
    for (let i = 0; i < 3; i++) { h.f.advance(30_000); await h.reconcile(); }
    h.f.advance(5_000);
    if (kind === '답') await h.send(); else await h.publish();
    const rows = kind === '답' ? await h.pages(job) : (await h.outbox()).filter(row => String(row.key).startsWith('b'));
    assert.deepEqual(rows.map(row => [row.state, row.external_id]), [['sent', first.id], ['sent', h.discord.posts.at(-1)!.id]], kind + ' ' + name);
    assert.equal(h.discord.posts.at(-1)!.content, tail, kind + ' ' + name);
    if (name !== '둘째 GET') assert.equal((kind === '답' ? await h.pages() : await h.outbox())[0]!.state, 'unknown', kind + ' ' + name);
    await opened.pop()!.close();
  }
});

test('ref 없이 보낸 글은 nonce가 오지 않았어도 ref로 찾는 조회를 건너뛴다: 그 조회의 둘째 GET이 늘 503이어도 작성자로 찾고 뒤 쪽을 보낸다', async () => {
  for (const kind of ['답', '발송함 글'] as const) {
    const h = await setup({ withoutRef: true });
    for (let i = 0; i < 110; i++) h.discord.put(OTHER, '남의 글 ' + i);
    h.f.advance(5 * MIN);
    h.discord.events = 'never';
    h.discord.fate = 'lost';
    h.discord.refuseGet = query => query.has('before') ? 503 : undefined;
    const text = '머리\n' + '나'.repeat(1800);
    if (kind === '답') { await h.offer(await h.ask(), text); await h.send(); } else { await h.say('a', text); await h.publish(); }
    for (let i = 0; i < 2; i++) await h.later();
    assert.deepEqual(h.discord.gets(), ['new'], kind);
    if (kind === '답') await h.send(); else await h.publish();
    const rows = kind === '답' ? await h.pages() : await h.outbox();
    assert.deepEqual(rows.map(row => [row.state, row.external_id]), h.discord.posts.slice(110).map(row => ['sent', row.id]), kind);
    assert.equal(rows.length, 2, kind);
  }
});

test('ref를 끈 봇도 공백뿐인 쪽에는 ref를 달아, 그 쪽이 거절되어 뒤 쪽이 사라지지 않는다. 응답을 잃어도 자기 글을 찾는다', async () => {
  const h = await setup({ withoutRef: true });
  const job = await h.offer(await h.ask(), '앞\n' + ' '.repeat(1900) + '\n뒤');
  h.discord.hold = async () => { h.discord.fate = 'lost'; h.discord.hold = undefined; };
  h.discord.events = 'never';
  await h.send();
  assert.deepEqual((await h.pages(job)).map(row => row.state), ['sent', 'unknown', 'pending']);
  await h.later();
  h.f.advance(MIN);
  await h.send();
  assert.deepEqual(h.discord.posts.map(row => row.content), ['앞', '-# ref:' + markerOf('olive-reply:' + job + ':1'), '뒤']);
  assert.deepEqual((await h.pages(job)).map(row => row.external_id), h.discord.posts.map(row => row.id));
  await h.say('long', '가'.repeat(1799) + '\n\n');
  await h.publish();
  assert.deepEqual(h.discord.posts.slice(3).map(row => row.content), ['가'.repeat(1799), '-# ref:' + markerOf('long:page:2')]);
  assert.deepEqual((await h.outbox()).map(row => row.state), ['sent', 'sent']);
});

// 앞 이미지와 스위치를 되돌린 봇은 같은 코드다: 기본값의 봇은 앞 이미지와 같은 바이트를 보내고 같은 꼴을 읽는다.
const SWITCHES = [['ref를 단 봇', true, false], ['찾기까지 끈 봇', false, false], ['ref를 끈 봇', true, true]] as const;
test('한 답을 보내는 사이 ref를 켜거나 꺼도 이어진다: 429로 미룬 쪽은 적힌 바이트 그대로, 아직 보내지 않은 쪽은 지금 설정대로 나간다', async () => {
  const [head, rest] = ['가'.repeat(1700) + '\n', '나'.repeat(300)];
  for (const [before, lookupBefore, bareBefore] of SWITCHES) for (const [after, lookupAfter, bareAfter] of SWITCHES) {
    if (bareBefore === bareAfter) continue;
    const name = before + ' 뒤 ' + after;
    for (const cut of ['rate', 'unsent'] as const) {
      const h = await setup({ lookup: lookupBefore, withoutRef: bareBefore });
      h.discord.hold = async () => {
        h.discord.hold = undefined;
        if (cut === 'rate') h.discord.fate = 'rate';
        else await h.f.store.recordRateLimit(new RateLimited(2_000, false, 'fixture'), CHAT.channel);
      };
      const job = await h.offer(await h.ask(), head + rest + '\n\n');
      await h.send();
      const sent = h.discord.take();
      assert.deepEqual((await h.pages(job)).map(row => row.state), ['sent', 'pending'], name);
      h.restart(lookupAfter, bareAfter);
      h.f.advance(5_000);
      await h.send();
      const resumed = h.discord.take();
      const page = rest + '\n\n';
      const marked = page + '\n-# ref:' + markerOf('olive-reply:' + job + ':1');
      if (cut === 'rate') assert.deepEqual(resumed, [sent[1]], name);
      assert.deepEqual(contentsOf(resumed), [(cut === 'rate' ? bareBefore : bareAfter) ? page : marked], name + ' ' + cut);
      assert.deepEqual([(await h.pages(job)).map(row => row.state), await refusals(h), h.discord.posts.length], [['sent', 'sent'], [null], 2], name + ' ' + cut);
      await opened.pop()!.close();
    }
  }
});

test('ref를 단 봇이 나눈 답의 공백뿐인 마지막 쪽은 ref를 끈 봇이 이어받아도 ref를 달아 보낸다', async () => {
  const h = await setup();
  h.discord.hold = async () => { h.discord.hold = undefined; await h.f.store.recordRateLimit(new RateLimited(2_000, false, 'fixture'), CHAT.channel); };
  const job = await h.offer(await h.ask(), '가'.repeat(1799) + '\n\n');
  await h.send();
  h.restart(true, true);
  h.f.advance(5_000);
  await h.send();
  assert.equal(h.discord.posts.at(-1)!.content, '-# ref:' + markerOf('olive-reply:' + job + ':1'));
  assert.deepEqual([(await h.pages(job)).map(row => row.state), await refusals(h)], [['sent', 'sent'], [null]]);
});

test('ref를 끈 봇도 ref를 달고 나가 응답을 잃은 글을 ref로 찾는다: 글, JSON 글, 답, 옛 꼴 [ref:…]', async () => {
  const h = await setup();
  h.discord.events = 'never';
  const lose = async (key: string, content: string) => { h.discord.fate = 'lost'; await h.say(key, content); await h.publish(); };
  await lose('a', '알림이에요');
  await lose('b', '{ "a": 1 }');
  await lose('c', '옛 글이에요');
  const old = h.discord.posts.at(-1)!;
  old.content = old.content.replace(/\n-# ref:([0-9a-f]{24})$/, '\n\n[ref:$1]');
  h.discord.fate = 'lost';
  const job = await h.offer(await h.ask(), '답이에요');
  await h.send();
  h.restart(true, true);
  h.discord.take();
  await h.later(2_000);
  assert.deepEqual(h.discord.gets(), Array(4).fill('ref'));
  assert.deepEqual([...(await h.outbox()), ...await h.pages(job)].map(row => row.external_id), h.discord.posts.map(row => row.id));
});

test('되돌리기: ref 없이 나가 결과를 모르는 글은 ref를 다시 단 봇이 찾고, 찾기까지 끈 봇은 모름으로 두었다가 기한에 닫는다. 어느 쪽도 다시 보내지 않는다', async () => {
  for (const lookup of [true, false]) {
    const h = await setup({ withoutRef: true });
    h.discord.events = 'never';
    h.discord.fate = 'lost';
    await h.say('plain', '알림이에요');
    await h.publish();
    h.discord.fate = 'lost';
    const job = await h.offer(await h.ask(), '답이에요');
    await h.send();
    h.restart(lookup, false);
    await h.later();
    const rows = async () => [...await h.outbox(), ...await h.pages(job)].map(row => [row.state, row.external_id]);
    if (lookup) assert.deepEqual(await rows(), h.discord.posts.map(row => ['sent', row.id]));
    else {
      assert.deepEqual(await rows(), [['unknown', null], ['unknown', null]]);
      h.f.advance(168 * 60 * MIN);
      await h.reconcile();
      await h.send();
      await h.publish();
      assert.deepEqual([await rows(), await refusals(h)], [[['blocked', null], ['blocked', null]], ['front_reply_unresolved']]);
    }
    assert.equal(contentsOf(h.discord.take()).length, 2);
  }
});

test('되돌리기: ref 없이 429로 미룬 답은 두 스위치를 함께 빼도 같은 바이트로 다시 나간다. 그 응답까지 잃으면 찾기를 켜 둔 봇만 확정하고 뒤 쪽을 보낸다', async () => {
  for (const lookup of [true, false]) {
    const h = await setup({ withoutRef: true });
    h.discord.fate = 'rate';
    const job = await h.offer(await h.ask(), '가'.repeat(1700) + '\n' + '나'.repeat(300));
    await h.send();
    const [first] = h.discord.take();
    h.restart(lookup, false);
    h.f.advance(5_000);
    h.discord.fate = 'lost';
    await h.send();
    assert.deepEqual(h.discord.take(), [first]);
    await h.later();
    h.f.advance(MIN);
    await h.send();
    assert.deepEqual((await h.pages(job)).map(row => row.state), lookup ? ['sent', 'sent'] : ['unknown', 'pending']);
    if (lookup) continue;
    h.f.advance(168 * 60 * MIN);
    await h.reconcile();
    await h.send();
    assert.deepEqual([(await h.pages(job)).map(row => row.state), await refusals(h), h.discord.posts.length], [['blocked', 'blocked'], ['front_reply_unresolved'], 1]);
  }
});

test('글이 같은 둘이 함께 응답과 nonce를 잃으면 ref를 끈 봇은 둘 다 모름으로 두고 다시 보내지 않는다. ref가 있거나 nonce가 오면 저마다 자기 글을 찾는다', async () => {
  for (const kind of ['답', '발송함 글'] as const) for (const [withoutRef, events] of [[true, 'never'], [true, 'before'], [false, 'never']] as const) {
    const h = await setup({ withoutRef });
    h.discord.events = events;
    for (const key of ['a', 'b']) {
      h.discord.fate = 'lost';
      if (kind === '답') { await h.offer(await h.ask(), '네, 됐어요.'); await h.send(); }
      else { await h.say(key, '네, 됐어요.'); await h.publish(); }
      h.f.advance(1_000);
    }
    await h.later();
    const rows = async () => (kind === '답' ? await h.pages() : await h.outbox()).map(row => [row.state, row.external_id]);
    const name = [kind, withoutRef, events].join(' ');
    if (withoutRef && events === 'never') {
      assert.deepEqual(await rows(), [['unknown', null], ['unknown', null]], name);
      assert.deepEqual(h.seen('sent_lookup_undecided').map(row => row!.reason), ['rival', 'rival'], name);
      h.f.advance(168 * 60 * MIN);
      await h.reconcile();
      await h.send();
      await h.publish();
      assert.deepEqual(await rows(), [['blocked', null], ['blocked', null]], name);
    } else assert.deepEqual(await rows(), h.discord.posts.map(row => ['sent', row.id]), name);
    assert.equal(contentsOf(h.discord.take()).length, 2, name);
    await opened.pop()!.close();
  }
});

// ---- 스위치와 이관

const BASE_ENV = { DATABASE_URL: 'postgresql://u:p@db/x', DISCORD_BOT_TOKEN: 't', GRAFANA_READER_TOKEN: 't', HEALTHCHECKS_PING_URL: 'https://hc.example/x',
  GITHUB_REVIEW_WEBHOOK_SECRET: 'fixture-webhook-secret', WORKER_URL: 'http://worker:8080/', GRAFANA_URL: 'http://grafana/', KUBERNETES_API_URL: 'https://k8s/',
  WORKER_CONTROL_PRIVATE_KEY: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  RUNTIME_POLICIES: JSON.stringify({ revision: 'r1', owner: '100000000000000001', guild: '100000000000000002', conversationChannel: '100000000000000003',
    notificationChannel: '100000000000000004', dmEnabled: false, services: ['homelab-bot'] }) };
const LINK_ENV = { OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm', OLIVE_LINK_SUPERVISOR_HOST: 'supervisor.olive-system.svc', OLIVE_LINK_SUPERVISOR_PORT: '8443',
  OLIVE_LINK_SUPERVISOR_NAMESPACE: 'olive-system', OLIVE_LINK_SUPERVISOR_DNS_NAME: 'supervisor.olive-system.svc', OLIVE_LINK_FRONT_DOOR_NAMESPACE: 'homelab-bot',
  OLIVE_LINK_POLICY_REVISION: 'policy-7', OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt', OLIVE_LINK_TLS_KEY_FILE: '/t/key',
  OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' };

test('스위치: 기본은 꺼짐이고 링크가 꺼지면 읽지 않으며, on과 off가 아니면 기동을 거절한다', () => {
  const load = (env: Record<string, string>) => loadPublisherConfig({ ...BASE_ENV, ...LINK_ENV, ...env }, Date.now());
  assert.equal('frontSentLookup' in load({}), false);
  assert.equal('frontSentLookup' in load({ FRONT_SENT_LOOKUP: 'off' }), false);
  assert.equal(load({ FRONT_SENT_LOOKUP: 'on' }).frontSentLookup, true);
  assert.equal('frontSentLookup' in loadPublisherConfig({ ...BASE_ENV, FRONT_SENT_LOOKUP: 'on' }, Date.now()), false);
  for (const value of ['', 'true', 'ON']) assert.throws(() => load({ FRONT_SENT_LOOKUP: value }), (error: unknown) => error instanceof ConfigError && error.problems.includes('FRONT_SENT_LOOKUP(invalid)'), value);
});

test('스위치 FRONT_POST_REF: 없거나 on이면 ref를 달고, off는 FRONT_SENT_LOOKUP=on일 때만 받는다. 링크가 꺼지면 읽지 않고 그 밖의 값은 기동을 거절한다', () => {
  const load = (env: Record<string, string>) => loadPublisherConfig({ ...BASE_ENV, ...LINK_ENV, ...env }, Date.now());
  const refused = (env: Record<string, string>, problem: string) => assert.throws(() => load(env), (error: unknown) => error instanceof ConfigError && error.problems.includes(problem), JSON.stringify(env));
  for (const env of [{}, { FRONT_POST_REF: 'on' }, { FRONT_SENT_LOOKUP: 'on' }, { FRONT_SENT_LOOKUP: 'on', FRONT_POST_REF: 'on' }] as Record<string, string>[]) assert.equal('frontPostWithoutRef' in load(env), false);
  assert.equal(load({ FRONT_SENT_LOOKUP: 'on', FRONT_POST_REF: 'off' }).frontPostWithoutRef, true);
  for (const lookup of [{}, { FRONT_SENT_LOOKUP: 'off' }] as Record<string, string>[]) refused({ ...lookup, FRONT_POST_REF: 'off' }, 'FRONT_POST_REF(off requires FRONT_SENT_LOOKUP=on)');
  for (const value of ['', 'false', 'OFF']) refused({ FRONT_SENT_LOOKUP: 'on', FRONT_POST_REF: value }, 'FRONT_POST_REF(invalid)');
  assert.equal('frontPostWithoutRef' in loadPublisherConfig({ ...BASE_ENV, FRONT_POST_REF: 'off' }, Date.now()), false);
});

// 진입점을 띄운다. 시계는 앞으로 밀 수 있고, POST마다 ID를 준다. get은 채널의 글 목록 요청에 답한다.
async function entry(on: boolean, get: () => Response, extra: Record<string, string> = {}) {
  const { makePki, FRONT_DOOR_NS } = await import('./olive-link-certs.js');
  const pki = makePki();
  const leaf = pki.frontDoor();
  const files: Record<string, string> = { '/t/ca': pki.ca.pem, '/t/crt': leaf.pem, '/t/key': leaf.keyPem,
    '/v/sign': generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    '/v/sup': generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString() };
  const env = { ...BASE_ENV, ...LINK_ENV, OLIVE_LINK_FRONT_DOOR_NAMESPACE: FRONT_DOOR_NS, FRONT_SENT_LOOKUP: on ? 'on' : 'off', ...extra };
  const { oliveLink, frontSentLookup, frontPostWithoutRef } = loadPublisherConfig(env, Date.now());
  const local = await localDatabase();
  opened.push(local.pg);
  const logs: [string, unknown][] = [];
  const nonces: string[] = [];
  const contents: string[] = [];
  const reads: string[] = [];
  const send: typeof fetch = async (url, init) => {
    const path = String(url).split('https://discord.com/api/v10')[1];
    if (path === undefined) throw new Error('fixture_offline');
    if (init!.method !== 'POST') {
      reads.push(path);
      return path.includes('/messages?') ? get() : Response.json({ id: path.split('/').at(-1), type: 0, guild_id: 'fixture-guild' });
    }
    const body = JSON.parse(init!.body as string) as { nonce: string; content: string };
    nonces.push(body.nonce);
    contents.push(body.content);
    return Response.json({ id: String(9_000_000 + nonces.length) });
  };
  let ahead = 0;
  const live = await bootLive(local.db, publisherConfig({ oliveLink, frontSentLookup, frontPostWithoutRef }), new Trace(), { discord: undefined, send, now: () => Date.now() + ahead,
    log: (event, fields) => { if (event.includes('sent_lookup') || event.includes('post_ref')) logs.push([event, fields]); },
    oliveLink: { periods: { reconnectMinMs: 60_000, materialReloadMs: 60_000 }, connect: () => { throw new Error('no supervisor in this test'); }, readFile: path => files[path]! } });
  let seq = 1;
  const receive = (message: Record<string, unknown>) => live.gw.dispatch(live.gw.latest, ++seq, 'MESSAGE_CREATE', { type: 0, guild_id: 'fixture-guild', ...message });
  return { live, logs, nonces, contents, receive, advance: (ms: number) => { ahead += ms; },
    say: (key: string) => new Store(local.db, Date.now).enqueue({ key, actor: OWNER, scope: CHAT, revision: 'fixture-v1', payload: { kind: 'message', channel: CHAT.channel, content: key, classification: 'safe_summary' } }),
    // 사람의 글이 수신에 닿아 채널을 읽었다. 이벤트는 차례대로 처리되므로 앞에 보낸 이벤트도 끝났다.
    async heard(channel: string): Promise<void> {
      receive({ id: '9100000', channel_id: channel, author: { id: 'someone' }, content: '안녕' });
      await waitFor(() => reads.includes('/channels/' + channel));
    },
    async close(): Promise<void> { await live.close(); await local.pg.close(); opened.splice(opened.indexOf(local.pg), 1); } };
}

test('진입점: 켜면 보낸 글의 nonce가 Gateway로 돌아온 것을 지표와 로그로 세고, 멈출 때 돌아오지 않은 글을 확인해 적는다. 끄면 둘 다 없다', async () => {
  for (const on of [false, true]) {
    const e = await entry(on, () => Response.json([]));
    try {
      await e.say('first');
      await waitFor(() => e.nonces.length === 1);
      e.receive({ id: '9000001', channel_id: CHAT.channel, author: { id: 'fixture-bot', bot: true }, content: 'first', nonce: e.nonces[0] });
      await e.heard('fixture-other');
      e.advance(SENT_LOOKUP.waitMs);
      if (on) await waitFor(() => e.logs.length === 2, 15_000);
      const metrics = (await (await fetch('http://127.0.0.1:' + e.live.publisher.ports.app + '/metrics')).text()).split('\n').filter(line => line.includes('sent_lookup'));
      assert.deepEqual(metrics, on ? ['homelab_bot_sent_lookup_requests_total 1',
        'homelab_bot_sent_lookup_posts_total{kind="outbox_plain",by="response",nonce="same",reason="none",author="none"} 1'] : []);
      await e.say('last');
      await waitFor(() => e.nonces.length === 2);
    } finally { await e.close(); }
    assert.deepEqual(e.logs, on ? [['front_sent_lookup_mode', { mode: 'on' }], ['sent_lookup_post', same('outbox_plain', 'response', 'none')],
      ['sent_lookup_post', missing('outbox_plain', 'restarted', 'none')]] : []);
  }
});

test('진입점: FRONT_POST_REF=off면 기동 기록을 남기고 발송함 글을 ref 없이 보낸다. 없으면 ref를 단다', async () => {
  for (const extra of [{}, { FRONT_POST_REF: 'off' }] as Record<string, string>[]) {
    const e = await entry(true, () => Response.json([]), extra);
    try {
      await e.say('first');
      await waitFor(() => e.contents.length === 1);
      assert.deepEqual(e.contents, [extra.FRONT_POST_REF ? 'first' : 'first\n-# ref:' + markerOf('first')]);
      assert.deepEqual(e.logs.filter(([event]) => event === 'front_post_ref_mode'), extra.FRONT_POST_REF ? [['front_post_ref_mode', { mode: 'off' }]] : []);
    } finally { await e.close(); }
  }
});

test('진입점: 새 찾기의 조회가 401을 받아도 수신과 발송은 이어진다', async () => {
  let refused = 0;
  let armed = false;
  const e = await entry(true, () => { if (!armed) return Response.json([]); refused++; return new Response(null, { status: 401 }); });
  try {
    await e.say('first');
    await waitFor(() => e.nonces.length === 1);
    armed = true;
    e.advance(SENT_LOOKUP.waitMs);
    await waitFor(() => e.logs.some(([event]) => event === 'sent_lookup_failed'), 15_000);
    assert.equal(refused, 1);
    await e.heard('fixture-other');
    await e.say('second');
    await waitFor(() => e.nonces.length === 2);
  } finally { await e.close(); }
});

// 이관 040 앞까지 적용한 DB.
async function before040() {
  const pg = new PGlite();
  opened.push(pg);
  const db: Database = { query: async <T>(sql: string, params: unknown[] = []) => params.length ? pg.query<T>(sql, params) : { rows: ((await pg.exec(sql)).at(-1)?.rows ?? []) as T[] },
    transaction: fn => pg.transaction(tx => fn({ query: (sql, params = []) => tx.query(sql, params), transaction: () => { throw new Error('nested'); } })) };
  for (const name of (await readdir('migrations')).filter(n => n.endsWith('.sql') && migrationVersion(n) !== 40).sort()) await pg.exec(await readFile('migrations/' + name, 'utf8'));
  return { pg, db };
}

test('이관 040: 글이 든 표에 빈 칸 하나씩과 인덱스 둘만 더하고 행은 그대로다. 앞 봇의 쓰기가 그대로 되고, 앞 번호가 나중에 와도 적용된다', async () => {
  const { pg, db } = await before040();
  const f = await fixture(db);
  const say = (key: string) => f.store.enqueue({ key, actor: OWNER, scope: CHAT, revision: 'fixture-v1', payload: { kind: 'message', channel: CHAT.channel, content: key, classification: 'safe_summary' } });
  await say('before');
  const shape = async () => (await db.query<Record<string, string | null>>("SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema='public' ORDER BY 1, 2")).rows;
  const indexes = async () => (await db.query<{ indexname: string }>("SELECT indexname FROM pg_indexes WHERE schemaname='public' ORDER BY 1")).rows.map(row => row.indexname);
  const [columns, names, rows] = [await shape(), await indexes(), (await db.query('SELECT * FROM outbox')).rows];
  assert.deepEqual(await migrate(db), [40]);
  assert.deepEqual((await shape()).filter(row => row.column_name !== 'shown_digest'), columns);
  assert.deepEqual((await shape()).filter(row => row.column_name === 'shown_digest').map(row => [row.table_name, row.data_type, row.is_nullable, row.column_default]),
    [['front_reply_pages', 'text', 'YES', null], ['outbox', 'text', 'YES', null]]);
  assert.deepEqual((await indexes()).filter(name => !names.includes(name)), ['front_reply_pages_external_id', 'outbox_external_id']);
  assert.deepEqual((await db.query('SELECT * FROM outbox')).rows, rows.map(row => ({ ...row as object, shown_digest: null })));
  // 새 칸을 모르는 봇의 기동 검사는 자기 목록의 번호만 보고, 게시는 새 칸을 적지 않는다.
  const publisher = new DiscordPublisher(f.store, f.gate, f.rest);
  await say('after');
  while (await publisher.deliver()) { /* 한 바퀴씩 */ }
  assert.deepEqual((await db.query('SELECT state, shown_digest FROM outbox')).rows, Array(2).fill({ state: 'sent', shown_digest: null }));
  await pg.exec(await readFile('migrations/040_shown_digest.sql', 'utf8'));
  await db.query('DELETE FROM schema_migrations WHERE version = 38');
  assert.deepEqual(await migrate(db), [38]);
  assert.ok(MIGRATIONS.includes('040_shown_digest.sql'));
});

test('이관 040: 한 트랜잭션이 쓰기를 막는 표는 하나뿐이고, 어느 트랜잭션 뒤에 멈춰도 40이 적히지 않은 채 다시 돌면 끝난다', async () => {
  const { pg, db } = await before040();
  const steps = (await readFile('migrations/040_shown_digest.sql', 'utf8')).split(/(?<=^COMMIT;\n)/m).filter(step => step.trim());
  const TABLES = ['front_reply_pages', 'outbox'];
  const INDEXES = ['front_reply_pages_external_id', 'outbox_external_id'];
  const names = async (sql: string) => (await db.query<{ name: string }>(sql)).rows.map(row => row.name);
  const recorded = () => names('SELECT version::text AS name FROM schema_migrations WHERE version = 40');
  for (const step of steps) {
    await pg.exec(step.replace(/^COMMIT;\n/m, ''));
    const blocked = await names("SELECT DISTINCT relation::regclass::text AS name FROM pg_locks WHERE relation IN ('outbox'::regclass, 'front_reply_pages'::regclass)"
      + " AND mode IN ('ShareLock', 'ShareRowExclusiveLock', 'ExclusiveLock', 'AccessExclusiveLock')");
    assert.ok(blocked.length <= 1, blocked.join());
    await pg.exec('COMMIT');
  }
  assert.deepEqual(await recorded(), ['40']);
  for (let done = 0; done < steps.length; done++) {
    for (const table of TABLES) await pg.exec(`ALTER TABLE ${table} DROP COLUMN IF EXISTS shown_digest`);
    for (const index of INDEXES) await pg.exec(`DROP INDEX IF EXISTS ${index}`);
    await pg.exec('DELETE FROM schema_migrations WHERE version = 40');
    for (const step of steps.slice(0, done)) await pg.exec(step);
    assert.deepEqual(await recorded(), [], String(done));
    assert.deepEqual(await migrate(db), [40], String(done));
    assert.deepEqual(await names("SELECT conrelid::regclass::text AS name FROM pg_constraint WHERE conname LIKE '%shown_digest%' AND convalidated ORDER BY 1"), TABLES, String(done));
    assert.deepEqual(await names("SELECT indexname AS name FROM pg_indexes WHERE indexname IN ('front_reply_pages_external_id', 'outbox_external_id') ORDER BY 1"), INDEXES, String(done));
  }
});
