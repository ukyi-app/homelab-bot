import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { frontRawBytes } from '../src/front-raw-bytes.js';
import { frontRawPurgeConfig } from '../src/front-raw-config.js';
import { FRONT_RAW_PURGE_EVENT, runFrontRawPurge } from '../src/front-raw-purge.js';
import { FRONT_RAW_ANCHOR_FILE, FRONT_RAW_CLOCK_FILE, FRONT_RAW_MARKER_FILE, FRONT_RAW_PAIR_FILE, FrontRawError, FrontRawStore, frontRawExpiresAt } from '../src/front-raw-store.js';
import type { FrontRawDir, FrontRawIo } from '../src/front-raw-store.js';

// 봇 밖 원문 정리 작업과 그것을 봇과 가르는 폴더 잠금. 잠금은 프로세스 사이의 일이라 실제 자식 프로세스로 본다.
const CHILD = fileURLToPath(new URL('./front-raw-lock-child.js', import.meta.url));
const FLOCK = '/usr/bin/flock';
const T0 = Date.UTC(2026, 11, 1, 1, 0, 0);
const END = frontRawExpiresAt(T0);
const BYTES = frontRawBytes({ request: '정리 작업 시험 문장 5d1e-unique', quoted: [] });
// 임시 폴더는 한 장치라 사본 장치 판정을 주입해야 완료까지 간다.
const apart = () => false;
const quiet = () => {};
// 커널 가동 시간의 가짜. 부를 때마다 새 부팅에 아주 긴 가동 시간이라 어느 시계도 의심하지 않는다. 시계 확인 자체는 front-raw-safety 시험이 본다.
const anyClock = () => ({ boot: randomUUID(), ms: 2 ** 52 });

interface Dirs { root: string; dir: string; copyDir: string }
const markerText = (role: FrontRawDir) =>
  `${JSON.stringify({ format: 'homelab-bot-front-raw', version: 1, role, generation: randomUUID(), initializedAt: '2026-12-01T00:00:00Z' })}\n`;
async function withDirs(fn: (dirs: Dirs) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'front-raw-purge-'));
  const dirs = { root, dir: join(root, 'primary'), copyDir: join(root, 'copy') };
  try {
    for (const [path, role] of [[dirs.dir, 'primary'], [dirs.copyDir, 'copy']] as const) {
      await mkdir(path);
      await chmod(path, 0o700);
      await writeFile(join(path, FRONT_RAW_MARKER_FILE), markerText(role));
      await chmod(join(path, FRONT_RAW_MARKER_FILE), 0o600);
    }
    await fn(dirs);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const within = <T>(promise: Promise<T>, ms = 10_000): Promise<T> => Promise.race([promise, new Promise<never>((_resolve, reject) => {
  setTimeout(() => reject(new Error(`timeout ${ms}ms`)), ms).unref();
})]);
const rejects = (promise: Promise<unknown>, expected: Record<string, unknown>) => assert.rejects(promise, (error: unknown) => {
  assert.ok(error instanceof FrontRawError, String(error));
  for (const [key, value] of Object.entries(expected)) assert.equal((error as unknown as Record<string, unknown>)[key], value, key);
  return true;
});
// 두 폴더의 이름과 바이트 전부(표식·하한 포함).
async function snapshot(dirs: Dirs): Promise<Record<string, string>> {
  const all: Record<string, string> = {};
  for (const [role, path] of [['primary', dirs.dir], ['copy', dirs.copyDir]] as const) {
    for (const name of (await readdir(path)).sort()) all[`${role}/${name}`] = (await readFile(join(path, name))).toString('base64');
  }
  return all;
}
// 셋째 프로세스가 본 그 폴더의 잠금: 0 비었음, 75 누가 쥐고 있음.
const probeLock = (path: string) => spawnSync(FLOCK, ['-n', '-E', '75', path, 'true'], { stdio: 'ignore', env: {} }).status;

// 자식 프로세스가 잠금을 쥘 때까지 기다린다. kill()은 그 자식에게만 SIGKILL을 보내고 끝나기를 기다린다.
async function hold(args: string[]): Promise<{ line: string; kill: () => Promise<void> }> {
  const child = spawn(process.execPath, [CHILD, ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()); });
  const kill = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  };
  try {
    const line = await within(new Promise<string>((resolve, reject) => {
      let out = '';
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
        const end = out.indexOf('\n');
        if (end >= 0) resolve(out.slice(0, end));
      });
      child.once('exit', code => reject(new Error(`child exited ${code}`)));
    }));
    return { line, kill };
  } catch (error) {
    await kill();
    throw error;
  }
}
async function seed(dirs: Dirs, receivedAt: number): Promise<string> {
  const store = new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, now: () => receivedAt, sameDevice: apart, uptime: anyClock, log: quiet });
  const { ref } = await store.put(BYTES, receivedAt);
  // 짝은 봇의 정리가 적는다. 봇 밖 정리 작업은 짝 기록이 없으면 지우지 않는다.
  await store.purgeExpired();
  await store.close();
  return ref;
}

