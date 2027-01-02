import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from '../src/database.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import type { DeskTimers, FrontRawPort } from '../src/front-olive-desk.js';
import { FRONT_RAW_PURGE_EVENT, runFrontRawPurge } from '../src/front-raw-purge.js';
import { FRONT_RAW_MARKER_VERSION, FrontRawError, FrontRawStore } from '../src/front-raw-store.js';

// 원문을 지우지 말아야 할 때 지우지 않는지 본다: 튄 시계, 규격과 다른 머리, 낯선 사본, 확인하지 못한 폴더. 봇이 며칠 꺼졌다 켜진 정상의 경우가
// 함께 막히지 않는지, 기동 때 잠금이 잡혀 있으면 곧 다시 보는지도 여기서 본다. 폭과 기간은 운영 상수를 가져오지 않고 직접 적는다.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 24);
const RETENTION = 7 * DAY;
const BYTES = Buffer.from('{"v":1,"request":"고정 바이트","quoted":[]}');
const MARKER = 'front-raw.json';
const CLOCK = 'front-raw-clock.json';
const PAIR = 'front-raw-pair.json';
const quiet = () => {};
// 임시 폴더는 한 장치라 다른 장치라고 주입한다.
const apart = () => false;

// 한 장비의 벽시계와 가동 시간. pass는 둘 다, jump는 벽시계만 움직인다. reboot는 장비가 off 동안 꺼졌다 켜진 것이다.
class Machine {
  boot: string = randomUUID();
  up = 100 * HOUR;
  constructor(public wall = T0) {}
  readonly now = () => this.wall;
  readonly uptime = () => ({ boot: this.boot, ms: this.up });
  pass(ms: number): void { this.wall += ms; this.up += ms; }
  jump(ms: number): void { this.wall += ms; }
  reboot(off: number): void { this.wall += off; this.up = 0; this.boot = randomUUID(); this.pass(60_000); }
}
interface Pair { root: string; dir: string; copyDir: string }
const markerText = (role: string, version = 1) =>
  `${JSON.stringify({ format: 'homelab-bot-front-raw', version, role, generation: randomUUID(), initializedAt: '2026-12-23T00:00:00Z' })}\n`;
async function withPair(fn: (dirs: Pair) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'front-raw-safety-'));
  try { await fn(await makePair(root, 'a')); } finally { await rm(root, { recursive: true, force: true }); }
}
async function makePair(root: string, name: string): Promise<Pair> {
  const dirs = { root, dir: join(root, name, 'primary'), copyDir: join(root, name, 'copy') };
  for (const [path, role] of [[dirs.dir, 'primary'], [dirs.copyDir, 'copy']] as const) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await writeFile(join(path, MARKER), markerText(role), { mode: 0o600 });
  }
  return dirs;
}
const open = (dirs: Pair, m: Machine, extra: object = {}) =>
  new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, now: m.now, uptime: m.uptime, sameDevice: apart, log: quiet, ...extra });
