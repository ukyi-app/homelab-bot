import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadPublisherConfig } from '../src/config.js';
import { Denied } from '../src/contracts.js';
import { assertAllowed } from '../src/github-app.js';
import { parseKnowledgeChunk } from '../src/olive-control-knowledge.js';
import type { KnowledgePiece } from '../src/olive-control-knowledge.js';
import { KNOWLEDGE_FAILURE_CAUSES, repositoryKnowledgeReader } from '../src/repository-knowledge.js';
import type { KnowledgeFailureCause, RepositoryKnowledgePorts } from '../src/repository-knowledge.js';

// 네트워크를 쓰지 않는다. 글, 번호, 키는 꾸며 낸 값이다. 응답의 모양은 docs.github.com의 "Get a reference", "Get a tree",
// "Get a blob", "Create an installation access token for an app" 예시를 따른다.
const NAME = 'ukyi-app/olive-knowledge';
const ID = 5150;
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const { privateKey: signingKey } = generateKeyPairSync('ed25519');
const sha1 = (value: string | Buffer) => createHash('sha1').update(value).digest('hex');
const sha256 = (value: Buffer) => createHash('sha256').update(value).digest('hex');
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

interface FileSpec { bytes: Buffer; mode?: string; type?: string }
type Files = Record<string, string | Buffer | FileSpec>;
interface Sent { method: string; path: string; authorization: string; body: unknown; signal: AbortSignal }
type Tree = { sha: string; url: string; truncated: boolean; tree: { path: string; mode: string; type: string; sha: string; size?: number; url: string }[] };

// 커밋마다 트리를 갖고 가지가 커밋을 가리키는 가짜 GitHub. 커밋 SHA로 목록을 물으면 응답의 sha도 그 커밋 SHA다. 읽으면 안 되는 가지와 PR에도 답하므로, 읽는 쪽이 넘어가면 표식이 답에 실린다.
class FakeGitHub {
  readonly sent: Sent[] = [];
  readonly refs = new Map<string, string>();
  readonly commits = new Map<string, Tree>();
  readonly blobs = new Map<string, Buffer>();
  repository: Record<string, unknown> = { id: ID, full_name: NAME, private: true, visibility: 'private', default_branch: 'main' };
  granted: Record<string, string> = { contents: 'read', metadata: 'read' };
  // 지금 깔린 설치의 번호와 지금 통하는 토큰. 바꾸면 옛 설치의 발급은 404, 옛 토큰은 401이다.
  installation = 900;
  token = 'ghs_fixture';
  // 답을 바꾸는 자리. undefined를 돌려주면 원래 답이다.
  override: (sent: Sent, nth: number) => Response | Promise<Response> | undefined = () => undefined;
  push(branch: string, files: Files): string {
    const tree = Object.entries(files).map(([path, value]) => {
      const spec: FileSpec = typeof value === 'string' ? { bytes: Buffer.from(value) } : Buffer.isBuffer(value) ? { bytes: value } : value;
      const sha = sha1(Buffer.concat([Buffer.from(`blob ${spec.bytes.length}\0`), spec.bytes]));
      this.blobs.set(sha, spec.bytes);
      const type = spec.type ?? 'blob';
      return { path, mode: spec.mode ?? '100644', type, sha, ...(type === 'blob' ? { size: spec.bytes.length } : {}), url: 'https://api.github.com/x' };
    });
    const sha = sha1(JSON.stringify([branch, this.commits.size, tree]));
    this.commits.set(sha, { sha, url: 'https://api.github.com/x', truncated: false, tree });
    this.refs.set(branch, sha);
    return sha;
  }
  readonly send = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.github.com');
    const sent: Sent = { method: init.method ?? 'GET', path: url.pathname + url.search, authorization: new Headers(init.headers).get('authorization') ?? '',
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined, signal: init.signal! };
    this.sent.push(sent);
    return await this.override(sent, this.sent.filter(other => other.path === sent.path).length) ?? this.route(sent);
  }) as typeof fetch;
  private route({ path, authorization }: Sent): Response {
    if (path === `/app/installations/${this.installation}/access_tokens`) {
      return json({ token: this.token, expires_at: new Date(Date.now() + 3_600_000).toISOString(), permissions: this.granted, repository_selection: 'selected', repositories: [{ id: ID, full_name: NAME }] }, 201);
    }
    const at = (prefix: string) => path.startsWith(`/repos/${NAME}${prefix}`) ? path.slice(`/repos/${NAME}${prefix}`.length) : undefined;
    if (path === `/repos/${NAME}/installation`) return json({ id: this.installation, account: { login: 'ukyi-app' } });
    if (path.startsWith('/repos/') && authorization !== `Bearer ${this.token}`) return json({ message: 'Bad credentials' }, 401);
    if (path === `/repos/${NAME}`) return json(this.repository);
    const branch = at('/git/ref/heads/');
    if (branch !== undefined && this.refs.has(branch)) return json({ ref: `refs/heads/${branch}`, node_id: 'x', object: { type: 'commit', sha: this.refs.get(branch), url: 'x' } });
    const found = this.commits.get(at('/git/trees/')?.replace('?recursive=1', '') ?? '');
    if (found) return json(found);
    const blob = this.blobs.get(at('/git/blobs/') ?? '');
    // GitHub은 base64를 60자마다 줄바꿈해 준다.
    if (blob) return json({ sha: at('/git/blobs/'), node_id: 'x', size: blob.length, encoding: 'base64', url: 'x', content: blob.toString('base64').replace(/.{60}/g, '$&\n') });
    return json({ message: 'Not Found' }, 404);
  }
  paths(): string[] { return this.sent.map(sent => `${sent.method} ${sent.path}`); }
  count(part: string): number { return this.sent.filter(sent => sent.path.includes(part)).length; }
}

