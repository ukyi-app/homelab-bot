import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import type { Scope } from '../src/contracts.js';
import type { ContextSource } from '../src/front-context.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import type { FrontRawPort } from '../src/front-olive-desk.js';
import { localDatabase } from './helpers.js';

// 접수대가 새 입력의 quoted 앞에 자료 조각을 붙이는 자리. 기대 바이트는 글자 그대로 적는다(코드의 직렬화를 다시 부르지 않는다).

const chat: Scope = { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-chat', parent: null };
const opened: PGlite[] = [];
afterEach(async () => { for (const pg of opened.splice(0)) await pg.close(); });

async function openDesk(agreed = true) {
  const { db, pg } = await localDatabase();
  opened.push(pg);
  const puts: string[] = [];
  const store: FrontRawPort = {
    put: async (bytes, receivedAt) => {
      puts.push(Buffer.from(bytes).toString('utf8'));
      return { ref: `front-raw/${randomUUID()}`, digest: createHash('sha256').update(bytes).digest('hex'), expiresAt: receivedAt + 168 * 3_600_000 };
    },
    forget: async () => true, read: async () => null, held: async () => false, metrics: () => '', close: async () => {},
    purgeExpired: async () => ({ purged: 0, overdue: 0, unreadable: 0, complete: true }),
  };
  const logs: { event: string; fields?: Record<string, unknown> }[] = [];
  const desk = new FrontOliveDesk(db, store, () => 1_800_000_000_000, (event, fields) => { logs.push({ event, fields }); },
    { setInterval: () => 1, clearInterval: () => {} });
  desk.attach({ agreed: () => agreed, kickInputs: () => {} });
  desk.start();
  for (let i = 0; i < 200 && !desk.ready(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(desk.ready(), true);
  let next = 7000;
  const submit = (context?: readonly ContextSource[], quoted: readonly string[] = ['옮긴 글'], messageId = String(next++)) =>
    desk.submit({ messageId, actorId: 'fixture-owner', scope: chat, request: '봐 줘', quoted, stopGeneration: 0, ...(context ? { context } : {}) });
  const skipped = () => logs.filter(l => l.event === 'front_context_skipped').map(l => l.fields);
  return { puts, submit, skipped };
}
const gives = (kind: ContextSource['kind'], text: string | undefined): ContextSource => ({ kind, read: async () => text });

test('조각이 없으면 저장되는 바이트가 조각 자리가 없던 때와 같다', async () => {
  const h = await openDesk();
  for (const context of [undefined, [], [gives('alert', undefined), gives('history', '')]]) assert.equal(await h.submit(context), 'accepted');
  const plain = '{"v":1,"request":"봐 줘","quoted":["옮긴 글"]}';
  assert.deepEqual(h.puts, [plain, plain, plain]);
  assert.deepEqual(h.skipped(), []);
});

test('조각은 넘긴 차례와 상관없이 경보, 앞 대화, 관리자의 인용 차례로 놓인다', async () => {
  const h = await openDesk();
  assert.equal(await h.submit([gives('history', '앞 대화\n둘째 줄'), gives('alert', '경보 줄')]), 'accepted');
  assert.deepEqual(h.puts, ['{"v":1,"request":"봐 줘","quoted":["경보 줄","앞 대화\\n둘째 줄","옮긴 글"]}']);
});

test('조각을 만드는 쪽이 실패하거나 끝나지 않아도 새 말과 다른 조각은 그대로 간다', async () => {
  const h = await openDesk();
  const broken: ContextSource[] = [
    { kind: 'history', read: async () => { throw new Error('비밀이 섞인 오류'); } },
    { kind: 'history', read: () => { throw new TypeError('동기 예외'); } },
    { kind: 'history', read: () => new Promise(() => {}) },
  ];
  for (const source of broken) assert.equal(await h.submit([source, gives('alert', '경보 줄')]), 'accepted');
  assert.deepEqual(h.puts, broken.map(() => '{"v":1,"request":"봐 줘","quoted":["경보 줄","옮긴 글"]}'));
  assert.deepEqual(h.skipped(), [{ kind: 'history', reason: 'error', error: 'Error' }, { kind: 'history', reason: 'error', error: 'TypeError' },
    { kind: 'history', reason: 'timeout' }]);
});

test('넘치면 앞 대화를 먼저, 그다음 경보 줄을 버리고 관리자의 말은 거절되지 않는다', async () => {
  const h = await openDesk();
  assert.equal(await h.submit([gives('alert', '경보 줄'), gives('history', 'a'.repeat(65_536))]), 'accepted');
  assert.equal(h.puts[0], '{"v":1,"request":"봐 줘","quoted":["경보 줄","옮긴 글"]}');
  // 관리자의 인용만으로 줄 수 상한이 차면 조각 자리가 없다.
  const full = Array.from({ length: 2000 }, () => 'q');
  assert.equal(await h.submit([gives('alert', '경보 줄'), gives('history', '앞 대화')], full), 'accepted');
  assert.deepEqual(JSON.parse(h.puts[1]!), { v: 1, request: '봐 줘', quoted: full });
  assert.deepEqual(h.skipped().map(f => f?.kind), ['history', 'history', 'alert']);
});

test('이미 받은 메시지와 지금 받을 수 없는 메시지에는 조각을 읽지 않는다', async () => {
  let reads = 0;
  const counting: ContextSource = { kind: 'alert', read: async () => { reads++; return '경보 줄'; } };
  const h = await openDesk();
  assert.equal(await h.submit([counting], [], '8001'), 'accepted');
  assert.equal(await h.submit([counting], [], '8001'), 'accepted');
  assert.equal(reads, 1);
  assert.equal(h.puts.length, 1);
  const closed = await openDesk(false);
  assert.equal(await closed.submit([counting]), 'unavailable');
  assert.equal(reads, 1);
});
