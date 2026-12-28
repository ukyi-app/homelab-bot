import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { AlertIngress } from '../src/alerts.js';
import { DEFAULTS, RateLimited } from '../src/contracts.js';
import { discordHttpApi, DiscordProtocol } from '../src/discord-protocol.js';
import { deliveryMarker, DiscordPublisher } from '../src/discord.js';
import { inputByMessage, insertInput, raiseExecutionGeneration, settleJob } from '../src/front-input-jobs.js';
import { FrontReplies } from '../src/front-replies.js';
import { FrontReplySender } from '../src/front-reply-sender.js';
import type { ReplyChannel } from '../src/front-reply-sender.js';
import { digestOf } from '../src/olive-control-canonical.js';
import { SENT_LOOKUP, SentLookup } from '../src/sent-lookup.js';
import type { Delivery } from '../src/store.js';
import { fixture, localDatabase, service } from './helpers.js';

// 경보 글을 채널에 먼저 올리고 그 글에서 스레드를 여는 길. 자리마다 끊어도 글 하나, 스레드 하나, 첫 글 하나인지 본다.
// 실제 전송(discordHttpApi)을 쓰고 HTTP만 가짜다. 응답의 꼴은 Discord 문서의 Message·Channel 객체와 JSON 오류 표를 따른다.

const NOTIFY = 'fixture-notifications';
const GUILD = 'fixture-guild';
const BOT = '900000000000000001';
const PERSON = '900000000000000002';
const START = Date.UTC(2026, 11, 28, 3, 0);
const MINUTE = 60_000;
const opened: PGlite[] = [];
afterEach(async () => { for (const pg of opened.splice(0)) await pg.close(); });

