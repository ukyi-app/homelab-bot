import { afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ChatLane } from '../src/chat-lane.js';
import type { Job } from '../src/contracts.js';
import { RELAY_PLACEHOLDERS, RelayMethodCredential } from '../src/credentials.js';
import type { RunCredential } from '../src/credentials.js';
import { createExecutor, selectProfile } from '../src/executor-profiles.js';
import type { ExecutionSelection } from '../src/execution-auth.js';
import { SelectionRefused } from '../src/execution-auth.js';
import type { AdapterRun, ChatAdapter } from '../src/executor.js';
import { BASE_ENV_NAMES, assertLaunchSafe, baseEnvironment } from '../src/run-control.js';
import { workerRequest, workerRequestV3 } from '../src/worker.js';
import { acceptsExecutionSelection, modelRelayUrl, workerConfig } from '../src/worker-main.js';
import { WorkerStartError } from '../src/worker-state.js';
import { SpawnLauncher } from './spawn-launcher.js';

// 모델 API 중계 모드의 작업자 쪽(O27). 모델 호출 없음: claude 자리에 env를 기록하는 가짜 실행 파일을 둔다.
// 가짜 CLI의 init apiKeySource는 고정 CLI 2.1.308의 실측 규칙과 같다(ANTHROPIC_API_KEY가 있으면 그 이름, 없으면 none).
const RELAY = 'http://10.43.0.30:8083';
const MODEL = 'claude-opus-5-5';
const TOKEN = 'fixture-worker-subscription-token-0123456789';
const REPLY = { reply: '확인했어요.', proposal: null, ack_only: false };
const FAKE_CLAUDE = `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.1.308 (Claude Code)\\n'); process.exit(0); }
let input = '';
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
  fs.writeFileSync(path.join(__dirname, 'seen.json'), JSON.stringify({ env: process.env }));
  const emit = e => process.stdout.write(JSON.stringify({ session_id: 's', ...e }) + '\\n');
  const model = args[args.indexOf('--model') + 1];
  emit({ type: 'system', subtype: 'init', tools: ['StructuredOutput'], mcp_servers: [], model, skills: [], plugins: [],
    apiKeySource: process.env.ANTHROPIC_API_KEY ? 'ANTHROPIC_API_KEY' : 'none', claude_code_version: '2.1.308' });
  emit({ type: 'assistant', message: { model, content: [{ type: 'tool_use', id: 't1', name: 'StructuredOutput', input: ${JSON.stringify(REPLY)} }] } });
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, structured_output: ${JSON.stringify(REPLY)} }) + '\\n',
    () => process.exit(0));
});
`;

let base: string;
let dir: string;
let fakeDir: string;
let fakeBin: string;
before(async () => { await mkdir('.local', { recursive: true }); });
beforeEach(async () => {
  base = resolve(await mkdtemp('.local/relay-worker-'));
  dir = join(base, 'credential'); fakeDir = join(base, 'fake');
  for (const d of [dir, fakeDir]) await mkdir(d, { recursive: true });
  await writeFile(join(fakeDir, 'claude.cjs'), FAKE_CLAUDE);
  fakeBin = join(fakeDir, 'claude');
  await writeFile(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${join(fakeDir, 'claude.cjs')}" "$@"\n`);
  await chmod(fakeBin, 0o755);
  await install({ method: 'subscription' });
});
afterEach(async () => { await rm(base, { recursive: true, force: true }).catch(() => {}); });
// 중계 모드의 작업자 볼륨은 방식 표시 하나다. null이면 그 파일을 두지 않는다.
async function install(files: { method?: string | null; token?: string | null; apiKey?: string | null }) {
  const values = { CLAUDE_AUTH_METHOD: files.method, CLAUDE_CODE_OAUTH_TOKEN: files.token, ANTHROPIC_API_KEY: files.apiKey };
  for (const [name, value] of Object.entries(values)) {
    await rm(join(dir, name), { force: true });
    if (value !== null && value !== undefined) await writeFile(join(dir, name), `${value}\n`);
  }
}
const seenEnv = async () => (JSON.parse(await readFile(join(fakeDir, 'seen.json'), 'utf8')) as { env: Record<string, string> }).env;
const CREDENTIAL_ENVS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];
const credentialEnvs = (env: Record<string, string>) => Object.keys(env).filter(name => CREDENTIAL_ENVS.includes(name));
const job = (): Job => ({ id: randomUUID(), lease_token: randomUUID(), type: 'chat', revision: { policy: 'fixture-v1' },
  budget: { timeoutMs: 60_000, toolCalls: 0 } }) as Job;
