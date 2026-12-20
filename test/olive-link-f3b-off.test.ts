import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { adminPorts, executeAdmin } from '../src/admin-main.js';
import type { AdminOpen } from '../src/admin-main.js';
import type { Database } from '../src/database.js';
import { Store } from '../src/store.js';
import { localDatabase } from './helpers.js';

// O08 F3b 운영 안전 근거: 링크 스위치가 꺼진(운영 값) 관리 진입점의 olive-stop은 결과·exit·보고 JSON이 F2와 바이트까지 같고, 작업 표
// (front_link_jobs)를 건드리지 않는다. 진입점과 같은 길(env → adminPorts → executeAdmin)로 돌린다. 기대값은 새 코드로 만들지 않고 F2 보고의
// 문자열 그대로다.

// F2(#166)의 olive-stop 보고 여섯 줄과 exit.
const F2: [string[], number, string][] = [
  [['olive-stop', 'status'], 0, '{"schema":"homelab-bot-admin/v1","command":"olive-stop status","result":"stop_status","stop":{"state":"absent"}}'],
  [['olive-stop', 'on'], 0, '{"schema":"homelab-bot-admin/v1","command":"olive-stop on","result":"stopped","stop":{"state":"recorded","generation":1,"phase":"stopped","stopped":true}}'],
  [['olive-stop', 'on'], 0, '{"schema":"homelab-bot-admin/v1","command":"olive-stop on","result":"already_stopped","stop":{"state":"recorded","generation":1,"phase":"stopped","stopped":true}}'],
  [['olive-stop', 'off'], 0, '{"schema":"homelab-bot-admin/v1","command":"olive-stop off","result":"released","stop":{"state":"recorded","generation":1,"phase":"released","stopped":false}}'],
  [['olive-stop', 'off'], 0, '{"schema":"homelab-bot-admin/v1","command":"olive-stop off","result":"not_stopped","stop":{"state":"recorded","generation":1,"phase":"released","stopped":false}}'],
  [['olive-stop', 'status'], 0, '{"schema":"homelab-bot-admin/v1","command":"olive-stop status","result":"stop_status","stop":{"state":"recorded","generation":1,"phase":"released","stopped":false}}'],
];

