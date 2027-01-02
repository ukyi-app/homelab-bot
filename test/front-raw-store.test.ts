import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { constants, readdirSync, readFileSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FRONT_RAW_BYTES_MAX, FRONT_RAW_QUOTED_MAX, FrontRawBytesError, frontRawBytes } from '../src/front-raw-bytes.js';
import type { FrontRawMessage } from '../src/front-raw-bytes.js';
import { frontRawConfig, frontRawPathProblem } from '../src/front-raw-config.js';
import { createScanner, SyntaxKind } from 'typescript/unstable/ast';
import { FRONT_RAW_ANCHOR_FILE, FRONT_RAW_CLOCK_FILE, FRONT_RAW_MARKER_FILE, FRONT_RAW_ORPHAN_AGE_MS, FRONT_RAW_PAIR_FILE, FRONT_RAW_REF, FRONT_RAW_UNREADABLE_KEEP_MS, FrontRawError, FrontRawStore, frontRawExpiresAt, frontRawSendable } from '../src/front-raw-store.js';
import type { FrontRawDir, FrontRawIo } from '../src/front-raw-store.js';

// X2a 현관 원문 보관소(D-201·D-22): 파일마다 만료 메타데이터, 두 디스크 쓰기 순서와 중단·고장, 표식·장치, 만료 가림·시계, 정리,
// 원문 바이트 꼴. 꺼짐 근거의 정적 부분(누가 보관소 모듈을 가져오나)은 맨 끝이고, 실행 대조(env·I/O·타이머 0)는 front-input-f10a 시험이다.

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
// 커널 가동 시간의 가짜. 부를 때마다 새 부팅에 아주 긴 가동 시간이라 어느 시계도 의심하지 않는다. 시계 확인 자체는 front-raw-safety 시험이 본다.
const anyClock = () => ({ boot: randomUUID(), ms: 2 ** 52 });
// 한 프로세스에서 같은 폴더를 여는 보관소는 하나라, 시험의 새 인스턴스(재시작)는 앞 인스턴스를 닫고 연다.
// 앞 인스턴스의 close()는 남은 하한 기록을 마친 뒤 폴더를 놓으므로, 새 인스턴스의 연산은 그 close()가 끝난 뒤에 시작한다.
const live = new WeakMap<Dirs, FrontRawStore>();
async function withDirs(fn: (dirs: Dirs) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'front-raw-'));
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
    // 마지막 인스턴스의 남은 하한 기록을 마치고 폴더를 놓는다. 장애 주입이 남아 닫기가 실패해도 정리는 계속한다.
    await live.get(dirs)?.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}
const META: ReadonlySet<string> = new Set([FRONT_RAW_MARKER_FILE, FRONT_RAW_CLOCK_FILE, FRONT_RAW_PAIR_FILE, FRONT_RAW_ANCHOR_FILE]);
const contents = async (path: string) => (await readdir(path)).filter(name => !META.has(name)).sort();
const floorOf = async (path: string) => Number((JSON.parse(await readFile(join(path, FRONT_RAW_CLOCK_FILE), 'utf8')) as { seenAt: string }).seenAt);
const errno = (code: string) => Object.assign(new Error(code), { code });

// 실제 파일 시스템 위에 연산 기록과 장애 주입을 얹는다. 기록 꼴은 "연산:폴더:대상"이다.
function tracing(dirs: Dirs, ops: string[], fail: (op: string) => string | undefined = () => undefined, uid = process.getuid!()): FrontRawIo {
  const label = (path: string) => {
    const role = path === dirs.dir || path.startsWith(`${dirs.dir}/`) ? 'primary' : path === dirs.copyDir || path.startsWith(`${dirs.copyDir}/`) ? 'copy' : 'other';
    const name = path.split('/').pop()!;
    const kind = path === dirs.dir || path === dirs.copyDir ? 'dir' : name === FRONT_RAW_MARKER_FILE ? 'marker' : name.startsWith(FRONT_RAW_CLOCK_FILE) ? 'clock'
      : name.startsWith(FRONT_RAW_PAIR_FILE) ? 'pair' : name.startsWith(FRONT_RAW_ANCHOR_FILE) ? 'anchor'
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
    rename: (from, to) => step('rename', to, () => rename(from, to)),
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
  const before = live.get(dirs)?.close().catch(() => {});
  const opened = new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, now: () => clock.now, io: options.io,
    sameDevice: options.device === 'default' ? undefined : sameInode, uptime: anyClock, log: (event, detail) => { options.logs?.push({ event, detail }); } });
  live.set(dirs, opened);
  if (before) {
    for (const name of ['put', 'read', 'held', 'forget', 'purgeExpired'] as const) {
      const run = (opened[name] as (...args: unknown[]) => Promise<unknown>).bind(opened);
      Object.defineProperty(opened, name, { value: (...args: unknown[]) => before.then(() => run(...args)) });
    }
  }
  return opened;
}
const rejects = (promise: Promise<unknown>, expected: Record<string, unknown>) => assert.rejects(promise, (error: unknown) => {
  assert.ok(error instanceof FrontRawError, String(error));
  for (const [key, value] of Object.entries(expected)) assert.equal((error as unknown as Record<string, unknown>)[key], value, key);
  return true;
});
// 시험 안의 기다림은 모두 시한을 둔다.
const within = <T>(promise: Promise<T>, ms = 5_000): Promise<T> => Promise.race([promise, new Promise<never>((_resolve, reject) => {
  setTimeout(() => reject(new Error(`timeout ${ms}ms`)), ms).unref();
})]);
const gate = () => {
  let open = () => {};
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open: () => open() };
};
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
    // 경로 대조(lstat)와 관리 파일(하한·짝·기준점)은 따로 본다.
    const main = ops.filter(op => !op.startsWith('lstat:') && !/:(clock|pair|anchor)$/.test(op));
    // 첫 연산은 먼저 두 폴더 잠금 핸들을 연다.
    assert.deepEqual(main, ['open:primary:dir', 'open:copy:dir', 'open:primary:dir', 'open:primary:marker', 'open:copy:dir', 'open:copy:marker',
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
      // 하한 파일을 먼저 만들고 내구성을 확인해 둔다(하한의 디렉터리 fsync가 고장 지점을 가로채지 않게). 같은 인스턴스로 이어 쓴다.
      const ops: string[] = [];
      let armed = false;
      let failed = false;
      const io = tracing(dirs, ops, op => { if (armed && op === point && !failed) { failed = true; return code; } return undefined; });
      const raw = store(dirs, { io });
      await raw.purgeExpired(T0);
      armed = true;
      ops.length = 0;
      await rejects(raw.put(BYTES, T0), { reason, stage, dir: point.split(':')[1], discarded: true });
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

test('남아 있는지 보기를 그만두면: 기다리던 뒤의 쓰기가 이어지지만, 하한을 쓰는 중이면 그것을 마친 뒤에만 줄을 놓는다', { timeout: 30_000 }, async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    const ops: string[] = [];
    const logs: unknown[] = [];
    const io = tracing(dirs, ops);
    // 시험이 멈춰 세우는 자리. reached는 그 자리에 닿은 때다.
    const hold: { at?: 'floor' | 'look'; reached: ReturnType<typeof gate>; go: ReturnType<typeof gate> } = { reached: gate(), go: gate() };
    try {
      const pause = async (at: 'floor' | 'look') => { if (hold.at === at) { hold.reached.open(); await hold.go.promise; } };
      let target = '';
      const raw = store(dirs, { clock, logs, io: { ...io,
        rename: async (from, to) => { if (to === join(dirs.dir, FRONT_RAW_CLOCK_FILE)) await pause('floor'); return io.rename(from, to); },
        lstat: async path => { if (path === join(dirs.dir, target)) await pause('look'); return io.lstat(path); } } });
      const a = await raw.put(BYTES, T0);
      target = a.ref.slice(10);
      const aborted = (promise: Promise<unknown>) => assert.rejects(promise, { name: 'AbortError' });

      // 차례가 왔을 때 이미 늦었다.
      ops.length = 0;
      await aborted(raw.held(a.ref, a.expiresAt, AbortSignal.abort()));
      assert.equal(ops.length, 0, ops.join());

      // 하한을 쓰는 중.
      clock.now += 1_000;
      hold.at = 'floor';
      const first = new AbortController();
      const writing = aborted(raw.held(a.ref, a.expiresAt, first.signal));
      await within(hold.reached.promise);
      ops.length = 0;
      first.abort();
      const after = raw.put(BYTES, T0);
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(ops.length, 0, ops.join());
      hold.go.open();
      await within(writing);
      assert.ok((await within(after)).ref);
      // 두 하한을 마저 올렸고, 원문은 보지 않은 채 쓰기로 넘어갔다.
      assert.ok(ops.indexOf('rename:copy:clock') >= 0 && ops.indexOf('rename:copy:clock') < ops.indexOf('create:primary:tmp'));
      assert.equal(ops.slice(0, ops.indexOf('create:primary:tmp')).includes('lstat:primary:file'), false);
      assert.deepEqual([await floorOf(dirs.dir), await floorOf(dirs.copyDir)], [clock.now, clock.now]);

      // 원문의 상태를 보는 중. 풀지 않은 채 쓰기와 정리가 끝난다.
      Object.assign(hold, { at: 'look', reached: gate(), go: gate() });
      const second = new AbortController();
      const looking = aborted(raw.held(a.ref, a.expiresAt, second.signal));
      await within(hold.reached.promise);
      second.abort();
      await within(looking);
      assert.ok((await within(raw.put(BYTES, T0))).ref);
      assert.equal((await within(raw.purgeExpired())).complete, true);
      hold.go.open();
      hold.at = undefined;
      assert.equal(await within(raw.held(a.ref, a.expiresAt, new AbortController().signal)), true);
      assert.deepEqual(logs, []);
    } finally {
      // 단언이 실패해도 멈춰 세운 자리를 푼다. 풀지 않으면 withDirs의 닫기가 끝나지 않는다.
      hold.at = undefined;
      hold.go.open();
    }
  });
});

