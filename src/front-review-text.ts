// 올리브의 PR 리뷰를 GitHub에 달 글(본문과 줄 댓글)과 Discord에 낼 글로 만든다. 리뷰어가 쓴 글은 GitHub에만 싣고, 그 글이 사람을 부르거나 링크로
// 열리지 않게 한다. Discord에는 여기의 고정 글과 수, PR 주소만 나간다.
import { neutralizePublicText } from './change-publication.js';
import { REVIEW_SEVERITIES, totalOf } from './front-review-content.js';
import type { ReviewContent, ReviewContentFinding } from './front-review-content.js';
import { code, reviewMarker, sentence } from './review.js';
import type { ReviewPolicy } from './review.js';

export interface ReviewSummary { repository: string; repoId: number; number: number; head: string; verdict: ReviewContent['verdict']; counts: ReviewContent['counts'] }
export type ReviewComment = { path: string; line: number; side: 'RIGHT'; body: string };

const VERDICT_TEXT: Readonly<Record<ReviewContent['verdict'], string>> = {
  pass: 'P0·P1 지적은 없었어요.',
  changes_requested: '고칠 것을 찾았어요.',
  cannot_review: '이 PR을 판정하지 못했어요. 통과했다는 뜻이 아니에요.',
};
const countText = (counts: ReviewContent['counts']): string => `지적 ${totalOf(counts)}건(${REVIEW_SEVERITIES.map(severity => `${severity} ${counts[severity]}`).join(', ')})`;

const ZWSP = '\u200b';
// GitHub이 스스로 링크로 만드는 것 가운데 neutralizePublicText가 남기는 것. 글 꾸밈의 밑줄 바로 뒤에서도 링크가 된다.
const unlinked = (value: string): string => neutralizePublicText(value).replaceAll('](', `]${ZWSP}(`).replace(/(?<![A-Za-z0-9])(?:www(?=\.)|GH(?=-\d))/gi, match => match + ZWSP);
// 리뷰어의 글을 Markdown이 아니라 글로 싣는다. 참조 정의, 링크, 코드, 문자 참조가 되는 글자와 줄 처음에서 제목, 인용, 목록을 여는 글자를 이스케이프한다.
// 짝이 안 맞는 백틱 하나가 뒤에 오는 경로의 코드 칸을 깨므로 칸마다 따로 한다.
const plain = (value: string): string => unlinked(value.replaceAll('&', '&amp;').replace(/[\\`*_~[\]|]/g, '\\$&').replace(/^(\d{1,9})(?=[.)])/, '$1\\').replace(/^(?=[#>+=-])/, '\\'));
// 경로는 코드 칸에 넣지만, 칸이 깨져도 HTML이나 링크가 되지 않게 한다. 코드 칸에서는 이스케이프가 그대로 보이므로 폭 없는 글자로만 끊는다.
const pathText = (value: string): string => code(unlinked(value.replaceAll('<', `<${ZWSP}`).replaceAll('&', `&${ZWSP}`)).replaceAll('&lt;', '<'));
const linesOf = ({ from_line: from, to_line: to }: ReviewContentFinding): string => from === null ? '' : from === to ? `${from}` : `${from}-${to}`;
const title = (finding: ReviewContentFinding): string => `**[${finding.severity}] ${finding.title === null ? '글에 비밀로 보이는 값이 있어 내용을 싣지 않았어요' : plain(finding.title)}**`;
const detail = (finding: ReviewContentFinding): string => finding.detail === null ? '' : `\n${plain(sentence(finding.detail))}${finding.cut ? ' (뒤가 길어 잘렸어요)' : ''}`;

// 게시 상한(정책의 review.publish)에 맞춘 리뷰 하나. 심각한 것부터 싣고 넘치는 지적은 수로만 말한다. 지적 없이도 상한을 넘으면 null이다.
// inline이 거짓이면 줄 댓글 없이 모두 본문에 싣는다.
export function renderReview(content: ReviewContent, limits: NonNullable<ReviewPolicy['publish']>, key: string, inline: boolean): { body: string; comments: ReviewComment[] } | null {
  const sorted = REVIEW_SEVERITIES.flatMap(severity => content.findings.filter(finding => finding.severity === severity));
  for (let count = Math.min(sorted.length, limits.maxFindings); count >= 0; count--) {
    const comments: ReviewComment[] = [];
    const listed: string[] = [];
    for (const finding of sorted.slice(0, count)) {
      const lines = linesOf(finding);
      if (inline && finding.to_line !== null && finding.title !== null && comments.length < limits.maxInlineComments) {
        comments.push({ path: finding.path, line: finding.to_line, side: 'RIGHT', body: `${title(finding)}${finding.from_line === finding.to_line ? '' : ` · ${lines}줄`}\n${detail(finding)}` });
      } else listed.push(`${title(finding)} · ${pathText(finding.path)}${lines ? `:${lines}` : ''}${detail(finding)}`);
    }
    const { omitted } = content;
    const left = content.left_out + sorted.length - count;
    const body = [
      [reviewMarker(key), '참고용 자동 리뷰예요. 승인·병합 판단이 아니고 안전을 보증하지도 않아요.', `${VERDICT_TEXT[content.verdict]} ${countText(content.counts)}. 본 커밋은 \`${content.head_commit}\`예요.`,
        ...(omitted.binary + omitted.rules ? [`못 본 파일이 있어요: 글이 아닌 파일 ${omitted.binary}개, 규칙 파일 ${omitted.rules}개.`] : []),
        ...(comments.length ? [`지적 ${comments.length}건은 해당 줄에 댓글로 달았어요.`] : [])].join('\n'),
      ...listed,
      ...(left ? [`싣지 못한 지적이 ${left}건 더 있어요.`] : []),
    ].join('\n\n');
    if (body.length <= limits.maxBodyChars) return { body, comments };
  }
  return null;
}

