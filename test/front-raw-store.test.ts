import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { constants, readdirSync, readFileSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FRONT_RAW_BYTES_MAX, FRONT_RAW_QUOTED_MAX, FrontRawBytesError, frontRawBytes } from '../src/front-raw-bytes.js';
import type { FrontRawMessage } from '../src/front-raw-bytes.js';
import { frontRawConfig, frontRawPathProblem } from '../src/front-raw-config.js';
import { FRONT_RAW_CLOCK_FILE, FRONT_RAW_MARKER_FILE, FRONT_RAW_ORPHAN_AGE_MS, FRONT_RAW_REF, FrontRawError, FrontRawStore, frontRawExpiresAt, frontRawSendable } from '../src/front-raw-store.js';
import type { FrontRawDir, FrontRawIo } from '../src/front-raw-store.js';

// X2a 현관 원문 보관소(D-201·D-22): 파일마다 만료 메타데이터, 두 디스크 쓰기 순서와 중단·고장, 표식·장치, 만료 가림·시계, 정리,
// 원문 바이트 꼴. 보관소는 아직 어디에도 조립하지 않으므로 꺼짐 근거는 정적 시험이다(맨 끝).

// 계약 v2의 원문 참조 꼴(schema.ts SOURCE_REF). 보관소의 참조가 이 꼴 안에 드는지 본다.
const CONTRACT_SOURCE_REF = /^[a-z][a-z0-9-]{0,31}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const RAW = '현관 원문 시험 문장 7f3c-unique';
const BYTES = frontRawBytes({ request: RAW, quoted: ['인용 줄'] });
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

interface Dirs { root: string; dir: string; copyDir: string }
const markerText = (role: FrontRawDir) =>
  `${JSON.stringify({ format: 'homelab-bot-front-raw', version: 1, role, generation: randomUUID(), initializedAt: '2026-12-01T00:00:00Z' })}\n`;
async function withDirs(fn: (dirs: Dirs) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'front-raw-'));
  try {
    const dirs = { root, dir: join(root, 'primary'), copyDir: join(root, 'copy') };
    for (const [path, role] of [[dirs.dir, 'primary'], [dirs.copyDir, 'copy']] as const) {
      await mkdir(path);
      await chmod(path, 0o700);
      await writeFile(join(path, FRONT_RAW_MARKER_FILE), markerText(role));
      await chmod(join(path, FRONT_RAW_MARKER_FILE), 0o600);
    }
    await fn(dirs);
  } finally { await rm(root, { recursive: true, force: true }); }
}
const contents = async (path: string) => (await readdir(path)).filter(name => name !== FRONT_RAW_MARKER_FILE && name !== FRONT_RAW_CLOCK_FILE).sort();
const floorOf = async (path: string) => Number((JSON.parse(await readFile(join(path, FRONT_RAW_CLOCK_FILE), 'utf8')) as { seenAt: string }).seenAt);
const errno = (code: string) => Object.assign(new Error(code), { code });

// 실제 파일 시스템 위에 연산 기록과 장애 주입을 얹는다. 기록 꼴은 "연산:폴더:대상"이다.
function tracing(dirs: Dirs, ops: string[], fail: (op: string) => string | undefined = () => undefined, uid = process.getuid!()): FrontRawIo {
  const label = (path: string) => {
    const role = path === dirs.dir || path.startsWith(`${dirs.dir}/`) ? 'primary' : path === dirs.copyDir || path.startsWith(`${dirs.copyDir}/`) ? 'copy' : 'other';
    const name = path.split('/').pop()!;
    const kind = path === dirs.dir || path === dirs.copyDir ? 'dir' : name === FRONT_RAW_MARKER_FILE ? 'marker' : name === FRONT_RAW_CLOCK_FILE ? 'clock'
      : name.endsWith('.tmp') ? 'tmp' : 'file';
    return `${role}:${kind}`;
  };
  const step = async <T>(op: string, path: string, run: () => Promise<T>): Promise<T> => {
    const key = `${op}:${label(path)}`;
    ops.push(key);
    const code = fail(key);
    if (code) throw errno(code);
    return run();
  };
  return {
    open: (path, flags, mode) => step(flags & constants.O_CREAT ? 'create' : 'open', path, async () => {
      const handle = await open(path, flags, mode);
      const key = label(path);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { ops.push(`sync:${key}`); const code = fail(`sync:${key}`); if (code) throw errno(code); return sync(); };
      if (flags & constants.O_CREAT) {
        const write = handle.write.bind(handle) as (...args: unknown[]) => Promise<never>;
        (handle as unknown as { write: unknown }).write = async (...args: unknown[]) => {
          ops.push(`write:${key}`); const code = fail(`write:${key}`); if (code) throw errno(code); return write(...args);
        };
      }
      return handle;
    }),
    link: (from, to) => step('link', to, () => link(from, to)),
    unlink: path => step('unlink', path, () => unlink(path)),
    readdir: path => step('readdir', path, () => readdir(path)),
    lstat: path => step('lstat', path, () => lstat(path, { bigint: true })),
    uid: () => uid,
  };
}
// 임시 폴더 둘은 한 파일 시스템에 있어 기본 장치 판정(st_dev)이 같다고 본다. 시험은 같은 inode일 때만 같다고 보는 판정을 주입한다.
const sameInode = (a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }) => a.dev === b.dev && a.ino === b.ino;
function store(dirs: Dirs, options: { io?: FrontRawIo; clock?: { now: number }; logs?: unknown[]; device?: 'default' } = {}) {
  const clock = options.clock ?? { now: T0 };
  return new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, now: () => clock.now, io: options.io,
    sameDevice: options.device === 'default' ? undefined : sameInode, log: (event, detail) => { options.logs?.push({ event, detail }); } });
}
const rejects = (promise: Promise<unknown>, expected: Record<string, unknown>) => assert.rejects(promise, (error: unknown) => {
  assert.ok(error instanceof FrontRawError, String(error));
  for (const [key, value] of Object.entries(expected)) assert.equal((error as unknown as Record<string, unknown>)[key], value, key);
  return true;
});
const headerOf = async (path: string) => JSON.parse((await readFile(path)).toString('utf8').split('\n')[0]!) as Record<string, unknown>;

