import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { once } from 'node:events';
import pg from 'pg';
import { databasePoolConfig } from '../src/config.js';
import type { PublisherConfig } from '../src/config.js';
import type { Database } from '../src/database.js';
import { MIGRATIONS, Postgres, appliedMigrations, migrationVersion } from '../src/database.js';
import { inputByMessage, insertInput } from '../src/front-input-jobs.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import { startPublisher } from '../src/main.js';
import { runMigrations } from '../src/migrate-main.js';
import { loadRuntimePolicy } from '../src/policy.js';
import { Store } from '../src/store.js';
import { thread } from './helpers.js';
import { dropDatabase } from './drop-database.js';

// 실제 PostgreSQL(18) 시험. HOMELAB_TEST_PG_SOCKET(유닉스 소켓 디렉터리)이 없으면 건너뛴다. 실행 방법은 VERIFICATION T20 절과 같다.
const socket = process.env.HOMELAB_TEST_PG_SOCKET;
const skip = socket ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function database() {
  const admin = new pg.Pool({ host: socket, user: 'postgres', database: 'postgres', max: 1 });
  const name = `t16b_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  // 진입점과 같은 설정 함수로 연결한다(sslmode 없음 + uselibpqcompat, 소켓 경로는 host 매개변수).
  const url = `postgresql://postgres@localhost/${name}?host=${encodeURIComponent(socket!)}`;
  const pools: pg.Pool[] = [];
  const pool = (max = 1) => { const p = new pg.Pool(databasePoolConfig(url, { max })); pools.push(p); return p; };
  return { name, pool, close: async () => {
    for (const p of pools) await p.end().catch(() => {});
    await dropDatabase(admin, name);
    await admin.end();
  } };
}
const pendingAlert = (db: Postgres) => new Store(db).enqueue({ key: 'alert:fixture-group:fixture-fingerprint:1', actor: 'fixture-owner',
  scope: thread, revision: 'fixture-v1', payload: { kind: 'message', channel: thread.channel, content: '경보', classification: 'safe_summary' } });

test('T16b 위험 5 실제 PostgreSQL: 마이그레이션 진입점 재실행은 빈 목록, 006이 대기 경보를 다시 막지 않음', { skip }, async () => {
  const d = await database();
  try {
    const pool = d.pool();
    assert.deepEqual(await runMigrations(pool), MIGRATIONS.map(migrationVersion));
    const db = new Postgres(d.pool(2));
    await pendingAlert(db);
    assert.deepEqual(await runMigrations(pool), []);
    assert.equal((await db.query<{ state: string }>('SELECT state FROM outbox')).rows[0]!.state, 'pending');
    assert.equal((await db.query("SELECT 1 FROM audit WHERE kind='legacy_alert_scope_missing'")).rows.length, 0);
  } finally { await d.close(); }
});

test('T16b 실제 PostgreSQL: 마이그레이션 Job 두 개가 겹쳐도 advisory lock으로 한 번만 적용', { skip }, async () => {
  const d = await database();
  try {
    const results = await Promise.all([runMigrations(d.pool()), runMigrations(d.pool()), runMigrations(d.pool())]);
    assert.deepEqual(results.map(r => r.length).sort((a, b) => a - b), [0, 0, MIGRATIONS.length]);
    assert.equal((await appliedMigrations(new Postgres(d.pool()))).size, MIGRATIONS.length);
  } finally { await d.close(); }
});

test('T16b 실제 PostgreSQL: 010까지 적용된 기존 DB는 011부터만 적용', { skip }, async () => {
  const d = await database();
  try {
    const pool = d.pool();
    for (const file of MIGRATIONS.slice(0, 10)) await pool.query(await readFile(`migrations/${file}`, 'utf8'));
    const db = new Postgres(d.pool(2));
    await pendingAlert(db);
    assert.deepEqual(await runMigrations(pool), [11, 12, 13, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42]);
    assert.equal((await db.query<{ state: string }>('SELECT state FROM outbox')).rows[0]!.state, 'pending');
  } finally { await d.close(); }
});

