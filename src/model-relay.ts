import { createServer, request as httpRequest, Agent as HttpAgent } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, Server, ServerResponse } from 'node:http';
import { request as httpsRequest, Agent as HttpsAgent } from 'node:https';
import { isAbsolute, join, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { API_KEY_FILE, METHOD_FILE, MethodEnvCredential, SUBSCRIPTION_TOKEN_FILE } from './credentials.js';
import type { CredentialMethod } from './credentials.js';
import { CLAUDE_MODEL_ID } from './executor-profiles.js';
import { WorkerStartError, assertNotPersonal } from './worker-state.js';

// 모델 API 중계(O27). 샌드박스 작업자의 모델 CLI가 ANTHROPIC_BASE_URL로 이 중계를 부르고, 중계가 그 레인의 자격으로
// 고정 업스트림에 보낸다. 작업자는 진짜 자격을 쥐지 않고(가짜 값), 프록시 허용 목록에서 모델 호스트가 빠진다.
// 경계는 넷이다:
// - 경로·메서드·쿼리: POST /v1/messages, POST /v1/messages/count_tokens, 쿼리 키 beta만. 파일 업로드 같은 저장형 API를 닫는다.
// - 자격: 받은 authorization·x-api-key를 버리고 방식 표시가 고른 자격 하나를 넣는다. 받은 헤더 종류가 방식과 다르면 거절한다
//   (구독 방식의 anthropic-beta OAuth 값을 중계가 고치지 않으려면 CLI가 같은 방식으로 불러야 한다).
// - 본문: 레인 자격으로 바깥 URL에 닿는 기능(MCP 커넥터, 서버 도구, 컨테이너, URL 출처 이미지·문서)과 허용 밖 모델을 거절한다.
//   검사한 객체를 다시 직렬화해 보낸다. 원문을 그대로 넘기면 같은 키 중복처럼 우리 파서와 업스트림 파서가 다르게 읽는 본문으로
//   검사를 건너뛸 수 있다.
// - 업스트림: 운영 진입점(model-relay-main)이 고정 값만 넘긴다. 요청의 Host·프록시 env를 따르지 않는다(Agent를 직접 만든다).
// 로그에는 레인·방식·경로(허용 경로만)·상태·크기·사유 코드만 남긴다. 헤더 값, 본문, 모르는 키 이름은 남기지 않는다.

export const MODEL_RELAY_UPSTREAM = 'https://api.anthropic.com';
export const MODEL_RELAY_LANES = ['chat', 'task'] as const;
export type RelayLane = (typeof MODEL_RELAY_LANES)[number];
export const MODEL_RELAY_ENV = ['MODEL_RELAY_LANE', 'MODEL_RELAY_CREDENTIAL_DIR', 'MODEL_RELAY_MODELS'] as const;
export const MODEL_RELAY_PATHS: readonly string[] = Object.freeze(['/v1/messages', '/v1/messages/count_tokens']);
export const MODEL_RELAY_HEALTH_PATH = '/healthz';
const ALLOWED_QUERY_KEYS: readonly string[] = Object.freeze(['beta']);
// Messages API의 요청 크기 상한(32MB)과 같다. 넘는 본문은 업스트림도 받지 않는다.
export const RELAY_BODY_LIMIT = 32 * 1024 * 1024;
// 스트리밍 응답이 길 수 있어 전체 시간이 아니라 소켓이 조용한 시간만 본다.
const UPSTREAM_IDLE_MS = 10 * 60_000;

// 거절 사유 코드와 HTTP 상태. 403은 정책 거절, 400·413은 본문 모양, 502·503은 중계 쪽 문제다.
export const RELAY_REFUSALS = Object.freeze({
  path_not_allowed: 403, method_not_allowed: 403, query_not_allowed: 403, credential_kind_mismatch: 403,
  mcp_servers_present: 403, container_present: 403, tool_not_custom: 403, model_not_allowed: 403, url_source: 403,
  body_invalid_json: 400, body_not_object: 400, body_too_large: 413,
  credential_unavailable: 503, upstream_unreachable: 502,
} as const);
export type RelayRefusal = keyof typeof RELAY_REFUSALS;

export interface RelayConfig { lane: RelayLane; credentialDir: string; models: readonly string[] }
// 값은 오류에 싣지 않는다. env 이름과 사유 코드만이다.
export function relayConfig(env: Record<string, string | undefined>): RelayConfig {
  const missing = MODEL_RELAY_ENV.filter(name => !env[name]?.trim());
  if (missing.length) throw new WorkerStartError(`config_missing:${missing.join(',')}`);
  const lane = env.MODEL_RELAY_LANE!.trim();
  if (!(MODEL_RELAY_LANES as readonly string[]).includes(lane)) throw new WorkerStartError('config_invalid:MODEL_RELAY_LANE');
  const dir = env.MODEL_RELAY_CREDENTIAL_DIR!.trim();
  if (!isAbsolute(dir)) throw new WorkerStartError('config_invalid:MODEL_RELAY_CREDENTIAL_DIR');
  // 빈 항목(쉼표만, 끝 쉼표)도 오타일 수 있어 거절한다. 모델 ID는 작업자 WORKER_MODEL과 같은 모양 규칙이다.
  const models = env.MODEL_RELAY_MODELS!.split(',').map(model => model.trim());
  if (models.some(model => !CLAUDE_MODEL_ID.test(model))) throw new WorkerStartError('config_invalid:MODEL_RELAY_MODELS');
  return { lane: lane as RelayLane, credentialDir: resolve(dir), models: Object.freeze([...new Set(models)]) };
}

// 작업자와 같은 파일 이름·같은 읽기 규칙(방식 표시 기본값, 자리 표시값, 모양 검사, 앞뒤 공백)을 쓴다. 계정 묶음은 읽지 않는다.
export function relayCredential(dir: string, homes: readonly string[]): MethodEnvCredential {
  return new MethodEnvCredential({ subscription: join(dir, SUBSCRIPTION_TOKEN_FILE), api: join(dir, API_KEY_FILE) }, join(dir, METHOD_FILE), homes);
}

// 받은 헤더 중 업스트림에 넘기지 않는 것. 자격(덮어쓴다), hop-by-hop, 다시 계산하는 본문 헤더, 경로·출처 정보다.
// anthropic-beta·anthropic-version 등 나머지는 그대로 넘긴다(공식 게이트웨이 문서: beta 값을 목록으로 고정하지 말 것).
const DROPPED_REQUEST_HEADERS = new Set(['authorization', 'x-api-key', 'host', 'connection', 'keep-alive', 'proxy-connection',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect', 'content-length', 'content-type', 'content-encoding',
  'cookie', 'forwarded', 'via', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto']);
const DROPPED_RESPONSE_HEADERS = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade']);
// Connection 헤더가 이름을 댄 헤더도 그 연결에만 쓰는 헤더다(RFC 9110 7.6.1).
const connectionNamed = (headers: IncomingHttpHeaders): Set<string> =>
  new Set(String(headers.connection ?? '').split(',').map(name => name.trim().toLowerCase()).filter(Boolean));
const CREDENTIAL_HEADER: Readonly<Record<CredentialMethod, 'authorization' | 'x-api-key'>> = Object.freeze({ subscription: 'authorization', api: 'x-api-key' });

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
class Refused extends Error { constructor(readonly reason: RelayRefusal) { super(reason); } }

// 내용 블록 배열에서 URL 출처 이미지·문서를 찾는다. 업스트림이 그 URL을 가져가므로 쿼리에 실은 내용이 바깥으로 나간다.
// 도구 결과의 내용과 content 출처 문서는 같은 블록 배열이라 따라 내려간다. tool_use.input 같은 임의 JSON은 보지 않는다
// (작업 내용에 같은 모양 문자열이 있어도 대화가 막히지 않게).
function hasUrlSource(blocks: unknown): boolean {
  const stack: unknown[] = [blocks];
  while (stack.length) {
    const current = stack.pop();
    if (!Array.isArray(current)) continue;
    for (const block of current) {
      if (!isRecord(block)) continue;
      const source = block.source;
      if ((block.type === 'image' || block.type === 'document') && isRecord(source)) {
        if (source.type === 'url') return true;
        if (source.type === 'content') stack.push(source.content);
      }
      if (block.type === 'tool_result') stack.push(block.content);
    }
  }
  return false;
}

// 사용자 정의 도구만 받는다. Messages API에서 type은 선택이고 없거나 null이면 사용자 정의 도구다(API 참조 BetaTool
// "type: optional \"custom\" or null"). 고정 CLI 2.1.308은 type을 싣지 않는다 [실측: 로컬 가짜 업스트림, 대화·작업 레인 도구 전부].
// 서버 도구·MCP 도구 묶음·클라이언트 도구 묶음은 늘 다른 type 값을 가진다.
const customTool = (tool: unknown): boolean => isRecord(tool) && (tool.type === undefined || tool.type === null || tool.type === 'custom');
// 대화 중간에 도구를 더하는 블록(tool_addition)은 tools 항목과 같은 정의를 tool_definition으로 실을 수 있다(inline-tools 베타).
// 메시지·압축 블록 어디에 있든 같은 규칙으로 본다. 그 밖의 임의 JSON(도구 입력 등)에 같은 모양이 있어도 막힌다(닫힌 쪽 실패).
function inlineServerTool(body: Record<string, unknown>): boolean {
  const stack: unknown[] = [body.messages, body.system];
  while (stack.length) {
    const current = stack.pop();
    // 큰 배열을 펼쳐 넘기면 인자 수 한도에 걸린다. 하나씩 넣는다.
    if (Array.isArray(current)) { for (const item of current) stack.push(item); continue; }
    if (!isRecord(current)) continue;
    if (current.type === 'tool_definition' && !customTool(current.definition)) return true;
    for (const value of Object.values(current)) stack.push(value);
  }
  return false;
}

// 본문 정책. 거절 순서가 사유 코드의 계약이다(한 본문이 여럿에 걸리면 앞의 것).
export function bodyRefusal(body: Record<string, unknown>, models: readonly string[]): RelayRefusal | null {
  if (Object.hasOwn(body, 'mcp_servers')) return 'mcp_servers_present';
  if (Object.hasOwn(body, 'container')) return 'container_present';
  if (Object.hasOwn(body, 'tools')) {
    const tools = body.tools;
    if (!Array.isArray(tools) || !tools.every(customTool)) return 'tool_not_custom';
  }
  if (inlineServerTool(body)) return 'tool_not_custom';
  if (typeof body.model !== 'string' || !models.includes(body.model)) return 'model_not_allowed';
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (hasUrlSource(body.system) || messages.some(message => isRecord(message) && hasUrlSource(message.content))) return 'url_source';
  return null;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > RELAY_BODY_LIMIT) throw new Refused('body_too_large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}
// 잘못된 UTF-8을 대체 문자로 바꿔 읽지 않는다. 다시 직렬화한 본문이 받은 바이트와 다른 뜻이 되지 않게 한다.
const UTF8 = new TextDecoder('utf-8', { fatal: true });
function parseBody(raw: Buffer): Record<string, unknown> {
  let value: unknown;
  // JSON.parse 오류 메시지에는 입력 조각이 실린다. 오류를 밖으로 내지 않는다.
  try { value = JSON.parse(UTF8.decode(raw)); } catch { throw new Refused('body_invalid_json'); }
  if (!isRecord(value)) throw new Refused('body_not_object');
  return value;
}

export interface RelayLog { (fields: Record<string, unknown>): void }
export interface RelayOptions {
  // 업스트림 출처(scheme://host[:port]). 운영 진입점은 MODEL_RELAY_UPSTREAM만 넘긴다. 시험은 로컬 가짜 서버를 넘긴다.
  upstream: string;
  homes: readonly string[];
  log?: RelayLog;
}
export interface RunningRelay { server: Server; close(): Promise<void> }

function upstreamOrigin(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new WorkerStartError('relay_upstream_invalid'); }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== raw || url.username || url.password) throw new WorkerStartError('relay_upstream_invalid');
  return url;
}

export function relayServer(config: RelayConfig, options: RelayOptions): Server {
  assertNotPersonal('MODEL_RELAY_CREDENTIAL_DIR', config.credentialDir, options.homes);
  const upstream = upstreamOrigin(options.upstream);
  const credential = relayCredential(config.credentialDir, options.homes);
  const secure = upstream.protocol === 'https:';
  // 직접 만든 Agent는 HTTPS_PROXY·NODE_USE_ENV_PROXY를 보지 않는다. 업스트림에는 늘 직접 연결한다.
  const agent = secure ? new HttpsAgent({ keepAlive: true }) : new HttpAgent({ keepAlive: true });
  const send = secure ? httpsRequest : httpRequest;
  const log = options.log ?? (() => {});

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const entry: { path: string; method: CredentialMethod | null; requestBytes: number; responseBytes: number } =
      { path: 'other', method: null, requestBytes: 0, responseBytes: 0 };
    const done = (status: number, reason?: RelayRefusal, detail?: string) => log({ level: reason ? 'warn' : 'info', event: 'relay_request',
      lane: config.lane, method: entry.method, path: entry.path, status, requestBytes: entry.requestBytes, responseBytes: entry.responseBytes,
      ...(reason ? { reason } : {}), ...(detail ? { detail } : {}) });
    const refuse = (reason: RelayRefusal, detail?: string) => {
      const status = RELAY_REFUSALS[reason];
      // Messages API 오류 모양으로 답해 CLI가 오류로 읽게 한다. 메시지는 우리 사유 코드뿐이다.
      const type = status === 403 ? 'permission_error' : status >= 500 ? 'api_error' : 'invalid_request_error';
      const payload = JSON.stringify({ type: 'error', error: { type, message: `model_relay:${reason}` } });
      // 본문을 다 받기 전에 거절하면 연결을 닫는다. 남은 본문을 다음 요청으로 읽지 않는다.
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json', ...(req.complete ? {} : { connection: 'close' }) });
      res.end(payload);
      done(status, reason, detail);
    };

    const target = req.url ?? '';
    let url: URL | null = null;
    // origin-form(/로 시작)만 받는다. //host/… 꼴은 파서가 다른 출처로 읽으므로 같은 출처인지도 본다.
    if (target.startsWith('/')) { try { url = new URL(target, 'http://relay.invalid'); } catch { url = null; } }
    if (req.method === 'GET' && url?.host === 'relay.invalid' && url.pathname === MODEL_RELAY_HEALTH_PATH && url.search === '') {
      req.resume();
      res.writeHead(await credential.ready() ? 200 : 503).end();
      return;
    }
    if (!url || url.host !== 'relay.invalid' || !MODEL_RELAY_PATHS.includes(url.pathname)) { req.resume(); refuse('path_not_allowed'); return; }
    entry.path = url.pathname;
    if (req.method !== 'POST') { req.resume(); refuse('method_not_allowed'); return; }
    if ([...url.searchParams.keys()].some(key => !ALLOWED_QUERY_KEYS.includes(key))) { req.resume(); refuse('query_not_allowed'); return; }

    // 방식 표시와 자격은 요청마다 다시 읽는다. 읽은 그 값으로 헤더 종류를 대조하고 같은 값을 넣는다.
    let run: Awaited<ReturnType<MethodEnvCredential['forRun']>>;
    try { run = await credential.forRun(); } catch (error) {
      req.resume();
      refuse('credential_unavailable', error instanceof WorkerStartError ? error.code : undefined);
      return;
    }
    const method = run.method!;
    entry.method = method;
    const want = CREDENTIAL_HEADER[method];
    const other = want === 'authorization' ? 'x-api-key' : 'authorization';
    if (req.headers[want] === undefined || req.headers[other] !== undefined) { req.resume(); refuse('credential_kind_mismatch'); return; }

    let body: Record<string, unknown>;
    try { body = parseBody(await readBody(req)); } catch (error) {
      if (error instanceof Refused) { refuse(error.reason); return; }
      throw error;
    }
    const refusal = bodyRefusal(body, config.models);
    if (refusal) { refuse(refusal); return; }
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    entry.requestBytes = payload.length;

    const named = connectionNamed(req.headers);
    const headers: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || DROPPED_REQUEST_HEADERS.has(name) || named.has(name)) continue;
      headers[name] = value;
    }
    headers['content-type'] = 'application/json';
    headers['content-length'] = payload.length;
    headers[want] = method === 'subscription' ? `Bearer ${run.value!}` : run.value!;

    const outgoing = new URL(url.pathname, upstream);
    for (const value of url.searchParams.getAll('beta')) outgoing.searchParams.append('beta', value);
    await new Promise<void>(settle => {
      const upstreamRequest = send(outgoing, { method: 'POST', headers, agent }, upstreamResponse => {
        const responseHeaders: OutgoingHttpHeaders = {};
        const responseNamed = connectionNamed(upstreamResponse.headers);
        for (const [name, value] of Object.entries(upstreamResponse.headers)) {
          if (value === undefined || DROPPED_RESPONSE_HEADERS.has(name) || responseNamed.has(name)) continue;
          responseHeaders[name] = value;
        }
        const status = upstreamResponse.statusCode ?? 502;
        res.writeHead(status, responseHeaders);
        // 응답을 모으지 않는다. 받은 조각을 그대로 흘려야 스트리밍(SSE)이 끊기지 않는다(공식 게이트웨이 문서).
        res.flushHeaders();
        const counter = new Transform({ transform(chunk: Buffer, _encoding, next) { entry.responseBytes += chunk.length; next(null, chunk); } });
        pipeline(upstreamResponse, counter, res).then(() => { done(status); settle(); },
          () => { upstreamRequest.destroy(); res.destroy(); done(status, undefined, 'stream_aborted'); settle(); });
      });
      upstreamRequest.setTimeout(UPSTREAM_IDLE_MS, () => upstreamRequest.destroy(new Error('upstream_idle')));
      upstreamRequest.on('error', () => {
        if (!res.headersSent) refuse('upstream_unreachable');
        else res.destroy();
        settle();
      });
      // 작업자가 연결을 끊으면 업스트림 요청도 멈춘다(모델 호출을 혼자 끝까지 돌리지 않는다).
      res.on('close', () => { if (!res.writableFinished) upstreamRequest.destroy(); });
      upstreamRequest.end(payload);
    });
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500, { connection: 'close' }).end();
      else res.destroy();
      log({ level: 'error', event: 'relay_request', lane: config.lane, status: 500, reason: 'relay_internal' });
    });
  });
  server.on('close', () => agent.destroy());
  return server;
}

export async function startModelRelay(config: RelayConfig, options: RelayOptions & { port: number; host?: string }): Promise<RunningRelay> {
  const server = relayServer(config, options);
  await new Promise<void>((ready, fail) => { server.once('error', fail); server.listen(options.port, options.host, () => { server.off('error', fail); ready(); }); });
  return { server, async close() {
    const closed = new Promise<void>(done => server.close(() => done()));
    server.closeIdleConnections();
    // 흐르는 응답은 잠깐 기다린 뒤 끊는다. kubelet 유예 안에 끝내야 한다.
    await Promise.race([closed, new Promise(done => { setTimeout(done, 10_000).unref(); })]);
    server.closeAllConnections();
    await closed;
  } };
}