// 봇 한 번: 열고 정리한 뒤(기동 때처럼) fn을 하고 닫는다. 정리 결과를 돌려준다.
async function bot(dirs: Pair, m: Machine, fn: (store: FrontRawStore) => Promise<void> = async () => {}) {
  const store = open(dirs, m);
  try {
    const result = await store.purgeExpired();
    await fn(store);
    return result;
  } finally { await store.close().catch(() => {}); }
}
async function job(dirs: Pair, m: Machine, extra: object = {}) {
  const logs: { event: string; detail?: Record<string, unknown> }[] = [];
  const code = await runFrontRawPurge({ FRONT_RAW_DIR: dirs.dir, FRONT_RAW_COPY_DIR: dirs.copyDir },
    { now: m.now, uptime: m.uptime, sameDevice: apart, log: (event, detail) => { logs.push({ event, detail }); }, ...extra });
  const reasons = logs.filter(entry => entry.event !== FRONT_RAW_PURGE_EVENT).map(entry => entry.detail?.reason);
  return { code, detail: logs.find(entry => entry.event === FRONT_RAW_PURGE_EVENT)?.detail, reasons };
}
// 봇이 켜져 원문 하나를 받고 꺼진다. 파일 이름을 돌려준다.
async function receive(dirs: Pair, m: Machine): Promise<string> {
  let id = '';
  await bot(dirs, m, async store => { id = (await store.put(BYTES, m.wall)).ref.split('/')[1]!; });
  return id;
}
const exists = (path: string) => access(path).then(() => true, () => false);
const both = async (dirs: Pair, id: string) => [await exists(join(dirs.dir, id)), await exists(join(dirs.copyDir, id))];
const floorOf = async (path: string) => Number((JSON.parse(await readFile(join(path, CLOCK), 'utf8')) as { seenAt: string }).seenAt);
const floors = async (dirs: Pair) => [await floorOf(dirs.dir), await floorOf(dirs.copyDir)];
const change = async (path: string, fn: (text: string) => string) => writeFile(path, fn(await readFile(path, 'utf8')));
const setFloor = (path: string, at: number) => change(join(path, CLOCK), text => text.replace(/"seenAt":"\d{16}"/, `"seenAt":"${String(at).padStart(16, '0')}"`));
const rejects = (promise: Promise<unknown>, reason: string) => assert.rejects(promise, (error: unknown) => {
  assert.ok(error instanceof FrontRawError, String(error));
  assert.equal(error.reason, reason);
  return true;
});

// ---- 시계

