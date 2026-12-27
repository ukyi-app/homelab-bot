// 올리브가 낸 PR 리뷰의 내용(판 1)을 읽는다. 꼴은 올리브의 src/contract/v2.md "PR 리뷰 내용 v1"이 정하고, 함께 쓰는 표본은
// test/fixtures/olive-pull-review/samples.json이다. 리뷰어는 남의 코드를 읽고 글을 쓰므로, 꼴이 맞아도 글은 믿지 않는 것으로 다룬다.
import { z } from 'zod';

// 조각 하나의 크기와 같다. 더 큰 후보는 읽지 않는다.
export const REVIEW_CONTENT_MAX_BYTES = 32_768;
export const REVIEW_CONTENT_LIMITS = Object.freeze({ findings: 20, path: 500, title: 120, detail: 1_000, count: 100_000 });
export const REVIEW_SEVERITIES = ['P0', 'P1', 'P2', 'P3'] as const;

const HIDDEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\p{Cs}]/u;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROL_IN_DETAIL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
const text = (min: 0 | 1, max: number, control = CONTROL) => z.string().refine(value => {
  const length = [...value].length;
  return length >= min && length <= max && !HIDDEN.test(value) && !control.test(value);
});
const Positive = z.number().int().positive();
const Count = z.number().int().nonnegative().max(REVIEW_CONTENT_LIMITS.count);
// zod의 strictObject는 여기 적은 차례로 값을 돌려준다. 다시 쓴 바이트를 견주어 칸의 차례를 보므로 차례를 바꾸면 안 된다.
const Finding = z.strictObject({
  severity: z.enum(REVIEW_SEVERITIES), path: text(1, REVIEW_CONTENT_LIMITS.path),
  // 머리 커밋 쪽의 줄. 둘 다 null이면 파일 전체에 대한 지적이다.
  from_line: Positive.nullable(), to_line: Positive.nullable(),
  // 둘 다 null이면 올리브가 비밀로 보고 글을 뺀 지적이다. cut은 설명의 뒤를 잘랐다는 표시다.
  title: text(1, REVIEW_CONTENT_LIMITS.title).nullable(), detail: text(0, REVIEW_CONTENT_LIMITS.detail, CONTROL_IN_DETAIL).nullable(), cut: z.boolean(),
}).refine(({ from_line: from, to_line: to }) => from === null || to === null ? from === to : from <= to)
  .refine(({ title, detail, cut }) => (title === null) === (detail === null) && (detail !== null || !cut) && (detail !== '' || cut));
const Content = z.strictObject({
  v: z.literal(1), repository: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/), repository_id: Positive, number: Positive,
  head_commit: z.string().regex(/^[0-9a-f]{40}$/), verdict: z.enum(['pass', 'changes_requested', 'cannot_review']),
  // counts는 리뷰어가 낸 지적 전체, left_out은 그 가운데 findings에 없는 수, omitted는 리뷰어가 보지 못한 파일의 수다.
  counts: z.strictObject({ P0: Count, P1: Count, P2: Count, P3: Count }), left_out: Count, omitted: z.strictObject({ binary: Count, rules: Count }),
  findings: z.array(Finding).max(REVIEW_CONTENT_LIMITS.findings),
}).refine(({ counts, left_out, findings }) => totalOf(counts) === findings.length + left_out
  && REVIEW_SEVERITIES.every(severity => findings.filter(finding => finding.severity === severity).length <= counts[severity]))
  .refine(({ verdict, counts }) => verdict === 'changes_requested' ? totalOf(counts) > 0 : verdict !== 'pass' || counts.P0 + counts.P1 === 0);
export type ReviewContent = z.infer<typeof Content>;
export type ReviewContentFinding = ReviewContent['findings'][number];
export const totalOf = (counts: Readonly<Record<typeof REVIEW_SEVERITIES[number], number>>): number => REVIEW_SEVERITIES.reduce((sum, severity) => sum + counts[severity], 0);

// 지문을 맞춘 바이트를 읽는다. 꼴이 틀리면 null이다. 읽은 값을 다시 쓴 것이 받은 바이트와 같을 때만 받으므로 겹친 칸, 칸의 차례, 공백,
// 비정규 이스케이프, BOM이 여기서 걸린다.
export function readReviewContent(bytes: Uint8Array): ReviewContent | null {
  if (bytes.length > REVIEW_CONTENT_MAX_BYTES) return null;
  let value: unknown;
  // 오류의 글에는 받은 조각이 들어 있어 밖으로 내지 않는다.
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); } catch { return null; }
  const parsed = Content.safeParse(value);
  return parsed.success && Buffer.from(JSON.stringify(parsed.data), 'utf8').equals(bytes) ? parsed.data : null;
}