test('이관 042 실제 PostgreSQL: 입력을 쥔 취소가 출력 표를 읽기 전에 이관이 끼어들어도 교착 없이 둘 다 끝난다', { skip }, async () => {
  const d = await database();
  try {
    const pool = d.pool();
    for (const file of MIGRATIONS.filter(name => migrationVersion(name) < 42)) await pool.query(await readFile(`migrations/${file}`, 'utf8'));
    const db = new Postgres(d.pool(2));
    const watch = d.pool();
    const now = Date.now();
    await insertInput(db, { messageId: '1', scope: thread, actorId: 'fixture-owner', sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64), receivedAt: now, stopGeneration: 0 }, now);
    let migration: Promise<number[]> | undefined;
    const held: Pick<Database, 'query' | 'transaction'> = { query: (sql, params) => db.query(sql, params), transaction: (fn, deadline) => db.transaction(tx => fn({ transaction: tx.transaction,
      query: async (sql, params) => {
        if (!migration && sql.includes('front_output_jobs')) {
          migration = runMigrations(pool);
          migration.catch(() => {});
          for (let i = 0; !(await watch.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows.length; i++) {
            assert.ok(i < 400, '이관이 입력 표에서 기다리지 않는다');
            await sleep(5);
          }
        }
        return tx.query(sql, params);
      } }), deadline) };
    const desk = new FrontOliveDesk(held, null, () => now, () => {}, { setInterval: () => 1, clearInterval: () => {} });
    const [cancel, applied] = await Promise.allSettled([desk.cancel({ messageId: '2', channelId: thread.channel, actorId: 'fixture-owner' }), (async () => { while (!migration) await sleep(5); return migration; })()]);
    assert.deepEqual([cancel, applied], [{ status: 'fulfilled', value: 'marked' }, { status: 'fulfilled', value: [42] }]);
    const input = (await inputByMessage(db, '1'))!.jobId;
    assert.deepEqual((await db.query('SELECT input_job_id, message_id FROM front_input_cancels')).rows, [{ input_job_id: input, message_id: '2' }]);
  } finally { await d.close(); }
});

test('T16b 실제 PostgreSQL: 진입점은 실제 풀로 /readyz 200(DB 쓰기), 경보 저장, 정지 뒤 수신 닫힘', { skip }, async () => {
  const d = await database();
  try {
    await runMigrations(d.pool());
    const db = new Postgres(d.pool(5));
    const config: PublisherConfig = { databaseUrl: 'unused', discordToken: 'fixture-discord-token',
      policy: loadRuntimePolicy(JSON.stringify({ revision: 'fixture-v1', owner: 'fixture-owner', guild: 'fixture-guild',
        conversationChannel: 'fixture-chat', notificationChannel: 'fixture-notifications', dmEnabled: false, services: ['homelab-bot'] }), Date.now()),
      grafana: { url: 'http://127.0.0.1:9', token: 'x' }, kubernetes: { url: 'http://127.0.0.1:9' },
      workerUrl: 'http://127.0.0.1:9/', healthchecksUrl: 'http://127.0.0.1:9/ping', workerKey: generateKeyPairSync('ed25519').privateKey,
      githubWebhookSecret: 'fixture-webhook-secret-value' };
    const p = await startPublisher(config, { db, gatewayUrl: () => new Promise(() => {}), ports: { app: 0, alerts: 0 },
      serviceAccount: { tokenFile: '/nonexistent', caFile: null }, idleMs: 20, stopTimeoutMs: 3000, log: () => {} });
    try {
      assert.equal((await fetch(`http://127.0.0.1:${p.ports.app}/readyz`)).status, 200);
      const alert = { groupKey: 'fixture-group', status: 'firing', alerts: [{ fingerprint: 'f1', labels: { service: 'homelab-bot', severity: 'warning' } }] };
      assert.equal((await fetch(`http://127.0.0.1:${p.ports.alerts}/alerts`, { method: 'POST', body: JSON.stringify(alert) })).status, 202);
      assert.equal((await db.query<{ count: string }>('SELECT count(*) FROM outbox')).rows[0]!.count, '1');
    } finally { await p.stop(); }
    await assert.rejects(fetch(`http://127.0.0.1:${p.ports.app}/readyz`));
  } finally { await d.close(); }
});

