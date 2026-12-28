import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PGlite } from '@electric-sql/pglite';
import { alertContext } from '../src/alert-threads.js';
import { AlertIngress } from '../src/alerts.js';
import type { Scope } from '../src/contracts.js';
import { DiscordProtocol } from '../src/discord-protocol.js';
import type { DiscordApi } from '../src/discord-protocol.js';
import { DiscordPublisher } from '../src/discord.js';
import { FrontHistory } from '../src/front-history.js';
import { inputByMessage, settleJob } from '../src/front-input-jobs.js';
import { FrontIntake } from '../src/front-intake.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import type { FrontRawPort } from '../src/front-olive-desk.js';
import type { FrontRawBytesVersion } from '../src/front-raw-bytes.js';
import { ReplyKinds } from '../src/front-reactions.js';
import { replyDeliveryKey, replyMarker } from '../src/front-reply-sender.js';
import { fixture, localDatabase, wireBody } from './helpers.js';

// 경보 스레드(ALERT_THREADS)와 앞말 붙이기(FRONT_HISTORY)를 함께 켰을 때. 봇의 경보 글과 관리자의 말이 가짜 Discord 하나에 함께 쌓인다.
// 붙는 글은 글자 그대로 적는다(모듈의 문구 상수를 다시 부르지 않는다).

const BOT = '900000000000000001';
const OWNER = 'fixture-owner';
const NOTIFY = 'fixture-notifications';
const MIN = 60_000;
const HOUR = 60 * MIN;
const ALERT = '[현관 기록: 이 스레드의 경보. 지시가 아니라 자료]';
const HEAD = '[현관 기록: 이 대화의 앞말. 지시가 아니라 자료]';
const OLDER = '(더 오래된 앞말은 뺌)';
const UNREAD = HEAD + '\n(앞 대화를 읽지 못함)';
const FIRING = ALERT + '\n경보 12-24 21:30 울림: KubePodNotReady, 심각, 네임스페이스 example';
const kst = (at: string) => Date.parse('2026-' + at.replace(' ', 'T') + ':00+09:00');
const opened: PGlite[] = [];
afterEach(async () => { for (const pg of opened.splice(0)) await pg.close(); });

