// 현관이 새 입력의 quoted 맨 앞에 붙이는 자료 조각. 접수대(front-olive-desk.ts)가 원문을 저장하기 직전에 한 번 모은다.
// quoted는 자료 칸이라 조각은 명령·승인 권한이 없다. 조각을 만들지 못하거나 붙일 자리가 없어도 관리자의 새 말은 그대로 간다.
import { FrontRawBytesError, frontRawBytes } from './front-raw-bytes.js';
import type { FrontRawMessage } from './front-raw-bytes.js';
import type { Log } from './log.js';

// 앞에 놓는 차례다. 넘칠 때는 뒤에서부터 버린다(경보 줄이 마지막까지 남는다).
export const CONTEXT_KINDS = Object.freeze(['alert', 'history'] as const);
export type ContextKind = (typeof CONTEXT_KINDS)[number];
export interface ContextPiece { kind: ContextKind; text: string }
// 붙일 것이 없으면 undefined다. 종류마다 따로 읽어 하나가 실패해도 다른 조각은 남는다.
export interface ContextSource { kind: ContextKind; read: () => Promise<string | undefined> }

// 조각 읽기를 기다리는 상한. 이 동안 뒤의 Discord 이벤트가 기다린다.
export const CONTEXT_WAIT_MS = 1000;

async function readPiece(source: ContextSource, log: Log): Promise<ContextPiece | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), CONTEXT_WAIT_MS); });
  try {
    // async로 감싸 동기 예외도 같은 실패로 받는다. 상한 뒤에 온 실패는 race가 이미 받은 약속이라 처리되지 않은 거절이 되지 않는다.
    const text = await Promise.race([(async () => ({ text: await source.read() }))(), late]);
    if (text === 'late') { log('front_context_skipped', { kind: source.kind, reason: 'timeout' }); return undefined; }
    return text.text ? { kind: source.kind, text: text.text } : undefined;
  } catch (error) {
    // 오류 글에는 읽던 자료가 섞일 수 있어 이름만 남긴다.
    log('front_context_skipped', { kind: source.kind, reason: 'error', error: error instanceof Error ? error.name : 'unknown' });
    return undefined;
  } finally { clearTimeout(timer); }
}

export async function gatherContext(sources: readonly ContextSource[], log: Log): Promise<ContextPiece[]> {
  const pieces = await Promise.all(sources.map(source => readPiece(source, log)));
  return pieces.filter(piece => piece !== undefined)
    .sort((a, b) => CONTEXT_KINDS.indexOf(a.kind) - CONTEXT_KINDS.indexOf(b.kind));
}

// 조각을 앞에 놓은 입력 바이트. 바이트 규칙에 맞지 않으면 뒤 조각부터 하나씩 버리고 다시 만든다. 조각이 하나도 없는데도 맞지 않으면
// 관리자의 말 자체가 틀린 것이라 그 오류를 그대로 던진다.
export function contextBytes(message: FrontRawMessage, pieces: readonly ContextPiece[], log: Log): Buffer {
  for (let kept = pieces.length; ; kept--) {
    try { return frontRawBytes({ request: message.request, quoted: [...pieces.slice(0, kept).map(piece => piece.text), ...message.quoted] }); }
    catch (error) {
      if (!(error instanceof FrontRawBytesError) || kept === 0) throw error;
      log('front_context_skipped', { kind: pieces[kept - 1]!.kind, reason: error.reason });
    }
  }
}
