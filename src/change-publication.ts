import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CHANGE_AMENDMENT, ChangeBriefSchema, CommandIdSchema, EvidenceBundleSchema, GenerationSchema, PublicMetadataSchema, ProvenanceLabelSchema, REVIEW_RISK_CATEGORIES, ChangeIdSchema, changeIdPrefix, labelAllowsAuthorInput, parseChangeBranch, propagateLabel } from './change-contracts.js';
import type { AmendmentKey, ArtifactFile, ChangeBrief, ChangeKey, ChangeNote, EvidenceBundle, ProvenanceLabel, PublicMetadata, WriterPullSnapshot } from './change-contracts.js';
import { CHANGE_NOTE_LIMITS, ChangeNoteSchema } from './task-contracts.js';
import type { Database } from './database.js';
import type { PublicScan } from './outbound.js';

// 공개 제목·본문·commit 메시지와 봇 PR 안내 리뷰 글을 만드는 유일한 곳이다. 승인 brief, 구조화된 수치·SHA·시험 상태,
// 작성 모델의 확인할 것·남은 위험(항목 글과 위치)만 받는다. raw 로그·대화·리뷰 자유문(자체 리뷰 findings 포함)을 받을 자리가 스키마에 없다.
// 값이 위험하면 고쳐서 내보내지 않고 전체 공개를 막는다.

