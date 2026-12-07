// 감독 답 글 내용(B-F04 · 답 글 내용 v1)의 엄격 해석. 바이트는 `{"v":1,"text":문자열}` 한 꼴이고 v2 공통 바이트 규칙(BOM 없는 UTF-8, 구분자
// 공백 없음, ECMAScript JSON.stringify의 문자열 이스케이프만)을 따른다. 손 파서를 두지 않고 네 단계로 본다:
// (1) fatal UTF-8 해독, (2) JSON.parse, (3) 키가 정확히 v·text 차례이고 v===1, text는 비지 않은 짝 맞는 문자열, (4) 다시 쓴 바이트가 원바이트와 같음.
// 중복 키·비정규 이스케이프·공백·키 순서·BOM은 (4)에서, 잘못된 UTF-8은 (1)에서 걸린다. 짝 없는 서로게이트의 `\udXXX` 표기는
// JSON.stringify도 같은 표기로 써서 (4)를 지나므로 (3)에서 따로 본다.
// 함정: JSON.parse의 오류 문구에는 입력 조각이 그대로 실린다. 오류 객체는 잡아서 버리고 고정 코드만 돌려준다(입력 조각 0).

// 축소 한정 상한(O10 전에 다시 정함): 감독 답 도구의 생산 상한 16KiB. 계약의 전송 상한(1MiB·32조각)보다 좁다. 이 값이면 조각은 늘
// 하나라 여러 조각 조립 길은 운영에서 돌지 않는다. 올리면 쪽 수 상한(front-replies.ts MAX_REPLY_PAGES)도 다시 계산한다.
export const REPLY_MAX_BYTES = 16_384;

export const REPLY_CONTENT_FAULTS = ['too_large', 'utf8', 'json', 'shape', 'empty', 'surrogate', 'noncanonical'] as const;
export type ReplyContentFault = typeof REPLY_CONTENT_FAULTS[number];
export type ReplyContent = { ok: true; text: string } | { ok: false; fault: ReplyContentFault };

const fault = (code: ReplyContentFault): ReplyContent => ({ ok: false, fault: code });
// 짝 없는 서로게이트(유니코드 스칼라가 아니다). 앞 짝 뒤에 뒤 짝이 없거나, 뒤 짝 앞에 앞 짝이 없는 자리.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function parseReplyContent(bytes: Uint8Array): ReplyContent {
  if (bytes.length > REPLY_MAX_BYTES) return fault('too_large');
  let source: string;
  // ignoreBOM: 앞 BOM을 지우지 않고 글에 남겨 JSON.parse가 거절하게 한다(공통 바이트 규칙은 BOM 없는 UTF-8).
  try { source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return fault('utf8'); }
  let value: unknown;
  try { value = JSON.parse(source); } catch { return fault('json'); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return fault('shape');
  const keys = Object.keys(value);
  const record = value as Record<string, unknown>;
  if (keys.length !== 2 || keys[0] !== 'v' || keys[1] !== 'text' || record.v !== 1 || typeof record.text !== 'string') return fault('shape');
  const text = record.text;
  if (text.length === 0) return fault('empty');
  if (LONE_SURROGATE.test(text)) return fault('surrogate');
  const canonical = Buffer.from(JSON.stringify({ v: 1, text }), 'utf8');
  if (!canonical.equals(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length))) return fault('noncanonical');
  return { ok: true, text };
}
