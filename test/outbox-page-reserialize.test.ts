import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { chatReplyContent, chatReplyRisk } from '../src/chat-format.js';
import { DEFAULTS } from '../src/contracts.js';
import { messagePages } from '../src/format.js';
import type { WorkerResultV2 } from '../src/worker.js';
import { event, fixture, localDatabase } from './helpers.js';

// 게시 표식(markedContent)은 JSON으로 읽히는 쪽을 다시 직렬화해 싣는다. 원문의 이스케이프(\u0040)가 그때 풀리면 글을 만든 쪽의
// 공개 검사가 본 원문에 없던 이메일이 Discord로 나간다. 게시 직전 검사가 저장한 쪽과 실릴 글을 견줘 풀리면서 생긴 꼴을 막는지 본다.
const EMAIL = 'mail-qz9@example.com';
const ESCAPED = 'mail-qz9\\u0040example.com';
const notifications = { guild: 'fixture-guild', channel: 'fixture-notifications', parent: null, kind: 'channel' as const };
const FILLER = Array.from({ length: 10 }, (_, i) => `항목 ${i} ${'word '.repeat(40).trim()}`);
// 첫 항목만 원문 이스케이프로 쓴 1800자 넘는 JSON 배열. JSON.stringify는 '@'를 이스케이프하지 않아 손으로 잇는다.
const escapedList = () => `["${ESCAPED}",${JSON.stringify(FILLER).slice(1)}`;
const replied = (reply: string): WorkerResultV2 => ({ status: 'succeeded', stopped: true,
  output: { reply, proposal: null, ack_only: false }, rateLimit: null });

let database: Awaited<ReturnType<typeof localDatabase>>;
let f: Awaited<ReturnType<typeof fixture>>;
before(async () => { database = await localDatabase(); });
beforeEach(async () => {
  await database.pg.exec('TRUNCATE events,conversations,jobs,results,outbox,schedules,denied_actors,controls,audit,incidents RESTART IDENTITY CASCADE');
  f = await fixture(database.db);
});
after(async () => { await database.pg.close(); });
const rows = async (table: string) => (await database.db.query<Record<string, any>>(`SELECT * FROM ${table}`)).rows;
const outbox = async () => (await database.db.query<{ state: string; message_key: string; payload: { content: string } }>(
  'SELECT state,message_key,payload FROM outbox ORDER BY created_at,page_index')).rows;
const sentBytes = () => f.rest.wires.map(wire => wire.bytes).join('\n');
const sentContents = () => f.rest.messages.map(message => message.body.content);
const deliverAll = async () => { while (await f.publisher.deliver()) { /* 모든 쪽 */ } };
const enqueue = (key: string, content: string) => f.store.enqueue({ key, actor: f.policy.owner, scope: notifications, revision: f.policy.revision,
  payload: { kind: 'message', channel: notifications.channel, content, classification: 'safe_summary' } });
async function ask(id: string) {
  await f.ingress.receive(event(id)); f.advance(DEFAULTS.debounceMs);
  await f.runtime.tick();
  await deliverAll();
}
// 막힌 글의 기록(감사·결과)에는 사유 코드만 있고, 풀린 이메일은 어디에도 없다.
async function assertNoDecodedEmail() {
  assert.ok(!sentBytes().includes(EMAIL), sentContents().filter(text => text.includes(EMAIL)).join('\n'));
  const audit = JSON.stringify(await rows('audit'));
  assert.ok(!audit.includes('mail-qz9') && !audit.includes('example.com'), audit);
  assert.ok(!JSON.stringify([await rows('results'), await rows('outbox')]).includes(EMAIL));
}

test('대화 답: 뒤 쪽이 통째로 JSON이면 게시 표식이 이스케이프를 풀어도 이메일이 나가지 않고 그 글의 모든 쪽이 막힌다', async () => {
  const reply = `${'가'.repeat(1790)}\n["${ESCAPED}"]`;
  // 전제: 원문에는 '@'가 없어 대화 답 검사를 지나고, 답 전체는 JSON이 아니라 코드 블록으로 감싸지 않으며, 둘째 쪽은 JSON 배열 하나다.
  assert.equal(chatReplyRisk(reply, f.policy), null);
  assert.equal(chatReplyContent(reply), reply);
  assert.deepEqual(messagePages(reply).map(page => page.startsWith('[')), [false, true]);
  f.setRun(async () => replied(reply));
  await ask('9301');
  await assertNoDecodedEmail();
  assert.deepEqual((await outbox()).map(row => row.state), ['blocked', 'blocked']);
  assert.equal(f.rest.messages.length, 0);
  assert.equal((await rows('audit')).filter(row => row.kind === 'delivery_public_check_blocked').length, 1);
});

test('발송함에 넣은 1800자 넘는 JSON 배열: 쪽은 원문 조각이고, 풀리면 이메일이 되는 쪽이 있으면 모든 쪽이 막힌다', async () => {
  const content = escapedList();
  await enqueue('json-list', content);
  await deliverAll();
  await assertNoDecodedEmail();
  const pages = messagePages(content);
  assert.ok(pages.length > 1);
  assert.ok(pages[0]!.includes(ESCAPED) && !pages.join('').includes(EMAIL), '쪽이 이스케이프를 그대로 둔다');
  assert.deepEqual(pages.flatMap(page => JSON.parse(page) as unknown[]), JSON.parse(content));
  assert.deepEqual((await outbox()).map(row => row.state), pages.map(() => 'blocked'));
  assert.equal(f.rest.wires.length, 0);
});

test('회귀: 통째로 JSON인 대화 답은 코드 블록으로 감싸 원문 그대로 나간다', async () => {
  const reply = escapedList();
  assert.ok(reply.includes(ESCAPED) && reply.length > 1800);
  const content = chatReplyContent(reply);
  assert.ok(content.startsWith('```json\n'));
  f.setRun(async () => replied(reply));
  await ask('9302');
  assert.ok((await outbox()).every(row => row.state === 'sent'));
  assert.equal(sentContents().map(text => text.replace(/\n-# ref:[0-9a-f]+$/, '')).join(''), content);
  assert.ok(!sentBytes().includes(EMAIL));
});

test('메타데이터가 생기지 않는 긴 JSON 배열은 다시 직렬화돼 그대로 나가고, 원문에 이미 있던 꼴은 이 검사로 막지 않는다', async () => {
  // 원문 공백·풀어도 메타데이터가 아닌 이스케이프(é, @everyone)는 그대로 나간다. 원문에 이미 있는 사설 IP는 글을 만든 쪽의 기준을 따른다.
  const items = ['10.0.0.7 응답 정상', ...FILLER];
  const content = `[ "\\u00e9t\\u00e9", "\\u0040everyone", ${items.map(item => JSON.stringify(item)).join(',\n  ')} ]`;
  const expected = JSON.parse(content) as unknown[];
  assert.ok(content.length > 1800);
  await enqueue('json-clean', content);
  await deliverAll();
  const states = (await outbox()).map(row => row.state);
  assert.ok(states.length > 1 && states.every(state => state === 'sent'), String(states));
  const data = f.rest.messages.flatMap(message => (JSON.parse(message.body.content) as { data: unknown[] }).data);
  assert.deepEqual(data, expected);
  // 풀린 @everyone은 알림이 울리지 않는다: 게시자는 allowed_mentions.parse를 늘 비워 보낸다(발송 한 길이 모양으로도 거절한다).
  assert.ok(f.rest.messages.every(message => message.body.allowed_mentions.parse.length === 0));
});