export const pullUrl = ({ repository, number }: Pick<ReviewSummary, 'repository' | 'number'>): string => `https://github.com/${repository}/pull/${number}`;
export const reviewPosted = (summary: ReviewSummary): string => `PR에 리뷰를 달았어요. ${VERDICT_TEXT[summary.verdict]} ${countText(summary.counts)}.\n${pullUrl(summary)}`;
export const REVIEW_TEXT = Object.freeze({
  failed: '리뷰 내용을 확인하다 맞지 않는 곳이 있어 PR에 달지 않았어요. 다시 부탁해 주세요.',
  source: '부탁하신 글을 더는 읽을 수 없어 어느 PR인지 확인하지 못했고, 리뷰를 달지 않았어요. 다시 부탁해 주세요.',
  linkMissing: '부탁하신 글에 PR 링크가 없어 리뷰를 달지 않았어요. PR 링크를 넣어 다시 부탁해 주세요.',
  linkAmbiguous: '부탁하신 글에서 PR 하나를 분명히 읽지 못해 리뷰를 달지 않았어요. PR 링크 하나만 넣고, 링크 바로 뒤에는 다른 숫자나 특수 문자 없이 다시 부탁해 주세요.',
  linkMismatch: '리뷰한 PR이 부탁하신 PR과 달라 리뷰를 달지 않았어요. 다시 부탁해 주세요.',
  repository: '이 저장소에는 리뷰를 달 수 없게 되어 있어요.',
  notPublic: '비공개 저장소의 PR에는 리뷰를 달지 않아요.',
  missing: '그 PR을 찾지 못해 리뷰를 달지 않았어요. 링크를 확인해 주세요.',
  closed: 'PR이 닫혔거나 병합돼서 리뷰를 달지 않았어요.',
  fork: 'fork에서 온 PR에는 리뷰를 달지 않아요.',
  moved: '리뷰하는 사이 PR에 새 커밋이 올라와서 리뷰를 달지 않았어요. 새 커밋으로 다시 부탁해 주세요.',
  secret: '리뷰 글에 밖으로 보이면 안 되는 값이 섞여 있어 PR에 달지 않았어요.',
  limit: '리뷰 글이 정해 둔 길이를 넘어 PR에 달지 않았어요.',
  github: 'GitHub이 받아 주지 않아 리뷰를 달지 못했어요. 저장소 설정을 확인한 뒤 다시 부탁해 주세요.',
  expired: '시간 안에 리뷰를 달지 못했어요. 잠시 뒤 다시 부탁해 주세요.',
  lost: '리뷰 요청의 답을 받지 못했고, PR을 보니 리뷰가 달리지 않았어요. 다시 부탁해 주세요.',
  unresolved: '리뷰가 달렸는지 아직 확인하지 못했어요. PR을 한 번 봐 주세요. 확인되면 알려 드릴게요.',
});
