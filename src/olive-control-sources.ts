// 입력 원문 묶음: 감독이 지금 세션에 배정할 입력 하나의 원문을 그 입력을 접수시킨 현관에 같은 연결로 묻고(source_fetch), 현관이
// 조각으로 답한다(source_chunk). input_submit에는 참조·원문 digest·만료만 오가고, 원문 바이트(B-F05 입력 자료)가 선로를 지나는 자리는
// source_chunk의 chunk_b64url 하나뿐이다. 여기서는 받아도 되는 메시지인지만 가른다: 어느 입력을 줄지(발행 기록·대화·권한·만료·잊음·
// 정지)는 현관 처리기의 일이고, 이 판단 없이 이 해석기만으로 원문을 내주면 안 된다.
import { SOURCE_CHUNK_MAX_BYTES, SOURCE_MAX_BYTES } from './olive-control-limits.js';
import { byTag, int, isPlainObject, literal, object, SchemaError, sha256, sourceRef, uuid } from './olive-control-schema.js';
import type { Parser } from './olive-control-schema.js';

// 물은 위치. 원문 전체 상한 미만이다(상한과 같은 위치에는 바이트가 없다).
const offset = int(0, SOURCE_MAX_BYTES - 1);
const B64URL = /^[A-Za-z0-9_-]+$/;
// 가장 큰 조각의 base64url 글자 수(패딩 없음). 이보다 긴 글은 풀기 전에 거절한다.
const MAX_CHUNK_CHARS = Math.ceil((SOURCE_CHUNK_MAX_BYTES * 4) / 3);

// 조각 바이트. base64url 해석기는 패딩·남는 비트를 너그럽게 버려 한 바이트열에 여러 표기가 생기므로 다시 써서 같은 표기만 받는다.
function chunkBytesOf(text: unknown): Buffer | null {
  if (typeof text !== 'string' || text.length > MAX_CHUNK_CHARS || !B64URL.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.length < 1 || bytes.length > SOURCE_CHUNK_MAX_BYTES || bytes.toString('base64url') !== text) return null;
  return bytes;
}

const chunkText: Parser<string> = (value, path) => {
  if (chunkBytesOf(value) === null) throw new SchemaError('malformed', path);
  return value as string;
};

// unavailable은 미발행·다른 대화·다른 참조나 지문·삭제·잊음·기한 경과·정지를 가르지 않는 한 값이다. 가르면 다른 대화의 입력이
// 있었는지가 샌다. 현관이 근거를 읽지 못했으면 이 값이 아니라 답하지 않는다(감독에는 모름).
export type SourcePiece = { state: 'chunk'; total: number; chunk_b64url: string } | { state: 'unavailable' };
const piece = byTag<SourcePiece>('state', {
  chunk: object({ state: literal('chunk'), total: int(1, SOURCE_MAX_BYTES), chunk_b64url: chunkText }),
  unavailable: object({ state: literal('unavailable') }),
});

// input_job_id는 현관이 원래 보낸 input_submit의 job_id, source_ref·source_digest는 그 제출의 source_ref.ref·digest 그대로다.
// 대화 ID·경로·목적지·자격·새 만료를 싣지 않는다(닫힌 객체라 unknown_field).
export interface SourceFetch {
  input_job_id: string;
  source_ref: string;
  source_digest: string;
  offset: number;
}
export interface SourceChunkReply extends SourceFetch {
  in_reply_to: string;
  piece: SourcePiece;
}

export const parseSourceFetch = (body: unknown): SourceFetch =>
  object({ input_job_id: uuid, source_ref: sourceRef, source_digest: sha256, offset })(body, 'body');

// 끝 표시는 offset + 길이 === total 하나다(last 칸은 모르는 칸). 그래서 끝에 못 미치는 조각은 SOURCE_CHUNK_MAX_BYTES를 꽉 채워야 한다:
// 덜 찬 조각이 끝이 아니라고 하면 다음 위치를 정할 수 없다. 조각이 자기 total을 넘어도 꼴이 틀린 답이다.
export function parseSourceChunk(body: unknown): SourceChunkReply {
  const reply = object({ in_reply_to: uuid, input_job_id: uuid, source_ref: sourceRef, source_digest: sha256, offset, piece })(body, 'body');
  if (reply.piece.state === 'chunk') {
    const length = chunkBytesOf(reply.piece.chunk_b64url)!.length;
    if (reply.offset + length > reply.piece.total) throw new SchemaError('malformed', 'body.piece.total');
    if (reply.offset + length < reply.piece.total && length !== SOURCE_CHUNK_MAX_BYTES) {
      throw new SchemaError('malformed', 'body.piece.chunk_b64url');
    }
  }
  return reply;
}

// 답은 물은 네 칸을 모두 되풀이해야 한다. 묻기의 본문을 보관하지 않은 기다리는 요청에는 어떤 답도 맞지 않는다: 그래야 다른 입력·위치를
// 되풀이한 unavailable이 그 묻기의 "확정된 줄 수 없음"으로 읽히지 않는다.
export function chunkAnswersSourceFetch(fetchBody: unknown, reply: Readonly<Record<string, unknown>>): boolean {
  return isPlainObject(fetchBody) && typeof fetchBody.input_job_id === 'string' && typeof fetchBody.source_ref === 'string'
    && typeof fetchBody.source_digest === 'string' && typeof fetchBody.offset === 'number'
    && fetchBody.input_job_id === reply.input_job_id && fetchBody.source_ref === reply.source_ref
    && fetchBody.source_digest === reply.source_digest && fetchBody.offset === reply.offset;
}