const FILES: Files = { 'INDEX.md': '# 색인\n', 'lessons/a.md': '배운 것\n', 'runbooks/deep/er/b.md': '절차\r\n끝 개행 없음' };
function setup(files: Files = FILES, over: Partial<RepositoryKnowledgePorts> = {}) {
  const github = new FakeGitHub();
  const head = github.push('main', files);
  const logs: Record<string, unknown>[] = [];
  // 걸린 시간은 돌릴 때마다 달라 logs에서 떼어 둔다. 줄의 차례는 logs와 같다.
  const times: Record<string, number>[] = [];
  const reader = repositoryKnowledgeReader({ source: { app: { appId: '12345', privateKey }, repositoryId: ID }, send: github.send,
    log: (event, fields = {}) => {
      const timed = ([key]: [string, unknown]) => key.endsWith('_ms');
      logs.push({ event, ...Object.fromEntries(Object.entries(fields).filter(field => !timed(field))) });
      times.push(Object.fromEntries(Object.entries(fields).filter(timed)) as Record<string, number>);
    }, ...over });
  const ask = (commit: string | null = null, offset = 0, closed: AbortSignal = new AbortController().signal) => reader.ask({ commit, offset }, closed);
  return { github, head, logs, times, ask, preread: reader.preread };
}
const failedLog = (cause: KnowledgeFailureCause) => ({ event: 'olive_link_knowledge', result: 'read_failed', cause });
const refused = (reason: string) => ({ state: 'unavailable', reason });
function chunk(piece: KnowledgePiece) {
  assert.equal(piece.state, 'chunk', JSON.stringify(piece));
  return piece as Extract<KnowledgePiece, { state: 'chunk' }>;
}
// 감독처럼 끝까지 이어 묻고, 조각마다 계약의 해석기를 지난 뒤 이은 바이트를 digest와 견준다.
async function whole(ask: ReturnType<typeof setup>['ask']) {
  const parts: Buffer[] = [];
  let commit: string | null = null;
  for (let at = 0; ;) {
    const piece = chunk(await ask(commit, at));
    parseKnowledgeChunk({ in_reply_to: '00000000-0000-4000-8000-000000000001', asked_commit: commit, offset: at, piece });
    const bytes = Buffer.from(piece.chunk_b64url, 'base64url');
    parts.push(bytes);
    at += bytes.length;
    commit = piece.commit;
    if (at < piece.total) continue;
    const all = Buffer.concat(parts);
    assert.equal(sha256(all), piece.bundle_digest);
    return { bytes: all, digest: piece.bundle_digest, value: JSON.parse(all.toString('utf8')) as { v: number; commit: string; files: { path: string; text: string }[]; left_out: { path: string; reason: string }[] } };
  }
}
const until = async (cond: () => boolean) => { for (let i = 0; i < 400 && !cond(); i++) await new Promise(resolve => { setTimeout(resolve, 5); }); assert.ok(cond()); };
// 끊기 전에는 영영 답하지 않는다. AbortSignal.timeout의 타이머는 프로세스를 붙들지 않으므로 응답 대기가 대신 붙든다.
const hang = (signal: AbortSignal) => new Promise<Response>((_resolve, reject) => {
  const alive = setInterval(() => {}, 1000);
  signal.addEventListener('abort', () => { clearInterval(alive); reject(signal.reason as Error); });
});

test('읽는 곳: main의 커밋 하나만 읽는다. 다른 가지와 닫힌 PR에 심은 표식은 답에 없고, 나간 요청은 정해진 경로뿐이다', async () => {
  const h = setup();
  const MARK = 'MARKER-NOT-MERGED';
  h.github.push('bot/draft', { 'INDEX.md': MARK, 'lessons/a.md': MARK });
  h.github.override = sent => sent.path.includes('/pulls') ? json([{ number: 1, state: 'closed', title: MARK, body: MARK }]) : undefined;
  const { bytes, value } = await whole(h.ask);
  assert.equal(bytes.toString('utf8').includes(MARK), false);
  assert.deepEqual(value, { v: 1, commit: h.head, files: [{ path: 'INDEX.md', text: '# 색인\n' }, { path: 'lessons/a.md', text: '배운 것\n' }, { path: 'runbooks/deep/er/b.md', text: '절차\r\n끝 개행 없음' }], left_out: [] });
  const tree = h.github.commits.get(h.head)!;
  const repo = `GET /repos/${NAME}`;
  assert.deepEqual(h.github.paths().slice(0, 5), [`${repo}/installation`, 'POST /app/installations/900/access_tokens', repo, `${repo}/git/ref/heads/main`, `${repo}/git/trees/${h.head}?recursive=1`]);
  assert.deepEqual(h.github.paths().slice(5, -1).sort(), tree.tree.map(entry => `${repo}/git/blobs/${entry.sha}`).sort());
  assert.equal(h.github.paths().at(-1), repo);
  assert.deepEqual(h.logs, [{ event: 'olive_link_knowledge', result: 'chunk', files: 3, left_out: 0, bytes: bytes.length, bundle: 'read' }]);
});

test('허용 경로: 리뷰 App의 목록에는 지식 저장소의 main과 글만 더해졌고, 다른 저장소와 다른 가지는 여전히 막힌다', () => {
  const blob = 'a'.repeat(40);
  for (const path of [`/repos/${NAME}/git/ref/heads/main`, `/repos/${NAME}/git/blobs/${blob}`]) assert.doesNotThrow(() => { assertAllowed('GET', path); }, path);
  for (const [method, path] of [['GET', `/repos/${NAME}/git/ref/heads/bot/draft`], ['GET', `/repos/${NAME}/git/ref/heads/main2`], ['GET', `/repos/${NAME}/git/blobs/${blob.slice(1)}`], ['GET', `/repos/${NAME}/contents/INDEX.md`],
    ['POST', `/repos/${NAME}/git/blobs`], ['GET', '/repos/ukyi-app/other/git/ref/heads/main'], ['GET', `/repos/ukyi-app/other/git/blobs/${blob}`]] as const) {
    assert.throws(() => { assertAllowed(method, path); }, Denied, `${method} ${path}`);
  }
});

test('토큰: 저장소 하나와 contents 읽기만 요청하고, 더 넓거나 다른 권한을 받으면 저장소를 하나도 읽지 않는다', async () => {
  const h = setup();
  await h.ask();
  assert.deepEqual(h.github.sent.filter(sent => sent.method === 'POST').map(sent => sent.body), [{ repository_ids: [ID], permissions: { contents: 'read' } }]);
  for (const granted of [{ contents: 'write' }, { contents: 'read', pull_requests: 'read' }, { metadata: 'read' }] as Record<string, string>[]) {
    const wide = setup();
    wide.github.granted = granted;
    assert.deepEqual(await wide.ask(), refused('read_failed'), JSON.stringify(granted));
    assert.deepEqual(wide.logs, [failedLog('permission_mismatch')], JSON.stringify(granted));
    assert.deepEqual(wide.github.paths(), [`GET /repos/${NAME}/installation`, 'POST /app/installations/900/access_tokens'], JSON.stringify(granted));
  }
});

test('이어 묻기: 쥔 묶음에서 답해 글을 다시 읽지 않는다. main이 움직이면 changed이고, 물은 커밋을 요청에 싣지 않으며, 처음부터 물으면 새 커밋의 글만 온다', async () => {
  const long = Object.fromEntries(Array.from({ length: 5 }, (_, n) => [`lessons/${n}.md`, `앞판${'가'.repeat(8_000)}`]));
  const h = setup(long);
  const first = chunk(await h.ask());
  assert.ok(first.total > 2 * 32_768);
  const blobs = h.github.count('/git/blobs/');
  assert.equal(chunk(await h.ask(first.commit, 32_768)).bundle_digest, first.bundle_digest);
  assert.equal(h.github.count('/git/blobs/'), blobs);
  const next = h.github.push('main', Object.fromEntries(Object.keys(long).map(path => [path, `새판${'나'.repeat(8_000)}`])));
  assert.deepEqual(await h.ask(first.commit, 65_536), refused('changed'));
  assert.equal(h.github.count('/git/blobs/'), blobs);
  const after = await whole(h.ask);
  assert.equal(after.value.commit, next);
  assert.equal(after.bytes.toString('utf8').includes('앞판'), false);
  // 쥔 적 없는 커밋도 같은 답이고 GitHub에 묻지 않는다.
  const unknown = 'f'.repeat(40);
  assert.deepEqual(await h.ask(unknown), refused('changed'));
  assert.equal(h.github.count(unknown), 0);
  // 묶음에 없는 위치에는 줄 바이트가 없다.
  assert.deepEqual(await h.ask(next, after.bytes.length), refused('changed'));
});