const ZWSP = String.fromCodePoint(0x200b);
// 공개 PR에서 알림·역참조·자동 닫기·외부 요청을 일으키는 표기를 끊는다. 내용을 지우지 않고 링크만 되지 않게 한다.
export function neutralizePublicText(text: string): string {
  return text
    .replaceAll('@', `@${ZWSP}`)
    .replace(/#(?=\d)/g, `#${ZWSP}`)
    .replace(/\bGH-(?=\d)/gi, match => `${match.slice(0, 2)}${ZWSP}-`)
    .replaceAll('<', '&lt;')
    .replaceAll('![', `!${ZWSP}[`)
    .replaceAll('://', `:${ZWSP}//`);
}

// GitHub에 싣는 추적 ID. 입력 값의 sha256 앞 24자다. 같은 입력이면 같은 ID라 재시도·회수 대조가 새 칸 없이 그대로 된다.
// 공개 ID → 내부 값은 감사 행(github_public_id)과 그 내부 값을 가진 DB 행에만 있다. kind가 접두라 리뷰·안내·PR의 ID가 서로 겹치지 않는다.
// 리뷰의 입력은 작업 UUID다. change·안내의 입력은 changeTraceId를 본다.
export type PublicTraceKind = 'review' | 'guidance' | 'change';
export const publicTraceId = (kind: PublicTraceKind, internal: string): string =>
  `${kind.slice(0, 1)}${createHash('sha256').update(`homelab-bot/${kind}\0${internal}`).digest('hex').slice(0, 24)}`;
// 감사 행은 추적 ID마다 하나다. audit에는 (kind, subject) 유일 제약이 없어, 같은 ID를 동시에 넣는 두 호출이 서로의 미커밋 행을 못 보지 않게
// 같은 transaction 안에서 그 ID의 advisory lock을 먼저 잡는다. 잠금은 commit 때 풀리고, 뒤 호출의 INSERT는 앞 행을 본다.
export async function recordPublicTrace(tx: Pick<Database, 'query'>, id: string, detail: Record<string, unknown>, at: number): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`github_public_id:${id}`]);
  await tx.query(`INSERT INTO audit(kind,subject,detail,created_at) SELECT 'github_public_id',$1,$2,$3 WHERE NOT EXISTS (SELECT 1 FROM audit WHERE kind='github_public_id' AND subject=$1)`, [id, JSON.stringify(detail), at]);
}
// change 세대의 공개 추적 ID(PR 본문·커밋·표식·안내 키에 싣는 값). 새 꼴 브랜치는 이름의 무작위 c<24 hex> 그대로라 change ID로 계산되지 않고
// 공개 글에서 change ID를 되찾을 수도 없다. 옛 꼴 브랜치는 이름에 change ID가 이미 공개돼 있고, 그 브랜치로 이미 낸 PR 표식·안내 표식을
// 찾으려면 같은 값이어야 해서 예전 계산(change ID·세대의 해시)을 그대로 쓴다. 키와 맞지 않는 이름이면 null이다.
export function changeTraceId(key: ChangeKey, branch: string): string | null {
  const parsed = parseChangeBranch(branch);
  if (parsed?.form === 'trace') return parsed.traceId;
  if (parsed?.form === 'legacy' && parsed.key.changeId === key.changeId && parsed.key.generation === key.generation) return legacyChangeTrace(key.changeId, key.generation);
  return null;
}
// 030 전 옛 꼴 세대의 공개 추적 ID 공식. 옛 PR 표식·안내 표식을 찾는 읽기와 새 쓰기의 금지 값(changeMarkers)이 같은 공식을 써야 한다.
const legacyChangeTrace = (changeId: string, generation: number): string => publicTraceId('change', `${changeId}:g${generation}`);
export const legacyGuidanceKey = (changeId: string, generation: number, round: number): string => `${changeId}:g${generation}:r${round}`;
const requireTrace = (key: ChangeKey, branch: string): string => {
  const id = changeTraceId(key, branch);
  if (id === null) throw new Error('change_branch_invalid');
  return id;
};
// change 하나의 공개 금지 값. 처음 게시·수정 차례의 PR 글·커밋(작성자·커미터 신원 포함)·경로·파일 바이트와 안내 댓글 글·최종 표식 검사가 모두 이 목록을 더한다.
// change ID 전체와 앞 8자, 그리고 종전 공식으로 이 change에서 계산되는 공개 추적 ID다(세대마다 change 추적 ID 하나와 차례 0~상한의 안내 추적 ID).
// 종전 값은 옛 꼴 PR·안내에 이미 공개됐을 수 있어 새 글에 다시 실리면 새 세대가 그 change와 이어진다. 앞 세대 PR 글을 옮겨 쓸 수 있어 세대 1부터 넣는다.
// 옛 게시물을 찾는 읽기 대조(publicationMarker·안내 find)는 이 목록을 쓰지 않는다. 값 수는 세대 수 × 12라 세대가 많을수록 검사가 느려진다.
// 정책·검증기 판은 여기 넣지 않는다. 검증기 판은 봇 소스의 고정 문자열이라 파일 바이트에 넣으면 봇 저장소를 고치는 변경이 막힌다(PR 글 검사에만 더한다).
export function changeMarkers(key: ChangeKey): string[] {
  const legacy: string[] = [];
  for (let generation = 1; generation <= key.generation; generation++) {
    legacy.push(legacyChangeTrace(key.changeId, generation));
    for (let round = 0; round <= CHANGE_AMENDMENT.maxRounds; round++) legacy.push(publicTraceId('guidance', legacyGuidanceKey(key.changeId, generation, round)));
  }
  return [key.changeId, changeIdPrefix(key.changeId), ...legacy];
}
// 대조용 표식이다. 제목·Discord ID·change ID를 넣지 않는다.
export const publicationMarker = (key: ChangeKey, branch: string): string => `homelab-bot-change:${requireTrace(key, branch)}`;
// 공개 ID와 내부 값의 대응. 감사 행의 detail로만 남긴다(PR 본문·커밋에는 싣지 않는다).
export const publicationTrace = (key: ChangeKey, branch: string, bundle: Pick<EvidenceBundle, 'policyRevision' | 'verifierRevision' | 'artifactDigest'>) => ({
  id: requireTrace(key, branch),
  detail: { changeId: key.changeId, generation: key.generation, policyRevision: bundle.policyRevision, verifierRevision: bundle.verifierRevision, artifactDigest: bundle.artifactDigest },
});
// 수정 차례(C27)의 커밋 메타데이터. 모델 글 없이 코드가 만든 고정 문구와 차례 번호만 싣는다. 시각은 차례 시작 시각(초)이라 재시도해도 같은 커밋 SHA다.
// PR 제목·본문은 처음 게시 때만 쓰고 수정 차례는 고치지 않는다(AC-27). title·body 칸은 공개 검사(scanPublicPayload)에 넣으려고 커밋 메시지로 채운다.
export const AMENDMENT_COMMIT_TITLE = (round: number) => `수정 차례 ${round}: owner 요청과 PR 리뷰 반영`;
export function renderAmendmentCommit(input: { key: AmendmentKey; branch: string; pullNumber: number; identity: { name: string; email: string }; at: number; bundle: Pick<EvidenceBundle, 'baseCommit' | 'resultTree'> }): PublicMetadata {
  const date = new Date(Math.floor(input.at / 1000) * 1000).toISOString().replace('.000Z', 'Z');
  const identity = { name: input.identity.name, email: input.identity.email, date };
  const title = AMENDMENT_COMMIT_TITLE(input.key.round);
  const commitMessage = `${title}\n\nChange: ${requireTrace(input.key, input.branch)}\nPull: #${input.pullNumber}\nRound: ${input.key.round}\nBase: ${input.bundle.baseCommit}\nTree: ${input.bundle.resultTree}\n`;
  return PublicMetadataSchema.parse({ title, body: commitMessage, commitMessage, author: identity, committer: identity, draft: false });
}