test('폴더 잠금: 다른 프로세스가 보관소를 쥔 동안 읽기·정리·잊기·쓰기는 어느 파일도 바꾸지 않고 in_use(lock)이고, 그 프로세스가 죽으면 풀린다', { timeout: 60_000 }, async () => {
  await withDirs(async dirs => {
    const ref = await seed(dirs, Date.now());
    const held = await hold(['store', dirs.dir, dirs.copyDir]);
    try {
      assert.match(held.line, /^holding \{.*"complete":true\}$/);
      assert.equal(probeLock(dirs.dir), 75);
      assert.equal(probeLock(dirs.copyDir), 75);
      const before = await snapshot(dirs);
      const raw = new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, sameDevice: apart, uptime: anyClock, log: quiet });
      try {
        const busy = { reason: 'in_use', stage: 'lock', dir: 'primary' };
        await within(rejects(raw.read(ref), busy));
        await within(rejects(raw.purgeExpired(), busy));
        await within(rejects(raw.forget(ref), busy));
        await within(rejects(raw.put(BYTES, Date.now()), busy));
        assert.deepEqual(await snapshot(dirs), before);
        await held.kill();
        // 커널이 죽은 프로세스의 잠금을 풀었다. 같은 보관소가 이제 잡고, 원문은 그대로다.
        assert.equal((await within(raw.purgeExpired())).complete, true);
        assert.deepEqual((await within(raw.read(ref)))?.bytes, Buffer.from(BYTES));
      } finally {
        await raw.close();
      }
    } finally {
      await held.kill();
    }
  });
});

test('반쪽 잠금: 사본 폴더만 다른 프로세스가 쥐면 잡았던 주 잠금도 놓고 in_use이며, 잡은 보관소는 close()까지 두 잠금을 쥔다', { timeout: 60_000 }, async () => {
  await withDirs(async dirs => {
    const held = await hold(['dir', dirs.copyDir]);
    const raw = new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, sameDevice: apart, uptime: anyClock, log: quiet });
    try {
      assert.equal(held.line, 'holding 0');
      const before = await snapshot(dirs);
      const busy = { reason: 'in_use', stage: 'lock', dir: 'copy' };
      await within(rejects(raw.read(`front-raw/${randomUUID()}`), busy));
      await within(rejects(raw.purgeExpired(), busy));
      // 셋째 프로세스가 보기에 주 폴더 잠금이 남지 않았다(사본은 자식이 쥐고 있다).
      assert.equal(probeLock(dirs.dir), 0);
      assert.equal(probeLock(dirs.copyDir), 75);
      assert.deepEqual(await snapshot(dirs), before);
      await held.kill();
      assert.equal((await within(raw.purgeExpired())).complete, true);
      assert.deepEqual([probeLock(dirs.dir), probeLock(dirs.copyDir)], [75, 75]);
      await raw.close();
      assert.deepEqual([probeLock(dirs.dir), probeLock(dirs.copyDir)], [0, 0]);
    } finally {
      await raw.close().catch(() => {});
      await held.kill();
    }
  });
});

