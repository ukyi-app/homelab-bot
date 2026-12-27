// 감독의 두 조회(저장소 기준 repository-base.ts, PR 고정 repository-pull.ts)가 함께 쓰는 공개 GitHub 읽기.
// 익명으로 읽는다. 감독이 맡기는 작업자도 자격 없이 공개 압축본을 받으므로, App 토큰으로만 보이는 것을 답하면 작업자가 시작하지 못한다.
// 함정: 익명 한도는 출구 IP당 시간 60회이고 다른 공개 읽기와 나눠 쓴다. 넘으면 실패이고 다른 자격으로 넘어가지 않는다.
import { z } from 'zod';

const API = 'https://api.github.com';
// 물음 하나의 읽기를 모두 합친 시한. 감독이 답을 기다리는 시간보다 짧아야 실패가 모름이 아니라 read_failed로 간다.
export const PUBLIC_READ_TIMEOUT_MS = 15_000;
export const PUBLIC_RESPONSE_LIMIT_BYTES = 1024 * 1024;

export const Sha = z.string().regex(/^[0-9a-f]{40}$/);

// message는 고정 코드다. 응답의 글은 넣지 않는다(기록에 그대로 남는다). status는 HTTP 응답이 200이 아닐 때만 있다.
export class ReadFailure extends Error {
  constructor(code: string, readonly status?: number) { super(code); }
}
export const failureCode = (error: unknown): string => error instanceof ReadFailure ? error.message : error instanceof Error ? error.name : 'unknown';

// closed는 물은 연결이 닫혔다는 신호다. 답할 곳이 없어진 물음이 익명 한도를 더 쓰지 않게 돌던 읽기를 끊는다.
export const readSignal = (closed: AbortSignal, ports: { timeoutMs?: number; shutdown?: AbortSignal }): AbortSignal =>
  AbortSignal.any([closed, AbortSignal.timeout(ports.timeoutMs ?? PUBLIC_READ_TIMEOUT_MS), ...(ports.shutdown ? [ports.shutdown] : [])]);

export async function readPublicJson(send: typeof fetch, path: string, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  // 이름이 바뀐 저장소는 301로 옛 이름에서 새 이름을 가리킨다. 따라가면 정책에 없는 저장소를 읽게 된다.
  const response = await send(`${API}${path}`, { method: 'GET', redirect: 'manual', signal,
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'homelab-bot', 'x-github-api-version': '2022-11-28' } });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new ReadFailure(`http_${response.status}`, response.status);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > PUBLIC_RESPONSE_LIMIT_BYTES) throw new ReadFailure('response_limit');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