test('같은 커밋: 트리와 글이 다른 차례로 와도, 봇이 다시 떠도 묶음의 digest가 같고 이어 묻던 조각이 맞는다', async () => {
  const files: Files = { 'skills/나.md': 'x', 'INDEX.md': 'i', 'lessons/B.md': 'b', 'lessons/a.md': 'a', 'lessons/long.md': 'z'.repeat(9_001), 'lessons/bad.md': Buffer.from([0xff, 0xfe]), 'runbooks/r.md': 'r' };
  const one = setup(files);
  const two = setup(files);
  two.github.commits.get(two.head)!.tree.reverse();
  const slow = two.github.commits.get(two.head)!.tree.at(-1)!.sha;
  two.github.override = async sent => { if (sent.path.endsWith(slow)) await new Promise(resolve => { setTimeout(resolve, 20); }); return undefined as unknown as Response; };
  const [left, right] = [await whole(one.ask), await whole(two.ask)];
  assert.equal(left.value.commit, right.value.commit);
  assert.equal(left.digest, right.digest);
  assert.deepEqual(left.value.files.map(file => file.path), ['INDEX.md', 'lessons/B.md', 'lessons/a.md', 'runbooks/r.md', 'skills/나.md']);
  assert.deepEqual(left.value.left_out, [{ path: 'lessons/bad.md', reason: 'not_utf8' }, { path: 'lessons/long.md', reason: 'too_large' }]);
  const restarted = setup(files);
  assert.equal(chunk(await restarted.ask(one.head, 10)).bundle_digest, left.digest);
});

test('묶음의 모양: 감독 구현이 만든 표본(accept/knowledge-chunk)의 글로 만들면 그 표본과 같은 바이트다', async () => {
  const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('../../test/fixtures/olive-control-v2/accept/knowledge-chunk.json', import.meta.url)), 'utf8')) as { message: { body: { piece: { commit: string; chunk_b64url: string } } } };
  const expected = Buffer.from(fixture.message.body.piece.chunk_b64url, 'base64url').toString('utf8');
  const shape = JSON.parse(expected) as { files: { path: string; text: string }[]; left_out: { path: string }[] };
  const h = setup(Object.fromEntries([...shape.left_out.map(item => [item.path, 'x'.repeat(9_001)]), ...shape.files.map(item => [item.path, item.text])]) as Files);
  const { bytes } = await whole(h.ask);
  assert.equal(bytes.toString('utf8').replace(h.head, fixture.message.body.piece.commit), expected);
});

test('대상: 색인과 세 폴더의 .md 보통 파일만 읽는다. 링크, 실행 파일, 서브모듈, 다른 자리의 글은 읽지도 적지도 않는다', async () => {
  const raw = (text: string, mode: string, type?: string): FileSpec => ({ bytes: Buffer.from(text), mode, ...(type ? { type } : {}) });
  const h = setup({ 'README.md': 'OUT', 'docs/lessons/x.md': 'OUT', 'lessons/x.txt': 'OUT', 'lessonsx/x.md': 'OUT', 'sub/INDEX.md': 'OUT', 'lessons/link.md': raw('../README.md', '120000'), 'lessons/run.md': raw('OUT', '100755'),
    'skills/module.md': raw('OUT', '160000', 'commit'), 'skills/dir.md': raw('OUT', '040000', 'tree'), 'skills/dir.md/ok.md': 'IN' });
  const { value } = await whole(h.ask);
  assert.deepEqual([value.files, value.left_out], [[{ path: 'skills/dir.md/ok.md', text: 'IN' }], []]);
  assert.equal(h.github.count('/git/blobs/'), 1);
});

test('글 하나의 상한: 9,000자까지 담고 넘으면 그 글만 뺀다. 글자는 코드 포인트로 세고, BOM과 개행은 그대로 둔다', async () => {
  const h = setup({ 'lessons/edge.md': '😀'.repeat(9_000), 'lessons/over.md': '😀'.repeat(8_999) + 'ab', 'lessons/huge.md': 'x'.repeat(36_001), 'lessons/bom.md': '\ufeff글\r\n', 'lessons/cut.md': Buffer.from('가').subarray(0, 2) });
  const { value } = await whole(h.ask);
  assert.deepEqual(value.files.map(file => [file.path, file.text.length]), [['lessons/bom.md', 4], ['lessons/edge.md', 18_000]]);
  assert.equal(value.files[0]!.text, '\ufeff글\r\n');
  assert.deepEqual(value.left_out, [{ path: 'lessons/cut.md', reason: 'not_utf8' }, { path: 'lessons/huge.md', reason: 'too_large' }, { path: 'lessons/over.md', reason: 'too_large' }]);
});

test('묶음의 상한: 대상 64개와 262,144바이트까지이고, 하나라도 넘으면 있는 것만 주지 않고 too_large다', async () => {
  const many = (count: number, last: string | Buffer = 'x') => Object.fromEntries(Array.from({ length: count }, (_, n) => [`lessons/${String(n).padStart(2, '0')}.md`, n === count - 1 ? last : 'x'])) as Files;
  // 담지 못한 글도 수에 든다.
  assert.equal(chunk(await setup(many(64, Buffer.from([0xff]))).ask()).state, 'chunk');
  const over = setup(many(65, Buffer.from([0xff])));
  assert.deepEqual(await over.ask(), refused('too_large'));
  assert.equal(over.github.count('/git/blobs/'), 0);
  const pages = (last: number) => Object.fromEntries(Array.from({ length: 30 }, (_, n) => [`lessons/${String(n).padStart(2, '0')}.md`, 'a'.repeat(n === 29 ? last : 8_700)])) as Files;
  const base = chunk(await setup(pages(0)).ask()).total;
  const full = setup(pages(262_144 - base));
  assert.equal((await whole(full.ask)).bytes.length, 262_144);
  const past = setup(pages(262_144 - base + 1));
  assert.deepEqual(await past.ask(), refused('too_large'));
  assert.deepEqual(past.logs, [{ event: 'olive_link_knowledge', result: 'too_large' }]);
});

