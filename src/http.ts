import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AlertIngress } from './alerts.js';
import type { Health } from './health.js';
import { errorInfo, jsonLog } from './log.js';
import type { Log } from './log.js';
import { z } from 'zod';

// externalEvents: R08 전용 리스너(POST /external-task-events만). 8080·8081과 경로를 섞지 않는다. 프로세스 자원까지 나누는 것은 아니다.
// modelRelay: 모델 API 중계(model-relay-main, 작업자와 같은 이미지의 다른 진입점).
export const PORTS = Object.freeze({ publisher: 8080, alerts: 8081, worker: 8080, externalEvents: 8082, modelRelay: 8083 });
export async function body(request: IncomingMessage, limit = 65_536): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error('body_limit');
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
// routes.github: 공개 webhook(POST /github, D6). 없으면 404 그대로다. 8080의 그 밖 경로는 /readyz·/metrics만 연다.
export function receivers(health: Health, alerts: AlertIngress, routes: { github?: (req: IncomingMessage, res: ServerResponse) => Promise<void> } = {},
  log: Log = jsonLog) {
  // 수집은 주기로 불린다. 실패가 이어지는 동안 같은 줄이 쌓이지 않게 시작과 회복만 남긴다.
  let failures = 0;
  // 로그가 던져도 응답은 나간다. 이 처리기의 거절은 받는 곳이 없어 프로세스가 끝난다.
  const note = (event: string, detail: () => Record<string, unknown>) => { try { log(event, detail()); } catch { /* 로그 없이 답한다 */ } };
  const app = createServer(async (req, res) => {
    if (req.url === '/github' && routes.github) await routes.github(req, res);
    else if (req.method === 'GET' && req.url === '/readyz') {
      const ready = await health.ready(); res.writeHead(ready ? 200 : 503).end();
    } else if (req.method === 'GET' && req.url === '/metrics') {
      // 수집을 먼저 끝낸다. 헤더를 보낸 뒤에 실패하면 503을 쓰는 호출이 다시 던지고, 잡히지 않은 거절로 프로세스가 끝난다.
      let text: string;
      try { text = await health.metrics(); } catch (error) {
        // DB 오류의 짧은 글은 errorInfo가 우리 코드로 보고 reason에 싣는다. 수집에는 우리 코드가 없어 이름과 code만 남긴다.
        if (failures++ === 0) note('metrics_failed', () => { const { reason: _, ...info } = errorInfo(error); return info; });
        res.writeHead(503).end(); return;
      }
      if (failures > 0) { const count = failures; failures = 0; note('metrics_recovered', () => ({ failures: count })); }
      res.writeHead(200, { 'content-type': 'text/plain' }).end(text);
    } else res.writeHead(404).end();
  });
  const alertServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST' || req.url !== '/alerts') { res.writeHead(404).end(); return; }
    try { await alerts.receive(await body(req)); res.writeHead(202).end(); }
    catch (error) { res.writeHead(error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 503).end(); }
  });
  app.on('listening', () => { health.receivers.app = true; });
  app.on('close', () => { health.receivers.app = false; });
  alertServer.on('listening', () => { health.receivers.alerts = true; });
  alertServer.on('close', () => { health.receivers.alerts = false; });
  app.requestTimeout = alertServer.requestTimeout = 5000;
  return { app, alerts: alertServer };
}
