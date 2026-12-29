// Discord REST가 실패했거나 오래 걸렸을 때 어디서 멈췄는지를 한 줄로 남긴다. 시간 초과라는 이름만으로는 DNS, 연결, TLS, 답 기다림을 가를 수 없다.
// 주소, 경로, 본문, 토큰은 이 모듈에 넘어오지 않고, 이 기록이 실패해도 요청의 결과는 그대로다.
import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';
import { DiscordRejected, DiscordUnauthorized, RateLimited } from './contracts.js';
import { errorInfo } from './log.js';
import type { Log } from './log.js';

export const REST_SLOW_MS = 500;
// 요청을 시작한 때부터 그 단계가 끝난 때까지의 ms. 없는 칸이 처음 나오는 단계에서 멈춘 것이다. 쉬던 연결을 다시 썼으면 sent만 있다.
interface Stages { readonly at: number; socket?: 'new'; dns?: number; tcp?: number; tls?: number; sent?: number }
const current = new AsyncLocalStorage<Stages>();
const since = (seen: Stages): number => Math.round(performance.now() - seen.at);
// 함정: 구독자가 던지면 Node가 그 오류를 처리되지 않은 예외로 다시 던져 봇이 죽는다.
const quietly = (run: () => void): void => { try { run(); } catch { /* 기록은 덤이다 */ } };

let watching = false;
function watch(): void {
  if (watching) return;
  watching = true;
  subscribe('net.client.socket', message => quietly(() => {
    const seen = current.getStore();
    if (!seen || seen.socket) return;
    seen.socket = 'new';
    const { socket } = message as { socket: { once(event: string, done: () => void): void } };
    socket.once('lookup', () => { seen.dns = since(seen); });
    socket.once('connect', () => { seen.tcp = since(seen); });
    socket.once('secureConnect', () => { seen.tls = since(seen); });
  }));
  // Node에 든 fetch가 쓰는 이름이다. 공개된 약속이 아니라서 Node를 올리면 바뀔 수 있고, 바뀌면 오류 없이 sent만 빈다(discord-rest-watch 시험이 본다).
  subscribe('undici:client:sendHeaders', () => quietly(() => {
    const seen = current.getStore();
    if (seen) seen.sent = since(seen);
  }));
}

// Discord가 답한 거절은 멈춘 것이 아니고 부른 쪽이 다룬다. 늦지 않았으면 남기지 않는다.
const answered = (error: unknown): boolean =>
  error instanceof DiscordRejected || error instanceof RateLimited || error instanceof DiscordUnauthorized;

// errorInfo는 이름을 그대로 싣고 reason과 code는 글자의 꼴만 본다. 바깥 라이브러리의 오류가 값을 실어 오지 못하게, 우리 코드와 오류 상수의 꼴만 남긴다.
const KEPT: Readonly<Record<string, RegExp>> = { error: /^[A-Za-z]{1,40}$/, reason: /^(?:discord_[a-z]+(?:_[a-z]+)*(?:_\d{3})?|rate_limited)$/, code: /^[A-Z][A-Z0-9_]{1,39}$/ };
const failureOf = (error: unknown): Record<string, string> => ({ error: 'Error', ...Object.fromEntries(Object.entries(errorInfo(error)).filter(([name, value]) => KEPT[name]?.test(value))) });

// 요청 하나(보내기부터 답을 다 읽기까지)를 감싸 돌린다.
export type RestWatch = <T>(run: () => Promise<T>) => Promise<T>;
export function restWatch(log: Log): RestWatch {
  quietly(watch);
  return async run => {
    const seen: Stages = { at: performance.now() };
    const tell = (failure: Record<string, string>, stalled: boolean) => quietly(() => {
      const { at: _at, socket = 'reused', ...stages } = seen;
      const total = since(seen);
      if (stalled || total > REST_SLOW_MS) log('discord_rest_slow', { socket, ...stages, total, ...failure });
    });
    try {
      const result = await current.run(seen, run);
      tell({}, false);
      return result;
    } catch (error) {
      tell(failureOf(error), !answered(error));
      throw error;
    }
  };
}