interface Message { id: string; channel_id: string; author: { id: string; bot: boolean }; content: string; type: number; timestamp: string; edited_timestamp: null; nonce?: string; message_reference?: { message_id: string } }
interface Thread { id: string; type: 11; guild_id: string; parent_id: string; owner_id: string; name: string; thread_metadata: { archived: boolean } }
// 다음 쓰기의 끝. lost: 생겼는데 응답을 잃음. never: 생기지 않고 끊김. 숫자: 그 상태로 거절. ok: 그대로 받음.
type Fate = 'ok' | 'lost' | 'never' | 400 | 403 | 404 | 429 | 500;
class FakeDiscord {
  readonly messages: Message[] = [];
  readonly threads: Thread[] = [];
  readonly gets: string[] = [];
  readonly bodies: string[] = [];
  readonly creates: string[] = [];
  readonly fates: { post: Fate[]; thread: Fate[] } = { post: [], thread: [] };
  getStatus: number | undefined;
  retryAfter = 1;
  // 1분 창에 받아 주는 쓰기 수. 넘으면 창이 끝날 때까지 429다. global이면 모든 채널이 한 창을 함께 쓴다.
  quota: { max: number; global: boolean } | undefined;
  readonly #windows = new Map<string, { from: number; used: number }>();
  #seq = 0n;
  constructor(private readonly now: () => number) {}
  #id(): string { return String((BigInt(this.now() - 1_420_070_400_000) << 22n) + this.#seq++); }
  #error(status: number, code: number, message: string): Response { return Response.json({ message, code }, { status }); }
  #refuse(fate: Fate | undefined): Response | undefined {
    if (fate === 'never') throw new TypeError('fetch failed');
    if (fate === 400) return this.#error(400, 50035, 'Invalid Form Body');
    if (fate === 403) return this.#error(403, 50013, 'Missing Permissions');
    if (fate === 404) return this.#error(404, 10003, 'Unknown Channel');
    if (fate === 500) return this.#error(500, 0, 'Internal Server Error');
    if (fate === 429) return Response.json({ message: 'You are being rate limited.', retry_after: this.retryAfter, global: false }, { status: 429 });
    return undefined;
  }
  #limited(channel: string): Response | undefined {
    if (!this.quota) return undefined;
    const key = this.quota.global ? '' : channel;
    let window = this.#windows.get(key);
    if (!window || this.now() - window.from >= MINUTE) this.#windows.set(key, window = { from: this.now(), used: 0 });
    if (window.used++ < this.quota.max) return undefined;
    return Response.json({ message: 'You are being rate limited.', retry_after: (window.from + MINUTE - this.now()) / 1000, global: this.quota.global }, { status: 429 });
  }
  open(from: string, name: string, owner = BOT): Thread {
    const row: Thread = { id: from, type: 11, guild_id: GUILD, parent_id: NOTIFY, owner_id: owner, name, thread_metadata: { archived: false } };
    this.threads.push(row);
    // 스레드 맨 위의 자동 글(THREAD_STARTER_MESSAGE).
    this.messages.push({ id: this.#id(), channel_id: from, author: { id: owner, bot: owner === BOT }, content: '', type: 21, timestamp: '', edited_timestamp: null, message_reference: { message_id: from } });
    return row;
  }
  // 글을 지워도 거기서 연 스레드는 남는다.
  remove(id: string): void { this.messages.splice(this.messages.findIndex(m => m.id === id), 1); }
  // 스레드를 지우면 그 안의 글도 없어지고, 그 채널로 가는 요청은 404다.
  close(id: string): void {
    this.threads.splice(this.threads.findIndex(t => t.id === id), 1);
    this.messages.splice(0, this.messages.length, ...this.messages.filter(m => m.channel_id !== id));
  }
  readonly api = discordHttpApi('fixture-token', async (url, init) => {
    const target = new URL(String(url));
    const path = target.pathname.slice('/api/v10'.length);
    const [, channel, message, kind] = /^\/channels\/([^/]+)(?:\/messages\/([^/]+))?(?:\/(messages|threads))?$/.exec(path) ?? [];
    // 가짜의 스레드 ID만 숫자다.
    const closed = kind === 'messages' && /^\d+$/.test(channel!) && !this.threads.some(t => t.id === channel);
    if (init!.method === 'GET') {
      this.gets.push(path);
      if (this.getStatus !== undefined) return this.getStatus === 429 ? this.#refuse(429)! : this.#error(this.getStatus, 0, 'error');
      if (closed) return this.#error(404, 10003, 'Unknown Channel');
      if (channel && !message && !kind) {
        const found = channel === NOTIFY ? { id: NOTIFY, type: 0, guild_id: GUILD, parent_id: null } : this.threads.find(t => t.id === channel);
        return found ? Response.json(found) : this.#error(404, 10003, 'Unknown Channel');
      }
      if (message && !kind) {
        const found = this.messages.find(m => m.id === message && m.channel_id === channel);
        const thread = this.threads.find(t => t.id === message && t.parent_id === channel);
        return found ? Response.json({ ...found, ...(thread ? { thread } : {}) }) : this.#error(404, 10008, 'Unknown Message');
      }
      if (kind === 'messages') {
        const [before, after] = [target.searchParams.get('before'), target.searchParams.get('after')];
        const rows = this.messages.filter(m => m.channel_id === channel && (!before || BigInt(m.id) < BigInt(before)) && (!after || BigInt(m.id) > BigInt(after)))
          .sort((a, b) => BigInt(a.id) < BigInt(b.id) ? 1 : -1);
        const limit = Number(target.searchParams.get('limit'));
        return Response.json(after ? rows.slice(-limit) : rows.slice(0, limit));
      }
      // 표식 이름으로 찾는 길. 채널 글에서 연 스레드에는 닿지 않아야 한다.
      if (path.endsWith('/threads/active')) return Response.json({ threads: this.threads, members: [] });
      if (path.endsWith('/threads/archived/public')) return Response.json({ threads: [], members: [], has_more: true });
    }
    const body = init!.body as string;
    const limited = this.#limited(channel!);
    if (limited) return limited;
    if (init!.method === 'POST' && kind === 'messages') {
      if (closed) return this.#error(404, 10003, 'Unknown Channel');
      const fate = this.fates.post.shift();
      const refused = this.#refuse(fate);
      if (refused) return refused;
      this.bodies.push(body);
      const { content, nonce } = JSON.parse(body) as { content: string; nonce: string };
      const row: Message = { id: this.#id(), channel_id: channel!, author: { id: BOT, bot: true }, content, type: 0, timestamp: '', edited_timestamp: null, nonce };
      this.messages.push(row);
      if (fate === 'lost') throw new TypeError('fetch failed');
      return Response.json(row);
    }
    if (init!.method === 'POST' && kind === 'threads') {
      this.creates.push(path);
      this.bodies.push(body);
      const fate = this.fates.thread.shift();
      const refused = this.#refuse(fate);
      if (refused) return refused;
      if (message && !this.messages.some(m => m.id === message)) return this.#error(404, 10008, 'Unknown Message');
      if (message && this.threads.some(t => t.id === message)) return this.#error(400, 160004, 'A thread has already been created for this message');
      const row = this.open(message ?? this.#id(), (JSON.parse(body) as { name: string }).name);
      if (fate === 'lost') throw new TypeError('fetch failed');
      return Response.json(row, { status: 201 });
    }
    throw new Error('unexpected_request ' + init!.method + ' ' + path);
  });
  #shown(rows: Message[]) { return rows.filter(m => m.author.id === BOT && m.type === 0).map(m => m.content.replace(/\n-# ref:[0-9a-f]{24}$/, '')); }
  // 채널에 보이는 봇의 글, 스레드마다 이름과 그 안의 봇의 글.
  posts() { return this.#shown(this.messages.filter(m => m.channel_id === NOTIFY)); }
  rooms() { return this.threads.map(t => [t.name, ...this.#shown(this.messages.filter(m => m.channel_id === t.id))]); }
}

interface Alert { name?: string; severity?: string; namespace?: string; status?: 'firing' | 'resolved'; key?: string; labels?: Record<string, string>; also?: Record<string, string>[] }
// key가 다르면 다른 묶음이다. also는 같은 묶음의 다른 경보다.
function group({ name = 'KubePodNotReady', severity = 'warning', namespace = 'app', status = 'firing', key = 'a', labels = {}, also = [] }: Alert = {}) {
  return { groupKey: '{}/' + key, status, alerts: [{ alertname: name, severity, namespace, ...labels }, ...also].map((one, i) => ({ status, fingerprint: String(i).padStart(16, 'f'), labels: one,
    annotations: { summary: '요약 원문', description: '설명 원문', runbook_url: 'https://runbook.example/x' }, generatorURL: 'http://vmalert.example/graph' })) };
}
const NAME = 'KubePodNotReady, 경고, app';
const FIRED = 'KubePodNotReady 경보가 울렸어요. (경고, 네임스페이스 app)';
const RESOLVED = 'KubePodNotReady 경보가 풀렸어요. (경고, 네임스페이스 app)';
const ONE = [[NAME, FIRED]];

async function setup(withoutRef = false, named = true) {
  const { db, pg } = await localDatabase();
  opened.push(pg);
  const f = await fixture(db, { start: START });
  const discord = new FakeDiscord(f.now);
  const log = () => {};
  const ingress = new AlertIngress(f.store, f.gate, named, log);
  // main.ts와 같은 조립이다: 경보 스레드를 켜면 찾기를 늘 주고, 다른 글에도 쓸지는 ref를 끈 때만 참이다.
  const boot = (off: boolean) => {
    const protocol = new DiscordProtocol(discord.api, BOT, f.now);
    const lookup = off || named ? new SentLookup({ db, discord: () => protocol, store: f.store, online: () => true, now: f.now, log }) : undefined;
    return { lookup, publisher: new DiscordPublisher(f.store, f.gate, protocol, log, true, false, lookup, off, off) };
  };
  let bot = boot(withoutRef);
  const h = {
    db, f, discord, ingress, lookup: () => bot.lookup!,
    // 새로 뜬 봇. 죽을 때 쥐고 있던 행은 lease가 지나면 풀린다.
    restart(off = withoutRef) { bot = boot(off); },
    step: () => bot.publisher.deliver(),
    async publish() { while (await bot.publisher.deliver()) { /* 보낼 것이 없을 때까지 */ } },
    async receive(input?: Alert) { await ingress.receive(group(input)); await h.publish(); },
    // 찾기 간격과 작성자 찾기의 여유가 지난 뒤 다시 찾고 보낸다.
    async later(rounds = 2) { for (let i = 0; i < rounds; i++) { f.advance(2 * MINUTE); await bot.publisher.reconcile(); await h.publish(); } },
    states: async () => (await db.query<{ kind: string; state: string }>("SELECT payload->>'kind' AS kind, state FROM outbox WHERE idempotency_key LIKE 'incident:%' OR idempotency_key LIKE 'incident-post:%'"
      + " ORDER BY created_at, payload->>'kind'")).rows.map(row => row.kind + ':' + row.state),
    // 지금 기다리는 경보를 채널 글 없이 저장된 옛 행으로 바꾼다.
    // 앞 이미지가 남긴 꼴: 채널 글에서 여는 스레드를 보냈는데 결과를 몰라 unknown이다.
    async makeUnknown() {
      const row = (await db.query<{ id: string }>("UPDATE outbox SET state='unknown',dispatch_started=true,available_at=$1,pause_reason=NULL,pause_count=0 WHERE payload->>'kind'='thread' AND state IN ('pending','unknown') RETURNING id", [f.now()])).rows;
      assert.equal(row.length, 1);
    },
    // 다른 채널의 행을 상태를 정해 넣는다.
    async others(count: number, state: string) {
      for (let i = 0; i < count; i++) await f.store.enqueue({ key: 'other-' + i, actor: f.policy.owner, revision: f.policy.revision,
        scope: { kind: 'channel', guild: GUILD, channel: 'fixture-chat', parent: null }, payload: { kind: 'message', channel: 'fixture-chat', content: '다른 글', classification: 'safe_summary' } });
      await db.query("UPDATE outbox SET state=$2, lease_token=$1 WHERE idempotency_key LIKE 'other-%'", [randomUUID(), state]);
    },
    async makeOld() {
      await db.query("DELETE FROM outbox WHERE idempotency_key LIKE 'incident-post:%' AND state='pending'");
      await db.query("UPDATE outbox SET payload=payload - 'after' WHERE payload->>'kind'='thread' AND state='pending'");
    },
  };
  return h;
}

for (const off of [false, true]) test('보이는 글(' + (off ? 'ref 끔' : 'ref 켬') + '): 채널에는 한 줄, 스레드 이름에는 표식이 없고, 라벨과 주석의 원문은 어느 요청에도 없다', async () => {
  const h = await setup(off);
  await h.receive({ labels: { pod: 'secret-pod', instance: 'secret-host:9100', custom: 'secret-label' } });
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED], ONE]);
  // 묶음의 다른 경보는 채널 글에서 수로만 보이고, 전체는 스레드의 첫 글에 있다.
  await h.receive({ key: 'many', name: 'AdGuardDown', severity: 'critical', namespace: 'dns', also: [{ alertname: 'OOMKilled', severity: 'warning', namespace: 'app' }, { alertname: 'TargetDown', severity: 'warning' }] });
  assert.equal(h.discord.posts()[1], 'AdGuardDown 경보가 울렸어요. (심각, 네임스페이스 dns) 외 2건');
  assert.deepEqual(h.discord.rooms()[1], ['AdGuardDown, 심각, dns', 'AdGuardDown 경보가 울렸어요. (심각, 네임스페이스 dns)\nOOMKilled 경보가 울렸어요. (경고, 네임스페이스 app)\nTargetDown 경보가 울렸어요. (경고)']);
  assert.equal(h.discord.bodies.length, 6);
  for (const body of h.discord.bodies) assert.doesNotMatch(body, /secret|원문|example|homelab-/);
  // 채널 글에는 설정과 상관없이 네 항목만 있다. 스레드 안의 글은 설정을 따른다.
  assert.deepEqual(h.discord.messages.filter(m => m.channel_id === NOTIFY).map(m => m.content), [FIRED, 'AdGuardDown 경보가 울렸어요. (심각, 네임스페이스 dns) 외 2건']);
  for (const message of h.discord.messages.filter(m => m.type === 0 && m.channel_id !== NOTIFY)) assert.equal(/\n-# ref:[0-9a-f]{24}$/.test(message.content), !off);
});

test('service 라벨로 고른 경보는 채널 글 없이 표식 이름의 스레드부터 연다', async () => {
  const h = await setup(false, false);
  await h.receive({ name: 'AnyRule', labels: { service: service.id } });
  const line = '경보 firing: 1건이에요. 원문은 게시하지 않았어요. 복원할 수 있는지는 아직 확인하지 않았어요.';
  assert.deepEqual([h.discord.posts(), h.discord.rooms().map(([name, ...lines]) => [name!.replace(/[0-9a-f]{24}$/, ''), ...lines])], [[], [['homelab-', line]]]);
  assert.deepEqual(await h.states(), ['thread:sent']);
});

test('스위치를 끈 뒤 service 경보가 기다리던 행에 합쳐지면 이름 없는 스레드 "경보"로 연다', async () => {
  const h = await setup();
  await h.ingress.receive(group());
  await new AlertIngress(h.f.store, h.f.gate).receive(group({ labels: { service: service.id } }));
  await h.publish();
  assert.deepEqual(h.discord.rooms(), [['경보', '경보 firing: 1건이에요. 원문은 게시하지 않았어요. 복원할 수 있는지는 아직 확인하지 않았어요.']]);
});

// ---- 끊기는 자리

for (const off of [false, true]) {
  const mode = off ? 'ref 끔' : 'ref 켬';
  test('채널 글의 응답을 잃고 다시 떠도, 그사이 되풀이 알림이 와도 글과 스레드는 하나다(' + mode + ')', async () => {
    const h = await setup(off);
    h.discord.fates.post.push('lost');
    await h.receive();
    // 글을 모르는 동안에는 스레드를 열지 않는다.
    assert.deepEqual([await h.states(), h.discord.creates], [['message:unknown', 'thread:pending'], []]);
    h.restart();
    await h.receive();
    await h.later();
    assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED], ONE]);
  });
  test('채널 글을 모르는 사이 풀리면 채널에는 울림, 스레드에는 풀림이 남는다(' + mode + ')', async () => {
    const h = await setup(off);
    h.discord.fates.post.push('lost');
    await h.receive();
    await h.receive({ status: 'resolved' });
    await h.later();
    assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED], [[NAME, RESOLVED]]]);
  });
  test('스레드의 응답을 잃고 다시 떠도, 이름을 고쳐도, 채널 글을 한 번 읽어 그 스레드를 찾는다(' + mode + ')', async () => {
    const h = await setup(off);
    h.discord.fates.thread.push('lost');
    await h.receive();
    h.discord.threads[0]!.name = '관리자가 고친 이름';
    h.restart();
    await h.receive();
    await h.later();
    assert.deepEqual([h.discord.posts(), h.discord.rooms(), h.discord.creates.length], [[FIRED], [['관리자가 고친 이름', FIRED]], 2]);
    assert.deepEqual(h.discord.gets, ['/channels/' + NOTIFY + '/messages/' + h.discord.threads[0]!.id]);
  });
  test('스레드 첫 글의 응답을 잃어도 첫 글은 하나다(' + mode + ')', async () => {
    const h = await setup(off);
    await h.ingress.receive(group());
    await h.step(); await h.step();
    h.discord.fates.post.push('lost');
    await h.publish();
    h.restart();
    await h.later();
    assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED], ONE]);
  });
}