export const PublicationInputSchema = z.strictObject({
  key: z.strictObject({ changeId: ChangeIdSchema, generation: GenerationSchema }),
  label: ProvenanceLabelSchema, brief: ChangeBriefSchema, bundle: EvidenceBundleSchema, branch: z.string(),
  // V1은 통과한 결과만 게시한다. 실패·미실행 상태를 표현할 자리를 두지 않는다.
  verifications: z.array(z.strictObject({ commandId: CommandIdSchema, status: z.literal('passed') })).min(1),
  // 위험의 코드 문자열은 리뷰어가 쓴 값이라 싣지 않는다. 고정 enum만 공개한다.
  review: z.strictObject({ verdict: z.enum(['pass', 'pass_with_warnings']), risks: z.array(z.strictObject({ priority: z.enum(['P2', 'P3']), category: z.enum(REVIEW_RISK_CATEGORIES) })).max(64) }),
  identity: z.strictObject({ name: z.string(), email: z.string() }),
  at: z.number().int().nonnegative(),
  // 작성 모델이 쓴 확인할 것·남은 위험(C25 결과 칸). 공개 경로의 유일한 모델 글이라 무력화한 뒤 본문 전체 검사를 지난다.
  // 칸이 없는 것(옛 판 결과)과 빈 목록은 같은 공개 문구다.
  checks: z.array(ChangeNoteSchema).max(CHANGE_NOTE_LIMITS.items).optional(),
  risks: z.array(ChangeNoteSchema).max(CHANGE_NOTE_LIMITS.items).optional(),
});
export type PublicationInput = z.infer<typeof PublicationInputSchema>;
export type PublicationResult = { ok: true; publication: PublicMetadata; marker: string } | { ok: false; reason: string };

// 모델 글 한 줄. 줄바꿈이 목록 밖으로 나가 머리줄을 만들지 못하게 접는다.
const noteText = (text: string) => neutralizePublicText(text.replace(/\s*[\r\n]+\s*/g, ' ').trim());
// 경로가 코드 칸을 깨거나 줄을 바꾸지 못하게 한다.
const noteCode = (value: string) => `\`${neutralizePublicText(value.replace(/[`\r\n]/g, '?'))}\``;
// 경로는 512바이트까지 올 수 있다. 20개 항목이 모두 최대여도 본문 상한(16,000자) 안에 들도록 표시는 끝 100자만 남긴다(파일 이름 쪽이 남는다).
const NOTE_PATH_SHOWN = 100;
const shownPath = (path: string) => path.length > NOTE_PATH_SHOWN ? `…${path.slice(-NOTE_PATH_SHOWN)}` : path;
const noteWhere = (note: ChangeNote) => note.location ? ` (${noteCode(`${shownPath(note.location.path)}${note.location.line ? `:${note.location.line}` : ''}`)})` : '';
// PR 설명과 미리보기가 같은 줄을 쓴다. 미리보기는 승인 본문에 이 줄이 그대로 있는지로 공개 검사를 지난 글인지 확인한다.
export const noteLine = (note: ChangeNote): string => `- ${noteText(note.text)}${noteWhere(note)}`;
const noteSection = (heading: string, notes: readonly ChangeNote[] | undefined) => notes?.length ? [`## ${heading}`, ...notes.map(noteLine), ''] : [];

const riskLines = (risks: PublicationInput['review']['risks']) => {
  if (!risks.length) return ['- 남은 위험: 없음'];
  const counts = new Map<string, number>();
  for (const risk of risks) counts.set(`${risk.priority} ${risk.category}`, (counts.get(`${risk.priority} ${risk.category}`) ?? 0) + 1);
  return [...counts.entries()].sort(([a], [b]) => a < b ? -1 : 1).map(([name, count]) => `- 남은 위험: ${name} ${count}건`);
};
function renderBody(input: PublicationInput, brief: ChangeBrief, bundle: EvidenceBundle, label: ProvenanceLabel, trace: string, marker: string): string {
  return [
    '## 요약', neutralizePublicText(brief.summary), '',
    '## 목표', neutralizePublicText(brief.goal), '',
    '## 인수 조건', ...brief.acceptanceCriteria.map(item => `- ${neutralizePublicText(item)}`), '',
    '## 검증', ...input.verifications.map(item => `- \`${item.commandId}\`: ${item.status}`), '',
    ...noteSection('확인할 것', input.checks), ...noteSection('남은 위험', input.risks),
    '## 사전 리뷰', `- 판정: ${input.review.verdict}, 범위 complete`, ...riskLines(input.review.risks), '',
    // 공개 검토에 쓰는 git 리비전만 싣는다. 정책·검증기 판과 산출물 digest는 내부 값이라 추적 ID의 감사 행에만 있다.
    '## 고정 리비전', `- base commit: ${bundle.baseCommit}`, `- base tree: ${bundle.baseTree}`, `- result tree: ${bundle.resultTree}`,
    `- 추적 ID: ${trace}`, `- 출처 label: ${label}`, '',
    '봇이 만든 제안 PR이다. 사람이 검토해 병합한다.', '',
    `<!-- ${marker} -->`,
  ].join('\n');
}
// 같은 입력이면 같은 결과다. 승인 digest와 commit SHA가 여기에 달려 있어 현재 시각을 읽지 않는다. 시각은 호출자가 한 번 정해 넘긴다.
export function renderPublication(raw: PublicationInput, scan: ScanPolicy): PublicationResult {
  const parsed = PublicationInputSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'publication_input_invalid' };
  const input = parsed.data;
  // 모델이 낮출 수 없다. 기록된 label과 brief 신고 중 제한적인 값이 이긴다.
  const label = propagateLabel([input.label, input.brief.label]);
  if (!labelAllowsAuthorInput(label)) return { ok: false, reason: 'label_blocked' };
  // 새 공개 글은 새 꼴 브랜치에만 쓴다. 옛 꼴은 이름에 change ID가 있어 찾기·읽기만 한다.
  const branch = parseChangeBranch(input.branch);
  if (branch?.form !== 'trace') return { ok: false, reason: branch ? 'branch_read_only' : 'publication_input_invalid' };
  const trace = branch.traceId;
  const marker = publicationMarker(input.key, input.branch);
  const firstLine = input.brief.summary.split('\n')[0]!.trim();
  const title = neutralizePublicText(firstLine);
  const date = new Date(Math.floor(input.at / 1000) * 1000).toISOString().replace('.000Z', 'Z');
  const identity = { name: input.identity.name, email: input.identity.email, date };
  const commitMessage = `${title}\n\nChange: ${trace}\nBase: ${input.bundle.baseCommit}\nTree: ${input.bundle.resultTree}\n`;
  const candidate = { title, body: renderBody(input, input.brief, input.bundle, label, trace, marker), commitMessage, author: identity, committer: identity, draft: false };
  // 넘친다고 자르면 승인한 문구와 다른 말이 된다.
  if (title.length > 256 || candidate.body.length > 16000 || commitMessage.length > 4000) return { ok: false, reason: 'publication_too_long' };
  const publication = PublicMetadataSchema.safeParse(candidate);
  if (!publication.success) return { ok: false, reason: 'publication_invalid' };
  // 내부 판·digest와 change ID(앞 8자 포함)가 공개 글 어디에도 남지 않게 이 PR의 값도 표식으로 본다. 새 꼴 브랜치 이름에는 change ID가 없다.
  const internal = [...changeMarkers(input.key), input.bundle.policyRevision, input.bundle.verifierRevision, input.bundle.artifactDigest].filter(value => value.length >= 8);
  const scanned = scanPublicPayload({ paths: [], files: [], publication: publication.data, branch: input.branch, marker }, { internalMarkers: [...scan.internalMarkers, ...internal] });
  if (!scanned.ok) return { ok: false, reason: scanned.reason };
  return { ok: true, publication: publication.data, marker };
}

