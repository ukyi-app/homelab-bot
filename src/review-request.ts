import type { Store } from './store.js';

// 말로 하는 PR 리뷰 요청(COLLEAGUE_SPEC §4.10, DECISIONS "동료 봇 전환" 18). 제안 동작 표(proposals.ts)와 리뷰 접수(review.ts
// ReviewRequests)가 함께 쓰는 값과 포트만 둔다. review.ts를 값으로 불러오지 않는다(proposals → review → runtime → proposals 순환).

// 리뷰 요청을 받는 GitHub 조직. 이 조직 밖 저장소는 GitHub에 묻지 않고 거절한다.
export const REVIEW_REQUEST_ORGANIZATION = 'ukyi-app';

export interface PullReference { owner: string; repo: string; number: number }
const NAME = '[A-Za-z0-9_.-]{1,100}';
const NUMBER = '[1-9][0-9]{0,9}';
// 링크(github.com/<소유자>/<저장소>/pull/<번호>)와 짧은 꼴(<소유자>/<저장소>#<번호>, 소유자를 빼면 조직 저장소)을 찾는다.
const LINK = new RegExp(String.raw`github\.com/(${NAME})/(${NAME})/pull/(${NUMBER})(?![0-9])`, 'gi');
const SHORT = new RegExp(String.raw`(?<![A-Za-z0-9_./#-])(?:(${NAME})/)?(${NAME})#(${NUMBER})(?![0-9])`, 'g');
// 경로 조립에서 위로 올라가지 않게 "."·".." 이름은 받지 않는다(review.ts REPO_NAME과 같은 규칙).
const named = (value: string) => value !== '.' && value !== '..';
function collect(text: string): PullReference[] {
  const found: PullReference[] = [];
  for (const match of text.matchAll(LINK)) found.push({ owner: match[1]!, repo: match[2]!, number: Number(match[3]) });
  for (const match of text.matchAll(SHORT)) found.push({ owner: match[1] ?? REVIEW_REQUEST_ORGANIZATION, repo: match[2]!, number: Number(match[3]) });
  return found.filter(ref => named(ref.owner) && named(ref.repo));
}
// owner 원문에 적힌 PR들. 링크와 짧은 꼴을 모두 본다.
export const pullReferences = (text: string): PullReference[] => collect(text);
// 모델이 고른 대상 하나. 링크, <소유자>/<저장소>#<번호>, <소유자>/<저장소>/pull/<번호>를 받는다. 그 밖의 꼴이나 둘 이상이면 없다.
export function pullTarget(target: string): PullReference | undefined {
  const value = target.trim();
  const slashed = /^([^/\s]+)\/([^/\s]+)\/pull\/([1-9][0-9]{0,9})$/.exec(value);
  const found = slashed ? collect(`github.com/${value}`) : collect(value);
  return found.length === 1 ? found[0] : undefined;
}
// GitHub 저장소 이름은 대소문자를 가리지 않는다.
export const samePull = (left: PullReference, right: PullReference) => left.number === right.number
  && left.owner.toLowerCase() === right.owner.toLowerCase() && left.repo.toLowerCase() === right.repo.toLowerCase();

// ---- 올리브의 리뷰를 달 PR ----
// 관리자의 말에서 PR 하나를 읽는다. 감독도 같은 규칙을 따로 구현해 같은 말을 읽으므로 그쪽 코드를 가져오거나 위의 읽기와 합치지 않는다.
// 막을 글자를 나열하지 않고 받을 꼴만 정한다. 다른 PR에 다는 것보다 한 번 더 묻는 쪽이 낫다.
export type AskedPull = { state: 'one'; pull: PullReference } | { state: 'none' } | { state: 'unclear' };
// 표기는 둘뿐이다: 링크 https://github.com/<소유자>/<저장소>/pull/<번호>와 짧은 꼴 <소유자>/<저장소>#<번호>. 앞에는 정한 글자만 온다.
// 함정: "_"는 앞에 올 수 있는 글자이면서 이름의 글자다. 앞 글자로 두면 "１a_o/r#1"의 가운데부터 읽으므로 표기의 머리로 함께 읽는다.
const NOTATION = new RegExp('(?<=^|[\\t\\n\\r 가-힣(\\[<"\'`*,:;])_*(?:'
  + `https://[Gg][Ii][Tt][Hh][Uu][Bb]\\.[Cc][Oo][Mm]/(${NAME})/(${NAME})/pull/(${NUMBER})|([A-Za-z0-9][A-Za-z0-9_.-]{0,99})/(${NAME})#(${NUMBER}))(?![A-Za-z0-9])`, 'g');
