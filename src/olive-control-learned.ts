// 배운 문장 묶음: 현관이 관리자에게서 배운 문장 가운데 아직 병합되지 않은 것을 묻고(learned_fetch) 감독이 조각 하나로 답한다(learned_chunk).
// 봉투의 검사는 조각의 바이트를 해석하지 않는다. 묶음으로 읽는 것은 readLearnedBundle이고, 하나라도 어긋나면 일부도 돌려주지 않는다:
// 빠진 문장을 닫힌 것으로 읽으면 대기 중인 문장이 PR에서 빠진다.
// 묶음의 바이트 모양과 버리는 때는 olive의 src/contract/v2.md "배운 문장 조회"가 정한다.
import { createHash } from 'node:crypto';
import { LEARNED_ASK_MAX, LEARNED_MAX_BYTES, LEARNED_NOTES_MAX, LEARNED_REJECTED_MAX } from './olive-control-limits.js';
import { byTag, int, literal, nullable, object, oneOf, SchemaError, sha256, UUID, uuid } from './olive-control-schema.js';
import type { Parsed, Parser } from './olive-control-schema.js';

// rejected는 관리자가 병합하지 않고 닫은 PR의 번호다. 조회인데도 감독의 장부에서 그 문장을 닫는다. ask는 지워야 하는지 묻는 번호이고 읽기만 한다.
export interface LearnedFetch { rejected: string[]; ask: string[] }
// held는 사본에서 되살린 장부의 대조가 끝나지 않은 것이다. 그 밖의 까닭은 답이 없는 것(모름)이라 이름이 없다.
export type LearnedPiece = { state: 'chunk'; bundle_digest: string; chunk_b64url: string } | { state: 'unavailable'; reason: 'held' };
export interface LearnedChunkReply { in_reply_to: string; piece: LearnedPiece }

const bad = (path: string): never => { throw new SchemaError('malformed', path); };
const list = <T>(of: Parser<T>, min: number, max: number): Parser<T[]> => (value, path) =>
  Array.isArray(value) && value.length >= min && value.length <= max ? Array.from(value as unknown[], (item, at) => of(item, `${path}[${at}]`)) : bad(path);
// 소문자 UUID는 길이가 같은 ASCII라 글자의 비교가 곧 차례다.
const ascending = (ids: readonly string[]) => ids.every((id, at) => at === 0 || ids[at - 1]! < id);
const noteIds = (max: number): Parser<string[]> => (value, path) => {
  const ids = list(uuid, 0, max)(value, path);
  return ascending(ids) ? ids : bad(path);
};

const B64URL = /^[A-Za-z0-9_-]+$/;
// 가장 큰 묶음의 base64url 글자 수(패딩 없음). 이보다 긴 글은 풀기 전에 거절한다.
const MAX_CHUNK_CHARS = Math.ceil((LEARNED_MAX_BYTES * 4) / 3);
// base64url 해석기는 패딩과 남는 비트를 너그럽게 버리므로 다시 써서 같은 표기만 받는다.
const chunkText: Parser<string> = (value, path) => {
  if (typeof value !== 'string' || value.length > MAX_CHUNK_CHARS || !B64URL.test(value)) return bad(path);
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length >= 1 && bytes.length <= LEARNED_MAX_BYTES && bytes.toString('base64url') === value ? value : bad(path);
};
const piece = byTag<LearnedPiece>('state', {
  chunk: object({ state: literal('chunk'), bundle_digest: sha256, chunk_b64url: chunkText }),
  unavailable: object({ state: literal('unavailable'), reason: oneOf(['held']) }),
});
export const parseLearnedFetch = (body: unknown): LearnedFetch => object({ rejected: noteIds(LEARNED_REJECTED_MAX), ask: noteIds(LEARNED_ASK_MAX) })(body, 'body');
export const parseLearnedChunk = (body: unknown): LearnedChunkReply => object({ in_reply_to: uuid, piece })(body, 'body');