// ---- 봇 PR 안내 리뷰 글 ----

const GuidanceNotesSchema = z.array(ChangeNoteSchema).max(CHANGE_NOTE_LIMITS.items);
export interface GuidanceInput {
  checks: readonly ChangeNote[]; risks: readonly ChangeNote[];
  // 파일마다 diff 안 오른쪽 줄. 게시한 artifact patch에서 읽은 값이다(guidanceDiffLines).
  positions: ReadonlyMap<string, ReadonlySet<number>>;
  // 리뷰 정책 publish.maxInlineComments와 같은 값.
  limit: number;
  // 0은 처음 게시, 1부터는 수정 차례.
  round: number;
}
export interface GuidanceComment { path: string; line: number; body: string }
export type GuidanceRender =
  | { ok: true; body: string; comments: GuidanceComment[]; outside: { checks: ChangeNote[]; risks: ChangeNote[] } }
  | { ok: false; reason: 'guidance_input_invalid' | Exclude<ScanResult, { ok: true }>['reason'] };
// 확인할 것·남은 위험 중 위치가 diff 안인 것만 줄 댓글로 만든다. 자체 리뷰 findings는 받을 자리가 없다.
// 밖 목록(diff 밖·위치 없음·상한 초과)은 처음 게시면 PR 설명에, 수정 차례면 C27의 Discord 결과 요약에 있다. 그래서 밖 목록까지 함께 공개 검사를 한다.
export function renderGuidance(input: GuidanceInput, scan: ScanPolicy & { identity: { name: string; email: string } }): GuidanceRender {
  const checks = GuidanceNotesSchema.safeParse(input.checks);
  const risks = GuidanceNotesSchema.safeParse(input.risks);
  if (!checks.success || !risks.success || !Number.isSafeInteger(input.limit) || input.limit < 0 || !Number.isSafeInteger(input.round) || input.round < 0) return { ok: false, reason: 'guidance_input_invalid' };
  const comments: GuidanceComment[] = [];
  const outside = { checks: [] as ChangeNote[], risks: [] as ChangeNote[] };
  for (const [kind, heading, notes] of [['checks', '확인할 것', checks.data], ['risks', '남은 위험', risks.data]] as const) {
    for (const note of notes) {
      const line = note.location?.line;
      if (note.location && line && input.positions.get(note.location.path)?.has(line) && comments.length < input.limit) comments.push({ path: note.location.path, line, body: `**${heading}** ${noteText(note.text)}` });
      else outside[kind].push(note);
    }
  }
  const body = input.round === 0
    ? '확인할 것과 남은 위험 중 바뀐 줄에 있는 것만 줄 댓글로 달았어요. 전체 목록은 PR 설명에 있어요.'
    : `수정 ${input.round}번째의 확인할 것과 남은 위험 중 바뀐 줄에 있는 것만 줄 댓글로 달았어요. 나머지는 Discord 결과 요약에 있어요.`;
  // 경로도 공개된다. 파일 경로 검사는 게시 때 했지만 위치는 모델이 쓴 값이라 다시 본다.
  const everything = [...comments.flatMap(comment => [comment.path, comment.body]), ...[...outside.checks, ...outside.risks].flatMap(note => [noteLine(note), note.location?.path ?? ''])];
  const reason = scanPublicText({ title: 'guidance', body: [body, ...everything].join('\n') }, scan);
  if (reason) return { ok: false, reason };
  return { ok: true, body, comments, outside };
}

