import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, cp, link, lstat, mkdir, mkdtemp, open, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import type { Scope } from '../src/contracts.js';
import { Postgres, migrate } from '../src/database.js';
import type { Database } from '../src/database.js';
import { LedgerError } from '../src/deletion-ledger.js';
import type { DeletionEntry } from '../src/deletion-ledger.js';
import { FORGET_BATCH, FrontForgetRunner } from '../src/front-forget-runner.js';
import type { ForgetPorts } from '../src/front-forget-runner.js';
import { openForgets, recordForget } from '../src/front-forgets.js';
import { inputByMessage, insertInput, settleJob } from '../src/front-input-jobs.js';
import type { InputJob } from '../src/front-input-jobs.js';
import { FrontHistory, HISTORY_TEXT } from '../src/front-history.js';
import type { HistoryPorts } from '../src/front-history.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import { FrontSourceResponder } from '../src/front-source-responder.js';
import { FRONT_RAW_CLOCK_FILE, FRONT_RAW_MARKER_FILE, FRONT_RAW_MARKER_FORMAT, FRONT_RAW_MARKER_VERSION, FRONT_RAW_REF, FRONT_RAW_RETENTION_MS, FrontRawStore } from '../src/front-raw-store.js';
import { InputFollower } from '../src/olive-link-input.js';
import { Store } from '../src/store.js';
import { dropDatabase } from './drop-database.js';
import { localDatabase } from './helpers.js';
import { closeLedgers, faultyIo, initLedger, ledgerAt } from './ledger-fixture.js';
import type { Faults } from './ledger-fixture.js';