test('규칙과 다른 응답은 read_failed다: 번호, 이름, 공개, 잘린 트리, 다른 커밋의 트리, 글의 이름, 크기, 내용, 오류와 리다이렉트. 기록에는 정한 까닭 이름 하나만 남는다', async () => {
  const LEAK = 'MARKER-ERROR-BODY';
  const change = (part: string, edit: (value: Record<string, unknown>) => unknown) => (h: ReturnType<typeof setup>) => {
    const plain = h.github.send;
    let inside = false;
    h.github.override = async sent => {
      if (inside || !sent.path.includes(part)) return undefined as unknown as Response;
      inside = true;
      const original = await (await plain(`https://api.github.com${sent.path}`, { headers: { authorization: sent.authorization } })).json() as Record<string, unknown>;
      inside = false;
      return json(edit(original));
    };
  };
  const repository = (over: Record<string, unknown>) => (h: ReturnType<typeof setup>) => { h.github.repository = { ...h.github.repository, ...over }; };
  const status = (part: string, code: number) => (h: ReturnType<typeof setup>) => {
    h.github.override = sent => sent.path.includes(part) ? new Response(LEAK, { status: code, headers: { location: `https://example.invalid/${LEAK}` } }) : undefined;
  };
  const broken = (part: string, respond: () => Response) => (h: ReturnType<typeof setup>) => { h.github.override = sent => sent.path.includes(part) ? respond() : undefined; };
  // 404와 422는 요청마다 뜻이 다르다. 표에 없는 자리는 상태의 100의 자리만 남는다.
  const special: Record<string, KnowledgeFailureCause> = { '/installation 404': 'installation_missing', '/access_tokens 422': 'token_refused' };
  const cases: [string, (h: ReturnType<typeof setup>) => void, KnowledgeFailureCause][] = [
    ['저장소 번호가 다름', repository({ id: ID + 1 }), 'repository_mismatch'],
    ['저장소 이름이 다름', repository({ full_name: 'ukyi-app/renamed' }), 'repository_mismatch'],
    ['공개 저장소', repository({ private: false, visibility: 'public' }), 'repository_public'],
    ['공개 범위 칸이 없는 공개 저장소', repository({ private: false, visibility: undefined }), 'repository_public'],
    ['두 칸이 어긋남', repository({ visibility: 'public' }), 'repository_public'],
    ['읽는 사이 공개로 바뀜', h => { h.github.override = (sent, nth) => sent.path === `/repos/${NAME}` && nth > 1 ? json({ ...h.github.repository, private: false, visibility: 'public' }) : undefined; }, 'repository_public'],
    ['다른 가지의 ref', change('/git/ref/', value => ({ ...value, ref: 'refs/heads/main-old' })), 'unknown'],
    ['커밋이 아닌 ref', change('/git/ref/', value => ({ ...value, object: { ...value.object as object, type: 'tag' } })), 'unknown'],
    ['다른 커밋의 트리', change('/git/trees/', value => ({ ...value, sha: 'e'.repeat(40) })), 'unknown'],
    ['잘린 트리', change('/git/trees/', value => ({ ...value, truncated: true })), 'tree_truncated'],
    ['글의 SHA가 다름', change('/git/blobs/', value => ({ ...value, sha: 'e'.repeat(40) })), 'blob_mismatch'],
    ['글의 크기가 다름', change('/git/blobs/', value => ({ ...value, size: (value.size as number) + 1 })), 'blob_mismatch'],
    // 길이는 그대로 두고 첫 바이트만 바꾼다. 이름과 크기 칸만 견주면 지나간다.
    ['글의 내용이 다름', change('/git/blobs/', value => { const bytes = Buffer.from(value.content as string, 'base64'); bytes[0]! ^= 1; return { ...value, content: bytes.toString('base64') }; }), 'blob_mismatch'],
    ['base64가 아닌 글', change('/git/blobs/', value => ({ ...value, encoding: 'utf-8' })), 'unknown'],
    ...['/installation', '/access_tokens', '/git/ref/', '/git/trees/', '/git/blobs/'].flatMap(part => [301, 403, 404, 409, 422, 429, 500, 503].map((code): typeof cases[number] =>
      [`${part} ${code}`, status(part, code), special[`${part} ${code}`] ?? (code >= 500 ? 'http_5xx' : code >= 400 ? 'http_4xx' : 'unknown')])),
    ['저장소 조회 404', h => { h.github.override = sent => sent.path === `/repos/${NAME}` ? new Response(LEAK, { status: 404 }) : undefined; }, 'repository_not_found'],
    ['토큰의 저장소가 다름', change('/access_tokens', value => ({ ...value, repositories: [{ id: ID + 1, full_name: LEAK }] })), 'repository_mismatch'],
    ['토큰의 권한이 다름', change('/access_tokens', value => ({ ...value, permissions: { contents: 'read', [LEAK]: 'read' } })), 'permission_mismatch'],
    // GitHub이 거절한 것이 아니다. 5xx로 적으면 GitHub의 장애로 읽힌다.
    ['연결 실패', broken('/git/ref/', () => { throw new Error(LEAK); }), 'unknown'],
    ['읽다가 끊긴 응답', broken('/git/ref/', () => new Response(new ReadableStream({ start(controller) { controller.error(new Error(LEAK)); } }))), 'unknown'],
    ['JSON이 아닌 응답', broken('/git/ref/', () => new Response(LEAK)), 'unknown'],
    ['꼴이 다른 응답', broken('/git/trees/', () => json({ [LEAK]: LEAK, sha: LEAK, truncated: LEAK, tree: LEAK })), 'unknown'],
  ];
  for (const [name, spoil, cause] of cases) {
    const h = setup();
    spoil(h);
    assert.deepEqual(await h.ask(), refused('read_failed'), name);
    assert.deepEqual(h.logs, [failedLog(cause)], name);
  }
  // 끊김의 두 까닭은 아래 "시한과 끊김"이 고정한다.
  assert.deepEqual([...new Set([...cases.map(([, , cause]) => cause), 'timeout', 'closed'])].sort(), [...KNOWLEDGE_FAILURE_CAUSES].sort());
  // 번호가 다르거나 공개이면 목록과 글을 읽기 전에 멈춘다.
  for (const over of [{ id: ID + 1 }, { private: false, visibility: 'public' }]) {
    const h = setup();
    repository(over)(h);
    await h.ask();
    assert.deepEqual([h.github.count('/git/trees/'), h.github.count('/git/blobs/')], [0, 0]);
  }
});

test('걸음: 저장소 확인과 main은 나란히, 목록과 글은 그 뒤에, 마지막 확인은 글을 다 읽은 뒤에 나간다. 첫 토큰은 한 번만 받는다', async () => {
  const h = setup();
  // 앞 요청이 하나도 답을 받기 전에 나간 요청들이 한 걸음이다.
  const steps: string[][] = [];
  let open: string[] | undefined;
  h.github.override = async sent => {
    if (!open) steps.push(open = []);
    const step = open;
    step.push(sent.path.replace(`/repos/${NAME}`, '').replace(/^(\/git\/(?:trees|blobs))\/.*$/, '$1'));
    await new Promise(resolve => { setTimeout(resolve, 20); });
    if (open === step) open = undefined;
    return undefined as unknown as Response;
  };
  const both = ['', '/git/ref/heads/main'];
  const read = [both, ['/git/trees'], ['/git/blobs', '/git/blobs', '/git/blobs'], ['']];
  const first = chunk(await h.ask());
  assert.deepEqual(steps.splice(0), [['/installation'], ['/app/installations/900/access_tokens'], ...read]);
  await h.ask(first.commit, 10);
  assert.deepEqual(steps.splice(0), [both, ['']]);
  h.github.push('main', { ...FILES, 'INDEX.md': '# 새 색인\n' });
  await h.ask();
  assert.deepEqual(steps.splice(0), read);
});

test('확인과 main이 함께 실패하면 어느 쪽이 먼저 끝나든 확인의 까닭만 남는다', async () => {
  const lost = () => { throw new Error('연결 끊김'); };
  const code = (status: number) => () => new Response('x', { status });
  const open = () => json({ id: ID, full_name: NAME, private: false, visibility: 'public' });
  const cases: [string, () => Response, () => Response, KnowledgeFailureCause][] = [
    ['없음과 5xx', code(404), code(500), 'repository_not_found'],
    ['공개와 4xx', open, code(404), 'repository_public'],
    ['5xx와 연결 실패', code(500), lost, 'http_5xx'],
    // 확인은 거절받은 적이 없다. main이 받은 거절을 까닭으로 적으면 안 된다.
    ['연결 실패와 5xx', lost, code(500), 'unknown'],
  ];
  for (const [name, confirm, main, cause] of cases) {
    for (const late of ['확인', 'main']) {
      const h = setup();
      h.github.override = async sent => {
        const part = sent.path === `/repos/${NAME}` ? '확인' : sent.path.includes('/git/ref/') ? 'main' : undefined;
        if (part === late) await new Promise(resolve => { setTimeout(resolve, 10); });
        return part === '확인' ? confirm() : part === 'main' ? main() : undefined as unknown as Response;
      };
      assert.deepEqual(await h.ask(), refused('read_failed'), `${name}, 늦은 쪽 ${late}`);
      assert.deepEqual(h.logs, [failedLog(cause)], `${name}, 늦은 쪽 ${late}`);
    }
  }
  // 답하지 않는 main은 끊는다. 시한까지 기다리면 까닭이 timeout으로 바뀐다.
  const stuck = setup(FILES, { timeoutMs: 2_000 });
  stuck.github.override = sent => sent.path === `/repos/${NAME}` ? open() : sent.path.includes('/git/ref/') ? hang(sent.signal) : undefined;
  assert.deepEqual(await stuck.ask(), refused('read_failed'));
  assert.deepEqual(stuck.logs, [failedLog('repository_public')]);
});

