import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { Denied, DiscordRejected, DiscordUnauthorized, PolicyUnavailable, RateLimited } from '../src/contracts.js';
import type { Database } from '../src/database.js';
import { FrontChannelCheck } from '../src/front-channel-check.js';
import { FrontDroppedWords } from '../src/front-dropped-words.js';
import { ALIVE_TEXT } from '../src/plain-lookup.js';
import { localDatabase } from './helpers.js';
import { CHAT, GUILD, NOTIFY, OWNER, Trace, boot, breakable, publisherConfig, waitFor } from './t20-harness.js';

// 접수 앞의 채널 조회가 답하지 않을 때를 게시 서버째로 본다. 가짜 Gateway로 말을 주고, Discord REST는 실제 전송(시한 포함) 아래의 fetch만 가짜다.
const BOT = '900000000000000001';
const THREAD = 'fixture-thread', ELSEWHERE = 'fixture-elsewhere';
type Channel = { type: number; guild_id: string; parent_id?: string };

class Wire {
  readonly posts: { channel: string; content: string; replyTo?: string }[] = [];
  readonly asked: string[] = [];
  readonly channels = new Map<string, Channel>([[CHAT, { type: 0, guild_id: GUILD }], [NOTIFY, { type: 0, guild_id: GUILD }],
    [THREAD, { type: 11, guild_id: GUILD, parent_id: CHAT }], [ELSEWHERE, { type: 0, guild_id: GUILD }]]);
  // 조회에 끝까지 답하지 않는 채널. 부른 쪽의 시한만이 끊는다.
  readonly stuck = new Set<string>();
  // 조회에 이 상태로 답하는 채널.
  readonly refused = new Map<string, number>();
  readonly send = (async (input: string, init: RequestInit = {}) => {
    const path = new URL(input).pathname.replace('/api/v10', '');
    if (!input.startsWith('https://discord.com/')) throw new Error('fixture_offline');
    const [, channel, rest] = /^\/channels\/([^/]+)(.*)$/.exec(path) ?? [];
    if (channel && init.method === 'GET' && !rest) {
      this.asked.push(channel);
      if (this.stuck.has(channel)) return new Promise((_, fail) => { init.signal!.addEventListener('abort', () => fail(init.signal!.reason as Error)); });
      const status = this.refused.get(channel) ?? 200;
      return Response.json(status === 429 ? { retry_after: 1 } : { id: channel, ...this.channels.get(channel) }, { status });
    }
    if (channel && init.method === 'POST' && rest === '/messages') {
      const sent = JSON.parse(String(init.body)) as { content: string; message_reference?: { message_id: string } };
      this.posts.push({ channel, content: sent.content.split('\n')[0]!, replyTo: sent.message_reference?.message_id });
      return Response.json({ id: String(1000 + this.posts.length) });
    }
    return Response.json([]);
  }) as unknown as typeof fetch;
}

let database: Awaited<ReturnType<typeof localDatabase>>;
let wire: Wire;
const running: { close(): Promise<void> }[] = [];
before(async () => { database = await localDatabase(); });
after(async () => { await database.pg.close(); });
beforeEach(async () => {
  await database.pg.exec('TRUNCATE events,conversations,jobs,results,outbox,schedules,denied_actors,controls,audit,incidents RESTART IDENTITY CASCADE');
  wire = new Wire();
});
afterEach(async () => { for (const h of running.splice(0)) await h.close(); });

async function open(db: Database = database.db) {
  const trace = new Trace();
  const h = await boot(db, publisherConfig(), trace, { discord: undefined, send: wire.send, stopTimeoutMs: 1500 }, { userId: BOT });
  running.push(h);
  // 두 채널의 점검(READY마다)이 물은 것과 말이 물은 것을 가르려고 점검이 물은 뒤에 비운다.
  await waitFor(() => trace.count('commands_registered') > 0 && wire.asked.length === 2);
  wire.asked.length = 0;
  let seq = 1;
  return { ...h, trace,
    say(id: string, over: Record<string, unknown> = {}) {
      h.gw.dispatch(h.gw.latest, ++seq, 'MESSAGE_CREATE', { id, type: 0, channel_id: CHAT, guild_id: GUILD, author: { id: OWNER },
        content: `<@${BOT}> 살아 있어`, mentions: [{ id: BOT }], ...over });
    } };
}
const received = async () => (await database.db.query<{ key: string }>("SELECT idempotency_key AS key FROM outbox WHERE idempotency_key LIKE 'front:%' ORDER BY idempotency_key")).rows.map(row => row.key);
const answer = (id: string, channel = CHAT) => ({ channel, content: ALIVE_TEXT.off, replyTo: id });