test('바이트 꼴: 판 1의 닫힌 JSON(v, request, quoted 순서·이스케이프·끝 개행 없음) UTF-8이고 비정상 입력은 거절한다', () => {
  assert.equal(frontRawBytes({ request: '요청 "a"\n둘째\t줄', quoted: ['\u0001', '😀'] }).toString('utf8'),
    '{"v":1,"request":"요청 \\"a\\"\\n둘째\\t줄","quoted":["\\u0001","😀"]}');
  assert.equal(frontRawBytes({ request: '', quoted: [] }).toString('utf8'), '{"v":1,"request":"","quoted":[]}');
  const bad: [unknown, string][] = [
    [null, 'not_object'], [['x'], 'not_object'], [{ request: 'a', quoted: [], attachments: [] }, 'unknown_field'], [{ request: 'a' }, 'unknown_field'],
    [{ request: 1, quoted: [] }, 'not_string'], [{ request: 'a', quoted: 'b' }, 'not_array'], [{ request: 'a', quoted: [1] }, 'not_string'],
    [{ request: '\ud800', quoted: [] }, 'ill_formed'], [{ request: 'a', quoted: ['b\udc00'] }, 'ill_formed'],
    [{ request: 'a', quoted: Array(FRONT_RAW_QUOTED_MAX + 1).fill('') }, 'too_many_quoted'],
    [{ request: 'x'.repeat(FRONT_RAW_BYTES_MAX), quoted: [] }, 'too_large'],
  ];
  for (const [input, reason] of bad) {
    assert.throws(() => frontRawBytes(input as FrontRawMessage), (error: unknown) => error instanceof FrontRawBytesError && error.reason === reason, reason);
  }
});

test('올리기: 참조는 front-raw/<UUID v4>(계약 SOURCE_REF 꼴), 두 폴더 파일마다 UUID·받은 때·절대 만료(+168시간 정확히)·digest·크기가 남는다', async () => {
  await withDirs(async dirs => {
    const raw = store(dirs);
    const stored = await raw.put(BYTES, T0);
    assert.match(stored.ref, FRONT_RAW_REF);
    assert.match(stored.ref, CONTRACT_SOURCE_REF);
    const id = stored.ref.slice('front-raw/'.length);
    assert.equal(stored.expiresAt, T0 + 168 * HOUR);
    assert.equal(stored.digest, sha(BYTES));
    for (const path of [dirs.dir, dirs.copyDir]) {
      assert.deepEqual(await contents(path), [id]);
      assert.equal((await stat(join(path, id))).mode & 0o777, 0o600);
      assert.deepEqual(await headerOf(join(path, id)), { v: 1, id, receivedAt: T0, expiresAt: T0 + 168 * HOUR, sha256: sha(BYTES), size: BYTES.length });
      assert.ok((await readFile(join(path, id))).subarray(-BYTES.length).equals(BYTES));
    }
    // 한 번 만든 바이트가 저장·digest·읽기에 그대로 쓰인다(다시 직렬화하지 않는다).
    const record = await raw.read(stored.ref);
    assert.ok(record?.bytes.equals(BYTES));
    assert.equal(record?.digest, stored.digest);
    assert.equal(record?.receivedAt, T0);
  });
});

test('전송 여유: 보존 기한에서 빼지 않고, 남은 시간이 1분 이하이거나 시계를 모르면 새 전송을 시작하지 않는다', () => {
  const expiresAt = frontRawExpiresAt(T0);
  assert.equal(expiresAt - T0, 168 * HOUR);
  assert.equal(frontRawSendable(expiresAt, expiresAt - 60_001), true);
  assert.equal(frontRawSendable(expiresAt, expiresAt - 60_000), false);
  assert.equal(frontRawSendable(expiresAt, Number.NaN), false);
  // 여유·시각은 음이 아닌 정수 ms만, 만료 정각은 여유와 무관하게 거절한다.
  assert.equal(frontRawSendable(expiresAt, expiresAt, -1), false);
  assert.equal(frontRawSendable(expiresAt, expiresAt, 0), false);
  assert.equal(frontRawSendable(expiresAt, expiresAt - 1, 0), true);
  assert.equal(frontRawSendable(expiresAt, -1), false);
  assert.equal(frontRawSendable(expiresAt, expiresAt - HOUR, 1.5), false);
  assert.equal(frontRawSendable(-1, 0, 0), false);
});

test('쓰기 순서: 두 폴더 표식 확인 → 주 임시 파일 배타 생성·쓰기·fsync → 최종 이름 링크 → 임시 이름 지움 → 디렉터리 fsync → 사본 같은 순서', async () => {
  await withDirs(async dirs => {
    const ops: string[] = [];
    await store(dirs, { io: tracing(dirs, ops) }).put(BYTES, T0);
    const one = (role: string) => [`create:${role}:tmp`, `write:${role}:tmp`, `sync:${role}:tmp`, `link:${role}:file`, `unlink:${role}:tmp`, `sync:${role}:dir`];
    // 경로 대조(lstat)와 하한 파일은 따로 본다.
    const main = ops.filter(op => !op.startsWith('lstat:') && !op.endsWith(':clock'));
    assert.deepEqual(main, ['open:primary:dir', 'open:primary:marker', 'open:copy:dir', 'open:copy:marker',
      'sync:primary:dir', 'sync:copy:dir', ...one('primary'), ...one('copy')]);
    // 하한은 원문을 쓰기 전에 두 폴더 모두 올린다(처음이라 만들고 디렉터리 fsync).
    assert.ok(ops.indexOf('sync:copy:clock') < ops.indexOf('create:primary:tmp'));
    assert.deepEqual([await floorOf(dirs.dir), await floorOf(dirs.copyDir)], [T0, T0]);
    // 최종 이름을 단 뒤 같은 파일인지, 디렉터리 fsync 뒤 폴더가 그대로인지 본다.
    assert.ok(ops.indexOf('lstat:primary:file') > ops.indexOf('link:primary:file'));
    assert.equal(ops.at(-1), 'lstat:copy:dir');
  });
});

