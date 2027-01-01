// 현관이 새 입력에 붙이는 자료 조각. 판 1은 quoted 맨 앞, 판 2는 record 칸이다. 접수대(front-olive-desk.ts)가 원문을 저장하기 직전에 한 번 모은다.
// 두 칸 모두 자료라 조각은 명령·승인 권한이 없다. 조각을 만들지 못하거나 붙일 자리가 없어도 관리자의 새 말은 그대로 간다.
import { FrontRawBytesError, frontRawBytes } from './front-raw-bytes.js';
import type { FrontRawBytesVersion, FrontRawMessage } from './front-raw-bytes.js';
import type { Log } from './log.js';

// 앞에 놓는 차례다. 넘칠 때는 뒤에서부터 버린다(경보 줄이 마지막까지 남는다). feedback은 한 줄이라 긴 앞말보다 앞에 둔다.
export const CONTEXT_KINDS = Object.freeze(['alert', 'feedback', 'history'] as const);
export type ContextKind = (typeof CONTEXT_KINDS)[number];
// 다른 입력의 말을 옮긴 조각의 출처. 글은 담지 않는다.
export interface ContextOrigin { inputJobId: string; withReply: boolean }
export interface ContextText {
  text: string;
  // 옮긴 말 가운데 가장 이른 받은 때. 입력의 만료를 이 말의 만료로 당긴다. 옮긴 말이 없으면 비운다.
  receivedAt?: number;
  from?: readonly ContextOrigin[];
  // 옮긴 말을 붙여도 되는 끝. 접수 시각이 이때이거나 지났으면 조각을 출처와 함께 뺀다: 읽는 사이에 기한을 넘었을 수 있다.
  usableUntil?: number;
  // 이 조각이 든 입력이 배정된 뒤 한 번 부른다. 조각을 버렸거나 배정하지 못했으면 부르지 않는다.
  onStored?: () => void;
}
export interface ContextPiece extends ContextText { kind: ContextKind }
// 붙일 것이 없으면 undefined다. 종류마다 따로 읽어 하나가 실패해도 다른 조각은 남는다.
// signal은 기다리는 상한이 지나면 abort된다. fallback은 읽기가 실패하거나 늦었을 때 대신 놓을 글이고, 없으면 조각을 뺀다.
export interface ContextSource { kind: ContextKind; read: (signal: AbortSignal) => Promise<string | ContextText | undefined>; fallback?: string }

// 조각 읽기를 기다리는 상한. 이 동안 뒤의 Discord 이벤트가 기다린다.
export const CONTEXT_WAIT_MS = 1000;

async function readPiece(source: ContextSource, log: Log): Promise<ContextPiece | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cutoff = new AbortController();
  const fallback = source.fallback ? { kind: source.kind, text: source.fallback } : undefined;
  const late = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), CONTEXT_WAIT_MS); });
  try {
    // async로 감싸 동기 예외도 같은 실패로 받는다. 상한 뒤에 온 실패는 race가 이미 받은 약속이라 처리되지 않은 거절이 되지 않는다.
    const read = await Promise.race([(async () => ({ value: await source.read(cutoff.signal) }))(), late]);
    if (read === 'late') {
      cutoff.abort();
      log('front_context_skipped', { kind: source.kind, reason: 'timeout' });
      return fallback;
    }
    const piece = typeof read.value === 'string' ? { text: read.value } : read.value;
    return piece?.text ? { ...piece, kind: source.kind } : undefined;
  } catch (error) {
    // 오류 글에는 읽던 자료가 섞일 수 있어 이름만 남긴다.
    log('front_context_skipped', { kind: source.kind, reason: 'error', error: error instanceof Error ? error.name : 'unknown' });
    return fallback;
  } finally { clearTimeout(timer); }
}

export async function gatherContext(sources: readonly ContextSource[], log: Log): Promise<ContextPiece[]> {
  const pieces = await Promise.all(sources.map(source => readPiece(source, log)));
  return pieces.filter(piece => piece !== undefined)
    .sort((a, b) => CONTEXT_KINDS.indexOf(a.kind) - CONTEXT_KINDS.indexOf(b.kind));
}

// 조각을 붙인 입력 바이트. 바이트 규칙에 맞지 않으면 뒤 조각부터 하나씩 버리고 다시 만든다. 조각이 하나도 없는데도 맞지 않으면
// 관리자의 말 자체가 틀린 것이라 그 오류를 그대로 던진다. kept는 바이트에 실제로 든 조각이다(만료와 출처는 이것만 따른다).
export function contextBytes(message: Omit<FrontRawMessage, 'record'>, pieces: readonly ContextPiece[], log: Log, version: FrontRawBytesVersion = 1): { bytes: Buffer; kept: readonly ContextPiece[] } {
  for (let count = pieces.length; ; count--) {
    const kept = pieces.slice(0, count);
    const record = kept.map(piece => piece.text);
    const lists = version === 2 ? { quoted: message.quoted, record } : { quoted: [...record, ...message.quoted] };
    try { return { bytes: frontRawBytes({ request: message.request, ...lists }), kept }; }
    catch (error) {
      if (!(error instanceof FrontRawBytesError) || count === 0) throw error;
      log('front_context_skipped', { kind: pieces[count - 1]!.kind, reason: error.reason });
    }
  }
}