test('ref를 켠 봇: 응답을 잃은 채널 글은 돌아온 nonce로 바로 확정하고, 다른 글은 새 찾기를 쓰지 않고 ref로만 찾는다', async () => {
  const h = await setup();
  h.discord.fates.post.push('lost', 'ok', 'lost');
  await h.receive();
  const [post] = h.discord.messages;
  h.lookup().seen({ id: post!.id, channel: NOTIFY, nonce: post!.nonce });
  await h.later(1);
  assert.deepEqual([h.discord.posts(), h.discord.rooms(), h.discord.gets], [[FIRED], ONE, []]);
  await ask(h, '123');
  await h.publish();
  assert.deepEqual((await h.db.query("SELECT state, shown_digest FROM outbox WHERE idempotency_key='front:123'")).rows, [{ state: 'unknown', shown_digest: null }]);
  await h.later(1);
  assert.deepEqual((await h.db.query("SELECT state FROM outbox WHERE idempotency_key='front:123'")).rows, [{ state: 'sent' }]);
});

test('채널 글의 ID를 적고 보내기 전에 죽으면, 다시 뜬 봇이 같은 글에서 연다', async () => {
  const h = await setup();
  await h.ingress.receive(group());
  await h.step();
  const row = (await h.f.store.claimDelivery())!;
  assert.equal((await h.f.store.openFrom(row))!.id, h.discord.messages[0]!.id);
  h.restart();
  h.f.advance(DEFAULTS.leaseMs);
  await h.f.store.expire();
  // 되찾은 행은 앞 lease로 고칠 수 없다.
  assert.equal(await h.f.store.openFrom(row), undefined);
  h.f.advance(DEFAULTS.retryDelayMs);
  await h.publish();
  assert.deepEqual([h.discord.posts(), h.discord.rooms(), h.discord.creates.length], [[FIRED], ONE, 1]);
});

test('사람이 그 글에서 먼저 연 스레드가 있으면(400) 그 스레드를 그대로 쓰고, 풀림도 거기로 간다', async () => {
  const h = await setup();
  await h.ingress.receive(group());
  await h.step();
  h.discord.open(h.discord.messages[0]!.id, '사람이 연 스레드', PERSON);
  await h.publish();
  await h.receive({ status: 'resolved' });
  assert.deepEqual([h.discord.posts(), h.discord.rooms(), h.discord.creates.length], [[FIRED], [['사람이 연 스레드', FIRED, RESOLVED]], 1]);
});