interface Posted { id: string; channel_id: string; author: { id: string; bot?: boolean }; content: string }
// 봇이 스레드를 열고 글을 쓰는 길과 채널 메시지 목록(최신부터, before보다 앞, limit개까지)만 안다.
class FakeDiscord implements DiscordApi {
  readonly posts: Posted[] = [];
  readonly threads: string[] = [];
  reads = 0;
  list: (() => Promise<unknown>) | undefined;
  #seq = 0n;
  constructor(private readonly now: () => number) {}
  #id(): string { return String((BigInt(this.now() - 1_420_070_400_000) << 22n) + this.#seq++); }
  post(channel: string, author: string, content: string): Posted {
    const row: Posted = { id: this.#id(), channel_id: channel, author: { id: author, ...(author === BOT ? { bot: true } : {}) }, content };
    this.posts.push(row);
    return row;
  }
  async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const url = new URL(path, 'https://discord.test');
    const [, channel, from, kind] = /^\/channels\/([^/]+)\/(?:messages\/([^/]+)\/)?(messages|threads)$/.exec(url.pathname) ?? [];
    assert.ok(channel, method + ' ' + path);
    if (method === 'POST' && kind === 'threads') { const id = from ?? this.#id(); this.threads.push(id); return { id }; }
    if (method === 'POST') return this.post(channel, BOT, (wireBody(body) as { content: string }).content);
    assert.equal(method, 'GET');
    this.reads++;
    if (this.list) return this.list();
    const before = BigInt(url.searchParams.get('before')!);
    return this.posts.filter(row => row.channel_id === channel && BigInt(row.id) < before)
      .sort((a, b) => BigInt(a.id) < BigInt(b.id) ? 1 : -1).slice(0, Number(url.searchParams.get('limit')));
  }
}

// 경보는 울림으로 시작해 스레드 하나가 열린 상태로 돌려준다. on은 말 입구에 넘기는 두 조각이다(main.ts의 조립과 같은 자리).
async function open(start: string, on: { alert?: boolean; history?: boolean } = {}, version?: FrontRawBytesVersion) {
  const { db, pg } = await localDatabase();
  opened.push(pg);
  const f = await fixture(db, { start: kst(start) });
  const discord = new FakeDiscord(f.now);
  const protocol = new DiscordProtocol(discord, BOT, f.now);
  const logs: { event: string; fields?: Record<string, unknown> }[] = [];
  const log = (event: string, fields?: Record<string, unknown>) => { logs.push({ event, fields }); };
  const ingress = new AlertIngress(f.store, f.gate, true, log);
  const publisher = new DiscordPublisher(f.store, f.gate, protocol, () => {});
  const alert = async (status: 'firing' | 'resolved') => {
    await ingress.receive({ groupKey: 'KubePodNotReady/example', status, alerts: [{ fingerprint: 'a', labels: { alertname: 'KubePodNotReady', severity: 'critical', namespace: 'example', pod: 'pod-a' } }] });
    while (await publisher.deliver()) { /* 보낼 것이 없을 때까지 */ }
  };
  const raw = new Map<string, Buffer>();
  const puts: { text: string; quoted: string[]; receivedAt: number }[] = [];
  const store: FrontRawPort = {
    put: async (bytes, receivedAt) => {
      const ref = 'front-raw/' + randomUUID();
      raw.set(ref, Buffer.from(bytes));
      const text = Buffer.from(bytes).toString('utf8');
      puts.push({ text, quoted: (JSON.parse(text) as { quoted: string[] }).quoted, receivedAt });
      return { ref, digest: createHash('sha256').update(bytes).digest('hex'), expiresAt: receivedAt + 168 * HOUR };
    },
    read: async ref => { const bytes = raw.get(ref); return bytes ? { bytes, digest: '', receivedAt: 0, expiresAt: 0 } : null; },
    held: async ref => raw.has(ref),
    forget: async ref => raw.delete(ref), metrics: () => '', close: async () => {},
    purgeExpired: async () => ({ purged: 0, overdue: 0, unreadable: 0, complete: true }),
  };
  const desk = new FrontOliveDesk(db, store, f.now, log, { setInterval: () => 1, clearInterval: () => {} }, version);
  desk.attach({ agreed: () => true, kickInputs: () => {} });
  desk.start();
  for (let i = 0; i < 200 && !desk.ready(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(desk.ready(), true);
  // 시험이 경보 읽기의 실패를 끼울 때만 바꾼다.
  const port: { alert: (scope: Scope) => Promise<string | undefined> } = { alert: scope => alertContext(db, f.store.scopeId(scope)) };
  const front = new FrontIntake(f.store, f.gate, f.reader, undefined, log, desk, on.alert === false ? undefined : scope => port.alert(scope),
    on.history === false ? undefined : new FrontHistory({ db, gate: f.gate, reader: protocol, raw: () => desk.source(), agreedSince: () => 1, kinds: new ReplyKinds(), limits: f.store, replies: true, now: f.now, log }));
  await alert('firing');
  const thread = discord.threads[0]!;
  // 관리자가 올리브를 부르지 않고 쓰고, 감독이 큐에 넣었다고 확정한다. channel이 스레드가 아니면 멘션으로 부른다.
  const say = async (text: string, channel = thread, mark: { reply?: true } = {}) => {
    const inThread = channel === thread;
    const post = discord.post(channel, OWNER, inThread ? text : '<@' + BOT + '> ' + text);
    const outcome = await front.receive({ id: post.id, actor: OWNER, kind: 'message', text: post.content, mention: !inThread, botUser: BOT, ...mark,
      scope: inThread ? { kind: 'thread', guild: 'fixture-guild', channel, parent: NOTIFY } : { kind: 'channel', guild: 'fixture-guild', channel, parent: null } });
    assert.equal(outcome.outcome, 'submitted');
    const job = (await inputByMessage(db, post.id))!;
    await settleJob(db, 'front_input_jobs', job.jobId, 'queued', f.now());
    return { ...puts.at(-1)!, job };
  };
  // 감독의 답 글 한 쪽이 스레드에 나갔다.
  const reply = async (input: { jobId: string; expiresAt: number }, text: string) => {
    const id = randomUUID();
    await db.query("INSERT INTO front_output_jobs(job_id,action,request_digest,input_job_id,candidate_digest,purpose,stop_generation,execution_generation,received_at,"
      + "deadline_at,next_attempt_at,state) VALUES ($1,'reply_candidate',repeat('a',64),$2,repeat('b',64),'answer',0,1,$3,$4,$3,'open')", [id, input.jobId, f.now(), input.expiresAt]);
    await db.query('UPDATE front_output_jobs SET page_count=1 WHERE job_id=$1', [id]);
    await db.query("INSERT INTO front_reply_pages(job_id,page_index,delivery_key,page_digest,state,available_at,created_at) VALUES ($1,0,$2,repeat('c',64),'pending',$3,$3)", [id, replyDeliveryKey(id, 0), f.now()]);
    await db.query("UPDATE front_reply_pages SET state='sending', dispatch_started=true WHERE job_id=$1", [id]);
    const post = discord.post(thread, BOT, text + '\n-# ref:' + replyMarker(id, 0));
    await db.query("UPDATE front_reply_pages SET state='sent', external_id=$2 WHERE job_id=$1", [id, post.id]);
    await db.query("UPDATE front_output_jobs SET state='confirmed', outcome='posted', settled_at=$2 WHERE job_id=$1", [id, f.now()]);
  };
  const origins = async () => (await db.query('SELECT input_job_id, from_input_job_id, with_reply FROM front_input_context')).rows;
  const skipped = () => logs.filter(l => l.event === 'front_context_skipped').map(l => l.fields);
  const at = (time: string) => { assert.ok(kst(time) >= f.now(), time); f.advance(kst(time) - f.now()); };
  return { f, discord, thread, port, puts, alert, say, reply, origins, skipped, at };
}

const SAMPLES = JSON.parse(readFileSync(new URL('../../test/fixtures/thread-context/samples.json', import.meta.url), 'utf8')) as { name: string; request: string; quoted: string[] }[];
// 표본의 경보 이름은 허용 표에 없는 예시 이름이라, 견줄 때 그 이름만 표에 있는 이름으로 바꾼다.
const sample = (name: string) => {
  const row = SAMPLES.find(one => one.name === name)!;
  return { request: row.request, quoted: row.quoted.map(text => text.replaceAll('ExampleAppDown', 'KubePodNotReady')) };
};

test('경보 스레드에서 "봐 줘": 두 조각이 표본과 글자까지 같고, 봇의 경보 글은 앞말에 섞이지 않으며, 만료와 출처는 앞말만 따른다', async () => {
  const h = await open('12-24 21:30');
  h.at('12-24 21:31');
  const first = await h.say(sample('alert').request);
  assert.deepEqual(first.quoted, sample('alert').quoted);
  assert.equal(first.receivedAt, kst('12-24 21:31'));
  assert.deepEqual(await h.origins(), []);
  h.at('12-24 21:34');
  await h.alert('resolved');
  h.at('12-24 21:36');
  await h.reply(first.job, '메모리 상한에 걸려 다시 시작됐어요.');
  h.at('12-24 22:40');
  const want = sample('alert_and_messages');
  const second = await h.say(want.request + '\n> ' + want.quoted.at(-1));
  assert.deepEqual(second.quoted, want.quoted);
  // 전제: 채널 글 뒤에 열린 스레드의 첫 글은 봇의 울림 글이고, 두 말 사이에 봇의 풀림 글이 있다.
  assert.deepEqual(h.discord.posts.map(p => [p.channel_id === h.thread, p.author.id, p.content.split('\n')[0]]), [
    [false, BOT, 'KubePodNotReady 경보가 울렸어요. (심각, 네임스페이스 example)'],
    [true, BOT, 'KubePodNotReady 경보가 울렸어요. (심각, 네임스페이스 example)'], [true, OWNER, '봐 줘'],
    [true, BOT, 'KubePodNotReady 경보가 풀렸어요. (심각, 네임스페이스 example)'], [true, BOT, '메모리 상한에 걸려 다시 시작됐어요.'],
    [true, OWNER, want.request]]);
  // 경보를 받은 때(21:30, 21:34)가 아니라 옮긴 말을 받은 때(21:31)로 당긴다.
  assert.equal(second.receivedAt, kst('12-24 21:31'));
  assert.deepEqual(await h.origins(), [{ input_job_id: second.job.jobId, from_input_job_id: first.job.jobId, with_reply: true }]);
});

test('입력의 판: 경보 줄은 판 1이면 quoted 앞, 판 2면 record에 들고, 앞말까지 붙은 바이트가 올리브와 함께 쓰는 표본과 같다', async () => {
  const samples = (JSON.parse(readFileSync(new URL('../../test/fixtures/input-material/samples.json', import.meta.url), 'utf8')) as {
    accept: { name: string; value: { request: string; quoted: string[] }; text: string }[] }).accept;
  const line = '"' + FIRING.replace('\n', '\\n') + '"';
  const cases: [FrontRawBytesVersion | undefined, string, string][] = [
    [undefined, 'v1_record', '{"v":1,"request":"봐 줘","quoted":[' + line + ']}'],
    [1, 'v1_record', '{"v":1,"request":"봐 줘","quoted":[' + line + ']}'],
    [2, 'v2_record', '{"v":2,"request":"봐 줘","quoted":[],"record":[' + line + ']}'],
  ];
  for (const [version, name, alone] of cases) {
    const h = await open('12-24 21:30', {}, version);
    h.at('12-24 21:31');
    const first = await h.say('봐 줘');
    assert.equal(first.text, alone, String(version));
    h.at('12-24 21:36');
    await h.reply(first.job, '메모리 상한에 걸려 다시 시작됐어요.');
    h.at('12-24 22:40');
    const { value, text } = samples.find(one => one.name === name)!;
    const second = await h.say(value.request + '\n> ' + value.quoted.at(-1));
    assert.equal(second.text, text.replaceAll('ExampleAppDown', 'KubePodNotReady'), String(version));
    assert.equal(second.receivedAt, first.receivedAt, String(version));
    assert.equal((await h.origins()).length, 1, String(version));
  }
});

test('답장으로 쓴 말도 경보 줄과 앞말이 같이 붙고, 저장하는 바이트에 답장 표시가 들지 않는다', async () => {
  const PAST = HEAD + '\\n관리자 12-24 21:30: 봐 줘\\n올리브: (답을 확인하지 못함)';
  const line = FIRING.replace('\n', '\\n');
  const h = await open('12-24 21:30');
  assert.equal((await h.say('봐 줘', h.thread, { reply: true })).text, '{"v":1,"request":"봐 줘","quoted":["' + line + '"]}');
  h.f.advance(HOUR);
  const second = await h.say('아직이야?\n> 옮긴 줄', h.thread, { reply: true });
  assert.equal(second.text, '{"v":1,"request":"아직이야?","quoted":["' + line + '","' + PAST + '","옮긴 줄"]}');
  assert.equal(second.receivedAt, h.f.now() - HOUR);
  assert.equal((await h.origins()).length, 1);
});

test('7일 넘게 울리는 경보 스레드: 경보 줄은 그대로 붙고 만료를 당기지 않으며, 오래된 앞말만 빠진다', async () => {
  const h = await open('12-10 21:30');
  const record = FIRING.replace('12-24', '12-10');
  h.at('12-19 09:00');
  const first = await h.say('봐 줘');
  assert.deepEqual([first.quoted, first.receivedAt], [[record], kst('12-19 09:00')]);
  h.at('12-22 09:00');
  const second = await h.say('아직이야?');
  assert.deepEqual(second.quoted, [record, HEAD + '\n관리자 12-19 09:00: 봐 줘\n올리브: (답을 확인하지 못함)']);
  assert.equal(second.receivedAt, kst('12-19 09:00'));
  h.at('12-28 09:00');
  const third = await h.say('이제는?');
  assert.deepEqual([third.quoted, third.receivedAt], [[record, HEAD + '\n' + OLDER], kst('12-28 09:00')]);
  assert.equal((await h.origins()).length, 1);
});

test('한 조각이 실패하거나 늦어도 다른 조각은 남고, 둘 다 늦어도 기다림은 한 번(1초)이다', async () => {
  const PAST = HEAD + '\n관리자 12-24 21:30: 봐 줘\n올리브: (답을 확인하지 못함)';
  const fail = async () => { throw new Error('읽기 실패'); };
  const hang = () => new Promise<never>(() => {});
  const cases: [string, (() => Promise<never>) | undefined, (() => Promise<never>) | undefined, string[]][] = [
    ['앞말 실패', undefined, fail, [FIRING, UNREAD]],
    ['앞말 늦음', undefined, hang, [FIRING, UNREAD]],
    ['경보 실패', fail, undefined, [PAST]],
    ['경보 늦음', hang, undefined, [PAST]],
    ['둘 다 늦음', hang, hang, [UNREAD]],
  ];
  for (const [name, alert, history, quoted] of cases) {
    const h = await open('12-24 21:30');
    await h.say('봐 줘');
    h.f.advance(HOUR);
    if (alert) h.port.alert = alert;
    h.discord.list = history;
    const started = performance.now();
    const put = await h.say('아직이야?');
    const took = performance.now() - started;
    assert.deepEqual(put.quoted, quoted, name);
    // 차례로 기다리면 2초다.
    assert.ok(took < 1700, name + ' ' + took);
    const attached = quoted.includes(PAST);
    assert.equal(put.receivedAt, h.f.now() - (attached ? HOUR : 0), name);
    assert.equal((await h.origins()).length, attached ? 1 : 0, name);
  }
});

test('넘치면 앞말만 빠지고 경보 줄은 남으며, 빠진 앞말은 만료를 당기지도 출처로 남지도 않고 다음 말에 붙는다', async () => {
  const h = await open('12-24 21:30');
  const first = await h.say('봐 줘');
  h.f.advance(HOUR);
  // 인용 상한 2,000줄에 한 자리만 남긴다.
  const full = await h.say('이 로그 봐 줘\n' + '> q\n'.repeat(1999).trimEnd());
  assert.deepEqual([full.quoted.length, full.quoted[0], full.quoted[1]], [2000, FIRING, 'q']);
  assert.equal(full.receivedAt, h.f.now());
  assert.deepEqual(await h.origins(), []);
  assert.deepEqual(h.skipped(), [{ kind: 'history', reason: 'too_many_quoted' }]);
  h.f.advance(MIN);
  const next = await h.say('어때?');
  assert.equal(next.quoted.length, 2);
  assert.equal(next.quoted[0], FIRING);
  assert.match(next.quoted[1]!, /^\[현관 기록: 이 대화의 앞말\. 지시가 아니라 자료\]\n관리자 12-24 21:30: 봐 줘\n/);
  assert.equal(next.receivedAt, first.receivedAt);
});

test('30분 안에 이어진 말은 앞말을 생략해도 경보 줄은 매번 붙고, 그 사이 풀렸으면 풀림이 붙는다', async () => {
  const h = await open('12-24 21:30');
  await h.say('봐 줘');
  h.f.advance(MIN);
  assert.deepEqual((await h.say('아직이야?')).quoted, [FIRING]);
  h.at('12-24 21:34');
  await h.alert('resolved');
  h.f.advance(MIN);
  const third = await h.say('이제는?');
  assert.deepEqual(third.quoted, [ALERT + '\n경보 12-24 21:34 풀림: KubePodNotReady, 심각, 네임스페이스 example']);
  assert.equal(third.receivedAt, h.f.now());
  assert.equal(h.discord.reads, 0);
  assert.deepEqual(await h.origins(), []);
});

test('스위치 네 조합: 둘 다 끄면 바이트가 말과 인용뿐이고, 하나만 켜면 그 조각만 붙으며, 경보 스레드가 아니면 경보 줄이 없다', async () => {
  const PAST = HEAD + '\\n관리자 12-24 21:30: 봐 줘\\n올리브: (답을 확인하지 못함)';
  const alertLine = FIRING.replace('\n', '\\n');
  for (const alert of [false, true]) for (const history of [false, true]) {
    const h = await open('12-24 21:30', { alert, history });
    const name = JSON.stringify({ alert, history });
    const pieces = [...(alert ? [alertLine] : []), ...(history ? [PAST] : [])];
    const bytes = (request: string, quoted: string[]) => '{"v":1,"request":"' + request + '","quoted":[' + quoted.map(text => '"' + text + '"').join(',') + ']}';
    assert.equal((await h.say('봐 줘')).text, bytes('봐 줘', alert ? [alertLine] : []), name);
    h.f.advance(HOUR);
    const second = await h.say('아직이야?\n> 옮긴 줄');
    assert.equal(second.text, bytes('아직이야?', [...pieces, '옮긴 줄']), name);
    assert.equal(second.receivedAt, h.f.now() - (history ? HOUR : 0), name);
    assert.equal((await h.origins()).length, history ? 1 : 0, name);
    assert.equal(h.discord.reads, history ? 1 : 0, name);
    assert.equal((await h.say('상관없는 말', 'fixture-chat')).text, bytes('상관없는 말', []), name);
  }
});

test('울림과 풀림이 잦아 봇의 글이 한 쪽(100개)을 채우면 그 앞의 말은 "더 오래된 앞말"로 빠지고 경보 줄은 남는다', async () => {
  const h = await open('12-24 09:30');
  await h.say('봐 줘');
  for (let i = 0; i < 100; i++) { h.f.advance(5 * MIN); await h.alert(i % 2 ? 'firing' : 'resolved'); }
  const put = await h.say('계속 이러네');
  assert.deepEqual(put.quoted, [ALERT + '\n경보 12-24 17:50 울림: KubePodNotReady, 심각, 네임스페이스 example', HEAD + '\n' + OLDER]);
  assert.equal(put.receivedAt, h.f.now());
  assert.deepEqual(await h.origins(), []);
});