test('고장: 어느 폴더의 생성(ENOSPC·inode 고갈)·쓰기·fsync·링크·임시 지움·디렉터리 fsync가 실패해도 참조 0건이고 두 폴더가 비며, 주가 실패하면 사본은 쓰지 않는다', async () => {
  const points: [string, string, string, string][] = [];
  for (const role of ['primary', 'copy']) {
    points.push([`create:${role}:tmp`, 'ENOSPC', 'no_space', 'write'], [`write:${role}:tmp`, 'ENOSPC', 'no_space', 'write'],
      [`sync:${role}:tmp`, 'EIO', 'io', 'fsync'], [`link:${role}:file`, 'EIO', 'io', 'link'], [`unlink:${role}:tmp`, 'EIO', 'io', 'unlink'],
      [`sync:${role}:dir`, 'ENOSPC', 'no_space', 'dirsync']);
  }
  for (const [point, code, reason, stage] of points) {
    await withDirs(async dirs => {
      // 하한 파일을 먼저 만들어 둔다(처음 만들 때의 디렉터리 fsync가 고장 지점을 가로채지 않게).
      await store(dirs).purgeExpired(T0);
      const ops: string[] = [];
      let failed = false;
      const io = tracing(dirs, ops, op => { if (op === point && !failed) { failed = true; return code; } return undefined; });
      await rejects(store(dirs, { io }).put(BYTES, T0), { reason, stage, dir: point.split(':')[1], discarded: true });
      assert.deepEqual(await contents(dirs.dir), [], point);
      assert.deepEqual(await contents(dirs.copyDir), [], point);
      if (point.includes(':primary:')) assert.deepEqual(ops.filter(op => /^(create|write|link):copy:/.test(op)), [], point);
    });
  }
});

test('중단: 사본이 실패하고 주 파일 지우기도 실패하면 discarded=false로 따로 알리고, 남은 주 파일은 자기 만료에 정리된다', async () => {
  await withDirs(async dirs => {
    const logs: { event: string }[] = [];
    let block = true;
    const io = tracing(dirs, [], op => op === 'link:copy:file' ? 'EIO' : block && op === 'unlink:primary:file' ? 'EACCES' : undefined);
    const raw = store(dirs, { io, logs });
    await rejects(raw.put(BYTES, T0), { stage: 'link', dir: 'copy', discarded: false });
    assert.ok(logs.some(l => l.event === 'front_raw_discard_failed'));
    const [left] = await contents(dirs.dir);
    assert.ok(left);
    block = false;
    assert.deepEqual(await raw.purgeExpired(frontRawExpiresAt(T0) - 1), { purged: 0, overdue: 0, unreadable: 0, complete: true });
    assert.deepEqual(await raw.purgeExpired(frontRawExpiresAt(T0)), { purged: 1, overdue: 0, unreadable: 0, complete: true });
    assert.deepEqual(await contents(dirs.dir), []);
  });
});

test('배타 생성: 최종 이름이 이미 있으면 덮어쓰지 않고 실패한다', async () => {
  await withDirs(async dirs => {
    const base = tracing(dirs, []);
    const io: FrontRawIo = { ...base, link: async (from, to) => { if (to.startsWith(dirs.copyDir)) await writeFile(to, 'someone else'); return base.link(from, to); } };
    await rejects(store(dirs, { io }).put(BYTES, T0), { reason: 'exists', stage: 'link', dir: 'copy' });
    assert.deepEqual(await contents(dirs.dir), []);
    const [other] = await contents(dirs.copyDir);
    assert.equal(await readFile(join(dirs.copyDir, other!), 'utf8'), 'someone else');
  });
});

test('표식·장치: 없음·꼴 틀림·역할 틀림·권한 넓음·소유 다름·심링크·폴더 없음·같은 장치면 어느 폴더에도 쓰지 않는다', async () => {
  const cases: [string, (dirs: Dirs) => Promise<{ io?: FrontRawIo; device?: 'default' } | void>, Record<string, unknown>][] = [
    ['사본 표식 없음', async dirs => { await unlink(join(dirs.copyDir, FRONT_RAW_MARKER_FILE)); }, { reason: 'missing', dir: 'copy' }],
    ['주 표식 꼴 틀림', async dirs => { await writeFile(join(dirs.dir, FRONT_RAW_MARKER_FILE), '{"format":"homelab-bot-front-raw","version":1}\n'); }, { reason: 'marker_invalid', dir: 'primary' }],
    ['사본 자리에 주 표식', async dirs => { await writeFile(join(dirs.copyDir, FRONT_RAW_MARKER_FILE), markerText('primary')); }, { reason: 'marker_role', dir: 'copy' }],
    ['사본 디렉터리 0750', async dirs => { await chmod(dirs.copyDir, 0o750); }, { reason: 'permissions_too_open', dir: 'copy' }],
    ['사본 표식 0644', async dirs => { await chmod(join(dirs.copyDir, FRONT_RAW_MARKER_FILE), 0o644); }, { reason: 'permissions_too_open', dir: 'copy' }],
    ['사본 표식 0700(소유자 실행)', async dirs => { await chmod(join(dirs.copyDir, FRONT_RAW_MARKER_FILE), 0o700); }, { reason: 'permissions_mismatch', dir: 'copy' }],
    ['주 표식 0400(소유자 쓰기 빠짐)', async dirs => { await chmod(join(dirs.dir, FRONT_RAW_MARKER_FILE), 0o400); }, { reason: 'permissions_mismatch', dir: 'primary' }],
    ['주 표식 setuid', async dirs => { await chmod(join(dirs.dir, FRONT_RAW_MARKER_FILE), 0o4600); }, { reason: 'permissions_mismatch', dir: 'primary' }],
    ['사본 디렉터리 0500', async dirs => { await chmod(dirs.copyDir, 0o500); }, { reason: 'permissions_mismatch', dir: 'copy' }],
    ['사본 디렉터리 sticky', async dirs => { await chmod(dirs.copyDir, 0o1700); }, { reason: 'permissions_mismatch', dir: 'copy' }],
    ['조상 경로 심링크', async dirs => {
      await symlink(dirs.root, join(dirs.root, 'alias'));
      dirs.dir = join(dirs.root, 'alias', 'primary');
    }, { reason: 'symlink', dir: 'primary' }],
    ['소유 다름', async dirs => ({ io: tracing(dirs, [], undefined, process.getuid!() + 1) }), { reason: 'owner_mismatch', dir: 'primary' }],
    ['사본 심링크', async dirs => {
      const real = join(dirs.root, 'real');
      await rename(dirs.copyDir, real);
      await symlink(real, dirs.copyDir);
    }, { reason: 'symlink', dir: 'copy' }],
    ['사본 폴더 없음(SSD 빠짐)', async dirs => { await rm(dirs.copyDir, { recursive: true }); }, { reason: 'missing', dir: 'copy' }],
    ['같은 장치(기본 판정 st_dev)', async () => ({ device: 'default' }), { reason: 'same_device', dir: 'copy' }],
    ['별칭 경로(같은 inode)', async dirs => {
      const io = tracing(dirs, []);
      await writeFile(join(dirs.dir, FRONT_RAW_MARKER_FILE + '.copy'), '');
      // 바인드 마운트처럼 두 경로가 같은 디렉터리를 가리킨다(경로 대조도 같은 inode를 본다).
      const alias = (path: string) => path === dirs.copyDir ? dirs.dir : path;
      return { io: { ...io, open: (path, flags, mode) => io.open(alias(path), flags, mode), lstat: path => io.lstat(alias(path)) } };
    }, { reason: 'same_device', dir: 'copy' }],
  ];
  for (const [name, arrange, expected] of cases) {
    await withDirs(async dirs => {
      const options = (await arrange(dirs)) ?? {};
      const raw = store(dirs, options);
      await rejects(raw.put(BYTES, T0), expected);
      assert.deepEqual((await contents(dirs.dir)).filter(n => !n.endsWith('.copy')), [], name);
      assert.deepEqual((await readdir(dirs.copyDir).catch(() => [] as string[])).filter(n => n !== FRONT_RAW_MARKER_FILE), [], name);
      // 같은 장치로 거절해도 사본 준비 지표는 0이다.
      assert.match(raw.metrics(), new RegExp(`homelab_bot_front_raw_dir_ready\\{dir="${expected.dir}"\\} 0\\n`), name);
      await chmod(dirs.copyDir, 0o700).catch(() => {});
    });
  }
});