test('400인데 글에 스레드가 없으면 닫고, 다음 알림이 글과 스레드를 새로 연다', async () => {
  const h = await setup();
  h.discord.fates.thread.push(400);
  await h.receive();
  assert.deepEqual([await h.states(), h.discord.rooms()], [['message:sent', 'thread:blocked'], []]);
  await h.receive();
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED, FIRED], ONE]);
});

for (const status of [403, 429, 500]) for (const removed of [false, true]) test('이미 열린 스레드를 읽지 못하면(' + status + (removed ? ', 채널 글은 지워짐' : '') + ') 닫지 않고, 읽히면 그 스레드를 쓴다', async () => {
  const h = await setup();
  await h.ingress.receive(group());
  await h.step();
  const post = h.discord.messages[0]!.id;
  h.discord.open(post, '사람이 연 스레드', PERSON);
  if (removed) h.discord.remove(post);
  h.discord.getStatus = status;
  await h.publish();
  await h.later(DEFAULTS.maxRetries + 1);
  assert.deepEqual(await h.states(), ['message:sent', 'thread:pending']);
  h.discord.getStatus = undefined;
  // 권한이 돌아온 뒤 봇이 다시 열기 전에 같은 울림이 먼저 와도 같다.
  await h.ingress.receive(group());
  await h.later();
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [removed ? [] : [FIRED], [['사람이 연 스레드', FIRED]]]);
});

for (const [label, first, read, rooms, states] of [
  ['앞 요청이 스레드를 열었으면 그 스레드를 쓴다', 'lost', undefined, ONE, 'thread:sent'],
  ['읽지 못하면 닫지 않는다', 'lost', 403, [[NAME]], 'thread:pending'],
  ['읽어서 없으면 닫는다', 'never', undefined, [], 'thread:blocked'],
] as [string, Fate, number | undefined, string[][], string][]) test('만들기의 응답을 잃은 뒤 다시 연 요청이 403이면 있는지 읽는다: ' + label, async () => {
  const h = await setup();
  h.discord.fates.thread.push(first, 403);
  await h.receive();
  h.discord.getStatus = read;
  h.f.advance(MINUTE);
  await h.publish();
  assert.deepEqual([h.discord.rooms(), (await h.states())[1]], [rooms, states]);
  h.discord.getStatus = undefined;
  h.f.advance(MINUTE);
  await h.receive();
  await h.receive({ status: 'resolved' });
  // 앞 요청이 연 스레드가 없던 때만 글이 하나 더 있다.
  assert.deepEqual([h.discord.posts().length, h.discord.rooms().map(room => room.at(-1))], [first === 'lost' ? 1 : 2, [RESOLVED]]);
});

test('첫 만들기가 403이면 생긴 스레드가 없으므로 읽지 않고 닫는다', async () => {
  const h = await setup();
  h.discord.fates.thread.push(403);
  h.discord.getStatus = 403;
  await h.receive();
  assert.deepEqual([await h.states(), h.discord.gets], [['message:sent', 'thread:blocked'], []]);
});

test('스레드를 열기 전에 채널 글을 지우면(404) 닫고, 다음 알림이 글과 스레드를 새로 연다', async () => {
  const h = await setup();
  await h.ingress.receive(group());
  await h.step();
  h.discord.remove(h.discord.messages[0]!.id);
  await h.publish();
  assert.deepEqual([await h.states(), h.discord.rooms()], [['message:sent', 'thread:blocked'], []]);
  await h.receive();
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED], ONE]);
});

for (const [label, parent, rooms] of [['알림 채널의 스레드면 그 스레드로 확정한다', NOTIFY, ONE], ['부모가 다른 채널이면 확정하지 않는다', 'fixture-other', [[NAME]]]] as const)
  test('스레드의 응답을 잃은 뒤 채널 글을 지우면 같은 ID의 채널을 읽어, ' + label, async () => {
    const h = await setup();
    h.discord.fates.thread.push('lost');
    await h.receive();
    h.discord.remove(h.discord.threads[0]!.id);
    h.discord.threads[0]!.parent_id = parent;
    await h.later();
    assert.deepEqual([h.discord.posts(), h.discord.rooms(), (await h.states())[1]], [[], rooms, parent === NOTIFY ? 'thread:sent' : 'thread:blocked']);
  });

for (const fate of [429, 500, 'never', 'lost'] as const) test('만들기가 거듭 실패해도(' + fate + ') 횟수로 닫지 않고, 간격을 늘려 가며 같은 글에서 다시 연다', async () => {
  const h = await setup();
  h.discord.fates.thread.push(fate, ...Array<Fate>(7).fill(fate === 'lost' ? 500 : fate));
  await h.receive();
  const waits: number[] = [];
  while (h.discord.fates.thread.length) {
    const { at } = (await h.db.query<{ at: string }>("SELECT available_at AS at FROM outbox WHERE payload->>'kind'='thread' AND state='pending'")).rows[0]!;
    waits.push((Number(at) - h.f.now()) / 1000);
    // 429의 휴지는 1초이고, 경보의 행은 그 끝에서 30초 뒤에 다시 집는다.
    h.f.advance(Math.max(Number(at) - h.f.now(), fate === 429 ? 31_000 : 0));
    await h.receive();
  }
  assert.deepEqual(waits, [1, 2, 4, 8, 16, 32, 60]);
  h.f.advance(2 * MINUTE);
  await h.publish();
  assert.deepEqual([h.discord.posts(), h.discord.rooms(), await h.states()], [[FIRED], ONE, ['message:sent', 'thread:sent']]);
});

test('만들기가 거듭 429를 받아도 제한이 풀릴 때마다 뒤에 온 경보의 글이 먼저 나간다', async () => {
  const h = await setup();
  h.discord.fates.thread.push(429, 429);
  await h.receive();
  // 발송함은 먼저 넣은 행부터 집는다.
  h.f.advance(1);
  await h.receive({ key: 'b', namespace: 'b' });
  h.f.advance(31_000);
  await h.step();
  assert.deepEqual(h.discord.posts(), [FIRED, 'KubePodNotReady 경보가 울렸어요. (경고, 네임스페이스 b)']);
});

// 같은 채널에서 부탁한 말의 접수 글(front-intake.ts가 넣는 꼴).
const ask = (h: Awaited<ReturnType<typeof setup>>, id: string) => h.f.store.enqueue({ key: 'front:' + id, actor: h.f.policy.owner, revision: h.f.policy.revision,
  scope: { kind: 'channel', guild: GUILD, channel: NOTIFY, parent: null }, payload: { kind: 'message', channel: NOTIFY, content: '답 ' + id, classification: 'safe_summary', replyTo: id } });

test('두 경보의 스레드 만들기가 번갈아 1분짜리 429를 받아도, 그사이 온 같은 채널의 답은 첫 휴지가 끝나면 나간다', async () => {
  const h = await setup();
  h.discord.retryAfter = 60;
  h.discord.fates.thread.push('lost', ...Array<Fate>(8).fill(429));
  await h.ingress.receive(group({ key: 'a', namespace: 'a' }));
  h.f.advance(1);
  await h.ingress.receive(group({ key: 'b', namespace: 'b' }));
  await h.publish();
  h.f.advance(1);
  await ask(h, '123');
  await h.publish();
  assert.ok(!h.discord.posts().includes('답 123'));
  h.f.advance(MINUTE);
  await h.publish();
  assert.ok(h.discord.posts().includes('답 123'));
  // 미룬 스레드도 끝내 열린다.
  await h.later(20);
  assert.deepEqual([h.discord.posts().length, h.discord.rooms().map(room => room.length)], [3, [2, 2]]);
});