const metrics = async (h: Awaited<ReturnType<typeof open>>, name: string) =>
  (await (await fetch(`http://127.0.0.1:${h.publisher.ports.app}/metrics`)).text()).split('\n').filter(line => line.startsWith(name)).sort();

test('정책의 채널에 온 관리자의 말은 채널 조회가 끝까지 답하지 않아도 접수가 하나, 답이 하나다. 두 채널 모두 말 때문에 묻지 않는다', async () => {
  wire.stuck.add(CHAT).add(NOTIFY);
  const h = await open();
  h.say('7001');
  await waitFor(() => wire.posts.length > 0, 3000).catch(() => {});
  assert.deepEqual({ received: await received(), posts: wire.posts }, { received: ['front:7001'], posts: [answer('7001')] });
  h.say('7002', { channel_id: NOTIFY });
  await waitFor(() => wire.posts.length > 1);
  assert.deepEqual({ received: await received(), posts: wire.posts, asked: wire.asked },
    { received: ['front:7001', 'front:7002'], posts: [answer('7001'), answer('7002', NOTIFY)], asked: [] });
});

test('묻지 않아도 권한은 그대로다: 다른 서버, 다른 채널, 다른 사람, 철회된 관리자의 말은 받지 않고, 두 채널이 아니거나 서버가 다르면 전처럼 묻는다', async () => {
  const h = await open();
  h.say('7001', { guild_id: 'fixture-other-guild' });
  h.say('7002', { guild_id: undefined });
  h.say('7003', { channel_id: ELSEWHERE });
  h.say('7004', { author: { id: 'fixture-other' } });
  h.say('7005', { channel_id: THREAD });
  // 이벤트는 한 줄로 처리하므로 이 답이 나가면 앞의 넷은 끝난 것이다.
  await waitFor(() => wire.posts.length > 0);
  assert.deepEqual([await received(), wire.asked], [['front:7005'], [CHAT, CHAT, ELSEWHERE, THREAD]]);
  await database.db.query('INSERT INTO denied_actors(actor_id,created_at) VALUES ($1,$2)', [OWNER, Date.now()]);
  h.say('7006');
  h.say('7007', { channel_id: ELSEWHERE });
  await waitFor(() => wire.asked.length === 5);
  await database.db.query('DELETE FROM denied_actors');
  h.say('7008');
  await waitFor(() => wire.posts.length > 1);
  assert.deepEqual([await received(), wire.posts], [['front:7005', 'front:7008'], [answer('7005', THREAD), answer('7008')]]);
});

test('게시 직전의 확인은 그대로다: 접수한 뒤 철회되면 두 채널의 답도 나가지 않는다', async () => {
  const h = await open();
  await database.db.query("INSERT INTO controls VALUES ('discord_global_after', to_jsonb($1::bigint))", [Date.now() + 600_000]);
  h.say('7001');
  await waitFor(async () => (await received()).length > 0);
  await database.db.query('INSERT INTO denied_actors(actor_id,created_at) VALUES ($1,$2)', [OWNER, Date.now()]);
  await database.db.query("DELETE FROM controls WHERE key = 'discord_global_after'");
  const state = async () => (await database.db.query<{ state: string }>("SELECT state FROM outbox WHERE idempotency_key = 'front:7001'")).rows[0]!.state;
  await waitFor(async () => await state() !== 'pending' && await state() !== 'sending');
  assert.deepEqual([await state(), wire.posts], ['blocked', []]);
});

