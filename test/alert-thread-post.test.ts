import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { AlertIngress } from '../src/alerts.js';
import { DEFAULTS } from '../src/contracts.js';
import { discordHttpApi, DiscordProtocol } from '../src/discord-protocol.js';
import { deliveryMarker, DiscordPublisher } from '../src/discord.js';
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
    if (fate === 429) return Response.json({ message: 'You are being rate limited.', retry_after: 1, global: false }, { status: 429 });
    return undefined;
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
  readonly api = discordHttpApi('fixture-token', async (url, init) => {
    const target = new URL(String(url));
    const path = target.pathname.slice('/api/v10'.length);
    const [, channel, message, kind] = /^\/channels\/([^/]+)(?:\/messages\/([^/]+))?(?:\/(messages|threads))?$/.exec(path) ?? [];
    if (init!.method === 'GET') {
      this.gets.push(path);
      if (this.getStatus !== undefined) return this.getStatus === 429 ? this.#refuse(429)! : this.#error(this.getStatus, 0, 'error');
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
    if (init!.method === 'POST' && kind === 'messages') {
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
  const boot = (off: boolean) => {
    const protocol = new DiscordProtocol(discord.api, BOT, f.now);
    const lookup = off ? new SentLookup({ db, discord: () => protocol, store: f.store, online: () => true, now: f.now, log }) : undefined;
    return { lookup, publisher: new DiscordPublisher(f.store, f.gate, protocol, log, true, false, lookup, off) };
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
  for (const message of h.discord.messages.filter(m => m.type === 0)) assert.equal(/\n-# ref:[0-9a-f]{24}$/.test(message.content), !off);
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
    h.f.advance(Number(at) - h.f.now());
    await h.receive();
  }
  // 429면 Discord가 알려 준 1초 뒤에 간격을 더한다.
  assert.deepEqual(waits.map(wait => wait - (fate === 429 ? 1 : 0)), [1, 2, 4, 8, 16, 32, 60]);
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
  h.f.advance(1000);
  await h.step();
  assert.deepEqual(h.discord.posts(), [FIRED, 'KubePodNotReady 경보가 울렸어요. (경고, 네임스페이스 b)']);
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

for (const [label, fates, open] of [
  ['429가 거듭됨', Array<Fate>(DEFAULTS.maxRetries + 1).fill(429), 1], ['403', [403], 1], ['스레드가 지워져 404', [404], 2],
] as [string, Fate[], number][]) test('스레드의 첫 글이 막히면(' + label + ') 다음 울림은 ' + (open === 1 ? '같은 스레드에 글을 보낸다' : '글과 스레드를 새로 연다'), async () => {
  const h = await setup();
  h.discord.fates.post.push('ok', ...fates);
  await h.receive();
  for (let i = 0; i < DEFAULTS.maxRetries; i++) { h.f.advance(MINUTE); await h.publish(); }
  assert.deepEqual([h.discord.fates.post, h.discord.rooms()], [[], [[NAME]]]);
  h.f.advance(MINUTE);
  await h.receive();
  await h.receive({ status: 'resolved' });
  const filled = [NAME, FIRED, RESOLVED];
  assert.deepEqual([h.discord.posts(), h.discord.rooms()], open === 1 ? [[FIRED], [filled]] : [[FIRED, FIRED], [[NAME], filled]]);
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