test('만료: 만료 정각부터 읽기가 가린다(파일이 남아 있어도), 이미 지난 시각·미래 시각·상한 초과는 받지 않는다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 + 5_000 };
    const raw = store(dirs, { clock });
    const stored = await raw.put(BYTES, T0);
    assert.ok((await raw.read(stored.ref, stored.expiresAt - 1))?.bytes.equals(BYTES));
    assert.equal(await raw.read(stored.ref, stored.expiresAt), null);
    clock.now = stored.expiresAt;
    assert.equal(await raw.read(stored.ref), null);
    assert.equal((await contents(dirs.dir)).length, 1);
    await rejects(raw.put(BYTES, T0), { reason: 'expired' });
    await rejects(raw.put(BYTES, clock.now + 1), { reason: 'invalid_time' });
    await rejects(raw.put(Buffer.alloc(65_537, 0x61), clock.now), { reason: 'too_large' });
    await rejects(raw.read('front-raw/not-a-uuid'), { reason: 'invalid_ref' });
  });
});

test('읽기 닫음: 머리 없음·머리 깨짐·원문과 digest 불일치, 시계 모름·후퇴(같은 프로세스, 재시작 뒤 파일보다 이른 시계)', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 + 10 * HOUR };
    const raw = store(dirs, { clock });
    const items = [await raw.put(BYTES, clock.now), await raw.put(BYTES, clock.now), await raw.put(BYTES, clock.now), await raw.put(BYTES, clock.now)];
    const file = (i: number) => join(dirs.dir, items[i]!.ref.slice(10));
    await writeFile(file(0), BYTES);
    const text = await readFile(file(1), 'utf8');
    await writeFile(file(1), text.replace('"receivedAt":', '"receivedAt" :'));
    const data = await readFile(file(2));
    data[data.length - 1] = data[data.length - 1]! ^ 1;
    await writeFile(file(2), data);
    for (const i of [0, 1, 2]) await rejects(raw.read(items[i]!.ref), { reason: 'corrupt' });
    await rejects(raw.read(items[3]!.ref, Number.NaN), { reason: 'clock_unknown' });
    assert.ok(await raw.read(items[3]!.ref, clock.now + 1000));
    await rejects(raw.read(items[3]!.ref, clock.now + 999), { reason: 'clock_regressed' });
    // 재시작한 새 인스턴스가 파일의 받은 때보다 이른 시계를 보면 닫는다.
    const restarted = store(dirs, { clock: { now: T0 + 5 * HOUR } });
    await rejects(restarted.read(items[3]!.ref), { reason: 'clock_regressed' });
  });
});

test('재시작·복원: 사본을 새 주 폴더로 복사해(수정 시각은 지금) 새 인스턴스로 열어도 만료는 머리 기준이라 되살아나지 않고 정리된다', async () => {
  await withDirs(async dirs => {
    const raw = store(dirs);
    const stored = await raw.put(BYTES, T0);
    const id = stored.ref.slice(10);
    const copied = await readFile(join(dirs.copyDir, id));
    await unlink(join(dirs.dir, id));
    await writeFile(join(dirs.dir, id), copied);
    await chmod(join(dirs.dir, id), 0o600);
    const restored = store(dirs, { clock: { now: stored.expiresAt } });
    assert.equal(await restored.read(stored.ref), null);
    assert.deepEqual(await restored.purgeExpired(), { purged: 2, overdue: 0, unreadable: 0, complete: true });
    assert.deepEqual([await contents(dirs.dir), await contents(dirs.copyDir)], [[], []]);
  });
});

test('잊기: 두 폴더 unlink·디렉터리 fsync가 끝나야 완료이고, 사본 쪽이 실패하면 완료가 아니다(주는 이미 가려짐)', async () => {
  await withDirs(async dirs => {
    let failCopy = false;
    const raw = store(dirs, { io: tracing(dirs, [], op => failCopy && op === 'sync:copy:dir' ? 'EIO' : undefined) });
    const a = await raw.put(BYTES, T0);
    assert.equal(await raw.forget(a.ref), true);
    assert.equal(await raw.read(a.ref), null);
    assert.deepEqual([await contents(dirs.dir), await contents(dirs.copyDir)], [[], []]);
    assert.equal(await raw.forget(a.ref), false);
    const b = await raw.put(BYTES, T0);
    failCopy = true;
    await rejects(raw.forget(b.ref), { stage: 'dirsync', dir: 'copy' });
    assert.equal(await raw.read(b.ref), null);
  });
});