const OWNER = 'fixture-owner';
const NOW = 1_800_000_000_000;
const chat: Scope = { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-chat', parent: null };
const databases: PGlite[] = [];
const stores: FrontRawStore[] = [];
const folders: string[] = [];
await mkdir('.local', { recursive: true });
afterEach(async () => {
  await closeLedgers();
  for (const store of stores.splice(0)) await store.close().catch(() => {});
  for (const pglite of databases.splice(0)) await pglite.close();
});
after(async () => { for (const path of folders) await rm(path, { recursive: true, force: true }); });

let ids = 9_100_000;
const nextId = () => String(++ids);

// 실제 원문 보관소(임시 두 폴더)와 실제 원장 파일 위의 봇 하나. 임시 폴더 둘은 한 파일 시스템이라 같은 inode일 때만 같은 장치로 본다.
async function setup(options: { db?: Database } = {}) {
  let db = options.db;
  if (!db) { const local = await localDatabase(); databases.push(local.pg); db = local.db; }
  const root = await mkdtemp(join(tmpdir(), 'front-forget-'));
  const dirs = { primary: join(root, 'primary'), copy: join(root, 'copy') };
  for (const [role, path] of Object.entries(dirs)) {
    await mkdir(path);
    await chmod(path, 0o700);
    await writeFile(join(path, FRONT_RAW_MARKER_FILE), `${JSON.stringify({ format: FRONT_RAW_MARKER_FORMAT, version: FRONT_RAW_MARKER_VERSION, role, generation: randomUUID(), initializedAt: '2026-12-01T00:00:00Z' })}\n`);
    await chmod(join(path, FRONT_RAW_MARKER_FILE), 0o600);
  }
  const files = await initLedger('forget-ledger');
  folders.push(root, files.dir);
  const clock = { t: NOW };
  // 켜면 사본 폴더의 원문 파일을 지우는 것만 EIO로 실패한다.
  const copyDisk = { stuck: false };
  const store = new FrontRawStore({ dir: dirs.primary, copyDir: dirs.copy, now: () => clock.t, sameDevice: (a, b) => a.dev === b.dev && a.ino === b.ino, log: () => {}, io: {
    open, link, rename, readdir: path => readdir(path), lstat: path => lstat(path, { bigint: true }), uid: () => process.getuid!(),
    unlink: async path => {
      if (copyDisk.stuck && FRONT_RAW_REF.test(path.replace(`${dirs.copy}/`, 'front-raw/'))) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      await unlink(path);
    },
  } });
  stores.push(store);
  const desk = new FrontOliveDesk(db, store, () => clock.t, () => {}, { setInterval: () => 1, clearInterval: () => {} });
  const faults: Faults = {};
  const ledger = ledgerAt(files.dir, db, { io: faultyIo(faults), now: () => clock.t });
  await ledger.open();
  const logs: { event: string; fields?: Record<string, unknown> }[] = [];
  const finished: string[] = [];
  const ports: ForgetPorts = { db, now: () => clock.t, log: (event, fields) => { logs.push({ event, fields }); }, raw: () => desk.eraser(), ledger, kick: () => {}, finished: async (_tx, id) => { finished.push(id); } };
  return { db, root, dirs, clock, copyDisk, store, desk, faults, ledger, logs, finished, ports,
    runner: (over: Partial<ForgetPorts> = {}) => new FrontForgetRunner({ ...ports, ...over }),
    // 원문을 실제로 넣은 입력 하나. copies는 원문에 붙인 앞말이다. sent가 false면 감독에 아직 싣지 않은 말이다.
    say: async (copies: readonly InputJob[] = [], at = clock.t, sent = true): Promise<InputJob> => {
      const stored = await store.put(Buffer.from('{"v":1,"request":"비밀 이야기","quoted":[]}'), at);
      const messageId = nextId();
      await insertInput(db, { messageId, scope: chat, actorId: OWNER, sourceRef: stored.ref, sourceDigest: stored.digest, receivedAt: at, stopGeneration: 0,
        context: copies.map(copy => ({ inputJobId: copy.jobId, withReply: false })) }, clock.t);
      const job = (await inputByMessage(db, messageId))!;
      if (sent) await settleJob(db, 'front_input_jobs', job.jobId, 'queued', clock.t);
      return (await inputByMessage(db, messageId))!;
    },
    forget: async (input: InputJob, request = nextId()) => { await recordForget(db, { inputJobId: input.jobId, requestMessageId: request }, clock.t); return request; },
    // 감독이 열린 잊기에 모두 답했다.
    answer: async () => { for (const job of await openForgets(db)) await settleJob(db, 'front_input_forgets', job.jobId, 'recorded', clock.t); },
    held: (input: InputJob) => Object.values(dirs).filter(dir => existsSync(join(dir, input.sourceRef.slice('front-raw/'.length)))).length,
    row: async (input: InputJob) => (await db.query<{ removed: boolean; recorded: boolean; state: string }>('SELECT raw_removed_at IS NOT NULL AS removed, ledger_recorded_at IS NOT NULL AS recorded, state FROM front_input_forgets WHERE input_job_id = $1', [input.jobId])).rows[0] };
}
type Bed = Awaited<ReturnType<typeof setup>>;
const entryOf = (input: InputJob, deletedAt = NOW): DeletionEntry => ({ memoryId: input.sourceRef, createdAt: input.receivedAt, deletedAt });
// 사본 디스크가 빠진 것과 같다: 마운트 지점은 남고 표식이 없다.
const unplug = (bed: Bed) => rename(join(bed.dirs.copy, FRONT_RAW_MARKER_FILE), join(bed.root, 'marker'));
const plug = (bed: Bed) => rename(join(bed.root, 'marker'), join(bed.dirs.copy, FRONT_RAW_MARKER_FILE));
// 원장에서 원문 참조만. 끝을 알린 기록도 같은 원장에 있다.
const rawEntries = async (bed: Bed) => (await bed.ledger.entries()).filter(entry => entry.memoryId.startsWith('front-raw/'));
// 지운 원문 파일을 떠 두었다가 두 폴더(또는 고른 폴더)에 되돌린다.
const backup = async (bed: Bed, input: InputJob) => {
  const id = input.sourceRef.slice('front-raw/'.length);
  for (const role of ['primary', 'copy'] as const) await cp(join(bed.dirs[role], id), join(bed.root, `${role}-${id}`), { preserveTimestamps: true });
  return async (roles: readonly ('primary' | 'copy')[] = ['primary', 'copy']) => { for (const role of roles) await cp(join(bed.root, `${role}-${id}`), join(bed.dirs[role], id), { preserveTimestamps: true }); };
};
// 끝 알림을 조립하는 쪽처럼 받은 트랜잭션으로 발송함에 넣는다.
const noticing = (db: Database): Partial<ForgetPorts> => ({ db, finished: async (tx, id) => void await new Store(db, () => NOW).enqueue({ key: `notice:${id}`, actor: OWNER, scope: chat, revision: 'at-send',
  payload: { kind: 'message', channel: 'fixture-chat', content: '잊었어요.', classification: 'safe_summary' } }, tx) });
const outbox = async (db: Database) => (await db.query<{ key: string; state: string }>("SELECT idempotency_key AS key, state FROM outbox ORDER BY created_at, id")).rows;

test('차례: 원장에 적은 뒤 두 폴더에서 지우고, 감독이 답한 뒤에만 끝을 한 번 알린다. 잊지 않은 말의 원문은 그대로다', async () => {
  const bed = await setup();
  const asked = await bed.say();
  const copy = await bed.say([asked]);
  const other = await bed.say();
  const request = await bed.forget(asked);
  const heldAtAppend: number[] = [];
  const runner = bed.runner({ ledger: { has: (...args) => bed.ledger.has(...args), entries: () => bed.ledger.entries(), append: async entry => {
    heldAtAppend.push(bed.held(entry.memoryId === asked.sourceRef ? asked : copy));
    await bed.ledger.append(entry);
  } } });
  assert.deepEqual(await runner.tick(), { done: 2, left: 0 });
  assert.deepEqual(heldAtAppend, [2, 2]);
  assert.deepEqual([bed.held(asked), bed.held(copy), bed.held(other)], [0, 0, 2]);
  assert.deepEqual((await bed.ledger.entries()).sort((a, b) => a.memoryId.localeCompare(b.memoryId)), [entryOf(asked), entryOf(copy)].sort((a, b) => a.memoryId.localeCompare(b.memoryId)));
  assert.deepEqual(bed.finished, []);
  await bed.answer();
  assert.deepEqual(await runner.tick(), { done: 0, left: 0 });
  await runner.tick();
  await bed.runner().tick();
  assert.deepEqual(bed.finished, [request]);
  // 기록에는 참조와 글 ID가 없다.
  assert.doesNotMatch(JSON.stringify(bed.logs), new RegExp(`front-raw/|${request}`));
});

test('한쪽 디스크를 지우지 못하면 다른 쪽은 지우고 행을 열어 두며, 디스크가 돌아오면 새로 뜬 봇이 남은 쪽을 지우고 끝을 알린다', async () => {
  const bed = await setup();
  const input = await bed.say();
  const request = await bed.forget(input);
  await bed.answer();
  await unplug(bed);
  assert.deepEqual(await bed.runner().tick(), { done: 0, left: 1 });
  assert.equal(existsSync(join(bed.dirs.primary, input.sourceRef.slice('front-raw/'.length))), false);
  assert.deepEqual([bed.held(input), await bed.row(input), bed.finished], [1, { removed: false, recorded: true, state: 'confirmed' }, []]);
  assert.deepEqual(bed.logs, [{ event: 'front_forget_failed', fields: { failures: { 'raw:missing': 1 } } }]);
  await plug(bed);
  assert.deepEqual(await bed.runner().tick(), { done: 1, left: 0 });
  assert.deepEqual([bed.held(input), bed.finished, (await rawEntries(bed)).length], [0, [request], 1]);
});

test('원장에 적지 못해도 파일은 지우고, 끝은 원장이 적힌 뒤에 알린다. 답만 잃은 기록은 다시 적지 않는다', async () => {
  const bed = await setup();
  const input = await bed.say();
  const request = await bed.forget(input);
  await bed.answer();
  bed.faults.write = 'ENOSPC';
  const runner = bed.runner();
  assert.deepEqual(await runner.tick(), { done: 0, left: 1 });
  assert.deepEqual([bed.held(input), await bed.row(input), bed.finished], [0, { removed: true, recorded: false, state: 'confirmed' }, []]);
  bed.faults.write = undefined;
  const lost = bed.runner({ ledger: { has: (...args) => bed.ledger.has(...args), entries: () => bed.ledger.entries(), append: async entry => { await bed.ledger.append(entry); throw new Error('response_lost'); } } });
  assert.deepEqual(await lost.tick(), { done: 0, left: 1 });
  assert.deepEqual(bed.finished, []);
  assert.deepEqual(await runner.tick(), { done: 1, left: 0 });
  assert.deepEqual([bed.finished, await rawEntries(bed)], [[request], [entryOf(input)]]);
});

test('지운 뒤 행에 적기 전에 봇이 죽어도 새로 뜬 봇이 이어서 끝낸다. 파일이 원래 없던 말도 끝난다', async () => {
  const bed = await setup();
  const input = await bed.say();
  const gone = await bed.say();
  await bed.store.forget(gone.sourceRef);
  const requests = [await bed.forget(input), await bed.forget(gone)];
  await bed.answer();
  const dying: ForgetPorts['db'] = { transaction: bed.db.transaction, query: (sql, params) => { if (sql.startsWith('UPDATE front_input_forgets')) throw new Error('killed'); return bed.db.query(sql, params); } };
  assert.deepEqual(await bed.runner({ db: dying }).tick(), { done: 0, left: 2 });
  assert.deepEqual([bed.held(input), await bed.row(input), bed.finished], [0, { removed: false, recorded: false, state: 'confirmed' }, []]);
  assert.deepEqual(await bed.runner().tick(), { done: 2, left: 0 });
  assert.deepEqual([bed.finished.sort(), (await rawEntries(bed)).length], [requests.sort(), 2]);
});

test('기한이 지나 정리가 원문을 이미 지운 말도 원장에 적힌 뒤에만 끝을 알린다. 원장에는 참조와 시각만 남는다', async () => {
  const bed = await setup();
  const input = await bed.say();
  bed.clock.t += FRONT_RAW_RETENTION_MS;
  await bed.store.purgeExpired();
  assert.equal(bed.held(input), 0);
  const request = await bed.forget(input);
  await bed.answer();
  bed.faults.write = 'ENOSPC';
  await bed.runner().tick();
  assert.deepEqual([await bed.row(input), bed.finished], [{ removed: true, recorded: false, state: 'confirmed' }, []]);
  bed.faults.write = undefined;
  for (let i = 0; i < 2; i++) await bed.runner().tick();
  assert.deepEqual([bed.finished, await rawEntries(bed)], [[request], [entryOf(input, bed.clock.t)]]);
  assert.doesNotMatch(JSON.stringify(bed.logs), new RegExp(`front-raw/|${request}|${input.messageId}`));
});

test('보관소가 없는 배치에서는 원장만 적고 행을 열어 둔다', async () => {
  const bed = await setup();
  const input = await bed.say();
  await bed.forget(input);
  const bare = new FrontOliveDesk(bed.db, null, () => bed.clock.t, () => {}, { setInterval: () => 1, clearInterval: () => {} });
  assert.deepEqual(await bed.runner({ raw: () => bare.eraser() }).tick(), { done: 0, left: 1 });
  assert.deepEqual([await bed.row(input), bed.held(input)], [{ removed: false, recorded: true, state: 'open' }, 2]);
});

test('지우지 못하는 행이 한 박자를 다 채워도 뒤의 행은 다음 박자에 지워지고, 막힌 행도 차례가 돌아온다', async () => {
  const bed = await setup();
  const stuck = new Set<string>();
  for (let i = 0; i < FORGET_BATCH; i++) {
    const messageId = nextId();
    await insertInput(bed.db, { messageId, scope: chat, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'c'.repeat(64), receivedAt: NOW, stopGeneration: 0 }, NOW);
    const job = (await inputByMessage(bed.db, messageId))!;
    stuck.add(job.sourceRef);
    await bed.forget(job);
  }
  bed.clock.t += 1;
  const input = await bed.say();
  await bed.forget(input);
  const runner = bed.runner({ raw: () => ({ forget: async ref => { if (stuck.has(ref)) throw new Error('stuck'); return bed.store.forget(ref); } }) });
  assert.deepEqual(await runner.tick(), { done: 0, left: FORGET_BATCH + 1 });
  assert.equal(bed.held(input), 2);
  assert.deepEqual(await runner.tick(), { done: 1, left: FORGET_BATCH });
  assert.equal(bed.held(input), 0);
  stuck.clear();
  assert.deepEqual(await runner.tick(), { done: FORGET_BATCH, left: 0 });
});

test('순회의 끝: 순회 도중에 박자마다 한 묶음씩 새 행이 이어져도, 한 번 실패한 행을 다음 순회에 다시 한다', async () => {
  const bed = await setup();
  const add = async () => {
    bed.clock.t += 1;
    const added: InputJob[] = [];
    for (let i = 0; i < FORGET_BATCH; i++) {
      const messageId = nextId();
      await insertInput(bed.db, { messageId, scope: chat, actorId: OWNER, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'c'.repeat(64), receivedAt: NOW, stopGeneration: 0 }, bed.clock.t);
      added.push((await inputByMessage(bed.db, messageId))!);
      await bed.forget(added.at(-1)!);
    }
    return added;
  };
  // 두 묶음이라 첫 박자는 순회의 가운데에서 끝난다.
  const [failed] = await add();
  await add();
  let failures = 1;
  const runner = bed.runner({ ledger: { has: (...args) => bed.ledger.has(...args), entries: () => bed.ledger.entries(), append: async entry => {
    if (entry.memoryId === failed!.sourceRef && failures-- > 0) throw new Error('once');
    await bed.ledger.append(entry);
  } } });
  assert.deepEqual(await runner.tick(), { done: FORGET_BATCH - 1, left: FORGET_BATCH + 1 });
  for (let i = 0; i < 2; i++) { await add(); await runner.tick(); }
  assert.equal((await bed.row(failed!))!.recorded, true);
});

test('복원된 사본: 다시 지우지 못한 부탁의 끝만 미루고 다른 부탁은 알리며, 다시 지운 뒤에 알린다', async () => {
  const bed = await setup();
  const [stuck, fine] = [await bed.say(), await bed.say()];
  const requests = { stuck: await bed.forget(stuck), fine: await bed.forget(fine) };
  const restore = await backup(bed, stuck);
  assert.deepEqual(await bed.runner().tick(), { done: 2, left: 0 });
  // 봇이 멈춘 사이 파일을 되돌렸고, 감독의 답은 새 봇이 뜬 뒤에 온다.
  await restore();
  assert.equal(bed.held(stuck), 2);
  let broken = true;
  const runner = bed.runner({ raw: () => ({ forget: async ref => { if (broken && ref === stuck.sourceRef) throw new Error('io'); return bed.store.forget(ref); } }) });
  assert.deepEqual(await runner.reapply(), { applied: 0, left: 1 });
  await bed.answer();
  await runner.tick();
  assert.deepEqual([bed.held(stuck), bed.finished], [2, [requests.fine]]);
  broken = false;
  await runner.tick();
  assert.deepEqual([bed.held(stuck), bed.finished], [0, [requests.fine, requests.stuck]]);
});

test('복원된 사본: 원장을 아직 읽지 못한 봇은 끝을 알리지 않고, reapply를 다시 부르지 않아도 박자가 읽어 지운 뒤 알린다', async () => {
  const bed = await setup();
  const input = await bed.say();
  const request = await bed.forget(input);
  const restore = await backup(bed, input);
  await bed.runner().tick();
  await restore();
  await bed.answer();
  let unread = true;
  const runner = bed.runner({ ledger: { has: (...args) => bed.ledger.has(...args), append: entry => bed.ledger.append(entry), entries: async () => { if (unread) throw new Error('io'); return bed.ledger.entries(); } } });
  await assert.rejects(runner.reapply(), { message: 'io' });
  await runner.tick();
  assert.deepEqual([bed.held(input), bed.finished], [2, []]);
  unread = false;
  await runner.tick();
  assert.deepEqual([bed.held(input), bed.finished], [0, [request]]);
});

test('복원된 사본: 지웠지만 원장에 적지 못한 말의 파일이 돌아와도, 다시 지우기 전에는 끝을 알리지 않는다', async () => {
  const bed = await setup();
  const input = await bed.say();
  const request = await bed.forget(input);
  await bed.answer();
  const restore = await backup(bed, input);
  bed.faults.write = 'ENOSPC';
  await bed.runner().tick();
  assert.deepEqual(await bed.row(input), { removed: true, recorded: false, state: 'confirmed' });
  bed.faults.write = undefined;
  await restore();
  let broken = true;
  const runner = bed.runner({ raw: () => ({ forget: async ref => { if (broken) throw new Error('io'); return bed.store.forget(ref); } }) });
  for (let i = 0; i < 2; i++) await runner.tick();
  assert.deepEqual([bed.held(input), bed.finished], [2, []]);
  broken = false;
  await runner.tick();
  assert.deepEqual([bed.held(input), bed.finished], [0, [request]]);
});

test('복원된 사본과 실행기 둘: 한쪽이 원장에는 적고 다시 지우지 못하면 행이 열린 채 남아, 다른 쪽도 끝을 알리지 않는다', async () => {
  const bed = await setup();
  const input = await bed.say();
  const request = await bed.forget(input);
  await bed.answer();
  const restore = await backup(bed, input);
  bed.faults.write = 'ENOSPC';
  await bed.runner().tick();
  assert.deepEqual([bed.held(input), await bed.row(input)], [0, { removed: true, recorded: false, state: 'confirmed' }]);
  bed.faults.write = undefined;
  await restore(['copy']);
  bed.copyDisk.stuck = true;
  // 둘 다 원장이 빈 때에 읽어 둔다. 그 뒤 한쪽이 적은 항목을 다른 쪽은 모른다.
  const runners = [bed.runner(noticing(bed.db)), bed.runner(noticing(bed.db))];
  for (const runner of runners) assert.deepEqual(await runner.reapply(), { applied: 0, left: 0 });
  for (const runner of runners) await runner.tick();
  assert.deepEqual([bed.held(input), await outbox(bed.db)], [1, []]);
  assert.deepEqual(await bed.row(input), { removed: true, recorded: false, state: 'confirmed' });
  assert.deepEqual(await rawEntries(bed), [entryOf(input)]);
  bed.copyDisk.stuck = false;
  for (const runner of runners) await runner.tick();
  assert.deepEqual([bed.held(input), await bed.row(input), await outbox(bed.db)], [0, { removed: true, recorded: true, state: 'confirmed' }, [{ key: `notice:${request}`, state: 'pending' }]]);
  assert.deepEqual(await rawEntries(bed), [entryOf(input)]);
});

test('복원된 사본과 실행기 둘: 두 칸이 모두 찬 뒤 돌아온 사본을 복원 전에 원장을 읽은 실행기는 몰라도, 알리기 직전에 다시 지우지 못하면 알리지 않는다', async () => {
  const bed = await setup();
  const input = await bed.say();
  const request = await bed.forget(input);
  const restore = await backup(bed, input);
  await bed.runner().tick();
  // 원장에 이미 끝난 항목이 있어도, 이때 다시 지우고 나면 목록에서 빠진다.
  const early = bed.runner(noticing(bed.db));
  assert.deepEqual(await early.reapply(), { applied: 0, left: 0 });
  await restore(['copy']);
  bed.copyDisk.stuck = true;
  const late = bed.runner(noticing(bed.db));
  assert.deepEqual(await late.reapply(), { applied: 0, left: 1 });
  await bed.answer();
  for (let i = 0; i < 2; i++) for (const runner of [late, early]) await runner.tick();
  assert.deepEqual([bed.held(input), await outbox(bed.db)], [1, []]);
  bed.copyDisk.stuck = false;
  for (const runner of [early, late]) await runner.tick();
  assert.deepEqual([bed.held(input), await outbox(bed.db)], [0, [{ key: `notice:${request}`, state: 'pending' }]]);
});

test('DB 복원: 알리기 직전으로 되돌려도 이미 알린 끝은 발송함에 다시 들지 않고, 아직 알리지 않은 부탁은 알린다', async () => {
  const path = await mkdtemp('.local/front-forget-restore-');
  folders.push(path);
  let local = await localDatabase(`${path}/db`);
  try {
    const before = await setup({ db: local.db });
    const input = await before.say();
    const request = await before.forget(input);
    await before.runner(noticing(local.db)).tick();
    await before.answer();
    const pending = await before.say();
    const later = await before.forget(pending);
    await before.runner(noticing(local.db)).reapply();
    await local.pg.close();
    await cp(`${path}/db`, `${path}/backup`, { recursive: true });
    local = await localDatabase(`${path}/db`);
    await before.runner(noticing(local.db)).tick();
    assert.deepEqual(await outbox(local.db), [{ key: `notice:${request}`, state: 'pending' }]);
    await local.db.query("UPDATE outbox SET state = 'sent', external_id = '1'");
    await local.pg.close();
    await rm(`${path}/db`, { recursive: true });
    await cp(`${path}/backup`, `${path}/db`, { recursive: true });
    local = await localDatabase(`${path}/db`);
    assert.deepEqual(await outbox(local.db), []);
    const restored = before.runner(noticing(local.db));
    await restored.reapply();
    await restored.tick();
    assert.deepEqual(await outbox(local.db), []);
    for (const job of await openForgets(local.db)) await settleJob(local.db, 'front_input_forgets', job.jobId, 'recorded', NOW);
    await restored.tick();
    await restored.tick();
    assert.deepEqual(await outbox(local.db), [{ key: `notice:${later}`, state: 'pending' }]);
  } finally { await local.pg.close(); }
});

test('끝을 알린 기록: 원장에 적지 못하면 다시 알리지 않고 다음 박자에 적으며, 잊기가 다른 때로 다시 적힌 DB에서도 같은 부탁을 알아본다', async () => {
  const bed = await setup();
  const request = await bed.forget(await bed.say());
  await bed.answer();
  let failures = 1;
  const runner = bed.runner({ ledger: { has: (...args) => bed.ledger.has(...args), entries: () => bed.ledger.entries(), append: async entry => {
    if (!entry.memoryId.startsWith('front-raw/') && failures-- > 0) throw new Error('once');
    await bed.ledger.append(entry);
  } } });
  const finishes = async () => (await bed.ledger.entries()).length - (await rawEntries(bed)).length;
  await runner.tick();
  assert.deepEqual([bed.finished, await finishes()], [[request], 0]);
  for (let i = 0; i < 2; i++) await runner.tick();
  assert.deepEqual([bed.finished, await finishes()], [[request], 1]);
  const other = await setup();
  other.clock.t += 5_000;
  await other.forget(await other.say(), request);
  await other.answer();
  const fresh = await other.forget(await other.say());
  await other.answer();
  await other.runner({ ledger: bed.ledger }).tick();
  assert.deepEqual(other.finished, [fresh]);
});

test('끝을 알린 기록: 한 박자에 여러 부탁이 끝나면 하나를 알릴 때마다 원장에 적고 다음 것을 알린다', async () => {
  const bed = await setup();
  for (let i = 0; i < 3; i++) await bed.forget(await bed.say());
  await bed.answer();
  const loggedBefore: number[] = [];
  await bed.runner({ finished: async () => { loggedBefore.push((await bed.ledger.entries()).length - (await rawEntries(bed)).length); } }).tick();
  assert.deepEqual(loggedBefore, [0, 1, 2]);
});

test('끝 알림: 알린 뒤 늦은 사본의 행이 더해지면 그 원문도 지우지만 다시 알리지 않는다. 알림이 실패하면 표식도 남지 않아 다시 하고 다른 부탁은 막지 않는다', async () => {
  const bed = await setup();
  const [first, second] = [await bed.say(), await bed.say()];
  const requests = [await bed.forget(first, '7001'), await bed.forget(second, '7002')];
  await bed.answer();
  const failing = bed.runner({ finished: async (tx, id) => {
    await tx.query("INSERT INTO controls(key, value) VALUES ($1, 'true')", [`notice:${id}`]);
    if (id === '7001') throw new Error('notice_failed');
  } });
  await failing.tick();
  const notices = async () => (await bed.db.query<{ key: string }>("SELECT key FROM controls WHERE key LIKE 'notice:%' ORDER BY key")).rows.map(row => row.key);
  assert.deepEqual(await notices(), ['notice:7002']);
  await bed.runner().tick();
  assert.deepEqual(bed.finished, [requests[0]]);
  const late = await bed.say([first]);
  assert.equal((await recordForget(bed.db, { inputJobId: first.jobId, requestMessageId: '7001' }, bed.clock.t)).recorded, 1);
  assert.deepEqual(await bed.runner().tick(), { done: 1, left: 0 });
  await bed.answer();
  await bed.runner().tick();
  assert.deepEqual([bed.held(late), bed.finished], [0, [requests[0]]]);
});

test('겹침: 새 말이 앞말을 읽어 간 사이에 그 말을 잊고 지우고 끝까지 알려도, 늦게 저장된 사본은 감독에 가지 않고 지워지며 알림은 한 번이다', async () => {
  const bed = await setup();
  const link = { agreed: () => true, kickInputs: () => {} };
  bed.desk.attach(link);
  bed.desk.start();
  while (!bed.desk.ready()) await new Promise(resolve => setImmediate(resolve));
  const asked = await bed.say();
  const messageId = nextId();
  let request = '';
  assert.equal(await bed.desk.submit({ messageId, scope: chat, actorId: OWNER, request: '이어서', quoted: [], stopGeneration: 0, context: [{ kind: 'history', read: async () => {
    const text = (await bed.store.read(asked.sourceRef))!.bytes.toString('utf8');
    request = await bed.forget(asked);
    await bed.answer();
    await bed.runner().tick();
    return { text, receivedAt: asked.receivedAt, from: [{ inputJobId: asked.jobId, withReply: false }] };
  } }] }), 'accepted');
  const late = (await inputByMessage(bed.db, messageId))!;
  assert.deepEqual([bed.held(asked), bed.held(late), bed.finished], [0, 2, [request]]);
  const sent: string[] = [];
  const follower = new InputFollower({ db: bed.db, store: new Store(bed.db, () => bed.clock.t), log: () => {}, now: () => bed.clock.t, resendMinMs: 0, resendMaxMs: 0 },
    { closed: () => false, agreed: () => true, request: async action => { sent.push(action); return null; } });
  for (let i = 0; i < 2; i++) { follower.kick(); await follower.settled(); }
  assert.deepEqual(await bed.runner().tick(), { done: 1, left: 0 });
  assert.deepEqual([sent, bed.held(late), await bed.row(late), bed.finished], [[], 0, { removed: true, recorded: true, state: 'confirmed' }, [request]]);
  await bed.desk.stop();
});

test('원장 다시 적용: 잊기 표가 비어도 원장만으로 지우고 그 말의 행을 되살린다. 받은 지 7일이 된 항목과 옛 기억 항목은 보지 않고, 원장은 바뀌지 않으며, 못 지운 것은 박자가 다시 한다', async () => {
  const bed = await setup();
  const [input, blocked, kept] = [await bed.say(), await bed.say(), await bed.say()];
  const memory: DeletionEntry = { memoryId: randomUUID(), createdAt: NOW, deletedAt: NOW };
  const old = `front-raw/${randomUUID()}`;
  const edge = `front-raw/${randomUUID()}`;
  for (const entry of [memory, { memoryId: old, createdAt: NOW - FRONT_RAW_RETENTION_MS, deletedAt: NOW }, { memoryId: edge, createdAt: NOW - FRONT_RAW_RETENTION_MS + 1, deletedAt: NOW },
    entryOf(input), entryOf(blocked), entryOf(input)]) await bed.ledger.append(entry);
  const before = await bed.ledger.entries();
  const tried: string[] = [];
  let broken = true;
  const runner = bed.runner({ raw: () => ({ forget: async ref => { tried.push(ref); if (broken && ref === blocked.sourceRef) throw new Error('io'); return bed.store.forget(ref); } }) });
  assert.deepEqual(await runner.reapply(), { applied: 1, left: 1 });
  assert.deepEqual(tried, [edge, input.sourceRef, blocked.sourceRef]);
  assert.deepEqual([bed.held(input), bed.held(blocked), bed.held(kept)], [0, 2, 2]);
  broken = false;
  assert.deepEqual(await runner.tick(), { done: 2, left: 0 });
  assert.deepEqual([bed.held(blocked), bed.held(kept), (await openForgets(bed.db)).map(job => job.inputJobId).sort(), await bed.row(kept)], [0, 2, [input.jobId, blocked.jobId].sort(), undefined]);
  assert.deepEqual(await runner.reapply(), { applied: 0, left: 0 });
  assert.deepEqual(await bed.ledger.entries(), before);
  assert.deepEqual(bed.finished, []);
  bed.faults.read = 'EIO';
  await assert.rejects(runner.reapply(), { reason: 'io' });
});

// 감독이 원문의 첫 조각을 물었을 때 받는 답. 답하지 않으면 비어 있다.
async function fetchPiece(bed: Bed, input: InputJob): Promise<string[]> {
  const pieces: string[] = [];
  const responder = new FrontSourceResponder({ db: bed.db, gate: { authorize: async () => ({}) as never }, conversation: async () => undefined, raw: () => bed.desk.stored(), now: () => bed.clock.t, log: () => {} });
  await responder.respond({ input_job_id: input.jobId, source_ref: input.sourceRef, source_digest: input.sourceDigest, offset: 0 } as never, 'x', { closed: () => false, agreed: () => true, reply: body => { pieces.push((body.piece as { state: string }).state); return true; } });
  return pieces;
}
// 감독의 대역. 실제 감독처럼 줄 맨 앞의 말만 묻고, 원문을 받거나 그 말의 source_forgotten을 받아야 다음 말로 넘어간다. "줄 수 없음"과 답 없음에는 그대로 멈춘다.
function supervisor(bed: Bed) {
  const queue: InputJob[] = [];
  const processed: string[] = [];
  const follower = new InputFollower({ db: bed.db, store: new Store(bed.db, () => bed.clock.t), log: () => {}, now: () => bed.clock.t, resendMinMs: 0, resendMaxMs: 0 },
    { closed: () => false, agreed: () => true, request: async (action, body) => {
      assert.equal(action, 'source_forgotten');
      const at = queue.findIndex(input => input.sourceRef === body.source_ref);
      if (at >= 0) queue.splice(at, 1);
      return { status: { state: 'confirmed', result: { outcome: 'recorded' } } };
    } });
  return { queue, processed, follower,
    ask: async () => { for (let i = 0; i < 5 && queue.length && (await fetchPiece(bed, queue[0]!))[0] === 'chunk'; i++) processed.push(queue.shift()!.jobId); } };
}

test('복원: 켠 봇은 원장을 다시 적용할 때까지 앞말을 붙이지 않는다. 감독의 물음에는 답하고, 원장을 읽은 뒤에는 잊은 말만 못 지웠어도 없다고 답한다', async () => {
  const bed = await setup();
  // 잊은 뒤에 DB와 두 폴더를 잊기 전으로 되돌렸다. 근거는 원장에만 있다.
  const forgotten = await bed.say();
  const kept = await bed.say();
  await bed.ledger.append(entryOf(forgotten));
  bed.clock.t += 60_000;
  bed.desk.attach({ agreed: () => true, kickInputs: () => {} });
  bed.desk.start();
  for (let i = 0; i < 400 && !bed.desk.ready(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  const runner = bed.runner();
  bed.desk.attachForgets(() => runner.ready());
  const fresh = await bed.say();
  const message = (input: InputJob, content: string) => [input.messageId, { authorId: OWNER, person: true, own: false, content }] as const;
  const history = (over: Partial<HistoryPorts> = {}) => new FrontHistory({ db: bed.db, gate: { current: async () => ({ services: [] }) as never }, reader: { pickMessages: async (_channel, _before, wanted) => ({ count: 1, oldest: '1',
    messages: new Map([message(forgotten, '비밀 이야기'), message(kept, '남은 이야기'), message(fresh, '새 이야기')].filter(([id]) => wanted.has(id))) }) },
    raw: () => bed.desk.source(), limits: { discordPauseUntil: async () => 0, recordRateLimit: async () => {} }, replies: false, now: () => bed.clock.t, log: () => {}, ...over });
  const attached = async (over: Partial<HistoryPorts> = {}) => ((await history(over).source({ id: '9999999', actor: OWNER, scope: chat }).read(new AbortController().signal)) as { text: string }).text;
  const fetched = (input: InputJob) => fetchPiece(bed, input);
  const seen = async () => [await attached(), await fetched(forgotten), await fetched(kept), await fetched(fresh)];
  const unread = `${HISTORY_TEXT.head}\n${HISTORY_TEXT.unread}`;
  // 원장을 읽기 전에는 무엇을 잊었는지 모른다. 앞말만 붙이지 않는다.
  const early = [unread, ['chunk'], ['chunk'], ['chunk']];
  assert.deepEqual(await seen(), early);
  bed.faults.read = 'EIO';
  await assert.rejects(runner.reapply());
  assert.deepEqual(await seen(), early);
  bed.faults.read = undefined;
  bed.copyDisk.stuck = true;
  assert.equal((await runner.reapply()).left, 1);
  assert.deepEqual([await seen(), bed.held(forgotten)], [[unread, ['unavailable'], ['chunk'], ['chunk']], 1]);
  bed.copyDisk.stuck = false;
  await runner.tick();
  const [text, ...answers] = await seen();
  assert.deepEqual(answers, [['unavailable'], ['chunk'], ['chunk']]);
  assert.match(String(text), /남은 이야기[^]*새 이야기/);
  assert.doesNotMatch(String(text), /비밀/);
  // 앞말을 읽는 동안 끝난 잊기: 행을 읽기 전에 물은 답을 쓴다.
  const channels: string[] = [];
  let busy = true;
  const query: Database['query'] = async (sql, params) => { const rows = await bed.db.query(sql, params); if (sql.includes('source_ref')) busy = false; return rows as never; };
  assert.equal(await attached({ raw: channel => { channels.push(channel); return busy ? null : bed.desk.source(); }, db: { query, transaction: fn => fn({ query, transaction: () => { throw new Error('nested'); } }) } }), unread);
  assert.deepEqual([channels, busy], [[chat.channel], false]);
  await bed.desk.stop();
});

test('감독의 줄: 원장이 닫혀 있어도 뜨기 전에 받은 부탁과 그 뒤의 새 부탁이 모두 처리된다', async () => {
  const bed = await setup();
  const olive = supervisor(bed);
  const before = await bed.say();
  bed.clock.t += 60_000;
  bed.desk.attach({ agreed: () => true, kickInputs: () => {} });
  bed.desk.start();
  for (let i = 0; i < 400 && !bed.desk.ready(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  const runner = bed.runner({ ledger: { has: (...args) => bed.ledger.has(...args), append: entry => bed.ledger.append(entry), entries: async () => { throw new LedgerError('generation_mismatch', 'generation'); } } });
  bed.desk.attachForgets(() => runner.ready());
  await assert.rejects(runner.reapply(), { reason: 'generation_mismatch' });
  await runner.tick();
  const fresh: InputJob[] = [];
  for (const messageId of [nextId(), nextId()]) {
    assert.equal(await bed.desk.submit({ messageId, scope: chat, actorId: OWNER, request: '새 부탁', quoted: [], stopGeneration: 0 }), 'accepted');
    await settleJob(bed.db, 'front_input_jobs', (await inputByMessage(bed.db, messageId))!.jobId, 'queued', bed.clock.t);
    fresh.push((await inputByMessage(bed.db, messageId))!);
  }
  olive.queue.push(before, ...fresh);
  await olive.ask();
  assert.deepEqual([olive.processed, runner.ready()], [[before, ...fresh].map(input => input.jobId), false]);
  await bed.desk.stop();
});

test('감독의 줄: 되돌린 DB에 행이 없는 잊은 말이 맨 앞에 있고 그 파일을 지우지 못해도, 원문 없이 다시 잊었다고 알려 뒤의 부탁이 처리된다. 끝은 알리지 않는다', async () => {
  const bed = await setup();
  const olive = supervisor(bed);
  const [forgotten, kept] = [await bed.say(), await bed.say()];
  await bed.ledger.append(entryOf(forgotten));
  bed.desk.attach({ agreed: () => true, kickInputs: () => {} });
  bed.desk.start();
  for (let i = 0; i < 400 && !bed.desk.ready(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  bed.copyDisk.stuck = true;
  const runner = bed.runner({ kick: () => { olive.follower.kick(); } });
  bed.desk.attachForgets(() => runner.ready());
  olive.queue.push(forgotten, kept);
  assert.equal((await runner.reapply()).left, 1);
  await olive.follower.settled();
  await olive.ask();
  assert.deepEqual([olive.processed, olive.queue.length, bed.held(forgotten)], [[kept.jobId], 0, 1]);
  assert.equal((await runner.reapply()).left, 1);
  bed.copyDisk.stuck = false;
  await runner.tick();
  assert.deepEqual([bed.held(forgotten), await bed.row(forgotten), bed.finished], [0, { removed: true, recorded: true, state: 'confirmed' }, []]);
  assert.deepEqual(await bed.ledger.entries(), [entryOf(forgotten)]);
  await bed.desk.stop();
});

test('주 폴더를 잃은 날: 새 표식의 빈 주 폴더에 사본의 원문 파일만 복사하고 새로 열면 만료 전 말은 읽히고, 만료된 말은 읽히지 않고 정리되며, 원장에 잊음이 있는 말은 원장을 적용한 뒤 읽히지 않는다', async () => {
  const bed = await setup();
  const expired = await bed.say([], NOW - FRONT_RAW_RETENTION_MS + 60_000);
  const [forgotten, kept] = [await bed.say(), await bed.say()];
  await bed.forget(forgotten);
  // 사본 디스크가 지우지 못한 채 주 디스크를 잃었다. 잊음은 원장에 있고 파일은 사본에만 있다.
  bed.copyDisk.stuck = true;
  assert.equal((await bed.runner().tick()).left, 1);
  assert.deepEqual([bed.held(expired), bed.held(forgotten), bed.held(kept)], [2, 1, 2]);
  await bed.store.close();
  const primary = join(bed.root, 'new-primary');
  await mkdir(primary);
  await chmod(primary, 0o700);
  await writeFile(join(primary, FRONT_RAW_MARKER_FILE), `${JSON.stringify({ format: FRONT_RAW_MARKER_FORMAT, version: FRONT_RAW_MARKER_VERSION, role: 'primary', generation: randomUUID(), initializedAt: '2026-12-02T00:00:00Z' })}\n`, { mode: 0o600 });
  const copied = (await readdir(bed.dirs.copy)).filter(name => FRONT_RAW_REF.test(`front-raw/${name}`));
  assert.equal(copied.length, 3);
  for (const name of copied) await cp(join(bed.dirs.copy, name), join(primary, name), { preserveTimestamps: true });
  bed.clock.t = NOW + 60_000;
  const restored = new FrontRawStore({ dir: primary, copyDir: bed.dirs.copy, now: () => bed.clock.t, sameDevice: (a, b) => a.dev === b.dev && a.ino === b.ino, log: () => {} });
  stores.push(restored);
  const text = async (input: InputJob) => (await restored.read(input.sourceRef))?.bytes.toString('utf8') ?? null;
  assert.match(String(await text(kept)), /비밀 이야기/);
  assert.equal(await text(expired), null);
  assert.deepEqual(await restored.purgeExpired(), { purged: 2, overdue: 0, unreadable: 0, complete: true });
  assert.deepEqual(await bed.runner({ raw: () => restored }).reapply(), { applied: 1, left: 0 });
  assert.deepEqual([await text(forgotten), await text(kept) !== null], [null, true]);
  const names = async (dir: string) => (await readdir(dir)).filter(name => FRONT_RAW_REF.test(`front-raw/${name}`));
  assert.deepEqual([await names(primary), await names(bed.dirs.copy)], [[kept.sourceRef.slice('front-raw/'.length)], [kept.sourceRef.slice('front-raw/'.length)]]);
});

test('폴더에는 표식과 하한과 잊지 않은 말의 원문만 남는다', async () => {
  const bed = await setup();
  const inputs = [await bed.say(), await bed.say(), await bed.say()];
  await bed.forget(inputs[1]!);
  await bed.runner().tick();
  const expected = [FRONT_RAW_CLOCK_FILE, FRONT_RAW_MARKER_FILE, ...[inputs[0]!, inputs[2]!].map(input => input.sourceRef.slice('front-raw/'.length))].sort();
  for (const dir of Object.values(bed.dirs)) assert.deepEqual(readdirSync(dir).sort(), expected);
});

test('이 모듈을 가져오는 운영 코드는 스위치를 보고 조립하는 진입점 하나다', () => {
  const src = new URL('../../src/', import.meta.url).pathname;
  const callers = readdirSync(src).filter(name => name.endsWith('.ts') && name !== 'front-forget-runner.ts' && readFileSync(src + name, 'utf8').includes("front-forget-runner.js'"));
  assert.deepEqual(callers, ['main.ts']);
  // 깨우지 않으면 되살린 잊기 행이 다시 연결할 때까지 감독에 가지 않는다.
  assert.match(readFileSync(`${src}main.ts`, 'utf8'), /new FrontForgetRunner\(\{[^;]*kick: \(\) => \{ oliveLink\?\.kickInputs\(\); \}/);
});

const socket = process.env.HOMELAB_TEST_PG_SOCKET;
const skip = socket ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)';
// 빈 데이터베이스 하나를 만들어 run에 주고 지운다.
async function onPostgres(run: (db: Database) => Promise<void>): Promise<void> {
  const admin = new pg.Pool({ host: socket, user: 'postgres', database: 'postgres', max: 1 });
  const name = `forgetrun_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const pool = new pg.Pool({ host: socket, user: 'postgres', database: name, max: 6 });
  try {
    const db = new Postgres(pool);
    await migrate(db);
    await run(db);
    await closeLedgers();
  } finally {
    await pool.end();
    await dropDatabase(admin, name);
    await admin.end();
  }
}
const marks = async (db: Database) => (await db.query<{ input: string; cause: string }>('SELECT input_job_id AS input, cause, job_id, request_message_id, request_digest, created_at::text FROM front_input_forgets ORDER BY input_job_id')).rows;
const causesOf = async (db: Database, inputs: readonly InputJob[]) => {
  const all = await marks(db);
  return inputs.map(input => all.find(row => row.input === input.jobId)?.cause ?? null);
};
// 감독이 싣는 것을 모두 받는다. 링크가 새로 붙은 것과 같다.
async function connect(bed: Bed): Promise<void> {
  const follower = new InputFollower({ db: bed.db, store: new Store(bed.db, () => bed.clock.t), log: () => {}, now: () => bed.clock.t, resendMinMs: 0, resendMaxMs: 0 },
    { closed: () => false, agreed: () => true, request: async action => ({ status: { state: 'confirmed', result: { outcome: action === 'input_submit' ? 'queued' : 'recorded' } } }) });
  follower.kick();
  await follower.settled();
}
// 잊지 않은 말 하나의 끝: 입력의 결과, 남은 원문 파일의 수, 원장에 적혔는가.
const fate = async (bed: Bed, input: InputJob) => [(await inputByMessage(bed.db, input.messageId))!.outcome, bed.held(input), (await rawEntries(bed)).some(entry => entry.memoryId === input.sourceRef)];

const onPglite: typeof onPostgres = async run => { const local = await localDatabase(); databases.push(local.pg); await run(local.db); };
for (const [engine, on] of [['PGlite', onPglite], ['실제 PostgreSQL', onPostgres]] as const) {
  const options = { skip: engine === 'PGlite' ? false : skip };
  test(`되살린 행의 까닭(${engine}): 되돌리지 않았든 되돌렸든 잊은 말의 사본만 붙인 부탁은 잊히지 않고, 봇이 거듭 떠도 행은 그대로다`, options, async () => {
    for (const restored of [false, true]) await on(async db => {
      const bed = await setup({ db });
      const a = await bed.say();
      const b = await bed.say([a]);
      const c = await bed.say([b], NOW, false);
      if (restored) for (const input of [a, b]) await bed.ledger.append(entryOf(input));
      else await bed.forget(a);
      await bed.runner().reapply();
      await connect(bed);
      await bed.runner().tick();
      assert.deepEqual([await causesOf(db, [a, b, c]), await fate(bed, c), bed.held(a), bed.held(b)], [['asked', 'copy', null], ['queued', 2, false], 0, 0], `restored=${restored}`);
      const [rows, entries] = [await marks(db), await rawEntries(bed)];
      for (let boot = 0; boot < 2; boot++) {
        bed.clock.t += 60_000;
        const runner = bed.runner();
        await runner.reapply();
        await connect(bed);
        await runner.tick();
      }
      assert.deepEqual([await marks(db), await rawEntries(bed), await fate(bed, c)], [rows, entries, ['queued', 2, false]], `restored=${restored}`);
    });
  });

  test(`되살린 행의 까닭(${engine}): 앞말이 먼저 만료됐거나 앞말의 근거가 잊기 행뿐이어도 사본이고, 잊지 않은 앞말만 붙인 말은 고른 말이다`, options, async () => {
    await on(async db => {
      const bed = await setup({ db });
      const expired = await bed.say([], NOW - FRONT_RAW_RETENTION_MS + 1_000);
      const [marked, kept] = [await bed.say(), await bed.say()];
      await bed.forget(marked);
      const [ofExpired, ofMarked, chosen] = [await bed.say([expired]), await bed.say([marked]), await bed.say([kept])];
      const [plain, late] = [await bed.say([ofExpired], NOW, false), await bed.say([chosen], NOW, false)];
      for (const input of [expired, ofExpired, ofMarked, chosen]) await bed.ledger.append(entryOf(input));
      bed.clock.t += 2_000;
      await bed.runner().reapply();
      await connect(bed);
      await bed.runner().tick();
      assert.deepEqual(await causesOf(db, [expired, ofExpired, ofMarked, chosen, kept, plain, late]), ['asked', 'copy', 'copy', 'asked', null, null, 'copy']);
      assert.deepEqual([await fate(bed, plain), await fate(bed, late)], [['queued', 2, false], ['lapsed', 0, true]]);
    });
  });
}

for (const [engine, on] of [['PGlite', onPglite], ['실제 PostgreSQL', onPostgres]] as const) {
  test(`DB 복원(${engine}): 만료된 말과 만료 전 말의 행이 함께 돌아오고 거듭 떠도 한 벌이다. 파일을 다시 지우는 것은 만료 전 말뿐이고 끝은 알리지 않는다`, { skip: engine === 'PGlite' ? false : skip }, async () => {
    await on(async db => {
      const bed = await setup({ db });
      const almost = NOW - FRONT_RAW_RETENTION_MS + 1_000;
      const old = await bed.say([], almost);
      const ofOld = await bed.say([old], almost);
      const [live, kept] = [await bed.say(), await bed.say([], almost)];
      bed.clock.t += 2_000;
      // 잊은 뒤 DB를 그 전으로 되돌렸다. 입력 행이 없는 참조와 옛 기억의 항목도 원장에 있다.
      const memory: DeletionEntry = { memoryId: randomUUID(), createdAt: NOW, deletedAt: NOW };
      for (const entry of [memory, entryOf(old), entryOf(ofOld), entryOf(live), { ...entryOf(old), memoryId: `front-raw/${randomUUID()}` }]) await bed.ledger.append(entry);
      const before = await bed.ledger.entries();
      const tried: string[] = [];
      let kicks = 0;
      const boot = () => bed.runner({ kick: () => { kicks++; }, raw: () => ({ forget: async ref => { tried.push(ref); return bed.store.forget(ref); } }) });
      const first = boot();
      assert.deepEqual([await first.reapply(), first.ready(), tried, kicks], [{ applied: 1, left: 0 }, true, [live.sourceRef], 1]);
      assert.deepEqual(await causesOf(db, [old, ofOld, live, kept]), ['asked', 'copy', 'asked', null]);
      const rows = await marks(db);
      bed.clock.t += 60_000;
      await boot().reapply();
      assert.deepEqual([await marks(db), kicks], [rows, 1]);
      await connect(bed);
      assert.deepEqual(await first.tick(), { done: 3, left: 0 });
      for (const input of [old, ofOld, live]) assert.deepEqual(await bed.row(input), { removed: true, recorded: true, state: 'confirmed' });
      assert.deepEqual([bed.finished, await bed.ledger.entries()], [[], before]);
    });
  });
}

test('실제 PostgreSQL: 두 봇이 겹쳐 끝을 알려도 한 번이고, 알리는 동안 커밋된 늦은 사본은 지우되 다시 알리지 않는다', { skip }, async () => {
  const admin = new pg.Pool({ host: socket, user: 'postgres', database: 'postgres', max: 1 });
  const name = `forgetrun_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const pool = new pg.Pool({ host: socket, user: 'postgres', database: name, max: 6 });
  try {
    const db = new Postgres(pool);
    await migrate(db);
    const bed = await setup({ db });
    const asked = await bed.say();
    const request = await bed.forget(asked);
    await bed.answer();
    let late: InputJob | undefined;
    let other: Promise<unknown> | undefined;
    const rival = bed.runner();
    const runner = bed.runner({ finished: async (_tx, id) => {
      bed.finished.push(id);
      late = await bed.say([asked]);
      await recordForget(db, { inputJobId: asked.jobId, requestMessageId: request }, NOW);
      // 표식을 넣은 트랜잭션이 아직 커밋되지 않았다. 다른 봇은 같은 표식에서 기다린다.
      await bed.answer();
      await db.query('UPDATE front_input_forgets SET raw_removed_at = 1, ledger_recorded_at = 1 WHERE input_job_id = $1', [late.jobId]);
      other = rival.tick();
      for (let i = 0; !(await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", [name])).rows.length; i++) {
        assert.ok(i < 200, '아무도 기다리지 않는다');
        await new Promise(resolve => setTimeout(resolve, 2));
      }
    } });
    assert.deepEqual(await runner.tick(), { done: 1, left: 0 });
    await other;
    assert.deepEqual([bed.finished, (await bed.row(late!))!.state], [[request], 'confirmed']);
    const later = await bed.say([asked]);
    await recordForget(db, { inputJobId: asked.jobId, requestMessageId: request }, NOW);
    await bed.answer();
    assert.deepEqual(await rival.tick(), { done: 1, left: 0 });
    assert.deepEqual([bed.held(later), bed.finished], [0, [request]]);
    await closeLedgers();
  } finally {
    await pool.end();
    await dropDatabase(admin, name);
    await admin.end();
  }
});