test('폴더 교체: 잠근 뒤 폴더가 바뀌면 그 연산은 replaced(lock)로 닫고, 다음 연산은 지금 폴더를 다시 잠근다', { timeout: 60_000 }, async () => {
  await withDirs(async dirs => {
    const raw = new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, now: () => T0, sameDevice: apart, uptime: anyClock, log: quiet });
    try {
      assert.equal((await raw.purgeExpired()).complete, true);
      const marker = await readFile(join(dirs.copyDir, FRONT_RAW_MARKER_FILE));
      const clock = await readFile(join(dirs.copyDir, FRONT_RAW_CLOCK_FILE));
      await rm(dirs.copyDir, { recursive: true });
      await mkdir(dirs.copyDir, { mode: 0o700 });
      await writeFile(join(dirs.copyDir, FRONT_RAW_MARKER_FILE), marker, { mode: 0o600 });
      await writeFile(join(dirs.copyDir, FRONT_RAW_CLOCK_FILE), clock, { mode: 0o600 });
      await rejects(raw.read(`front-raw/${randomUUID()}`), { reason: 'replaced', stage: 'lock', dir: 'copy' });
      assert.equal(probeLock(dirs.copyDir), 0);
      assert.equal(await raw.read(`front-raw/${randomUUID()}`), null);
      assert.equal(probeLock(dirs.copyDir), 75);
    } finally {
      await raw.close();
    }
  });
});

// 이 경로의 첫 디렉터리 열기만 ENOENT로 실패하는 I/O. 연산은 verify보다 먼저 잠금 핸들을 같은 경로·같은 플래그로 열므로,
// 그 폴더 잠금만 건너뛰고 바로 뒤 verify는 폴더를 연다(잠금 시도와 verify 사이에 폴더가 나타난 꼴).
function skipFirstLock(target: string): FrontRawIo {
  let armed = true;
  return {
    open: async (path, flags, mode) => {
      if (armed && path === target && (flags & constants.O_DIRECTORY) !== 0) {
        armed = false;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return open(path, flags, mode);
    },
    link: (from, to) => link(from, to), rename: (from, to) => rename(from, to), unlink: path => unlink(path),
    readdir: path => readdir(path), lstat: path => lstat(path, { bigint: true }), uid: () => process.getuid!(),
  };
}
async function folder(path: string): Promise<Record<string, string>> {
  const all: Record<string, string> = {};
  for (const name of (await readdir(path)).sort()) all[name] = (await readFile(join(path, name))).toString('base64');
  return all;
}

// 잠금을 건너뛴 폴더는 verify가 잠금 없음으로 닫아야 한다. 이 대조가 빠지면 두 프로세스가 서로 다른 폴더만 잠근 채 같은 쌍을 함께 연다.
// 사유는 폴더 바뀜(replaced)과 가른 unlocked이고, code는 잠금 핸들을 열지 못한 errno 이름이다.
test('잠금 건너뜀: 잠금 핸들을 열지 못한 폴더를 verify가 열면 읽기·정리·쓰기·잊기가 그 폴더를 바꾸지 않고 unlocked(lock, 그 errno)로 닫으며, 다음 연산이 잠그고 성공한다', { timeout: 60_000 }, async () => {
  for (const role of ['primary', 'copy'] as const) {
    await withDirs(async dirs => {
      const target = role === 'primary' ? dirs.dir : dirs.copyDir;
      const ref = await seed(dirs, Date.now());
      const skipped = { reason: 'unlocked', stage: 'lock', dir: role, code: 'ENOENT' };
      const ops: [string, (raw: FrontRawStore, logs: unknown[]) => Promise<void>, (raw: FrontRawStore) => Promise<void>][] = [
        ['read', raw => rejects(raw.read(ref), skipped), async raw => {
          assert.deepEqual((await raw.read(ref))?.bytes, Buffer.from(BYTES));
        }],
        // 정리는 verify 실패를 결과(미완료)와 기록으로 알린다.
        ['purgeExpired', async (raw, logs) => {
          assert.equal((await raw.purgeExpired()).complete, false);
          assert.deepEqual(logs, [{ event: 'front_raw_purge_failed', ...skipped }]);
        }, async raw => { assert.equal((await raw.purgeExpired()).complete, true); }],
        ['put', raw => rejects(raw.put(BYTES, Date.now()), skipped), async raw => {
          assert.match((await raw.put(BYTES, Date.now())).ref, /^front-raw\//);
        }],
        ['forget', raw => rejects(raw.forget(ref), skipped), async raw => {
          assert.equal(await raw.forget(ref), true);
          assert.equal(await raw.read(ref), null);
        }],
      ];
      for (const [name, skip, next] of ops) {
        const logs: unknown[] = [];
        const raw = new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, sameDevice: apart, uptime: anyClock, io: skipFirstLock(target),
          log: (event, detail) => { logs.push({ event, ...detail }); } });
        try {
          const before = await folder(target);
          await within(skip(raw, logs));
          assert.deepEqual(await folder(target), before, `${role} ${name}`);
          assert.equal(probeLock(target), 0, `${role} ${name}`);
          await within(next(raw));
          assert.deepEqual([probeLock(dirs.dir), probeLock(dirs.copyDir)], [75, 75], `${role} ${name}`);
        } finally {
          await raw.close();
        }
      }
    });
  }
});

