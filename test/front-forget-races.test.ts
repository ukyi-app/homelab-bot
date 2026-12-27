import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { Postgres, migrate } from '../src/database.js';
import type { Database } from '../src/database.js';
import { FrontApprovals } from '../src/front-approval.js';
import { forgetTarget, recordForget } from '../src/front-forgets.js';
import { insertCancel, insertInput, inputByMessage, inputWithdrawn, settleJob } from '../src/front-input-jobs.js';
import type { InputJob, InputOutcome } from '../src/front-input-jobs.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import { FrontReplySender } from '../src/front-reply-sender.js';
import { FrontSourceResponder } from '../src/front-source-responder.js';
import type { SourceReader } from '../src/front-source-responder.js';
import { InputFollower } from '../src/olive-link-input.js';
import { PolicyGate } from '../src/policy.js';
import { REVIEW_SAY_KEY, Store } from '../src/store.js';
import { dropDatabase } from './drop-database.js';
import { fixture, thread } from './helpers.js';

// 잊기와 내보내기, 취소와 내보내기, 잊기와 사본 쓰기의 두 연결 겹침. 잠금을 기다린 문장이 무엇을 보는지는 연결이 하나인 PGlite로 볼 수 없다.
// HOMELAB_TEST_PG_SOCKET(유닉스 소켓 디렉터리)이 없으면 건너뛴다.
const socket = process.env.HOMELAB_TEST_PG_SOCKET;
const skip = socket ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)';
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const SECRET = 'A-123';