test('두 채널의 점검: 일반 채널이면 1, 종류나 서버가 다르거나 403과 404면 0과 까닭 한 줄이고, 알 수 없으면 앞 값을 둔다', async () => {
  const policy = { guild: GUILD, conversationChannel: CHAT, notificationChannel: NOTIFY };
  const logs: unknown[] = [];
  const asked: string[] = [];
  const good = { id: CHAT, type: 0, guild_id: GUILD };
  let answers: Record<string, unknown> = {};
  const api = { request: async (_method: string, path: string) => {
    asked.push(path);
    const found = answers[path];
    if (found instanceof Error) throw found;
    return found;
  } };
  const check = new FrontChannelCheck(policy, api, (event, detail) => { logs.push([event, detail]); });
  const ask = async (chat: unknown, notify: unknown = { ...good, id: NOTIFY }) => {
    answers = { [`/channels/${CHAT}`]: chat, [`/channels/${NOTIFY}`]: notify };
    logs.length = 0; check.ready(); await check.step();
    return [check.metrics().split('\n').filter(line => line.includes('conversation')).map(line => Number(line.at(-1)))[0], ...logs.splice(0)];
  };
  const changed = (reason: string) => ['front_channel_changed', { channel: 'conversation', reason }];
  const unknown = [new DOMException('fixture', 'TimeoutError'), new RateLimited(0), new Error('discord_request_failed'), new DiscordUnauthorized(), new DiscordRejected(400), { fixture: true },
    { ...good, id: NOTIFY }, { id: CHAT, type: 0 }];
  for (const answer of unknown) assert.deepEqual(await ask(answer), [undefined]);
  assert.deepEqual(await ask(good), [1]);
  for (const answer of unknown) assert.deepEqual(await ask(answer), [1]);
  assert.deepEqual(await ask({ ...good, type: 5 }), [0, changed('type')]);
  assert.deepEqual(await ask({ ...good, type: 5 }), [0], '같은 까닭은 다시 적지 않는다');
  for (const answer of unknown) assert.deepEqual(await ask(answer), [0]);
  assert.deepEqual(await ask({ ...good, guild_id: 'fixture-other-guild' }), [0, changed('guild')]);
  assert.deepEqual(await ask(new DiscordRejected(403)), [0, changed('forbidden')]);
  assert.deepEqual(await ask(new DiscordRejected(404)), [0, changed('not_found')]);
  assert.deepEqual(await ask(good), [1]);
  // READY가 아니면 한 시간 안에 다시 묻지 않는다.
  asked.length = 0;
  await check.step();
  assert.deepEqual(asked, []);
  const same = new FrontChannelCheck({ ...policy, notificationChannel: CHAT }, api, () => {});
  await same.step();
  assert.deepEqual([asked, same.metrics()], [[`/channels/${CHAT}`],
    'homelab_bot_front_channel_usable{channel="conversation"} 1\nhomelab_bot_front_channel_usable{channel="notification"} 1\n']);
  // 429를 받았으면 새 READY가 와도 그 시간 동안은 묻지 않는다.
  await ask(new RateLimited(60_000), new RateLimited(0));
  asked.length = 0;
  check.ready();
  await check.step();
  assert.deepEqual(asked, []);
});

test('두 채널의 점검 진입점: 종류가 바뀐 채널은 지표와 로그로 드러나되 그 채널의 말은 받고, READY마다 다시 묻는다', async () => {
  wire.channels.set(NOTIFY, { type: 5, guild_id: GUILD });
  const h = await open();
  const usable = (chat: number, notify: number) => [`homelab_bot_front_channel_usable{channel="conversation"} ${chat}`, `homelab_bot_front_channel_usable{channel="notification"} ${notify}`];
  await waitFor(async () => (await metrics(h, 'homelab_bot_front_channel_usable')).length === 2);
  assert.deepEqual(await metrics(h, 'homelab_bot_front_channel_usable'), usable(1, 0));
  assert.deepEqual(h.trace.events.filter(e => e.name === 'front_channel_changed').map(e => e.detail), [{ channel: 'notification', reason: 'type' }]);
  h.say('7001', { channel_id: NOTIFY });
  await waitFor(() => wire.posts.length > 0);
  assert.deepEqual(wire.asked, []);
  wire.channels.set(NOTIFY, { type: 0, guild_id: GUILD });
  h.gw.latest.close(4009);
  await waitFor(() => wire.asked.length === 2);
  await waitFor(async () => (await metrics(h, 'homelab_bot_front_channel_usable')).join() === usable(1, 1).join());
});

const DROPPED = 'homelab_bot_front_words_dropped_total';
const dropped = (h: Awaited<ReturnType<typeof open>>) => h.trace.events.filter(e => e.name === 'front_word_dropped').map(e => e.detail);