// 글자(ASCII 영문자나 한글 음절)나 글의 끝이 나올 때까지 ASCII 공백류와 부호만 있다. 숫자, 특수 공백, 보이지 않는 글자, 이모지가 끼면 맞지 않는다.
const PLAIN_UNTIL_LETTER = /[\t\n\r -/:-@[-`{-~]*(?:[A-Za-z가-힣]|$)/y;
const plainFrom = (text: string, at: number): boolean => { PLAIN_UNTIL_LETTER.lastIndex = at; return PLAIN_UNTIL_LETTER.test(text); };
// 번호가 올 자리. 표기로 읽지 못한 것이 하나라도 있으면 그 자리만 빼지 않고 말 전체를 되묻는다.
const NUMBER_PLACE = /#|[\\/]pull[\\/]/gi;
// 앞에 이것이 있으면 앞에서 시작한 다른 주소의 안이다.
const INSIDE_ADDRESS = /[/=]|\w\.\w/;
const LINK_TAIL = /^(?:\/(?:files|commits|checks)(?![\w-])|[?#])/;
// 링크 바로 뒤의 "-"와 이어지는 경로는 다른 주소다. 끝의 "/" 하나는 같은 주소다.
const OTHER_PATH = /^(?:-|\/(?![\t\n\r 가-힣]|$))/;
// 해석기가 다른 경로로 바꿔 읽는 글자와 구간.
const REWRITTEN = /[\\%]|(?<!:)\/\/|\/\.{1,2}(?=[/?#]|$)/;
const wordAt = (text: string, at: number): string => /^[^\t\n\r ]*/.exec(text.slice(at))![0];

function linkStands(text: string, start: number, end: number, { owner, repo, number }: PullReference): boolean {
  const tail = text.slice(end);
  const suffixed = LINK_TAIL.test(tail);
  if (!suffixed && (OTHER_PATH.test(tail) || !plainFrom(text, end))) return false;
  const word = wordAt(text, start);
  const link = word.split(/[가-힣]/)[0]!;
  if (!/^[!-~]*$/.test(link) || REWRITTEN.test(word) || (suffixed && !plainFrom(text, start + link.length))) return false;
  let url: URL;
  try { url = new URL(word); } catch { return false; }
  const [, readOwner, readRepo, pull, readNumber] = url.pathname.split('/');
  return url.protocol === 'https:' && url.host === 'github.com' && !url.username && !url.password
    && readOwner === owner && readRepo === repo && pull === 'pull' && /^[0-9]+/.exec(readNumber ?? '')?.[0] === String(number);
}

export function askedPull(text: string): AskedPull {
  const unclear: AskedPull = { state: 'unclear' };
  const read = new Set<number>();
  let pull: PullReference | undefined;
  let last = 0;
  for (const match of text.matchAll(NOTATION)) {
    const linked = match[1] !== undefined;
    const digits = (match[3] ?? match[6])!;
    const found = { owner: (match[1] ?? match[4])!, repo: (match[2] ?? match[5])!, number: Number(digits) };
    const end = match.index + match[0].length;
    const before = text.slice(last, match.index).split(/[\t\n\r ]/).at(-1)!;
    if (!named(found.owner) || !named(found.repo) || INSIDE_ADDRESS.test(before)) return unclear;
    if (!(linked ? linkStands(text, match.index + match[0].indexOf('https'), end, found) : plainFrom(text, end))) return unclear;
    if (pull && !samePull(pull, found)) return unclear;
    pull ??= found;
    read.add(end - digits.length);
    last = end;
  }
  for (const place of text.matchAll(NUMBER_PLACE)) {
    const at = place.index + place[0].length;
    if (read.has(at)) continue;
    if (!plainFrom(text, at) || (place[0] !== '#' && /[^!-/:-~가-힣]/.test(wordAt(text, at)))) return unclear;
  }
  return pull ? { state: 'one', pull } : { state: 'none' };
}

export type ReviewRequestRefusal = 'outside_organization' | 'write_blocked' | 'not_installed' | 'not_public' | 'not_found' | 'fork' | 'author' | 'closed' | 'unavailable';
export type ReviewRequestResult =
  | { outcome: 'started' | 'already'; repository: string; pr: number }
  | { outcome: 'refused'; reason: ReviewRequestRefusal };
// key: 요청 하나의 ID(대화 job). 리뷰 입력 이벤트의 delivery_id(`discord:<key>`)가 되어 출처가 Discord 요청임을 남긴다.
export interface ReviewRequestPort {
  request(input: { repository: string; pr: number; key: string }): Promise<ReviewRequestResult>;
}
// 리뷰 경로를 조립한 게시 서버만 묶는다(github-review-io.ts). 묶이지 않았으면 리뷰 요청 제안은 "연결 안 됨"으로 버린다.
const bound = new WeakMap<Store, ReviewRequestPort>();
export function bindReviewRequests(store: Store, port: ReviewRequestPort): void { bound.set(store, port); }
export const reviewRequestsOf = (store: Store): ReviewRequestPort | undefined => bound.get(store);

const pullLink = (repository: string, pr: number) => `https://github.com/${repository}/pull/${pr}`;
// 리뷰 요청 답(동료 말투 고정 문구). 결과 알림은 지금처럼 알림 채널의 리뷰 요약이다.
export const REVIEW_REQUEST_TEXT = Object.freeze({
  started: (repository: string, pr: number) => `리뷰 시작했어요. ${pullLink(repository, pr)}`,
  already: (repository: string, pr: number) => `이 PR은 지금 커밋으로 이미 리뷰했거나 리뷰하고 있어요. ${pullLink(repository, pr)}`,
  notInText: '말한 내용에서 그 PR 링크를 찾지 못해서 리뷰를 시작하지 않았어요. PR 링크를 같이 보내 주세요.',
  refused: Object.freeze({
    outside_organization: `${REVIEW_REQUEST_ORGANIZATION} 조직 저장소의 PR만 리뷰할 수 있어요.`,
    write_blocked: '그 저장소에는 봇이 글을 남기지 않아서 리뷰할 수 없어요.',
    not_installed: '그 저장소에는 리뷰 App이 설치돼 있지 않아서 리뷰할 수 없어요.',
    not_public: '비공개 저장소의 PR은 아직 리뷰할 수 없어요.',
    not_found: '그 PR을 찾지 못했어요. 링크를 다시 확인해 주세요.',
    fork: 'fork에서 온 PR은 리뷰하지 않아요.',
    author: 'PR 작성자가 리뷰 조건(조직 멤버·협업자나 허용된 봇)에 맞지 않아서 리뷰하지 않아요.',
    closed: '닫혔거나 병합된 PR이라 리뷰하지 않아요.',
    unavailable: '지금은 리뷰를 시작할 수 없어요. 잠시 뒤 다시 말해 주세요.',
  } satisfies Record<ReviewRequestRefusal, string>),
});
