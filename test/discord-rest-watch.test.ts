import { after, before, test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import net from 'node:net';
import type { AddressInfo, Server } from 'node:net';
import tls from 'node:tls';
import { Worker } from 'node:worker_threads';
import { DiscordRejected } from '../src/contracts.js';
import { discordHttpApi } from '../src/discord-protocol.js';
import { REST_SLOW_MS, restWatch } from '../src/discord-rest-watch.js';
import { SUPERVISOR_DNS, makePki } from './olive-link-certs.js';

// 멈춘 단계를 가르는 기록. 단계의 이름은 Node에 든 fetch와 소켓이 정하므로 실제 fetch를 이 기계의 가짜 서버에 붙여 본다.
const servers: { close(): unknown }[] = [];
after(() => { for (const server of servers) server.close(); });
const roots = tls.getCACertificates('default');
const pki = makePki();
before(() => { tls.setDefaultCACertificates([pki.ca.pem]); });
after(() => { tls.setDefaultCACertificates(roots); });

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  servers.push(server);
  return (server.address() as AddressInfo).port;
}
// 인증서의 이름으로 이 기계에 붙게 한다. stuck이면 DNS가 답하지 않는다.
function resolve(t: TestContext, stuck = false): void {
  t.mock.method(dns, 'lookup', ((_host: string, _options: unknown, done: (error: null, found: { address: string; family: number }[]) => void) => {
    if (!stuck) process.nextTick(done, null, [{ address: '127.0.0.1', family: 4 }]);
  }) as never);
}
function rest(base: string) {
  const lines: [string, Record<string, unknown>][] = [];
  const api = discordHttpApi('fixture-token', ((url: string, init: RequestInit) => fetch(url.replace('https://discord.com', base), init)) as typeof fetch, Date.now,
    restWatch((event, detail) => { lines.push([event, detail!]); }));
  // 한 요청을 하고 그 요청이 남긴 줄의 칸 이름과 값을 준다.
  const ask = async (timeoutMs = 300) => {
    lines.length = 0;
    const error = await api.request('GET', '/channels/1234', undefined, { timeoutMs }).then(() => undefined, (e: unknown) => e as Error);
    assert.ok(lines.length <= 1);
    if (lines[0]) assert.equal(lines[0][0], 'discord_rest_slow');
    return { error: error?.name, line: lines[0]?.[1], stages: Object.keys(lines[0]?.[1] ?? {}).join() };
  };
  return { ask };
}
const secure = async (listener: RequestListener) => {
  const leaf = pki.supervisor();
  return `https://${SUPERVISOR_DNS}:${await listen(createTlsServer({ cert: leaf.pem, key: leaf.keyPem }, listener))}`;
};

test('정상 요청은 줄을 남기지 않는다. 늦은 요청은 새 연결이면 네 단계를, 쉬던 연결이면 보냄만 남기고 주소와 경로와 토큰은 없다', async t => {
  resolve(t);
  let delay = 0;
  const base = await secure((_req, res) => { setTimeout(() => res.end('{}'), delay); });
  const slow = REST_SLOW_MS + 100;
  assert.deepEqual(await rest(base).ask(), { error: undefined, line: undefined, stages: '' });
  delay = slow;
  // 답을 받은 연결이 쉬는 자리로 돌아간 뒤에 묻는다.
  await new Promise(done => setTimeout(done, 50));
  const reused = await rest(base).ask(5000);
  assert.equal(reused.stages, 'socket,sent,total');
  assert.equal(reused.line!.socket, 'reused');
  const fresh = await rest(await secure((_req, res) => { setTimeout(() => res.end('{}'), slow); })).ask(5000);
  assert.equal(fresh.stages, 'socket,dns,tcp,tls,sent,total');
  assert.equal(fresh.line!.socket, 'new');
  const { dns: named, tcp, tls: secured, sent, total } = fresh.line as Record<string, number>;
  assert.ok(named! <= tcp! && tcp! <= secured! && secured! <= sent! && sent! < total! && total! >= slow, JSON.stringify(fresh.line));
  for (const secret of [SUPERVISOR_DNS, '127.0.0.1', '1234', 'fixture-token']) assert.equal(JSON.stringify([fresh, reused]).includes(secret), false);
});

