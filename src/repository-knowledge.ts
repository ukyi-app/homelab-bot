// 감독의 지식 글 조회(knowledge_fetch)에 답할 조각을 만든다: 비공개 지식 저장소의 main 끝 커밋 하나에서 대상 글을 모두 읽어 묶음으로 만들고 나눠 준다.
// 저장소와 브랜치는 여기와 github-app.ts의 허용 경로에 글자 그대로 있다. 설정이나 물음으로 바꿀 수 있으면 병합 전의 글이 근거로 섞인다.
// 읽는 자격은 리뷰 App에서 이 저장소 하나와 contents 읽기로 좁힌 토큰이다. 글, 경로, 오류의 글은 기록하지 않는다.
// 묶음의 바이트 모양과 상한은 olive의 src/contract/v2.md "지식 글 조회"가 정하고 두 저장소가 함께 지킨다.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { GitHubApi, GitHubAppAuth, GitHubTokenError, appJwt } from './github-app.js';
import type { BoundRepository, GitHubAppCredentials } from './github-app.js';
import type { Log } from './log.js';
import type { KnowledgeFetch, KnowledgePiece, KnowledgeUnavailableReason } from './olive-control-knowledge.js';
import { KNOWLEDGE_CHUNK_MAX_BYTES, KNOWLEDGE_MAX_BYTES } from './olive-control-limits.js';
import { GitHubError } from './review.js';

export const KNOWLEDGE_REPOSITORY = 'ukyi-app/olive-knowledge';
const MAIN_REF = 'refs/heads/main';
const MAIN_PATH = '/git/ref/heads/main';
const FOLDERS = ['lessons/', 'runbooks/', 'skills/'] as const;
const REGULAR_FILE = '100644';
// 글 하나의 상한. 유니코드 코드 포인트로 센다.
export const KNOWLEDGE_TEXT_MAX_CHARS = 9_000;
// 담은 글과 담지 못한 글을 합친 수의 상한.
export const KNOWLEDGE_FILES_MAX = 64;
// UTF-8 한 글자는 4바이트 이하라, 이보다 큰 파일은 읽지 않아도 글자 상한을 넘는다.
const TEXT_MAX_BYTES = KNOWLEDGE_TEXT_MAX_CHARS * 4;
const BLOB_READS = 8;
// 물음 하나의 읽기를 모두 합친 시한. 감독이 조각들을 기다리는 예산(30초)보다 짧아야 실패가 모름이 아니라 read_failed로 간다.
export const KNOWLEDGE_READ_TIMEOUT_MS = 15_000;

// read_failed의 까닭으로 기록에 남길 수 있는 이름의 전부. 감독에게는 보내지 않는다.
export const KNOWLEDGE_FAILURE_CAUSES = [
  // 리뷰 App이 이 저장소에 설치돼 있지 않다.
  'installation_missing',
  // 토큰 요청이 422로 거절됐다. 설정한 번호의 저장소가 설치 범위에 없는 것과 App에 contents 읽기가 없는 것을 상태 코드로는 가르지 못한다.
  'token_refused',
  'permission_mismatch', 'repository_not_found', 'repository_mismatch', 'repository_public', 'tree_truncated', 'blob_mismatch',
  'timeout',
  // 감독과의 연결이 닫혔거나 봇이 멈춘다.
  'closed',
  'http_4xx', 'http_5xx', 'unknown',
] as const;
export type KnowledgeFailureCause = typeof KNOWLEDGE_FAILURE_CAUSES[number];
class KnowledgeFailure extends Error {
  constructor(readonly failure: KnowledgeFailureCause) { super(failure); }
}
// 토큰을 받는 단계의 404는 저장소나 설치 조회의 답이 아니다.
export const isMissing = (error: unknown) => error instanceof GitHubError && !(error instanceof GitHubTokenError) && error.status === 404;
// refusals는 GitHub이 실제로 돌려준 거절의 100의 자리다. GitHubError의 상태만 보면 연결 실패와 읽지 못한 응답도 5xx로 보인다.
// 오류의 글은 견주기만 하고 옮기지 않는다: 스키마 오류의 글에는 저장소의 내용이 섞일 수 있다.
export function causeOf(error: unknown, refusals: ReadonlySet<number>): KnowledgeFailureCause {
  if (error instanceof KnowledgeFailure) return error.failure;
  if (!(error instanceof GitHubError)) return 'unknown';
  if (error instanceof GitHubTokenError) {
    // 이 오류의 message는 github-app.ts가 정한 고정 코드다.
    if (error.message === 'token_permission_mismatch') return 'permission_mismatch';
    if (error.message === 'token_repository_mismatch') return 'repository_mismatch';
    if (error.status === 422) return 'token_refused';
  }
  const hundreds = Math.floor(error.status / 100);
  if (!refusals.has(hundreds)) return 'unknown';
  return hundreds === 4 ? 'http_4xx' : hundreds === 5 ? 'http_5xx' : 'unknown';
}