// ---- PR 대조 ----

// 이 PR이 봇이 검사해 올린 바로 그 커밋을 싣고 있는가. 브랜치 이름과 작성자가 같아도 커밋이 다르면 검사하지 않은 내용이 들어 있다.
export const pullCarries = (pull: WriterPullSnapshot, expected: { repoId: number; authorId: number; headBranch: string; headSha: string }): boolean =>
  pull.repoId === expected.repoId && pull.authorId === expected.authorId && pull.headBranch === expected.headBranch && pull.headSha === expected.headSha;

// ---- 공개 payload 검사 ----

// 발송 한 길(checkOutbound)의 scan 고리. GitHub으로 나가는 최종 바이트의 모든 문자열(덧붙인 경로·표식·고정 문구 포함)을 본다.
// metadata는 사설 주소·이메일·로컬 경로·긴 숫자 ID 패턴이다. 리뷰처럼 공개 diff의 코드 값을 인용하는 글에는 끈다(평범한 인용이 막힌다).
export function publicScan(policy: ScanPolicy & { metadata: boolean }): PublicScan {
  const markers = [...policy.internalMarkers];
  return (texts, parts) => {
    // 칸 사이에 쪼개 실은 값을 잇는다: 칸 이름을 뺀 값 전체와, 같은 칸 이름의 값끼리(리뷰 본문 + 댓글 본문들, 경로들).
    // base64로 감싼 토큰·전각 숫자 같은 바꾼 꼴은 탐지기 한계라 잡지 못한다(출처 label 차단이 우선이다).
    const lists = parts ? [parts.values, ...parts.fields] : [texts];
    const joined = lists.map(list => list.join(''));
    // 비밀은 칸을 그냥 붙인 글과 줄바꿈으로 이은 글에서 모두 찾는다. 경계가 두 글에서 다르다.
    if (texts.some(hasSecret) || joined.some(hasSecret) || lists.some(list => hasSecret(list.join('\n')))) return 'secret_detected';
    if (texts.some(text => hasMarker(text, markers)) || joined.some(text => hasMarker(text, markers))) return 'internal_marker';
    if (policy.metadata && texts.map(stripInvisible).some(text => METADATA_PATTERNS.some(pattern => pattern.test(text)))) return 'metadata_sensitive';
    return null;
  };
}

export interface ScanPolicy { internalMarkers: readonly string[] }
export interface PublicPayload { paths: readonly string[]; files: readonly ArtifactFile[]; publication: PublicMetadata; branch: string; marker: string }
export type ScanResult = { ok: true; receipt: PublicReceipt } | { ok: false; reason: 'secret_detected' | 'internal_marker' | 'metadata_sensitive' };

// ---- 공개 검사 영수증 ----
// scanPublicPayload가 산출물 전체(파일 경계에 걸친 표식 포함)를 한 번 본 결과를 writer의 쓰기 바이트에 묶는다.
// writer는 쓰기를 blob·tree·commit·ref·PR로 나누고 blob은 base64라, 쓰기마다 검사를 다시 돌리면 글을 보지 못하거나 파일 경계 검사를 잃는다.
// 그래서 영수증에는 통과한 글·경로·파일 내용의 sha256만 두고, writer는 쓰기 바이트의 문자열마다 영수증에 있는지만 본다(publicReceiptScan).
// 영수증은 내용 없는 토큰이다. digest 집합은 이 파일 안 WeakMap에만 있어, 영수증을 쥔 코드가 집합에 digest를 더하거나 빼지 못한다.
declare const receiptBrand: unique symbol;
export interface PublicReceipt { readonly [receiptBrand]: true }
// branch는 검사한 payload의 브랜치 이름이다. writer가 쓰기 대상 브랜치가 이 change·세대의 것인지 이 값으로 본다(새 꼴 이름에는 키가 없다).
interface ReceiptDigests { readonly texts: ReadonlySet<string>; readonly files: ReadonlySet<string>; readonly branch: string }
const issuedReceipts = new WeakMap<PublicReceipt, ReceiptDigests>();
const digestOf = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
function receiptOf(payload: PublicPayload): PublicReceipt {
  const { publication } = payload;
  // 시각은 검사하지 않지만 스키마가 초 단위로 고정한 값이라 함께 둔다. 이메일은 scanPublicPayload가 비밀·금지 값을 본다.
  const texts = [...payload.paths, publication.title, publication.body, publication.commitMessage, publication.author.name, publication.committer.name,
    publication.author.email, publication.committer.email, publication.author.date, publication.committer.date, payload.branch, payload.marker];
  const receipt = Object.freeze({}) as PublicReceipt;
  issuedReceipts.set(receipt, { texts: new Set(texts.map(digestOf)), files: new Set(payload.files.map(file => digestOf(file.content))), branch: payload.branch });
  return receipt;
}
// 쓰기 본문의 칸 이름과 구조 값(git 객체 ID·인코딩·종류·모드). 글을 실을 수 없는 꼴만 둔다.
const WRITE_KEYS = new Set(['content', 'encoding', 'base_tree', 'tree', 'path', 'mode', 'type', 'sha', 'message', 'parents', 'author', 'committer',
  'name', 'email', 'date', 'ref', 'title', 'body', 'head', 'base', 'draft', 'maintainer_can_modify', 'force']);
