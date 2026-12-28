import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { MIGRATIONS, migrationVersion } from '../src/database.js';
import { GatewaySession } from '../src/gateway.js';
import type { GatewayOptions } from '../src/gateway.js';
import { jsonLog } from '../src/log.js';
import { FakeGateway, until } from './fake-gateway.js';

// 올리브의 진단은 로그의 글을 보지 못하고, 아래 정규식에 맞는 줄이 몇 개인지만 센다. 표의 원본은 olive 저장소의 src/diagnosis/log-phrases.ts다.
// 사건의 이름, 칸의 차례(time, event, 나머지), code의 꼴(수인지 글인지)이 바뀌면 그 구절은 오류 없이 늘 0건이 된다.
// 이 시험이 떨어지면 여기만 고치지 말고 그쪽 표도 함께 바꾼다.
const event = (name: string) => new RegExp(`^[{]"time":"[^"]*","event":"${name}"[,}]`);
const eventWith = (name: string, field: string) => new RegExp(`^[{]"time":"[^"]*","event":"${name}",(.*,)?${field}[,}]`);
const APP = {
  config_invalid: event('config_invalid'),
  schema_not_migrated: event('schema_not_migrated'),
  database_unavailable: event('database_unavailable'),
  publisher_start_failed: event('publisher_start_failed'),
  gateway_open_failed: event('gateway_open_failed'),
  gateway_closed: event('gateway_closed'),
  gateway_halted: event('gateway_halted'),
  gateway_halted_token: eventWith('gateway_halted', '"code":4004'),
  gateway_halted_intents: eventWith('gateway_halted', '"code":401[34]'),
};
const MIGRATE = {
  config_invalid: event('config_invalid'),
  migrations_failed: event('migrations_failed'),
  migrations_failed_lock: eventWith('migrations_failed', '"code":"55P03"'),
  migrations_failed_auth: eventWith('migrations_failed', '"code":"28P01"'),
};
// 구절마다 맞은 줄 수. 0건인 구절은 뺀다.
function counted(phrases: Readonly<Record<string, RegExp>>, output: string): Record<string, number> {
  const lines = output.split('\n');
  return Object.fromEntries(Object.entries(phrases).map(([name, pattern]) => [name, lines.filter(line => pattern.test(line)).length] as const)
    .filter(([, count]) => count > 0));
}

// 진입점을 진짜 프로세스로 띄운다. env는 물려받지 않는다: 부르는 쪽의 DATABASE_URL이나 PG* 값이 섞이면 진짜 서버에 닿을 수 있다.
async function run(entry: 'main' | 'migrate-main', env: Record<string, string>): Promise<string> {
  const script = fileURLToPath(new URL(`../src/${entry}.js`, import.meta.url));
  const { code, output } = await new Promise<{ code: unknown; output: string }>(resolve => {
    execFile(process.execPath, [script], { env, timeout: 60_000, killSignal: 'SIGKILL' },
      (error, stdout, stderr) => resolve({ code: error ? error.code ?? error.signal : 0, output: stdout + stderr }));
  });
  assert.equal(code, 1, output);
  return output;
}