// 잠금 도구를 돌리지 못하면 그 폴더의 io(lock)이고 code는 고정 이름이다(spawn의 ENOENT가 폴더 없음으로 읽히지 않게).
// 연산은 폴더를 바꾸지 않고 어느 폴더 잠금도 남기지 않으며, 같은 보관소의 다음 연산도 같은 이름으로 닫는다.
// flock 잠금은 열린 파일 설명에 붙어, 그 설명을 가리키는 fd가 어느 프로세스에든 남으면 fd를 닫아도 풀리지 않는다. 같은 프로세스가
// 띄우는 다른 자식은 fork부터 exec까지 잠금 fd의 사본을 쥔다. 그 틈은 시험에서 맞추지 못해, 잠금 fd를 넘겨받아 기다리는 자식으로
// 닫는 순간 사본이 있는 상태를 만든다. 연산이 끝난 뒤 이 프로세스에서 두 폴더를 가리키는 fd는 잠금 핸들뿐이다.
const fdsOf = (paths: string[]) => readdirSync('/proc/self/fd').map(Number).filter(fd => {
  try { return paths.includes(readlinkSync(`/proc/self/fd/${fd}`)); } catch { return false; }
});
async function borrow(fd: number): Promise<ChildProcess> {
  const child = spawn('/usr/bin/sleep', ['60'], { stdio: ['ignore', 'ignore', 'ignore', fd], env: {} });
  await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  return child;
}
test('닫기 뒤 잠금: 닫는 순간 다른 프로세스가 잠금 fd 사본을 쥐고 있어도 close()가 끝나면 두 잠금이 풀려, 같은 쌍을 다시 연 보관소가 in_use가 아니다', { timeout: 60_000 }, async () => {
  await withDirs(async dirs => {
    const ref = await seed(dirs, Date.now());
    const raw = new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, sameDevice: apart, uptime: anyClock, log: quiet });
    const again = new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, sameDevice: apart, uptime: anyClock, log: quiet });
    const borrowers: ChildProcess[] = [];
    try {
      assert.equal((await within(raw.purgeExpired())).complete, true);
      const fds = fdsOf([dirs.dir, dirs.copyDir]);
      assert.equal(fds.length, 2);
      for (const fd of fds) borrowers.push(await borrow(fd));
      await within(raw.close());
      assert.deepEqual([probeLock(dirs.dir), probeLock(dirs.copyDir)], [0, 0]);
      assert.deepEqual((await within(again.read(ref)))?.bytes, Buffer.from(BYTES));
    } finally {
      await raw.close().catch(() => {});
      await again.close().catch(() => {});
      for (const child of borrowers) {
        const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()); });
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exited;
      }
    }
  });
});