const STRUCTURAL = /^(?:[0-9a-f]{40}|base64|blob|100644|100755)$/;
const decodedBase64 = (text: string): Buffer | null => {
  const bytes = Buffer.from(text, 'base64');
  return bytes.toString('base64') === text ? bytes : null;
};
// 발송 한 길(checkOutbound)의 scan 고리. 영수증이 없거나, 칸 이름·구조 값·영수증의 글·refs/heads/ + 영수증의 글·
// base64로 풀어 영수증의 파일 내용과 같은 값 어느 것도 아닌 문자열이 하나라도 있으면 막는다. extra는 검사 밖에서 정해진 값(정책의 base 브랜치)이다.
export function publicReceiptScan(receipt: PublicReceipt | undefined, extra: readonly string[] = []): PublicScan {
  const digests = receipt === undefined ? undefined : issuedReceipts.get(receipt);
  return texts => {
    if (!digests) return 'unscanned';
    const covered = (text: string) => WRITE_KEYS.has(text) || STRUCTURAL.test(text) || extra.includes(text) || digests.texts.has(digestOf(text))
      || (text.startsWith('refs/heads/') && digests.texts.has(digestOf(text.slice('refs/heads/'.length))));
    return texts.every(text => {
      if (covered(text)) return true;
      const bytes = decodedBase64(text);
      return bytes !== null && digests.files.has(digestOf(bytes));
    }) ? null : 'unscanned';
  };
}
// 게시자가 검사를 통과시킨 영수증을 change 세대마다 둔다. 게시자와 writer가 같은 책을 써야 한다(change-assembly가 하나를 만들어 둘에 준다).
export class PublicReceipts {
  readonly #latest = new Map<string, PublicReceipt>();
  record(key: ChangeKey, receipt: PublicReceipt): void {
    if (!issuedReceipts.has(receipt)) throw new Error('public_receipt_unissued');
    this.#latest.set(`${key.changeId}:g${key.generation}`, receipt);
  }
  scanFor(key: ChangeKey, extra: readonly string[] = []): PublicScan { return publicReceiptScan(this.#latest.get(`${key.changeId}:g${key.generation}`), extra); }
  // 그 change·세대의 마지막 영수증이 검사한 브랜치 이름. 영수증이 없으면 undefined라 writer가 어느 브랜치에도 쓰지 않는다.
  branchOf(key: ChangeKey): string | undefined {
    const receipt = this.#latest.get(`${key.changeId}:g${key.generation}`);
    return receipt === undefined ? undefined : issuedReceipts.get(receipt)?.branch;
  }
}

// 탐지기는 완전성 증거가 아니다. 출처 label 차단이 우선이고 이 검사는 추가 방어다.
// 아래 목록들이나 scanPublicText의 판정을 바꾸면 olive의 사본과 표본도 함께 바꾼다(test/fixtures/olive-public-check/SOURCE.md).
// 기본 꼴. 원문과, 문자열 연결로 쪼갠 조각을 이은 글(joinPieces)에서 낱말 경계로 찾는다.
const PLAIN_SECRETS = [/\b(?:ghp|gho|ghs|ghu|ghr|github_pat)_[A-Za-z0-9_]{20}/, /\bsk-[A-Za-z0-9_-]{20}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  // 호스트 이름을 끝에서 거꾸로 본다. 앞에서부터 읽으면 하이픈이 많은 긴 글에서 시간이 길이의 제곱으로 는다.
  /\.ts\.net\b(?<=\b[a-z0-9-]+\.ts\.net)/i, /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/, /\brefresh_token\\?["']\s*:/];
// 글 꾸밈이나 줄바꿈으로 쪼갠 꼴. tidyJoints를 지난 글에서 찾고, 경계는 영문자와 숫자만 낱말로 친다.
// 가로 공백과 쉼표는 잇지 않는다. 이으면 명령의 옵션이나 언어 코드 목록 같은 평범한 글이 한 값으로 읽힌다.
const START = '(?<![A-Za-z0-9])';
const END = '(?![A-Za-z0-9])';
// 값의 글자 사이에 낄 수 있는 것(\x60은 백틱). 점·콜론은 호스트·IP의 글자라 넣지 않는다.
const DECORATION = String.raw`"'\x60\\*~\[\]`;
const INLINE = `[${DECORATION}]*`;
const WRAPPED = `[${DECORATION}\n]*`;
// 머리글과 칸 이름을 보는 꼴에는 글 꾸밈만 낀다. 따옴표와 줄바꿈까지 이으면 이름만 적은 평범한 글이 막힌다.
const MARKUP = String.raw`_*~\x60\\\[\]`;
const spread = (atoms: Iterable<string>, gap = WRAPPED): string => [...atoms].join(gap);
const marked = (atoms: string): string => spread(atoms, `[${MARKUP}]*`);
// 토큰 하나를 두 꼴로 찾는다. 첫 줄에 값이 여덟 글자 이상 이어지면 꾸밈이나 줄바꿈이 껴도 막는다.
// 이름_ 뒤에 붙었거나 첫 줄의 값이 그보다 짧으면 숫자가 있을 때만 막는다. 파일·변수 이름과 줄마다 하나씩 적은 목록이 같은 모양이다.
const token = (prefix: (gap: string) => string, atom: string): RegExp[] => {
  const value = `(?:${atom}${WRAPPED}){19}${atom}`;
  const long = `(?=(?:${atom}${INLINE}){8})`;
  const digit = `(?=[A-Za-z0-9])(?=[A-Za-z_${DECORATION}\n-]{0,40}\\d)`;
  return [new RegExp(`(?=[gs])(?<![A-Za-z0-9]_*)${prefix(INLINE)}${INLINE}${long}${value}`), new RegExp(`${START}${prefix(WRAPPED)}${WRAPPED}${digit}${value}`)];
};
const OCTET = `\\d(?:${WRAPPED}\\d){0,2}`;
const SHARED = [['6', '[4-9]'], ['[7-9]', '\\d'], ['1', '[01]', '\\d'], ['1', '2', '[0-7]']].map(atoms => spread(atoms)).join('|');
const DECORATED_SECRETS = [
  ...token(gap => spread([`(?:${spread(['g', 'h', '[pousr]'], gap)}|${spread('github_pat', gap)})`, '_'], gap), '[A-Za-z0-9_]'),
  ...token(gap => spread('sk-', gap), '[A-Za-z0-9_-]'),
  new RegExp(spread(['[a-z0-9-]', '\\.', 't', 's', '\\.', 'n', 'e', 't']) + END, 'i'),
  new RegExp(START + spread(['1', '0', '0', '\\.', `(?:${SHARED})`, '\\.', OCTET, '\\.', OCTET]) + END),
  new RegExp(`${marked('-----BEGIN')}[${MARKUP}]* [A-Z ${MARKUP}]*${marked('PRIVATE KEY-----')}`),
  // 앞에 다른 이름이 붙은 칸(has_refresh_token)은 이 칸이 아니다.
  new RegExp(`r(?<![A-Za-z0-9]_*r)[${MARKUP}]*${marked('efresh_token')}[${MARKUP}]*["']\\s*:`),
];
// 공개 metadata·경로·브랜치에만 쓴다. 코드 안의 숫자·사설 IP까지 막으면 평범한 변경이 막힌다.
const METADATA_PATTERNS = [/(?<![0-9a-f])\d{17,20}(?![0-9a-f])/, /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9.-]+/, /(?:^|[^A-Za-z0-9_])\/(?:home|Users|root)\//,
  /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, /\b192\.168\.\d{1,3}\.\d{1,3}\b/, /\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/];
const stripInvisible = (text: string) => text.replace(/\p{Cf}/gu, '');
// GitHub이 글로 푸는 HTML 문자 참조. 이름은 값에 쓰이거나 값 사이에 낄 수 있는 글자만 둔다.
const REFERENCES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", lowbar: '_', UnderBar: '_', period: '.', colon: ':', comma: ',', plus: '+', ast: '*', midast: '*', grave: '`',
  DiacriticalGrave: '`', bsol: '\\', lsqb: '[', lbrack: '[', rsqb: ']', rbrack: ']', nbsp: ' ', Tab: '\t', NewLine: '\n', shy: '', zwj: '', zwnj: '', ZeroWidthSpace: '', NoBreak: '' };
const readReferences = (text: string) => text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z]{2,16}));/g, (whole, decimal?: string, hex?: string, name?: string) => {
  if (name !== undefined) return Object.hasOwn(REFERENCES, name) ? REFERENCES[name]! : whole;
  const point = decimal !== undefined ? Number(decimal) : Number.parseInt(hex!, 16);
  return point <= 0x10ffff ? String.fromCodePoint(point) : whole;
});
// 비밀과 표식을 찾을 글의 모양들: 원문, 문자 참조를 푼 글, 링크의 주소를 접어 앞뒤가 이어진 글. 셋을 모두 본다.
function readings(text: string): string[] {
  const visible = stripInvisible(text);
  const read = stripInvisible(readReferences(visible));
  return [...new Set([visible, read, read.replace(/\]\([^()\n]*\)/g, ']')])];
}
// after에서 메타데이터 꼴에 맞는 조각 가운데 before(보이지 않는 글자를 뺀 원문)에 그대로 없는 것이 있는가.
// 같은 글을 다른 꼴로 바꿔 실을 때(이스케이프를 푸는 재직렬화) 바꾸면서 생긴 꼴만 가려내는 데 쓴다.
export function newMetadata(before: string, after: string): boolean {
  const visible = stripInvisible(before);
  return METADATA_PATTERNS.some(pattern => [...stripInvisible(after).matchAll(new RegExp(pattern.source, `${pattern.flags}g`))]
    .some(match => !visible.includes(match[0])));
}
const alnumOnly = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();
function markerEncodings(marker: string): string[] {
  const bytes = Buffer.from(marker);
  return [bytes.toString('base64').replace(/=+$/, ''), bytes.toString('base64url').replace(/=+$/, ''), bytes.toString('hex')];
}
function decodeUrlEncoding(text: string): string {
  return text.replace(/%[0-9a-f]{2}/gi, match => String.fromCharCode(Number.parseInt(match.slice(1), 16)));
}
// 문자열 연결로 쪼갠 토큰을 잇는다. 점·콜론은 남겨 호스트·IP 형태를 유지한다.
const joinPieces = (text: string) => text.replace(/["'`+,\s\\]+/g, '');
// 문자열 연결은 따옴표 하나로(머리글의 꾸밈에는 따옴표가 없어 이름만 적은 글을 잇지 않는다), 줄 끝과 들여쓰기는 줄바꿈 하나로 줄인다. 앞뒤 글자의 경계가 남아 꾸민 꼴이 이 글에서 시작점을 찾는다.
const tidyJoints = (text: string) => text.replace(/["'`]\s*\+\s*["'`]/g, '"').split('\n').map(line => line.trim()).join('\n');
function hasSecret(text: string): boolean {
  return readings(text).some(reading => {
    const joined = joinPieces(reading), tidy = tidyJoints(reading);
    return PLAIN_SECRETS.some(pattern => pattern.test(reading) || pattern.test(joined)) || DECORATED_SECRETS.some(pattern => pattern.test(tidy));
  });
}
const hasMarker = (text: string, markers: readonly string[]): boolean => markers.length > 0 && readings(text).some(reading => readingHasMarker(reading, markers));
function readingHasMarker(visible: string, markers: readonly string[]): boolean {
  const lowered = visible.toLowerCase();
  const decoded = decodeUrlEncoding(visible).toLowerCase();
  const squashed = alnumOnly(visible);
  const decodedSquashed = alnumOnly(decoded);
  return markers.some(marker => {
    const folded = marker.toLowerCase();
    if (lowered.includes(folded) || decoded.includes(folded)) return true;
    const packed = alnumOnly(marker);
    // 너무 짧으면 흔한 단어와 겹친다.
    if (packed.length >= 6 && (squashed.includes(packed) || decodedSquashed.includes(packed))) return true;
    return markerEncodings(marker).some(encoded => visible.includes(encoded) || lowered.includes(encoded.toLowerCase()));
  });
}
// owner의 입력이나 모델의 질문처럼 파일이 없는 글을 공개 문구와 같은 기준으로 본다. 걸린 사유 코드만 돌려주고 값은 돌려주지 않는다.
export function scanPublicText(text: { title: string; body: string }, policy: ScanPolicy & { identity: { name: string; email: string } }): Exclude<ScanResult, { ok: true }>['reason'] | null {
  const identity = { name: policy.identity.name, email: policy.identity.email, date: '2000-01-01T00:00:00Z' };
  const scanned = scanPublicPayload({ paths: [], files: [], branch: 'change', marker: 'change', publication: { title: text.title.slice(0, 256), body: text.body, commitMessage: 'change', author: identity, committer: identity, draft: false } }, { internalMarkers: policy.internalMarkers });
  return scanned.ok ? null : scanned.reason;
}
export function scanPublicPayload(payload: PublicPayload, policy: ScanPolicy): ScanResult {
  const { publication } = payload;
  const metadata = [publication.title, publication.body, publication.commitMessage, publication.author.name, publication.committer.name, payload.branch, payload.marker];
  // 신원 이메일도 커밋에 그대로 실린다. noreply 꼴은 스키마가 정하고 그 꼴 자체가 이메일 metadata 패턴에 걸리므로 metadata 검사에서만 뺀다.
  // 계정 번호·이름 칸은 설정 값이라 우연히 change ID 앞 8자와 같을 수 있어 비밀·금지 값 검사는 다른 글과 같이 한다.
  const identities = [publication.author.email, publication.committer.email];
  const contents = payload.files.map(file => Buffer.from(file.content).toString('utf8'));
  const everything = [...payload.paths, ...metadata, ...identities, ...contents];
  if (everything.some(hasSecret)) return { ok: false, reason: 'secret_detected' };
  // 파일 경계에 걸쳐 나눈 조각까지 잇는다.
  if (everything.some(text => hasMarker(text, policy.internalMarkers)) || hasMarker(contents.join(''), policy.internalMarkers)) return { ok: false, reason: 'internal_marker' };
  const visible = [...payload.paths, ...metadata].map(stripInvisible);
  if (visible.some(text => METADATA_PATTERNS.some(pattern => pattern.test(text)))) return { ok: false, reason: 'metadata_sensitive' };
  return { ok: true, receipt: receiptOf(payload) };
}
