import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import type { PGlite } from '@electric-sql/pglite';
import { loadPublisherConfig } from '../src/config.js';
import type { Scope } from '../src/contracts.js';
import type { Database } from '../src/database.js';
import { INPUT_RETENTION_MS, inputByMessage, insertCancel, insertInput, raiseExecutionGeneration, settleJob } from '../src/front-input-jobs.js';
import type { InputSource } from '../src/front-input-jobs.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import { FrontPublisher } from '../src/front-publication.js';
import { frontRawBytes } from '../src/front-raw-bytes.js';
import type { FrontRawPort } from '../src/front-olive-desk.js';
import { FrontReplies, PUBLICATION_WINDOW_MS } from '../src/front-replies.js';
import type { FrontRepliesPorts } from '../src/front-replies.js';
import type { ReplyChannel } from '../src/front-reply-sender.js';
import { readReviewContent } from '../src/front-review-content.js';
import type { ReviewContent, ReviewContentFinding } from '../src/front-review-content.js';
import { REVIEW_TEXT } from '../src/front-review-text.js';
import { FrontReviewer, REVIEW_REFUSALS, REVIEW_SETTLE_MS } from '../src/front-review.js';
import type { ReviewRefusal } from '../src/front-review.js';
import { frontReviewPrecondition } from '../src/main.js';
import { digestOf } from '../src/olive-control-canonical.js';
import type { CandidateFetchOutcome } from '../src/olive-control-candidates.js';
import { PolicyGate } from '../src/policy.js';
import type { Policy } from '../src/policy.js';
import { reviewMarker } from '../src/review.js';
import type { ReviewPolicy } from '../src/review.js';
import { commitStop, prepareStop } from '../src/stop-ledger.js';
import { STOP_GATED_KEY, Store } from '../src/store.js';
import { askedPull, samePull } from '../src/review-request.js';
import { FAKE_APP_KEY, REPO } from './change-github-fake.js';
import { nextMessageId, sha256 } from './front-publication-harness.js';
import { localDatabase } from './helpers.js';

// 올리브의 PR 리뷰 게시: 내용 읽기(올리브의 표본과 대조), 하나라도 다르면 쓰기 0번, 답을 잃어도 리뷰는 하나, 스레드 요약, 스위치.

const NOW = 1_800_000_000_000;
const OWNER = 'fixture-owner';
const THREAD: Scope = { kind: 'thread', guild: 'fixture-guild', channel: 'fixture-thread', parent: 'fixture-chat' };
// 봇이 쓰지 않는 저장소 하나(src/blocked-repositories.ts).
const BLOCKED = 'ukyi-app/olive';
const HEAD = '4f1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f708192';
const NUMBER = 42;
const LINK = `https://github.com/${REPO.fullName}/pull/${NUMBER}`;
const SECRET = `ghp_${'Z'.repeat(36)}`;
const POSTED = /^POST .*\/reviews$/;
const LISTED = /^GET .*\/reviews$/;
const PULL_READ = /^GET .*\/pulls\/[0-9]+$/;

const opened: { pg: PGlite }[] = [];
afterEach(async () => { for (const each of opened.splice(0)) await each.pg.close(); });

// ---- 내용 ----

const finding = (values: Partial<ReviewContentFinding> = {}): ReviewContentFinding => ({ severity: 'P1', path: 'src/queue.ts', from_line: 12, to_line: 14, title: '빈 목록에서 멈춘다', detail: '목록이 비면 끝나지 않는다.\n길이를 먼저 본다.', cut: false, ...values });
const countsOf = (findings: ReviewContentFinding[]) => ({ P0: 0, P1: 0, P2: 0, P3: 0, ...Object.fromEntries((['P0', 'P1', 'P2', 'P3'] as const).map(severity => [severity, findings.filter(each => each.severity === severity).length])) });
function reviewOf(values: Partial<ReviewContent> = {}): Buffer {
  const findings = values.findings ?? [finding(), finding({ severity: 'P2', path: 'README.md', from_line: null, to_line: null, title: '설명이 낡았다', detail: '새 이름을 적는다.' })];
  return Buffer.from(JSON.stringify({ v: 1, repository: REPO.fullName, repository_id: REPO.id, number: NUMBER, head_commit: HEAD, verdict: 'changes_requested', counts: countsOf(findings), left_out: 0, omitted: { binary: 0, rules: 0 }, ...values, findings }));
}

test('내용 표본: 올리브가 받는 것은 같은 값으로 읽고 거절하는 것은 읽지 않는다', () => {
  const at = new URL('../../test/fixtures/olive-pull-review/', import.meta.url);
  const raw = readFileSync(new URL('samples.json', at));
  assert.match(readFileSync(new URL('SOURCE.md', at), 'utf8'), new RegExp(`^${sha256(raw)}  samples\\.json$`, 'm'));
  const samples = JSON.parse(raw.toString()) as { accept: { name: string; value: unknown; text: string; byte_length: number; sha256: string }[]; reject: { name: string; text: string }[] };
  assert.ok(samples.accept.length >= 3 && samples.reject.length > 0);
  for (const { name, value, text, byte_length, sha256: digest } of samples.accept) {
    const bytes = Buffer.from(text);
    assert.deepEqual([bytes.length, sha256(bytes)], [byte_length, digest], name);
    assert.deepEqual(readReviewContent(bytes), value, name);
  }
  for (const { name, text } of samples.reject) assert.equal(readReviewContent(Buffer.from(text)), null, name);
  const [first] = samples.accept;
  for (const bad of [Buffer.alloc(0), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(first!.text)]), Buffer.from(first!.text).subarray(0, -1), Buffer.from([0xff])]) assert.equal(readReviewContent(bad), null);
});

// ---- 틀 ----

type Fault = { status: number; headers?: Record<string, string> } | 'lost' | 'lost_after_apply';
interface PostedReview { id: number; commit_id: string; body: string; event: string; comments: { path: string; line: number; side: string; body: string }[] }
// 리뷰 App이 보는 GitHub. 요청과 달린 리뷰를 모두 남긴다.
class ReviewGitHub {
  pull = { number: NUMBER, state: 'open', draft: false, head: { sha: HEAD, repo: { id: REPO.id } as { id: number } | null }, base: { repo: { id: REPO.id, full_name: REPO.fullName, private: false } } };
  reviews: PostedReview[] = [];
  requests: { at: string; body: unknown }[] = [];
  tokens: unknown[] = [];
  faults: { place: RegExp; fault: Fault }[] = [];
  before?: (at: string) => Promise<void>;
  // 자격을 발급하기 바로 앞에서 부른다.
  issuing?: () => Promise<void>;
  constructor(private readonly now: () => number) {}
  fail(place: RegExp, fault: Fault): void { this.faults.push({ place, fault }); }
  count(place: RegExp): number { return this.requests.filter(({ at }) => place.test(at)).length; }
  readonly send: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const at = `${init.method ?? 'GET'} ${url.pathname}`;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    if (/access_tokens$/.test(at)) {
      this.tokens.push(body);
      await this.issuing?.();
      return json({ token: 'fixture-token', expires_at: new Date(this.now() + 3_600_000).toISOString(), permissions: body.permissions, repository_selection: 'selected', repositories: [{ id: REPO.id, full_name: REPO.fullName }] }, 201);
    }
    await this.before?.(at);
    this.requests.push({ at, body });
    const found = this.faults.findIndex(({ place }) => place.test(at));
    const fault = found < 0 ? undefined : this.faults.splice(found, 1)[0]!.fault;
    if (fault === 'lost') throw new TypeError('fetch failed');
    if (typeof fault === 'object') return new Response('{}', fault);
    if (PULL_READ.test(at)) return json(this.pull);
    if (LISTED.test(at)) { const page = Number(url.searchParams.get('page')); return json(this.reviews.slice((page - 1) * 100, page * 100)); }
    if (!POSTED.test(at)) throw new Error(`unexpected ${at}`);
    this.reviews.push({ id: 7000 + this.reviews.length, ...body });
    if (fault === 'lost_after_apply') throw new TypeError('fetch failed');
    return json({ id: this.reviews.at(-1)!.id });
  };
}

const LIMITS = { maxFindings: 20, maxInlineComments: 10, maxBodyChars: 20_000 };
const policyOf = (review: Partial<ReviewPolicy> = {}) => ({ revision: 'fixture-v1', confirmedAt: NOW, owner: OWNER, guild: 'fixture-guild', conversationChannel: 'fixture-chat', notificationChannel: 'fixture-notifications', dmEnabled: false, services: [],
  review: { repositories: [{ ...REPO, visibility: 'public' }], allowedBotAuthorIds: [], commentCommand: null, reviewDrafts: false, rereviewOnBaseMove: null, comparison: 'merge_base', reviewSince: 0, internalMarkers: ['fixture-corp-host'],
    input: { maxFiles: 10, maxFileBytes: 1_000, maxDiffBytes: 10_000, maxArchiveBytes: 10_000, maxBodyChars: 1_000 }, publish: LIMITS, reconcile: { maxPages: 1, maxReviewsPerRun: 1 }, ...review } }) as unknown as Policy;