test('여는 때가 지난 스레드 행이 여럿 밀려 있어도 뒤에 온 답은 휴지 한 번만 기다린다', async () => {
  const h = await setup();
  h.discord.retryAfter = 60;
  h.discord.fates.thread.push(...Array<Fate>(12).fill(429));
  for (const key of ['a', 'b', 'c', 'd']) { await h.ingress.receive(group({ key, namespace: key })); h.f.advance(1); }
  // 첫 답은 아직 한 번도 열어 보지 않은 행 셋보다, 둘째 답은 모두 미룬 뒤 때가 지난 행들보다 늦게 온다.
  await h.publish();
  await ask(h, '1');
  h.f.advance(MINUTE);
  await h.publish();
  assert.ok(h.discord.posts().includes('답 1'));
  for (let i = 0; i < 4; i++) { h.f.advance(MINUTE); await h.publish(); }
  h.f.advance(MINUTE - 1);
  await ask(h, '2');
  h.f.advance(1);
  await h.publish();
  assert.ok(h.discord.posts().includes('답 2'));
});

// 감독의 답과 그것을 보내는 실제 발송기. 게시자와 따로 도는 루프라 둘의 차례는 시험이 정한다.
async function olive(h: Awaited<ReturnType<typeof setup>>) {
  const { db, f } = h;
  await raiseExecutionGeneration(db, 3, f.now());
  const contents = new Map<string, Buffer>();
  const channel: ReplyChannel = { id: 1, open: () => true, execution: () => ({ known: false }), fetch: async (digest, offset) => {
    const bytes = contents.get(digest);
    return bytes ? { answered: true, reply: { in_reply_to: randomUUID(), candidate_digest: digest, offset, piece: { state: 'chunk', total: bytes.length, chunk_b64url: bytes.toString('base64url') } } }
      : { answered: false, cause: 'timeout' };
  } };
  const ledger = new FrontReplies({ db, now: f.now, log: () => {} });
  const protocol = new DiscordProtocol(h.discord.api, BOT, f.now);
  const sender = new FrontReplySender({ db, link: { replyChannel: () => channel }, gate: f.gate, store: f.store, discord: () => protocol, now: f.now, log: () => {} });
  let asked = 5000;
  return {
    // stuck이면 감독이 본문을 끝내 주지 않는다.
    async offer(text: string, { at = NOTIFY, stuck = false } = {}) {
      const messageId = String(asked++);
      await insertInput(db, { messageId, scope: { kind: 'channel', guild: GUILD, channel: at, parent: null }, actorId: f.policy.owner, sourceRef: 'front-raw/' + randomUUID(),
        sourceDigest: 'a'.repeat(64), receivedAt: f.now(), stopGeneration: 0 }, f.now());
      const { jobId } = (await inputByMessage(db, messageId))!;
      await settleJob(db, 'front_input_jobs', jobId, 'queued', f.now());
      const bytes = Buffer.from(JSON.stringify({ v: 1, text }));
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (!stuck) contents.set(digest, bytes);
      const body = { job_id: randomUUID(), input_job_id: jobId, purpose: 'answer', candidate_digest: digest, stop_generation: 0, execution_generation: 3 };
      assert.deepEqual(await ledger.receive({ job_id: body.job_id, action: 'reply_candidate', request_digest: digestOf(body) }, body), { state: 'pending' });
    },
    async send() { while (await sender.step()) { /* 지금 보낼 답이 없을 때까지 */ } },
  };
}
const SECOND = 1000;

test('두 경보의 스레드 만들기가 번갈아 1분짜리 429를 받아도, 그사이 온 발송함의 답과 감독의 답은 첫 휴지가 끝나면 나간다', async () => {
  const h = await setup();
  const o = await olive(h);
  h.discord.retryAfter = 60;
  h.discord.fates.thread.push(...Array<Fate>(8).fill(429));
  await h.ingress.receive(group({ key: 'a', namespace: 'a' }));
  await h.ingress.receive(group({ key: 'b', namespace: 'b' }));
  await h.publish();
  h.f.advance(250);
  await ask(h, '123');
  await o.offer('감독의 답');
  await h.publish();
  await o.send();
  assert.equal(h.discord.posts().length, 2);
  // 휴지가 끝난 뒤 게시자가 먼저 돈다.
  h.f.advance(MINUTE - 150);
  await h.publish();
  h.f.advance(250);
  await o.send();
  assert.deepEqual([h.discord.posts().slice(2), h.discord.creates.length], [['답 123', '감독의 답'], 1]);
  // 미룬 스레드도 끝내 열린다.
  await h.later(20);
  assert.deepEqual([h.discord.posts().length, h.discord.rooms().map(room => room.length)], [4, [2, 2]]);
});

test('스레드 여럿이 거듭 1분짜리 429를 받고 감독의 답 하나가 스스로 막혀 있어도, 다른 답은 저마다 휴지 한 번만 기다리고 스레드도 거듭 시도한다', async () => {
  const h = await setup();
  const o = await olive(h);
  h.discord.retryAfter = 60;
  h.discord.fates.thread.push(...Array<Fate>(100).fill(429));
  await o.offer('막힌 답', { stuck: true });
  for (const key of ['a', 'b', 'c', 'd']) await h.ingress.receive(group({ key, namespace: key }));
  const offered = new Map<string, number>();
  const waited: number[] = [];
  for (let second = 0; second < 15 * 60; second++) {
    if (second % 97 === 30) { offered.set('답 ' + second, second); await o.offer('답 ' + second); }
    await h.publish();
    await o.send();
    for (const text of h.discord.posts()) if (offered.has(text)) { waited.push(second - offered.get(text)!); offered.delete(text); }
    h.f.advance(SECOND);
  }
  assert.equal(waited.length, 9);
  assert.ok(Math.max(...waited) <= 62, waited.join());
  assert.ok(h.discord.creates.length >= 7, String(h.discord.creates.length));
});

test('서로 다른 네임스페이스의 경보 13개가 먼저 쌓이고 채널이 1분에 셋만 받아도, 발송함의 답과 감독의 답은 첫 휴지 뒤에 나가고 경보도 모두 나간다', async () => {
  const h = await setup();
  const o = await olive(h);
  h.discord.quota = { max: 3, global: false };
  const keys = Array.from({ length: 13 }, (_, i) => 'ns-' + i);
  for (const key of keys) await h.ingress.receive(group({ key, namespace: key }));
  await h.publish();
  h.f.advance(250);
  await ask(h, '123');
  await o.offer('감독의 답');
  await h.publish();
  await o.send();
  assert.equal(h.discord.posts().length, 3);
  h.f.advance(MINUTE - 150);
  await h.publish();
  h.f.advance(250);
  await o.send();
  assert.deepEqual(h.discord.posts().slice(3), ['답 123', '감독의 답']);
  for (let i = 0; i < 180; i++) { h.f.advance(5 * SECOND); await h.publish(); }
  const line = (key: string) => FIRED.replace('app', key);
  assert.deepEqual(h.discord.posts().filter(text => text.includes('경보')).sort(), keys.map(line).sort());
  assert.deepEqual(h.discord.rooms().map(room => room.slice(1)).sort(), keys.map(key => [line(key)]).sort());
});

