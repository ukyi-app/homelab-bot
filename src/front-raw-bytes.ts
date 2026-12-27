// 현관 원문 보관소에 넣는 바이트의 꼴(판 1과 판 2). 이 꼴은 이 파일 하나에 가둔다. 보관소(front-raw-store.ts)는 바이트만 받고 꼴을 모른다.
// 올리브의 감독과 본체가 같은 꼴을 엄격히 읽는다. 함께 쓰는 표본은 test/fixtures/input-material/samples.json이고 원본은 olive의 contracts/fixtures에 있다.
//
// 뜻: 현관이 받은 말을 한 번 직렬화한 입력 자료다. 원래 Discord 메시지의 복원이 아니다(멘션 표기를 뺀 글을 요청·인용으로 나눈 결과).
// 첨부, 답장 대상 글의 본문은 담지 않는다. 요청과 인용을 칸으로 나누는 것은 인용이 요청이 아니라 자료라서다(front-intake.ts splitQuotes).
//
// 바이트: 아래 키 순서로, 공백 없이, 끝 개행 없이 UTF-8로 쓴다.
//   판 1: {"v":1,"request":<문자열>,"quoted":[<문자열>,...]}
//   판 2: {"v":2,"request":<문자열>,"quoted":[<문자열>,...],"record":[<문자열>,...]}
// record는 현관이 붙인 기록만 담는다. 사람의 인용은 기록의 머리글을 흉내 내도 quoted에 남는다. 기록이 없는 판 2는 "record":[]다.
// 문자열 이스케이프는 JSON.stringify 그대로다: " \ 와 U+0000~U+001F만 이스케이프(\n \r \t \b \f, 나머지 \u00XX), 그 밖의 글자는 UTF-8 그대로.
// 글 안의 개행은 \n 두 글자로 들어가고 바이트에 날 개행은 없다. 짝 없는 서로게이트는 UTF-8로 쓸 수 없어 거절한다.
// digest(SHA-256)는 이 바이트 그대로가 입력이다. 한 번 만든 바이트를 저장·해시·전송에 그대로 쓰고 다시 직렬화하지 않는다
// (같은 값을 다시 만들어도 같은 바이트라는 보장에 기대지 않는다).
export type FrontRawBytesVersion = 1 | 2;
// 바이트 상한. Discord 글 하나(4000자)를 모두 제어 문자 이스케이프(6바이트)로 써도 들어간다. 보관소 상한과 같다.
export const FRONT_RAW_BYTES_MAX = 65_536;
// quoted와 record를 더한 개수 상한. 4000자 글이 '>' 한 글자 줄로만 되어도 2000줄을 넘지 않는다.
export const FRONT_RAW_QUOTED_MAX = 2_000;

// record 칸이 있으면 판 2, 없으면 판 1이다.
export interface FrontRawMessage { request: string; quoted: readonly string[]; record?: readonly string[] }
export type FrontRawBytesReason = 'not_object' | 'unknown_field' | 'not_string' | 'not_array' | 'too_many_quoted' | 'ill_formed' | 'too_large';
export class FrontRawBytesError extends Error {
  constructor(readonly reason: FrontRawBytesReason) { super(`front_raw_bytes_${reason}`); }
}

const LONE_SURROGATE = /\p{Cs}/u;
const text = (value: unknown): string => {
  if (typeof value !== 'string') throw new FrontRawBytesError('not_string');
  if (LONE_SURROGATE.test(value)) throw new FrontRawBytesError('ill_formed');
  return value;
};

export function frontRawBytes(message: FrontRawMessage): Buffer {
  if (!message || typeof message !== 'object' || Array.isArray(message)) throw new FrontRawBytesError('not_object');
  const keys = Object.keys(message);
  const recorded = keys.includes('record');
  if (keys.length !== (recorded ? 3 : 2) || !keys.includes('request') || !keys.includes('quoted')) throw new FrontRawBytesError('unknown_field');
  const request = text(message.request);
  // 배열과 길이를 한 번만 잡고 숫자 인덱스로 검증·복사한다. 이터레이터나 접근자가 있는 배열이 검사한 길이와 다른 항목을 내지 못하게.
  const measured = (list: unknown) => {
    if (!Array.isArray(list)) throw new FrontRawBytesError('not_array');
    return { list: list as unknown[], length: list.length };
  };
  const copied = ({ list, length }: ReturnType<typeof measured>) => Array.from({ length }, (_, index) => text(list[index]));
  const quotes = measured(message.quoted);
  const records = recorded ? measured(message.record) : undefined;
  if (quotes.length + (records?.length ?? 0) > FRONT_RAW_QUOTED_MAX) throw new FrontRawBytesError('too_many_quoted');
  const quoted = copied(quotes);
  const value = records ? { v: 2 satisfies FrontRawBytesVersion, request, quoted, record: copied(records) } : { v: 1 satisfies FrontRawBytesVersion, request, quoted };
  const bytes = Buffer.from(JSON.stringify(value), 'utf8');
  if (bytes.length > FRONT_RAW_BYTES_MAX) throw new FrontRawBytesError('too_large');
  return bytes;
}

// 보관한 바이트에서 관리자가 새로 쓴 말만 꺼낸다. 인용과 기록은 남의 글이거나 앞의 말이라 부탁으로 읽지 않는다. 꼴이 틀리면 null이다.
export function frontRawRequest(bytes: Uint8Array): string | null {
  let value: unknown;
  // 오류의 글에는 원문 조각이 들어 있어 밖으로 내지 않는다.
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return null; }
  const { v, request } = (value ?? {}) as { v?: unknown; request?: unknown };
  return (v === 1 || v === 2) && typeof request === 'string' ? request : null;
}
