import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { constants, readdirSync, readFileSync } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FRONT_RAW_BYTES_MAX, FRONT_RAW_QUOTED_MAX, FrontRawBytesError, frontRawBytes } from '../src/front-raw-bytes.js';
import type { FrontRawMessage } from '../src/front-raw-bytes.js';
import { frontRawConfig, frontRawPathProblem } from '../src/front-raw-config.js';
import { FRONT_RAW_MARKER_FILE, FRONT_RAW_ORPHAN_AGE_MS, FRONT_RAW_REF, FrontRawError, FrontRawStore, frontRawExpiresAt, frontRawSendable } from '../src/front-raw-store.js';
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
const contents = async (path: string) => (await readdir(path)).filter(name => name !== FRONT_RAW_MARKER_FILE).sort();
const errno = (code: string) => Object.assign(new Error(code), { code });

// 실제 파일 시스템 위에 연산 기록과 장애 주입을 얹는다. 기록 꼴은 "연산:폴더:대상"이다.
function tracing(dirs: Dirs, ops: string[], fail: (op: string) => string | undefined = () => undefined, uid = process.getuid!()): FrontRawIo {
  const label = (path: string) => {
    const role = path === dirs.dir || path.startsWith(`${dirs.dir}/`) ? 'primary' : path === dirs.copyDir || path.startsWith(`${dirs.copyDir}/`) ? 'copy' : 'other';
    const name = path.split('/').pop()!;
    const kind = path === dirs.dir || path === dirs.copyDir ? 'dir' : name === FRONT_RAW_MARKER_FILE ? 'marker' : name.endsWith('.tmp') ? 'tmp' : 'file';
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
});

test('쓰기 순서: 두 폴더 표식 확인 → 주 임시 파일 배타 생성·쓰기·fsync → 최종 이름 링크 → 임시 이름 지움 → 디렉터리 fsync → 사본 같은 순서', async () => {
  await withDirs(async dirs => {
    const ops: string[] = [];
    await store(dirs, { io: tracing(dirs, ops) }).put(BYTES, T0);
    const one = (role: string) => [`create:${role}:tmp`, `write:${role}:tmp`, `sync:${role}:tmp`, `link:${role}:file`, `unlink:${role}:tmp`, `sync:${role}:dir`];
    assert.deepEqual(ops, ['open:primary:dir', 'open:primary:marker', 'open:copy:dir', 'open:copy:marker', ...one('primary'), ...one('copy')]);
  });
});