for (const [label, prepare] of [
  ['여는 스레드', async () => {}],
  ['열린 스레드로 가는 울림', async (h, all) => { await h.publish(); await all({ severity: 'critical' }); }],
  ['열린 스레드로 가는 풀림', async (h, all) => { await h.publish(); await all({ status: 'resolved' }); }],
] as [string, (h: Awaited<ReturnType<typeof setup>>, all: (more: Alert) => Promise<void>) => Promise<void>][]) test('전체 429 뒤에도 다른 채널의 감독 답은 첫 휴지 뒤에 나간다: ' + label, async () => {
  const h = await setup();
  const o = await olive(h);
  const all = async (more: Alert) => { for (const key of ['a', 'b', 'c', 'd', 'e', 'f']) await h.ingress.receive(group({ key, namespace: key, ...more })); };
  await all({});
  for (let i = 0; i < 6; i++) await h.step();
  assert.equal(h.discord.posts().length, 6);
  await prepare(h, all);
  h.discord.quota = { max: 2, global: true };
  await h.publish();
  h.f.advance(250);
  await o.offer('다른 채널의 답', { at: 'fixture-chat' });
  await o.send();
  const answered = () => h.discord.messages.some(m => m.channel_id === 'fixture-chat');
  assert.ok(!answered());
  h.f.advance(MINUTE - 150);
  await h.publish();
  h.f.advance(250);
  await o.send();
  assert.ok(answered());
});

// 429를 받은 게시자가 휴지만 적고 멈춘다. 둘이면 서로 다른 행을 잡은 두 게시자가 차례로 적는다.
for (const pauses of [[120], [120, 1], [1, 120]]) test('휴지를 적은 직후 봇이 다시 떠도 답이 먼저 나간다(적은 휴지 ' + pauses.join('초, ') + '초)', async () => {
  const h = await setup();
  const o = await olive(h);
  for (const key of ['a', 'b', 'c']) await h.ingress.receive(group({ key, namespace: key }));
  for (let i = 0; i < 3; i++) await h.step();
  for (const _ of pauses) assert.equal((await h.f.store.claimDelivery())!.payload.kind, 'thread');
  for (const seconds of pauses) await h.f.store.recordRateLimit(new RateLimited(seconds * SECOND), NOTIFY);
  h.restart();
  h.f.advance(DEFAULTS.leaseMs);
  await h.f.store.expire();
  await o.offer('감독의 답');
  await h.publish();
  await o.send();
  h.f.advance(120 * SECOND - DEFAULTS.leaseMs + 100);
  await h.publish();
  assert.deepEqual([h.discord.posts().length, h.discord.creates], [3, []]);
  await o.send();
  assert.equal(h.discord.posts()[3], '감독의 답');
  h.f.advance(30 * SECOND);
  await h.publish();
  assert.deepEqual(h.discord.rooms().map(room => room.length), [2, 2, 2]);
});

for (const global of [false, true]) test('휴지가 끝나면 다른 글과 service 경보는 바로, 이름 경보는 30초 뒤에 나간다' + (global ? '(전체 휴지)' : ''), async () => {
  const h = await setup();
  const plain = new AlertIngress(h.f.store, h.f.gate);
  await h.ingress.receive(group());
  await h.f.store.recordRateLimit(new RateLimited(MINUTE, global), NOTIFY);
  h.f.advance(1);
  await plain.receive(group({ key: 'service', labels: { service: service.id } }));
  await ask(h, '123');
  h.f.advance(MINUTE - 2);
  await h.publish();
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[], []]);
  h.f.advance(1);
  await h.publish();
  assert.deepEqual([h.discord.posts(), h.discord.rooms().map(room => room.length)], [['답 123'], [2]]);
  h.f.advance(30 * SECOND - 1);
  await h.publish();
  assert.deepEqual(h.discord.posts(), ['답 123']);
  h.f.advance(1);
  await h.publish();
  assert.deepEqual([h.discord.posts(), h.discord.rooms()[1]], [['답 123', FIRED], ONE[0]]);
  // 끝난 휴지의 기록이 남아 있어도 그 뒤의 경보는 바로 나간다.
  await h.receive({ key: 'b', namespace: 'b' });
  assert.deepEqual([h.discord.posts().length, h.discord.rooms()[2]!.length], [3, 2]);
});

test('24시간 뒤 스레드를 읽는 요청이 429를 받아도, 휴지가 끝나면 감독의 답이 먼저 나가고 그 뒤에 읽는다', async () => {
  const h = await setup();
  const o = await olive(h);
  h.discord.retryAfter = 60;
  h.discord.fates.thread.push('lost');
  await h.receive();
  h.f.advance(DEFAULTS.unknownDeliveryMs);
  h.discord.getStatus = 429;
  await h.publish();
  await o.offer('감독의 답');
  h.f.advance(MINUTE + SECOND);
  await h.publish();
  assert.equal(h.discord.gets.length, 1);
  await o.send();
  assert.deepEqual(h.discord.posts(), [FIRED, '감독의 답']);
  h.discord.getStatus = undefined;
  h.f.advance(30 * SECOND);
  await h.publish();
  assert.deepEqual([h.discord.rooms(), h.discord.creates.length], [ONE, 1]);
});

for (const off of [false, true]) test('채널 글이 끝내 생기지 않으면 24시간 뒤 두 행이 닫히고, 다음 알림이 새로 연다(' + (off ? 'ref 끔' : 'ref 켬') + ')', async () => {
  const h = await setup(off);
  h.discord.fates.post.push('never');
  await h.receive();
  await h.receive();
  h.f.advance(DEFAULTS.unknownDeliveryMs - 3 * MINUTE);
  await h.later(1);
  assert.deepEqual(await h.states(), ['message:unknown', 'thread:pending']);
  await h.later(1);
  assert.deepEqual([await h.states(), h.discord.posts(), h.discord.creates], [['message:blocked', 'thread:blocked'], [], []]);
  await h.receive();
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED], ONE]);
});

test('스레드를 끝내 열지 못하면: 풀림은 채널에도 스레드에도 나가지 않고, 울림 알림마다 채널 글이 하나씩 는다', async () => {
  const h = await setup();
  h.discord.fates.thread.push(403, 403);
  await h.receive();
  await h.receive({ status: 'resolved' });
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED], []]);
  await h.receive();
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED, FIRED], []]);
  await h.receive();
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED, FIRED, FIRED], ONE]);
});

// ---- 이름으로 찾을 때 어긋나던 입력

test('앞 만들기가 거절된 뒤 90초 만에 다시 울린 만들기의 응답을 잃어도, 그 스레드에 첫 글이 나간다', async () => {
  const h = await setup(true);
  h.discord.fates.thread.push(403, 'lost');
  await h.receive({ name: 'AdGuardDown', severity: 'critical' });
  h.f.advance(90_000);
  await h.receive({ name: 'AdGuardDown', severity: 'critical' });
  await h.later(1);
  assert.deepEqual(h.discord.rooms(), [['AdGuardDown, 심각, app', 'AdGuardDown 경보가 울렸어요. (심각, 네임스페이스 app)']]);
});

