import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { Postgres } from '../src/database.js';

type Answer = (sql: string, client: FakeClient) => void;
class FakeClient extends EventEmitter {
  readonly sent: string[] = [];
  readonly released: (Error | undefined)[] = [];
  constructor(readonly id: number, private readonly idle: FakeClient[], private readonly answer: Answer) { super(); }
  async query(sql: string) { this.sent.push(sql); this.answer(sql, this); return { rows: [{ id: this.id }] }; }
  // pg-pool처럼 오류를 받으면 빼고, 아니면 다음 대여에 다시 내준다.
  release(error?: Error) { this.released.push(error); if (!error) this.idle.push(this); }
}
function fakePool(answer: Answer = () => {}) {
  const idle: FakeClient[] = [], clients: FakeClient[] = [];
  const connect = async () => {
    const free = idle.pop();
    if (free) return free;
    const client = new FakeClient(clients.length + 1, idle, answer);
    clients.push(client);
    return client;
  };
  const db = new Postgres({ connect } as unknown as pg.Pool);
  const borrowed = async () => (await db.transaction(tx => tx.query<{ id: number }>('SELECT id'))).rows[0]!.id;
  return { db, clients, borrowed };
}
const deadline = (extra: { discard?: boolean; commitIf?: () => boolean } = {}) => ({ expiresAt: 60_000, now: () => 0, ...extra });
const statementTimeout = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
const failOn = (target: string): Answer => sql => { if (sql === target) throw statementTimeout; };

for (const [where, target] of [['문장', 'SELECT 1'], ['COMMIT', 'COMMIT'], ['BEGIN', 'BEGIN']] as const) {
  test(`기한 트랜잭션이 ${where}에서 실패하면 되돌린 뒤 그 연결을 버리고, 다음 트랜잭션은 새 연결을 쓴다`, async () => {
    let armed = true;
    const pool = fakePool((sql, client) => { if (armed) failOn(target)(sql, client); });
    await assert.rejects(pool.db.transaction(tx => tx.query('SELECT 1'), deadline()), error => error === statementTimeout);
    armed = false;
    const first = pool.clients[0]!;
    assert.equal(first.sent.at(-1), 'ROLLBACK');
    assert.equal(first.released.length, 1);
    assert.ok(first.released[0] instanceof Error);
    assert.equal(first.listenerCount('error'), 0);
    assert.equal(await pool.borrowed(), 2);
  });
}

test('기한 트랜잭션이 봇 쪽 까닭으로 실패해도 그 연결을 버리고, 던지는 오류는 그대로다', async () => {
  const own = new Error('fixture_refused');
  const thrown = fakePool();
  await assert.rejects(thrown.db.transaction(async () => { throw own; }, deadline()), error => error === own);
  assert.equal(await thrown.borrowed(), 2);
  const withdrawn = fakePool();
  await assert.rejects(withdrawn.db.transaction(async () => 'value', deadline({ commitIf: () => false })), /commit_withdrawn/);
  assert.equal(await withdrawn.borrowed(), 2);
});

test('기한 트랜잭션의 COMMIT이 성공했어도 그 사이 세션을 잃었으면 연결을 버린다', async () => {
  const pool = fakePool((sql, client) => { if (sql === 'COMMIT' && client.id === 1) client.emit('error', new Error('terminating connection')); });
  assert.equal(await pool.db.transaction(async () => 'value', deadline()), 'value');
  assert.equal(await pool.borrowed(), 2);
});

test('성공한 트랜잭션과 기한 없는 트랜잭션은 실패해도 연결을 그대로 돌려준다', async () => {
  const pool = fakePool(failOn('SELECT 1'));
  await pool.db.transaction(tx => tx.query('SELECT 2'), deadline());
  await pool.db.transaction(tx => tx.query('SELECT 2'), deadline({ discard: true }));
  await assert.rejects(pool.db.transaction(tx => tx.query('SELECT 1')), error => error === statementTimeout);
  assert.equal(await pool.borrowed(), 1);
  assert.deepEqual(pool.clients[0]!.released, [undefined, undefined, undefined, undefined]);
});

test('버림 타이머가 이미 버린 연결은 실패를 정리할 때 다시 돌려주지 않는다', async () => {
  const pool = fakePool();
  const now = performance.now();
  await assert.rejects(pool.db.transaction(async () => {
    while (!pool.clients[0]!.released.length) await new Promise(resolve => setTimeout(resolve, 5));
    throw new Error('late');
  }, { expiresAt: now + 20, now: () => performance.now(), discard: true }), /inbox_deadline/);
  assert.equal(pool.clients[0]!.released.length, 1);
  assert.ok(pool.clients[0]!.released[0] instanceof Error);
});