test('쥔 묶음도 물을 때마다 저장소를 확인한다: 공개로 바뀌면 답하지 않고 버리며, 되돌아오면 다시 읽는다', async () => {
  const h = setup();
  const first = chunk(await h.ask());
  h.github.repository = { ...h.github.repository, private: false, visibility: 'public' };
  assert.deepEqual(await h.ask(first.commit, 0), refused('read_failed'));
  h.github.repository = { ...h.github.repository, private: true, visibility: 'private' };
  const blobs = h.github.count('/git/blobs/');
  assert.equal(chunk(await h.ask(first.commit, 0)).bundle_digest, first.bundle_digest);
  assert.equal(h.github.count('/git/blobs/'), blobs + 3);
});

test('쥔 묶음에서 이어 줄 때도 보내기 직전에 저장소를 확인한다: main을 읽는 사이 공개로, 다른 번호나 이름으로 바뀌면 글을 보내지 않고 버린다', async () => {
  const cases: [string, Record<string, unknown>, KnowledgeFailureCause][] = [
    ['공개', { private: false, visibility: 'public' }, 'repository_public'],
    ['번호', { id: ID + 1 }, 'repository_mismatch'],
    ['이름', { full_name: 'ukyi-app/renamed' }, 'repository_mismatch'],
  ];
  const [repo, ref] = [`GET /repos/${NAME}`, `GET /repos/${NAME}/git/ref/heads/main`];
  for (const [name, over, cause] of cases) {
    const h = setup();
    const first = chunk(await h.ask());
    const original = h.github.repository;
    // 나란히 나간 첫 확인이 먼저 답을 받은 뒤에 바뀐다.
    h.github.override = async sent => {
      if (sent.path.includes('/git/ref/')) { await new Promise(resolve => { setTimeout(resolve, 10); }); h.github.repository = { ...original, ...over }; }
      return undefined as unknown as Response;
    };
    let before = h.github.sent.length;
    assert.deepEqual(await h.ask(first.commit, 10), refused('read_failed'), name);
    assert.deepEqual(h.logs.at(-1), failedLog(cause), name);
    assert.deepEqual(h.github.paths().slice(before), [repo, ref, repo], name);
    h.github.override = () => undefined;
    h.github.repository = original;
    const blobs = h.github.count('/git/blobs/');
    assert.equal(chunk(await h.ask(first.commit, 10)).bundle_digest, first.bundle_digest, name);
    assert.equal(h.github.count('/git/blobs/'), blobs + 3, name);
    before = h.github.sent.length;
    assert.equal(chunk(await h.ask(first.commit, 10)).bundle_digest, first.bundle_digest, name);
    assert.deepEqual(h.github.paths().slice(before), [repo, ref, repo], name);
  }
});

test('보내기 직전의 확인을 기다리는 사이 main이 움직이면 물은 커밋의 조각을 준 뒤 다음 물음에 changed다', async () => {
  const h = setup();
  const first = chunk(await h.ask());
  const rest = Buffer.from(first.chunk_b64url, 'base64url').subarray(10).toString('base64url');
  const last = h.github.sent.filter(sent => sent.path === `/repos/${NAME}`).length + 2;
  h.github.override = async (sent, nth) => {
    if (sent.path === `/repos/${NAME}` && nth === last) {
      await new Promise(resolve => { setTimeout(resolve, 10); });
      h.github.push('main', { 'INDEX.md': '새판' });
    }
    return undefined as unknown as Response;
  };
  assert.deepEqual(await h.ask(first.commit, 10), { ...first, chunk_b64url: rest });
  assert.equal(h.github.count('/git/blobs/'), 3);
  assert.deepEqual(await h.ask(first.commit, 10), refused('changed'));
});

test('묶음을 쥐는 시간: main이 그대로면 세 시간 뒤에도 목록과 글을 다시 묻지 않고 같은 digest로 답한다. 조각을 주지 못한 물음이 만든 묶음도 쥔다', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  const h = setup();
  const first = chunk(await h.ask());
  const before = h.github.sent.length;
  t.mock.timers.tick(3 * 3_600_000);
  assert.deepEqual(chunk(await h.ask()), first);
  // 토큰은 한 시간짜리라 새로 받는다. 설치는 다시 찾지 않는다.
  assert.deepEqual(h.github.paths().slice(before), ['POST /app/installations/900/access_tokens', `GET /repos/${NAME}`, `GET /repos/${NAME}/git/ref/heads/main`, `GET /repos/${NAME}`]);
  assert.deepEqual(h.logs.map(line => line.bundle), ['read', 'held']);
  const past = setup();
  assert.deepEqual(await past.ask(past.head, 200_000), refused('changed'));
  t.mock.timers.tick(3 * 3_600_000);
  chunk(await past.ask());
  assert.deepEqual([past.github.count('/git/trees/'), past.github.count('/git/blobs/')], [1, 3]);
});

const PREREAD = 'olive_link_knowledge_preread';
test('미리 읽기: 첫 물음은 목록과 글을 다시 묻지 않고, 미리 읽지 않은 봇과 같은 답을 준다', async () => {
  const h = setup();
  await h.preread();
  const repo = `GET /repos/${NAME}`;
  assert.deepEqual(h.github.paths().slice(0, 5), [`${repo}/installation`, 'POST /app/installations/900/access_tokens', repo, `${repo}/git/ref/heads/main`, `${repo}/git/trees/${h.head}?recursive=1`]);
  const before = h.github.sent.length;
  const answer = chunk(await h.ask());
  assert.deepEqual(h.github.paths().slice(before), [repo, `${repo}/git/ref/heads/main`, repo]);
  assert.deepEqual(answer, chunk(await setup().ask()));
  const sizes = { files: 3, left_out: 0, bytes: answer.total };
  assert.deepEqual(h.logs, [{ event: PREREAD, result: 'held', ...sizes }, { event: 'olive_link_knowledge', result: 'chunk', ...sizes, bundle: 'held' }]);
});

test('미리 읽은 뒤 main이 움직이면 첫 물음에 새 커밋의 글이 오고, 미리 읽은 글은 답에 없다', async () => {
  const h = setup({ 'INDEX.md': '앞판', 'lessons/old.md': '앞판' });
  await h.preread();
  const next = h.github.push('main', { 'INDEX.md': '새판' });
  const { value, bytes } = await whole(h.ask);
  assert.deepEqual([value.commit, value.files], [next, [{ path: 'INDEX.md', text: '새판' }]]);
  assert.equal(bytes.toString('utf8').includes('앞판'), false);
});