async function setup(options: { review?: Partial<ReviewPolicy>; receive?: Pick<FrontRepliesPorts, 'publish' | 'review'>; database?: Database } = {}) {
  let db = options.database!;
  if (!db) { const local = await localDatabase(); opened.push(local); db = local.db; }
  await raiseExecutionGeneration(db, 3, NOW);
  const clock = { t: NOW + 1_000 };
  const now = () => clock.t;
  const github = new ReviewGitHub(now);
  const contents = new Map<string, Buffer>();
  const link = { up: true };
  const channel: ReplyChannel = { id: 1, open: () => link.up, execution: () => ({ known: false }), fetch: async (digest, offset): Promise<CandidateFetchOutcome> => {
    const bytes = contents.get(digest);
    return { answered: true, reply: { in_reply_to: randomUUID(), candidate_digest: digest, offset, piece: bytes ? { state: 'chunk', total: bytes.length, chunk_b64url: bytes.subarray(offset).toString('base64url') } : { state: 'unavailable' } } };
  } };
  // 접수대의 자리. 입력마다 관리자가 새로 쓴 말이다. 없으면 잊은 것이고, null이면 보관소가 준비되지 않은 것이다.
  const said = new Map<string, string | null>();
  const desk: Pick<FrontOliveDesk, 'request'> = { request: async ({ sourceRef }) => { const text = said.get(sourceRef); return text === undefined ? { state: 'gone' } : text === null ? { state: 'unready' } : { state: 'text', text }; } };
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const log = (event: string, fields: Record<string, unknown> = {}) => { logs.push({ event, fields }); };
  const store = new Store(db, now);
  const gate = PolicyGate.fixed(policyOf(options.review), db, now);
  const ledger = new FrontReplies({ db, now, log, ...(options.receive ?? { review: true }) });
  const app = { appId: '12345', privateKey: FAKE_APP_KEY };
  const reviewer = () => new FrontReviewer({ db, link: { replyChannel: () => link.up ? channel : null }, gate, store, desk, app, now, log, send: github.send });
  // 부를 때마다 새로 만들어 재시작 뒤처럼 메모리가 비어 있게 한다. 다른 게시기의 요청 도중에 부르면 겹쳐 뜬 다른 봇이다.
  const step = () => reviewer().step();
  const offer = async (digest: string, inputJobId: string, kind = 'pull_request_review') => {
    const body = { job_id: randomUUID(), kind, candidate_digest: digest, run_id: randomUUID(), input_job_id: inputJobId, stop_generation: 0, execution_generation: 3 };
    const job = { job_id: body.job_id, action: 'publication_candidate', request_digest: digestOf(body) };
    return { job, run: body.run_id, status: await ledger.receive(job, body) };
  };
  const ask = async (bytes: Buffer = reviewOf(), text: string | null = `이 PR 리뷰해 줘 ${LINK}`, input: { receivedAt?: number; source?: InputSource } = {}) => {
    const messageId = nextMessageId();
    // 부탁마다 시각이 달라야 알림을 낸 차례로 읽는다.
    clock.t += 1;
    const receivedAt = input.receivedAt ?? clock.t;
    const sourceRef = `front-raw/${randomUUID()}`;
    await insertInput(db, { messageId, scope: THREAD, actorId: OWNER, sourceRef, sourceDigest: 'a'.repeat(64), receivedAt, stopGeneration: 0, ...(input.source ? { source: input.source } : {}) }, receivedAt);
    said.set(sourceRef, text);
    const row = (await inputByMessage(db, messageId))!;
    await settleJob(db, 'front_input_jobs', row.jobId, 'queued', clock.t);
    contents.set(sha256(bytes), bytes);
    return { input: row, digest: sha256(bytes), ...await offer(sha256(bytes), row.jobId) };
  };
  const row = async (jobId: string) => (await db.query<Record<string, unknown>>('SELECT o.state, o.outcome, o.refusal, o.pr_number, r.retry_reason, r.inline, r.started_at IS NOT NULL AS started FROM front_output_jobs o LEFT JOIN front_reviews r ON r.job_id = o.job_id WHERE o.job_id = $1', [jobId])).rows[0]!;
  const notices = async () => (await db.query<{ key: string; payload: { content: string; channel: string; replyTo: string } }>('SELECT idempotency_key AS key, payload FROM outbox ORDER BY created_at, id')).rows;
  const texts = async () => (await notices()).map(({ payload }) => payload.content);
  return { db, clock, now, github, contents, link, said, logs, log, store, gate, ledger, app, channel, reviewer, step, offer, ask, row, notices, texts };
}
type Setup = Awaited<ReturnType<typeof setup>>;
// 정한 요청의 바로 앞에서 한 번만 끼어든다. 끼어든 일이 다시 요청을 보내도 되부르지 않는다.
function interrupt(s: Setup, place: RegExp, run: () => Promise<unknown>): void {
  s.github.before = async at => {
    if (!place.test(at)) return;
    delete s.github.before;
    await run();
  };
}
const stop = async (s: Setup) => { await prepareStop(s.store, 'fixture_admin'); await commitStop(s.store, 1, 'fixture_admin'); };
const SUMMARY = `PR에 리뷰를 달았어요. 고칠 것을 찾았어요. 지적 2건(P0 0, P1 1, P2 1, P3 0).\n${LINK}`;

// ---- 게시 ----

test('게시: 관리자가 적은 PR에 COMMENT 리뷰 하나를 달고, 지적의 글이 없는 요약 하나를 부탁한 글에 답한다', async () => {
  const s = await setup();
  const x = await s.ask();
  assert.deepEqual(x.status, { state: 'pending' });
  assert.equal(await s.step(), true);
  assert.equal(s.github.reviews.length, 1);
  const { id: _, body, ...review } = s.github.reviews[0]!;
  assert.deepEqual(review, { commit_id: HEAD, event: 'COMMENT', comments: [{ path: 'src/queue.ts', line: 14, side: 'RIGHT', body: '**[P1] 빈 목록에서 멈춘다** · 12-14줄\n\n목록이 비면 끝나지 않는다. 길이를 먼저 본다.' }] });
  const [marker, ...lines] = body.split('\n');
  assert.match(marker!, /^<!-- homelab-bot-review:r[0-9a-f]{24} -->$/);
  assert.deepEqual(lines, ['참고용 자동 리뷰예요. 승인·병합 판단이 아니고 안전을 보증하지도 않아요.', `고칠 것을 찾았어요. 지적 2건(P0 0, P1 1, P2 1, P3 0). 본 커밋은 \`${HEAD}\`예요.`, '지적 1건은 해당 줄에 댓글로 달았어요.', '',
    '**[P2] 설명이 낡았다** · `README.md`', '새 이름을 적는다.']);
  assert.deepEqual(await s.ledger.lookup(x.job), { state: 'confirmed', result: { outcome: 'posted', pr_number: NUMBER } });
  assert.deepEqual((await s.notices()).map(({ payload: { content, channel, replyTo } }) => ({ content, channel, replyTo })), [{ content: SUMMARY, channel: THREAD.channel, replyTo: x.input.messageId }]);
  assert.deepEqual(s.github.tokens, [{ repository_ids: [REPO.id], permissions: { contents: 'read', pull_requests: 'read' } }, { repository_ids: [REPO.id], permissions: { pull_requests: 'write' } }]);
  assert.equal(await s.step(), false);
});

test('게시: 판정이 무엇이든 이벤트는 COMMENT이고, 못 본 파일과 싣지 못한 지적과 글을 뺀 지적을 숨기지 않는다', async () => {
  const s = await setup({ review: { publish: { ...LIMITS, maxFindings: 2 } } });
  const kinds: [Partial<ReviewContent>, RegExp[]][] = [
    [{ verdict: 'pass', findings: [] }, [/^P0·P1 지적은 없었어요\. 지적 0건/m]],
    [{ verdict: 'pass', findings: [finding({ severity: 'P2' }), finding({ severity: 'P3', from_line: null, to_line: null })] }, [/^P0·P1 지적은 없었어요\. 지적 2건\(P0 0, P1 0, P2 1, P3 1\)/m]],
    [{ verdict: 'cannot_review', findings: [], omitted: { binary: 3, rules: 1 } }, [/판정하지 못했어요\. 통과했다는 뜻이 아니에요/, /글이 아닌 파일 3개, 규칙 파일 1개/]],
    [{ counts: { P0: 1, P1: 1, P2: 0, P3: 4 }, left_out: 3, findings: [finding({ severity: 'P3', title: '사소한 것' }), finding({ title: null, detail: null }), finding({ severity: 'P0', from_line: null, to_line: null, title: '지운다', detail: '앞부분', cut: true })] },
      [/\*\*\[P0\] 지운다\*\* · `src\/queue\.ts`\n앞부분\. \(뒤가 길어 잘렸어요\)\n\n\*\*\[P1\] 글에 비밀로 보이는 값이 있어 내용을 싣지 않았어요\*\* · `src\/queue\.ts`:12-14\n/, /싣지 못한 지적이 4건 더 있어요\.$/]],
  ];
  for (const [values, expected] of kinds) {
    await s.ask(reviewOf(values));
    await s.step();
    const review = s.github.reviews.at(-1)!;
    assert.equal(review.event, 'COMMENT');
    for (const pattern of expected) assert.match(review.body, pattern);
  }
  assert.equal(s.github.reviews.length, kinds.length);
  assert.doesNotMatch(s.github.reviews.at(-1)!.body, /사소한 것/);
});