test('다른 경보의 스레드를 같은 이름으로 고쳐도 그 스레드로 가지 않는다', async () => {
  const h = await setup(true);
  h.discord.fates.thread.push('lost', 'lost');
  await h.receive();
  await h.receive({ key: 'b', namespace: 'apps' });
  h.discord.threads[1]!.name = NAME;
  await h.later();
  assert.deepEqual(h.discord.rooms(), [[NAME, FIRED], [NAME, 'KubePodNotReady 경보가 울렸어요. (경고, 네임스페이스 apps)']]);
  assert.deepEqual((await h.states()).sort(), ['message:sent', 'message:sent', 'thread:sent', 'thread:sent']);
});

test('보낸 뒤 심각도와 ref 설정이 바뀌고 표식까지 같은 남의 스레드가 있어도 자기 글의 스레드로만 간다', async () => {
  const h = await setup(true);
  h.discord.fates.thread.push('lost');
  await h.receive();
  const row = (await h.db.query<Delivery>("SELECT * FROM outbox WHERE payload->>'kind'='thread'")).rows[0]!;
  h.discord.threads.unshift({ ...h.discord.threads[0]!, id: '1', owner_id: PERSON, name: 'homelab-' + deliveryMarker(row) });
  h.restart(false);
  await h.receive({ severity: 'critical' });
  await h.later();
  assert.deepEqual(h.discord.rooms(), [['homelab-' + deliveryMarker(row)], [NAME, 'KubePodNotReady 경보가 울렸어요. (심각, 네임스페이스 app)']]);
  assert.ok(!h.discord.gets.some(path => path.includes('/threads/')));
});

// before: 앞 이미지가 unknown으로 남긴 행에서 시작한다.
for (const before of [false, true]) {
  const label = before ? '앞 이미지가 모름으로 남긴 행' : '응답을 잃은 행';
  test(label + ': 첫 대조 전에 더 늦은 모름이 상한만큼 쌓여도 그 스레드를 쓴다', async () => {
    const h = await setup(true);
    h.discord.fates.thread.push('lost');
    await h.receive();
    if (before) await h.makeUnknown();
    h.f.advance(1);
    await h.others(DEFAULTS.maxUnknownDeliveries, 'unknown');
    await h.f.store.expire();
    await h.later(1);
    await h.receive();
    assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED], ONE]);
  });
  test(label + ': 24시간 꺼져 있다 떠도 닫기 전에 읽어 그 스레드를 쓴다', async () => {
    const h = await setup(true);
    h.discord.fates.thread.push('lost');
    await h.receive();
    if (before) await h.makeUnknown();
    h.f.advance(DEFAULTS.unknownDeliveryMs + MINUTE);
    h.restart();
    // 읽지 못하는 동안에는 기한이 지났어도 닫지 않는다.
    h.discord.getStatus = 403;
    await h.f.store.expire();
    await h.later();
    assert.deepEqual(await h.states(), ['message:sent', 'thread:pending']);
    h.discord.getStatus = undefined;
    await h.later();
    await h.receive();
    // 기한이 지난 행은 다시 만들지 않고 읽기만 한다.
    assert.deepEqual([h.discord.posts(), h.discord.rooms(), h.discord.creates.length], [[FIRED], ONE, 1]);
  });
}

test('24시간이 지나도록 열지 못했고 읽어도 없으면 닫고, 다음 알림이 글과 스레드를 새로 연다', async () => {
  const h = await setup();
  h.discord.fates.thread.push('never', 500);
  await h.receive();
  h.f.advance(DEFAULTS.unknownDeliveryMs - MINUTE);
  await h.publish();
  assert.deepEqual([await h.states(), h.discord.gets], [['message:sent', 'thread:pending'], []]);
  h.f.advance(MINUTE);
  await h.publish();
  assert.deepEqual([await h.states(), h.discord.gets.length, h.discord.creates.length], [['message:sent', 'thread:blocked'], 1, 2]);
  await h.receive();
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED, FIRED], ONE]);
});

test('발송 시작을 적고 요청을 보내기 전에 죽어도, 다시 뜬 봇이 같은 글에서 연다. 되풀이 알림이 와도 글과 스레드는 하나다', async () => {
  const h = await setup();
  await h.ingress.receive(group());
  await h.step();
  const row = (await h.f.store.claimDelivery())!;
  await h.f.store.openFrom(row);
  assert.equal(await h.f.store.dispatchDelivery(row), 'dispatched');
  h.restart();
  h.f.advance(DEFAULTS.leaseMs);
  await h.f.store.expire();
  for (let i = 0; i < 7; i++) { await h.later(1); await h.receive(); h.f.advance(4 * 60 * MINUTE); }
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED], ONE]);
});

// ---- 원글이 닫힐 때

for (const [label, close] of [
  ['거절', async h => { h.discord.fates.post.push(403); await h.step(); }],
  ['발송 직전의 철회', async h => {
    const row = (await h.f.store.claimDelivery())!;
    await h.db.query("INSERT INTO denied_actors VALUES ($1,0)", [h.f.policy.owner]);
    assert.equal(await h.f.store.dispatchDelivery(row), 'blocked');
    await h.db.query('DELETE FROM denied_actors');
  }],
  ['24시간 만료', async h => { h.discord.fates.post.push('never'); await h.step(); h.f.advance(DEFAULTS.unknownDeliveryMs); await h.f.store.expire(); }],
  ['모름 상한', async h => { h.discord.fates.post.push('never'); await h.step(); h.f.advance(1); await h.others(DEFAULTS.maxUnknownDeliveries, 'unknown'); await h.f.store.expire(); }],
] as [string, (h: Awaited<ReturnType<typeof setup>>) => Promise<void>][]) test('채널 글이 닫히면(' + label + ') 기다리던 스레드도 함께 닫혀, 바로 온 같은 울림이 새로 연다', async () => {
  const h = await setup();
  await h.ingress.receive(group());
  await close(h);
  assert.deepEqual(await h.states(), ['message:blocked', 'thread:blocked']);
  await h.receive();
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED], ONE]);
});

test('채널 글이 거절된 경보는 받는 수에 남지 않는다', async () => {
  const h = await setup();
  await h.ingress.receive(group());
  h.f.advance(1);
  await h.others(DEFAULTS.maxQueue - 1, 'pending');
  h.discord.fates.post.push(403);
  await h.step();
  await h.ingress.receive(group({ key: 'b', namespace: 'b' }));
  await assert.rejects(h.ingress.receive(group({ key: 'c', namespace: 'c' })), /alert_queue_full/);
});

// ---- 열린 스레드 안의 글이 막힐 때

for (const [label, fates] of [
  ['429가 거듭됨', Array<Fate>(DEFAULTS.maxRetries + 1).fill(429)], ['403', [403]],
] as [string, Fate[]][]) test('스레드의 첫 글이 막히면(' + label + ') 다음 울림은 같은 스레드에 글을 보낸다', async () => {
  const h = await setup();
  h.discord.fates.post.push('ok', ...fates);
  await h.receive();
  for (let i = 0; i < DEFAULTS.maxRetries; i++) { h.f.advance(MINUTE); await h.publish(); }
  assert.deepEqual([h.discord.fates.post, h.discord.rooms()], [[], [[NAME]]]);
  h.f.advance(MINUTE);
  await h.receive();
  await h.receive({ status: 'resolved' });
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED], [[NAME, FIRED, RESOLVED]]]);
});