test('튄 시계: 정리 작업의 시계가 가동 시간보다 크게 앞서면 지우지도 하한을 올리지도 않고 실패로 알리며, 시계를 고치면 새 말을 받는다', async () => {
  await withPair(async dirs => {
    const m = new Machine();
    const id = await receive(dirs, m);
    m.pass(HOUR);
    m.jump(RETENTION);
    const result = await job(dirs, m);
    assert.deepEqual([result.code, result.detail?.outcome, result.detail?.purged], [1, 'incomplete', 0]);
    assert.ok(result.reasons.includes('clock_unconfirmed'), String(result.reasons));
    assert.deepEqual(await both(dirs, id), [true, true]);
    assert.deepEqual(await floors(dirs), [T0, T0]);
    m.jump(-RETENTION);
    assert.equal((await job(dirs, m)).code, 0);
    await bot(dirs, m, async store => {
      assert.match((await store.put(BYTES, m.wall)).ref, /^front-raw\//);
      assert.deepEqual((await store.read(`front-raw/${id}`))?.bytes, BYTES);
    });
  });
});

test('튄 시계(떠 있는 봇): 시계가 앞선 동안 받은 정리·읽기·쓰기는 하한을 올리지 않고, 시계를 고치면 다시 켜지 않아도 읽고 쓴다', async () => {
  await withPair(async dirs => {
    const m = new Machine();
    const store = open(dirs, m);
    try {
      assert.equal((await store.purgeExpired()).complete, true);
      const { ref } = await store.put(BYTES, m.wall);
      m.pass(HOUR);
      m.jump(RETENTION);
      // 앞선 시계로는 기한이 지나 보인다. 가리되 그 시각을 남기지 않는다.
      assert.equal(await store.read(ref), null);
      await rejects(store.put(BYTES, T0), 'expired');
      await store.put(BYTES, m.wall);
      assert.deepEqual(await store.purgeExpired(), { purged: 0, overdue: 0, unreadable: 0, complete: false, usable: true });
      assert.deepEqual(await floors(dirs), [T0, T0]);
      m.jump(-RETENTION);
      assert.deepEqual((await store.read(ref))?.bytes, BYTES);
      await store.put(BYTES, m.wall);
      assert.equal((await store.purgeExpired()).complete, true);
      // 확인하기 전에 실패한 쓰기가 앞선 시각을 기억해도 다음 정리가 버린다.
      m.jump(RETENTION);
      await rename(join(dirs.copyDir, MARKER), join(dirs.copyDir, 'aside'));
      await rejects(store.put(BYTES, m.wall), 'missing');
      await rename(join(dirs.copyDir, 'aside'), join(dirs.copyDir, MARKER));
      m.jump(-RETENTION);
      assert.equal((await store.purgeExpired()).complete, true);
      await store.put(BYTES, m.wall);
    } finally { await store.close(); }
    assert.deepEqual(await floors(dirs), [T0 + HOUR, T0 + HOUR]);
  });
});

test('튄 하한: 사본의 하한 하나만 크게 앞서면 지우지도 주 하한을 올리지도 않고, 그 파일을 사람이 치우면 남은 하한으로 이어 간다', async () => {
  await withPair(async dirs => {
    const m = new Machine();
    const id = await receive(dirs, m);
    await setFloor(dirs.copyDir, T0 + 170 * HOUR);
    m.pass(HOUR);
    const result = await job(dirs, m);
    assert.deepEqual([result.code, result.detail?.purged], [1, 0]);
    assert.ok(result.reasons.includes('clock_regressed'), String(result.reasons));
    assert.deepEqual(await both(dirs, id), [true, true]);
    assert.deepEqual(await floors(dirs), [T0, T0 + 170 * HOUR]);
    await bot(dirs, m, store => rejects(store.put(BYTES, m.wall), 'clock_regressed'));
    await unlink(join(dirs.copyDir, CLOCK));
    await bot(dirs, m, async store => { await store.put(BYTES, m.wall); });
    assert.deepEqual(await floors(dirs), [T0 + HOUR, T0 + HOUR]);
  });
});

test('며칠 꺼진 봇: 장비가 켜져 있었으면 8일 뒤의 첫 정리가 기한 지난 원문을 지우고 완료하며 바로 새 말을 받는다', async () => {
  for (const purge of ['bot', 'job'] as const) {
    await withPair(async dirs => {
      const m = new Machine();
      const id = await receive(dirs, m);
      m.pass(8 * DAY);
      if (purge === 'job') assert.deepEqual((await job(dirs, m)).detail, { outcome: 'completed', purged: 2, overdue: 0, unreadable: 0, complete: true });
      const result = await bot(dirs, m, async store => { await store.put(BYTES, m.wall); });
      assert.deepEqual(result, { purged: purge === 'bot' ? 2 : 0, overdue: 0, unreadable: 0, complete: true });
      assert.deepEqual(await both(dirs, id), [false, false]);
    });
  }
});

test('꺼졌던 장비: 보통의 재부팅은 바로 믿고, 며칠 꺼졌던 장비는 하루 동안 지우지 않되 대화는 받으며, 시계가 하루 이어지면 지운다', async () => {
  await withPair(async dirs => {
    const m = new Machine();
    await receive(dirs, m);
    m.pass(HOUR);
    m.reboot(20 * 60_000);
    assert.equal((await bot(dirs, m)).complete, true);
  });
  await withPair(async dirs => {
    const m = new Machine();
    const id = await receive(dirs, m);
    m.reboot(8 * DAY);
    const waiting = { purged: 0, overdue: 0, unreadable: 0, complete: false, usable: true };
    const received = await bot(dirs, m, async store => {
      const { ref } = await store.put(BYTES, m.wall);
      assert.deepEqual((await store.read(ref))?.bytes, BYTES);
    });
    assert.deepEqual(received, waiting);
    assert.deepEqual(await floors(dirs), [T0, T0]);
    m.pass(23 * HOUR);
    assert.deepEqual(await bot(dirs, m), waiting);
    // 그 사이 시계가 또 바뀌면 하루를 새로 센다.
    m.jump(-DAY);
    assert.deepEqual(await bot(dirs, m), waiting);
    m.pass(2 * HOUR);
    assert.deepEqual(await bot(dirs, m), waiting);
    assert.deepEqual(await both(dirs, id), [true, true]);
    m.pass(22 * HOUR);
    assert.deepEqual(await bot(dirs, m), { purged: 2, overdue: 0, unreadable: 0, complete: true });
    assert.deepEqual(await floors(dirs), [m.wall, m.wall]);
  });
});

test('가동 시간 모름·깨진 기준점: 시계를 확인할 수 없으니 지우지 않고 대화는 받는다', async () => {
  await withPair(async dirs => {
    const m = new Machine();
    const id = await receive(dirs, m);
    m.pass(8 * DAY);
    assert.equal((await job(dirs, m, { uptime: () => null })).code, 1);
    await writeFile(join(dirs.dir, 'front-raw-anchor.json'), 'broken', { mode: 0o600 });
    const result = await bot(dirs, m, async store => { await store.put(BYTES, m.wall); });
    assert.deepEqual([result.complete, result.usable], [false, true]);
    assert.deepEqual(await both(dirs, id), [true, true]);
    m.pass(DAY);
    assert.equal((await bot(dirs, m)).purged, 2);
  });
});

// ---- 지우는 범위

test('규격과 다른 머리: 크기 한 칸·모르는 판·이 봇의 것이 아닌 파일은 기한 전에 지우지 않고 세며, 수정 시각에서 14일이 되면 지운다', async () => {
  const cases: [string, number, (dirs: Pair, id: string) => Promise<string>][] = [
    ['크기 0', 1, async (dirs, id) => { await change(join(dirs.dir, id), text => text.replace(/"size":\d+/, '"size":0')); return id; }],
    ['두 곳 모두 판 2', 2, async (dirs, id) => {
      for (const path of [dirs.dir, dirs.copyDir]) await change(join(path, id), text => text.replace('"v":1', '"v":2'));
      return id;
    }],
    ['무관한 파일', 1, async dirs => { const name = randomUUID(); await writeFile(join(dirs.dir, name), 'not a bot file', { mode: 0o600 }); return name; }],
  ];
  for (const [label, count, damage] of cases) {
    await withPair(async dirs => {
      const m = new Machine();
      const id = await receive(dirs, m);
      const odd = await damage(dirs, id);
      for (const path of [dirs.dir, dirs.copyDir]) if (await exists(join(path, odd))) await utimes(join(path, odd), T0 / 1000, T0 / 1000);
      const before = await both(dirs, odd);
      m.pass(HOUR);
      const result = await job(dirs, m);
      assert.deepEqual([result.code, result.detail?.outcome, result.detail?.purged, result.detail?.unreadable], [1, 'incomplete', 0, count], label);
      assert.deepEqual(await both(dirs, id), [true, true], label);
      assert.deepEqual(await both(dirs, odd), before, label);
      // 남긴 파일이 대화를 막지 않는다.
      await bot(dirs, m, async store => { await store.put(BYTES, m.wall); });
      m.pass(14 * DAY - HOUR - 1);
      await bot(dirs, m);
      assert.deepEqual(await both(dirs, odd), before.map((there, index) => there && (label !== '크기 0' || index === 0)), `${label} 14일 직전`);
      m.pass(1);
      assert.equal((await bot(dirs, m)).complete, true, label);
      assert.deepEqual(await both(dirs, odd), [false, false], `${label} 14일`);
    });
  }
});

test('두 표식 먼저: 한쪽 표식이 없거나 판이 다르거나 두 폴더가 같은 장치면, 기한이 지났어도 어느 쪽도 지우지 않는다', async () => {
  const cases: [string, object, (dirs: Pair) => Promise<unknown>][] = [
    ['사본 표식 없음', {}, dirs => unlink(join(dirs.copyDir, MARKER))],
    ['사본 표식 판 2', {}, dirs => writeFile(join(dirs.copyDir, MARKER), markerText('copy', 2))],
    ['주 표식 없음', {}, dirs => unlink(join(dirs.dir, MARKER))],
    ['같은 장치', { sameDevice: () => true }, async () => {}],
  ];
  for (const [label, extra, damage] of cases) {
    await withPair(async dirs => {
      const m = new Machine();
      const id = await receive(dirs, m);
      m.pass(8 * DAY);
      // 하한은 이미 기한을 지났다. 지우지 않는 근거가 이른 하한이 아니라 표식이어야 한다.
      for (const path of [dirs.dir, dirs.copyDir]) await setFloor(path, m.wall);
      await damage(dirs);
      const result = await job(dirs, m, extra);
      assert.deepEqual([result.code, result.detail?.purged], [1, 0], label);
      assert.deepEqual(await both(dirs, id), [true, true], label);
    });
  }
});

// ---- 낯선 사본

test('낯선 사본: 짝을 적은 뒤 다른 보관소의 사본이 붙으면 정리·읽기·쓰기를 닫고 두 곳 모두 그대로 두며, 제 사본이 돌아오면 이어 간다', async () => {
  await withPair(async dirs => {
    const m = new Machine();
    const id = await receive(dirs, m);
    const other = await makePair(dirs.root, 'b');
    const foreign = await receive(other, m);
    await rename(dirs.copyDir, join(dirs.root, 'mine'));
    await rename(other.copyDir, dirs.copyDir);
    m.pass(8 * DAY);
    const result = await job(dirs, m);
    assert.deepEqual([result.code, result.detail?.purged], [1, 0]);
    assert.ok(result.reasons.includes('pair_mismatch'), String(result.reasons));
    const opened = await bot(dirs, m, async store => {
      await rejects(store.put(BYTES, m.wall), 'pair_mismatch');
      await rejects(store.read(`front-raw/${id}`), 'pair_mismatch');
      assert.match(store.metrics(), /homelab_bot_front_raw_dir_ready\{dir="copy"\} 0\n/);
    });
    assert.deepEqual(opened, { purged: 0, overdue: 0, unreadable: 0, complete: false });
    assert.deepEqual([await exists(join(dirs.dir, id)), await exists(join(dirs.copyDir, foreign))], [true, true]);
    assert.deepEqual(await floors(dirs), [T0, T0]);
    await rename(dirs.copyDir, other.copyDir);
    await rename(join(dirs.root, 'mine'), dirs.copyDir);
    assert.deepEqual((await job(dirs, m)).detail, { outcome: 'completed', purged: 2, overdue: 0, unreadable: 0, complete: true });
  });
});

test('짝 기록이 없는 첫 기동: 정리 작업은 지우지 않고, 봇은 겹치는 원문이 있거나 한쪽이 비었을 때만 짝을 적는다', async () => {
  // 짝 기록을 모르는 봇이 쓰던 보관소: 표식·하한·원문만 있다.
  const forget = async (dirs: Pair) => {
    for (const path of [dirs.dir, dirs.copyDir]) for (const name of [PAIR, 'front-raw-anchor.json']) await rm(join(path, name), { force: true });
  };
  await withPair(async dirs => {
    const m = new Machine();
    const id = await receive(dirs, m);
    await forget(dirs);
    m.pass(HOUR);
    const early = await job(dirs, m);
    assert.deepEqual([early.code, early.detail?.purged], [1, 0]);
    assert.ok(early.reasons.includes('pair_missing'), String(early.reasons));
    assert.deepEqual(await floors(dirs), [T0, T0]);
    // 봇의 첫 정리가 바로 완료하고 짝을 적는다. 시계도 하한과 가동 시간만으로 확인된다.
    assert.equal((await bot(dirs, m)).complete, true);
    const generation = async (path: string) => (JSON.parse(await readFile(join(path, MARKER), 'utf8')) as { generation: string }).generation;
    const text = `{"format":"homelab-bot-front-raw-pair","version":1,"primary":"${await generation(dirs.dir)}","copy":"${await generation(dirs.copyDir)}"}\n`;
    for (const path of [dirs.dir, dirs.copyDir]) assert.equal(await readFile(join(path, PAIR), 'utf8'), text);
    // 한쪽 기록만 남아도(쓰다 멈춤) 짝을 안다.
    await unlink(join(dirs.dir, PAIR));
    m.pass(8 * DAY);
    assert.equal((await job(dirs, m)).detail?.purged, 2);
    assert.deepEqual(await both(dirs, id), [false, false]);
  });
  await withPair(async dirs => {
    const m = new Machine();
    const id = await receive(dirs, m);
    const other = await makePair(dirs.root, 'b');
    const foreign = await receive(other, m);
    await forget(dirs);
    await forget(other);
    const mixed = { ...dirs, copyDir: other.copyDir };
    m.pass(8 * DAY);
    assert.deepEqual(await bot(mixed, m), { purged: 0, overdue: 0, unreadable: 0, complete: false });
    assert.deepEqual([await exists(join(dirs.dir, id)), await exists(join(other.copyDir, foreign)), await exists(join(dirs.dir, PAIR))], [true, true, false]);
    // 닫을 때도 낯선 폴더에 하한을 쓰지 않는다.
    assert.deepEqual(await floors(mixed), [T0, T0]);
    // 주 디스크를 잃고 새로 만든 주 폴더: 비어 있으면 사본과 짝을 맺는다.
    const fresh = await makePair(dirs.root, 'c');
    assert.equal((await bot({ ...fresh, copyDir: other.copyDir }, m)).complete, true);
  });
});

// ---- 되돌리기

test('판 1의 고정 바이트: 표식·머리·하한의 바이트가 바뀌면 표식 판도 올려야 하고, 고정한 바이트는 지금 봇이 읽고 기한에 지운다', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const generation = '00000000-0000-4000-8000-000000000002';
  const GOLDEN: Record<number, { marker: (role: string) => string; header: (id: string) => string; clock: string }> = {
    1: {
      marker: role => `{"format":"homelab-bot-front-raw","version":1,"role":"${role}","generation":"${generation}","initializedAt":"2026-12-23T00:00:00Z"}\n`,
      header: each => `{"v":1,"id":"${each}","receivedAt":1798070400000,"expiresAt":1798675200000,"sha256":"0a5dc93cd59bb4c6e2d93d591152a22daab32a621667108d39f77115ecab23b5","size":48}\n`,
      clock: '{"format":"homelab-bot-front-raw-clock","version":1,"seenAt":"0001798070400000"}\n',
    },
  };
  const golden = GOLDEN[FRONT_RAW_MARKER_VERSION];
  assert.ok(golden, '표식 판을 올렸으면 그 판의 고정 바이트를 더한다');
  await withPair(async dirs => {
    const m = new Machine();
    for (const [path, role] of [[dirs.dir, 'primary'], [dirs.copyDir, 'copy']] as const) {
      await writeFile(join(path, MARKER), golden.marker(role));
      await writeFile(join(path, CLOCK), golden.clock, { mode: 0o600 });
      await writeFile(join(path, id), Buffer.concat([Buffer.from(golden.header(id)), BYTES]), { mode: 0o600 });
    }
    await bot(dirs, m, async store => {
      assert.deepEqual((await store.read(`front-raw/${id}`))?.bytes, BYTES);
      const written = (await store.put(BYTES, T0)).ref.split('/')[1]!;
      for (const path of [dirs.dir, dirs.copyDir]) {
        assert.equal(await readFile(join(path, written), 'utf8'), golden.header(written) + BYTES.toString('utf8'));
        assert.equal(await readFile(join(path, CLOCK), 'utf8'), golden.clock);
      }
    });
    m.pass(RETENTION);
    assert.equal((await bot(dirs, m)).purged, 4);
  });
});

