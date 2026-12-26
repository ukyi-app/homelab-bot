// front-raw-purge.test.ts의 자식 프로세스. 원문 보관소(store <주> <사본>) 또는 폴더 하나(dir <경로>)의 잠금을 쥐고
// "holding …" 한 줄을 쓴 뒤, 부모가 끝내거나 stdin을 닫을 때까지 기다린다.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { FrontRawStore } from '../src/front-raw-store.js';

const [mode, first, second] = process.argv.slice(2);
let held: FrontRawStore | FileHandle | undefined;
// 부모가 먼저 죽어 stdin이 닫히면 같이 끝난다(잠금을 쥔 고아로 남지 않게). held를 여기서 붙잡아 핸들이 GC로 닫히지 않게 한다.
process.stdin.on('end', () => { void held; process.exit(0); });
process.stdin.resume();
if (mode === 'store' && first && second) {
  const store = new FrontRawStore({ dir: first, copyDir: second, sameDevice: () => false,
    uptime: () => ({ boot: randomUUID(), ms: 2 ** 52 }), log: () => {} });
  held = store;
  const result = await store.purgeExpired();
  process.stdout.write(`holding ${JSON.stringify(result)}\n`);
} else if (mode === 'dir' && first) {
  const handle = await open(first, constants.O_RDONLY | constants.O_DIRECTORY);
  held = handle;
  const code = await new Promise<number | null>(resolve => {
    spawn('/usr/bin/flock', ['-n', '-E', '75', '3'], { stdio: ['ignore', 'ignore', 'ignore', handle.fd], env: {} }).once('exit', resolve);
  });
  process.stdout.write(`holding ${code}\n`);
} else {
  process.stdout.write('usage\n');
  process.exit(64);
}