type Fixture = Awaited<ReturnType<typeof fixture>>;
let admin: pg.Pool;
let pool: pg.Pool;
let db: Postgres;
let f: Fixture;
const name = `forget_races_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
before(async () => {
  if (skip) return;
  admin = new pg.Pool({ host: socket, user: 'postgres', database: 'postgres', max: 1 });
  await admin.query(`CREATE DATABASE ${name}`);
  pool = new pg.Pool({ host: socket, user: 'postgres', database: name, max: 8 });
  db = new Postgres(pool);
  await migrate(db);
  f = await fixture(db);
});
after(async () => {
  if (skip) return;
  await pool.end();
  await dropDatabase(admin, name);
  await admin.end();
});

let ids = 7_000_000;
const nextId = () => String(++ids);
type Copy = readonly [InputJob, boolean];
async function say(options: { outcome?: InputOutcome | null; copies?: readonly Copy[]; bytes?: Buffer } = {}): Promise<InputJob> {
  const messageId = nextId();
  await insertInput(db, { messageId, scope: thread, actorId: f.policy.owner, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: sha256(options.bytes ?? Buffer.from('x')),
    receivedAt: f.now(), stopGeneration: 0, context: (options.copies ?? []).map(([input, withReply]) => ({ inputJobId: input.jobId, withReply })) }, f.now());
  const outcome = options.outcome === undefined ? 'queued' : options.outcome;
  if (outcome) await settleJob(db, 'front_input_jobs', (await inputByMessage(db, messageId))!.jobId, outcome, f.now());
  return (await inputByMessage(db, messageId))!;
}
const forget = (input: InputJob, over: Pick<Database, 'transaction'> = db) => recordForget(over, { inputJobId: input.jobId, requestMessageId: nextId() }, f.now());
const causeOf = async (input: InputJob) => (await db.query<{ cause: string }>('SELECT cause FROM front_input_forgets WHERE input_job_id = $1', [input.jobId])).rows[0]?.cause;

// 다른 연결의 일이 끝나거나 잠금을 기다릴 때까지 본다. 둘 중 어느 쪽이었는지가 두 일의 차례다.
async function reach(work: Promise<unknown>): Promise<'done' | 'waits'> {
  let done = false;
  work.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 1_000; i++) {
    if (done) return 'done';
    if ((await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", [name])).rows.length) return 'waits';
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  throw new Error('끝나지도 기다리지도 않는다');
}
// 트랜잭션 안에서 잊기 표를 읽은 바로 뒤에 한 번 끼어든다.
function afterForgetRead(hook: () => Promise<unknown>): Database {
  let armed = true;
  return { query: (sql, params) => db.query(sql, params), transaction: (fn, deadline) => db.transaction(tx => fn({
    query: async (sql, params) => {
      const result = await tx.query<never>(sql, params);
      if (armed && sql.includes('front_input_forgets')) { armed = false; await hook(); }
      return result;
    }, transaction: tx.transaction }), deadline) };
}
// 잊기가 적고 커밋하지 않은 동안 다른 연결의 일을 시작하고, 그 일이 끝나거나 기다린 뒤에 잊기를 커밋한다.
async function whileForgetting<T>(input: InputJob, start: () => Promise<T>): Promise<{ order: 'done' | 'waits'; result: T }> {
  let work!: Promise<T>;
  let order!: 'done' | 'waits';
  await forget(input, { transaction: (fn, deadline) => db.transaction(async tx => {
    const recorded = await fn(tx);
    if (!work) { work = start(); order = await reach(work); }
    return recorded;
  }, deadline) });
  return { order, result: await work };
}

// ---- 답 발송

async function reply(over: Database = db) {
  const input = await say();
  const bytes = Buffer.from(JSON.stringify({ v: 1, text: `${SECRET} ${input.messageId}` }), 'utf8');
  const job = randomUUID();
  await db.query("INSERT INTO front_output_jobs(job_id,action,request_digest,input_job_id,candidate_digest,purpose,stop_generation,execution_generation,received_at,deadline_at,next_attempt_at,state)"
    + " VALUES ($1,'reply_candidate',$2,$3,$2,'answer',0,1,$4,$5,$4,'open')", [job, sha256(bytes), input.jobId, f.now(), input.expiresAt]);
  const sent: string[] = [];
  const sender = new FrontReplySender({ db: over, gate: f.gate, store: new Store(over, f.now), now: f.now, log: () => {},
    link: { replyChannel: () => ({ id: 1, open: () => true, execution: () => ({ known: true, current: 1, prepared: null }), fetch: async (digest, offset) => ({ answered: true,
      reply: { in_reply_to: randomUUID(), candidate_digest: digest, offset, piece: { state: 'chunk', total: bytes.length, chunk_b64url: bytes.toString('base64url') } } }) }) },
    discord: () => ({ wire: async (_method, path) => { sent.push(path); return { id: nextId() }; }, findDelivery: async () => undefined }) });
  const outcome = async () => (await db.query<{ outcome: string | null; refusal: string | null }>('SELECT outcome, refusal FROM front_output_jobs WHERE job_id = $1', [job])).rows[0]!;
  return { input, sent, sender, outcome };
}

test('답 발송: 거둠을 읽은 뒤에 온 잊기는 발송 시작이 커밋될 때까지 기다리고, 먼저 온 잊기는 발송을 막는다', { skip }, async () => {
  let order: string | undefined;
  let late: Promise<unknown> | undefined;
  let target!: InputJob;
  const first = await reply(afterForgetRead(async () => { late = forget(target); order = await reach(late); }));
  target = first.input;
  await first.sender.step();
  await late;
  assert.deepEqual([order, first.sent.length, (await first.outcome()).outcome, await inputWithdrawn(db, target.jobId)], ['waits', 1, 'posted', true]);

  // 사전 관문을 지난 뒤, 마지막 관문 앞에서 잊기가 커밋되지 않은 채 있다.
  const second = await reply();
  const held = await whileForgetting(second.input, () => second.sender.step());
  assert.deepEqual([held.order, second.sent, (await second.outcome()).refusal], ['waits', [], 'input_withdrawn']);
});

// ---- 원문 조각

function responder(files: ReadonlyMap<string, Buffer>, authorize: () => Promise<void> = async () => {}, over: Database = db) {
  const sent: string[] = [];
  const raw: SourceReader = { read: async ref => {
    const bytes = files.get(ref);
    return bytes ? { bytes: Buffer.from(bytes), digest: sha256(bytes), expiresAt: Number.MAX_SAFE_INTEGER } : null;
  } };
  const gate = { authorize: async (...args: Parameters<PolicyGate['authorize']>) => { const policy = await f.gate.authorize(...args); await authorize(); return policy; } };
  const source = new FrontSourceResponder({ db: over, gate, conversation: async () => undefined, raw: () => raw, now: f.now, log: () => {} });
  const ask = async (job: InputJob) => {
    const from = sent.length;
    await source.respond({ input_job_id: job.jobId, source_ref: job.sourceRef, source_digest: job.sourceDigest, offset: 0 }, randomUUID(), { closed: () => false, agreed: () => true,
      reply: body => { const { piece } = body as { piece: { state: string } }; sent.push(piece.state); return true; } });
    return sent.slice(from);
  };
  return { ask };
}

test('원문 조각: 읽은 뒤 권한을 다시 묻는 사이에 잊힌 사본은 나가지 않고, 조각을 싣는 동안 온 잊기는 기다린다', { skip }, async () => {
  const bytes = Buffer.from(SECRET);
  const asked = await say();
  const copy = await say({ copies: [[asked, false]], bytes });
  let calls = 0;
  const between = responder(new Map([[copy.sourceRef, bytes]]), async () => { if (++calls === 2) await forget(asked); });
  assert.deepEqual([await between.ask(copy), calls, await causeOf(copy)], [['unavailable'], 2, 'copy']);

  const held = await say({ bytes });
  const files = new Map([[held.sourceRef, bytes]]);
  let work!: Promise<string[]>;
  let second = 0;
  // 둘째 권한 확인에서 멈춰 두고 잊기를 시작한다. 그 뒤의 확인은 커밋되지 않은 잊기를 기다려야 한다.
  let release!: () => void;
  const stopped = new Promise<void>(resolve => { release = resolve; });
  let arrived!: () => void;
  const arrival = new Promise<void>(resolve => { arrived = resolve; });
  work = responder(files, async () => { if (++second === 2) { arrived(); await stopped; } }).ask(held);
  await arrival;
  const during = await whileForgetting(held, () => { release(); return work; });
  assert.deepEqual([during.order, during.result], ['waits', ['unavailable']]);

  const kept = await say({ bytes });
  let order: string | undefined;
  let late: Promise<unknown> | undefined;
  const chunk = await responder(new Map([[kept.sourceRef, bytes]]), undefined, afterForgetRead(async () => { late = forget(kept); order = await reach(late); })).ask(kept);
  await late;
  assert.deepEqual([order, chunk], ['waits', ['chunk']]);
});

// ---- 취소와 내보내기

const undone = new Error('취소를 되돌린다');
type End = 'COMMIT' | 'ROLLBACK';
// 봇의 취소를 적고 커밋하기 전에 다른 연결의 일을 시작하고, 그 일이 끝나거나 기다린 뒤에 끝낸다. outlast면 그 일이 끝날 때까지 커밋하지 않는다.
async function whileCancelling<T>(end: End, start: () => Promise<T>, outlast = false): Promise<{ order: 'done' | 'waits'; result: T }> {
  let work!: Promise<T>;
  let order!: 'done' | 'waits';
  const desk = new FrontOliveDesk({ query: (sql, params) => db.query(sql, params), transaction: (fn, deadline) => db.transaction(async tx => {
    const written = await fn(tx);
    work = start();
    order = await reach(work);
    if (outlast) await work;
    if (end === 'ROLLBACK') throw undone;
    return written;
  }, deadline) }, null, f.now, () => {}, { setInterval: () => 0, clearInterval: () => {} });
  const cancelled = desk.cancel({ messageId: nextId(), channelId: thread.channel, actorId: f.policy.owner });
  if (end === 'COMMIT') assert.equal(await cancelled, 'recorded');
  else await assert.rejects(cancelled, error => error === undone);
  return { order, result: await work };
}
// 거둠을 보고 내보내는 세 자리. go는 한 번 내보내 보고 그 뒤의 모습을 준다. held는 취소를 기다리다 시한에 걸린 뒤의 모습이다.
interface Exit { name: string; held: unknown; sent: unknown; withdrawn: unknown; open: () => Promise<{ input: InputJob; go: () => Promise<unknown> }> }
const EXITS: readonly Exit[] = [
  { name: '답', held: [null, null, 0], sent: ['posted', null, 1], withdrawn: ['refused', 'input_withdrawn', 0], open: async () => {
    const { input, sent, sender, outcome } = await reply();
    return { input, go: async () => { await sender.step(); const row = await outcome(); return [row.outcome, row.refusal, sent.length]; } };
  } },
  { name: '리뷰 안내', held: ['pending', 0], sent: ['sent', 1], withdrawn: ['blocked', 0], open: async () => {
    await clearOutbox();
    const input = await say();
    const key = `${REVIEW_SAY_KEY}refused:${input.jobId}:${randomUUID()}`;
    const content = `안내 ${input.messageId}`;
    await f.store.enqueue({ key, actor: f.policy.owner, scope: thread, revision: f.policy.revision, payload: { kind: 'message', channel: thread.channel, content, classification: 'safe_summary' } });
    return { input, go: async () => {
      await f.publisher.deliver();
      const { state } = (await db.query<{ state: string }>('SELECT state FROM outbox WHERE idempotency_key LIKE $1', [`${key}%`])).rows[0]!;
      // 같은 글을 다시 보내도 messages에는 하나만 남는다(같은 nonce면 있던 글을 돌려준다). 두 번 보낸 것을 보려면 보낸 요청을 센다.
      return [state, f.rest.wires.filter(wire => wire.method === 'POST' && wire.path === `/channels/${thread.channel}/messages` && JSON.parse(wire.bytes).content.includes(content)).length];
    } };
  } },
  { name: '원문 조각', held: [], sent: ['chunk'], withdrawn: ['unavailable'], open: async () => {
    const bytes = Buffer.from(SECRET);
    const input = await say({ bytes });
    const { ask } = responder(new Map([[input.sourceRef, bytes]]));
    return { input, go: () => ask(input) };
  } },
];

test('취소가 이긴다: 커밋되지 않은 취소와 겹친 답, 리뷰 안내, 원문 조각은 기다렸다가, 커밋되면 나가지 않고 되돌리면 나간다', { skip }, async () => {
  for (const { name, open, sent, withdrawn } of EXITS) for (const end of ['COMMIT', 'ROLLBACK'] as const) {
    f.advance(1);
    const { input, go } = await open();
    const result = end === 'COMMIT' ? withdrawn : sent;
    assert.deepEqual(await whileCancelling(end, go), { order: 'waits', result }, `${name} ${end}`);
    assert.equal(await inputWithdrawn(db, input.jobId), end === 'COMMIT', `${name} ${end}`);
  }
});

test('취소가 잠금 대기 시한보다 오래 커밋되지 않으면 그 박자는 아무것도 보내지 않고, 다음 박자가 취소의 끝을 따라 한 번만 내보낸다', { skip }, async () => {
  for (const { name, open, held, sent, withdrawn } of EXITS) for (const end of ['COMMIT', 'ROLLBACK'] as const) {
    f.advance(1);
    const { go } = await open();
    assert.deepEqual(await whileCancelling(end, go, true), { order: 'waits', result: held }, `${name} ${end}`);
    const result = end === 'COMMIT' ? withdrawn : sent;
    for (const again of ['다음 박자', '그다음 박자']) {
      f.advance(5_000);
      assert.deepEqual(await go(), result, `${name} ${end} ${again}`);
    }
  }
});

// ---- 사본을 붙이는 쓰기

function link() {
  const submitted: unknown[] = [];
  const follower = new InputFollower({ db, store: new Store(db, f.now), log: () => {}, now: f.now, resendMinMs: 0, resendMaxMs: 0 }, { closed: () => false, agreed: () => true, request: async (action, body) => {
    if (action === 'input_submit') submitted.push(body.job_id);
    return { status: { state: 'confirmed', result: { outcome: action === 'source_forgotten' ? 'recorded' : action === 'input_cancel' ? 'cancelled' : 'queued' } } };
  } });
  return { submitted, drive: async () => { follower.kick(); await follower.settled(); } };
}

test('사본: 잊기가 훑은 뒤에 저장하려던 사본은 잊기의 커밋을 기다려, 감독에 실리지도 원문이 나가지도 않는다', { skip }, async () => {
  const bytes = Buffer.from(SECRET);
  const asked = await say();
  let copy: Promise<InputJob> | undefined;
  let order: string | undefined;
  let leaked: string[] | undefined;
  const l = link();
  await forget(asked, { transaction: async (fn, deadline) => {
    const result = await db.transaction(async tx => {
      const recorded = await fn(tx);
      if (!copy) { copy = say({ copies: [[asked, false]], bytes, outcome: null }); order = await reach(copy); }
      return recorded;
    }, deadline);
    // 커밋한 바로 뒤다. 여기서 실린 사본의 원문을 감독이 묻는다.
    if (!leaked) {
      const saved = await copy!;
      await l.drive();
      leaked = await responder(new Map([[saved.sourceRef, bytes]])).ask(saved);
    }
    return result;
  } });
  const saved = await copy!;
  assert.deepEqual([order, l.submitted, leaked, await causeOf(saved)], ['waits', [], ['unavailable'], 'copy']);
});

test('사본: 먼저 저장을 시작한 사본은 잊기가 그 커밋을 기다려 함께 적는다. 앞말을 붙이지 않는 새 입력은 잊는 동안에도 기다리지 않는다', { skip }, async () => {
  const asked = await say();
  const messageId = nextId();
  let late!: Promise<{ recorded: number; already: number }>;
  let order: string | undefined;
  await db.transaction(async tx => {
    await insertInput(tx, { messageId, scope: thread, actorId: f.policy.owner, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'c'.repeat(64), receivedAt: f.now(), stopGeneration: 0,
      context: [{ inputJobId: asked.jobId, withReply: false }] }, f.now());
    late = forget(asked);
    order = await reach(late);
  });
  assert.deepEqual([order, await late, await causeOf((await inputByMessage(db, messageId))!)], ['waits', { recorded: 2, already: 0 }, 'copy']);
  const plain = await whileForgetting(await say(), () => say());
  assert.equal(plain.order, 'done');
});

test('사본: 함께 고른 두 말 가운데 뒤엣것이 사본으로 먼저 적혀도, 그 말을 붙인 늦은 사본까지 잊는다', { skip }, async () => {
  const a = await say();
  const b = await say({ copies: [[a, false]] });
  const pick = (input: InputJob) => forgetTarget(db, { channelId: thread.channel, actorId: f.policy.owner, messageId: input.messageId }, f.now());
  assert.deepEqual((await Promise.all([pick(a), pick(b)])).map(target => target.kind), ['input', 'input']);
  const both = await whileForgetting(a, () => forget(b));
  assert.deepEqual([both.order, both.result], ['waits', { recorded: 0, already: 1 }]);
  const c = await say({ copies: [[b, false]], outcome: null });
  const l = link();
  await l.drive();
  assert.deepEqual([l.submitted, await causeOf(a), await causeOf(b), await causeOf(c)], [[], 'asked', 'asked', 'copy']);
});

// ---- 확인 카드와 발송함

const card = (input: InputJob) => ({ cardJobId: randomUUID(), inputJobId: input.jobId, candidateDigest: 'b'.repeat(64), repository: 'ukyi-app/homelab', base: 'main', files: ['infra/a.tf'] });
const approvals = (over: Database = db) => new FrontApprovals({ db: over, store: new Store(over, f.now), discord: { messageStands: async () => true }, now: f.now, log: () => {} });
const clearOutbox = () => db.query("UPDATE outbox SET state = 'blocked' WHERE state IN ('pending','sending')");

test('확인 카드: 거둠을 읽은 뒤에 온 잊기는 카드가 커밋될 때까지 기다리고 그 카드는 발송 직전에 막히며, 먼저 온 잊기는 카드를 만들지 않는다', { skip }, async () => {
  await clearOutbox();
  const input = await say();
  let order: string | undefined;
  let late: Promise<unknown> | undefined;
  const opened = await approvals(afterForgetRead(async () => { late = forget(input); order = await reach(late); })).open(card(input), f.policy);
  await late;
  const claimed = (await f.store.claimDelivery())!;
  assert.deepEqual([order, opened, claimed.idempotency_key.startsWith('approval-card:'), await f.store.dispatchDelivery(claimed)], ['waits', { opened: true }, true, 'blocked']);

  const other = await say();
  const held = await whileForgetting(other, () => approvals().open(card(other), f.policy));
  assert.deepEqual(held, { order: 'waits', result: { opened: false, reason: 'input_withdrawn' } });
});

test('발송함: 부탁한 말을 싣는 글은 커밋되지 않은 잊기를 기다려 막힌다. 다른 글은 기다리지 않고, 취소한 부탁의 카드는 그대로 나간다', { skip }, async () => {
  const put = (key: string) => f.store.enqueue({ key, actor: f.policy.owner, scope: thread, revision: f.policy.revision, payload: { kind: 'message', channel: thread.channel, content: '글', classification: 'safe_summary' } });
  for (const kind of ['review', 'card', 'plain'] as const) {
    await clearOutbox();
    const input = await say();
    if (kind === 'card') assert.deepEqual(await approvals().open(card(input), f.policy), { opened: true });
    else await put(kind === 'review' ? `${REVIEW_SAY_KEY}refused:${input.jobId}:${randomUUID()}` : `plain:${input.jobId}`);
    const claimed = (await f.store.claimDelivery())!;
    const held = await whileForgetting(input, () => f.store.dispatchDelivery(claimed));
    assert.deepEqual(held, kind === 'plain' ? { order: 'done', result: 'dispatched' } : { order: 'waits', result: 'blocked' }, kind);
  }
  await clearOutbox();
  const cancelled = await say();
  assert.deepEqual(await approvals().open(card(cancelled), f.policy), { opened: true });
  await insertCancel(db, { inputJobId: cancelled.jobId, messageId: nextId() }, f.now());
  assert.equal(await f.store.dispatchDelivery((await f.store.claimDelivery())!), 'dispatched');
});