test('정리: 머리의 기한으로만 지우고 짝 없는 사본·진행 중 임시 파일은 남기며, 묵은 임시·머리 없는 파일은 나이 문턱 뒤 지운다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    let failUnlink = false;
    const raw = store(dirs, { clock, io: tracing(dirs, [], op => failUnlink && op === 'unlink:copy:file' ? 'EACCES' : undefined) });
    const a = await raw.put(BYTES, T0);
    clock.now = T0 + 2 * HOUR;
    const b = await raw.put(BYTES, clock.now);
    const c = await raw.put(BYTES, clock.now);
    // 주 디스크에서 사라져 사본에만 남은 c: 짝이 없다는 이유로 지우지 않는다.
    await unlink(join(dirs.dir, c.ref.slice(10)));
    const at = frontRawExpiresAt(T0);
    const aged = async (path: string, content: string | Buffer, ageMs: number) => {
      await writeFile(path, content);
      await utimes(path, (at - ageMs) / 1000, (at - ageMs) / 1000);
    };
    const freshId = randomUUID();
    const head = (id: string, receivedAt: number) => `${JSON.stringify({ v: 1, id, receivedAt, expiresAt: frontRawExpiresAt(receivedAt), sha256: sha(BYTES), size: BYTES.length })}\n`;
    await aged(join(dirs.copyDir, `.${freshId}.tmp`), head(freshId, at - 10_000), 10_000);
    await aged(join(dirs.copyDir, `.${randomUUID()}.tmp`), '{"v":1,"rece', FRONT_RAW_ORPHAN_AGE_MS);
    await aged(join(dirs.dir, randomUUID()), 'no header young', FRONT_RAW_ORPHAN_AGE_MS - 60_000);
    await aged(join(dirs.dir, randomUUID()), 'no header old', FRONT_RAW_ORPHAN_AGE_MS);
    await aged(join(dirs.dir, 'keep.txt'), 'x', 30 * 24 * HOUR);
    // 머리 없는 최종 파일 둘은 나이와 무관하게 바로 지운다. 머리가 깨진 임시 파일은 아직 1시간이 안 됐다.
    assert.deepEqual(await raw.purgeExpired(at - 1), { purged: 2, overdue: 0, unreadable: 0, complete: true });
    // a 두 파일, 묵은 임시 파일.
    assert.deepEqual(await raw.purgeExpired(at), { purged: 3, overdue: 0, unreadable: 0, complete: true });
    assert.equal(await raw.read(a.ref, at), null);
    assert.ok(await raw.read(b.ref, at));
    assert.deepEqual(await contents(dirs.dir), [b.ref.slice(10), 'keep.txt'].sort());
    assert.ok((await contents(dirs.copyDir)).includes(c.ref.slice(10)));
    assert.ok((await contents(dirs.copyDir)).includes(`.${freshId}.tmp`));
    let metrics = raw.metrics();
    assert.match(metrics, /homelab_bot_front_raw_purged_total 5\n/);
    assert.match(metrics, new RegExp(`homelab_bot_front_raw_purge_last_success_seconds ${Math.floor(at / 1000)}\\n`));
    failUnlink = true;
    const results = await raw.purgeExpired(b.expiresAt);
    assert.deepEqual(results, { purged: 1, overdue: 2, unreadable: 0, complete: false });
    metrics = raw.metrics();
    assert.match(metrics, /homelab_bot_front_raw_overdue 2\n/);
    assert.match(metrics, new RegExp(`homelab_bot_front_raw_purge_last_success_seconds ${Math.floor(at / 1000)}\\n`));
    failUnlink = false;
    // 시계가 뒤로 가도 정리는 본 가장 늦은 시각으로 판정한다.
    assert.equal((await raw.purgeExpired(b.expiresAt - HOUR)).overdue, 0);
    assert.ok(!(await contents(dirs.copyDir)).includes(c.ref.slice(10)));
    await unlink(join(dirs.copyDir, FRONT_RAW_MARKER_FILE));
    assert.deepEqual(await raw.purgeExpired(b.expiresAt + 1), { purged: 0, overdue: 0, unreadable: 0, complete: false });
    assert.match(raw.metrics(), /homelab_bot_front_raw_dir_ready\{dir="copy"\} 0\n/);
  });
});

test('기록: 성공·실패·정리·잊기 어디에서도 원문·digest·참조가 로그에 실리지 않는다', async () => {
  await withDirs(async dirs => {
    const logs: unknown[] = [];
    let failCopy = false;
    const raw = store(dirs, { logs, io: tracing(dirs, [], op => failCopy && op === 'link:copy:file' ? 'EIO' : undefined) });
    const stored = await raw.put(BYTES, T0);
    await raw.read(stored.ref);
    failCopy = true;
    await rejects(raw.put(BYTES, T0), { stage: 'link' });
    failCopy = false;
    await chmod(join(dirs.dir, FRONT_RAW_MARKER_FILE), 0o644);
    await rejects(raw.read(stored.ref), { reason: 'permissions_too_open' });
    await raw.purgeExpired(stored.expiresAt);
    await chmod(join(dirs.dir, FRONT_RAW_MARKER_FILE), 0o600);
    await raw.forget(stored.ref);
    const text = JSON.stringify(logs);
    assert.ok(logs.length >= 3);
    for (const secret of [RAW, '인용 줄', stored.digest, stored.digest.slice(0, 8), stored.ref, stored.ref.slice(10)]) assert.ok(!text.includes(secret));
    assert.doesNotMatch(text, /[0-9a-f]{32}/);
  });
});