test('받지 못한 관리자의 말: 뜨자마자 0이고, 스레드의 조회가 시한을 넘기거나 거절되면 하나씩 오른다. 거부된 말, 다른 사람, 봇, webhook, 시스템 글, 고친 글로는 오르지 않는다', async () => {
  const h = await open();
  assert.deepEqual(await metrics(h, DROPPED), [`${DROPPED} 0`]);
  // 정책이 거부한 말: 조회는 되고 입구가 Denied로 닫는다.
  h.say('7001', { channel_id: ELSEWHERE });
  wire.stuck.add(THREAD);
  const inThread = { channel_id: THREAD };
  h.say('7002', { ...inThread, author: { id: 'fixture-other' } });
  h.say('7003', { ...inThread, author: { id: OWNER, bot: true } });
  h.say('7004', { ...inThread, webhook_id: '7999' });
  h.say('7005', { ...inThread, type: 7 });
  h.say('7006', { ...inThread, message_reference: { type: 1, message_id: '7001' } });
  h.say('7007', { ...inThread, guild_id: 'fixture-other-guild' });
  h.gw.dispatch(h.gw.latest, 90, 'MESSAGE_UPDATE', { id: '7008', type: 0, channel_id: THREAD, guild_id: GUILD, author: { id: OWNER }, content: '살아 있어', edited_timestamp: '2026-01-01T00:00:00Z' });
  h.say('7009', { ...inThread, content: 7 });
  h.say('7010');
  await waitFor(() => wire.posts.length > 0);
  assert.deepEqual([await metrics(h, DROPPED), dropped(h)], [[`${DROPPED} 0`], []]);
  h.say('7011', inThread);
  await waitFor(() => dropped(h).length === 1);
  assert.deepEqual(await metrics(h, DROPPED), [`${DROPPED} 1`]);
  wire.stuck.clear();
  wire.refused.set(THREAD, 403);
  h.say('7012', inThread);
  await waitFor(() => dropped(h).length === 2);
  assert.ok(h.trace.count('discord_rest_slow', detail => detail.error === 'TimeoutError') > 0, '실제 전송이 멈춘 단계를 남긴다');
  // 로그에는 까닭의 이름만 있다.
  assert.deepEqual([await metrics(h, DROPPED), dropped(h), await received()], [[`${DROPPED} 2`], [{ reason: 'timeout' }, { reason: 'rejected:403' }], ['front:7010']]);
});

test('DB가 끊겨 접수가 던져도 센다. 끊긴 동안 /metrics는 503이고 돌아온 뒤에 오른 값이 보인다', async () => {
  const cut = breakable(database.db, () => true, () => Object.assign(new Error('Connection terminated'), { code: 'ECONNRESET' }));
  cut.state.broken = false;
  const h = await open(cut.db);
  cut.state.broken = true;
  h.say('7001');
  await waitFor(() => dropped(h).length === 1);
  assert.equal((await fetch(`http://127.0.0.1:${h.publisher.ports.app}/metrics`)).status, 503);
  cut.state.broken = false;
  assert.deepEqual([await metrics(h, DROPPED), dropped(h)], [[`${DROPPED} 1`], [{ reason: 'error' }]]);
});

test('같은 이벤트가 두 번 와도 말마다 하나고, DM은 정책이 허용할 때만 센다. 까닭은 정해진 이름이다', () => {
  const word = (id: string, over: Record<string, unknown> = {}) => ({ id, channel_id: THREAD, guild_id: GUILD, author: { id: OWNER }, type: 0, ...over });
  const count = (dmEnabled: boolean | null, events: [unknown, unknown][]) => {
    const reasons: unknown[] = [];
    const words = new FrontDroppedWords({ owner: OWNER, guild: GUILD, dmEnabled }, (_event, detail) => { reasons.push(detail); });
    for (const [raw, error] of events) words.failed(raw, error);
    return [words.metrics(), reasons.map(detail => (detail as { reason: string }).reason)];
  };
  const down = new Error('Connection terminated to fixture-host');
  assert.deepEqual(count(false, [[word('1'), down], [word('1'), down], [word('2'), new PolicyUnavailable()], [word('3'), new RateLimited(1)], [word('4'), new DiscordUnauthorized()]]),
    [`${DROPPED} 4\n`, ['error', 'policy_unavailable', 'rate_limited', 'unauthorized']]);
  assert.deepEqual(count(false, [[word('1'), new Denied()], [word('2'), new z.ZodError([])], [word('3', { guild_id: undefined }), down]]), [`${DROPPED} 0\n`, []]);
  assert.deepEqual(count(true, [[word('3', { guild_id: undefined }), down]]), [`${DROPPED} 1\n`, ['error']]);
});