test('DNS에서 멈추면 dns부터 없다', async t => {
  resolve(t, true);
  const { error, stages } = await rest(`https://${SUPERVISOR_DNS}:18443`).ask();
  assert.deepEqual([error, stages], ['TimeoutError', 'socket,total,error']);
});

test('TCP에서 멈추면 dns까지만 있다', async t => {
  resolve(t);
  // 받지 않는 서버의 대기줄을 채우면 커널이 새 연결의 SYN을 버린다. 받지 않게 하려면 그 스레드가 멈춰 있어야 한다.
  const worker = new Worker(`const { parentPort } = require('node:worker_threads');
    const server = require('node:net').createServer(); server.listen({ port: 0, host: '127.0.0.1', backlog: 1 }, () => {
      parentPort.postMessage(server.address().port); setImmediate(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)); });`, { eval: true });
  const fillers: net.Socket[] = [];
  try {
    const [port] = await once(worker, 'message') as [number];
    await new Promise(done => setTimeout(done, 50));
    for (let i = 0; i < 2; i++) fillers.push(net.connect(port, '127.0.0.1').on('error', () => {}));
    await Promise.all(fillers.map(filler => once(filler, 'connect')));
    const { error, stages } = await rest(`https://${SUPERVISOR_DNS}:${port}`).ask();
    assert.deepEqual([error, stages], ['TimeoutError', 'socket,dns,total,error']);
  } finally {
    for (const filler of fillers) filler.destroy();
    await worker.terminate();
  }
});

test('TLS에서 멈추면 tcp까지만 있다', async t => {
  resolve(t);
  const held: net.Socket[] = [];
  const port = await listen(net.createServer(socket => { held.push(socket.on('error', () => {})); }));
  const { error, stages } = await rest(`https://${SUPERVISOR_DNS}:${port}`).ask();
  for (const socket of held) socket.destroy();
  assert.deepEqual([error, stages], ['TimeoutError', 'socket,dns,tcp,total,error']);
});

test('답이 오지 않으면 보냄까지 모두 있다', async t => {
  resolve(t);
  const { error, stages } = await rest(await secure(() => {})).ask();
  assert.deepEqual([error, stages], ['TimeoutError', 'socket,dns,tcp,tls,sent,total,error']);
});

test('빠른 실패도 남기되 Discord가 답한 거절은 늦지 않으면 남기지 않는다', async t => {
  resolve(t);
  let status = 500;
  const base = await secure((_req, res) => { res.writeHead(status).end('{}'); });
  const failed = await rest(base).ask();
  assert.deepEqual([failed.error, failed.line!.reason], ['Error', 'discord_request_failed']);
  status = 404;
  assert.equal((await rest(base).ask()).line, undefined);
});

test('바깥 오류의 이름과 메시지와 code는 정한 꼴이 아니면 남지 않는다', async () => {
  const lines: Record<string, unknown>[] = [];
  const watch = restWatch((_event, detail) => { lines.push(detail!); });
  const fail = (error: Error) => assert.rejects(watch(async () => { throw error; }));
  await fail(Object.assign(new Error('fixture_channel_1234'), { name: 'channel/1234', code: '900000000000000001' }));
  await fail(Object.assign(new Error('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }), { name: 'TypeError' }));
  assert.deepEqual(lines.map(({ total: _total, ...line }) => line), [{ socket: 'reused', error: 'Error' }, { socket: 'reused', error: 'TypeError', code: 'UND_ERR_CONNECT_TIMEOUT' }]);
});

test('기록이 던져도 요청의 결과와 오류는 그대로다', async () => {
  const broken = () => { throw new Error('fixture_log_down'); };
  const late = <T>(end: () => T) => new Promise<T>((done, fail) => { setTimeout(() => { try { done(end()); } catch (error) { fail(error as Error); } }, REST_SLOW_MS + 50); });
  assert.equal(await restWatch(broken)(() => late(() => 'fixture-answer')), 'fixture-answer');
  const refused = new DiscordRejected(403);
  await assert.rejects(restWatch(broken)(() => late(() => { throw refused; })), (error: unknown) => error === refused);
});