// 설정 함수는 아직 어디에도 잇지 않았다. 이을 때의 규칙(링크 켜짐일 때만 읽음, 경로 판정)을 함수 단위로 묶어 둔다.
function recording(env: Record<string, string>) {
  const read: string[] = [];
  return { read, env: new Proxy(env, { get: (target, key) => { if (typeof key !== 'string') return undefined; read.push(key); return target[key]; } }) };
}
const ON = { OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm' };

test('설정: 꺼짐(env 없음·OLIVE_LINK=off)이면 FRONT_RAW_* 를 읽지 않고, 켜짐에서 같은·포함·상대 경로와 하나만 있음은 거절한다', () => {
  for (const base of [{}, { OLIVE_LINK: 'off' }] as Record<string, string>[]) {
    const { read, env } = recording({ ...base, FRONT_RAW_DIR: 'relative', FRONT_RAW_COPY_DIR: '/same' });
    const problems: string[] = [];
    assert.equal(frontRawConfig(env, problems), null);
    assert.deepEqual(problems, []);
    assert.deepEqual(read.filter(key => key.startsWith('FRONT_RAW')), []);
  }
  const problemsOf = (env: Record<string, string>) => { const problems: string[] = []; frontRawConfig({ ...ON, ...env }, problems); return problems; };
  assert.deepEqual(problemsOf({}), []);
  assert.deepEqual(frontRawConfig({ ...ON, FRONT_RAW_DIR: '/var/lib/raw', FRONT_RAW_COPY_DIR: '/var/lib/raw-copy' }, []), { dir: '/var/lib/raw', copyDir: '/var/lib/raw-copy' });
  assert.deepEqual(problemsOf({ FRONT_RAW_DIR: '/data/raw', FRONT_RAW_COPY_DIR: '/data/raw' }), ['FRONT_RAW_COPY_DIR(same_as_FRONT_RAW_DIR)']);
  assert.deepEqual(problemsOf({ FRONT_RAW_DIR: '/data/raw', FRONT_RAW_COPY_DIR: '/data/raw/copy' }), ['FRONT_RAW_COPY_DIR(overlaps_FRONT_RAW_DIR)']);
  assert.deepEqual(problemsOf({ FRONT_RAW_DIR: '/data/raw/inner', FRONT_RAW_COPY_DIR: '/data/raw' }), ['FRONT_RAW_COPY_DIR(overlaps_FRONT_RAW_DIR)']);
  assert.deepEqual(problemsOf({ FRONT_RAW_DIR: 'raw', FRONT_RAW_COPY_DIR: '/data/copy' }), ['FRONT_RAW_DIR(invalid)']);
  assert.deepEqual(problemsOf({ FRONT_RAW_DIR: '/data/raw/', FRONT_RAW_COPY_DIR: '/data/copy' }), ['FRONT_RAW_DIR(invalid)']);
  assert.deepEqual(problemsOf({ FRONT_RAW_DIR: '/data/../raw', FRONT_RAW_COPY_DIR: '/data/copy' }), ['FRONT_RAW_DIR(invalid)']);
  assert.deepEqual(problemsOf({ FRONT_RAW_DIR: '/data/raw' }), ['FRONT_RAW_COPY_DIR(missing)']);
  assert.equal(frontRawPathProblem('/a', '/a/b'), 'overlaps');
  assert.throws(() => new FrontRawStore({ dir: '/data/raw', copyDir: '/data/raw/copy' }), (error: unknown) => error instanceof FrontRawError && error.reason === 'invalid_path');
});

// 아래는 리뷰 지적(F1~F14)마다의 경계 시험이다.
const END = frontRawExpiresAt(T0);
// 열 때·디렉터리 fsync 때 끼어들 수 있게 실제 파일 시스템 위에 갈고리를 얹는다.
function hooked(base: FrontRawIo, hooks: { open?: (path: string, flags: number) => Promise<void> | void; dirSync?: (path: string) => Promise<void> | void }): FrontRawIo {
  return {
    ...base,
    open: async (path, flags, mode) => {
      await hooks.open?.(path, flags);
      const handle = await base.open(path, flags, mode);
      if (flags & constants.O_DIRECTORY && hooks.dirSync) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => { await sync(); await hooks.dirSync!(path); };
      }
      return handle;
    },
  };
}

test('F1 시각 하한: 만료를 본 뒤 재시작한 인스턴스의 시계가 되감기면 읽기를 닫고, 주 하한을 잃어도 사본 하한이 막는다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    const stored = await store(dirs, { clock }).put(BYTES, T0);
    clock.now = END;
    assert.equal(await store(dirs, { clock }).read(stored.ref), null);
    assert.deepEqual([await floorOf(dirs.dir), await floorOf(dirs.copyDir)], [END, END]);
    clock.now = END - 1;
    await rejects(store(dirs, { clock }).read(stored.ref), { reason: 'clock_regressed' });
    await rejects(store(dirs, { clock }).put(BYTES, END - 2), { reason: 'clock_regressed' });
    // 주 디스크를 잃고 하한 파일 없이 다시 꾸며도 사본 하한이 남아 있다.
    await unlink(join(dirs.dir, FRONT_RAW_CLOCK_FILE));
    await rejects(store(dirs, { clock }).read(stored.ref), { reason: 'clock_regressed' });
    // 정리는 하한을 판정 시각으로 쓴다(되감긴 시계로 덜 지우지 않는다). 하한을 낮추지 않는다.
    const purge = await store(dirs, { clock }).purgeExpired();
    assert.deepEqual(purge, { purged: 2, overdue: 0, unreadable: 0, complete: true });
    assert.deepEqual([await floorOf(dirs.dir), await floorOf(dirs.copyDir)], [END, END]);
    // 하한 파일의 꼴이 틀리면 읽기를 닫는다.
    await writeFile(join(dirs.copyDir, FRONT_RAW_CLOCK_FILE), '{"seenAt":1}\n', { mode: 0o600 });
    await rejects(store(dirs, { clock: { now: END + 1 } }).read(stored.ref), { reason: 'corrupt', stage: 'clock', dir: 'copy' });
  });
});

test('F2 I/O 도중 만료: 파일을 연 뒤 만료되면 읽기는 null, 사본 디렉터리 fsync 뒤 만료되면 참조 없이 두 사본을 지운다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    const stored = await store(dirs, { clock }).put(BYTES, T0);
    const id = stored.ref.slice(10);
    clock.now = END - 1;
    const io = hooked(tracing(dirs, []), { open: path => { if (path === join(dirs.dir, id)) clock.now = END; } });
    assert.equal(await store(dirs, { clock, io }).read(stored.ref), null);
    assert.deepEqual([await floorOf(dirs.dir), await floorOf(dirs.copyDir)], [END, END]);
  });
  await withDirs(async dirs => {
    const clock = { now: END - 1 };
    // 처음 하한 파일을 만들 때의 사본 fsync에서 갈고리가 걸리지 않게 하한을 먼저 만든다.
    await store(dirs, { clock: { now: END - 2 } }).purgeExpired();
    const later = hooked(tracing(dirs, []), { dirSync: path => { if (path === dirs.copyDir) clock.now = END; } });
    await rejects(store(dirs, { clock, io: later }).put(BYTES, T0), { reason: 'expired_during_write', discarded: true });
    assert.deepEqual([await contents(dirs.dir), await contents(dirs.copyDir)], [[], []]);
  });
});

