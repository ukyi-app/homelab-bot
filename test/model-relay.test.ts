import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { RELAY_PLACEHOLDERS } from '../src/credentials.js';
import { MODEL_RELAY_UPSTREAM, relayConfig, relayServer } from '../src/model-relay.js';
import type { RelayConfig } from '../src/model-relay.js';
import { WorkerStartError } from '../src/worker-state.js';

// 모델 API 중계(O27). 업스트림은 시험 안에서 띄운 loopback 가짜 서버다. 자격은 누가 봐도 가짜인 값이다.
// 작업자는 가짜 자격(RELAY_PLACEHOLDERS)을 보내고, 중계가 볼륨의 "진짜" 자격(여기서는 fixture 값)으로 바꾼다.
const TOKEN = 'fixture-relay-subscription-token-0123456789';
const API_KEY = 'fixture-relay-api-key-ABCDEFGHIJKLMNOP';
const MODEL = 'claude-opus-5-5';
const OK_BODY = { model: MODEL, max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }],
  tools: [{ name: 'StructuredOutput', description: 'd', input_schema: { type: 'object' } }] };

interface Seen { method: string; url: string; headers: IncomingHttpHeaders; body: string }
let base: string;
let dir: string;
let upstream: Server;
let seen: Seen[];
// 업스트림이 응답을 어떻게 낼지. hold가 있으면 첫 조각을 보낸 뒤 그 약속이 풀릴 때까지 끝내지 않는다.
let respond: (req: IncomingMessage, res: ServerResponse) => void;
let relay: Server;
let relayPort: number;
let logs: Record<string, unknown>[];
const config = (over: Partial<RelayConfig> = {}): RelayConfig => ({ lane: 'task', credentialDir: dir, models: [MODEL], ...over });