const request = () => workerRequest(job(), [{ from: 'owner', text: '상태 알려줘' }], { surface: 'speech', earlierPurged: false });
const signal = () => new AbortController().signal;
const lane = (launcher: SpawnLauncher, modelRelay?: string) => {
  const executor = createExecutor(selectProfile('claude', 'CLAUDE_CODE_OAUTH_TOKEN', MODEL),
    { credentialFile: join(dir, 'CLAUDE_CODE_OAUTH_TOKEN'), ...(modelRelay ? { modelRelay } : {}) }, []);
  return new ChatLane(executor.adapter, executor.credential, launcher, { model: MODEL, tmp: base });
};
const relayCode = (code: string) => (error: unknown) => error instanceof WorkerStartError && error.code === code;

test('중계 모드(대화): 자식 env에 ANTHROPIC_BASE_URL과 방식에 맞는 가짜 자격 하나가 들어가고 init 자격 출처 대조가 그대로 성립한다', async () => {
  const launcher = new SpawnLauncher(fakeBin);
  const chat = lane(launcher, RELAY);
  assert.equal((await chat.run(request(), signal())).status, 'succeeded');
  let env = await seenEnv();
  assert.equal(env.ANTHROPIC_BASE_URL, RELAY);
  assert.deepEqual(credentialEnvs(env), ['CLAUDE_CODE_OAUTH_TOKEN']);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, RELAY_PLACEHOLDERS.subscription);
  // 방식 표시를 바꾸면 다음 실행부터 API 키 자리에 가짜 값이 들어가고 init apiKeySource(ANTHROPIC_API_KEY)와 맞는다.
  await install({ method: 'api' });
  assert.equal((await chat.run(request(), signal())).status, 'succeeded');
  env = await seenEnv();
  assert.equal(env.ANTHROPIC_BASE_URL, RELAY);
  assert.deepEqual(credentialEnvs(env), ['ANTHROPIC_API_KEY']);
  assert.equal(env.ANTHROPIC_API_KEY, RELAY_PLACEHOLDERS.api);
  assert.equal(launcher.specs.length, 2);
});

test('중계 모드 없음: 지금처럼 진짜 자격을 넣고 ANTHROPIC_BASE_URL은 없다', async () => {
  await install({ method: 'subscription', token: TOKEN });
  const launcher = new SpawnLauncher(fakeBin);
  assert.equal((await lane(launcher).run(request(), signal())).status, 'succeeded');
  const env = await seenEnv();
  assert.equal('ANTHROPIC_BASE_URL' in env, false);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, TOKEN);
});

test('중계 모드 거절: 볼륨에 진짜 자격이 남아 있거나 방식 표시가 틀리면 모델 CLI를 띄우지 않는다', async () => {
  const launcher = new SpawnLauncher(fakeBin);
  const chat = lane(launcher, RELAY);
  await install({ method: 'subscription', token: TOKEN });
  assert.equal((await chat.run(request(), signal())).status, 'failed');
  await install({ method: 'api', apiKey: 'fixture-worker-api-key-0123456789abcdef' });
  assert.equal((await chat.run(request(), signal())).status, 'failed');
  await install({ method: 'bogus' });
  assert.equal((await chat.run(request(), signal())).status, 'failed');
  assert.equal(launcher.specs.length, 0);
  // 자리 표시값(unset)은 자격이 없는 것과 같다.
  await install({ method: 'subscription', token: 'unset', apiKey: 'unset' });
  assert.equal((await chat.run(request(), signal())).status, 'succeeded');
  const credential = new RelayMethodCredential({ subscription: join(dir, 'CLAUDE_CODE_OAUTH_TOKEN'), api: join(dir, 'ANTHROPIC_API_KEY') },
    join(dir, 'CLAUDE_AUTH_METHOD'), [], RELAY);
  await install({ method: 'subscription', token: TOKEN });
  await assert.rejects(credential.forRun(), relayCode('credential_present_in_relay_mode'));
  assert.equal(await credential.ready(), false);
});

test('중계 모드 새 판 요청: 계정 묶음 대조에 쓸 자격이 작업자에 없어 selection_unsupported로 모델 호출 없이 not_run이다', async () => {
  const launcher = new SpawnLauncher(fakeBin);
  const chosen: ExecutionSelection = { account: 'main', credentialRevision: 'r7', method: 'subscription', runId: randomUUID() };
  const result = await lane(launcher, RELAY).run(workerRequestV3(job(), [{ from: 'owner', text: '상태' }], { surface: 'speech', earlierPurged: false }, chosen), signal());
  assert.deepEqual(result, { status: 'not_run', stopped: true, refusal: 'selection_unsupported' });
  assert.equal(launcher.specs.length, 0);
  const credential = new RelayMethodCredential({ subscription: join(dir, 'a'), api: join(dir, 'b') }, join(dir, 'CLAUDE_AUTH_METHOD'), [], RELAY);
  await assert.rejects(credential.forRun(chosen), (error: unknown) => error instanceof SelectionRefused && error.refusal === 'selection_unsupported');
});