export interface RepositoryKnowledgePorts {
  // 스위치(FRONT_KNOWLEDGE_LOOKUP)가 켜졌을 때만 있다. 없으면 GitHub를 읽지 않고 not_configured다.
  source: { app: GitHubAppCredentials; repositoryId: number } | undefined;
  log: Log;
  now?: () => number;
  send?: typeof fetch;
  timeoutMs?: number;
  shutdown?: AbortSignal;
}
export type RepositoryKnowledgeReader = (asked: KnowledgeFetch, closed: AbortSignal) => Promise<KnowledgePiece>;
export interface RepositoryKnowledge {
  ask: RepositoryKnowledgeReader;
  // 첫 물음이 읽을 것을 미리 읽어 쥔다. 봇이 뜰 때 한 번 부르고 기다리지 않는다. 실패해도 던지지 않고 다시 하지 않는다.
  preread: () => Promise<void>;
}

const Sha = z.string().regex(/^[0-9a-f]{40}$/);
// app_slug는 쓰는 쪽만 본다. 없거나 꼴이 달라도 읽는 길은 그대로여야 한다.
const Installation = z.object({ id: z.number().int().positive(), app_slug: z.string().optional().catch(undefined) });
const Repository = z.object({ id: z.number().int().positive(), full_name: z.string(), private: z.boolean(), visibility: z.string().optional() });
const Ref = z.object({ ref: z.literal(MAIN_REF), object: z.object({ type: z.literal('commit'), sha: Sha }) });
const Tree = z.object({ sha: Sha, truncated: z.boolean(),
  tree: z.array(z.object({ path: z.string().min(1), mode: z.string(), type: z.string(), sha: Sha, size: z.number().int().nonnegative().optional() })) });
const Blob = z.object({ sha: Sha, size: z.number().int().nonnegative(), encoding: z.literal('base64'), content: z.string() });
type Entry = z.infer<typeof Tree>['tree'][number];
type Text = { text: string } | { reason: 'too_large' | 'not_utf8' };
interface Bundle { commit: string; bytes: Buffer; digest: string; files: number; leftOut: number }

// 읽는 글인가. 쓰는 쪽(front-remember.ts)도 이것으로 상한까지 남은 자리를 센다.
export const isKnowledgeFile = (file: { path: string; mode: string }) => file.mode === REGULAR_FILE
  && (file.path === 'INDEX.md' || (file.path.endsWith('.md') && FOLDERS.some(folder => file.path.startsWith(folder))));