test('미리 읽은 뒤 저장소가 공개로 바뀌거나 번호가 다르면 답하지 않고, 쥔 묶음을 버려 되돌아온 뒤에 다시 읽는다', async () => {
  const cases: [Record<string, unknown>, KnowledgeFailureCause][] = [[{ private: false, visibility: 'public' }, 'repository_public'], [{ id: ID + 1 }, 'repository_mismatch']];
  for (const [over, cause] of cases) {
    const h = setup();
    await h.preread();
    const original = h.github.repository;
    h.github.repository = { ...original, ...over };
    assert.deepEqual(await h.ask(), refused('read_failed'), cause);
    assert.deepEqual(h.logs.at(-1), failedLog(cause));
    h.github.repository = original;
    chunk(await h.ask());
    assert.deepEqual([h.github.count('/git/trees/'), h.github.count('/git/blobs/')], [2, 6], cause);
    // 미리 읽을 때 이미 그랬으면 글을 읽지 않는다.
    const early = setup();
    early.github.repository = { ...original, ...over };
    await early.preread();
    assert.deepEqual([early.logs, early.github.count('/git/trees/')], [[{ event: PREREAD, result: 'read_failed', cause }], 0]);
  }
});

test('미리 읽기가 실패하면 까닭 이름만 남기고 다시 하지 않으며, 다음 물음이 처음부터 읽는다', async () => {
  for (const [part, cause] of [['/installation', 'installation_missing'], ['/access_tokens', 'http_4xx'], ['/git/ref/', 'http_4xx'], ['/git/blobs/', 'http_4xx']] as const) {
    const h = setup();
    h.github.override = sent => sent.path.includes(part) ? new Response('MARKER-ERROR-BODY', { status: 404 }) : undefined;
    await h.preread();
    assert.deepEqual(h.logs, [{ event: PREREAD, result: 'read_failed', cause }], part);
    h.github.override = () => undefined;
    const before = h.github.sent.length;
    await new Promise(resolve => { setTimeout(resolve, 20); });
    assert.equal(h.github.sent.length, before, part);
    chunk(await h.ask());
    assert.deepEqual(h.github.paths().slice(before, before + 2), [`GET /repos/${NAME}/installation`, 'POST /app/installations/900/access_tokens'], part);
  }
  const big = setup(Object.fromEntries(Array.from({ length: 65 }, (_, n) => [`lessons/${n}.md`, 'x'])));
  await big.preread();
  assert.deepEqual(big.logs, [{ event: PREREAD, result: 'too_large' }]);
  for (const by of ['timeout', 'closed'] as const) {
    const stop = new AbortController();
    const h = setup(FILES, by === 'timeout' ? { timeoutMs: 40 } : { shutdown: stop.signal });
    h.github.override = sent => sent.path.includes('/git/blobs/') ? hang(sent.signal) : undefined;
    const reading = h.preread();
    await until(() => h.github.count('/git/blobs/') > 0);
    if (by === 'closed') stop.abort();
    await reading;
    assert.deepEqual(h.logs, [{ event: PREREAD, result: 'read_failed', cause: by }]);
  }
});

test('미리 읽는 중에 온 물음: 매달린 미리 읽기를 끊고 바로 읽어 답한다. 두 읽기의 요청은 겹치지 않고, 이미 받은 설치와 토큰은 다시 받지 않는다', async () => {
  for (const [part, installations, tokens] of [['/installation', 2, 1], ['/access_tokens', 1, 2], ['/git/ref/', 1, 1], ['/git/trees/', 1, 1], ['/git/blobs/', 1, 1]] as const) {
    const h = setup();
    let prereading = true;
    let open = 0;
    h.github.override = async sent => {
      if (!prereading) { assert.equal(open, 0, `${part}: 미리 읽기의 요청이 남아 있다`); return undefined as unknown as Response; }
      if (!sent.path.includes(part)) return undefined as unknown as Response;
      open++;
      try { return await hang(sent.signal); } finally { open--; prereading = false; }
    };
    const reading = h.preread();
    await until(() => open > 0);
    const answer = chunk(await h.ask());
    await reading;
    assert.equal(answer.commit, h.head, part);
    assert.deepEqual(h.logs.map(line => [line.event, line.result]), [[PREREAD, 'gave_way'], ['olive_link_knowledge', 'chunk']], part);
    assert.deepEqual([h.github.count(`${NAME}/installation`), h.github.count('/access_tokens')], [installations, tokens], part);
  }
  // 물음이 먼저 왔으면 미리 읽지 않는다.
  const late = setup();
  await late.ask();
  const before = late.github.sent.length;
  await late.preread();
  assert.deepEqual([late.github.sent.length, late.logs.length], [before, 1]);
});

test('방금 받은 토큰의 401: 다시 발급하지 않고 바로 실패로 답한다', async () => {
  const h = setup(FILES, { timeoutMs: 1000 });
  h.github.override = (sent, nth) => {
    if (sent.path.endsWith('/installation') && nth === 1) return hang(sent.signal);
    if (sent.path === `/repos/${NAME}`) return new Response('x', { status: 401 });
    return sent.path.endsWith('/access_tokens') && nth > 1 ? hang(sent.signal) : undefined;
  };
  const reading = h.preread();
  await until(() => h.github.sent.length > 0);
  assert.deepEqual(await h.ask(), refused('read_failed'));
  await reading;
  assert.deepEqual(h.logs, [{ event: PREREAD, result: 'gave_way' }, failedLog('http_4xx')]);
  assert.equal(h.github.count('/access_tokens'), 1);
});

test('거절된 토큰: 미리 읽기나 물음이 그 토큰으로 실패하면 버리고, 다음 물음은 새 토큰으로 답한다', async () => {
  for (const first of ['preread', 'ask'] as const) {
    const h = setup();
    h.github.token = 'ghs_refused';
    h.github.override = sent => sent.authorization === 'Bearer ghs_refused' ? new Response('x', { status: 403 }) : undefined;
    await h[first]();
    assert.deepEqual([h.logs.at(-1)!.result, h.logs.at(-1)!.cause], ['read_failed', 'http_4xx'], first);
    h.github.token = 'ghs_next';
    assert.equal((await h.ask()).state, 'chunk', first);
    assert.equal(h.github.count('/access_tokens'), 2, first);
  }
});

test('설치가 바뀐 뒤의 첫 물음: 옛 설치의 토큰 발급이 404면 같은 물음 안에서 설치부터 한 번 다시 읽어 답한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const timeouts = t.mock.method(AbortSignal, 'timeout');
  for (const when of ['미리 읽기 성공 직후', '발급을 기다리다 비켜섬', '두 시간 뒤'] as const) {
    const h = setup();
    if (when === '발급을 기다리다 비켜섬') h.github.override = (sent, nth) => sent.path.includes('/900/') && nth === 1 ? hang(sent.signal) : undefined;
    const reading = h.preread();
    if (when === '발급을 기다리다 비켜섬') await until(() => h.github.count('/access_tokens') > 0);
    else await reading;
    if (when === '두 시간 뒤') t.mock.timers.tick(2 * 3_600_000);
    h.github.installation = 901;
    h.github.token = 'ghs_next';
    const before = h.github.sent.length;
    timeouts.mock.resetCalls();
    const answer = await h.ask();
    await reading;
    assert.equal(answer.state, 'chunk', when);
    assert.deepEqual(h.github.paths().slice(before).filter(path => /installation/.test(path)),
      ['POST /app/installations/900/access_tokens', `GET /repos/${NAME}/installation`, 'POST /app/installations/901/access_tokens'], when);
    assert.deepEqual(h.logs.slice(1).map(line => [line.event, line.result, line.bundle]), [['olive_link_knowledge', 'chunk', 'read']], when);
    assert.equal(timeouts.mock.calls.filter(call => call.arguments[0] === 15_000).length, 1, `${when}: 다시 읽어도 시한은 하나다`);
  }
});