// 고정 포트가 비어 있고(:: 이중 스택으로 묶임) 막아 둔 포트가 정말 충돌할 때만 돈다. 아니면 건너뛴다.
async function hold(port: number): Promise<Server | undefined> {
  const server = createServer();
  try { server.listen(port); await once(server, 'listening'); return server; } catch { return undefined; }
}
test('P2-5 실제 진입 프로세스: 8081 listen 실패면 열었던 8080을 닫고 종료 코드 1로 끝남', { skip, timeout: 30_000 }, async t => {
  const free = await hold(8080);
  if (!free) { t.skip('8080 사용 중'); return; }
  await new Promise(resolve => free.close(resolve));
  const blocker = await hold(8081);
  if (!blocker) { t.skip('8081 사용 중'); return; }
  const probe = await hold(8081);
  if (probe) { probe.close(); blocker.close(); t.skip('8081 충돌을 만들 수 없음'); return; }
  const d = await database();
  try {
    await runMigrations(d.pool());
    const env = { PATH: process.env.PATH ?? '',
      DATABASE_URL: `postgresql://postgres@localhost/${d.name}?host=${encodeURIComponent(socket!)}`,
      DISCORD_BOT_TOKEN: 'fixture-discord-token', RUNTIME_POLICIES: JSON.stringify({ revision: 'fixture-v1', owner: 'fixture-owner',
        guild: 'fixture-guild', conversationChannel: 'fixture-chat', notificationChannel: 'fixture-notifications', dmEnabled: false, services: [] }),
      GRAFANA_READER_TOKEN: 'fixture-grafana', HEALTHCHECKS_PING_URL: 'https://hc-ping.invalid/fixture',
      WORKER_CONTROL_PRIVATE_KEY: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      GITHUB_REVIEW_WEBHOOK_SECRET: 'fixture-webhook-secret-value', WORKER_URL: 'http://worker.invalid:8080/',
      GRAFANA_URL: 'http://grafana.invalid:3000', KUBERNETES_API_URL: 'https://kubernetes.invalid' };
    // 시험 장치: 자식이 기동에 성공해도 외부로 나가지 못하게 fetch·WebSocket을 막는다.
    const block = 'data:text/javascript,globalThis.fetch=async()=>{throw new Error("blocked")};globalThis.WebSocket=class{constructor(){throw new Error("blocked")}};';
    const child = spawn(process.execPath, ['--import', block, 'dist/src/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let failedAt: number | undefined;
    const collect = (chunk: unknown) => { output += String(chunk); if (failedAt === undefined && output.includes('publisher_start_failed')) failedAt = Date.now(); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
    const code = await Promise.race([exited, sleep(10_000).then(() => 'timeout' as const)]);
    if (code === 'timeout') child.kill('SIGKILL');
    assert.equal(code, 1, output);
    assert.match(output, /"event":"publisher_start_failed".*"code":"EADDRINUSE"/);
    // 열린 자원이 없어 곧바로 끝나야 한다. 5초 안전 타이머로 끝난 것이면 무언가 남은 것이다.
    assert.ok(failedAt !== undefined && Date.now() - failedAt < 3000, `실패 로그 뒤 ${failedAt === undefined ? '-' : Date.now() - failedAt}ms`);
  } finally { blocker.close(); await d.close(); }
});

// controls에 숫자가 아닌 값(scheduler·alert_admission=false)이 있고 대기 글이 있으면
// 실행기가 value::bigint를 key 비교보다 먼저 평가해 claimDelivery가 22023으로 실패한다. ANALYZE 뒤라야 그 순서가 나온다.
test('t16b-hotfix 실제 PostgreSQL: controls에 boolean 값이 있어도 대기 글을 꺼내고, 숫자 pause는 그대로 지킴', { skip }, async () => {
  const d = await database();
  try {
    await runMigrations(d.pool());
    const db = new Postgres(d.pool(2));
    await db.query(`INSERT INTO controls VALUES ('scheduler','false'),('alert_admission','false') ON CONFLICT (key) DO UPDATE SET value='false'`);
    await pendingAlert(db);
    await db.query('ANALYZE controls'); await db.query('ANALYZE outbox');
    const store = new Store(db);
    await db.query(`INSERT INTO controls VALUES ($1,to_jsonb($2::bigint))`, [`discord_channel_after:${thread.channel}`, Date.now() + 60_000]);
    assert.equal(await store.claimDelivery(), undefined, '채널 pause 중에는 꺼내지 않음');
    await db.query(`UPDATE controls SET value=to_jsonb($1::bigint) WHERE key=$2`, [Date.now() - 1000, `discord_channel_after:${thread.channel}`]);
    await db.query(`INSERT INTO controls VALUES ('discord_global_after',to_jsonb($1::bigint))`, [Date.now() - 1000]);
    await db.query('ANALYZE controls');
    const claimed = await store.claimDelivery();
    assert.equal(claimed?.state, 'sending');
  } finally { await d.close(); }
});