test('앞 봇이 보는 새 파일: 짝 기록과 기준점의 이름은 정리가 보는 이름 꼴(UUID, .UUID.tmp)이 아니다', async () => {
  await withPair(async dirs => {
    const m = new Machine();
    await receive(dirs, m);
    const extra = async (path: string) => (await readdir(path)).filter(name => /^front-raw-/.test(name)).sort();
    assert.deepEqual([await extra(dirs.dir), await extra(dirs.copyDir)], [['front-raw-anchor.json', CLOCK, PAIR], [CLOCK, PAIR]]);
  });
});

// ---- 접수대

function deskTimers() {
  const live = new Map<number, { fn: () => void; ms: number }>();
  let next = 1;
  const timers: DeskTimers = {
    setInterval: (fn, ms) => { live.set(next, { fn, ms }); return next++; },
    clearInterval: handle => { live.delete(handle as number); },
  };
  return { live, timers, fire: (ms: number) => { for (const timer of [...live.values()]) if (timer.ms === ms) timer.fn(); }, periods: () => [...live.values()].map(timer => timer.ms).sort((a, b) => a - b) };
}
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(done(), '시한 안에 끝나지 않음');
}
const db = { query: async () => ({ rows: [] }) } as unknown as Pick<Database, 'query'>;
const message = { messageId: '100', actorId: '200', scope: { kind: 'channel', channel: '300', guild: '400', parent: null } as const, request: '새 부탁', quoted: [], stopGeneration: 0 };