test('잠금 도구 실패: 없는 도구는 flock_spawn, 이상 종료는 flock_failed, 시한은 flock_timeout으로 닫고 잠금을 남기지 않는다', { timeout: 60_000 }, async () => {
  await withDirs(async dirs => {
    const ref = await seed(dirs, Date.now());
    const failing = join(dirs.root, 'flock-exit');
    const stuck = join(dirs.root, 'flock-stuck');
    await writeFile(failing, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    await writeFile(stuck, '#!/bin/sh\nexec sleep 30\n', { mode: 0o700 });
    const cases = [
      { code: 'flock_spawn', flock: { path: join(dirs.root, 'no-flock'), timeoutMs: 10_000 } },
      { code: 'flock_failed', flock: { path: failing, timeoutMs: 10_000 } },
      { code: 'flock_timeout', flock: { path: stuck, timeoutMs: 200 } },
    ];
    for (const { code, flock } of cases) {
      const logs: unknown[] = [];
      const raw = new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, sameDevice: apart, uptime: anyClock, flock,
        log: (event, detail) => { logs.push({ event, ...detail }); } });
      try {
        const before = await snapshot(dirs);
        const failed = { reason: 'io', stage: 'lock', dir: 'primary', code };
        await within(rejects(raw.read(ref), failed));
        await within(rejects(raw.purgeExpired(), failed));
        assert.deepEqual(await snapshot(dirs), before, code);
        assert.deepEqual([probeLock(dirs.dir), probeLock(dirs.copyDir)], [0, 0], code);
      } finally {
        // 본 시각을 하한에 남기려면 다시 잠가야 해서 닫기도 같은 이름으로 실패할 수 있다. 여기서는 잠금이 남지 않는 것만 본다.
        await raw.close().catch(() => {});
      }
    }
  });
});

// 성공한 잠금이 시한 타이머를 남기면 정리 진입점이 일을 마치고도 시한(10초)만큼 늦게 끝난다. 걸린 시간 대신 살아 있는 타이머 수를 봐
// 부하에 흔들리지 않게 한다. 이 구간에서는 시한을 두는 `within`을 쓰지 않는다(그 타이머가 수에 섞인다).
test('잠금 시한 타이머: 잠금을 잡고 끝난 연산은 시한 타이머를 남기지 않는다', { timeout: 60_000 }, async () => {
  await withDirs(async dirs => {
    const ref = await seed(dirs, Date.now());
    const timers = () => process.getActiveResourcesInfo().filter(kind => kind === 'Timeout').length;
    const raw = new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, sameDevice: apart, uptime: anyClock, log: quiet });
    try {
      const before = timers();
      assert.deepEqual((await raw.read(ref))?.bytes, Buffer.from(BYTES));
      await raw.purgeExpired();
      // 앞 시험의 타이머가 이 사이에 끝날 수 있어 같음이 아니라 늘지 않음을 본다.
      const after = timers();
      assert.ok(after <= before, `Timeout ${before} → ${after}`);
    } finally {
      await raw.close();
    }
  });
});

