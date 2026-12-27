// 올리브의 변경 묶음(olive-change-bundle/v1)을 읽고 기준 트리와 대조한다. 바이트의 모양은 olive의 src/author/bundle.md가 정한다.
// 묶음은 믿지 않는 입력이다. 여기서는 모양과 git 객체만 보고 네트워크·정책·보호 경로는 모른다(front-publication.ts).
// 읽는 규칙은 olive의 src/author/bundle.ts·paths.ts와 같아야 한다. 두 쪽의 판정은 olive의 표본(test/fixtures/olive-change-bundle)으로 대조한다.
import { z } from 'zod';
import { ARTIFACT_LIMITS, GitShaSchema, RepoIdSchema, canonicalJson, gitBlobSha } from './change-contracts.js';
import { gitTreeSha, pathProblem } from './change-policy.js';
import type { BaseLeaf } from './change-policy.js';
import { CANDIDATE_MAX_BYTES } from './olive-control-limits.js';

const LENGTH_BYTES = 4;
const NAME_MAX_BYTES = 255;

export type BundleFault = 'size' | 'head_unreadable' | 'head_not_canonical' | 'head_shape' | 'repository' | 'entry_order' | 'path'
  | 'content_length' | 'content_mismatch' | 'content_binary' | 'path_conflict'
  | 'base_tree' | 'base_special_mode' | 'base_entry' | 'result_tree';
// 모양 밖의 묶음이다. 걸린 경로나 글은 싣지 않는다: 검사를 지나지 않은 글이라 기록에 남기면 안 된다.
export class BundleRejected extends Error { constructor(readonly fault: BundleFault) { super(`bundle_${fault}`); } }

// 짝 없는 서로게이트는 UTF-8로 바꾸면 다른 글자가 된다. JSON 이스케이프로 들어올 수 있다.
export const wellFormed = (text: string): boolean => Buffer.from(text).toString() === text;
const Text = (max: number, shape: RegExp) => z.string().min(1).max(max).regex(shape).refine(wellFormed);
const Named = { path: z.string(), mode: z.enum(['100644', '100755']), blob: GitShaSchema };
const Entry = z.discriminatedUnion('change', [
  z.strictObject({ change: z.literal('added'), ...Named, size: z.number().int().nonnegative() }),
  z.strictObject({ change: z.literal('modified'), ...Named, size: z.number().int().nonnegative() }),
  z.strictObject({ change: z.literal('deleted'), ...Named }),
  z.strictObject({ change: z.literal('mode_changed'), ...Named }),
]);
export type BundleEntry = z.infer<typeof Entry>;
const Head = z.strictObject({
  format: z.literal('olive-change-bundle/v1'), repository: RepoIdSchema, base_commit: GitShaSchema, base_tree: GitShaSchema, result_tree: GitShaSchema,
  title: Text(256, /^\P{Cc}+$/u), body: Text(16_000, /^[\P{Cc}\n\t]+$/u), entries: z.array(Entry).min(1).max(ARTIFACT_LIMITS.changedFiles),
});
export interface ChangeBundle { readonly head: z.infer<typeof Head>; readonly files: readonly { path: string; content: Uint8Array; blobSha: string }[] }

// ---- 경로 ----