test('ANTHROPIC_BASE_URL은 공통부만 넣는다: 어댑터가 넣으면 env_not_allowed이고, 자격이 중계 주소를 싣지 않으면 넣지 않는다', async () => {
  assert.ok(BASE_ENV_NAMES.includes('ANTHROPIC_BASE_URL'));
  const adapter = { envNames: ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN'], credentialEnv: 'CLAUDE_CODE_OAUTH_TOKEN' } as unknown as ChatAdapter;
  const credential: RunCredential = { value: RELAY_PLACEHOLDERS.subscription, method: 'subscription', secrets: [RELAY_PLACEHOLDERS.subscription] };
  const plan = { args: [], env: { CLAUDE_CODE_OAUTH_TOKEN: credential.value!, ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' } } as unknown as AdapterRun;
  await assert.rejects(assertLaunchSafe(adapter, plan, plan.env, credential, null), { message: 'env_not_allowed' });
  const dirs = { root: base, home: base, config: base, workspace: base, run: base, tmp: base };
  assert.equal('ANTHROPIC_BASE_URL' in baseEnvironment(dirs, 'job'), false);
  assert.equal(baseEnvironment(dirs, 'job', undefined, RELAY).ANTHROPIC_BASE_URL, RELAY);
});

test('MODEL_RELAY_URL 모양: http://<IPv4>:<포트> 정규형만 받는다', () => {
  assert.equal(modelRelayUrl(RELAY), RELAY);
  assert.equal(modelRelayUrl('http://10.43.0.29:8083'), 'http://10.43.0.29:8083');
  for (const bad of ['https://10.43.0.30:8083', 'http://10.43.0.30', 'http://10.43.0.30:80', 'http://10.43.0.30:8083/', 'http://10.43.0.30:8083/v1',
    'http://10.43.0.30:8083?x=1', 'http://u:p@10.43.0.30:8083', 'http://010.43.0.30:8083', 'http://10.43.30:8083', 'http://model-relay-task:8083',
    'http://[::1]:8083', 'http://10.43.0.30:99999', 'HTTP://10.43.0.30:8083', '10.43.0.30:8083', 'not a url']) {
    assert.throws(() => modelRelayUrl(bad), relayCode('config_invalid:MODEL_RELAY_URL'), bad);
  }
});

test('작업자 설정: MODEL_RELAY_URL이 없으면 지금 동작, 있으면 중계 모드이고 방식 고르기를 알리지 않으며, 잘못된 값과 Codex 프로필은 기동 거절이다', () => {
  const pem = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const env = { WORKER_EXECUTOR: 'claude', WORKER_MODEL: MODEL, WORKER_CREDENTIAL_DIR: '/run/worker-credential', WORKER_CREDENTIAL_KEY: 'CLAUDE_CODE_OAUTH_TOKEN',
    WORKER_NONCE_DIR: '/var/lib/worker/nonces', WORKER_CONTROL_PUBLIC_KEY: pem };
  const plain = workerConfig(env);
  assert.equal(plain.modelRelay, undefined);
  assert.equal(acceptsExecutionSelection(plain), true);
  assert.equal(workerConfig({ ...env, MODEL_RELAY_URL: ' ' }).modelRelay, undefined, '빈 값은 미설정');
  const relay = workerConfig({ ...env, MODEL_RELAY_URL: RELAY });
  assert.equal(relay.modelRelay, RELAY);
  assert.equal(acceptsExecutionSelection(relay), false);
  assert.throws(() => workerConfig({ ...env, MODEL_RELAY_URL: 'http://model-relay:8083' }), relayCode('config_invalid:MODEL_RELAY_URL'));
  const codex = { ...env, WORKER_EXECUTOR: 'codex', WORKER_CREDENTIAL_KEY: 'CODEX_AUTH_JSON', WORKER_MODEL: 'cli-default', CODEX_HOME: '/var/lib/worker/codex' };
  assert.equal(workerConfig(codex).modelRelay, undefined);
  assert.throws(() => workerConfig({ ...codex, MODEL_RELAY_URL: RELAY }), relayCode('config_invalid:MODEL_RELAY_URL'));
});
