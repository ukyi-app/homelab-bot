// 확인 카드의 글과, 카드에 대한 말의 답. 모두 고정 문구이고 바깥에서 온 값은 저장소, 브랜치, PR 제목, 파일 이름뿐이다.
import { neutralizePublicText } from './change-publication.js';
import { pathProblem } from './change-policy.js';
import { PUBLIC_WITHHELD, freeTextRisk } from './public-check.js';
import type { MarkerPolicy } from './public-check.js';

const TIME = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export const CARD_ANSWERS = Object.freeze({
  approved: '승인했어요. 이제 PR로 올릴게요. 10분 안에 시작하지 못하면 이 승인은 사라져요.',
  declined: '카드를 취소했어요. PR로 올리지 않을게요. 진행 중인 부탁은 그대로예요. 마지막 부탁도 멈추려면 저를 멘션하고 `멈춰`라고 써 주세요.',
  near: '`올려` 또는 `취소`라고만 써 주세요.',
  edited: '고친 글은 받지 않아요. `올려` 또는 `취소`라고 새로 써 주세요.',
  elsewhere: '어느 카드에 하신 말인지 알 수 없어 올리지 않았어요. 올릴 카드에 답장으로 `올려`라고 써 주세요.',
  already: '이미 승인한 카드예요.',
  settled: '이미 끝난 카드예요. 다시 올리려면 새로 부탁해 주세요.',
  expired: '카드가 만료돼서 올리지 않았어요. 다시 부탁하시면 새 카드를 만들게요.',
  changed: '카드를 띄운 뒤에 내용이 바뀌어서 올리지 않았어요. 바뀐 내용은 새 카드로만 올릴 수 있어요.',
  stopped: '올리브를 정지해서 이 카드는 쓸 수 없어요. 정지를 푼 뒤에 다시 부탁해 주세요.',
  withdrawn: '이 변경을 맡긴 부탁이 취소돼서 올리지 않았어요.',
  input_ended: '이 변경을 맡긴 부탁이 이미 끝나서 올리지 않았어요. 다시 부탁해 주세요.',
  lapsed: '승인한 뒤 10분 안에 올리지 못해서 그 승인은 사라졌어요. 다시 부탁해 주세요.',
  deleted: '카드 글이 지워져 있어서 올리지 않았어요. 다시 부탁해 주세요.',
  unverified: '카드를 확인하지 못해서 올리지 않았어요. 잠시 뒤에 다시 써 주세요.',
});

const WHICH_MAX = 10;
export function whichCard(cards: readonly { repository: string; fileCount: number; expiresAt: number }[]): string {
  return [`기다리는 카드가 ${cards.length}개예요. 어느 카드인지 알 수 있게 그 카드에 답장으로 써 주세요.`,
    ...cards.slice(0, WHICH_MAX).map((card, index) => `${index + 1}. \`${card.repository}\` 파일 ${card.fileCount}개, ${TIME.format(card.expiresAt)}까지`)].join('\n');
}

// 카드는 한 글이어야 한다. 나뉘면 뒤쪽에 단 답장이 카드를 가리키지 못한다. 상한들의 합이 발송함의 한 쪽(format.ts)을 넘지 않는지 시험이 본다.
const NAMES = Object.freeze({ count: 10, chars: 450, one: 160 });
// 카드에 실리는 꼴(neutralizePublicText를 거친 뒤)의 길이다. 바꾸기 전 길이로 자르면 `<` 같은 글자가 몇 배로 늘어 상한을 넘는다.
const TITLE_MAX = 150;
const GRAPHEMES = new Intl.Segmenter('ko', { granularity: 'grapheme' });
function shownTitle(line: string): string {
  const whole = neutralizePublicText(line);
  if (whole.length <= TITLE_MAX) return whole;
  const letters = Array.from(GRAPHEMES.segment(line.slice(0, TITLE_MAX + 1)), part => part.segment);
  // 끝의 글자는 slice가 가른 것일 수 있다.
  do letters.pop(); while (neutralizePublicText(letters.join('')).length > TITLE_MAX);
  return `${neutralizePublicText(letters.join(''))}…`;
}
// 이름은 공개 검사를 지난 것만 싣는다. 싣지 못한 것은 수로 알려, 관리자가 다 본 줄 알고 승인하지 않게 한다.
function names(paths: readonly string[], policy: MarkerPolicy): string {
  const safe = paths.filter(path => !pathProblem(path) && !path.includes('`') && path.length <= NAMES.one && freeTextRisk(path, policy) === null);
  const shown: string[] = [];
  let used = 0;
  for (const path of safe) {
    if (shown.length === NAMES.count || used + path.length > NAMES.chars) break;
    shown.push(`\`${path}\``);
    used += path.length;
  }
  const more = safe.length - shown.length;
  const hidden = paths.length - safe.length;
  return [...(shown.length ? [shown.join(', ')] : []), ...(more ? [`그 밖에 ${more}개`] : []), ...(hidden ? [`이름을 보일 수 없는 파일 ${hidden}개`] : [])].join(', ');
}

export interface CardView { repository: string; base: string; title: string; guarded: readonly string[]; others: readonly string[]; expiresAt: number }
// 저장소나 브랜치 이름이 공개 검사에 걸리면 null이다. 무엇을 올리는지 말할 수 없는 카드로 승인을 받지 않는다.
export function renderApprovalCard(view: CardView, policy: MarkerPolicy): string | null {
  if (freeTextRisk(view.repository, policy) || freeTextRisk(view.base, policy)) return null;
  const line = view.title.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').replaceAll('`', "'").trim();
  const title = !line || freeTextRisk(line, policy) ? PUBLIC_WITHHELD : shownTitle(line);
  const total = view.guarded.length + view.others.length;
  return [
    '이 변경은 함부로 바꾸면 안 되는 파일을 건드려요. PR로 올려도 될까요?',
    '',
    `- 올릴 곳: \`${view.repository}\`의 \`${view.base}\` 브랜치`,
    `- 바뀌는 것: ${title} (파일 ${total}개)`,
    `- 확인이 필요한 파일 ${view.guarded.length}개: ${names(view.guarded, policy)}`,
    ...(view.others.length ? [`- 나머지 파일 ${view.others.length}개: ${names(view.others, policy)}`] : []),
    '',
    '승인하면 PR만 올려요. 병합은 직접 하셔야 하고, 병합하면 배포될 수 있어요.',
    '',
    `올리려면 \`올려\`, 그만두려면 \`취소\`라고만 써 주세요. ${TIME.format(view.expiresAt)}까지 받아요. 기다리는 카드가 여럿이면 이 글에 답장으로 써 주세요.`,
  ].join('\n');
}