test('먼저 잡힌 잠금: 기동 때 in_use면 2초마다 다시 보아 잠금이 풀린 뒤 곧 새 부탁을 받고, 짧은 간격은 그때 멈춘다', async () => {
  await withPair(async dirs => {
    const m = new Machine();
    const held = open(dirs, m);
    await held.purgeExpired();
    const { timers, fire, periods } = deskTimers();
    let busy = 0;
    const desk = new FrontOliveDesk(db, open(dirs, m), m.now, (_event, detail) => { if (detail?.reason === 'in_use' && detail.op === 'purge') busy++; }, timers);
    desk.attach({ agreed: () => true, kickInputs: quiet });
    try {
      desk.start();
      await until(() => busy === 1);
      assert.deepEqual(periods(), [2_000, 60_000]);
      fire(2_000);
      await until(() => busy === 2);
      // 잠금이 풀리기 전에 온 부탁의 답은 그대로 거절이다.
      assert.equal(await desk.submit(message), 'unavailable');
      await held.close();
      fire(2_000);
      await until(() => desk.ready());
      assert.equal(desk.intake(), 'open');
      assert.deepEqual(periods(), [60_000]);
    } finally {
      await desk.stop();
      await held.close();
    }
    assert.deepEqual(periods(), []);
  });
});