test('남아 있는지 보기: 원문 파일을 열지 않고, 만료·잊기·시계 후퇴·바뀐 파일은 읽기와 같이 가른다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    const ops: string[] = [];
    const raw = store(dirs, { clock, io: tracing(dirs, ops) });
    const [a, b, c] = [await raw.put(BYTES, T0), await raw.put(BYTES, T0), await raw.put(BYTES, T0)];
    ops.length = 0;
    assert.equal(await raw.held(a.ref, a.expiresAt), true);
    assert.ok(ops.includes('lstat:primary:file'));
    assert.equal(ops.includes('open:primary:file'), false);
    assert.equal(await raw.forget(a.ref), true);
    assert.equal(await raw.held(a.ref, a.expiresAt), false);
    await chmod(join(dirs.dir, c.ref.slice(10)), 0o644);
    await rejects(raw.held(c.ref, c.expiresAt), { reason: 'permissions_too_open' });
    await rejects(raw.held('front-raw/not-a-uuid', b.expiresAt), { reason: 'invalid_ref' });
    // 받은 때보다 이른 시계.
    await rejects(raw.held(b.ref, b.expiresAt + 1), { reason: 'clock_regressed' });
    clock.now = b.expiresAt;
    assert.equal(await raw.held(b.ref, b.expiresAt), false);
    assert.deepEqual([await floorOf(dirs.dir), await floorOf(dirs.copyDir)], [b.expiresAt, b.expiresAt]);
    clock.now = b.expiresAt - 1;
    await rejects(store(dirs, { clock }).held(b.ref, b.expiresAt), { reason: 'clock_regressed' });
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
    // 넘긴 시각(at)은 가림을 앞당기기만 하고 믿은 시각으로 남지 않는다. 실제 시계가 믿은 시각보다 이르면 닫는다.
    assert.ok(await raw.read(items[3]!.ref, clock.now + 1000));
    assert.ok(await raw.read(items[3]!.ref, clock.now + 999));
    clock.now -= 1;
    await rejects(raw.read(items[3]!.ref), { reason: 'clock_regressed' });
    await rejects(raw.read(items[3]!.ref, clock.now + 1000), { reason: 'clock_regressed' });
    clock.now += 1;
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

test('정리: 머리의 기한으로만 지우고 짝 없는 사본·진행 중 임시 파일은 남기며, 묵은 임시 파일은 나이 문턱 뒤 지운다', async () => {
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
    await aged(join(dirs.dir, 'keep.txt'), 'x', 30 * 24 * HOUR);
    // 머리가 깨진 임시 파일은 아직 1시간이 안 됐다.
    assert.deepEqual(await raw.purgeExpired(at - 1), { purged: 0, overdue: 0, unreadable: 0, complete: true });
    // a 두 파일, 묵은 임시 파일.
    assert.deepEqual(await raw.purgeExpired(at), { purged: 3, overdue: 0, unreadable: 0, complete: true });
    // 원문을 내주는 읽기는 실제 시계가 정리가 남긴 하한(at)에 닿은 뒤에만 연다.
    await rejects(raw.read(b.ref, at), { reason: 'clock_regressed' });
    clock.now = at;
    assert.equal(await raw.read(a.ref), null);
    assert.ok(await raw.read(b.ref));
    assert.deepEqual(await contents(dirs.dir), [b.ref.slice(10), 'keep.txt'].sort());
    assert.ok((await contents(dirs.copyDir)).includes(c.ref.slice(10)));
    assert.ok((await contents(dirs.copyDir)).includes(`.${freshId}.tmp`));
    let metrics = raw.metrics();
    assert.match(metrics, /homelab_bot_front_raw_purged_total 3\n/);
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

// 아래는 경계마다의 시험이다.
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

test('시각 하한: 만료를 본 뒤 재시작한 인스턴스의 시계가 되감기면 읽기를 닫고, 주 하한을 잃어도 사본 하한이 막는다', async () => {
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

test('I/O 도중 만료: 파일을 연 뒤 만료되면 읽기는 null, 사본 디렉터리 fsync 뒤 만료되면 참조 없이 두 사본을 지운다', async () => {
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

test('머리 깨진 최종 파일: 기한을 모르니 남기고 세며 읽기·쓰기는 막지 않고, 수정 시각에서 최대 보관 기간의 두 배가 되면 지운다. 머리 깨진 임시 파일은 나이 문턱에 지운다', async () => {
  await withDirs(async dirs => {
    const raw = store(dirs);
    const stored = await raw.put(BYTES, T0);
    const id = stored.ref.slice(10);
    // 만료보다 한참 전, 수정 시각은 방금인 머리 없는 최종 파일.
    const at = T0 + HOUR;
    await writeFile(join(dirs.dir, id), BYTES);
    await utimes(join(dirs.dir, id), at / 1000, at / 1000);
    const youngTemp = join(dirs.copyDir, `.${randomUUID()}.tmp`);
    await writeFile(youngTemp, '{"v":1,"rece');
    await utimes(youngTemp, (at - 60_000) / 1000, (at - 60_000) / 1000);
    const kept = { purged: 0, overdue: 0, unreadable: 1, complete: false, usable: true };
    assert.deepEqual(await raw.purgeExpired(at), kept);
    assert.deepEqual(await contents(dirs.dir), [id]);
    assert.equal((await contents(dirs.copyDir)).length, 2);
    assert.match(raw.metrics(), /homelab_bot_front_raw_purge_unreadable 1\n/);
    assert.deepEqual(await raw.purgeExpired(at - 60_000 + FRONT_RAW_ORPHAN_AGE_MS), { ...kept, purged: 1 });
    assert.deepEqual(await contents(dirs.copyDir), [id]);
    // 온전한 사본은 자기 기한에 지우고, 머리를 모르는 주 파일은 끝까지 기다린다.
    assert.deepEqual(await raw.purgeExpired(at - 1 + FRONT_RAW_UNREADABLE_KEEP_MS), { ...kept, purged: 1 });
    assert.deepEqual([await contents(dirs.dir), await contents(dirs.copyDir)], [[id], []]);
    assert.deepEqual(await raw.purgeExpired(at + FRONT_RAW_UNREADABLE_KEEP_MS), { purged: 1, overdue: 0, unreadable: 0, complete: true });
    assert.deepEqual(await contents(dirs.dir), []);
  });
});

test('항목별 오류: 한 파일을 열지 못해도 같은 폴더의 다른 만료 파일을 지우고, 판정 못 한 수를 따로 알린다', async () => {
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

test('경로 교체: 확인한 폴더가 바뀌면 참조 없이 실패하고, 조상 심링크는 거절한다', async () => {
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

test('삭제 내구성: 지운 뒤 디렉터리 fsync가 실패하면 overdue로 남고, 다음 정리가 지울 것이 없어도 다시 fsync해야 purged로 센다', async () => {
  await withDirs(async dirs => {
    const ops: string[] = [];
    let fail = false;
    const raw = store(dirs, { io: tracing(dirs, ops, op => fail && op === 'sync:primary:dir' ? 'EIO' : undefined) });
    await raw.put(BYTES, T0);
    // 짝 기록도 주 디렉터리를 fsync한다. 먼저 적어 두어 장애가 삭제의 fsync에 걸리게 한다.
    await raw.purgeExpired(T0);
    fail = true;
    assert.deepEqual(await raw.purgeExpired(END), { purged: 1, overdue: 1, unreadable: 0, complete: false });
    fail = false;
    ops.length = 0;
    assert.deepEqual(await raw.purgeExpired(END + 1000), { purged: 1, overdue: 0, unreadable: 0, complete: true });
    // 지울 것이 없는 이번 훑기도 목록을 읽은 뒤 디렉터리를 fsync한다.
    assert.ok(ops.lastIndexOf('sync:primary:dir') > ops.indexOf('readdir:primary:dir'));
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

test('멈춘 쓰기: 쓰기가 한 시간 넘게 멈춰도 같은 보관소의 정리는 쓰기가 끝난 뒤에 돌아 그 임시 파일을 지우지 않고, 둘째 보관소는 열리지 않는다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    const base = tracing(dirs, []);
    let first = true;
    let raw0: FrontRawStore | undefined;
    let purging: ReturnType<FrontRawStore['purgeExpired']> | undefined;
    const io: FrontRawIo = { ...base, link: async (from, to) => {
      if (first) {
        first = false;
        await utimes(from, T0 / 1000, T0 / 1000);
        clock.now = T0 + FRONT_RAW_ORPHAN_AGE_MS + 1;
        purging = raw0!.purgeExpired();
        // 같은 폴더를 여는 둘째 보관소는 거절한다(한 프로세스 한 보관소).
        const second = new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, now: () => clock.now, sameDevice: sameInode, uptime: anyClock, log: () => {} });
        await rejects(second.read(`front-raw/${randomUUID()}`), { reason: 'in_use', dir: 'primary' });
      }
      return base.link(from, to);
    } };
    raw0 = store(dirs, { clock, io });
    const stored = await within(raw0.put(BYTES, T0));
    assert.deepEqual(await within(purging!), { purged: 0, overdue: 0, unreadable: 0, complete: true });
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

test('잊기: 새 인스턴스의 시계를 모르거나 표식 초기화보다 이르더라도 두 폴더에서 지운다', async () => {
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

test('인용 배열: 길이를 한 번 잡고 숫자 인덱스로만 검증·복사한다(자체 이터레이터·접근자 무시)', () => {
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

// 아래 시험은 한 프로세스·한 모듈 인스턴스에서 같은 폴더 쌍을 여는 보관소가 하나라는 전제 안의 동작만 본다:
// 둘째 보관소를 거절하는지와 한 보관소 안에서 지키는지. 다른 프로세스가 같은 폴더를 여는 경우(폴더 잠금)는 front-raw-purge.test.ts가 본다.
const SYSTEM: FrontRawIo = { open: (path, flags, mode) => open(path, flags, mode), link, rename, unlink, readdir: path => readdir(path),
  lstat: path => lstat(path, { bigint: true }), uid: () => process.getuid!() };
function opening(onOpen: (handle: FileHandle, path: string, flags: number) => Promise<void> | void, base: FrontRawIo = SYSTEM): FrontRawIo {
  return { ...base, open: async (path, flags, mode) => { const handle = await base.open(path, flags, mode); await onOpen(handle, path, flags); return handle; } };
}
const probe = () => `front-raw/${randomUUID()}`;
const floors = async (dirs: Dirs) => [await floorOf(dirs.dir), await floorOf(dirs.copyDir)];

test('clock-overlap: 같은 폴더의 둘째 보관소는 in_use로 거절하고, 한 보관소 안에서 겹친 두 정리는 높은 하한을 남긴다', async () => {
  await withDirs(async dirs => {
    let delayed = false;
    const raw = store(dirs, { io: opening(async (_handle, path) => {
      if (!delayed && path.endsWith('.tmp') && path.includes(FRONT_RAW_CLOCK_FILE)) { delayed = true; await new Promise(resolve => setTimeout(resolve, 20)); }
    }) });
    await raw.purgeExpired(T0);
    const second = new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, now: () => T0 + 86_400_000, sameDevice: sameInode, uptime: anyClock, log: () => {} });
    await rejects(second.read(probe()), { reason: 'in_use', dir: 'primary' });
    await rejects(second.purgeExpired(), { reason: 'in_use', stage: 'lock', dir: 'primary' });
    delayed = false;
    const [low, high] = await Promise.all([raw.purgeExpired(T0 + 1000), raw.purgeExpired(T0 + 86_400_000)]);
    assert.ok(low.complete && high.complete);
    assert.deepEqual(await floors(dirs), [T0 + 86_400_000, T0 + 86_400_000]);
    // 닫은 보관소는 더 쓰지 않고, 닫은 뒤에는 다른 보관소가 연다.
    await raw.close();
    await rejects(raw.read(probe()), { reason: 'closed' });
    assert.equal(await second.read(probe()), null);
    await second.close();
  });
});

test('clock-flush: 하한 fsync가 실패한 값은 믿지 않고, 다음 조회가 두 하한 파일을 다시 fsync한 뒤 연다', async () => {
  await withDirs(async dirs => {
    await store(dirs).purgeExpired(T0);
    let phase = 0;
    const synced: string[] = [];
    const io = opening((handle, path) => {
      if (!path.endsWith(FRONT_RAW_CLOCK_FILE)) return;
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { if (phase === 1) synced.push(path); if (phase === 0) throw errno('EIO'); return sync(); };
    });
    assert.equal((await store(dirs, { io, clock: { now: T0 + 12 } }).purgeExpired()).complete, false);
    phase = 1;
    assert.equal(await store(dirs, { io, clock: { now: T0 + 12 } }).read(probe()), null);
    assert.deepEqual([...new Set(synced)].sort(), [join(dirs.copyDir, FRONT_RAW_CLOCK_FILE), join(dirs.dir, FRONT_RAW_CLOCK_FILE)].sort());
    assert.deepEqual(await floors(dirs), [T0 + 12, T0 + 12]);
  });
});

test('clock-zero: 이미 있던 하한을 0바이트로 자르면 손상으로 읽기를 닫는다', async () => {
  await withDirs(async dirs => {
    await store(dirs).purgeExpired(T0);
    await writeFile(join(dirs.dir, FRONT_RAW_CLOCK_FILE), '');
    await rejects(store(dirs).read(probe()), { reason: 'corrupt', stage: 'clock', dir: 'primary' });
  });
});

test('clock-observed: 이미 만료된 입력을 거절해도 그 시각을 두 하한에 남긴다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    await store(dirs, { clock }).purgeExpired();
    clock.now = END;
    await rejects(store(dirs, { clock }).put(BYTES, T0), { reason: 'expired' });
    assert.deepEqual(await floors(dirs), [END, END]);
  });
});

test('put-tail: 사본 폴더 핸들을 닫는 동안 만료되면 참조 없이 두 파일을 폐기한다', async () => {
  await withDirs(async dirs => {
    const clock = { now: END - 2 };
    const raw = store(dirs, { clock, io: opening((handle, path) => {
      if (path !== dirs.copyDir) return;
      const close = handle.close.bind(handle);
      handle.close = async () => { await close(); if (clock.now === END - 1) clock.now = END; };
    }) });
    await raw.purgeExpired();
    clock.now = END - 1;
    await rejects(raw.put(BYTES, T0), { reason: 'expired_during_write', discarded: true });
    assert.deepEqual([await contents(dirs.dir), await contents(dirs.copyDir)], [[], []]);
    // 쓰기 끝에 본 만료도 두 하한에 남아, 기한이 같은 다른 원문을 되감은 시계가 다시 열지 못한다.
    assert.deepEqual(await floors(dirs), [END, END]);
  });
});

test('discard-directory: 원래 폴더를 옮겨 남은 임시 파일을 확인할 수 없으면 discarded=false', async () => {
  await withDirs(async dirs => {
    const parked = join(dirs.root, 'parked');
    const raw = store(dirs, { io: opening((handle, path) => {
      if (!path.startsWith(`${dirs.copyDir}/`) || !path.endsWith('.tmp') || path.includes(FRONT_RAW_CLOCK_FILE)) return;
      const close = handle.close.bind(handle);
      handle.close = async () => { await close(); await rename(dirs.copyDir, parked); };
    }) });
    await rejects(raw.put(BYTES, T0), { reason: 'replaced', discarded: false });
    assert.equal((await readdir(parked)).filter(name => name.endsWith('.tmp') && !name.includes(FRONT_RAW_CLOCK_FILE)).length, 1);
    assert.deepEqual(await contents(dirs.dir), []);
  });
});

test('pending-scan·pending-dir: fsync 못 한 삭제는 그 디렉터리를 fsync할 때까지 남고, 새 디렉터리의 fsync로 확정하지 않는다', async () => {
  await withDirs(async dirs => {
    let phase = 0;
    const base = opening((handle, path) => { if (path === dirs.dir && phase === 1) handle.sync = async () => { throw errno('EIO'); }; });
    const raw = store(dirs, { io: { ...base, readdir: async path => { if (phase === 2 && path === dirs.dir) throw errno('EIO'); return readdir(path); } } });
    await raw.put(BYTES, T0);
    await raw.purgeExpired(T0);
    phase = 1;
    assert.deepEqual(await raw.purgeExpired(END), { purged: 1, overdue: 1, unreadable: 0, complete: false });
    phase = 2;
    assert.deepEqual(await raw.purgeExpired(END + 1), { purged: 0, overdue: 1, unreadable: 0, complete: false });
    phase = 3;
    assert.deepEqual(await raw.purgeExpired(END + 2), { purged: 1, overdue: 0, unreadable: 0, complete: true });
  });
  await withDirs(async dirs => {
    let fail = false;
    const raw = store(dirs, { io: opening((handle, path) => { if (path === dirs.dir && fail) handle.sync = async () => { throw errno('EIO'); }; }) });
    await raw.put(BYTES, T0);
    await raw.purgeExpired(T0);
    fail = true;
    assert.deepEqual(await raw.purgeExpired(END), { purged: 1, overdue: 1, unreadable: 0, complete: false });
    // 표식까지 같은 새 디렉터리다(세대가 다르면 짝이 달라 훑기 전에 닫는다).
    const marker = await readFile(join(dirs.dir, FRONT_RAW_MARKER_FILE));
    await rename(dirs.dir, join(dirs.root, 'previous'));
    await mkdir(dirs.dir, { mode: 0o700 });
    await writeFile(join(dirs.dir, FRONT_RAW_MARKER_FILE), marker, { mode: 0o600 });
    fail = false;
    assert.deepEqual(await raw.purgeExpired(END + 1), { purged: 0, overdue: 1, unreadable: 0, complete: false });
    assert.match(raw.metrics(), /homelab_bot_front_raw_overdue 1\n/);
  });
});

test('partial-temp: 열린 빈 임시 파일이 한 시간 넘게 멈춰도 같은 보관소의 정리는 쓰기 뒤로 미뤄지고, 다른 보관소의 정리는 어느 폴더도 열지 않는다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    let raw: FrontRawStore | undefined;
    let later: ReturnType<FrontRawStore['purgeExpired']> | undefined;
    const ops: string[] = [];
    raw = store(dirs, { clock, io: opening(async (handle, path, flags) => {
      if (!path.startsWith(`${dirs.dir}/.`) || !path.endsWith('.tmp') || !(flags & constants.O_CREAT)) return;
      await handle.utimes(T0 / 1000, T0 / 1000);
      clock.now = T0 + FRONT_RAW_ORPHAN_AGE_MS + 1;
      const other = new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, now: () => clock.now, io: tracing(dirs, ops), sameDevice: sameInode, uptime: anyClock, log: () => {} });
      await within(rejects(other.purgeExpired(), { reason: 'in_use', stage: 'lock', dir: 'primary' }));
      later = raw!.purgeExpired();
    }) });
    await raw.purgeExpired();
    assert.match((await within(raw.put(BYTES, T0))).ref, FRONT_RAW_REF);
    assert.equal((await within(later!)).purged, 0);
    assert.deepEqual(ops, []);
  });
});

test('short-header: 머리를 짧게 읽어도 개행까지 다시 읽어 만료 전 정상 원문을 지우지 않는다', async () => {
  await withDirs(async dirs => {
    const stored = await store(dirs).put(BYTES, T0);
    const path = join(dirs.dir, stored.ref.slice(10));
    const raw = store(dirs, { io: opening((handle, opened) => {
      if (opened !== path) return;
      let first = true;
      const read = handle.read.bind(handle) as (buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesRead: number }>;
      (handle as unknown as { read: unknown }).read = async (buffer: Buffer, offset: number, length: number, position: number) => {
        const size = first ? 12 : length;
        first = false;
        return read(buffer, offset, size, position);
      };
    }) });
    assert.deepEqual(await raw.purgeExpired(T0 + 1), { purged: 0, overdue: 0, unreadable: 0, complete: true });
    assert.deepEqual(await contents(dirs.dir), [stored.ref.slice(10)]);
  });
});

test('same-device: 기본 장치 판정으로 같은 디스크면 잊기는 지우되 완료로 보고하지 않고, 정리는 기한이 지난 것도 지우지 않는다', async () => {
  await withDirs(async dirs => {
    const stored = await store(dirs).put(BYTES, T0);
    const raw = store(dirs, { device: 'default' });
    await rejects(raw.read(probe()), { reason: 'same_device' });
    await rejects(raw.forget(stored.ref), { reason: 'same_device' });
    assert.deepEqual([await contents(dirs.dir), await contents(dirs.copyDir)], [[], []]);
    const kept = (await store(dirs).put(BYTES, T0)).ref.slice(10);
    assert.deepEqual(await store(dirs, { device: 'default', clock: { now: END } }).purgeExpired(), { purged: 0, overdue: 0, unreadable: 0, complete: false });
    assert.deepEqual([await contents(dirs.dir), await contents(dirs.copyDir)], [[kept], [kept]]);
  });
});

test('purge-clock·purge-before-marker: 재시작 뒤 시계를 모르거나 표식보다 이르면 하한이 기한을 지났어도 지우지 않고 완료가 아니다', async () => {
  for (const now of [Number.NaN, T0 - 1]) {
    await withDirs(async dirs => {
      const clock = { now: T0 };
      const id = (await store(dirs, { clock }).put(BYTES, T0)).ref.slice(10);
      clock.now = END;
      assert.equal(await store(dirs, { clock }).read(probe()), null);
      assert.deepEqual(await store(dirs, { clock: { now } }).purgeExpired(), { purged: 0, overdue: 0, unreadable: 0, complete: false });
      assert.deepEqual([await contents(dirs.dir), await contents(dirs.copyDir)], [[id], [id]]);
      // 시계를 되찾으면 지운다.
      assert.deepEqual(await store(dirs, { clock }).purgeExpired(), { purged: 2, overdue: 0, unreadable: 0, complete: true });
    });
  }
  // 하한도 시계도 없으면 지우지 않는다.
  await withDirs(async dirs => {
    await store(dirs).put(BYTES, T0);
    assert.deepEqual(await store(dirs, { clock: { now: Number.NaN } }).purgeExpired(), { purged: 0, overdue: 0, unreadable: 0, complete: false });
  });
});

test('metadata-names: 원문이 없는 폴더에는 정리 뒤에 표식·하한·짝 기록과 주 폴더의 시계 기준점만 남는다', async () => {
  await withDirs(async dirs => {
    await store(dirs).purgeExpired();
    assert.deepEqual((await readdir(dirs.dir)).sort(), [FRONT_RAW_ANCHOR_FILE, FRONT_RAW_CLOCK_FILE, FRONT_RAW_PAIR_FILE, FRONT_RAW_MARKER_FILE].sort());
    assert.deepEqual((await readdir(dirs.copyDir)).sort(), [FRONT_RAW_CLOCK_FILE, FRONT_RAW_PAIR_FILE, FRONT_RAW_MARKER_FILE].sort());
  });
});

test('clock-end-error: 읽기 끝의 만료를 하한에 남기지 못하면 실패하고, 다음 조회가 먼저 그 시각까지 올린다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    const stored = await store(dirs, { clock }).put(BYTES, T0);
    clock.now = END - 1;
    let late = false;
    const raw = store(dirs, { clock, io: opening((handle, path) => {
      if (path === join(dirs.dir, stored.ref.slice(10))) { late = true; clock.now = END; }
      if (late && path.endsWith(`${FRONT_RAW_CLOCK_FILE}.tmp`)) handle.write = async () => { throw errno('EIO'); };
    }) });
    await rejects(raw.read(stored.ref), { reason: 'io', stage: 'clock' });
    late = false;
    // 앞 인스턴스의 close()가 남기지 못한 시각을 두 하한에 남긴 뒤 폴더를 놓는다.
    const next = store(dirs, { clock });
    assert.equal(await next.read(stored.ref), null);
    assert.deepEqual(await floors(dirs), [END, END]);
  });
  await withDirs(async dirs => {
    const clock = { now: T0 };
    let fail = false;
    const raw = store(dirs, { clock, io: opening((handle, path) => {
      if (fail && path.endsWith(`${FRONT_RAW_CLOCK_FILE}.tmp`)) handle.write = async () => { throw errno('EIO'); };
    }) });
    const stored = await raw.put(BYTES, T0);
    clock.now = END;
    fail = true;
    // 지난 입력을 본 시각을 하한에 남기지 못하면 expired가 아니라 그 저장소 오류다.
    await rejects(raw.put(BYTES, T0), { reason: 'io', stage: 'clock' });
    assert.deepEqual(await floors(dirs), [T0, T0]);
    // 하한에 못 남긴 시각보다 이른 시계로는 같은 인스턴스가 열지 않는다.
    clock.now = END - 1;
    await rejects(raw.read(stored.ref), { reason: 'clock_regressed' });
    fail = false;
    clock.now = END;
    assert.equal(await raw.read(probe()), null);
    assert.deepEqual(await floors(dirs), [END, END]);
  });
});

test('read-at: 시작 시각 인자를 넘긴 읽기도 I/O 뒤에는 시계를 다시 본다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    const stored = await store(dirs, { clock }).put(BYTES, T0);
    clock.now = END - 1;
    const raw = store(dirs, { clock, io: opening((_handle, path) => { if (path === join(dirs.dir, stored.ref.slice(10))) clock.now = END; }) });
    assert.equal(await raw.read(stored.ref, END - 1), null);
    assert.deepEqual(await floors(dirs), [END, END]);
  });
});

test('metrics-scan: 폴더 목록을 읽지 못한 정리는 지표에서 직전 성공과 구별된다', async () => {
  await withDirs(async dirs => {
    let fail = false;
    const raw = store(dirs, { io: { ...SYSTEM, readdir: async path => { if (fail && path === dirs.dir) throw errno('EIO'); return readdir(path); } } });
    await raw.purgeExpired(T0);
    const before = raw.metrics();
    assert.match(before, /homelab_bot_front_raw_purge_unscanned_dirs 0\n/);
    assert.match(before, /homelab_bot_front_raw_purge_last_complete 1\n/);
    fail = true;
    assert.equal((await raw.purgeExpired(T0 + 1)).complete, false);
    assert.match(raw.metrics(), /homelab_bot_front_raw_purge_unscanned_dirs 1\n/);
    assert.match(raw.metrics(), /homelab_bot_front_raw_purge_last_complete 0\n/);
  });
});

test('copy-ready: 주 폴더가 없으면 장치를 비교하지 못한 사본을 준비로 표시하지 않는다', async () => {
  await withDirs(async dirs => {
    await rename(dirs.dir, join(dirs.root, 'offline'));
    const raw = store(dirs, { device: 'default' });
    assert.equal((await raw.purgeExpired(T0)).complete, false);
    assert.match(raw.metrics(), /homelab_bot_front_raw_dir_ready\{dir="copy"\} 0\n/);
  });
  // 정상 쓰기로 사본이 준비였어도 읽기가 주 폴더 확인에서 멈추면 사본도 준비가 아니다.
  await withDirs(async dirs => {
    const raw = store(dirs);
    const stored = await raw.put(BYTES, T0);
    assert.match(raw.metrics(), /homelab_bot_front_raw_dir_ready\{dir="copy"\} 1\n/);
    await rename(dirs.dir, join(dirs.root, 'offline'));
    await rejects(raw.read(stored.ref), { reason: 'missing', dir: 'primary' });
    assert.match(raw.metrics(), /homelab_bot_front_raw_dir_ready\{dir="primary"\} 0\nhomelab_bot_front_raw_dir_ready\{dir="copy"\} 0\n/);
  });
});

test('damaged-size: 크기가 1~65,536 밖인 머리는 읽기와 정리 모두 깨진 것으로 본다', async () => {
  for (const size of [-1, 0, 65_537]) {
    await withDirs(async dirs => {
      const raw = store(dirs);
      const stored = await raw.put(BYTES, T0);
      const path = join(dirs.dir, stored.ref.slice(10));
      const bytes = await readFile(path);
      const newline = bytes.indexOf(10);
      const header = { ...JSON.parse(bytes.subarray(0, newline).toString('utf8')) as Record<string, unknown>, size };
      await writeFile(path, Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`), bytes.subarray(newline + 1)]));
      await rejects(raw.read(stored.ref), { reason: 'corrupt' });
      assert.deepEqual(await raw.purgeExpired(T0), { purged: 0, overdue: 0, unreadable: 1, complete: false, usable: true }, String(size));
    });
  }
});

test('default-io: 기본 시계·파일 I/O로 쓰고 읽고, 사본 폴더가 빠지면 읽기를 닫고, 돌려놓으면 잊기·정리가 완료된다', async () => {
  await withDirs(async dirs => {
    // 기본 가동 시간도 함께 본다. 방금 설치한 표식이라야 이 장비가 언제 켜졌든 지금 시계를 확인할 수 있다.
    for (const [path, role] of [[dirs.dir, 'primary'], [dirs.copyDir, 'copy']] as const) {
      await writeFile(join(path, FRONT_RAW_MARKER_FILE), markerAt(role, Math.floor(Date.now() / 1000) * 1000));
    }
    live.set(dirs, new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, sameDevice: sameInode, log: () => {} }));
    const raw = live.get(dirs)!;
    const date = Date.now();
    const stored = await raw.put(BYTES, date);
    assert.equal((await raw.read(stored.ref))?.receivedAt, date);
    await rename(dirs.copyDir, join(dirs.root, 'offline'));
    await rejects(raw.read(stored.ref), { reason: 'missing', dir: 'copy' });
    await rename(join(dirs.root, 'offline'), dirs.copyDir);
    assert.equal(await raw.forget(stored.ref), true);
    assert.deepEqual(await raw.purgeExpired(), { purged: 0, overdue: 0, unreadable: 0, complete: true });
  });
});

test('quota: 원문 디렉터리 fsync의 EDQUOT는 양쪽 역할 모두 no_space/dirsync이고 폐기를 마친다', async () => {
  for (const role of ['dir', 'copyDir'] as const) {
    await withDirs(async dirs => {
      let armed = false;
      const raw = store(dirs, { io: opening((handle, path) => {
        if (path !== dirs[role]) return;
        const sync = handle.sync.bind(handle);
        handle.sync = async () => { if (armed) { armed = false; throw errno('EDQUOT'); } return sync(); };
      }) });
      await raw.purgeExpired(T0);
      armed = true;
      await rejects(raw.put(BYTES, T0), { reason: 'no_space', stage: 'dirsync', discarded: true });
      assert.deepEqual([await contents(dirs.dir), await contents(dirs.copyDir)], [[], []]);
    });
  }
});

test('clock-name-flush: 하한을 만든 뒤 디렉터리 fsync가 실패했으면 다음 인스턴스가 두 폴더 모두 다시 fsync한다', async () => {
  await withDirs(async dirs => {
    const tries: string[][] = [[], [], []];
    let phase = 0;
    const io = opening((handle, path) => {
      if (path !== dirs.dir && path !== dirs.copyDir) return;
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { tries[phase]!.push(path === dirs.dir ? 'primary' : 'copy'); if (phase < 2) throw errno('EIO'); return sync(); };
    });
    const results: string[] = [];
    for (phase = 0; phase < 3; phase++) results.push(await store(dirs, { io }).read(probe()).then(() => 'ok', (error: FrontRawError) => error.reason));
    assert.deepEqual(results, ['io', 'io', 'ok']);
    assert.deepEqual([...new Set(tries[2])].sort(), ['copy', 'primary']);
    assert.deepEqual(await floors(dirs), [T0, T0]);
  });
});

// 아래는 쌍 점유·마지막 시계·믿지 못할 시계·만료 관측 기록·연산 줄·장치 조건의 시험이다.
const markerAt = (role: FrontRawDir, at: number) =>
  `${JSON.stringify({ format: 'homelab-bot-front-raw', version: 1, role, generation: randomUUID(), initializedAt: new Date(at).toISOString().replace('.000Z', 'Z') })}\n`;

test('쌍 점유: 첫 열기가 I/O를 기다리는 동안 둘째 보관소는 어느 폴더도 열거나 쓰지 않고 in_use이고, 앞선 보관소는 막히지 않는다', async () => {
  await withDirs(async dirs => {
    const entered = gate();
    const hold = gate();
    let pause = true;
    const first = store(dirs, { io: opening(async (_handle, path) => {
      if (pause && path === join(dirs.dir, FRONT_RAW_MARKER_FILE)) { pause = false; entered.open(); await hold.promise; }
    }) });
    const reading = first.read(probe());
    await within(entered.promise);
    const ops: string[] = [];
    const second = new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, now: () => T0, io: tracing(dirs, ops), sameDevice: sameInode, uptime: anyClock, log: () => {} });
    try { await within(rejects(second.purgeExpired(), { reason: 'in_use', stage: 'lock', dir: 'primary' })); } finally { hold.open(); }
    await rejects(second.read(probe()), { reason: 'in_use', dir: 'primary' });
    assert.deepEqual(ops, []);
    assert.equal(await within(reading), null);
    assert.equal(await first.read(probe()), null);
    for (const path of [dirs.dir, dirs.copyDir]) assert.deepEqual((await readdir(path)).sort(), [FRONT_RAW_CLOCK_FILE, FRONT_RAW_MARKER_FILE]);
  });
});

test('마지막 시계: 마지막 I/O 뒤 시계가 믿은 시각보다 뒤로 가면 읽기는 원문 대신 clock_regressed, 쓰기는 참조 없이 폐기한다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    let rawPath = '';
    const raw = store(dirs, { clock, io: opening((_handle, path) => { if (path === rawPath) clock.now = T0 - 1; }) });
    const stored = await raw.put(BYTES, T0);
    clock.now = T0 + 100;
    rawPath = join(dirs.dir, stored.ref.slice(10));
    await rejects(raw.read(stored.ref), { reason: 'clock_regressed' });
  });
  await withDirs(async dirs => {
    const clock = { now: T0 + 100 };
    let armed = false;
    const raw = store(dirs, { clock, io: opening((handle, path) => {
      if (path !== dirs.copyDir) return;
      const close = handle.close.bind(handle);
      handle.close = async () => { await close(); if (armed) clock.now = T0 + 50; };
    }) });
    await raw.purgeExpired();
    armed = true;
    await rejects(raw.put(BYTES, T0), { reason: 'clock_regressed', discarded: true });
    assert.deepEqual([await contents(dirs.dir), await contents(dirs.copyDir)], [[], []]);
  });
});

test('믿지 못할 시계: 표식을 다시 만든 뒤 표식보다 이른 시계로는 하한을 올리지 않고, 하한이 아직 이르면 만료 정각의 원문도 지우지 않는다', async () => {
  await withDirs(async dirs => {
    const stored = await store(dirs).put(BYTES, T0);
    const id = stored.ref.slice(10);
    for (const [path, role] of [[dirs.dir, 'primary'], [dirs.copyDir, 'copy']] as const) await writeFile(join(path, FRONT_RAW_MARKER_FILE), markerAt(role, END + 60_000));
    assert.deepEqual(await store(dirs, { clock: { now: END } }).purgeExpired(), { purged: 0, overdue: 0, unreadable: 0, complete: false });
    assert.deepEqual(await floors(dirs), [T0, T0]);
    assert.deepEqual([await contents(dirs.dir), await contents(dirs.copyDir)], [[id], [id]]);
    // 지난 입력을 거절할 때도 표식보다 이른 시계는 하한에 남기지 않고, 판정 근거를 확인하지 못했으니 expired가 아니라 clock_regressed다.
    await rejects(store(dirs, { clock: { now: END } }).put(BYTES, T0), { reason: 'clock_regressed' });
    assert.deepEqual(await floors(dirs), [T0, T0]);
  });
});

test('만료 관측 따로 남기기: 읽기 끝의 만료에서 주 하한 rename이 실패해도 사본 하한에 남겨, 닫고 되감은 재열기가 원문을 내지 않는다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    let rawPath = '';
    let armed = false;
    let copyRenames = 0;
    const io: FrontRawIo = { ...opening((_handle, path) => { if (armed && path === rawPath) clock.now = END; }), rename: async (from, to) => {
      if (armed && clock.now === END) {
        if (to === join(dirs.dir, FRONT_RAW_CLOCK_FILE)) throw errno('EIO');
        copyRenames++;
      }
      return rename(from, to);
    } };
    const raw = store(dirs, { clock, io });
    const stored = await raw.put(BYTES, T0);
    rawPath = join(dirs.dir, stored.ref.slice(10));
    clock.now = END - 1;
    armed = true;
    await rejects(raw.read(stored.ref), { reason: 'io', stage: 'clock', dir: 'primary' });
    assert.equal(copyRenames, 1);
    assert.deepEqual(await floors(dirs), [END - 1, END]);
    await raw.close();
    clock.now = END - 1;
    await rejects(store(dirs, { clock }).read(stored.ref), { reason: 'clock_regressed' });
  });
});

test('만료 관측 닫기: 어느 하한에도 남기지 못한 시각이 있으면 close()가 다시 남겨 보고, 못 남기면 실패하며 같은 경로의 다음 보관소가 그 시각을 이어받는다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    let fail = false;
    const raw = store(dirs, { clock, io: opening((handle, path) => {
      if (fail && path.endsWith(`${FRONT_RAW_CLOCK_FILE}.tmp`)) handle.write = async () => { throw errno('EIO'); };
    }) });
    const stored = await raw.put(BYTES, T0);
    clock.now = END;
    fail = true;
    await rejects(raw.put(BYTES, T0), { reason: 'io', stage: 'clock' });
    await rejects(raw.close(), { reason: 'io', stage: 'clock' });
    assert.deepEqual(await floors(dirs), [T0, T0]);
    clock.now = END - 1;
    const next = store(dirs, { clock });
    await rejects(next.read(stored.ref), { reason: 'clock_regressed' });
    clock.now = END;
    assert.equal(await next.read(stored.ref), null);
    assert.deepEqual(await floors(dirs), [END, END]);
  });
  // 다시 남기기에 성공하면 close()도 성공한다.
  await withDirs(async dirs => {
    const clock = { now: T0 };
    let fail = false;
    const raw = store(dirs, { clock, io: opening((handle, path) => {
      if (fail && path.endsWith(`${FRONT_RAW_CLOCK_FILE}.tmp`)) handle.write = async () => { throw errno('EIO'); };
    }) });
    await raw.put(BYTES, T0);
    clock.now = END;
    fail = true;
    await rejects(raw.put(BYTES, T0), { reason: 'io', stage: 'clock' });
    fail = false;
    await raw.close();
    assert.deepEqual(await floors(dirs), [END, END]);
  });
});

test('연산 줄: 먼저 시작한 낮은 시각의 정리가 멈춰 있어도 만료 정각의 정리는 그 뒤에 돌아, 마지막 결과와 지표가 남은 원문을 덮지 않는다', async () => {
  await withDirs(async dirs => {
    const entered = gate();
    const hold = gate();
    let pause = false;
    let failUnlink = false;
    const raw = store(dirs, { io: { ...SYSTEM,
      readdir: async path => { if (pause && path === dirs.dir) { pause = false; entered.open(); await hold.promise; } return readdir(path); },
      unlink: async path => { if (failUnlink && !path.endsWith('.tmp')) throw errno('EIO'); return unlink(path); } } });
    const stored = await raw.put(BYTES, T0);
    pause = true;
    failUnlink = true;
    const low = raw.purgeExpired(T0 + 1000);
    let results: Awaited<ReturnType<FrontRawStore['purgeExpired']>>[];
    try {
      await within(entered.promise);
      const high = raw.purgeExpired(END);
      hold.open();
      results = await within(Promise.all([low, high]));
    } finally { hold.open(); }
    assert.deepEqual(results, [{ purged: 0, overdue: 0, unreadable: 0, complete: true }, { purged: 0, overdue: 2, unreadable: 0, complete: false }]);
    assert.match(raw.metrics(), /homelab_bot_front_raw_overdue 2\n/);
    assert.match(raw.metrics(), /homelab_bot_front_raw_purge_last_complete 0\n/);
    assert.ok((await readdir(dirs.dir)).includes(stored.ref.slice(10)));
    failUnlink = false;
  });
});

test('멎은 잊기: 지우기가 디스크에서 오류 없이 멎으면 뒤에 온 정리도 끝나지 않아, 정리를 마친 때의 지표가 멈춘 채 남는다', { timeout: 30_000 }, async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    const entered = gate();
    const hold = gate();
    let stuck = false;
    const raw = store(dirs, { clock, io: { ...SYSTEM,
      unlink: async path => { if (stuck && !path.endsWith('.tmp')) { entered.open(); await hold.promise; } return unlink(path); } } });
    const stored = await raw.put(BYTES, T0);
    assert.equal((await raw.purgeExpired()).complete, true);
    // 관측 스택의 경보 HomelabBotFrontRawPurgeLagging이 이 값의 나이를 본다. 남은 부탁의 수는 이때 내지 않으므로 그 경보만 운다.
    const finished = () => Number(/^homelab_bot_front_raw_purge_last_success_seconds (\d+)$/m.exec(raw.metrics())?.[1]);
    const before = finished();
    assert.equal(before, Math.floor(T0 / 1000));

    clock.now += 60 * 60_000;
    stuck = true;
    const forgetting = raw.forget(stored.ref);
    let done = false;
    let purging: Promise<unknown> | undefined;
    try {
      await within(entered.promise);
      purging = raw.purgeExpired().finally(() => { done = true; });
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.equal(done, false);
      assert.equal(finished(), before);
    } finally { hold.open(); }
    assert.equal(await within(forgetting), true);
    await within(purging);
    assert.equal(finished(), before + 60 * 60);
  });
});

test('같은 장치의 만료 입력: 정상 입력처럼 거절 경로에서도 하한 파일을 만들지 않는다', async () => {
  await withDirs(async dirs => {
    const raw = store(dirs, { clock: { now: END }, device: 'default' });
    await rejects(raw.put(BYTES, END - 1), { reason: 'same_device' });
    await rejects(raw.put(BYTES, T0), { reason: 'same_device' });
    for (const path of [dirs.dir, dirs.copyDir]) assert.deepEqual(await readdir(path), [FRONT_RAW_MARKER_FILE]);
  });
});

test('생성 뒤 폴더 교체: 임시 파일을 만든 직후 폴더가 바뀌면 그 이름이 어느 폴더에 생겼는지 보증하지 못해 discarded=false', async () => {
  await withDirs(async dirs => {
    const parked = join(dirs.root, 'parked');
    let moved = false;
    const raw = store(dirs, { io: opening(async (_handle, path, flags) => {
      if (moved || !path.startsWith(`${dirs.copyDir}/.`) || !path.endsWith('.tmp') || !(flags & constants.O_CREAT)) return;
      moved = true;
      await rename(dirs.copyDir, parked);
      await mkdir(dirs.copyDir, { mode: 0o700 });
    }) });
    await rejects(raw.put(BYTES, T0), { reason: 'replaced', dir: 'copy', discarded: false });
    assert.equal((await readdir(parked)).filter(name => name.startsWith('.') && name.endsWith('.tmp')).length, 1);
    assert.deepEqual(await contents(dirs.dir), []);
  });
});

test('미확인 만료 관측: 두 표식을 잠깐 못 읽는 동안의 지난 입력은 expired가 아니라 저장소 오류이고, 관측은 남아 close()가 두 하한에 남긴다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    let unavailable = false;
    const raw = store(dirs, { clock, io: { ...SYSTEM, open: async (path, flags, mode) => {
      if (unavailable && path.endsWith(`/${FRONT_RAW_MARKER_FILE}`)) throw errno('EIO');
      return open(path, flags, mode);
    } } });
    const stored = await raw.put(BYTES, T0);
    clock.now = END;
    unavailable = true;
    await rejects(raw.put(BYTES, T0), { reason: 'io', stage: 'verify', dir: 'primary' });
    assert.deepEqual(await floors(dirs), [T0, T0]);
    // 남기지 못한 관측보다 이른 시계로는 같은 보관소도 열지 않는다.
    clock.now = END - 1;
    await rejects(raw.read(stored.ref), { reason: 'clock_regressed' });
    unavailable = false;
    clock.now = END;
    await raw.close();
    assert.deepEqual(await floors(dirs), [END, END]);
    clock.now = END - 1;
    await rejects(store(dirs, { clock }).read(stored.ref), { reason: 'clock_regressed' });
  });
});

test('내구 하한으로만 지우기: 만료 관측을 두 하한에 남기지 못한 뒤 시계를 모르면, 메모리의 시각으로 원문을 지우지 않는다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    let failFloor = false;
    const raw = store(dirs, { clock, io: { ...SYSTEM, rename: async (from, to) => {
      if (failFloor && to.endsWith(`/${FRONT_RAW_CLOCK_FILE}`)) throw errno('EIO');
      return rename(from, to);
    } } });
    const stored = await raw.put(BYTES, T0);
    clock.now = END;
    failFloor = true;
    await rejects(raw.put(BYTES, T0), { reason: 'io', stage: 'clock' });
    clock.now = Number.NaN;
    assert.deepEqual(await raw.purgeExpired(), { purged: 0, overdue: 0, unreadable: 0, complete: false });
    assert.deepEqual(await floors(dirs), [T0, T0]);
    const id = stored.ref.slice(10);
    assert.deepEqual([(await contents(dirs.dir)).includes(id), (await contents(dirs.copyDir)).includes(id)], [true, true]);
    // 시계를 되찾고 하한에 남긴 뒤에는 그 하한으로 지운다.
    failFloor = false;
    clock.now = END;
    assert.deepEqual(await raw.purgeExpired(), { purged: 2, overdue: 0, unreadable: 0, complete: true });
    assert.deepEqual(await floors(dirs), [END, END]);
  });
});

test('시작 표본: 일반 읽기는 처음 본 실제 시계로 판정하고, 넘긴 시각이 있어도 실제 시계가 받은 때·하한보다 이르면 닫는다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    const samples: number[] = [];
    const raw = new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, now: () => samples.length ? samples.shift()! : clock.now, sameDevice: sameInode, uptime: anyClock, log: () => {} });
    live.set(dirs, raw);
    const stored = await raw.put(BYTES, T0);
    clock.now = END - 1;
    // 첫 표본(END)이 기한이라 가리고 하한에 남긴다. 끝 표본이 그보다 이르면 되감긴 것이다.
    samples.push(END, END - 1, END - 1);
    await rejects(raw.read(stored.ref), { reason: 'clock_regressed' });
    assert.deepEqual(await floors(dirs), [END, END]);
  });
  await withDirs(async dirs => {
    const clock = { now: T0 + 100 };
    const raw = store(dirs, { clock });
    const stored = await raw.put(BYTES, T0 + 100);
    const at = clock.now;
    clock.now -= 1;
    await rejects(raw.read(stored.ref, at), { reason: 'clock_regressed' });
    await rejects(raw.read(stored.ref), { reason: 'clock_regressed' });
  });
});

test('넘긴 시각은 하한이 아니다: 실제 시계보다 늦은 at로 읽어도 하한에 남기지 않고, 그 뒤 정리도 at로 지우지 않는다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    const raw = store(dirs, { clock });
    const stored = await raw.put(BYTES, T0);
    assert.equal(await raw.read(stored.ref, END), null);
    assert.deepEqual(await floors(dirs), [T0, T0]);
    assert.ok(await raw.read(stored.ref));
    assert.deepEqual(await raw.purgeExpired(), { purged: 0, overdue: 0, unreadable: 0, complete: true });
    assert.deepEqual(await contents(dirs.dir), [stored.ref.slice(10)]);
  });
});

test('장치 비교 불가: 실제 같은 장치에서 사본 표식을 못 읽는 동안의 지난 입력은 저장소 오류이고 어느 폴더에도 하한을 만들지 않는다', async () => {
  await withDirs(async dirs => {
    let unavailable = false;
    const raw = store(dirs, { clock: { now: END }, device: 'default', io: { ...SYSTEM, open: async (path, flags, mode) => {
      if (unavailable && path === join(dirs.copyDir, FRONT_RAW_MARKER_FILE)) throw errno('EIO');
      return open(path, flags, mode);
    } } });
    await rejects(raw.put(BYTES, END), { reason: 'same_device' });
    unavailable = true;
    await rejects(raw.put(BYTES, T0), { reason: 'io', dir: 'copy' });
    for (const path of [dirs.dir, dirs.copyDir]) assert.deepEqual(await readdir(path), [FRONT_RAW_MARKER_FILE]);
    // 정리도 비교하지 못한 쌍·같은 장치 쌍에는 하한을 쓰지 않는다.
    assert.equal((await raw.purgeExpired()).complete, false);
    unavailable = false;
    assert.equal((await raw.purgeExpired()).complete, false);
    for (const path of [dirs.dir, dirs.copyDir]) assert.deepEqual(await readdir(path), [FRONT_RAW_MARKER_FILE]);
  });
});

test('부른 때의 입력: 호출자가 같은 버퍼를 다시 써도 앞선 요청은 부른 때의 바이트를 저장한다', async () => {
  await withDirs(async dirs => {
    const raw = store(dirs);
    const input = Buffer.from('first');
    const first = raw.put(input, T0);
    input.write('later');
    const second = raw.put(input, T0);
    const [a, b] = await Promise.all([first, second]);
    assert.equal((await raw.read(a.ref))?.bytes.toString(), 'first');
    assert.equal((await raw.read(b.ref))?.bytes.toString(), 'later');
    assert.notEqual(a.digest, b.digest);
  });
});

test('고정한 경로: 호출자가 생성 뒤 설정 객체를 고쳐도 close()는 처음 잡은 두 경로를 놓는다', async () => {
  await withDirs(async dirs => {
    const options = { dir: dirs.dir, copyDir: dirs.copyDir, now: () => T0, sameDevice: sameInode, uptime: anyClock, log: () => {} };
    const raw = new FrontRawStore(options);
    assert.equal(await raw.read(probe()), null);
    options.copyDir = join(dirs.root, 'another-copy');
    options.dir = join(dirs.root, 'another-primary');
    await raw.close();
    const next = new FrontRawStore({ dir: dirs.dir, copyDir: dirs.copyDir, now: () => T0, sameDevice: sameInode, uptime: anyClock, log: () => {} });
    live.set(dirs, next);
    assert.equal(await next.read(probe()), null);
  });
});

test('내구성 기억: 하한을 여러 번 올려도 폴더마다 지금 하한 파일 하나만 기억한다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    const raw = store(dirs, { clock });
    for (let i = 0; i < 16; i++) {
      clock.now = T0 + i;
      await raw.read(probe());
    }
    const durable = Reflect.get(raw, 'durable') as Record<string, { value: number }>;
    assert.deepEqual(Object.keys(durable).sort(), ['copy', 'primary']);
    assert.deepEqual([durable.primary!.value, durable.copy!.value], [T0 + 15, T0 + 15]);
  });
});

test('잊기 오류 뒤 기록: 지우기가 한 번 실패해도 같은 잊기가 두 하한에 남은 시각을 따로 남기고 첫 오류를 돌려준다', async () => {
  await withDirs(async dirs => {
    let tick = T0;
    let armed = false;
    let failed = false;
    let renames = 0;
    const raw = store(dirs, { clock: { get now() { return tick++; } } as { now: number }, io: { ...SYSTEM,
      rename: async (from, to) => { if (armed) renames++; return rename(from, to); },
      unlink: async path => {
        if (armed && !failed) { failed = true; throw errno('EIO'); }
        return unlink(path);
      } } });
    assert.equal(await raw.read(probe()), null);
    assert.deepEqual(await floors(dirs), [T0, T0]);
    armed = true;
    await rejects(raw.forget(probe()), { reason: 'io', stage: 'unlink', dir: 'primary' });
    assert.equal(renames, 2);
    assert.deepEqual(await floors(dirs), [T0 + 1, T0 + 1]);
  });
});

test('두 하한 사이의 시계: 늦은 하한보다 이른 시계는 지난 입력·일반 읽기 모두 clock_regressed이고, 거절한 표본은 닫기에서도 쓰지 않는다', async () => {
  const floorText = (seenAt: number) => `${JSON.stringify({ format: 'homelab-bot-front-raw-clock', version: 1, seenAt: String(seenAt).padStart(16, '0') })}\n`;
  for (const run of [(raw: FrontRawStore) => raw.put(BYTES, T0 + 10 - 168 * HOUR), (raw: FrontRawStore) => raw.read(probe())]) {
    await withDirs(async dirs => {
      await writeFile(join(dirs.dir, FRONT_RAW_CLOCK_FILE), floorText(T0), { mode: 0o600 });
      await writeFile(join(dirs.copyDir, FRONT_RAW_CLOCK_FILE), floorText(T0 + 20), { mode: 0o600 });
      const raw = store(dirs, { clock: { now: T0 + 10 } });
      await rejects(run(raw), { reason: 'clock_regressed' });
      assert.deepEqual(await floors(dirs), [T0, T0 + 20]);
      assert.equal(await raw.close(), undefined);
      assert.deepEqual(await floors(dirs), [T0, T0 + 20]);
    });
  }
});

test('한쪽 하한 읽기 오류: 주 하한 열기가 한 번 실패해도 읽은 사본 하한에는 관측을 남긴다(지난 입력은 원래 오류, 닫기는 성공)', async () => {
  const floorText = (seenAt: number) => `${JSON.stringify({ format: 'homelab-bot-front-raw-clock', version: 1, seenAt: String(seenAt).padStart(16, '0') })}\n`;
  const failingPrimaryFloor = (dirs: Dirs, state: { armed: boolean; faults: number }): FrontRawIo => ({ ...SYSTEM,
    open: async (path, flags, mode) => {
      if (state.armed && !state.faults && path === join(dirs.dir, FRONT_RAW_CLOCK_FILE)) { state.faults++; throw errno('EIO'); }
      return open(path, flags, mode);
    } });
  await withDirs(async dirs => {
    await writeFile(join(dirs.dir, FRONT_RAW_CLOCK_FILE), floorText(T0), { mode: 0o600 });
    await writeFile(join(dirs.copyDir, FRONT_RAW_CLOCK_FILE), floorText(T0), { mode: 0o600 });
    const state = { armed: true, faults: 0 };
    const raw = store(dirs, { clock: { now: T0 + 10 }, io: failingPrimaryFloor(dirs, state) });
    await rejects(raw.put(BYTES, T0 + 10 - 168 * HOUR), { reason: 'io', stage: 'clock', dir: 'primary' });
    assert.equal(state.faults, 1);
    assert.deepEqual(await floors(dirs), [T0, T0 + 10]);
    assert.equal(await raw.close(), undefined);
    assert.deepEqual(await floors(dirs), [T0 + 10, T0 + 10]);
  });
  await withDirs(async dirs => {
    let tick = T0;
    const state = { armed: false, faults: 0 };
    const raw = store(dirs, { clock: { get now() { return tick++; } } as { now: number }, io: failingPrimaryFloor(dirs, state) });
    assert.equal(await raw.read(probe()), null);
    assert.deepEqual(await floors(dirs), [T0, T0]);
    state.armed = true;
    assert.equal(await raw.close(), undefined);
    assert.equal(state.faults, 1);
    assert.deepEqual(await floors(dirs), [T0, T0 + 1]);
  });
});

test('확인한 늦은 하한: 사본 하한을 확인한 인스턴스는 다음 읽기에서 사본 하한을 읽지 못해도 그보다 이른 시계를 주 하한에 쓰지 않는다', async () => {
  const floorText = (seenAt: number) => `${JSON.stringify({ format: 'homelab-bot-front-raw-clock', version: 1, seenAt: String(seenAt).padStart(16, '0') })}\n`;
  await withDirs(async dirs => {
    await writeFile(join(dirs.dir, FRONT_RAW_CLOCK_FILE), floorText(T0), { mode: 0o600 });
    await writeFile(join(dirs.copyDir, FRONT_RAW_CLOCK_FILE), floorText(T0 + 20), { mode: 0o600 });
    let armed = false;
    let faults = 0;
    const raw = store(dirs, { clock: { now: T0 + 10 }, io: { ...SYSTEM,
      open: async (path, flags, mode) => {
        if (armed && !faults && path === join(dirs.copyDir, FRONT_RAW_CLOCK_FILE)) { faults++; throw errno('EIO'); }
        return open(path, flags, mode);
      } } });
    await rejects(raw.read(probe()), { reason: 'clock_regressed' });
    assert.deepEqual(await floors(dirs), [T0, T0 + 20]);
    armed = true;
    await rejects(raw.read(probe()), { reason: 'clock_regressed' });
    assert.equal(faults, 1);
    assert.deepEqual(await floors(dirs), [T0, T0 + 20]);
    assert.equal(await raw.close(), undefined);
    assert.deepEqual(await floors(dirs), [T0, T0 + 20]);
  });
});

test('먼저 얻은 가림 시각: 호출자가 부르기 전에 얻은 at이 실제 시계보다 조금 일러도 가림으로만 쓰고, 앞서 본 시각보다 이르면 clock_regressed다', async () => {
  await withDirs(async dirs => {
    const clock = { now: T0 };
    const raw = store(dirs, { clock });
    const stored = await raw.put(BYTES, T0);
    clock.now = T0 + 11;
    assert.equal((await raw.read(stored.ref, T0 + 10))?.digest, stored.digest);
    assert.equal(await raw.read(stored.ref, END), null);
    await rejects(raw.read(stored.ref, T0 + 10), { reason: 'clock_regressed' });
    assert.deepEqual(await floors(dirs), [T0 + 11, T0 + 11]);
  });
});

test('쓰기 실패의 폐기: 부모 조회가 한 번 실패해도 방금 만든 빈 임시 파일을 지우고, 다시 연 폴더 핸들의 닫기 오류는 폐기 미확인이다', async () => {
  await withDirs(async dirs => {
    let armed = false;
    const raw = store(dirs, { io: { ...SYSTEM,
      open: async (path, flags, mode) => {
        if (flags & constants.O_CREAT && path.startsWith(`${dirs.dir}/.`) && path.endsWith('.tmp')) armed = true;
        return open(path, flags, mode);
      },
      lstat: async path => {
        if (armed && path === dirs.dir) { armed = false; throw errno('EIO'); }
        return lstat(path, { bigint: true });
      } } });
    await rejects(raw.put(BYTES, T0), { reason: 'io', stage: 'write', dir: 'primary', discarded: true });
    assert.deepEqual(await contents(dirs.dir), []);
  });
  await withDirs(async dirs => {
    let calls = 0;
    let discarding = false;
    let failures = 0;
    const raw = store(dirs, { clock: { get now() { return ++calls === 1 ? END - 1 : END; } } as { now: number }, io: { ...SYSTEM,
      unlink: async path => {
        if (FRONT_RAW_REF.test(`front-raw/${path.split('/').pop()}`)) discarding = true;
        return unlink(path);
      },
      open: async (path, flags, mode) => {
        const handle = await open(path, flags, mode);
        if (discarding && path === dirs.dir && !failures) {
          const close = handle.close.bind(handle);
          handle.close = async () => { await close(); failures++; throw errno('EIO'); };
        }
        return handle;
      } } });
    await rejects(raw.put(BYTES, T0), { reason: 'expired_during_write', discarded: false });
    assert.equal(failures, 1);
    assert.deepEqual(await contents(dirs.dir), []);
  });
});

test('표식 핸들의 공간 부족: 표식 닫기의 EDQUOT도 no_space다', async () => {
  await withDirs(async dirs => {
    let failed = false;
    const raw = store(dirs, { io: { ...SYSTEM, open: async (path, flags, mode) => {
      const handle = await open(path, flags, mode);
      if (path === join(dirs.dir, FRONT_RAW_MARKER_FILE) && !failed) {
        const close = handle.close.bind(handle);
        handle.close = async () => { await close(); failed = true; throw errno('EDQUOT'); };
      }
      return handle;
    } } });
    await rejects(raw.put(BYTES, T0), { reason: 'no_space', stage: 'verify', dir: 'primary', code: 'EDQUOT' });
    assert.ok(failed);
  });
});

// 운영 소스의 모듈 간선. TypeScript 스캐너의 토큰으로 읽어 주석·문자열 안의 글자는 간선이 되지 않고, 지정자 앞뒤의 주석·줄바꿈도 건너뛴다.
// from·부수효과 import 뒤의 문자열, import(…)·require(…)의 첫 문자열 인자(감싼 괄호는 벗긴다)를 모은다. 스캐너는 문맥을 모르므로
// 정규식과 템플릿 리터럴은 앞 토큰으로 다시 스캔한다(토큰 흐름이 어긋나면 닫히지 않은 토큰으로 드러나 실패한다).
const ENDS_EXPRESSION = new Set<SyntaxKind>([SyntaxKind.Identifier, SyntaxKind.NumericLiteral, SyntaxKind.BigIntLiteral, SyntaxKind.StringLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral, SyntaxKind.TemplateTail, SyntaxKind.RegularExpressionLiteral, SyntaxKind.CloseParenToken,
  SyntaxKind.CloseBracketToken, SyntaxKind.CloseBraceToken, SyntaxKind.ThisKeyword, SyntaxKind.SuperKeyword, SyntaxKind.TrueKeyword,
  SyntaxKind.FalseKeyword, SyntaxKind.NullKeyword, SyntaxKind.PlusPlusToken, SyntaxKind.MinusMinusToken]);
export function moduleSpecifiers(text: string): string[] {
  const scanner = createScanner(true);
  scanner.setText(text);
  const tokens: { kind: SyntaxKind; value: string }[] = [];
  const braces: ('brace' | 'template')[] = [];
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
    const previous = tokens.at(-1)?.kind;
    if ((kind === SyntaxKind.SlashToken || kind === SyntaxKind.SlashEqualsToken) && (previous === undefined || !ENDS_EXPRESSION.has(previous))) {
      kind = scanner.reScanSlashToken();
    } else if (kind === SyntaxKind.TemplateHead || kind === SyntaxKind.OpenBraceToken) {
      braces.push(kind === SyntaxKind.TemplateHead ? 'template' : 'brace');
    } else if (kind === SyntaxKind.CloseBraceToken && braces.pop() === 'template') {
      kind = scanner.reScanTemplateToken(false);
      if (kind === SyntaxKind.TemplateMiddle) braces.push('template');
    }
    if (scanner.isUnterminated()) throw new Error(`unterminated token at ${scanner.getTokenStart()}`);
    tokens.push({ kind, value: scanner.getTokenValue() });
  }
  const literal = (token?: { kind: SyntaxKind }) => token?.kind === SyntaxKind.StringLiteral || token?.kind === SyntaxKind.NoSubstitutionTemplateLiteral;
  const found: string[] = [];
  tokens.forEach((token, i) => {
    const next = tokens[i + 1];
    const after = tokens[i + 2];
    if ((token.kind === SyntaxKind.FromKeyword || token.kind === SyntaxKind.ImportKeyword) && literal(next)) found.push(next!.value);
    else if ((token.kind === SyntaxKind.ImportKeyword || token.kind === SyntaxKind.RequireKeyword || (token.kind === SyntaxKind.Identifier && token.value === 'require')) && next?.kind === SyntaxKind.OpenParenToken) {
      let at = i + 2;
      while (tokens[at]?.kind === SyntaxKind.OpenParenToken) at++;
      if (literal(tokens[at])) found.push(tokens[at]!.value);
    }
  });
  return found;
}
const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const sources = (readdirSync(SRC, { recursive: true }) as string[]).filter(name => name.endsWith('.ts'))
  .map(name => ({ name: name.split('\\').join('/'), text: readFileSync(join(SRC, name), 'utf8') }));
const edges = sources.flatMap(source => moduleSpecifiers(source.text).filter(spec => spec.startsWith('.'))
  .map(spec => ({ from: source.name, to: posix.normalize(posix.join(posix.dirname(source.name), spec)).replace(/\.js$/, '.ts') })));
const NEW_MODULES = ['front-raw-store.ts', 'front-raw-bytes.ts', 'front-raw-config.ts', 'front-raw-purge.ts', 'front-raw-purge-main.ts'];

test('닫기 반환값: 한쪽 하한에만 남아도 close()는 성공하되 다른 쪽을 한 번 더 시도하고, 같은 장치에서 남길 수 없는 시각이 있으면 same_device로 실패한다', async () => {
  // 읽기 끝의 만료가 주 하한에만 남고 사본 하한 rename이 실패한 상태에서 닫는다.
  const halfRecorded = async (dirs: Dirs, copyHealsBeforeClose: boolean) => {
    const ops: string[] = [];
    let failCopy = false;
    const clock = { now: T0 };
    const raw = store(dirs, { clock, io: tracing(dirs, ops, op => failCopy && op === 'rename:copy:clock' ? 'EIO' : undefined) });
    const stored = await raw.put(BYTES, T0);
    clock.now = END;
    failCopy = true;
    await rejects(raw.read(stored.ref), { reason: 'io', stage: 'clock', dir: 'copy' });
    assert.deepEqual([await floorOf(dirs.dir), await floorOf(dirs.copyDir)], [END, T0]);
    failCopy = !copyHealsBeforeClose;
    ops.length = 0;
    return { raw, ops };
  };
  await withDirs(async dirs => {
    const { raw, ops } = await halfRecorded(dirs, false);
    assert.equal(await raw.close(), undefined);
    assert.ok(ops.includes('rename:copy:clock'), '사본 하한을 다시 시도한다');
    assert.deepEqual([await floorOf(dirs.dir), await floorOf(dirs.copyDir)], [END, T0]);
  });
  await withDirs(async dirs => {
    const { raw } = await halfRecorded(dirs, true);
    assert.equal(await raw.close(), undefined);
    assert.deepEqual([await floorOf(dirs.dir), await floorOf(dirs.copyDir)], [END, END]);
  });
  await withDirs(async dirs => {
    const raw = store(dirs, { clock: { now: END }, device: 'default' });
    await rejects(raw.put(BYTES, T0), { reason: 'same_device' });
    await rejects(raw.close(), { reason: 'same_device' });
    await rejects(raw.close(), { reason: 'same_device' });
    // 남기지 못한 시각은 같은 쌍의 다음 보관소가 이어받는다.
    await rejects(store(dirs, { clock: { now: END - 1 }, device: 'default' }).read(probe()), { reason: 'clock_regressed' });
    for (const path of [dirs.dir, dirs.copyDir]) assert.deepEqual(await readdir(path), [FRONT_RAW_MARKER_FILE]);
  });
});

test('정적(꺼짐 근거): 보관소 모듈 셋을 가져오는 운영 소스는 기동 설정(설정 함수), 접수대(보관소·바이트), 잊은 말을 지우는 쪽(참조의 꼴과 만료)뿐이고, 접수대는 링크를 켰을 때만 만든다', () => {
  // 읽는 꼴이 넓은지 먼저 본다.
  assert.deepEqual(moduleSpecifiers([
    "import { a } from './a.js';", 'import "./b.js";', "export * from './c.js';", 'export { d } from "./d.js";',
    "const e = await import('./e.js');", 'await import("./f.js");', 'import(`./g.js`);', "import type { H } from './sub/h.js';",
    "import {\n  i,\n} from './i.js';", 'import(variable);',
    // 지정자 앞뒤의 주석·줄바꿈, import = require.
    'void import(/* 모듈 선택 */ "./j.js");', 'import /* 부수효과 */ "./k.js";', 'export {\n  l,\n} from // 줄 주석\n  "./l.js";', "import m = require('./m.js');",
    // 주석·문자열·정규식·템플릿 안의 글자는 간선이 아니고, 그 뒤의 토큰도 어긋나지 않는다.
    "// import './x.js';", "/* import('./y.js') */", 'const s = "import(\'./z.js\')";', "const r = /['\"]/g;", 'const t = `${"{"}${a} import("./w.js")`;',
    "const q = a / b / c; import('./n.js');",
    // 인자를 감싼 괄호.
    'void import(("./o.js"));', "require((( './p.js' )));",
  ].join('\n')), ['./a.js', './b.js', './c.js', './d.js', './e.js', './f.js', './g.js', './sub/h.js', './i.js', './j.js', './k.js', './l.js', './m.js', './n.js',
    './o.js', './p.js']);
  assert.throws(() => moduleSpecifiers('const s = "닫히지 않음'), /unterminated/);
  assert.ok(edges.length > 100, String(edges.length));
  assert.ok(edges.some(edge => edge.from === 'main.ts'));
  const key = (edge: { from: string; to: string }) => `${edge.from}>${edge.to}`;
  const outside = [...new Set(edges.filter(edge => NEW_MODULES.includes(edge.to) && !NEW_MODULES.includes(edge.from)).map(key))].sort();
  assert.deepEqual(outside, ['config.ts>front-raw-config.ts', 'front-context.ts>front-raw-bytes.ts', 'front-forget-runner.ts>front-raw-store.ts', 'front-olive-desk.ts>front-raw-bytes.ts', 'front-olive-desk.ts>front-raw-store.ts', 'front-olive-desk.ts>front-raw-config.ts'].sort());
  // 새 모듈 셋 안에서 허용한 간선은 보관소 → 설정과 봇 밖 정리 작업 → 진입 모듈·보관소·설정뿐이다.
  assert.deepEqual([...new Set(edges.filter(edge => NEW_MODULES.includes(edge.to) && NEW_MODULES.includes(edge.from)).map(edge => `${edge.from} -> ${edge.to}`))].sort(), [
    'front-raw-purge-main.ts -> front-raw-purge.ts', 'front-raw-purge.ts -> front-raw-config.ts', 'front-raw-purge.ts -> front-raw-store.ts',
    'front-raw-store.ts -> front-raw-config.ts',
  ]);
  // 조각을 붙여 입력 바이트를 만드는 모듈은 접수대만 값으로 가져온다: 링크가 꺼지면 이 길로도 입력 바이트를 만들지 않는다. 앞말 모듈은 타입만 가져온다.
  assert.deepEqual([...new Set(edges.filter(edge => edge.to === 'front-context.ts').map(edge => edge.from))].sort(), ['front-history.ts', 'front-olive-desk.ts']);
  assert.match(sources.find(s => s.name === 'front-history.ts')!.text, /^import type \{[^}]+\} from '\.\/front-context\.js';$/m);
  // 접수대를 값으로 가져오는 곳은 조립(main.ts) 하나이고, 말 입구와 자동 진단과 리뷰 게시기는 타입만 가져온다.
  const deskImporters = [...new Set(edges.filter(edge => edge.to === 'front-olive-desk.ts').map(edge => edge.from))].sort();
  assert.deepEqual(deskImporters, ['alert-diagnosis.ts', 'front-intake.ts', 'front-review.ts', 'main.ts']);
  assert.match(sources.find(s => s.name === 'front-intake.ts')!.text, /^import type \{ FrontOliveDesk \} from '\.\/front-olive-desk\.js';$/m);
  assert.match(sources.find(s => s.name === 'alert-diagnosis.ts')!.text, /^import type \{ FrontOliveDesk \} from '\.\/front-olive-desk\.js';$/m);
  assert.match(sources.find(s => s.name === 'front-review.ts')!.text, /^import type \{ FrontOliveDesk \} from '\.\/front-olive-desk\.js';$/m);
  const main = sources.find(s => s.name === 'main.ts')!.text;
  assert.equal(main.match(/new FrontOliveDesk\(/g)?.length, 1);
  assert.match(main, /const desk = config\.oliveLink \? new FrontOliveDesk\(/);
  // 기동 설정은 링크 설정이 있을 때만 보관소 키를 읽는다.
  assert.match(sources.find(s => s.name === 'config.ts')!.text, /const frontRaw = oliveLink \? frontRawConfig\(env, problems\) : null;/);
  for (const name of ['main.ts', 'health.ts', 'front-intake.ts']) assert.doesNotMatch(sources.find(s => s.name === name)!.text, /front-raw-|FrontRawStore|FRONT_RAW_/, name);
  assert.doesNotMatch(sources.find(s => s.name === 'front-raw-config.ts')!.text, /from 'node:fs/);
  assert.doesNotMatch(sources.find(s => s.name === 'front-raw-bytes.ts')!.text, /^import /m);
});