test('설치부터 다시 읽는 것은 물려받은 설치의 토큰 발급이 404일 때 한 번뿐이다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  // 실패한 물음이 설치를 찾은 수와 토큰을 청한 수.
  const cases = [
    { part: '/access_tokens', status: 404, inherited: true, sent: [1, 2], cause: 'http_4xx' },
    { part: '/access_tokens', status: 404, inherited: false, sent: [1, 1], cause: 'http_4xx' },
    { part: '/access_tokens', status: 403, inherited: true, sent: [0, 1], cause: 'http_4xx' },
    { part: '/access_tokens', status: 422, inherited: true, sent: [0, 1], cause: 'token_refused' },
    { part: '/access_tokens', status: 500, inherited: true, sent: [0, 1], cause: 'http_5xx' },
    { part: `/repos/${NAME}`, status: 404, inherited: true, sent: [0, 1], cause: 'repository_not_found' },
  ] as const;
  for (const { part, status, inherited, sent, cause } of cases) {
    const h = setup();
    if (inherited) await h.preread();
    t.mock.timers.tick(2 * 3_600_000);
    const before = h.github.sent.length;
    h.github.override = request => request.path.endsWith(part) ? new Response('x', { status }) : undefined;
    assert.deepEqual(await h.ask(), refused('read_failed'));
    const label = `${part} ${status} ${inherited}`;
    assert.deepEqual(h.logs.at(-1), failedLog(cause), label);
    const paths = h.github.paths().slice(before);
    assert.deepEqual([paths.filter(path => path.endsWith('/installation')).length, paths.filter(path => path.endsWith('/access_tokens')).length], sent, label);
  }
});

test('걸린 시간: 한 걸음마다 밀리초와 전체를 남기고, 하지 않은 걸음은 칸이 없다. 줄에는 글, 경로, 커밋, 저장소 이름이 없다', async () => {
  const h = setup({ 'INDEX.md': 'MARKER-TEXT', 'lessons/marker-path.md': 'MARKER-TEXT' });
  h.github.override = async () => { await new Promise(resolve => { setTimeout(resolve, 20); }); return undefined as unknown as Response; };
  await h.preread();
  const { commit } = chunk(await h.ask());
  h.github.push('main', FILES);
  await h.ask(commit, 1);
  await h.ask();
  h.github.repository = { ...h.github.repository, private: false };
  await h.ask();
  const [all, held] = [['total_ms', 'installation_ms', 'head_ms', 'bundle_ms'], ['total_ms', 'head_ms', 'confirm_ms']];
  assert.deepEqual(h.times.map(line => Object.keys(line)), [all, held, ['total_ms', 'head_ms'], ['total_ms', 'head_ms', 'bundle_ms', 'confirm_ms'], ['total_ms', 'head_ms']]);
  for (const { total_ms: total, ...steps } of h.times) {
    for (const ms of [total, ...Object.values(steps)]) assert.ok(Number.isInteger(ms) && ms! >= 0);
    assert.ok(total! >= Math.max(...Object.values(steps)));
  }
  // 타이머는 1밀리초쯤 일찍 울릴 수 있다. 첫 확인은 토큰까지, 목록과 글은 둘을 차례로 기다린다.
  assert.ok(h.times[0]!.installation_ms! >= 15 && h.times[0]!.head_ms! >= 35 && h.times[0]!.bundle_ms! >= 35);
  assert.ok(h.times[1]!.head_ms! >= 15 && h.times[1]!.confirm_ms! >= 15);
  const lines = JSON.stringify([h.logs, h.times]);
  for (const text of ['MARKER', 'marker-path', 'INDEX', 'lessons', commit, h.github.refs.get('main')!, NAME, 'olive-knowledge', String(ID)]) assert.equal(lines.includes(text), false, text);
});

test('미리 읽기와 물음의 기본 시한은 각각 15초다', async t => {
  const timeouts = t.mock.method(AbortSignal, 'timeout');
  const h = setup();
  await h.preread();
  assert.deepEqual(timeouts.mock.calls[0]?.arguments, [15_000]);
  timeouts.mock.resetCalls();
  await h.ask();
  assert.deepEqual(timeouts.mock.calls[0]?.arguments, [15_000]);
});

test('시한과 끊김: 시간이 지나거나 연결이 닫히거나 봇이 멈추면 돌던 읽기를 끊고 read_failed이며 더 요청하지 않는다', async () => {
  for (const part of ['/installation', '/access_tokens', '/git/ref/', '/git/blobs/']) {
    for (const by of ['timeout', 'closed', 'shutdown'] as const) {
      const cut = new AbortController();
      const h = setup(FILES, by === 'timeout' ? { timeoutMs: 40 } : by === 'shutdown' ? { shutdown: cut.signal } : {});
      h.github.override = sent => sent.path.includes(part) ? hang(sent.signal) : undefined;
      const answer = h.ask(null, 0, by === 'closed' ? cut.signal : undefined);
      await until(() => h.github.count(part) > 0);
      if (by !== 'timeout') cut.abort();
      assert.deepEqual(await answer, refused('read_failed'), `${by} ${part}`);
      assert.deepEqual(h.logs, [failedLog(by === 'timeout' ? 'timeout' : 'closed')], `${by} ${part}`);
      const sent = h.github.sent.length;
      await new Promise(resolve => { setImmediate(resolve); });
      assert.equal(h.github.sent.length, sent, `${by} ${part}`);
    }
  }
  const h = setup();
  assert.deepEqual(await h.ask(null, 0, AbortSignal.abort()), refused('read_failed'));
  assert.deepEqual(h.logs, [failedLog('closed')]);
  assert.equal(h.github.sent.length, 0);
});