test('짧은 재시도의 끝: 계속 in_use면 정한 횟수 뒤 60초 간격으로 돌아가고, 한 번 연 뒤나 다른 오류에는 짧게 다시 보지 않는다', async () => {
  const port = (purge: () => Promise<Awaited<ReturnType<FrontRawPort['purgeExpired']>>>) => ({ purgeExpired: purge, close: async () => {}, metrics: () => '' }) as unknown as FrontRawPort;
  let calls = 0;
  const { timers, fire, periods } = deskTimers();
  const desk = new FrontOliveDesk(db, port(async () => { calls++; throw new FrontRawError('in_use', 'lock', 'primary'); }), () => T0, quiet, timers);
  desk.start();
  for (let i = 0; i < 40 && periods().includes(2_000) || i === 0; i++) { await new Promise(resolve => setTimeout(resolve, 0)); fire(2_000); }
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(calls, 16);
  assert.deepEqual(periods(), [60_000]);
  await desk.stop();
  const failing = deskTimers();
  const broken = new FrontOliveDesk(db, port(async () => { throw new FrontRawError('missing', 'verify', 'copy'); }), () => T0, quiet, failing.timers);
  broken.start();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(failing.periods(), [60_000]);
  await broken.stop();
});

test('접수대 준비: 일부러 남긴 것뿐인 미완료(usable)는 새 부탁을 막지 않고 경보만 남기며, 그 밖의 미완료는 막는다', async () => {
  for (const usable of [true, undefined]) {
    const alerts: unknown[] = [];
    const result = { purged: 0, overdue: 0, unreadable: 1, complete: false, ...(usable ? { usable } : {}) };
    const store = { purgeExpired: async () => result, close: async () => {}, metrics: () => '' } as unknown as FrontRawPort;
    const desk = new FrontOliveDesk(db, store, () => T0, (event, detail) => { if (event === 'front_raw_alert') alerts.push(detail); }, deskTimers().timers);
    desk.attach({ agreed: () => true, kickInputs: quiet });
    desk.start();
    await until(() => alerts.length === 1);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(desk.intake(), usable ? 'open' : 'unprepared');
    assert.deepEqual(alerts, [{ op: 'purge', reason: 'incomplete', overdue: 0, unreadable: 1 }]);
    await desk.stop();
  }
});