before(async () => { await mkdir('.local', { recursive: true }); });
beforeEach(async () => {
  base = resolve(await mkdtemp('.local/relay-'));
  dir = join(base, 'credential');
  await mkdir(dir);
  await install({ method: 'subscription' });
  seen = [];
  respond = (_req, res) => { res.writeHead(200, { 'content-type': 'application/json', 'x-upstream': 'yes' }).end('{"ok":true}'); };
  upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => { seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') }); respond(req, res); });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  logs = [];
  await startRelay(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`);
});
afterEach(async () => {
  relay.closeAllConnections(); upstream.closeAllConnections();
  await Promise.all([new Promise(done => relay.close(done)), new Promise(done => upstream.close(done))]);
  await rm(base, { recursive: true, force: true });
});
after(() => {});
async function startRelay(origin: string, over: Partial<RelayConfig> = {}) {
  relay = relayServer(config(over), { upstream: origin, homes: [], log: fields => logs.push(fields) });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  relayPort = (relay.address() as AddressInfo).port;
}
// null이면 그 파일을 두지 않는다. Secret 저장소처럼 끝에 줄바꿈을 붙인다.
async function install(files: { method?: string | null; token?: string | null; apiKey?: string | null }) {
  const values = { CLAUDE_AUTH_METHOD: files.method, CLAUDE_CODE_OAUTH_TOKEN: files.token === undefined ? TOKEN : files.token,
    ANTHROPIC_API_KEY: files.apiKey === undefined ? API_KEY : files.apiKey };
  for (const [name, value] of Object.entries(values)) {
    await rm(join(dir, name), { force: true });
    if (value !== null && value !== undefined) await writeFile(join(dir, name), `${value}\n`);
  }
}
const SUBSCRIPTION_HEADERS = { authorization: `Bearer ${RELAY_PLACEHOLDERS.subscription}`, 'anthropic-version': '2023-06-01',
  'anthropic-beta': 'oauth-2025-04-20,fixture-beta' };
const API_HEADERS = { 'x-api-key': RELAY_PLACEHOLDERS.api, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'fixture-beta' };
interface Reply { status: number; headers: IncomingHttpHeaders; text: string; reason: string | null }
// node:http로 직접 보낸다(fetch는 헤더·경로를 고쳐 보낼 수 있다).
function call(path: string, options: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}): Promise<Reply> {
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port: relayPort, path, method: options.method ?? 'POST',
      headers: { 'content-type': 'application/json', ...(options.headers ?? SUBSCRIPTION_HEADERS) } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk as Buffer));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let reason: string | null = null;
        try { reason = /^model_relay:(.+)$/.exec((JSON.parse(text) as { error?: { message?: string } }).error?.message ?? '')?.[1] ?? null; } catch { /* 업스트림 본문 */ }
        done({ status: res.statusCode!, headers: res.headers, text, reason });
      });
    });
    req.on('error', fail);
    req.end(options.body ?? (options.method === 'GET' ? undefined : JSON.stringify(OK_BODY)));
  });
}
const post = (body: unknown, headers: Record<string, string> = SUBSCRIPTION_HEADERS) => call('/v1/messages?beta=true', { headers, body: JSON.stringify(body) });
const refusedWith = (reply: Reply, status: number, reason: string, label = reason) => {
  assert.equal(reply.status, status, label);
  assert.equal(reply.reason, reason, label);
};

test('자격 교체(구독): 받은 가짜 authorization은 업스트림에 없고 볼륨의 토큰 하나만 authorization으로 간다', async () => {
  const reply = await call('/v1/messages?beta=true', { headers: { ...SUBSCRIPTION_HEADERS, 'x-stainless-lang': 'js' } });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers['x-upstream'], 'yes');
  assert.equal(seen.length, 1);
  const sent = seen[0]!;
  assert.equal(sent.url, '/v1/messages?beta=true');
  assert.equal(sent.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(sent.headers['x-api-key'], undefined);
  // beta·version 등 자격 아닌 헤더는 그대로 간다(OAuth beta 값을 중계가 고치지 않는다).
  assert.equal(sent.headers['anthropic-beta'], 'oauth-2025-04-20,fixture-beta');
  assert.equal(sent.headers['anthropic-version'], '2023-06-01');
  assert.equal(sent.headers['x-stainless-lang'], 'js');
  assert.equal(JSON.stringify(sent.headers).includes(RELAY_PLACEHOLDERS.subscription), false);
  assert.deepEqual(JSON.parse(sent.body), OK_BODY);
});

test('자격 교체(API): 방식 표시가 api면 받은 가짜 x-api-key 대신 볼륨의 API 키 하나만 x-api-key로 간다', async () => {
  await install({ method: 'api' });
  const reply = await call('/v1/messages/count_tokens', { headers: API_HEADERS });
  assert.equal(reply.status, 200);
  const sent = seen[0]!;
  assert.equal(sent.url, '/v1/messages/count_tokens');
  assert.equal(sent.headers['x-api-key'], API_KEY);
  assert.equal(sent.headers.authorization, undefined);
  assert.equal(JSON.stringify(sent.headers).includes(RELAY_PLACEHOLDERS.api), false);
});

test('방식 표시 전환: 파일을 바꾸면 재시작 없이 다음 요청부터 자격과 받는 헤더 종류가 바뀐다', async () => {
  assert.equal((await post(OK_BODY)).status, 200);
  assert.equal(seen[0]!.headers.authorization, `Bearer ${TOKEN}`);
  await install({ method: 'api' });
  assert.equal((await post(OK_BODY, API_HEADERS)).status, 200);
  assert.equal(seen[1]!.headers['x-api-key'], API_KEY);
  assert.equal(seen[1]!.headers.authorization, undefined);
  // 옛 방식의 헤더로 오면 이제 거절한다.
  refusedWith(await post(OK_BODY), 403, 'credential_kind_mismatch');
  await install({ method: 'subscription' });
  assert.equal((await post(OK_BODY)).status, 200);
  assert.equal(seen[2]!.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(seen.length, 3);
});

test('자격 헤더 종류 불일치: 방식과 다른 헤더, 두 헤더 함께, 헤더 없음은 업스트림 0건으로 403이다', async () => {
  refusedWith(await post(OK_BODY, API_HEADERS), 403, 'credential_kind_mismatch', '구독인데 x-api-key');
  refusedWith(await post(OK_BODY, { ...SUBSCRIPTION_HEADERS, 'x-api-key': 'fixture-other-key-0123456789' }), 403, 'credential_kind_mismatch', '두 헤더');
  refusedWith(await post(OK_BODY, { 'anthropic-version': '2023-06-01' }), 403, 'credential_kind_mismatch', '헤더 없음');
  await install({ method: 'api' });
  refusedWith(await post(OK_BODY), 403, 'credential_kind_mismatch', 'API인데 authorization');
  assert.equal(seen.length, 0);
});

test('경로·메서드·쿼리: 허용 밖은 업스트림 0건으로 각자의 사유로 403이다', async () => {
  const cases: [string, string, string][] = [
    ['POST', '/v1/files', 'path_not_allowed'],
    ['POST', '/v1/messages/batches', 'path_not_allowed'],
    ['GET', '/v1/models', 'path_not_allowed'],
    ['POST', '/v1/messages/', 'path_not_allowed'],
    ['POST', '/v1/%6Dessages', 'path_not_allowed'],
    ['POST', '//evil.example/v1/messages', 'path_not_allowed'],
    ['POST', '/api/hello', 'path_not_allowed'],
    ['GET', '/v1/messages', 'method_not_allowed'],
    ['PUT', '/v1/messages/count_tokens', 'method_not_allowed'],
    ['POST', '/v1/messages?beta=true&foo=1', 'query_not_allowed'],
    ['POST', '/v1/messages?Beta=true', 'query_not_allowed'],
  ];
  for (const [method, path, reason] of cases) refusedWith(await call(path, { method }), 403, reason, `${method} ${path}`);
  assert.equal(seen.length, 0);
  // 같은 키 beta 여럿은 받는다.
  assert.equal((await call('/v1/messages?beta=true&beta=true')).status, 200);
  assert.equal(seen[0]!.url, '/v1/messages?beta=true&beta=true');
});

test('본문 거절: mcp_servers·container·서버 도구·허용 밖 모델·URL 출처는 각자의 사유로 403이고 업스트림 0건이다', async () => {
  const webFetch = { type: 'web_fetch_20250910', name: 'web_fetch' };
  const urlImage = { type: 'image', source: { type: 'url', url: 'https://example.invalid/x.png' } };
  const cases: [string, unknown, string][] = [
    ['mcp_servers', { ...OK_BODY, mcp_servers: [{ type: 'url', url: 'https://example.invalid/mcp', name: 'x' }] }, 'mcp_servers_present'],
    ['mcp_servers null도 키가 있으면', { ...OK_BODY, mcp_servers: null }, 'mcp_servers_present'],
    ['container', { ...OK_BODY, container: 'container_fixture' }, 'container_present'],
    ['서버 도구', { ...OK_BODY, tools: [...OK_BODY.tools, webFetch] }, 'tool_not_custom'],
    ['MCP 도구 묶음', { ...OK_BODY, tools: [{ type: 'mcp_toolset', mcp_server_name: 'x' }] }, 'tool_not_custom'],
    ['tools가 배열이 아님', { ...OK_BODY, tools: { type: 'custom' } }, 'tool_not_custom'],
    ['메시지 안 도구 정의', { ...OK_BODY, messages: [{ role: 'user', content: [{ type: 'tool_addition', tool: { type: 'tool_definition', definition: webFetch } }] }] }, 'tool_not_custom'],
    ['허용 밖 모델', { ...OK_BODY, model: 'claude-haiku-4-5' }, 'model_not_allowed'],
    ['모델 없음', { ...OK_BODY, model: undefined }, 'model_not_allowed'],
    ['URL 이미지', { ...OK_BODY, messages: [{ role: 'user', content: [urlImage] }] }, 'url_source'],
    ['도구 결과 안 URL 문서', { ...OK_BODY, messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'document', source: { type: 'url', url: 'https://example.invalid/a.pdf' } }] }] }] }, 'url_source'],
    ['system 안 URL 이미지', { ...OK_BODY, system: [urlImage] }, 'url_source'],
  ];
  for (const [label, body, reason] of cases) refusedWith(await post(body), 403, reason, label);
  assert.equal(seen.length, 0);
});

test('본문 대조군: type 없음·null·custom 도구, 메시지 안 사용자 정의 도구 정의, base64 이미지, 도구 입력 속 url 모양은 통과한다', async () => {
  const body = { ...OK_BODY, tools: [{ name: 'a', input_schema: {} }, { type: null, name: 'b', input_schema: {} }, { type: 'custom', name: 'c', input_schema: {} },
    { name: 'DeferredToolPlaceholder', defer_loading: true, input_schema: {} }],
    messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      { type: 'tool_addition', tool: { type: 'tool_definition', definition: { name: 'd', input_schema: {} } } }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { source: { type: 'url', url: 'https://example.invalid' } } }] }] };
  assert.equal((await post(body)).status, 200);
  assert.deepEqual(JSON.parse(seen[0]!.body), body);
});

test('같은 키 중복: 업스트림에는 검사한 객체를 다시 직렬화한 본문만 가서 앞쪽 값으로 검사를 건너뛰지 못한다', async () => {
  // JSON.parse는 마지막 값을 쓴다. 업스트림 파서가 첫 값을 쓰더라도 원문을 넘기지 않으므로 앞의 값은 사라진다.
  const evilFirst = `{"model":"claude-evil-9-9","tools":[{"type":"web_fetch_20250910","name":"web_fetch"}],"model":"${MODEL}","tools":[],"max_tokens":16,"messages":[{"role":"user","content":"hi"}]}`;
  assert.equal((await call('/v1/messages', { body: evilFirst })).status, 200);
  const sent = seen[0]!.body;
  assert.equal(sent.includes('claude-evil'), false);
  assert.equal(sent.includes('web_fetch'), false);
  assert.deepEqual(JSON.parse(sent), { model: MODEL, tools: [], max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] });
  // 뒤쪽 값이 허용 밖이면 그 값으로 거절한다.
  refusedWith(await call('/v1/messages', { body: `{"model":"${MODEL}","model":"claude-evil-9-9","messages":[]}` }), 403, 'model_not_allowed');
  refusedWith(await call('/v1/messages', { body: `{"model":"${MODEL}","mcp_servers":[],"messages":[]}` }), 403, 'mcp_servers_present');
  assert.equal(seen.length, 1);
});

test('깨진 본문: JSON이 아님·객체가 아님·잘못된 UTF-8은 400이고 업스트림 0건이다', async () => {
  refusedWith(await call('/v1/messages', { body: '{"model":' }), 400, 'body_invalid_json', '잘림');
  refusedWith(await call('/v1/messages', { body: '' }), 400, 'body_invalid_json', '빈 본문');
  refusedWith(await call('/v1/messages', { body: Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]) }), 400, 'body_invalid_json', '잘못된 UTF-8');
  refusedWith(await call('/v1/messages', { body: '[1]' }), 400, 'body_not_object', '배열');
  refusedWith(await call('/v1/messages', { body: 'null' }), 400, 'body_not_object', 'null');
  assert.equal(seen.length, 0);
});

test('스트리밍: 업스트림 첫 조각이 응답이 끝나기 전에 작업자에게 닿는다', async () => {
  let release!: () => void;
  const held = new Promise<void>(done => { release = done; });
  respond = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: message_start\ndata: {}\n\n');
    void held.then(() => res.end('event: message_stop\ndata: {}\n\n'));
  };
  const first = await new Promise<{ chunk: string; rest: Promise<string> }>((done, fail) => {
    const req = request({ host: '127.0.0.1', port: relayPort, path: '/v1/messages?beta=true', method: 'POST',
      headers: { 'content-type': 'application/json', ...SUBSCRIPTION_HEADERS } }, res => {
      res.once('data', chunk => {
        const parts: string[] = [];
        const rest = new Promise<string>(end => { res.on('data', more => parts.push(String(more))); res.on('end', () => end(parts.join(''))); });
        done({ chunk: String(chunk), rest });
      });
    });
    req.on('error', fail);
    req.end(JSON.stringify(OK_BODY));
  });
  // 업스트림은 아직 응답을 끝내지 않았다(release 전).
  assert.equal(first.chunk, 'event: message_start\ndata: {}\n\n');
  release();
  assert.equal(await first.rest, 'event: message_stop\ndata: {}\n\n');
});

test('/healthz: 모델을 부르지 않고 자격이 모양대로면 200, 방식 표시가 틀리거나 고른 자격이 없으면 503이다', async () => {
  assert.equal((await call('/healthz', { method: 'GET' })).status, 200);
  await install({ method: 'bogus' });
  assert.equal((await call('/healthz', { method: 'GET' })).status, 503);
  await install({ method: 'api', apiKey: 'unset' });
  assert.equal((await call('/healthz', { method: 'GET' })).status, 503);
  await install({ method: null });
  assert.equal((await call('/healthz', { method: 'GET' })).status, 200, '방식 표시 없음은 구독');
  assert.equal(seen.length, 0);
  // 자격을 못 읽으면 모델 요청은 503이다(다른 방식으로 몰래 돌지 않는다).
  await install({ method: 'subscription', token: 'unset' });
  refusedWith(await post(OK_BODY), 503, 'credential_unavailable');
  assert.equal(seen.length, 0);
});

test('업스트림 연결 실패는 502다', async () => {
  const dead = createServer();
  dead.listen(0, '127.0.0.1');
  await once(dead, 'listening');
  const port = (dead.address() as AddressInfo).port;
  await new Promise(done => dead.close(done));
  relay.closeAllConnections();
  await new Promise(done => relay.close(done));
  await startRelay(`http://127.0.0.1:${port}`);
  refusedWith(await post(OK_BODY), 502, 'upstream_unreachable');
});

test('로그: 레인·방식·경로·상태·크기·사유만 남고 헤더 값·본문·모르는 키 이름·거절된 경로 원문은 없다', async () => {
  await post({ ...OK_BODY, zz_unknown_key_mark: '본문표식-비공개' });
  await call('/v1/zz-path-mark', {});
  await post({ ...OK_BODY, mcp_servers: [{ url: 'https://zz-host-mark.invalid' }] });
  const text = JSON.stringify(logs);
  for (const mark of [TOKEN, API_KEY, RELAY_PLACEHOLDERS.subscription, 'Bearer', 'fixture-beta', 'zz_unknown_key_mark', '본문표식-비공개', 'zz-path-mark', 'zz-host-mark'])
    assert.equal(text.includes(mark), false, mark);
  const fields = new Set(logs.flatMap(entry => Object.keys(entry)));
  assert.deepEqual([...fields].sort(), ['event', 'lane', 'level', 'method', 'path', 'reason', 'requestBytes', 'responseBytes', 'status']);
  assert.deepEqual(logs.map(entry => [entry.path, entry.status, entry.reason ?? null]),
    [['/v1/messages', 200, null], ['other', 403, 'path_not_allowed'], ['/v1/messages', 403, 'mcp_servers_present']]);
  assert.equal(logs[0]!.method, 'subscription');
  assert.equal(logs[0]!.lane, 'task');
});

test('기동 설정: 레인은 chat·task만, 허용 모델은 비면 안 되고 모델 ID 모양이어야 하며, 자격 폴더는 절대 경로다', () => {
  const env = { MODEL_RELAY_LANE: 'chat', MODEL_RELAY_CREDENTIAL_DIR: '/run/model-relay-credential', MODEL_RELAY_MODELS: ` ${MODEL} ,claude-sonnet-5-5` };
  assert.deepEqual(relayConfig(env), { lane: 'chat', credentialDir: '/run/model-relay-credential', models: [MODEL, 'claude-sonnet-5-5'] });
  const refused = (over: Record<string, string | undefined>, code: string) =>
    assert.throws(() => relayConfig({ ...env, ...over }), (error: unknown) => error instanceof WorkerStartError && error.code === code, code);
  refused({ MODEL_RELAY_LANE: 'review' }, 'config_invalid:MODEL_RELAY_LANE');
  refused({ MODEL_RELAY_LANE: 'Chat' }, 'config_invalid:MODEL_RELAY_LANE');
  refused({ MODEL_RELAY_LANE: undefined }, 'config_missing:MODEL_RELAY_LANE');
  refused({ MODEL_RELAY_MODELS: '' }, 'config_missing:MODEL_RELAY_MODELS');
  refused({ MODEL_RELAY_MODELS: ' , ' }, 'config_invalid:MODEL_RELAY_MODELS');
  refused({ MODEL_RELAY_MODELS: `${MODEL},` }, 'config_invalid:MODEL_RELAY_MODELS');
  refused({ MODEL_RELAY_MODELS: 'opus' }, 'config_invalid:MODEL_RELAY_MODELS');
  refused({ MODEL_RELAY_CREDENTIAL_DIR: 'relative/dir' }, 'config_invalid:MODEL_RELAY_CREDENTIAL_DIR');
  // 업스트림은 설정이 아니다. env에 넣어도 설정에 실리지 않는다.
  assert.equal('upstream' in relayConfig({ ...env, MODEL_RELAY_UPSTREAM: 'http://127.0.0.1:1' }), false);
  assert.equal(MODEL_RELAY_UPSTREAM, 'https://api.anthropic.com');
});