const jobs = (logs: { event: string; detail?: Record<string, unknown> }[]) => logs.filter(entry => entry.event === FRONT_RAW_PURGE_EVENT).map(entry => entry.detail);
const env = (dirs: Dirs, extra: Record<string, string> = {}) => ({ FRONT_RAW_DIR: dirs.dir, FRONT_RAW_COPY_DIR: dirs.copyDir, ...extra });
const SWITCHES: Record<string, string>[] = [{}, { OLIVE_LINK: 'off' }, { OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm' }, { OLIVE_LINK: 'on' }];

test('진입점 완료: 링크 스위치가 없든 꺼졌든 켜졌든 틀렸든 만료 원문을 두 폴더에서 지우고 0, 기록 한 줄 completed', { timeout: 60_000 }, async () => {
  for (const extra of SWITCHES) {
    await withDirs(async dirs => {
      await seed(dirs, T0);
      const logs: { event: string; detail?: Record<string, unknown> }[] = [];
      const code = await runFrontRawPurge(env(dirs, extra), { log: (event, detail) => { logs.push({ event, detail }); }, now: () => END, sameDevice: apart, uptime: anyClock });
      assert.equal(code, 0, JSON.stringify(extra));
      assert.deepEqual(jobs(logs), [{ outcome: 'completed', purged: 2, overdue: 0, unreadable: 0, complete: true }]);
      assert.deepEqual((await readdir(dirs.dir)).sort(), [FRONT_RAW_ANCHOR_FILE, FRONT_RAW_CLOCK_FILE, FRONT_RAW_PAIR_FILE, FRONT_RAW_MARKER_FILE].sort());
      assert.deepEqual((await readdir(dirs.copyDir)).sort(), [FRONT_RAW_CLOCK_FILE, FRONT_RAW_PAIR_FILE, FRONT_RAW_MARKER_FILE].sort());
      assert.ok(!JSON.stringify(logs).includes(dirs.root), '기록에 경로가 없다');
    });
  }
});

test('진입점 건너뜀: 다른 프로세스가 폴더 잠금을 쥐면 아무것도 바꾸지 않고 0, 기록 skipped(in_use)', { timeout: 60_000 }, async () => {
  await withDirs(async dirs => {
    await seed(dirs, T0);
    const held = await hold(['store', dirs.dir, dirs.copyDir]);
    try {
      const before = await snapshot(dirs);
      const logs: { event: string; detail?: Record<string, unknown> }[] = [];
      const code = await within(runFrontRawPurge(env(dirs), { log: (event, detail) => { logs.push({ event, detail }); }, now: () => END, sameDevice: apart, uptime: anyClock }));
      assert.equal(code, 0);
      assert.deepEqual(jobs(logs), [{ outcome: 'skipped', reason: 'in_use', dir: 'primary' }]);
      assert.deepEqual(await snapshot(dirs), before);
    } finally {
      await held.kill();
    }
  });
});

test('진입점 미완료: 두 폴더가 같은 장치이거나 표식이 없으면 1, 기록은 정리 미완료와 닫기 실패', { timeout: 60_000 }, async () => {
  await withDirs(async dirs => {
    await seed(dirs, T0);
    const logs: { event: string; detail?: Record<string, unknown> }[] = [];
    // 장치 판정을 주입하지 않으면 임시 폴더 둘은 실제로 같은 장치다. 본 시각을 하한에 남기지 못해 닫기도 실패하고, 기록은 닫기 실패가
    // 덮되 정리 결과(미완료)를 함께 싣는다.
    assert.equal(await runFrontRawPurge(env(dirs), { log: (event, detail) => { logs.push({ event, detail }); }, now: () => END, uptime: anyClock }), 1);
    assert.deepEqual(jobs(logs).map(detail => [detail?.outcome, detail?.purge, detail?.complete, detail?.reason]), [['close_failed', 'incomplete', false, 'same_device']]);
  });
  await withDirs(async dirs => {
    await unlink(join(dirs.copyDir, FRONT_RAW_MARKER_FILE));
    const logs: { event: string; detail?: Record<string, unknown> }[] = [];
    assert.equal(await runFrontRawPurge(env(dirs), { log: (event, detail) => { logs.push({ event, detail }); }, now: () => END, sameDevice: apart, uptime: anyClock }), 1);
    // 표식을 못 읽은 폴더가 있으면 장치를 비교하지 못해 본 시각도 남기지 못한다(닫기 실패가 덮는다).
    assert.deepEqual(jobs(logs).map(detail => [detail?.outcome, detail?.purge, detail?.complete, detail?.reason]), [['close_failed', 'incomplete', false, 'missing']]);
  });
});

test('진입점 설정 오류: 키 없음·하나만·같은 경로·상대 경로는 2이고, 링크 스위치가 켜져도 꺼져도 같다', async () => {
  const cases: [Record<string, string>, string[]][] = [
    [{}, ['FRONT_RAW_DIR(missing)', 'FRONT_RAW_COPY_DIR(missing)']],
    [{ FRONT_RAW_DIR: '/srv/front-raw' }, ['FRONT_RAW_COPY_DIR(missing)']],
    [{ FRONT_RAW_COPY_DIR: '/srv/front-raw-copy' }, ['FRONT_RAW_DIR(missing)']],
    [{ FRONT_RAW_DIR: '/srv/front-raw', FRONT_RAW_COPY_DIR: '/srv/front-raw' }, ['FRONT_RAW_COPY_DIR(same_as_FRONT_RAW_DIR)']],
    [{ FRONT_RAW_DIR: 'front-raw', FRONT_RAW_COPY_DIR: '/srv/front-raw-copy' }, ['FRONT_RAW_DIR(invalid)']],
    [{ FRONT_RAW_DIR: '/srv/front-raw', FRONT_RAW_COPY_DIR: '/srv/front-raw/copy' }, ['FRONT_RAW_COPY_DIR(overlaps_FRONT_RAW_DIR)']],
  ];
  for (const [keys, expected] of cases) {
    for (const extra of SWITCHES) {
      const logs: { event: string; detail?: Record<string, unknown> }[] = [];
      assert.equal(await runFrontRawPurge({ ...keys, ...extra }, { log: (event, detail) => { logs.push({ event, detail }); } }), 2);
      assert.deepEqual(jobs(logs), [{ outcome: 'config_invalid', problems: expected }]);
      const problems: string[] = [];
      assert.equal(frontRawPurgeConfig({ ...keys, ...extra }, problems), null);
      assert.deepEqual(problems, expected);
    }
  }
  assert.deepEqual(frontRawPurgeConfig({ FRONT_RAW_DIR: '/srv/a', FRONT_RAW_COPY_DIR: '/srv/b' }, []), { dir: '/srv/a', copyDir: '/srv/b' });
});

// 실제로 실행되는 모듈 그래프는 빌드 결과(JS)에서 본다: 타입 전용 import는 지워지고 나머지는 verbatimModuleSyntax로 그대로 남는다.
const DIST_SRC = fileURLToPath(new URL('../src/', import.meta.url));
const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const STATIC_SPEC = /^\s*(?:import|export)\b[^;]*?\bfrom\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]/gm;
const specifiers = (text: string) => [...text.matchAll(STATIC_SPEC)].map(match => match[1] ?? match[2]!);
function graph(root: string, entry: string, ext: '.js' | '.ts'): { modules: string[]; packages: string[] } {
  const modules = new Set<string>();
  const packages = new Set<string>();
  const queue = [entry];
  while (queue.length) {
    const name = queue.shift()!;
    if (modules.has(name)) continue;
    modules.add(name);
    const text = readFileSync(join(root, name), 'utf8');
    // 동적 import·require는 위 정규식이 못 보니 아예 없어야 한다.
    assert.doesNotMatch(text, /\bimport\s*\(|\brequire\s*\(/, name);
    for (const spec of specifiers(text)) {
      if (spec.startsWith('.')) queue.push(posix.normalize(posix.join(posix.dirname(name), spec)).replace(/\.js$/, ext));
      else packages.add(spec);
    }
  }
  return { modules: [...modules].sort(), packages: [...packages].sort() };
}

test('정적: 정리 작업 진입점이 불러오는 모듈은 보관소·설정·스위치 판정·기록뿐이고(DB·Discord·원장·자격·게시 서버 설정 없음), 링크 스위치를 읽지 않는다', () => {
  assert.deepEqual(specifiers("import { a } from './a.js';\nimport type { B } from './b.js';\nimport './c.js';\nexport { d } from \"./d.js\";\nimport {\n  e,\n} from 'node:e';"),
    ['./a.js', './b.js', './c.js', './d.js', 'node:e']);
  const runtime = graph(DIST_SRC, 'front-raw-purge-main.js', '.js');
  assert.deepEqual(runtime.modules, ['front-raw-config.js', 'front-raw-purge-main.js', 'front-raw-purge.js', 'front-raw-store.js', 'log.js', 'olive-switch.js']);
  assert.ok(runtime.packages.every(spec => spec.startsWith('node:')), runtime.packages.join(','));
  // 원본은 타입 전용 import까지 본다. 타입으로만 contracts.ts(시계 타입)를 더 본다.
  const source = graph(SRC, 'front-raw-purge-main.ts', '.ts');
  assert.deepEqual(source.modules, ['contracts.ts', 'front-raw-config.ts', 'front-raw-purge-main.ts', 'front-raw-purge.ts', 'front-raw-store.ts', 'log.ts', 'olive-switch.ts']);
  for (const name of ['front-raw-purge-main.ts', 'front-raw-purge.ts']) {
    const text = readFileSync(join(SRC, name), 'utf8');
    assert.doesNotMatch(text, /oliveLinkSwitch|OLIVE_LINK|olive-link|frontRawConfig\b|process\.env\.|setInterval|setTimeout|createServer|listen\(/, name);
  }
  assert.match(readFileSync(join(SRC, 'front-raw-purge-main.ts'), 'utf8'), /runFrontRawPurge\(process\.env\)/);
  assert.ok(readdirSync(DIST_SRC).includes('front-raw-purge-main.js'));
});