// PostgreSQL 서버 프로토콜 v3의 답 몇 개만 내는 loopback 서버. 진짜 서버가 없는 CI에서도 pg가 만드는 오류(code가 붙은 DatabaseError)를 그대로 얻는다.
type Answer = { error: string } | { column: string; rows: readonly string[] };
const message = (type: string, ...parts: (Buffer | string)[]) => {
  const body = Buffer.concat(parts.map(part => typeof part === 'string' ? Buffer.from(`${part}\0`) : part));
  const head = Buffer.alloc(5); head.write(type); head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const int16 = (value: number) => { const b = Buffer.alloc(2); b.writeInt16BE(value); return b; };
const int32 = (value: number) => { const b = Buffer.alloc(4); b.writeInt32BE(value); return b; };
const READY = message('Z', Buffer.from('I'));
const TEXT_OID = 25;
function reply(answer: Answer): Buffer {
  if ('error' in answer) return message('E', 'SERROR', `C${answer.error}`, 'Mfixture', Buffer.from([0]));
  return Buffer.concat([
    message('T', int16(1), answer.column, int32(0), int16(0), int32(TEXT_OID), int16(-1), int32(-1), int16(0)),
    ...answer.rows.map(row => message('D', int16(1), int32(Buffer.byteLength(row)), Buffer.from(row))),
    message('C', `SELECT ${answer.rows.length}`)]);
}
async function withPostgres(options: { login?: string; answer?: (sql: string) => Answer }, work: (url: string) => Promise<void>): Promise<void> {
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0), started = false, prepared = '';
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        // 시작 메시지에만 종류 글자가 없다.
        const at = started ? 1 : 0;
        if (buffer.length < at + 4 || buffer.length < at + buffer.readInt32BE(at)) return;
        const end = at + buffer.readInt32BE(at);
        const type = started ? String.fromCharCode(buffer[0]!) : 'startup', body = buffer.subarray(at + 4, end);
        buffer = buffer.subarray(end);
        if (type === 'startup') {
          started = true;
          if (options.login) { socket.end(reply({ error: options.login })); return; }
          socket.write(Buffer.concat([message('R', int32(0)), READY]));
        } else if (type === 'P') prepared = body.toString('utf8').split('\0')[1]!;
        else if (type === 'Q' || type === 'S') {
          const sql = type === 'Q' ? body.toString('utf8').replace(/\0$/, '') : prepared;
          socket.write(Buffer.concat([sql.startsWith('SET ') ? message('C', 'SET') : reply(options.answer!(sql)), READY]));
        }
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await work(`postgresql://fixture:fixture@127.0.0.1:${(server.address() as AddressInfo).port}/fixture`); }
  finally { for (const socket of sockets) socket.destroy(); server.close(); }
}
// 적용된 이관이 versions뿐인 데이터베이스.
const migrated = (versions: readonly number[]) => (sql: string): Answer =>
  sql.includes('to_regclass') ? { column: 'name', rows: ['schema_migrations'] }
    : sql.includes('FROM schema_migrations') ? { column: 'version', rows: versions.map(String) } : { error: '0A000' };

// 데이터베이스 밖의 주소는 닫힌 loopback 포트다. 아래 시험은 모두 수신기나 Discord 연결을 열기 전에 끝난다.
const appEnv = (databaseUrl: string): Record<string, string> => ({
  DATABASE_URL: databaseUrl, DISCORD_BOT_TOKEN: 'fixture-discord-token', GRAFANA_READER_TOKEN: 'fixture-grafana-token',
  RUNTIME_POLICIES: JSON.stringify({ revision: 'fixture-v1', owner: 'fixture-owner', guild: 'fixture-guild', conversationChannel: 'fixture-chat',
    notificationChannel: 'fixture-notifications', dmEnabled: false, services: ['homelab-bot'] }),
  HEALTHCHECKS_PING_URL: 'https://127.0.0.1:9/ping', WORKER_URL: 'http://127.0.0.1:9/', GRAFANA_URL: 'http://127.0.0.1:9/', KUBERNETES_API_URL: 'https://127.0.0.1:9/',
  WORKER_CONTROL_PRIVATE_KEY: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  GITHUB_REVIEW_WEBHOOK_SECRET: 'fixture-webhook-secret-value',
});
// 켰는데 파일이 없는 감독 연결. 봇은 다른 자원을 열기 전에 이것으로 기동을 거절한다.
const MISSING_LINK_FILES = {
  OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm', OLIVE_LINK_SUPERVISOR_HOST: '127.0.0.1', OLIVE_LINK_SUPERVISOR_PORT: '9',
  OLIVE_LINK_SUPERVISOR_NAMESPACE: 'fixture-supervisor', OLIVE_LINK_SUPERVISOR_DNS_NAME: 'fixture-supervisor.svc', OLIVE_LINK_FRONT_DOOR_NAMESPACE: 'fixture-bot',
  OLIVE_LINK_POLICY_REVISION: 'fixture-1', OLIVE_LINK_TLS_TRUST_FILE: '/nonexistent/ca', OLIVE_LINK_TLS_CERT_FILE: '/nonexistent/crt',
  OLIVE_LINK_TLS_KEY_FILE: '/nonexistent/key', OLIVE_LINK_SIGNING_KEY_FILE: '/nonexistent/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/nonexistent/supervisor',
};