test('F3 머리 깨진 최종 파일: 수정 시각이 방금이어도 바로 지우고, 머리 깨진 임시 파일만 나이 문턱을 기다린다', async () => {
  await withDirs(async dirs => {
    const raw = store(dirs);
    const stored = await raw.put(BYTES, T0);
    const id = stored.ref.slice(10);
    // 만료보다 한참 전, 수정 시각은 방금인 머리 없는 최종 파일.
    const at = T0 + HOUR;
    await writeFile(join(dirs.dir, id), BYTES);
    await utimes(join(dirs.dir, id), (at - 1) / 1000, (at - 1) / 1000);
    const youngTemp = join(dirs.copyDir, `.${randomUUID()}.tmp`);
    await writeFile(youngTemp, '{"v":1,"rece');
    await utimes(youngTemp, (at - 60_000) / 1000, (at - 60_000) / 1000);
    assert.deepEqual(await raw.purgeExpired(at), { purged: 1, overdue: 0, unreadable: 0, complete: true });
    assert.deepEqual(await contents(dirs.dir), []);
    assert.equal((await contents(dirs.copyDir)).length, 2);
    assert.deepEqual(await raw.purgeExpired(at - 60_000 + FRONT_RAW_ORPHAN_AGE_MS), { purged: 1, overdue: 0, unreadable: 0, complete: true });
    assert.deepEqual(await contents(dirs.copyDir), [id]);
  });
});

test('F4 항목별 오류: 한 파일을 열지 못해도 같은 폴더의 다른 만료 파일을 지우고, 판정 못 한 수를 따로 알린다', async () => {
  await withDirs(async dirs => {
    const raw0 = store(dirs);
    const a = (await raw0.put(BYTES, T0)).ref.slice(10);
    const b = (await raw0.put(BYTES, T0)).ref.slice(10);
    const ops: string[] = [];
    const base = tracing(dirs, ops);
    const io: FrontRawIo = { ...base, readdir: async path => path === dirs.dir ? [a, b] : base.readdir(path),
      open: (path, flags, mode) => path === join(dirs.dir, a) ? Promise.reject(errno('EIO')) : base.open(path, flags, mode) };
    const raw = store(dirs, { io });
    assert.deepEqual(await raw.purgeExpired(END), { purged: 3, overdue: 0, unreadable: 1, complete: false });
    assert.deepEqual(await contents(dirs.dir), [a]);
    assert.ok(ops.includes('sync:primary:dir'));
    assert.match(raw.metrics(), /homelab_bot_front_raw_purge_unreadable 1\n/);
    assert.match(raw.metrics(), /homelab_bot_front_raw_purge_last_success_seconds 0\n/);
  });
});

test('F5 경로 교체: 확인한 폴더가 바뀌면 참조 없이 실패하고, 조상 심링크는 거절한다', async () => {
  await withDirs(async dirs => {
    const base = tracing(dirs, []);
    let swapped = false;
    const io: FrontRawIo = { ...base, open: async (path, flags, mode) => {
      if (!swapped && path.startsWith(`${dirs.copyDir}/.`) && path.endsWith('.tmp')) {
        // 사본 폴더를 표식째 다른 폴더와 바꿔치기한다.
        swapped = true;
        await rename(dirs.copyDir, join(dirs.root, 'old-copy'));
        await mkdir(dirs.copyDir, { mode: 0o700 });
        await writeFile(join(dirs.copyDir, FRONT_RAW_MARKER_FILE), markerText('copy'), { mode: 0o600 });
      }
      return base.open(path, flags, mode);
    } };
    await rejects(store(dirs, { io }).put(BYTES, T0), { reason: 'replaced', dir: 'copy', discarded: true });
    assert.deepEqual(await contents(dirs.dir), []);
  });
});

test('F6 삭제 내구성: 지운 뒤 디렉터리 fsync가 실패하면 overdue로 남고, 다음 정리가 지울 것이 없어도 다시 fsync해야 purged로 센다', async () => {
  await withDirs(async dirs => {
    await store(dirs).put(BYTES, T0);
    const ops: string[] = [];
    let fail = true;
    const raw = store(dirs, { io: tracing(dirs, ops, op => fail && op === 'sync:primary:dir' ? 'EIO' : undefined) });
    assert.deepEqual(await raw.purgeExpired(END), { purged: 1, overdue: 1, unreadable: 0, complete: false });
    fail = false;
    ops.length = 0;
    assert.deepEqual(await raw.purgeExpired(END + 1000), { purged: 1, overdue: 0, unreadable: 0, complete: true });
    assert.deepEqual(ops.filter(op => op === 'sync:primary:dir'), ['sync:primary:dir']);
    assert.match(raw.metrics(), /homelab_bot_front_raw_purged_total 2\n/);
  });
  // 실패한 올리기의 흔적을 다른 정리가 먼저 지웠어도(전부 ENOENT) 그 디렉터리를 fsync한 뒤에야 discarded=true다.
  await withDirs(async dirs => {
    const ops: string[] = [];
    const base = tracing(dirs, ops, op => op === 'link:copy:file' ? 'EIO' : undefined);
    const io: FrontRawIo = { ...base, unlink: async path => {
      if (!path.endsWith('.tmp') || path.startsWith(dirs.copyDir)) await unlink(path).catch(() => {});
      return base.unlink(path);
    } };
    await rejects(store(dirs, { io }).put(BYTES, T0), { stage: 'link', discarded: true });
    const after = ops.slice(ops.indexOf('link:copy:file'));
    assert.ok(after.includes('sync:primary:dir') && after.includes('sync:copy:dir'));
  });
});

