// 실제 PostgreSQL이 드는 시험만 돌리고, 하나라도 건너뛰거나 통과한 시험이 없는 파일, 끝까지 돌지 않은 파일이 있으면 실패한다.
// 쓰는 법: HOMELAB_TEST_PG_SOCKET=<유닉스 소켓 디렉터리> node tools/pg-tests.mjs. package.json은 배포 이미지에 들어가므로 스크립트로 등록하지 않는다.
// 이 시험들은 소켓이 없으면 건너뛰어 node --test의 종료 코드로는 "통과"와 "돌지 않음"을 가를 수 없다.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

const SOCKET = 'HOMELAB_TEST_PG_SOCKET';
const die = message => { console.error(`pg-tests: ${message}`); process.exit(1); };
if (!process.env[SOCKET]) die(`${SOCKET}(유닉스 소켓 디렉터리)을 준다`);

// 대상은 소켓 변수를 직접 읽는 시험 파일이다. 이름이 들었는지로 고르므로 주석에만 적어도 대상이 된다. 도우미가 대신 읽으면 그 도우미를 쓰는 시험을 찾지 못하므로 거절한다.
const readers = readdirSync('test', { recursive: true }).filter(name => name.endsWith('.ts') && readFileSync(join('test', name), 'utf8').includes(SOCKET));
const hidden = readers.filter(name => name !== basename(name) || !name.endsWith('.test.ts'));
if (hidden.length) die(`${SOCKET}은 test/*.test.ts에서만 읽는다: ${hidden.join(', ')}`);
if (!readers.length) die('실제 PostgreSQL 시험을 하나도 찾지 못했다');
const files = readers.sort().map(name => resolve('dist/test', name.replace(/\.ts$/, '.js')));

const passed = new Map(files.map(file => [file, 0]));
const failed = [], idle = [];
const finished = new Set();
// 시험이 없는 파일은 파일 이름을 단 통과 하나로 온다. 시험으로 세지 않는다.
const isFile = ({ name }) => files.includes(resolve(name));
execFileSync('node_modules/.bin/tsc', { stdio: 'inherit' });
// 시험마다의 시한은 파일 프로세스에 줘야 걸린다. 멈춘 시험이 남긴 타이머로 끝나지 않는 파일은 전체 시한이 끊는다.
// 전체 시한은 워크플로의 timeout-minutes보다 짧아야 끊긴 파일 이름과 실패 요약이 기록에 남는다.
const stop = new AbortController();
setTimeout(() => stop.abort(), 15 * 60_000).unref();
const stream = run({ files, concurrency: 4, execArgv: ['--test-timeout=600000'], signal: stop.signal });
stream.on('test:fail', data => {
  failed.push(data.name);
  // spec 보고는 파일 프로세스가 죽은 까닭을 싣지 않는다. 메모리 부족은 신호로만 드러난다.
  const { exitCode, signal } = data.details.error ?? {};
  if (isFile(data)) console.error(`pg-tests: 파일 실패: ${basename(data.name)} (종료 코드 ${exitCode ?? '없음'}, 신호 ${signal ?? '없음'})`);
});
stream.on('test:pass', data => {
  if (data.skip !== undefined || data.todo !== undefined) idle.push(data.name);
  else if (data.details.type !== 'suite' && !isFile(data)) passed.set(data.file, (passed.get(data.file) ?? 0) + 1);
});
// 파일이 도중에 종료 코드 0으로 끝나면 남은 시험은 실패로도 건너뜀으로도 오지 않는다. 끝까지 돈 파일만 자기 요약을 보낸다.
// 부모가 내는 전체 요약에는 file이 없다.
stream.on('test:summary', ({ file, success }) => { if (file !== undefined && success) finished.add(file); });
stream.on('end', () => {
  const empty = files.filter(file => !passed.get(file)).map(file => basename(file));
  const unfinished = files.filter(file => !finished.has(file)).map(file => basename(file));
  const total = [...passed.values()].reduce((sum, n) => sum + n, 0);
  console.log(`pg-tests: 파일 ${files.length}, 통과 ${total}, 실패 ${failed.length}, 건너뜀 ${idle.length}, 통과한 시험이 없는 파일 ${empty.length}, 성공으로 끝맺지 않은 파일 ${unfinished.length}`);
  for (const name of idle) console.error(`pg-tests: 건너뜀: ${name}`);
  for (const name of empty) console.error(`pg-tests: 통과한 시험이 없음: ${name}`);
  for (const name of unfinished) console.error(`pg-tests: 성공으로 끝맺은 요약이 없음: ${name}`);
  if (failed.length || idle.length || empty.length || unfinished.length) process.exitCode = 1;
});
stream.compose(spec).pipe(process.stdout);