const RETENTION_MS = 2_592_000_000;
// 제어 문자와 줄을 나누는 글자와 짝 없는 서로게이트. 보이지 않는 글자(Cf)는 막지 않는다: 감독이 저장을 허락한 문장 하나로 묶음이 계속 버려진다.
// 짝 없는 서로게이트의 이스케이프는 JSON.stringify도 같은 표기로 써서 바이트를 견주는 것으로는 걸리지 않는다.
const NOT_ONE_LINE = /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}]/u;
const text = (max: number, banned: RegExp): Parser<string> => (value, path) => {
  if (typeof value !== 'string' || banned.test(value)) return bad(path);
  const length = Array.from(value).length;
  return length >= 1 && length <= max ? value : bad(path);
};
// 지식 글 조회의 대상이 되는 경로. 괄호는 지식 글의 줄에서 경로를 감싸는 글자라 경로에 올 수 없다.
// 한 줄이라는 조건은 문장의 것이다. 경로에도 걸면 저장소에 있을 수 있는 이름 하나로 묶음이 통째로 버려진다.
const NOT_IN_PATH = /[\p{Cc}\p{Cs}]/u;
const PATH = /^(?:INDEX\.md|(?:lessons|runbooks|skills)\/[^()]*\.md)$/u;
const target: Parser<string> = (value, path) => {
  const name = text(120, NOT_IN_PATH)(value, path);
  // 빈 칸과 점 칸은 Git 트리의 이름이 될 수 없고, 상위로 가는 표기는 대상 폴더의 밖을 가리킨다.
  return UUID.test(name) || PATH.test(name) && name.split('/').every(part => part !== '' && part !== '.' && part !== '..') ? name : bad(path);
};
// 칸의 차례가 곧 바이트의 차례다. 다시 쓴 바이트를 견주므로 바꾸면 모든 묶음이 버려진다.
const NOTE = {
  note_id: uuid, input_job_ids: list(uuid, 1, 3), said_at: int(1), expires_at: int(1), kind: oneOf(['fact', 'rule', 'preference', 'cause']), grade: oneOf(['said', 'arranged']),
  replaces: nullable(target), sentence: text(200, NOT_ONE_LINE),
};
const note: Parser<Parsed<typeof NOTE>> = (value, path) => {
  const read = object(NOTE)(value, path);
  return new Set(read.input_job_ids).size === read.input_job_ids.length && read.expires_at === read.said_at + RETENTION_MS && (read.replaces === null || read.grade === 'said') ? read : bad(path);
};
const version: Parser<1> = (value, path) => (value === 1 ? 1 : bad(path));
const BUNDLE = { v: version, ledger: sha256, notes: list(note, 0, LEARNED_NOTES_MAX), erase: noteIds(LEARNED_ASK_MAX) };
const bundle = object(BUNDLE);

// 버린 까닭. 기록에는 이 이름만 남긴다: 해석 오류의 글에는 문장의 조각이 섞일 수 있다.
export const LEARNED_BUNDLE_FAULTS = ['digest', 'bytes', 'shape', 'order', 'repeated', 'overlap', 'not_asked'] as const;
export type LearnedBundleFault = typeof LEARNED_BUNDLE_FAULTS[number];
export type LearnedBundleRead = { ok: true; bundle: Parsed<typeof BUNDLE> } | { ok: false; fault: LearnedBundleFault };
// asked는 그 물음에 실은 ask다. erase에 묻지 않은 번호가 있으면 다른 물음의 답이거나 감독이 틀린 것이다.
export function readLearnedBundle(bytes: Uint8Array, digest: string, asked: readonly string[]): LearnedBundleRead {
  const fail = (fault: LearnedBundleFault): LearnedBundleRead => ({ ok: false, fault });
  if (createHash('sha256').update(bytes).digest('hex') !== digest) return fail('digest');
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); } catch { return fail('bytes'); }
  let read: Parsed<typeof BUNDLE>;
  try { read = bundle(value, 'bundle'); } catch (error) {
    if (error instanceof SchemaError) return fail('shape');
    throw error;
  }
  // 겹친 칸, 칸의 차례, 공백, 숫자와 이스케이프의 다른 표기, BOM이 여기서 걸린다.
  if (!Buffer.from(JSON.stringify(read), 'utf8').equals(bytes)) return fail('bytes');
  const ids = new Set(read.notes.map(({ note_id: id }) => id));
  if (ids.size !== read.notes.length) return fail('repeated');
  const sorted = read.notes.every((item, at) => {
    const before = read.notes[at - 1];
    return !before || before.said_at < item.said_at || before.said_at === item.said_at && before.note_id < item.note_id;
  });
  if (!sorted) return fail('order');
  if (read.erase.some(id => ids.has(id))) return fail('overlap');
  return read.erase.every(id => asked.includes(id)) ? { ok: true, bundle: read } : fail('not_asked');
}