const isTarget = (entry: Entry) => entry.type === 'blob' && isKnowledgeFile(entry);
const byPath = (left: { path: string }, right: { path: string }) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
// 바이트가 그 이름의 Git 객체가 맞는지 견주는 값. GitHub이 준 sha 칸만 견주면 내용이 다른 응답을 가리지 못한다.
const blobSha = (bytes: Buffer) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
// ignoreBOM이 참이어야 앞의 BOM이 글에 남는다. 기본값은 BOM을 지워 글이 저장소와 달라진다.
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function textOf(bytes: Buffer): Text {
  let text: string;
  try { text = strictUtf8.decode(bytes); } catch { return { reason: 'not_utf8' }; }
  return [...text].length > KNOWLEDGE_TEXT_MAX_CHARS ? { reason: 'too_large' } : { text };
}
// 키 순서와 정렬이 계약이다. 같은 커밋이 늘 같은 바이트여야 봇이 다시 떠도 이어 묻던 조각이 맞는다.
function bundleOf(commit: string, read: readonly ({ path: string } & Text)[]): Bundle {
  const sorted = [...read].sort(byPath);
  const files = sorted.flatMap(item => 'text' in item ? [{ path: item.path, text: item.text }] : []);
  const left_out = sorted.flatMap(item => 'reason' in item ? [{ path: item.path, reason: item.reason }] : []);
  const bytes = Buffer.from(JSON.stringify({ v: 1, commit, files, left_out }), 'utf8');
  return { commit, bytes, digest: createHash('sha256').update(bytes).digest('hex'), files: files.length, leftOut: left_out.length };
}
const unavailable = (reason: KnowledgeUnavailableReason): KnowledgePiece => ({ state: 'unavailable', reason });

// 기록에 남길 걸음마다의 밀리초. 하지 않은 걸음은 칸이 없고, 실패한 걸음은 실패할 때까지의 시간이며, 한 물음에서 두 번 한 걸음은 더한다.
// 토큰을 받은 시간은 그 토큰을 기다린 걸음(대개 head_ms)에 든다.
type Step = 'installation_ms' | 'head_ms' | 'bundle_ms' | 'confirm_ms';
function stopwatch() {
  const since = (at: number) => Math.round(performance.now() - at);
  const start = performance.now();
  const steps: Partial<Record<Step, number>> = {};
  return {
    async time<T>(step: Step, work: () => Promise<T>): Promise<T> {
      const at = performance.now();
      try { return await work(); } finally { steps[step] = (steps[step] ?? 0) + since(at); }
    },
    // total_ms는 앞 읽기가 끝나기를 기다린 시간도 든다. 감독이 기다린 시간과 견주는 값이다.
    fields: () => ({ total_ms: since(start), ...steps }),
  };
}
type Watch = ReturnType<typeof stopwatch>;

// 저장소의 설치를 찾고, 번호와 이름과 비공개를 확인한다. 어느 App의 자격으로 볼지는 부르는 쪽이 정한다: 읽는 쪽은 리뷰 App, 쓰는 쪽(front-remember.ts)은 쓰기 App이다.
export function knowledgeRepository(source: { app: GitHubAppCredentials; repositoryId: number }, api: GitHubApi, auth: GitHubAppAuth, now: () => number) {
  const read = async <T>(schema: z.ZodType<T>, repository: BoundRepository, suffix: string): Promise<T> =>
    schema.parse(await auth.withToken(repository, 'contents', token => api.call('GET', `/repos/${KNOWLEDGE_REPOSITORY}${suffix}`, token)));
  return {
    read,
    // appSlug는 그 자격의 App 이름이다. App이 만든 PR의 작성자는 `<이름>[bot]`이다.
    async bind(): Promise<BoundRepository & { appSlug: string | undefined }> {
      const found = await api.call('GET', `/repos/${KNOWLEDGE_REPOSITORY}/installation`, appJwt(source.app, now()))
        .catch((error: unknown) => { throw isMissing(error) ? new KnowledgeFailure('installation_missing') : error; });
      const installation = Installation.parse(found);
      return { id: source.repositoryId, fullName: KNOWLEDGE_REPOSITORY, installationId: installation.id, appSlug: installation.app_slug };
    },
    // 공개 저장소면 누구나 글과 병합 전 가지를 본다는 뜻이라 관리자가 정한 전제와 다르다.
    async confirm(repository: BoundRepository): Promise<void> {
      const found = await read(Repository, repository, '')
        .catch((error: unknown) => { throw isMissing(error) ? new KnowledgeFailure('repository_not_found') : error; });
      if (found.id !== repository.id || found.full_name !== repository.fullName) throw new KnowledgeFailure('repository_mismatch');
      if (!found.private || found.visibility === 'public') throw new KnowledgeFailure('repository_public');
    },
  };
}