for (const expired of [false, true]) test('지운 스레드로 가던 울림은 다음 알림을 기다리지 않고 새 채널 글과 새 스레드로 나간다' + (expired ? '(그 전에 풀림이 모름으로 만료됨)' : ''), async () => {
  const h = await setup();
  await h.receive();
  if (expired) h.discord.fates.post.push('lost');
  await h.receive({ status: 'resolved' });
  h.discord.close(h.discord.threads[0]!.id);
  if (expired) { h.f.advance(DEFAULTS.unknownDeliveryMs); await h.later(1); }
  await h.receive({ severity: 'critical' });
  const again = 'KubePodNotReady 경보가 울렸어요. (심각, 네임스페이스 app)';
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED, again], [['KubePodNotReady, 심각, app', again]]]);
  await h.receive({ severity: 'critical', status: 'resolved' });
  assert.deepEqual(h.discord.rooms(), [['KubePodNotReady, 심각, app', again, again.replace('울렸', '풀렸')]]);
});

test('지운 스레드로 울림 둘이 밀려 있어도 새 글과 새 스레드는 하나이고 마지막 울림을 싣는다', async () => {
  const h = await setup();
  await h.receive();
  h.discord.close(h.discord.threads[0]!.id);
  const more = { also: [{ alertname: 'OOMKilled', severity: 'warning', namespace: 'app' }] };
  await h.ingress.receive(group({ severity: 'critical' }));
  h.f.advance(1);
  await h.ingress.receive(group(more));
  await h.publish();
  const both = FIRED + '\nOOMKilled 경보가 울렸어요. (경고, 네임스페이스 app)';
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED, FIRED + ' 외 1건'], [[NAME, both]]]);
});

test('다시 보낸 울림이 또 404면 거기서 멈추고, 다음 울림이 새로 연다', async () => {
  const h = await setup();
  h.discord.fates.post.push('ok', 404, 'ok', 404);
  await h.receive();
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED, FIRED], [[NAME], [NAME]]]);
  await h.receive();
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED, FIRED, FIRED], [[NAME], [NAME], [NAME, FIRED]]]);
});

test('지운 스레드로 풀림만 가면 새로 열지 않고, 울림과 풀림이 함께 밀려 있었으면 채널에 울림, 새 스레드에 풀림이 남는다', async () => {
  const h = await setup();
  await h.receive();
  h.discord.close(h.discord.threads[0]!.id);
  await h.receive({ status: 'resolved' });
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED], []]);
  await h.receive();
  h.discord.close(h.discord.threads[0]!.id);
  await h.ingress.receive(group({ severity: 'critical' }));
  h.f.advance(1);
  await h.ingress.receive(group({ severity: 'critical', status: 'resolved' }));
  await h.publish();
  assert.deepEqual([h.discord.posts().slice(2), h.discord.rooms()], [['KubePodNotReady 경보가 울렸어요. (심각, 네임스페이스 app)'],
    [['KubePodNotReady, 심각, app', 'KubePodNotReady 경보가 풀렸어요. (심각, 네임스페이스 app)']]]);
});

// 묶는 라벨이 바뀌어 두 묶음의 채널 글이 같아졌을 때.
test('같은 문구의 채널 글 두 건이 함께 응답을 잃어도 풀림은 다른 묶음의 스레드로 가지 않는다', async () => {
  const h = await setup(true);
  h.discord.fates.post.push('lost', 'lost');
  await h.ingress.receive(group({ key: 'a' }));
  await h.ingress.receive(group({ key: 'b' }));
  await h.publish();
  h.restart();
  await h.later();
  assert.deepEqual(h.discord.rooms(), []);
  h.f.advance(DEFAULTS.unknownDeliveryMs);
  await h.later(1);
  await h.receive({ key: 'a' });
  await h.receive({ key: 'b' });
  await h.receive({ key: 'b', status: 'resolved' });
  // 스레드의 차례는 새 울림의 차례와 같다.
  assert.deepEqual(h.discord.rooms(), [[NAME, FIRED], [NAME, FIRED, RESOLVED]]);
});

test('이름이 같은 두 묶음의 스레드가 둘 다 응답을 잃어도 풀림은 저마다의 스레드로 간다', async () => {
  const h = await setup(true);
  h.discord.fates.thread.push('lost', 'lost');
  await h.receive({ key: 'a' });
  await h.receive({ key: 'b' });
  await h.later();
  assert.deepEqual(h.discord.rooms(), [...ONE, ...ONE]);
  await h.receive({ key: 'b', status: 'resolved' });
  assert.deepEqual(h.discord.rooms(), [...ONE, [NAME, FIRED, RESOLVED]]);
});

// ---- 옛 행, 상한, 세기

test('채널 글 없이 저장된 옛 행: 표식 이름으로 열고 찾으며, 확정된 스레드는 이어지고 채널 글을 더하지 않는다', async () => {
  const h = await setup(true);
  await h.ingress.receive(group());
  await h.makeOld();
  h.discord.fates.thread.push('lost');
  await h.publish();
  const [old] = h.discord.threads;
  assert.match(old!.name, /^KubePodNotReady, 경고, app homelab-[0-9a-f]{24}$/);
  assert.deepEqual(h.discord.creates, ['/channels/' + NOTIFY + '/threads']);
  // 옛 행이 모름인 사이 새 행의 경보가 함께 나간다.
  await h.receive({ key: 'b' });
  await h.later(1);
  await h.receive({ status: 'resolved' });
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], [[FIRED], [[old!.name, FIRED, RESOLVED], [NAME, FIRED]]]);
});

test('받는 수: 경보마다 한 자리만 써서 100건까지 받고, 채널 글만 나간 뒤에도 자리는 늘지 않는다', async () => {
  const h = await setup();
  const receive = (i: number) => h.ingress.receive(group({ key: String(i), namespace: 'app-' + i }));
  for (let i = 0; i < DEFAULTS.maxQueue; i++) await receive(i);
  await assert.rejects(receive(DEFAULTS.maxQueue), /alert_queue_full/);
  for (let i = 0; i < DEFAULTS.maxQueue; i++) await h.step();
  assert.deepEqual([h.discord.posts().length, h.discord.threads.length], [DEFAULTS.maxQueue, 0]);
  await assert.rejects(receive(DEFAULTS.maxQueue), /alert_queue_full/);
  await h.publish();
  await receive(DEFAULTS.maxQueue);
  await h.publish();
  assert.deepEqual([h.discord.posts().length, h.discord.threads.length], [DEFAULTS.maxQueue + 1, DEFAULTS.maxQueue + 1]);
});

test('같은 ID가 스레드 행에 적혀도 채널 글을 작성자로 찾은 결과는 그 글로 센다', async () => {
  const h = await setup(true);
  await h.receive();
  h.f.advance(SENT_LOOKUP.waitMs + SENT_LOOKUP.skewMs);
  await h.lookup().step();
  assert.match(h.lookup().metrics(), /posts_total\{kind="outbox_plain",by="response",nonce="missing",reason="timeout",author="same"\} 2\n/);
});