// 관리 진입점 main()의 open과 같은 꼴: 게시 서버 env로 adminPorts를 만든다. DB에 간 질의를 모두 적는다.
async function entry(env: Record<string, string | undefined>) {
  const local = await localDatabase();
  const seen: string[] = [];
  const spy: Database = {
    query: (sql, params) => { seen.push(sql); return local.db.query(sql, params); },
    transaction: (fn, deadline) => local.db.transaction(tx => fn({ query: (sql, params) => { seen.push(sql); return tx.query(sql, params); }, transaction: tx.transaction }), deadline),
  };
  const store = new Store(spy, () => 1_700_000_000_000);
  const open: AdminOpen = async command => ({ store, close: async () => {}, ports: adminPorts(command, env, store) });
  const run = async (argv: string[]) => { const lines: string[] = []; const code = await executeAdmin(argv, open, line => lines.push(line)); return [code, lines.join('\n')] as const; };
  const count = async (table: string) => (await local.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;
  return { run, seen, count, close: () => local.pg.close() };
}

for (const [name, env] of [['키 없음', {}], ['OLIVE_LINK=off', { OLIVE_LINK: 'off' }], ['off이고 클러스터 이름이 허용 밖', { OLIVE_LINK: 'off', OLIVE_LINK_ENVIRONMENT: 'staging' }]] as const) {
  test(`꺼짐(${name}): olive-stop status/on/on/off/off/status의 stdout·exit가 F2와 바이트까지 같고 작업 표는 비어 있고 그 표를 담은 질의가 0건이다`, async () => {
    const e = await entry(env);
    try {
      for (const [argv, code, line] of F2) assert.deepEqual(await e.run(argv), [code, line], argv.join(' '));
      assert.equal(await e.count('front_link_jobs'), 0);
      assert.equal(e.seen.filter(sql => sql.includes('front_link_jobs')).length, 0);
      assert.ok(e.seen.some(sql => sql.includes('front_stop_ledger')));
    } finally { await e.close(); }
  });
}

test('켜짐(대조군): 같은 길에 OLIVE_LINK=on·vm이면 off가 release_pending(3)이고 link 칸이 붙고 작업 표에 풀기 시도 행이 생긴다', async () => {
  const e = await entry({ OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm' });
  try {
    assert.deepEqual(await e.run(['olive-stop', 'on']), [0, '{"schema":"homelab-bot-admin/v1","command":"olive-stop on","result":"stopped","stop":{"state":"recorded","generation":1,"phase":"stopped","stopped":true},"link":{"step":"stop_commit","status":"pending"}}']);
    assert.deepEqual(await e.run(['olive-stop', 'off']), [3, '{"schema":"homelab-bot-admin/v1","command":"olive-stop off","result":"release_pending","stop":{"state":"recorded","generation":1,"phase":"release_prepared","stopped":true},"link":{"step":"release_prepare","status":"pending"}}']);
    // 감독 확인 전에는 관리 진입점이 released를 쓰지 않는다. 다시 내도 열린 시도가 있으면 새 시도를 열지 않는다.
    assert.deepEqual((await e.run(['olive-stop', 'off']))[0], 3);
    assert.equal(await e.count('front_link_jobs'), 1);
    assert.ok(e.seen.some(sql => sql.includes('front_link_jobs')));
    assert.deepEqual(await e.run(['olive-stop', 'status']), [0, '{"schema":"homelab-bot-admin/v1","command":"olive-stop status","result":"stop_status","stop":{"state":"recorded","generation":1,"phase":"release_prepared","stopped":true},"link":{"step":"release_prepare","status":"pending"}}']);
  } finally { await e.close(); }
});

test('스위치 판정 문제(빈 값·모르는 값·on인데 이름 없음·다른 이름): olive-stop은 원장을 건드리지 않고 failed(exit 1)다', async () => {
  for (const env of [{ OLIVE_LINK: '' }, { OLIVE_LINK: 'ON' }, { OLIVE_LINK: 'on' }, { OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'staging' }]) {
    const e = await entry(env);
    try {
      assert.deepEqual(await e.run(['olive-stop', 'on']), [1, '{"schema":"homelab-bot-admin/v1","command":"olive-stop","result":"failed"}'], JSON.stringify(env));
      assert.equal(await e.count('front_stop_ledger'), 0);
      assert.deepEqual(e.seen, []);
    } finally { await e.close(); }
  }
  // 스위치는 olive-stop만 본다. 다른 관리 명령은 그 값을 읽지 않는다.
  const e = await entry({ OLIVE_LINK: '' });
  try { assert.equal((await e.run(['status']))[0], 0); } finally { await e.close(); }
});

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const read = (name: string) => readFileSync(SRC + name, 'utf8');
const imports = (name: string) => [...read(name).matchAll(/from '\.\/([a-z0-9-]+)\.js'/g)].map(m => m[1]!);

// 함정: admin-main은 작업 레인 판정(taskPrecondition) 때문에 main.ts를 가져오고, main.ts는 링크를 가져온다. 그래서 이 시험은 직접 가져오기만 본다.
test('정적: 관리 진입점·관리 명령이 직접 가져오는 링크 쪽 모듈은 스위치 판정(olive-switch) 하나이고, 그 파일과 작업 표 모듈은 TLS·연결·틀 코드를 가져오지 않는다', () => {
  const direct = [...imports('admin-main.ts'), ...imports('admin.ts'), ...imports('front-link-jobs.ts')];
  for (const banned of ['olive-link', 'olive-link-stop', 'olive-link-config', 'olive-tls', 'olive-framing']) assert.equal(direct.includes(banned), false, banned);
  assert.ok(imports('admin-main.ts').includes('olive-switch'));
  assert.deepEqual(imports('olive-switch.ts'), []);
  assert.doesNotMatch(read('olive-switch.ts'), /from '/);
  for (const name of ['front-link-jobs.ts', 'admin.ts', 'admin-main.ts']) assert.doesNotMatch(read(name), /node:tls|olive-link|olive-tls|olive-framing/, name);
  // 꺼짐 갈래(F2 runOliveStop)는 작업 표를 모른다. 켜짐 갈래만 그 표를 읽고 쓴다.
  const admin = read('admin.ts');
  const f2 = admin.slice(admin.indexOf('async function runOliveStop('), admin.indexOf('// 링크가 켜진 배치'));
  assert.ok(f2.length > 500);
  assert.doesNotMatch(f2, /LinkJob|linkView|front_link_jobs|withLink/);
  assert.match(admin, /ports\.oliveLink === true \? runLinkedOliveStop\(store, command\.action\) : runOliveStop\(store, command\.action\)/);
  const names = readdirSync(SRC).filter(n => n.endsWith('.ts'));
  // 작업 표를 읽고 쓰는 SQL은 작업 표 모듈과 링크 정지 모듈에만 있다. 입력 작업 표 모듈은 released 확정 행의 실행 세대를 읽기만 한다.
  assert.deepEqual(names.filter(n => /(FROM|INTO|UPDATE)\s+front_link_jobs/.test(read(n))).sort(), ['front-input-jobs.ts', 'front-link-jobs.ts', 'olive-link-stop.ts']);
  assert.deepEqual(names.filter(n => /(INTO|UPDATE)\s+front_link_jobs/.test(read(n))).sort(), ['front-link-jobs.ts', 'olive-link-stop.ts']);
});