test('진단이 세는 구절: 게시 서버가 뜨지 못한 까닭 넷', async t => {
  await t.test('config_invalid', async () => {
    assert.deepEqual(counted(APP, await run('main', {})), { config_invalid: 1 });
  });
  await t.test('database_unavailable', () => withPostgres({ login: '28P01' }, async url => {
    assert.deepEqual(counted(APP, await run('main', appEnv(url))), { database_unavailable: 1 });
  }));
  await t.test('schema_not_migrated', () => withPostgres({ answer: migrated([]) }, async url => {
    assert.deepEqual(counted(APP, await run('main', appEnv(url))), { schema_not_migrated: 1 });
  }));
  await t.test('publisher_start_failed', () => withPostgres({ answer: migrated(MIGRATIONS.map(migrationVersion)) }, async url => {
    assert.deepEqual(counted(APP, await run('main', { ...appEnv(url), ...MISSING_LINK_FILES })), { publisher_start_failed: 1 });
  }));
});

test('진단이 세는 구절: 이관 실패와 그 code', async t => {
  await t.test('config_invalid', async () => {
    assert.deepEqual(counted(MIGRATE, await run('migrate-main', {})), { config_invalid: 1 });
  });
  await t.test('비밀번호 거절(28P01)', () => withPostgres({ login: '28P01' }, async url => {
    assert.deepEqual(counted(MIGRATE, await run('migrate-main', { DATABASE_URL: url })), { migrations_failed: 1, migrations_failed_auth: 1 });
  }));
  await t.test('잠금 시한(55P03)', () => withPostgres({ answer: sql => ({ error: sql.includes('pg_advisory_lock') ? '55P03' : '0A000' }) }, async url => {
    assert.deepEqual(counted(MIGRATE, await run('migrate-main', { DATABASE_URL: url })), { migrations_failed: 1, migrations_failed_lock: 1 });
  }));
});

// jsonLog가 표준 출력에 쓰는 글자를 그대로 받는다. 함정: node --test는 결과도 이 프로세스의 표준 출력으로 보내므로, 한 줄을 찍는 동안(동기)만 가로챈다.
function printed(...[name, detail]: Parameters<typeof jsonLog>): string {
  const write = process.stdout.write;
  let text = '';
  process.stdout.write = (chunk: string | Uint8Array) => { text += String(chunk); return true; };
  try { jsonLog(name, detail); } finally { process.stdout.write = write; }
  return text;
}
async function gatewayOutput(closeCode: number, last: string, overrides: Partial<GatewayOptions> = {}): Promise<string> {
  const gw = new FakeGateway();
  gw.options.closeAfterHello = closeCode;
  await gw.start();
  let output = '';
  const session = new GatewaySession({
    token: 'fixture-token', gatewayUrl: async () => ({ url: gw.url }), allowUrl: url => url.hostname === '127.0.0.1',
    // 다시 붙기를 멀리 미뤄 한 번의 연결만 본다.
    budget: { next: async () => Date.now(), reserve: async () => ({ at: Date.now(), deadline: Date.now() + 1000 }), backoff: () => 600_000 },
    health: { gateway: () => {} }, dispatch: async () => {}, log: (name, detail) => { output += printed(name, detail); }, ...overrides,
  });
  try {
    session.start();
    await until(() => output.includes(last), 30_000);
  } finally { await session.stop(200); await gw.close(); }
  return output;
}

test('진단이 세는 구절: Discord 연결을 열지 못함, 닫힘, 포기와 그 code', async t => {
  await t.test('gateway_open_failed', async () => {
    // allowUrl을 빼면 봇의 기본 규칙이 loopback 주소를 거절한다.
    assert.deepEqual(counted(APP, await gatewayOutput(1000, 'gateway_retry', { allowUrl: undefined })), { gateway_open_failed: 1 });
  });
  await t.test('gateway_closed', async () => {
    assert.deepEqual(counted(APP, await gatewayOutput(1000, 'gateway_retry')), { gateway_closed: 1 });
  });
  for (const [code, phrase] of [[4004, 'gateway_halted_token'], [4013, 'gateway_halted_intents'], [4014, 'gateway_halted_intents']] as const) {
    await t.test(`gateway_halted ${code}`, async () => {
      assert.deepEqual(counted(APP, await gatewayOutput(code, 'gateway_halted')), { gateway_closed: 1, gateway_halted: 1, [phrase]: 1 });
    });
  }
});