test('F7 멈춘 쓰기: 쓰기가 한 시간 넘게 멈춰도 머리가 온전한 임시 파일은 다른 인스턴스의 정리가 기한 전에는 지우지 않는다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    const base = tracing(dirs, []);
    let first = true;
    const io: FrontRawIo = { ...base, link: async (from, to) => {
      if (first) {
        first = false;
        await utimes(from, T0 / 1000, T0 / 1000);
        clock.now = T0 + FRONT_RAW_ORPHAN_AGE_MS + 1;
        assert.equal((await store(dirs, { clock }).purgeExpired()).purged, 0);
      }
      return base.link(from, to);
    } };
    const stored = await store(dirs, { clock, io }).put(BYTES, T0);
    assert.ok(await store(dirs, { clock }).read(stored.ref));
    // 쓰기가 끝난 뒤 남은 머리 온전한 임시 파일은 자기 기한에 지운다.
    const orphan = randomUUID();
    await writeFile(join(dirs.copyDir, `.${orphan}.tmp`), `${JSON.stringify({ v: 1, id: orphan, receivedAt: T0, expiresAt: END, sha256: sha(BYTES), size: BYTES.length })}\n`);
    await utimes(join(dirs.copyDir, `.${orphan}.tmp`), T0 / 1000, T0 / 1000);
    const raw = store(dirs, { clock });
    assert.equal((await raw.purgeExpired(END - 1)).purged, 0);
    assert.equal((await raw.purgeExpired(END)).purged, 3);
  });
});

test('F9 잊기: 새 인스턴스의 시계를 모르거나 표식 초기화보다 이르더라도 두 폴더에서 지운다', async () => {
  await withDirs(async dirs => {
    const a = await store(dirs).put(BYTES, T0);
    const b = await store(dirs).put(BYTES, T0);
    assert.equal(await store(dirs, { clock: { now: Number.NaN } }).forget(a.ref), true);
    assert.equal(await store(dirs, { clock: { now: Date.UTC(2020, 0, 1) } }).forget(b.ref), true);
    assert.deepEqual([await contents(dirs.dir), await contents(dirs.copyDir)], [[], []]);
    // 표식 검사는 그대로다.
    await chmod(join(dirs.copyDir, FRONT_RAW_MARKER_FILE), 0o644);
    await rejects(store(dirs, { clock: { now: Number.NaN } }).forget(a.ref), { reason: 'permissions_too_open', dir: 'copy' });
  });
});

test('F14 인용 배열: 길이를 한 번 잡고 숫자 인덱스로만 검증·복사한다(자체 이터레이터·접근자 무시)', () => {
  const odd = ['a'];
  Object.defineProperty(odd, Symbol.iterator, { value: function* () { yield 'x'; yield 'y'; } });
  assert.equal(frontRawBytes({ request: '', quoted: odd }).toString('utf8'), '{"v":1,"request":"","quoted":["a"]}');
  let lengthReads = 0;
  const counted = new Proxy([] as string[], { get: (target, key, receiver) => {
    if (key === 'length') { lengthReads++; return lengthReads === 1 ? FRONT_RAW_QUOTED_MAX + 1 : 0; }
    return Reflect.get(target, key, receiver);
  } });
  assert.throws(() => frontRawBytes({ request: '', quoted: counted }), (error: unknown) => error instanceof FrontRawBytesError && error.reason === 'too_many_quoted');
  assert.equal(lengthReads, 1);
});

// 운영 소스의 모듈 간선. import·export from·부수효과 import·문자열 동적 import를 따옴표 종류와 무관하게 읽는다.
const SPECIFIER = /\bfrom\s*(['"])([^'"\n]+)\1|\bimport\s*(['"])([^'"\n]+)\3|\bimport\s*\(\s*(['"`])([^'"`\n$]+)\5\s*\)/g;
export function moduleSpecifiers(text: string): string[] {
  return [...text.matchAll(SPECIFIER)].map(match => match[2] ?? match[4] ?? match[6]!);
}
const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const sources = (readdirSync(SRC, { recursive: true }) as string[]).filter(name => name.endsWith('.ts'))
  .map(name => ({ name: name.split('\\').join('/'), text: readFileSync(join(SRC, name), 'utf8') }));
const edges = sources.flatMap(source => moduleSpecifiers(source.text).filter(spec => spec.startsWith('.'))
  .map(spec => ({ from: source.name, to: posix.normalize(posix.join(posix.dirname(source.name), spec)).replace(/\.js$/, '.ts') })));
const NEW_MODULES = ['front-raw-store.ts', 'front-raw-bytes.ts', 'front-raw-config.ts'];

test('정적(꺼짐 근거): 새 모듈 셋 밖의 운영 소스는 어떤 꼴로도 새 모듈을 가져오지 않는다', () => {
  // 읽는 꼴이 넓은지 먼저 본다.
  assert.deepEqual(moduleSpecifiers([
    "import { a } from './a.js';", 'import "./b.js";', "export * from './c.js';", 'export { d } from "./d.js";',
    "const e = await import('./e.js');", 'await import("./f.js");', 'import(`./g.js`);', "import type { H } from './sub/h.js';",
    "import {\n  i,\n} from './i.js';", 'import(variable);',
  ].join('\n')), ['./a.js', './b.js', './c.js', './d.js', './e.js', './f.js', './g.js', './sub/h.js', './i.js']);
  assert.ok(edges.length > 100, String(edges.length));
  assert.ok(edges.some(edge => edge.from === 'main.ts'));
  const outside = edges.filter(edge => NEW_MODULES.includes(edge.to) && !NEW_MODULES.includes(edge.from));
  assert.deepEqual(outside, []);
  // 새 모듈 셋 안에서 허용한 간선은 보관소 → 설정 하나다.
  assert.deepEqual(edges.filter(edge => NEW_MODULES.includes(edge.to)), [{ from: 'front-raw-store.ts', to: 'front-raw-config.ts' }]);
  for (const name of ['main.ts', 'config.ts', 'health.ts', 'front-intake.ts']) assert.doesNotMatch(sources.find(s => s.name === name)!.text, /front-raw|FrontRaw|FRONT_RAW/, name);
  assert.doesNotMatch(sources.find(s => s.name === 'front-raw-config.ts')!.text, /from 'node:fs/);
  assert.doesNotMatch(sources.find(s => s.name === 'front-raw-bytes.ts')!.text, /^import /m);
});