test('고장: 어느 폴더의 생성(ENOSPC·inode 고갈)·쓰기·fsync·링크·임시 지움·디렉터리 fsync가 실패해도 참조 0건이고 두 폴더가 비며, 주가 실패하면 사본은 쓰지 않는다', async () => {
  const points: [string, string, string, string][] = [];
  for (const role of ['primary', 'copy']) {
    points.push([`create:${role}:tmp`, 'ENOSPC', 'no_space', 'write'], [`write:${role}:tmp`, 'ENOSPC', 'no_space', 'write'],
      [`sync:${role}:tmp`, 'EIO', 'io', 'fsync'], [`link:${role}:file`, 'EIO', 'io', 'link'], [`unlink:${role}:tmp`, 'EIO', 'io', 'unlink'],
      [`sync:${role}:dir`, 'EIO', 'io', 'dirsync']);
  }
  for (const [point, code, reason, stage] of points) {
    await withDirs(async dirs => {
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
    assert.deepEqual(await raw.purgeExpired(frontRawExpiresAt(T0) - 1), { purged: 0, overdue: 0 });
    assert.deepEqual(await raw.purgeExpired(frontRawExpiresAt(T0)), { purged: 1, overdue: 0 });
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
      return { io: { ...io, open: (path, flags, mode) => io.open(path === dirs.copyDir ? dirs.dir : path, flags, mode) } };
    }, { reason: 'same_device', dir: 'copy' }],
  ];
  for (const [name, arrange, expected] of cases) {
    await withDirs(async dirs => {
      const options = (await arrange(dirs)) ?? {};
      const raw = store(dirs, options);
      await rejects(raw.put(BYTES, T0), expected);
      assert.deepEqual((await contents(dirs.dir)).filter(n => !n.endsWith('.copy')), [], name);
      assert.deepEqual((await readdir(dirs.copyDir).catch(() => [] as string[])).filter(n => n !== FRONT_RAW_MARKER_FILE), [], name);
      if (expected.reason !== 'same_device') assert.match(raw.metrics(), new RegExp(`homelab_bot_front_raw_dir_ready\\{dir="${expected.dir}"\\} 0\\n`), name);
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
    assert.deepEqual(await restored.purgeExpired(), { purged: 2, overdue: 0 });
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
    assert.deepEqual(await raw.purgeExpired(at - 1), { purged: 0, overdue: 0 });
    // a 두 파일, 묵은 임시 파일, 머리 없는 묵은 파일.
    assert.deepEqual(await raw.purgeExpired(at), { purged: 4, overdue: 0 });
    assert.equal(await raw.read(a.ref, at), null);
    assert.ok(await raw.read(b.ref, at));
    assert.equal((await contents(dirs.dir)).length, 3);
    assert.ok((await contents(dirs.copyDir)).includes(c.ref.slice(10)));
    assert.ok((await contents(dirs.copyDir)).includes(`.${freshId}.tmp`));
    let metrics = raw.metrics();
    assert.match(metrics, /homelab_bot_front_raw_purged_total 4\n/);
    assert.match(metrics, new RegExp(`homelab_bot_front_raw_purge_last_success_seconds ${Math.floor(at / 1000)}\\n`));
    failUnlink = true;
    const results = await raw.purgeExpired(b.expiresAt);
    assert.equal(results.overdue, 2);
    metrics = raw.metrics();
    assert.match(metrics, /homelab_bot_front_raw_overdue 2\n/);
    assert.match(metrics, new RegExp(`homelab_bot_front_raw_purge_last_success_seconds ${Math.floor(at / 1000)}\\n`));
    failUnlink = false;
    // 시계가 뒤로 가도 정리는 본 가장 늦은 시각으로 판정한다.
    assert.equal((await raw.purgeExpired(b.expiresAt - HOUR)).overdue, 0);
    assert.ok(!(await contents(dirs.copyDir)).includes(c.ref.slice(10)));
    await unlink(join(dirs.copyDir, FRONT_RAW_MARKER_FILE));
    assert.deepEqual(await raw.purgeExpired(b.expiresAt + 1), { purged: 0, overdue: 0 });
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

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const sources = readdirSync(SRC).filter(name => name.endsWith('.ts')).map(name => ({ name, text: readFileSync(SRC + name, 'utf8') }));

test('정적(꺼짐 근거): 새 보관소·바이트 모듈을 가져오는 비시험 모듈은 0개이고, 기동 조립·설정·지표는 보관소를 모른다', () => {
  const importers = (module: string) => sources.filter(s => s.text.includes(`from './${module}'`)).map(s => s.name);
  assert.deepEqual(importers('front-raw-store.js'), []);
  assert.deepEqual(importers('front-raw-bytes.js'), []);
  assert.deepEqual(importers('front-raw-config.js'), ['front-raw-store.ts']);
  for (const name of ['main.ts', 'config.ts', 'health.ts', 'front-intake.ts']) assert.doesNotMatch(sources.find(s => s.name === name)!.text, /front-raw|FrontRaw|FRONT_RAW/, name);
  assert.doesNotMatch(sources.find(s => s.name === 'front-raw-config.ts')!.text, /from 'node:fs/);
  assert.doesNotMatch(sources.find(s => s.name === 'front-raw-bytes.ts')!.text, /^import /m);
});