test('게시: 리뷰어가 쓴 글은 사람을 부르거나 이슈, 주소, HTML로 열리지 않는다', async () => {
  const s = await setup();
  const hostile = '@someone 과 @org/team 이 #12 와 GH-7 을 [여기](//evil.example/x) www.evil.example https://evil.example <img src=x> <!-- homelab-bot-review:r1 --> ![그림](x)';
  await s.ask(reviewOf({ findings: [finding({ title: hostile.slice(0, 110), detail: hostile }), finding({ severity: 'P2', path: 'docs/@someone`x.md', from_line: null, to_line: null, title: '둘째', detail: `\`\`\`ts ${hostile}` }), finding({ severity: 'P3', from_line: null, to_line: null, title: '셋째', detail: '남는다' })] }));
  await s.step();
  const [review] = s.github.reviews;
  const written = [review!.body.split('\n').slice(1).join('\n'), ...review!.comments.map(({ body }) => body)].join('\n');
  assert.doesNotMatch(written, /@[A-Za-z]|#[0-9]|GH-[0-9]|:\/\/|www\.|<|\]\(|^```/m);
  assert.match(written, /셋째/);
});

test('게시: 제목과 설명의 표기는 글자로 나가고, 경로의 HTML은 코드 칸이 깨져도 열리지 않는다', async () => {
  const s = await setup();
  const odd = finding({ title: '표기 `', detail: '설명', path: '<b>문서</b>&lt;i&gt;', from_line: null, to_line: null });
  const marks = finding({ title: '확인 [자료] \\', detail: '[자료]: //example.invalid/doc/ 와 &#64;someone, _www.example.invalid_ __init__' });
  for (const flat of [false, true]) {
    await s.ask(reviewOf({ findings: [marks, odd, ...['# 큰 제목', '- 목록', '12. 목록', '> 인용', '~~~ 울타리'].map(detail => finding({ severity: 'P3', from_line: null, to_line: null, title: '처음', detail }))], left_out: 0 , omitted: { binary: flat ? 1 : 0, rules: 0 } }));
    if (flat) s.github.fail(POSTED, { status: 422 });
    await s.step();
    if (flat) await s.step();
    const review = s.github.reviews.at(-1)!;
    assert.equal(review.comments.length, flat ? 0 : 1);
    const written = [review.body.split('\n').slice(1).join('\n'), ...review.comments.map(({ body }) => body)].join('\n');
    // 코드 칸을 빼고 남은 글에는 이스케이프하지 않은 표기가 없다. 칸을 여닫는 것은 코드가 쓴 백틱뿐이다.
    const outside = written.replace(/(?<!\\)`[^`\n]*`/g, '');
    assert.doesNotMatch(outside.replace(/\\[\\`*_~[\]|#>.-]/g, '').replace(/\*\*\[P[0-3]\] /g, ''), /[`[\]_~<]|&(?!amp;)/);
    assert.match(written, /확인 \\\[자료\\\] \\\\\*\*/);
    assert.match(written, /^\\\[자료\\\]: \/\/example/m);
    assert.match(written, /&amp;#\u200b64;someone/);
    assert.doesNotMatch(written, /^(?:#|- |\d+\. |>|~~~)|<[a-z/]|www\./m);
    assert.match(written, /^\\# 큰 제목/m);
    assert.match(written, /^12\\\. 목록/m);
  }
});

// 올리브의 시험에도 같은 표본이 있다. 두 쪽이 같은 말을 같은 PR로 읽는지 보는 것이라 한쪽만 바꾸지 않는다.
const SAID = 'example-org/example-app#12';
const SAID_LINK = 'https://github.com/example-org/example-app/pull/12';
const TWELVE = { state: 'one', pull: { owner: 'example-org', repo: 'example-app', number: 12 } };
const STRANGE = ['\uff13', '\u202f', '\u00a0', '\u2009', '\u3164', '\u200b', '\u02bc', '\u02b9', '\u2019', '\u0301', '\u0663', '\u4e09', '\u{1f600}'];

test('PR 읽기 표본: 정한 두 꼴만 읽고, 번호가 흐려지는 말은 전체를 되묻는다', () => {
  for (const text of [...[' 리뷰해 줘', '를 리뷰해 줘', ', 그리고 이것도 봐 줘', ' (급함)', '를 3번 파일만', '', '.'].map(rest => SAID + rest), `**${SAID}** 봐 줘`, `\`${SAID}\` 하나`,
    ...[' 봐 줘', '/files', '/files 봐 줘', '?w=1#discussion_r5', '를', '/commits', '/checks를 봐 줘'].map(rest => SAID_LINK + rest), `<${SAID_LINK}>`, `[글](${SAID_LINK})`]) assert.deepEqual(askedPull(text), TWELVE, text);
  const unread = [...[',345', ' 345', ' 3번 파일만', '\n1. 검토', ...STRANGE, ...STRANGE.map(each => ` ${each}`)].map(rest => SAID + rest), ...['１２', ' 12', '012'].map(number => `example-org/example-app#${number}`),
    ...['tmp/../12', 'tmp/../12\uff13', 'tmp/../12\u202f', './12', '/12', '%31%32'].map(rest => `https://github.com/example-org/example-app/pull/${rest}`), ...['\uff11', '\u0430'].flatMap(each => [each + SAID, each + SAID_LINK])];
  // 옳은 표기가 함께 있어도 흐린 자리를 빼고 읽지 않는다.
  for (const text of unread) for (const said of [text, `${text} 리뷰해 줘`, `${SAID} 리뷰해 줘. ${text}`]) assert.deepEqual(askedPull(said), { state: 'unclear' }, JSON.stringify(said));
});

test('PR 읽기: 다른 주소, 주소 안의 표기, 해석기가 바꿔 읽는 경로는 되묻고, PR 자리가 없는 말은 없음이다', () => {
  for (const text of [`이거 ${SAID_LINK}`, `링크:${SAID_LINK}/`, `[${SAID}](${SAID_LINK})`, `[${SAID_LINK}](${SAID_LINK})`, `_${SAID}_`, 'https://GitHub.com/Example-Org/example-app/pull/12를', `# 부탁\n${SAID} 봐 줘`, `src/pull/index.ts 도 ${SAID} 에서 봐 줘`]) {
    const asked = askedPull(text);
    assert.ok(asked.state === 'one' && samePull(asked.pull, TWELVE.pull), text);
  }
  for (const text of ['http://github.com/o/r/pull/12', 'HTTPS://github.com/o/r/pull/12', 'https://www.github.com/o/r/pull/12', 'github.com/o/r/pull/12', 'https://github.com:443/o/r/pull/12', 'https://a@github.com/o/r/pull/12', 'https://github.com@example.invalid/o/r/pull/12',
    'https://example.invalid/github.com/o/r/pull/12', 'https://example.invalid/?u=https://github.com/o/r/pull/12', 'https://example.invalid/(o/r#12)', 'example.invalid:o/r#12', 'https://example.invalid/,https://github.com/o/r/pull/12',
    'https://github.com/x/o/r/pull/12', 'https://github.com/../r/pull/12', 'https://github.com/o//r/pull/12', 'https://github.com/o/r/PULL/12', 'https://github.com/o/r/pull/12abc', 'https://github.com/o/r/pull/12-x', 'https://github.com/o/r/pull/12/other', 'https://github.com/o/r/pull/12345678901',
    'https://github.com/o/r/pull/12/files/../../13', 'https://github.com/o/r/pull/12/files\\..\\..\\13', 'https://github.com/o/r/pull/12/files?w=%31', 'https://github.com/o/r/pull/12)x/../13', 'https://github.com/o/r/pull/12를/../13', 'https://github.com/o/r/pull/12/files//x', 'https://github.com/o/r/pull/12/files\u200b', 'https://github.com/o/r/pull/12/files 13', 'https://github.com/o/r/pull/12#13',
    'r#12', '#12', 'o/..#12', 'x/o/r#12', '-o/r#12', '１a_o/r#12', 'o/r#12abc', 'o/r#12 이랑 o/r#13', 'o/r#12 이랑 #13', 'o/r#12,https://github.com/o/r/pull/13']) assert.deepEqual(askedPull(text), { state: 'unclear' }, text);
  for (const text of ['', '아까 그 PR 리뷰해 줘', '3번 파일만 봐 줘', 'https://github.com/o/r/issues/12', '# 제목']) assert.deepEqual(askedPull(text), { state: 'none' }, text);
});

test('PR 읽기 전수: 유니코드 글자 하나를 번호 바로 뒤, 한 칸 뒤, 표기 바로 앞에 넣으면 정한 글자에서만 읽는다', () => {
  const within = (...ranges: [number, number][]) => (code: number) => ranges.some(([from, to]) => code >= from && code <= to);
  const listed = (characters: string) => (code: number) => code < 0x80 && characters.includes(String.fromCharCode(code));
  const space = listed(' \t\n\r');
  const hangul = within([0xac00, 0xd7a3]);
  const letter = within([0x41, 0x5a], [0x61, 0x7a]);
  const mark = within([0x21, 0x2f], [0x3a, 0x40], [0x5b, 0x60], [0x7b, 0x7e]);
  const lead = listed('([<"\'`*_,:;');
  // 링크 바로 뒤의 이 글자들은 주소를 바꾼다. "/"는 뒤에 빈칸이 오므로 같은 주소다.
  const other = listed('-%\\');
  for (const said of [SAID, SAID_LINK]) {
    const places: [string, (character: string) => string, (code: number) => boolean][] = [
      ['바로 뒤', each => `${said}${each} 봐 줘`, code => space(code) || hangul(code) || (mark(code) && !(said === SAID_LINK && other(code)))],
      ['한 칸 뒤', each => `${said} ${each} 봐 줘`, code => space(code) || hangul(code) || mark(code) || letter(code)],
      ['바로 앞', each => `이거 ${each}${said} 봐 줘`, code => space(code) || hangul(code) || lead(code)],
    ];
    for (const [place, write, allowed] of places) {
      const wrong: string[] = [];
      for (let code = 0; code <= 0x10ffff; code++) {
        const asked = askedPull(write(String.fromCodePoint(code)));
        if ((asked.state === 'one' && samePull(asked.pull, TWELVE.pull)) !== allowed(code)) wrong.push(code.toString(16));
      }
      assert.deepEqual(wrong.slice(0, 20), [], `${said} ${place}`);
    }
  }
});

// ---- 막기 ----

test('링크 대조: 후보의 PR이 관리자가 새로 쓴 말의 PR 하나와 같을 때만 단다', async () => {
  const cases: [string, string | null, ReviewRefusal | null, { source?: InputSource }?][] = [
    ['번호가 다르다', `리뷰해 줘 https://github.com/${REPO.fullName}/pull/43`, 'link_mismatch'],
    ['저장소가 다르다', `리뷰해 줘 https://github.com/fixture-org/other/pull/${NUMBER}`, 'link_mismatch'],
    ['링크가 없다', '아까 그 PR 리뷰해 줘', 'link_missing'],
    ['여럿이다', `${LINK} 이랑 https://github.com/${REPO.fullName}/pull/43 리뷰해 줘`, 'link_ambiguous'],
    ['경보가 만든 입력이다', LINK, 'link_missing', { source: 'alert' }],
    ['다른 사이트의 주소다', `https://example.invalid/github.com/${REPO.fullName}/pull/${NUMBER} 확인해 줘`, 'link_ambiguous'],
    ['다른 사이트의 주소가 다른 PR을 담았다', `${LINK} https://example.invalid/github.com/${REPO.fullName}/pull/43`, 'link_ambiguous'],
    ['한 낱말에 두 주소를 붙였다', `${LINK},https://github.com/${REPO.fullName}/pull/43`, 'link_ambiguous'],
    ['번호 뒤에 다른 숫자가 있다', `${LINK} 3번 파일만`, 'link_ambiguous'],
    ['짧은 표기로 적었다', `${REPO.fullName}#${NUMBER}를 리뷰해 줘`, null],
    ['같은 PR을 두 꼴로 적었다', `${LINK}/files 리뷰해 줘. ${REPO.fullName.toUpperCase()}#${NUMBER} 말이야`, null],
  ];
  const s = await setup();
  for (const [name, text, code, input] of cases) {
    const posts = s.github.count(POSTED);
    const x = await s.ask(reviewOf({ findings: [finding({ title: name })] }), text, input);
    await s.step();
    const row = await s.row(x.job.job_id);
    assert.deepEqual([row.outcome, row.refusal], code ? ['not_posted', code] : ['posted', null], name);
    assert.equal(s.github.count(POSTED) - posts, code ? 0 : 1, name);
    if (code) assert.equal((await s.texts()).at(-1), REVIEW_TEXT[REVIEW_REFUSALS[code]!], name);
  }
});

test('원문: 잊었거나 만료된 글로는 달지 않고, 보관소가 준비되지 않았으면 기다린다', async () => {
  const s = await setup();
  const gone = await s.ask();
  s.said.clear();
  await s.step();
  assert.equal((await s.row(gone.job.job_id)).refusal, 'source_gone');
  const waiting = await s.ask(reviewOf(), null);
  await s.step();
  assert.deepEqual([(await s.row(waiting.job.job_id)).state, (await s.row(waiting.job.job_id)).retry_reason], ['open', 'source_unready']);
  s.said.set(waiting.input.sourceRef, LINK);
  s.clock.t += 60_000;
  await s.step();
  assert.equal((await s.row(waiting.job.job_id)).outcome, 'posted');
});

test('접수대의 원문: 관리자가 새로 쓴 말만 주고 인용과 기록은 주지 않는다. 만료, 다른 지문, 준비 안 됨을 가른다', async () => {
  const s = await setup();
  const bytes = frontRawBytes({ request: '리뷰해 줘', quoted: [LINK], record: [LINK] });
  const record = { digest: sha256(bytes), receivedAt: NOW, expiresAt: NOW + INPUT_RETENTION_MS };
  let read: () => { bytes: Buffer; digest: string; receivedAt: number; expiresAt: number } | null = () => ({ bytes: Buffer.from(bytes), ...record });
  const raw: FrontRawPort = { put: async () => { throw new Error('unused'); }, forget: async () => true, read: async () => read(), metrics: () => '', close: async () => {}, purgeExpired: async () => ({ purged: 0, overdue: 0, unreadable: 0, complete: true }) };
  const desk = new FrontOliveDesk(s.db, raw, s.now, s.log, { setInterval: () => 1, clearInterval: () => {} });
  const input = { sourceRef: 'front-raw/x', sourceDigest: record.digest, expiresAt: record.expiresAt };
  assert.deepEqual(await desk.request(input), { state: 'unready' });
  desk.attach({ agreed: () => true, kickInputs: () => {} });
  desk.start();
  for (let i = 0; i < 200 && !desk.ready(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(await desk.request(input), { state: 'text', text: '리뷰해 줘' });
  await assert.rejects(desk.request({ ...input, sourceDigest: 'b'.repeat(64) }), /front_raw_record_mismatch/);
  assert.deepEqual(await desk.request({ ...input, expiresAt: s.now() }), { state: 'gone' });
  read = () => null;
  assert.deepEqual(await desk.request(input), { state: 'gone' });
  await desk.stop();
});

test('거절: 저장소나 PR이 하나라도 다르면 GitHub 쓰기가 0번이고 까닭을 스레드에 말한다', async () => {
  const cases: [string, ReviewRefusal, { review?: Partial<ReviewPolicy>; content?: Partial<ReviewContent>; text?: string; github?: (github: ReviewGitHub) => void }][] = [
    ['머리 커밋이 바뀌었다', 'head_moved', { github: g => { g.pull.head.sha = 'b'.repeat(40); } }],
    ['닫힌 PR', 'pull_closed', { github: g => { g.pull.state = 'closed'; } }],
    ['fork에서 온 PR', 'pull_from_fork', { github: g => { g.pull.head.repo = { id: 1 }; } }],
    ['비공개로 바뀐 저장소', 'not_public', { github: g => { g.pull.base.repo.private = true; } }],
    ['다른 저장소의 답', 'repository_denied', { github: g => { g.pull.base.repo.id = 1; } }],
    ['없는 PR', 'pull_missing', { github: g => g.fail(PULL_READ, { status: 404 }) }],
    ['정책에 없는 저장소', 'repository_denied', { review: { repositories: [] } }],
    ['정책에 비공개로 적힌 저장소', 'not_public', { review: { repositories: [{ ...REPO, visibility: 'private' }] } }],
    ['이름은 같고 숫자 ID가 다르다', 'repository_denied', { content: { repository_id: REPO.id + 1 } }],
    ['봇이 쓰지 않는 저장소', 'repository_denied', { review: { repositories: [{ id: 77, installationId: 900, fullName: BLOCKED, visibility: 'public' }] }, content: { repository: BLOCKED, repository_id: 77 }, text: `https://github.com/${BLOCKED}/pull/${NUMBER}` }],
    ['게시 상한보다 긴 글', 'publish_limit', { review: { publish: { ...LIMITS, maxBodyChars: 10 } } }],
    ['꼴이 틀린 내용', 'content_invalid', { content: { verdict: 'pass' } }],
  ];
  for (const [name, code, { review, content, text, github }] of cases) {
    const s = await setup(review ? { review } : {});
    github?.(s.github);
    const x = await s.ask(reviewOf(content), text);
    await s.step();
    assert.deepEqual([(await s.row(x.job.job_id)).refusal, s.github.count(/^POST/)], [code, 0], name);
    assert.deepEqual(await s.texts(), [REVIEW_TEXT[REVIEW_REFUSALS[code]!]], name);
    assert.deepEqual(await s.ledger.lookup(x.job), { state: 'confirmed', result: { outcome: 'not_posted' } }, name);
    await opened.pop()!.pg.close();
  }
});

test('비밀: 어느 지적의 어느 칸에 있어도 리뷰 전체를 달지 않고, 그 값은 요약과 기록에도 나가지 않는다', async () => {
  const s = await setup({ review: { publish: { ...LIMITS, maxFindings: 1 } } });
  const half = SECRET.slice(0, 20);
  const cases: [string, ReviewContentFinding[]][] = [
    ['줄 댓글의 제목', [finding({ title: SECRET })]],
    ['줄 댓글의 설명', [finding({ detail: `값은 ${SECRET} 이다` })]],
    ['본문의 설명', [finding({ from_line: null, to_line: null, detail: SECRET })]],
    ['경로', [finding({ path: `src/${SECRET}.ts` })]],
    ['상한에 걸려 싣지 않을 지적', [finding(), finding({ severity: 'P3', detail: SECRET })]],
    ['두 지적에 나눠 적은 값', [finding({ detail: half }), finding({ severity: 'P3', detail: SECRET.slice(20) })]],
    ['내부 표식', [finding({ detail: 'fixture-corp-host 에서 봤다' })]],
  ];
  for (const [name, findings] of cases) {
    const x = await s.ask(reviewOf({ findings }));
    await s.step();
    assert.equal((await s.row(x.job.job_id)).refusal, 'public_check', name);
  }
  // 화면에서 값이 그대로 읽히는 꾸밈들. 첫 지적과 상한에 걸려 빠지는 지적 어느 쪽에 있어도 막는다.
  const dressed = [`_${SECRET}_`, `__${SECRET}__`, `**${half}**${SECRET.slice(20)}`, `키 ${half}~~${SECRET.slice(20)}~~`, `key ${half}\n${SECRET.slice(20)}`, SECRET.replace('_', '&#95;'), `${SECRET.slice(0, 12)}[${SECRET.slice(12, 20)}](//x)${SECRET.slice(20)}`];
  for (const detail of dressed) for (const left of [false, true]) {
    const x = await s.ask(reviewOf({ findings: left ? [finding(), finding({ severity: 'P3', detail })] : [finding({ detail })] }));
    await s.step();
    assert.equal((await s.row(x.job.job_id)).refusal, 'public_check', detail.replaceAll('Z', ''));
  }
  assert.equal(s.github.count(/^POST/), 0);
  assert.deepEqual(await s.texts(), Array.from({ length: cases.length + dressed.length * 2 }, () => REVIEW_TEXT.secret));
  assert.doesNotMatch(JSON.stringify([s.logs, (await s.db.query('SELECT * FROM front_reviews')).rows]), new RegExp(`${half}|corp-host`));
});

test('비밀: 이 일의 내부 ID가 글에 섞여도 달지 않는다', async () => {
  const s = await setup();
  const x = await s.ask(reviewOf(), 'x');
  const bytes = reviewOf({ findings: [finding({ detail: `입력 ${x.input.jobId}` })] });
  s.contents.set(sha256(bytes), bytes);
  s.said.set(x.input.sourceRef, LINK);
  const second = await s.offer(sha256(bytes), x.input.jobId);
  await s.step();
  await s.step();
  assert.equal((await s.row(second.job.job_id)).refusal, 'public_check');
});

// ---- 줄 거절과 답을 잃음 ----

test('줄 거절: GitHub이 줄을 받지 않으면 줄 댓글을 모두 본문으로 옮겨 한 번 더 보낸다. 본문까지 거절하면 끝낸다', async () => {
  const s = await setup();
  const x = await s.ask();
  s.github.fail(POSTED, { status: 422 });
  await s.step();
  assert.deepEqual([(await s.row(x.job.job_id)).state, (await s.row(x.job.job_id)).started, s.github.reviews.length], ['open', false, 0]);
  await s.step();
  assert.equal(s.github.count(POSTED), 2);
  assert.deepEqual(s.github.reviews[0]!.comments, []);
  assert.match(s.github.reviews[0]!.body, /\*\*\[P1\] 빈 목록에서 멈춘다\*\* · `src\/queue\.ts`:12-14\n목록이 비면 끝나지 않는다\. 길이를 먼저 본다\.\n\n\*\*\[P2\]/);
  assert.deepEqual(await s.texts(), [SUMMARY]);
  const again = await s.ask(reviewOf({ findings: [finding({ title: '다른 것' })] }));
  s.github.fail(POSTED, { status: 422 });
  s.github.fail(POSTED, { status: 422 });
  await s.step();
  await s.step();
  assert.deepEqual([(await s.row(again.job.job_id)).refusal, s.github.count(POSTED)], ['github_rejected', 4]);
});

test('답을 잃음: 다시 보내지 않는다. 달린 리뷰를 찾으면 posted이고, 10분 뒤에도 없으면 못 달았다고 한다', async () => {
  for (const fault of ['lost_after_apply', { status: 502 }, 'lost'] as Fault[]) {
    const s = await setup();
    const x = await s.ask();
    s.github.fail(POSTED, fault);
    await s.step();
    assert.deepEqual([(await s.row(x.job.job_id)).state, (await s.row(x.job.job_id)).started], ['open', true]);
    // 연결이 없어도 찾는다. 다른 사람의 리뷰가 많아도 끝까지 본다.
    s.link.up = false;
    s.github.reviews.unshift(...Array.from({ length: 150 }, (_, id) => ({ id, commit_id: HEAD, body: '사람의 리뷰', event: 'COMMENT', comments: [] })));
    s.clock.t += 60_000;
    await s.step();
    if (fault === 'lost_after_apply') assert.deepEqual(await s.texts(), [SUMMARY]);
    else {
      assert.equal((await s.row(x.job.job_id)).state, 'open');
      s.clock.t += REVIEW_SETTLE_MS;
      await s.step();
      assert.equal((await s.row(x.job.job_id)).refusal, 'review_lost');
      assert.deepEqual(await s.texts(), [REVIEW_TEXT.lost]);
    }
    assert.equal(s.github.count(POSTED), 1);
    await opened.pop()!.pg.close();
  }
});

test('답을 잃음: 찾아볼 수 없으면 없다고 하지 않고 열어 두며, 기한이 지나면 확인을 한 번만 부탁한다', async () => {
  const s = await setup();
  const x = await s.ask();
  s.github.fail(POSTED, 'lost_after_apply');
  await s.step();
  for (let i = 0; i < 3; i++) {
    s.clock.t += PUBLICATION_WINDOW_MS;
    s.github.fail(LISTED, { status: 503 });
    await s.step();
    assert.deepEqual([(await s.row(x.job.job_id)).state, (await s.row(x.job.job_id)).retry_reason], ['open', 'review_unreadable']);
  }
  assert.deepEqual(await s.texts(), [REVIEW_TEXT.unresolved]);
  s.clock.t += 60_000;
  await s.step();
  assert.deepEqual([await s.texts(), s.github.count(POSTED)], [[REVIEW_TEXT.unresolved, SUMMARY], 1]);
});

test('잠깐의 실패: 보내지 않은 것이 확실하면 다시 보내고 리뷰는 하나다', async () => {
  for (const [place, fault] of [[PULL_READ, { status: 502 }], [PULL_READ, 'lost'], [POSTED, { status: 429, headers: { 'retry-after': '30' } }], [POSTED, { status: 403, headers: { 'retry-after': '30' } }], [POSTED, { status: 401 }]] as [RegExp, Fault][]) {
    const s = await setup();
    const x = await s.ask();
    s.github.fail(place, fault);
    await s.step();
    assert.deepEqual([(await s.row(x.job.job_id)).state, (await s.row(x.job.job_id)).started], ['open', false], String(place));
    s.clock.t += 60_000;
    await s.step();
    assert.deepEqual([(await s.row(x.job.job_id)).outcome, s.github.reviews.length], ['posted', 1], String(place));
    await opened.pop()!.pg.close();
  }
});

test('같은 후보가 다른 작업으로 다시 와도 새로 달지 않고 달린 리뷰의 번호로 답한다', async () => {
  const s = await setup();
  const first = await s.ask();
  await s.step();
  const second = await s.offer(first.digest, first.input.jobId);
  await s.step();
  assert.deepEqual(await s.ledger.lookup(second.job), { state: 'confirmed', result: { outcome: 'posted', pr_number: NUMBER } });
  assert.equal(s.github.count(POSTED), 1);
  // 같은 부탁의 같은 후보라 요약도 하나다. 같은 후보라도 다른 부탁이면 그 부탁에 따로 답한다.
  assert.deepEqual(await s.texts(), [SUMMARY]);
  const other = await s.ask();
  await s.step();
  assert.deepEqual([(await s.row(other.job.job_id)).outcome, s.github.count(POSTED), await s.texts()], ['posted', 1, [SUMMARY, SUMMARY]]);
});

test('표식: 다른 사람이 단 글로 달았다고 하지 않는다. 장부에 없는 표식은 세지 않고, 앞서 단 후보도 PR을 먼저 대조한다', async () => {
  const s = await setup();
  const first = await s.ask(reviewOf({ verdict: 'pass', findings: [] }));
  // 후보의 내용과 지문을 아는 사람이 만들 수 있는 표식.
  s.github.reviews.push({ id: 1, commit_id: HEAD, body: reviewMarker(`front-review:${first.digest}`), event: 'COMMENT', comments: [] });
  await s.step();
  assert.deepEqual([(await s.row(first.job.job_id)).outcome, s.github.count(POSTED)], ['posted', 1]);
  s.github.pull.head.sha = 'b'.repeat(40);
  const second = await s.offer(first.digest, first.input.jobId);
  await s.step();
  assert.deepEqual([(await s.row(second.job.job_id)).refusal, s.github.count(POSTED)], ['head_moved', 1]);
});

test('표식: 답을 잃은 뒤에는 이 작업이 그 커밋에 단 리뷰만 찾고, 머리가 바뀌어도 찾는다', async () => {
  const s = await setup();
  const x = await s.ask();
  s.github.fail(POSTED, 'lost_after_apply');
  await s.step();
  const [mine] = s.github.reviews.splice(0);
  s.github.reviews.push({ ...mine!, commit_id: 'c'.repeat(40) });
  // 커밋은 같지만 후보의 내용만 알면 만들 수 있는 표식.
  s.github.reviews.push({ ...mine!, body: reviewMarker(`front-review:${x.digest}`) });
  s.github.pull.head.sha = 'b'.repeat(40);
  s.clock.t += 60_000;
  await s.step();
  assert.equal((await s.row(x.job.job_id)).state, 'open');
  s.github.reviews.push(mine!);
  s.clock.t += 60_000;
  await s.step();
  assert.deepEqual([(await s.row(x.job.job_id)).outcome, s.github.count(POSTED)], ['posted', 1]);
});

test('표식: 못 달았다고 끝낸 뒤에 늦게 달린 리뷰가 있으면 같은 후보의 다음 작업이 그것을 찾는다', async () => {
  const s = await setup();
  const first = await s.ask();
  s.github.fail(POSTED, 'lost_after_apply');
  await s.step();
  const late = s.github.reviews.splice(0);
  s.clock.t += REVIEW_SETTLE_MS;
  await s.step();
  assert.equal((await s.row(first.job.job_id)).refusal, 'review_lost');
  s.github.reviews.push(...late);
  const second = await s.offer(first.digest, first.input.jobId);
  await s.step();
  assert.deepEqual([(await s.row(second.job.job_id)).outcome, s.github.count(POSTED)], ['posted', 1]);
});

test('자격 거절: 401 뒤에는 앞의 허가로 다시 보내지 않고, 다음 시도에서 PR과 정지와 취소와 기한을 모두 다시 본다', async () => {
  const cases: [string, ReviewRefusal | null, (s: Setup, inputJobId: string) => Promise<unknown>][] = [
    ['그대로', null, async () => {}],
    ['취소', 'input_withdrawn', (s, inputJobId) => insertCancel(s.db, { inputJobId, messageId: nextMessageId() }, s.clock.t)],
    ['정지', 'intake_closed', s => stop(s)],
    ['머리가 바뀜', 'head_moved', async s => { s.github.pull.head.sha = 'b'.repeat(40); }],
    ['기한', 'expired', async s => { s.clock.t += PUBLICATION_WINDOW_MS; }],
  ];
  for (const [name, code, run] of cases) {
    const s = await setup();
    // 한 게시기가 이어서 돈다. 첫 리뷰가 받은 자격을 둘째가 쓴다.
    const reviewer = s.reviewer();
    await s.ask();
    await reviewer.step();
    const issued = s.github.tokens.length;
    const x = await s.ask(reviewOf({ findings: [finding({ title: name })] }));
    s.github.fail(POSTED, { status: 401 });
    interrupt(s, POSTED, () => run(s, x.input.jobId));
    await reviewer.step();
    assert.deepEqual([s.github.count(POSTED), s.github.tokens.length, s.github.reviews.length], [2, issued, 1], name);
    assert.deepEqual([(await s.row(x.job.job_id)).state, (await s.row(x.job.job_id)).started], ['open', false], name);
    s.clock.t += 60_000;
    await reviewer.step();
    const row = await s.row(x.job.job_id);
    assert.deepEqual([row.outcome, row.refusal, s.github.reviews.length], code ? ['not_posted', code, 1] : ['posted', null, 2], name);
    await opened.pop()!.pg.close();
  }
});

test('자격: 쓸 자격은 허가를 받기 전에 받아 둔다. 발급을 기다리는 사이 온 취소가 리뷰를 막는다', async () => {
  const s = await setup();
  const x = await s.ask();
  s.github.issuing = async () => { if (s.github.tokens.length === 2) await insertCancel(s.db, { inputJobId: x.input.jobId, messageId: nextMessageId() }, s.clock.t); };
  await s.step();
  assert.deepEqual([s.github.tokens.length, (await s.row(x.job.job_id)).refusal, s.github.count(POSTED)], [2, 'input_withdrawn', 0]);
});

test('조회의 한도: 답을 잃은 뒤에도 GitHub이 정한 만큼 기다리고, 기한이 지난 확인 부탁은 그대로 낸다', async () => {
  const s = await setup();
  const x = await s.ask();
  s.github.fail(POSTED, 'lost_after_apply');
  await s.step();
  s.clock.t += PUBLICATION_WINDOW_MS;
  s.github.fail(LISTED, { status: 429, headers: { 'retry-after': '600' } });
  await s.step();
  assert.deepEqual([(await s.row(x.job.job_id)).retry_reason, await s.texts()], ['review_unreadable', [REVIEW_TEXT.unresolved]]);
  s.clock.t += 599_000;
  assert.equal(await s.step(), false);
  s.clock.t += 1_000;
  await s.step();
  assert.deepEqual([(await s.row(x.job.job_id)).outcome, s.github.count(LISTED), s.github.count(POSTED)], ['posted', 2, 1]);
});

// ---- 다시 뜸과 겹침 ----

// 시작을 적은 트랜잭션이 커밋된 뒤, 그 답이 게시기에 닿기 전에 한 번 끼어든다.
function delayStart(real: Database): { database: Database; hold(run: () => Promise<unknown>): void } {
  let held: (() => Promise<unknown>) | undefined;
  return { hold: run => { held = run; }, database: { query: (sql, params) => real.query(sql, params), transaction: async (fn, deadline) => {
    let starts = false;
    const value = await real.transaction(tx => fn({ transaction: tx.transaction, query: (sql, params) => { starts ||= sql.startsWith('UPDATE front_reviews SET started_at'); return tx.query(sql, params); } } as Database), deadline);
    if (starts && held) { const run = held; held = undefined; await run(); }
    return value;
  } } };
}
// A의 시작이 커밋된 뒤 A가 멈춘다. B가 못 달았다고 끝내고 같은 후보의 다음 작업으로 단 다음 A가 깨어난다.
async function wakesLate(s: Setup, hold: (run: () => Promise<unknown>) => void, bytes = reviewOf()): Promise<void> {
  const posts = s.github.count(POSTED);
  const first = await s.ask(bytes);
  let second!: Awaited<ReturnType<Setup['offer']>>;
  hold(async () => {
    s.clock.t += REVIEW_SETTLE_MS;
    await s.step();
    assert.equal((await s.row(first.job.job_id)).refusal, 'review_lost');
    second = await s.offer(first.digest, first.input.jobId);
    await s.step();
  });
  await s.step();
  assert.deepEqual([(await s.row(first.job.job_id)).refusal, (await s.row(second.job.job_id)).outcome, s.github.count(POSTED) - posts], ['review_lost', 'posted', 1]);
}

test('늦게 깨어남: 시작을 커밋한 답이 선점보다 늦게 오면 보내지 않는다. 행이 아직 자기 것이면 시작을 지우고 다시 한다', async () => {
  const local = await localDatabase();
  opened.push(local);
  const { database, hold } = delayStart(local.db);
  const s = await setup({ database });
  await wakesLate(s, hold);
  for (const [name, run, reason] of [['선점', async () => { s.clock.t += 120_000; }, 'claim_lost'], ['연결', async () => { s.link.up = false; }, 'disconnected']] as const) {
    const posts = s.github.count(POSTED);
    const x = await s.ask(reviewOf({ findings: [finding({ title: name })] }));
    hold(run);
    await s.step();
    assert.deepEqual([(await s.row(x.job.job_id)).retry_reason, (await s.row(x.job.job_id)).started, s.github.count(POSTED) - posts], [reason, false, 0], name);
    s.link.up = true;
    s.clock.t += 60_000;
    await s.step();
    assert.deepEqual([(await s.row(x.job.job_id)).outcome, s.github.count(POSTED) - posts], ['posted', 1], name);
  }
});

test('겹침: 한 행은 한 시도만 쥐고, 선점을 넘긴 시도는 리뷰를 보내지 않는다', async () => {
  for (const wait of [0, 121_000]) {
    const s = await setup();
    await s.ask();
    let other: boolean | undefined;
    interrupt(s, PULL_READ, async () => { s.clock.t += wait; other = await s.step(); });
    await s.step();
    assert.equal(other, wait > 0);
    assert.deepEqual([s.github.count(POSTED), await s.texts()], [1, [SUMMARY]]);
    await opened.pop()!.pg.close();
  }
});

test('다시 뜸: 보내는 도중에 꺼져도 다음 봇은 다시 보내지 않고 달린 것을 찾는다', async () => {
  const s = await setup();
  const x = await s.ask();
  let found: Promise<boolean> | undefined;
  interrupt(s, POSTED, async () => { s.clock.t += 121_000; found = s.step(); await found; });
  s.github.fail(POSTED, 'lost_after_apply');
  await s.step();
  assert.equal(await found, true);
  assert.equal((await s.row(x.job.job_id)).state, 'open');
  s.clock.t += 60_000;
  await s.step();
  assert.deepEqual([(await s.row(x.job.job_id)).outcome, s.github.count(POSTED), await s.texts()], ['posted', 1, [SUMMARY]]);
});

test('겹침: 같은 후보를 실은 두 작업이 함께 돌아도 먼저 시작한 쪽만 보낸다', async () => {
  const s = await setup();
  const first = await s.ask();
  const second = await s.offer(first.digest, first.input.jobId);
  s.github.fail(POSTED, 'lost_after_apply');
  interrupt(s, PULL_READ, () => s.step());
  await s.step();
  assert.equal(s.github.count(POSTED), 1);
  s.clock.t += 60_000;
  await s.step();
  await s.step();
  assert.deepEqual([(await s.row(first.job.job_id)).outcome, (await s.row(second.job.job_id)).outcome, s.github.count(POSTED)], ['posted', 'posted', 1]);
});

test('변경 게시기는 리뷰 행을 고르지 않는다. 기한이 지나도 같다', async () => {
  const s = await setup({ receive: { publish: true, review: true } });
  const x = await s.ask();
  const publisher = new FrontPublisher({ db: s.db, link: { replyChannel: () => s.channel }, gate: s.gate, store: s.store, app: s.app, now: s.now, log: s.log, send: s.github.send });
  assert.equal(await publisher.step(), false);
  s.clock.t += PUBLICATION_WINDOW_MS + 1;
  assert.equal(await publisher.step(), false);
  assert.equal((await s.row(x.job.job_id)).state, 'open');
  await s.step();
  assert.deepEqual([(await s.row(x.job.job_id)).refusal, await s.texts(), s.github.requests.length], ['expired', [REVIEW_TEXT.expired], 0]);
});

// ---- 정지, 취소, 만료 ----

test('정지와 취소와 만료: 보내기 직전에 와도 달지 않는다. 거둔 부탁과 멈춘 동안에는 말하지 않는다', async () => {
  const cases: [string, ReviewRefusal, (s: Setup, inputJobId: string) => Promise<unknown>, string[]][] = [
    ['취소', 'input_withdrawn', (s, inputJobId) => insertCancel(s.db, { inputJobId, messageId: nextMessageId() }, s.clock.t), []],
    ['정지', 'intake_closed', s => stop(s), []],
    ['만료', 'expired', async s => { s.clock.t += 60_000; }, [REVIEW_TEXT.expired]],
    ['철회', 'denied', s => s.db.query("INSERT INTO denied_actors(actor_id, created_at) VALUES ($1, 1)", [OWNER]), []],
  ];
  for (const [name, code, run, said] of cases) for (const late of [false, true]) {
    const s = await setup();
    // 원문의 만료가 게시의 두 시간보다 먼저 온다.
    const x = await s.ask(reviewOf(), undefined, { receivedAt: s.clock.t - INPUT_RETENTION_MS + 30_000 });
    if (late) interrupt(s, PULL_READ, () => run(s, x.input.jobId));
    else await run(s, x.input.jobId);
    await s.step();
    assert.deepEqual([(await s.row(x.job.job_id)).refusal, s.github.count(/^POST/), await s.texts()], [code, 0, said], `${name} ${late}`);
    await opened.pop()!.pg.close();
  }
});

test('요약: 리뷰를 보내는 사이 취소되거나 멈추거나 만료되면 내지 않고, 넣은 뒤에 멈추면 게시자가 막는 키다', async () => {
  for (const run of [(s: Setup, inputJobId: string) => insertCancel(s.db, { inputJobId, messageId: nextMessageId() }, s.clock.t), (s: Setup) => stop(s), async (s: Setup) => { s.clock.t += 60_000; }]) {
    const s = await setup();
    const x = await s.ask(reviewOf(), undefined, { receivedAt: s.clock.t - INPUT_RETENTION_MS + 30_000 });
    interrupt(s, POSTED, () => run(s, x.input.jobId));
    await s.step();
    assert.deepEqual([(await s.row(x.job.job_id)).outcome, s.github.reviews.length, await s.texts()], ['posted', 1, []]);
    await opened.pop()!.pg.close();
  }
  const s = await setup();
  await s.ask();
  await s.step();
  assert.ok((await s.notices()).every(({ key }) => key.startsWith(STOP_GATED_KEY)));
});

test('발송함: 넣은 뒤에 취소하면 어느 글도 내지 않고, 원문이 만료되면 달았다는 요약만 내지 않는다', async () => {
  const cancel = (s: Setup, inputJobId: string) => insertCancel(s.db, { inputJobId, messageId: nextMessageId() }, s.clock.t);
  const expire = async (s: Setup) => { s.clock.t += INPUT_RETENTION_MS; };
  for (const [name, posts, run, outcome] of [['그대로', true, async () => {}, 'dispatched'], ['취소', true, cancel, 'blocked'], ['만료', true, expire, 'blocked'], ['정지', true, (s: Setup) => stop(s), 'blocked'],
    ['못 단 까닭과 취소', false, cancel, 'blocked'], ['못 단 까닭과 만료', false, expire, 'dispatched']] as const) {
    const s = await setup();
    if (!posts) s.github.pull.state = 'closed';
    const x = await s.ask();
    await s.step();
    assert.deepEqual(await s.texts(), [posts ? SUMMARY : REVIEW_TEXT.closed], name);
    // 다른 부탁의 취소는 이 글을 막지 않는다.
    await cancel(s, (await s.ask(reviewOf(), 'x')).input.jobId);
    await run(s, x.input.jobId);
    const claimed = (await s.store.claimDelivery())!;
    assert.equal(await s.store.dispatchDelivery(claimed), outcome, name);
    await opened.pop()!.pg.close();
  }
});

// ---- 받기와 스위치 ----

test('받기: 꺼져 있으면 예전과 같은 행으로 바로 끝내고, 켜진 스위치의 종류만 연다', async () => {
  for (const receive of [{}, { review: false }, { publish: true }]) {
    const s = await setup({ receive });
    const x = await s.ask();
    assert.deepEqual(x.status, { state: 'confirmed', result: { outcome: 'not_posted' } });
    const { received_at, settled_at, job_id, request_digest, ...rest } = (await s.db.query<Record<string, unknown>>('SELECT * FROM front_output_jobs WHERE job_id = $1', [x.job.job_id])).rows[0]!;
    assert.deepEqual(rest, { action: 'publication_candidate', input_job_id: null, candidate_digest: null, purpose: null, stop_generation: 0, execution_generation: 3, deadline_at: null, page_count: null,
      next_attempt_at: null, attempts: 0, retry_reason: null, retry_count: 0, state: 'confirmed', outcome: 'not_posted', refusal: 'out_of_scope', publish_repo: null, pr_number: null,
      run_id: null, lease_until: null, pull_started_at: null, head_sha: null });
    assert.deepEqual([(await s.db.query('SELECT 1 FROM front_reviews')).rows.length, await s.step(), await s.texts(), s.github.requests, s.github.tokens], [0, false, [], [], []]);
    await opened.pop()!.pg.close();
  }
  const s = await setup();
  const x = await s.ask();
  for (const kind of ['pull_request', 'knowledge_pull_request']) assert.deepEqual((await s.offer('e'.repeat(64), x.input.jobId, kind)).status, { state: 'confirmed', result: { outcome: 'not_posted' } });
  assert.deepEqual((await s.offer('e'.repeat(64), randomUUID())).status, { state: 'confirmed', result: { outcome: 'not_posted' } });
});

test('설정: 링크가 꺼지면 읽지 않고, 기본은 꺼짐이며, 켜져도 조건이 모자라면 이 기능만 정한 이름으로 닫는다', () => {
  const pem = (key: unknown) => (key as { export(o: object): string }).export({ type: 'pkcs8', format: 'pem' }).toString();
  const env = { DATABASE_URL: 'postgresql://u:p@db/x', DISCORD_BOT_TOKEN: 't', GRAFANA_READER_TOKEN: 't', HEALTHCHECKS_PING_URL: 'https://hc.example/x', GITHUB_REVIEW_WEBHOOK_SECRET: 'fixture-webhook-secret',
    WORKER_URL: 'http://worker:8080/', GRAFANA_URL: 'http://grafana/', KUBERNETES_API_URL: 'https://k8s/', WORKER_CONTROL_PRIVATE_KEY: pem(generateKeyPairSync('ed25519').privateKey),
    RUNTIME_POLICIES: JSON.stringify({ revision: 'r1', owner: '100000000000000001', guild: '100000000000000002', conversationChannel: '100000000000000003', notificationChannel: '100000000000000004', dmEnabled: false, services: ['homelab-bot'] }) };
  const linked = { OLIVE_LINK: 'on', OLIVE_LINK_ENVIRONMENT: 'vm', OLIVE_LINK_SUPERVISOR_HOST: 'supervisor.olive-system.svc', OLIVE_LINK_SUPERVISOR_PORT: '8443', OLIVE_LINK_SUPERVISOR_NAMESPACE: 'olive-system',
    OLIVE_LINK_SUPERVISOR_DNS_NAME: 'supervisor.olive-system.svc', OLIVE_LINK_FRONT_DOOR_NAMESPACE: 'homelab-bot', OLIVE_LINK_POLICY_REVISION: 'policy-7', OLIVE_LINK_TLS_TRUST_FILE: '/t/ca', OLIVE_LINK_TLS_CERT_FILE: '/t/crt',
    OLIVE_LINK_TLS_KEY_FILE: '/t/key', OLIVE_LINK_SIGNING_KEY_FILE: '/v/sign', OLIVE_LINK_SUPERVISOR_KEY_FILE: '/v/sup' };
  const load = (extra: Record<string, string>) => loadPublisherConfig({ ...env, ...extra }, Date.now());
  assert.equal(load({ FRONT_REVIEW: 'yes' }).frontReview, undefined);
  assert.equal(load({ ...linked }).frontReview, undefined);
  assert.equal(load({ ...linked, FRONT_REVIEW: 'off' }).frontReview, undefined);
  assert.throws(() => load({ ...linked, FRONT_REVIEW: 'yes' }), /FRONT_REVIEW\(invalid\)/);
  // 앱의 자격이 없어도 봇은 뜬다. 옛 자동 리뷰는 그대로 꺼져 있다.
  const on = load({ ...linked, FRONT_REVIEW: 'on' });
  assert.deepEqual([on.frontReview, on.reviewEnabled, on.githubReviewApp], [true, false, null]);
  assert.deepEqual(frontReviewPrecondition(on), { open: false, reason: 'app_missing' });

  const app = { appId: '12345', privateKey: FAKE_APP_KEY };
  const ready = { frontReview: true as const, frontRaw: {} as never, githubReviewApp: app, policy: policyOf() };
  assert.deepEqual(frontReviewPrecondition(ready), { open: true, app });
  assert.deepEqual(frontReviewPrecondition({ ...ready, frontReview: undefined }), { open: false, reason: 'switch_off' });
  assert.deepEqual(frontReviewPrecondition({ ...ready, policy: policyOf({ comparison: null }) }), { open: false, reason: 'policy_invalid' });
  assert.deepEqual(frontReviewPrecondition({ ...ready, frontRaw: undefined }), { open: false, reason: 'raw_missing' });
  assert.deepEqual(frontReviewPrecondition({ ...ready, policy: policyOf({ publish: null }) }), { open: false, reason: 'publish_missing' });
});

test('정적: 게시기를 만드는 곳은 조립 하나이고, 옛 자동 리뷰의 스위치와 표를 쓰지 않는다', () => {
  const src = new URL('../../src/', import.meta.url);
  const text = (name: string) => readFileSync(new URL(name, src), 'utf8');
  const importers = (module: string) => readdirSync(src).filter(name => name.endsWith('.ts') && text(name).includes(`from './${module}.js'`)).sort();
  assert.deepEqual([importers('front-review'), importers('front-review-content'), importers('front-review-text'), importers('front-candidate')],
    [['main.ts'], ['front-review-text.ts', 'front-review.ts'], ['front-review.ts'], ['front-publication.ts', 'front-review.ts']]);
  assert.match(text('main.ts'), /const reviews = frontReview\.open && desk \? new FrontReviewer\(/);
  assert.doesNotMatch(text('front-review.ts'), /pr_reviews|review_deliveries|reviewEnabled/);
});

test('이관 039: 처지가 반쯤 찬 행과 대조할 PR 없이 시작한 행을 받지 않는다', async () => {
  const local = await localDatabase();
  opened.push(local);
  const insert = (values: Record<string, unknown>) => {
    const row: Record<string, unknown> = { job_id: randomUUID(), next_attempt_at: 1, ...values };
    return local.db.query(`INSERT INTO front_reviews(${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map((_, at) => `$${at + 1}`).join(',')})`, Object.values(row));
  };
  const facts = { repository: REPO.fullName, repo_id: REPO.id, pr_number: 1, head_commit: HEAD, verdict: 'pass', p0: 0, p1: 0, p2: 0, p3: 0 };
  await insert({});
  await insert(facts);
  await insert({ ...facts, started_at: 2, lease_until: 3 });
  for (const bad of [{ started_at: 2 }, { ...facts, p3: null }, { ...facts, head_commit: null }, { ...facts, head_commit: 'main' }, { ...facts, verdict: 'approve' }, { ...facts, repo_id: 0 }, { retry_reason: '글이 섞인 까닭' }]) await assert.rejects(insert(bad), /check constraint/, JSON.stringify(bad));
});

// ---- 실제 PostgreSQL(HOMELAB_TEST_PG_SOCKET, 유닉스 소켓). 없으면 건너뛴다. PGlite는 연결이 하나라 함께 고르는 것과 잠금을 기다리는 순서를 보지 못한다.
const PG_SOCKET = process.env.HOMELAB_TEST_PG_SOCKET;
test('실제 PostgreSQL: 두 봇이 함께 골라도 리뷰는 하나이고, 허가가 입력을 잠근 동안 온 취소는 시작이 커밋될 때까지 기다리며, 늦게 깨어난 시도와 취소한 부탁의 글은 나가지 않는다', { skip: PG_SOCKET ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)' }, async () => {
  const pg = (await import('pg')).default;
  const { Postgres, migrate } = await import('../src/database.js');
  const admin = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: 'postgres', max: 1 });
  const name = `front_review_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  let pool: import('pg').Pool | undefined;
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    pool = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: name, max: 6 });
    pool.on('error', () => {});
    const real = new Postgres(pool);
    await migrate(real);
    const seen: string[] = [];
    let onLock: (() => Promise<void>) | undefined;
    const { database, hold } = delayStart({ query: (sql, params) => real.query(sql, params), transaction: (fn, deadline) => real.transaction(tx => fn({ ...tx, transaction: tx.transaction, query: async (sql, params) => {
      const result = await tx.query(sql, params);
      if (/^LOCK TABLE front_stop_ledger/.test(sql)) { const run = onLock; onLock = undefined; await run?.(); }
      return result as never;
    } } as Database), deadline) });
    const s = await setup({ database });
    const first = await s.ask();
    const second = await s.offer(first.digest, first.input.jobId);
    await Promise.all([s.step(), s.step(), s.step()]);
    for (let i = 0; i < 3; i++) { s.clock.t += 60_000; await Promise.all([s.step(), s.step()]); }
    assert.deepEqual([(await s.row(first.job.job_id)).outcome, (await s.row(second.job.job_id)).outcome, s.github.count(POSTED)], ['posted', 'posted', 1]);

    const x = await s.ask(reviewOf({ findings: [finding({ title: '다른 것' })] }));
    let cancel: Promise<unknown> | undefined;
    onLock = async () => {
      cancel = insertCancel(real, { inputJobId: x.input.jobId, messageId: nextMessageId() }, s.clock.t).then(() => { seen.push('cancel'); });
      await new Promise(resolve => setTimeout(resolve, 200));
      seen.push('permit');
    };
    await s.step();
    await cancel;
    assert.deepEqual([seen, (await s.row(x.job.job_id)).outcome, s.github.count(POSTED)], [['permit', 'cancel'], 'posted', 2]);

    await wakesLate(s, hold, reviewOf({ findings: [finding({ title: '늦게 깨어남' })] }));

    // 발송함에 든 요약은 다른 연결이 커밋한 취소를 발송 직전에 본다. 취소가 없는 부탁의 요약은 나간다.
    const outcomes: string[] = [];
    for (let row = await s.store.claimDelivery(); row; row = await s.store.claimDelivery()) {
      const inputJobId = row.idempotency_key.split(':')[2]!;
      const cancelled = (await real.query('SELECT 1 FROM front_input_cancels WHERE input_job_id = $1', [inputJobId])).rows.length > 0;
      if (!cancelled && !outcomes.includes('blocked')) await insertCancel(real, { inputJobId, messageId: nextMessageId() }, s.clock.t);
      else if (cancelled) assert.fail('취소한 부탁의 글이 발송함에 들어갔다');
      outcomes.push(await s.store.dispatchDelivery(row));
    }
    assert.deepEqual([outcomes[0], outcomes.includes('dispatched')], ['blocked', true]);
  } finally {
    await pool?.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
    await admin.end();
  }
});