test('동시에 하나: 앞 물음의 요청이 모두 끝난 뒤에 다음 물음이 시작한다. 글 하나가 실패하면 나머지 읽기를 끊는다', async () => {
  const h = setup();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  h.github.override = async (sent, nth) => { if (sent.path.includes('/git/ref/') && nth === 1) await gate; return undefined as unknown as Response; };
  const answers = [h.ask(), h.ask()];
  await until(() => h.github.count('/git/ref/') === 1);
  await new Promise(resolve => { setTimeout(resolve, 20); });
  assert.equal(h.github.sent.length, 4);
  release();
  const [one, two] = await Promise.all(answers);
  assert.equal(chunk(one!).bundle_digest, chunk(two!).bundle_digest);
  assert.equal(h.github.count('/git/blobs/'), 3);

  // 나란한 둘 가운데 하나가 실패해도 다른 하나가 끝나야 다음 물음이 시작한다. 끊는 신호에 바로 끝나지 않는 요청으로 본다.
  for (const [failing, slow] of [[`/repos/${NAME}`, `/repos/${NAME}/git/ref/heads/main`], [`/repos/${NAME}/git/ref/heads/main`, `/repos/${NAME}`]] as const) {
    const pair = setup();
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    pair.github.override = async (sent, nth) => {
      if (nth === 1 && sent.path === failing) return new Response('x', { status: 500 });
      if (nth === 1 && sent.path === slow) await held;
      return undefined as unknown as Response;
    };
    const asked = [pair.ask(), pair.ask()];
    await until(() => pair.github.count(slow) > 0);
    await new Promise(resolve => { setTimeout(resolve, 20); });
    assert.equal(pair.github.sent.length, 4, failing);
    finish();
    assert.deepEqual((await Promise.all(asked)).map(piece => piece.state), ['unavailable', 'chunk'], failing);
  }

  const many = setup(Object.fromEntries(Array.from({ length: 40 }, (_, n) => [`lessons/${n}.md`, `${n}`])));
  let failed = false;
  many.github.override = sent => { if (!sent.path.includes('/git/blobs/')) return undefined; if (failed) return hang(sent.signal); failed = true; return new Response('x', { status: 500 }); };
  assert.deepEqual(await many.ask(), refused('read_failed'));
  assert.ok(many.github.count('/git/blobs/') <= 8);
  // 나머지를 끊은 것이 아니라 먼저 실패한 글이 까닭이다.
  assert.deepEqual(many.logs, [failedLog('http_5xx')]);
});

test('꺼짐: 물음마다 not_configured이고 GitHub 요청이 없다. 미리 읽지 않고 그 줄도 없다', async () => {
  const h = setup(FILES, { source: undefined });
  await h.preread();
  assert.deepEqual([h.github.sent, h.logs], [[], []]);
  for (const [commit, offset] of [[null, 0], [h.head, 0], [h.head, 5]] as const) assert.deepEqual(await h.ask(commit, offset), refused('not_configured'));
  assert.deepEqual([h.github.sent, h.logs, h.times], [[], Array(3).fill({ event: 'olive_link_knowledge', result: 'not_configured' }), [{}, {}, {}]]);
});

test('설정: 링크가 꺼지면 읽지 않고, 기본은 꺼짐이며, on은 리뷰 App 키와 저장소 번호가 있어야 하고, 그 밖의 값은 기동을 거절한다', () => {
  const env = { DATABASE_URL: 'postgresql://u:p@db/x', DISCORD_BOT_TOKEN: 't', GRAFANA_READER_TOKEN: 't', HEALTHCHECKS_PING_URL: 'https://hc.example/x', GITHUB_REVIEW_WEBHOOK_SECRET: 'fixture-webhook-secret',
    WORKER_URL: 'http://worker:8080/', GRAFANA_URL: 'http://grafana/', KUBERNETES_API_URL: 'https://k8s/',
    WORKER_CONTROL_PRIVATE_KEY: signingKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    RUNTIME_POLICIES: JSON.stringify({ revision: 'r1', owner: '100000000000000001', guild: '100000000000000002', conversationChannel: '100000000000000003', notificationChannel: '100000000000000004', dmEnabled: false, services: ['homelab-bot'] }) };
  const linked = { OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm', OLIVE_LINK_SUPERVISOR_HOST: 'supervisor.olive-system.svc', OLIVE_LINK_SUPERVISOR_PORT: '8443', OLIVE_LINK_SUPERVISOR_NAMESPACE: 'olive-system',
    OLIVE_LINK_SUPERVISOR_DNS_NAME: 'supervisor.olive-system.svc', OLIVE_LINK_FRONT_DOOR_NAMESPACE: 'homelab-bot', OLIVE_LINK_POLICY_REVISION: 'policy-7', OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt',
    OLIVE_LINK_TLS_KEY_FILE: '/t/key', OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' };
  const app = { GITHUB_REVIEW_APP_ID: '1', GITHUB_REVIEW_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
  const load = (extra: Record<string, string>) => loadPublisherConfig({ ...env, ...extra }, Date.now());
  const problems = (extra: Record<string, string>): readonly string[] => { try { load(extra); } catch (error) { assert.ok(error instanceof ConfigError); return error.problems; } return []; };
  assert.equal('frontKnowledgeLookup' in load({ FRONT_KNOWLEDGE_LOOKUP: 'yes' }), false);
  assert.equal('frontKnowledgeLookup' in load({ ...linked, ...app, FRONT_KNOWLEDGE_REPOSITORY_ID: '5150' }), false);
  assert.equal('frontKnowledgeLookup' in load({ ...linked, FRONT_KNOWLEDGE_LOOKUP: 'off' }), false);
  const on = load({ ...linked, ...app, FRONT_KNOWLEDGE_LOOKUP: 'on', FRONT_KNOWLEDGE_REPOSITORY_ID: '5150' });
  assert.deepEqual([on.frontKnowledgeLookup, on.reviewEnabled, on.changePr, on.taskLane, on.frontPublication, on.frontReview, on.frontApproval, on.frontPullLookup, on.frontBaseLookup],
    [{ repositoryId: 5150 }, false, null, null, undefined, undefined, undefined, undefined, undefined]);
  assert.deepEqual(problems({ ...linked, FRONT_KNOWLEDGE_LOOKUP: 'on' }), ['FRONT_KNOWLEDGE_REPOSITORY_ID(missing)', 'FRONT_KNOWLEDGE_LOOKUP(on requires GITHUB_REVIEW_APP_ID, GITHUB_REVIEW_APP_PRIVATE_KEY)']);
  for (const id of ['', '0', '-1', '1.5', 'x', '9999999999999999']) assert.deepEqual(problems({ ...linked, ...app, FRONT_KNOWLEDGE_LOOKUP: 'on', FRONT_KNOWLEDGE_REPOSITORY_ID: id }), ['FRONT_KNOWLEDGE_REPOSITORY_ID(invalid)'], id);
  for (const value of ['true', 'ON', '']) assert.deepEqual(problems({ ...linked, FRONT_KNOWLEDGE_LOOKUP: value }), ['FRONT_KNOWLEDGE_LOOKUP(invalid)'], value);
});

test('정적: 읽는 쪽을 만드는 곳은 조립 하나이고, 쓰기 App의 모듈을 부르지 않는다', () => {
  const src = fileURLToPath(new URL('../../src/', import.meta.url));
  const text = (name: string) => readFileSync(src + name, 'utf8');
  assert.deepEqual(readdirSync(src).filter(name => name.endsWith('.ts') && text(name).includes("from './repository-knowledge.js'")).sort(), ['front-remember-expiry.ts', 'front-remember.ts', 'knowledge-write.ts', 'main.ts', 'olive-link.ts']);
  // 올리는 쪽과 닫는 쪽은 저장소의 이름과 확인만 함께 쓴다. 읽는 쪽을 만들지 않는다.
  for (const name of ['front-remember.ts', 'front-remember-expiry.ts', 'knowledge-write.ts']) assert.doesNotMatch(text(name), /repositoryKnowledgeReader/);
  assert.match(text('olive-link.ts'), /import type \{ RepositoryKnowledgeReader \} from '\.\/repository-knowledge\.js'/);
  assert.deepEqual([...text('repository-knowledge.ts').matchAll(/from '(\.[^']+)'/g)].map(match => match[1]).sort(), ['./github-app.js', './github-app.js', './log.js', './olive-control-knowledge.js', './olive-control-limits.js', './review.js']);
});
