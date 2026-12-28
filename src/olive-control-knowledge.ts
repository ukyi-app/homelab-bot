// 지식 글 묶음: 감독이 관리자가 병합한 지식 글의 묶음(커밋 하나의 글 전부)을 묻고(knowledge_fetch) 현관이 GitHub에서 읽어 조각으로 답한다
// (knowledge_chunk). 묻기에는 앞 답에서 받은 커밋과 위치만 있다: 저장소, 브랜치, 경로를 받으면 모델이 병합 전의 글을 가리킬 수 있다.
// 여기서는 받아도 되는 메시지인지만 가른다. 무엇을 읽어 답하는지와 묶음의 바이트 모양은 처리기(repository-knowledge.ts)의 일이다.
import { object40 } from './olive-control-bases.js';
import { KNOWLEDGE_CHUNK_MAX_BYTES, KNOWLEDGE_MAX_BYTES } from './olive-control-limits.js';
import { byTag, int, isPlainObject, literal, nullable, object, oneOf, SchemaError, sha256, uuid } from './olive-control-schema.js';
import type { Parser } from './olive-control-schema.js';

// 다시 물어도 되는 것은 read_failed(GitHub의 오류·한도나 규칙과 다른 응답)와 changed(물은 커밋이 이제 main의 끝이 아니다. 처음부터 한 번)다.
// 까닭마다의 뜻은 olive의 src/contract/v2.md "지식 글 조회"에 있다. 오류의 원문·주소·상태 코드를 싣는 칸은 없다(닫힌 객체라 unknown_field).
export const KNOWLEDGE_UNAVAILABLE_REASONS = ['not_configured', 'read_failed', 'too_large', 'changed'] as const;
export type KnowledgeUnavailableReason = (typeof KNOWLEDGE_UNAVAILABLE_REASONS)[number];
// commit은 첫 묻기에서 null이고(위치는 0), 그다음은 첫 답의 piece.commit이다.
export interface KnowledgeFetch {
  commit: string | null;
  offset: number;
}
// bundle_digest는 묶음 전체 바이트의 SHA-256이다. 끝 표시는 offset + 길이 === total 하나다.
export type KnowledgePiece =
  | { state: 'chunk'; commit: string; bundle_digest: string; total: number; chunk_b64url: string }
  | { state: 'unavailable'; reason: KnowledgeUnavailableReason };
export interface KnowledgeChunkReply {
  in_reply_to: string;
  asked_commit: string | null;
  offset: number;
  piece: KnowledgePiece;
}

const askedCommit = nullable(object40);
const offset = int(0, KNOWLEDGE_MAX_BYTES - 1);
const B64URL = /^[A-Za-z0-9_-]+$/;
// 가장 큰 조각의 base64url 글자 수(패딩 없음). 이보다 긴 글은 풀기 전에 거절한다.
const MAX_CHUNK_CHARS = Math.ceil((KNOWLEDGE_CHUNK_MAX_BYTES * 4) / 3);
// base64url 해석기는 패딩·남는 비트를 너그럽게 버려 한 바이트열에 여러 표기가 생기므로 다시 써서 같은 표기만 받는다.
const chunkText: Parser<string> = (value, path) => {
  if (typeof value !== 'string' || value.length > MAX_CHUNK_CHARS || !B64URL.test(value)) throw new SchemaError('malformed', path);
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length < 1 || bytes.length > KNOWLEDGE_CHUNK_MAX_BYTES || bytes.toString('base64url') !== value) throw new SchemaError('malformed', path);
  return value;
};
const piece = byTag<KnowledgePiece>('state', {
  chunk: object({ state: literal('chunk'), commit: object40, bundle_digest: sha256, total: int(1, KNOWLEDGE_MAX_BYTES), chunk_b64url: chunkText }),
  unavailable: object({ state: literal('unavailable'), reason: oneOf(KNOWLEDGE_UNAVAILABLE_REASONS) }),
});
// 커밋을 고르지 않은 채 가운데부터 물으면 조각마다 다른 커밋의 글이 올 수 있다. 그래서 커밋 없는 묻기는 처음(0)뿐이다.
function firstAtZero(commit: string | null, at: number): void {
  if (commit === null && at !== 0) throw new SchemaError('malformed', 'body.offset');
}

export function parseKnowledgeFetch(body: unknown): KnowledgeFetch {
  const fetch = object({ commit: askedCommit, offset })(body, 'body');
  firstAtZero(fetch.commit, fetch.offset);
  return fetch;
}

// 끝에 못 미치는 조각은 KNOWLEDGE_CHUNK_MAX_BYTES를 꽉 채워야 한다: 덜 찬 조각이 끝이 아니라고 하면 다음 위치를 정할 수 없다.
export function parseKnowledgeChunk(body: unknown): KnowledgeChunkReply {
  const reply = object({ in_reply_to: uuid, asked_commit: askedCommit, offset, piece })(body, 'body');
  firstAtZero(reply.asked_commit, reply.offset);
  if (reply.piece.state === 'chunk') {
    // 물은 커밋이 있으면 조각도 그 커밋의 것이어야 한다: 두 커밋의 글이 한 묶음으로 이어지지 않게 한다.
    if (reply.asked_commit !== null && reply.piece.commit !== reply.asked_commit) throw new SchemaError('malformed', 'body.piece.commit');
    const length = Buffer.from(reply.piece.chunk_b64url, 'base64url').length;
    if (reply.offset + length > reply.piece.total) throw new SchemaError('malformed', 'body.piece.total');
    if (reply.offset + length < reply.piece.total && length !== KNOWLEDGE_CHUNK_MAX_BYTES) throw new SchemaError('malformed', 'body.piece.chunk_b64url');
  }
  return reply;
}

// 답은 물은 커밋(첫 묻기면 null)과 위치를 그대로 되풀이해야 한다. 묻기의 본문을 보관하지 않은 기다리는 요청에는 어떤 답도 맞지 않는다.
export function chunkAnswersKnowledgeFetch(fetchBody: unknown, reply: Readonly<Record<string, unknown>>): boolean {
  return isPlainObject(fetchBody) && (fetchBody.commit === null || typeof fetchBody.commit === 'string') && typeof fetchBody.offset === 'number'
    && fetchBody.commit === reply.asked_commit && fetchBody.offset === reply.offset;
}