export function repositoryKnowledgeReader(ports: RepositoryKnowledgePorts): RepositoryKnowledge {
  const { source, log } = ports;
  // 결과 이름과 수, 실패하면 정한 까닭 이름만 남긴다.
  const refuse = (reason: Exclude<KnowledgeUnavailableReason, 'read_failed'>, watch?: Watch): KnowledgePiece => { log('olive_link_knowledge', { result: reason, ...watch?.fields() }); return unavailable(reason); };
  if (!source) return { ask: async () => refuse('not_configured'), preread: async () => {} };

  const now = ports.now ?? Date.now;
  const send = ports.send ?? fetch;
  // 지금 도는 읽기의 신호. 물음과 미리 읽기는 하나씩만 돌고 자기 요청이 모두 끝나야 자리를 내주므로, 요청이 남의 신호를 쓰는 일이 없다.
  let signal: AbortSignal = AbortSignal.abort();
  const refusals = new Set<number>();
  // main은 저장소 확인과 나란히 읽어서 거절을 따로 모은다. 섞으면 확인의 연결 실패가 main이 받은 거절의 까닭으로 적힌다.
  const mainRefusals = new Set<number>();
  const api = new GitHubApi(async (url, init) => {
    signal.throwIfAborted();
    const response = await send(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
    if (!response.ok) (String(url).endsWith(MAIN_PATH) ? mainRefusals : refusals).add(Math.floor(response.status / 100));
    return response;
  }, now);
  // 받은 토큰은 이 안에만 있다. 새로 만들면 쥔 토큰도 버려진다.
  const access = () => knowledgeRepository(source, api, new GitHubAppAuth(source.app, api, now), now);
  let { read, bind, confirm } = access();
  let bound: BoundRepository | undefined;
  // 시간으로 버리지 않는다. 같은 커밋의 묶음은 늘 같은 바이트이고, 물음마다 main의 끝과 저장소를 새로 확인한 뒤에만 쓴다.
  let held: Bundle | undefined;
  // 토큰도 함께 버린다. 403을 받은 토큰은 만료 전까지 남아, 두면 다음 물음도 같은 토큰으로 거절된다.
  const forget = () => { held = undefined; bound = undefined; ({ read, bind, confirm } = access()); };

  const textFrom = async (repository: BoundRepository, entry: Entry): Promise<Text> => {
    if (entry.size === undefined) throw new Error('tree_invalid');
    if (entry.size > TEXT_MAX_BYTES) return { reason: 'too_large' };
    const blob = await read(Blob, repository, `/git/blobs/${entry.sha}`);
    const bytes = Buffer.from(blob.content, 'base64');
    if (blob.sha !== entry.sha || blob.size !== entry.size || bytes.length !== entry.size || blobSha(bytes) !== entry.sha) throw new KnowledgeFailure('blob_mismatch');
    return textOf(bytes);
  };
  // 상한을 넘으면 null이다.
  const build = async (repository: BoundRepository, head: string, cancel: () => void): Promise<Bundle | null> => {
    // 커밋 SHA로 물으면 GitHub은 그 커밋의 목록을 주고, 응답의 sha도 트리가 아니라 물은 커밋의 SHA다.
    const tree = await read(Tree, repository, `/git/trees/${head}?recursive=1`);
    if (tree.sha !== head) throw new Error('tree_mismatch');
    // 잘린 응답은 글이 빠진 목록이다.
    if (tree.truncated) throw new KnowledgeFailure('tree_truncated');
    const targets = tree.tree.filter(isTarget);
    if (targets.length > KNOWLEDGE_FILES_MAX) return null;
    const texts: ({ path: string } & Text)[] = [];
    const failures: unknown[] = [];
    const next = targets.values();
    // 하나가 실패하면 나머지를 끊되 모두 끝난 뒤에 던진다. 남은 읽기가 다음 물음과 겹치지 않게 한다.
    await Promise.all(Array.from({ length: BLOB_READS }, async () => {
      for (const entry of next) {
        try { texts.push({ path: entry.path, ...await textFrom(repository, entry) }); }
        catch (error) { failures.push(error); cancel(); return; }
      }
    }));
    if (failures.length) throw failures[0];
    const bundle = bundleOf(head, texts);
    return bundle.bytes.length > KNOWLEDGE_MAX_BYTES ? null : bundle;
  };
  // 저장소를 확인하면서 main의 끝을 함께 읽는다. 둘 다 끝난 뒤에 던진다: 남은 요청이 다음 물음과 겹치지 않게 한다.
  const confirmedHead = async (repository: BoundRepository, cancel: () => void): Promise<string> => {
    const [confirmed, main] = await Promise.allSettled([
      // 확인이 실패하면 main의 답은 쓸 데가 없다. 끊지 않으면 늦은 main이 시한을 넘겨 까닭이 timeout으로 바뀐다.
      confirm(repository).catch((error: unknown) => { cancel(); throw error; }),
      read(Ref, repository, MAIN_PATH),
    ]);
    if (confirmed.status === 'rejected') throw confirmed.reason;
    if (main.status === 'fulfilled') return main.value.object.sha;
    for (const hundreds of mainRefusals) refusals.add(hundreds);
    throw main.reason;
  };
  // 저장소를 확인하고 main의 끝을 읽는다. 쥔 묶음이 그 커밋의 것이 아니면 버린다.
  const open = async (watch: Watch, cancel: () => void): Promise<{ repository: BoundRepository; head: string }> => {
    const repository = bound ??= await watch.time('installation_ms', bind);
    const head = await watch.time('head_ms', () => confirmedHead(repository, cancel));
    if (held?.commit !== head) held = undefined;
    return { repository, head };
  };
  const answer = async ({ commit, offset }: KnowledgeFetch, watch: Watch, cancel: () => void): Promise<KnowledgePiece> => {
    const { repository, head } = await open(watch, cancel);
    // 물은 커밋은 견주기만 하고 요청에 싣지 않는다. 실으면 main 밖의 커밋을 달라고 할 수 있다.
    if (commit !== null && commit !== head) return refuse('changed', watch);
    const from = held ? 'held' : 'read';
    const bundle = held ?? await watch.time('bundle_ms', () => build(repository, head, cancel));
    // main이나 글을 읽는 사이 이름이 다른 저장소로 넘어갔거나 공개로 바뀌었으면 쥔 글도 새로 읽은 글도 보내지 않는다.
    await watch.time('confirm_ms', () => confirm(repository));
    if (!bundle) return refuse('too_large', watch);
    held = bundle;
    const { bytes, digest, files, leftOut } = bundle;
    // 그 커밋의 묶음에 없는 위치다. 처음부터 다시 묻게 한다.
    if (offset >= bytes.length) return refuse('changed', watch);
    log('olive_link_knowledge', { result: 'chunk', files, left_out: leftOut, bytes: bytes.length, bundle: from, ...watch.fields() });
    return { state: 'chunk', commit: head, bundle_digest: digest, total: bytes.length,
      chunk_b64url: bytes.subarray(offset, offset + KNOWLEDGE_CHUNK_MAX_BYTES).toString('base64url') };
  };

  let last: Promise<unknown> = Promise.resolve();
  // 앞 읽기의 요청이 모두 끝난 뒤에 돈다. cut은 이 읽기를 밖에서 끊는 신호다.
  const turn = <T>(cut: AbortSignal, work: (watch: Watch, cancel: () => void) => Promise<T>, failed: (cause: KnowledgeFailureCause, watch: Watch) => T): Promise<T> => {
    const watch = stopwatch();
    const timeout = AbortSignal.timeout(ports.timeoutMs ?? KNOWLEDGE_READ_TIMEOUT_MS);
    const run = last.then(async () => {
      // 앞 읽기에서 물려받은 설치는 그 사이 지워지고 새로 깔렸을 수 있다. 미리 읽기는 늘 맨 처음이라 물려받은 것이 없다.
      let inherited = bound !== undefined;
      for (;;) {
        // 실패한 읽기가 자기 신호를 끊었을 수 있어 stop은 읽을 때마다 새로 만든다. 시한은 하나를 나눠 쓴다.
        const stop = new AbortController();
        const limit = AbortSignal.any([cut, stop.signal, timeout, ...(ports.shutdown ? [ports.shutdown] : [])]);
        signal = limit;
        refusals.clear();
        mainRefusals.clear();
        try { return await work(watch, () => { stop.abort(); }); } catch (error) {
          // 끊긴 요청의 오류는 연결 실패와 같은 모양이라 먼저 끊은 신호로 가른다. stop은 글 하나가 실패해 나머지를 끊은 것이라 그 실패가 까닭이다.
          if (limit.aborted && limit.reason !== stop.signal.reason) return failed(limit.reason === timeout.reason ? 'timeout' : 'closed', watch);
          // 토큰 발급의 404는 그 번호의 설치가 없다는 뜻이다. 설치부터 한 번만 다시 읽는다.
          if (!inherited || !(error instanceof GitHubTokenError) || error.status !== 404) return failed(causeOf(error, refusals), watch);
          inherited = false;
          forget();
        }
      }
    });
    // 답은 버리고 끝난 때만 이어 준다. 답에는 글이 들어 있어, 그대로 두면 묶음을 버린 뒤에도 다음 물음까지 메모리에 남는다.
    last = run.then(() => undefined);
    return run;
  };
  // 물음이 하나라도 왔는가.
  const asked = new AbortController();
  return {
    ask(wanted, closed) {
      // 매달린 미리 읽기를 기다리면 미리 읽지 않은 때보다 늦어진다. 끊어도 그때까지 받은 설치와 토큰은 이 물음이 이어 쓴다.
      asked.abort();
      return turn(closed, (watch, cancel) => answer(wanted, watch, cancel), (cause, watch) => {
        forget();
        log('olive_link_knowledge', { result: 'read_failed', cause, ...watch.fields() });
        return unavailable('read_failed');
      });
    },
    async preread() {
      if (asked.signal.aborted) return;
      const end = (result: string, watch: Watch, more: Record<string, unknown> = {}) => { log('olive_link_knowledge_preread', { result, ...more, ...watch.fields() }); };
      await turn(asked.signal, async (watch, cancel) => {
        const { repository, head } = await open(watch, cancel);
        const bundle = await watch.time('bundle_ms', () => build(repository, head, cancel));
        if (!bundle) { end('too_large', watch); return; }
        // 보내기 직전의 확인은 이것을 쓰는 물음이 한다. 여기서는 아무에게도 보내지 않는다.
        held = bundle;
        end('held', watch, { files: bundle.files, left_out: bundle.leftOut, bytes: bundle.bytes.length });
      }, (cause, watch) => {
        if (cause === 'closed' && asked.signal.aborted) { end('gave_way', watch); return; }
        forget();
        end('read_failed', watch, { cause });
      });
    },
  };
}