// 배정되지 않은 글자까지 막는다. 유니코드 판이 다른 쪽에서는 정규화가 달라진다.
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const GIT_FOLDER = /^(?:\.git[. ]*(?::.*)?|git~[0-9]+)$/;
const WINDOWS_CHARACTER = /[<>:"|?*]/;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9]|lpt[0-9]) *(?:\.|$)/;
// CLAUDE~1은 .claude를 가리킬 수 있어 보호 경로를 비껴간다.
const WINDOWS_SHORT_NAME = /^[^.]{0,6}~[0-9]+(?:\.[^.]{0,3})?$/;
// 소문자만으로는 ß와 SS, 낱말 끝의 ς와 σ가 갈려 대문자를 한 번 거친다.
const foldPath = (path: string) => path.normalize('NFKC').toLowerCase().toUpperCase().toLowerCase().normalize('NFKC');
function unusablePath(path: string): boolean {
  return !wellFormed(path) || pathProblem(path) !== null || UNSEEN.test(path) || WINDOWS_CHARACTER.test(path)
    || path.split('/').some(name => Buffer.byteLength(name) > NAME_MAX_BYTES)
    || foldPath(path).split('/').some(name => GIT_FOLDER.test(name) || /[. ]$/.test(name) || WINDOWS_DEVICE.test(name) || WINDOWS_SHORT_NAME.test(name));
}
const prefixesOf = (path: string) => path.split('/').map((_, index, names) => names.slice(0, index + 1).join('/'));
// 바뀐 파일의 자리가 결과 트리의 다른 이름과 부딪히는가. 접어서 같은데 철자가 다르거나, 한쪽은 파일이고 한쪽은 폴더인 자리다.
function refuseClashes(entries: readonly BundleEntry[], result: Iterable<string>): void {
  const places = new Map<string, Set<string>>();
  for (const path of result) for (const prefix of prefixesOf(path)) {
    const key = foldPath(prefix);
    places.set(key, (places.get(key) ?? new Set()).add(`${prefix === path ? 'file' : 'folder'}:${prefix}`));
  }
  for (const entry of entries) {
    if (entry.change !== 'deleted' && prefixesOf(entry.path).some(prefix => places.get(foldPath(prefix))!.size > 1)) throw new BundleRejected('path_conflict');
  }
}

// ---- 읽기 ----

function readHead(bytes: Buffer): z.infer<typeof Head> {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); } catch { throw new BundleRejected('head_unreadable'); }
  // 같은 키 두 번, 다른 이스케이프, 빈칸이 모두 여기서 걸린다. 같은 뜻의 머리는 바이트가 하나뿐이다.
  if (!bytes.equals(Buffer.from(canonicalJson(value)))) throw new BundleRejected('head_not_canonical');
  const parsed = Head.safeParse(value);
  if (!parsed.success) throw new BundleRejected('head_shape');
  return parsed.data;
}
function isText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return true; } catch { return false; }
}
// repositories는 봇이 스스로 아는 저장소의 ID다. 기준 트리와의 대조는 하지 않으므로 읽은 뒤 applyBundle까지 불러야 한다.
export function readBundle(bytes: Uint8Array, repositories: { has(id: number): boolean }): ChangeBundle {
  if (bytes.byteLength > CANDIDATE_MAX_BYTES || bytes.byteLength < LENGTH_BYTES) throw new BundleRejected('size');
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headEnd = LENGTH_BYTES + buffer.readUInt32BE(0);
  if (headEnd > buffer.byteLength) throw new BundleRejected('size');
  const head = readHead(buffer.subarray(LENGTH_BYTES, headEnd));
  if (!repositories.has(head.repository)) throw new BundleRejected('repository');
  if (head.entries.some(entry => unusablePath(entry.path))) throw new BundleRejected('path');
  if (head.entries.some((entry, index) => index > 0 && Buffer.compare(Buffer.from(head.entries[index - 1]!.path), Buffer.from(entry.path)) >= 0)) throw new BundleRejected('entry_order');
  const files: ChangeBundle['files'][number][] = [];
  let from = headEnd;
  for (const entry of head.entries) {
    if (!('size' in entry)) continue;
    if (from + entry.size > buffer.byteLength) throw new BundleRejected('content_length');
    files.push({ path: entry.path, content: buffer.subarray(from, from + entry.size), blobSha: entry.blob });
    from += entry.size;
  }
  if (from !== buffer.byteLength) throw new BundleRejected('content_length');
  for (const file of files) {
    if (gitBlobSha(file.content) !== file.blobSha) throw new BundleRejected('content_mismatch');
    if (!isText(file.content)) throw new BundleRejected('content_binary');
  }
  // 지우거나 고쳤다는 파일은 모두 기준에 있어야 한다. 한 파일이 다른 파일의 폴더인 기준은 없다.
  const inBase = new Set(head.entries.filter(entry => entry.change !== 'added').map(entry => entry.path));
  for (const path of inBase) if (prefixesOf(path).slice(0, -1).some(prefix => inBase.has(prefix))) throw new BundleRejected('path_conflict');
  refuseClashes(head.entries, head.entries.filter(entry => entry.change !== 'deleted').map(entry => entry.path));
  return { head, files };
}

// ---- 기준 트리와 대조 ----

// base는 GitHub에서 읽은 기준 트리의 잎 전부다. 잎이 하나라도 빠지거나 다르면 base_tree에서 걸린다.
export function applyBundle({ head }: ChangeBundle, base: readonly BaseLeaf[]): void {
  // 바뀌지 않은 심볼릭 링크와 하위 모듈도 받지 않는다. 링크는 검증이 저장소 밖을 읽는 길이 된다.
  if (base.some(leaf => leaf.mode !== '100644' && leaf.mode !== '100755')) throw new BundleRejected('base_special_mode');
  if (treeOf(base) !== head.base_tree) throw new BundleRejected('base_tree');
  const leaves = new Map(base.map(leaf => [leaf.path, leaf]));
  for (const { change, path, mode, blob } of head.entries) {
    const old = leaves.get(path);
    const fits = change === 'added' ? old === undefined
      : change === 'modified' ? old !== undefined && old.blobSha !== blob
        : change === 'deleted' ? old !== undefined && old.blobSha === blob && old.mode === mode
          : old !== undefined && old.blobSha === blob && old.mode !== mode;
    if (!fits) throw new BundleRejected('base_entry');
    if (change === 'deleted') leaves.delete(path);
    else leaves.set(path, { path, mode, blobSha: blob });
  }
  refuseClashes(head.entries, leaves.keys());
  if (treeOf([...leaves.values()]) !== head.result_tree) throw new BundleRejected('result_tree');
}
// 트리를 만들 수 없는 잎 목록(파일이면서 폴더)은 어떤 트리 SHA와도 같지 않다.
function treeOf(leaves: readonly BaseLeaf[]): string | null {
  try { return gitTreeSha(leaves); } catch { return null; }
}
