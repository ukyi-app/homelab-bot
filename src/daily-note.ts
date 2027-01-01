import { PAGE_SIZE, bounded } from './format.js';
import type { LearnPullProblem, LearnedReading } from './front-learn-types.js';
import type { Policy } from './policy.js';
import { freeTextRisk } from './public-check.js';
import { daysBetween, hourMinute, monthDay } from './zoned-time.js';

// 하루 한 번 오는 글의 꼴. 재료를 받아 글을 만들기만 하고 읽거나 저장하지 않는다. 모델을 부르지 않는다.
// 줄을 더할 때는 NotePart를 만드는 함수를 하나 더하고, 부르는 곳(briefing.ts)의 배열에서 그 줄의 차례에 넣는다.
export interface NotePart {
  review: number;       // 관리자가 봐 줄 PR의 수
  check: number;        // 관리자가 확인해 줄 것의 수
  unread: number;       // 읽지 못해 정상인지 말할 수 없는 것의 수
  more?: boolean;       // 참이면 review보다 더 있을 수 있다
  told: boolean;        // 거짓이면 이 줄만으로는 글을 보내지 않는다
  text: string | null;  // null이면 줄을 싣지 않는다
  inputs?: string[];    // 이 줄에 실은 문장의 근거가 된 말의 작업 ID. 보내기 전에 거둔 말이면 글을 막는다
}
const EMPTY: NotePart = Object.freeze({ review: 0, check: 0, unread: 0, told: false, text: null });

export const BRIEFING_TEXT = Object.freeze({
  nothingToDo: '**오늘은 하실 일이 없어요.**',
  todo: (counts: string) => `**${counts} 있어요.**`,
  todoWithUnread: (counts: string, unread: number) => `**${counts} 있어요. 확인하지 못한 것도 ${unread}개 있어요.**`,
  onlyUnread: (unread: number) => `**확인된 할 일은 없지만, 확인하지 못한 것이 ${unread}개 있어요.**`,
  rememberedUnread: '병합을 기다리는 PR은 확인하지 못했어요.',
  learnedUnread: '배운 문장의 PR은 확인하지 못했어요.',
  learnedWaiting: '병합을 기다리는 PR이 있어요.',
  learnedWithheld: (count: number) => `개인 정보로 보여 올리지 않은 문장이 ${count}개 있어요.`,
  pullsUnread: (repositories: string) => `${repositories} 저장소의 PR은 확인하지 못했어요.`,
  alertsUnread: '밤사이 경보는 확인하지 못했어요.',
  otherAlerts: (count: number, ringing: number) => ringing
    ? `이 글이 설명하지 못하는 경보가 ${count}개 있었어요. 아직 울리는 ${ringing}개는 Telegram에서 확인해 주세요.`
    : `이 글이 설명하지 못하는 경보가 ${count}개 있었고 모두 풀렸어요.`,
  accountsUnread: '계정 상태는 확인하지 못했어요.',
  accountPicked: '계정은 수동 선택 중이에요. `homelab olive account list --apply` 로 볼 수 있어요.',
  tokenExpiring: '만료가 30일 안인 구독 토큰이 있어요. 새 토큰으로 바꿔 주세요.',
  tokenUnknown: '구독 토큰의 만료는 확인하지 못했어요.',
  lastRead: (at: string) => `마지막으로 읽은 때는 ${at}이에요.`,
  missed: (dates: string) => `${dates} 글은 보내지 못했어요.`,
  previousBlocked: (date: string) => `${date} 글은 전해 드리지 못했어요.`,
  previousUnknown: (date: string) => `${date} 글이 전해졌는지 확인하지 못했어요.`,
  previousPending: (date: string) => `${date} 글은 아직 전해지기를 기다리고 있어요.`,
  late: (due: string, written: string) => `이 글은 ${due}에 보낼 예정이었는데 ${written}에 썼어요.`,
  // 공개 검사에 걸리면 글 대신 싣는 고정 문구. 걸린 글은 한 글자도 싣지 않는다.
  withheld: '밖에 보이면 안 되는 내용이 섞여 있어 오늘 글은 싣지 않았어요. 상태는 `homelab` CLI에서 확인해 주세요.',
});

// 받침이 있으면 앞의 조사, 없으면 뒤의 조사. 한글로 끝나는 낱말에만 쓴다.
const particle = (word: string, closed: string, open: string) => word + ((word.charCodeAt(word.length - 1) - 0xac00) % 28 ? closed : open);
const topic = (word: string) => particle(word, '은', '는');
const both = (words: readonly string[]) => words.length === 2 ? `${particle(words[0]!, '과', '와')} ${words[1]}` : words.join(', ');
// 하나면 이어 쓰고 여럿이면 줄마다 하나씩 쓴다. 넘치는 것은 수로만 적는다. 글이 길면 dailyNote가 shown을 줄인다.
const SHOWN = 5;
function listed(title: string, summary: (count: number) => string, items: readonly string[], tail: readonly string[], shown: number): string {
  if (items.length < 2) return `→ ${title}: ${[...items, ...tail].join(' ')}`;
  return [`→ ${title}: ${summary(items.length)}`, ...items.slice(0, shown).map(item => `- ${item}`),
    ...(shown && items.length > shown ? [`- 그 밖에 ${items.length - shown}개`] : []), ...tail].join('\n');
}

// 관리자가 쓴 글이나 제목이 꾸밈과 링크로 읽히지 않게 푼다.
const unmarked = (text: string) => text.replace(/[\\*_~`|<>[\]]/g, mark => `\\${mark}`).replace(/:\/\//g, ':// ');
// 저장소의 이름은 KNOWLEDGE_REPOSITORY와 같아야 한다(test/daily-note.test.ts). 이 파일은 글만 만들어 GitHub을 부르는 모듈을 가져오지 않는다.
const learnedPull = (number: number) => `https://github.com/ukyi-app/olive-knowledge/pull/${number}`;
const LEARN_PROBLEM: Record<LearnPullProblem, string> = {
  ledger_changed: '올리브의 기록이 새것으로 바뀌어 열린 PR은 그대로 두었어요. 쓸 문장이 있으면 병합하고, 없으면 닫아 주세요.',
  edited_by_hand: 'PR이나 배운 글을 직접 고치신 것이 있어 새 문장을 더하지 않았어요. 병합하거나 닫아 주시면 새로 시작해요.',
  file_missing: '지식 저장소에 lessons/learned.md 파일이 없어 올리지 못했어요.',
  file_full: '배운 글이 가득 차 다 올리지 못했어요. 글을 나누거나 줄여 주세요.',
  failed: '배운 문장을 PR로 올리지 못했어요. 내일 아침에 다시 해요.',
};
// 대화에서 배워 오늘 PR에 더한 문장. undefined는 스위치가 꺼진 것이고 null은 읽지 못한 것이다.
// 새로 더한 것도 문제도 없이 병합만 기다리는 날에는 이 줄만으로 글을 보내지 않는다.
export function learnedPart(reading: LearnedReading | null | undefined, shown = SHOWN): NotePart {
  if (reading === null) return { ...EMPTY, unread: 1, text: `→ 배운 것: ${BRIEFING_TEXT.learnedUnread}` };
  if (!reading) return EMPTY;
  const { sentences, pull, problem, withheld } = reading;
  const visible = sentences.slice(0, shown);
  const total = sentences.length + reading.hidden;
  const notices = [...(problem ? [LEARN_PROBLEM[problem]] : []), ...(withheld ? [BRIEFING_TEXT.learnedWithheld(withheld)] : [])];
  const link = pull === null ? [] : [learnedPull(pull)];
  const waiting = total || problem || pull === null ? [] : [BRIEFING_TEXT.learnedWaiting];
  const text = total ? [visible.length ? '→ 🌱 이런 걸 새로 배웠어요. 병합하면 계속 기억해요.' : `→ 🌱 새로 배운 것이 ${total}개 있어요. 병합하면 계속 기억해요.`,
    ...visible.map(item => `- ${unmarked(item.text)}${item.arranged ? ' (제가 정리한 말)' : ''}`),
    ...(visible.length && total > visible.length ? [`- 그 밖에 ${total - visible.length}개`] : []), ...notices, ...link].join('\n')
    : notices.length || waiting.length ? `→ 배운 것: ${[...waiting, ...notices, ...link].join(' ')}` : null;
  return { ...EMPTY, review: pull === null ? 0 : 1, told: total > 0 || problem !== null, text, inputs: visible.flatMap(item => item.inputs) };
}

// "기억해 둬"로 올려 병합을 기다리는 PR. closesAt이 지나면 봇이 닫는다.
export interface RememberedPull { number: number; openedAt: number; closesAt: number }
// more면 목록이 가득 차 여기 없는 것이 더 있을 수 있다. 그때는 수를 "이상"으로만 말한다.
export interface RememberedReading { pulls: RememberedPull[]; more: boolean }
// 닫힐 날이 이만큼 안이면 알린다. 그 시간대의 달력 날짜로 센다.
const CLOSING_DAYS = 7;
// 숫자를 한글로 읽은 끝소리에 받침이 없는 것: 이, 사, 오, 구.
const numbered = (pull: number) => `#${pull}${/[2459]$/.test(String(pull)) ? '는' : '은'}`;
// undefined는 스위치가 꺼져 원본이 없는 것이라 줄이 없고, null은 읽지 못한 것이다.
// 병합은 급하지 않아 날마다 재촉하지 않는다: 이 줄뿐인 날에는 since(어제의 글 시각)부터 새로 생겼거나 곧 닫힐 때만 글을 보낸다. 읽지 못한 것만으로도 보내지 않는다.
export function rememberedPart(reading: RememberedReading | null | undefined, since: number, now: number, zone: string, shown = SHOWN): NotePart {
  if (reading === null) return { ...EMPTY, unread: 1, text: `→ 배운 것: ${BRIEFING_TEXT.rememberedUnread}` };
  if (!reading?.pulls.length) return EMPTY;
  const { more } = reading;
  const amount = (count: number) => `${count}개${more ? ' 이상' : ''}`;
  const open = [...reading.pulls].sort((a, b) => a.openedAt - b.openedAt || a.number - b.number);
  const listing = [...open.slice(0, shown).map(pull => `#${pull.number}`), ...(open.length > shown ? [`그 밖에 ${amount(open.length - shown)}`] : [])];
  const daysLeft = (pull: RememberedPull) => daysBetween(now, pull.closesAt, zone);
  const [first, ...others] = open.filter(pull => daysLeft(pull) <= CLOSING_DAYS);
  const closing = first && `${numbered(first.number)} ${daysLeft(first) < 1 ? '곧' : `${daysLeft(first)}일 뒤`}${others.length ? `, 그 밖의 ${amount(others.length)}도 ${CLOSING_DAYS}일 안에` : ''} 닫혀요.`;
  // 만든 시각은 초까지만 온다. 어제의 글 시각과 같은 초에 생긴 것은 어제 글이 못 봤을 수 있어 새것으로 센다.
  return { review: open.length, more, check: 0, unread: 0, told: first !== undefined || open.some(pull => pull.openedAt >= since),
    text: `→ 배운 것: 병합을 기다리는 PR ${amount(open.length)}${shown ? `(${listing.join(', ')})` : ''}. 병합하시면 기억해요.${closing ? ` ${closing}` : ''}` };
}

// bounded는 이모지를 반으로 가를 수 있고, 남은 반쪽은 PostgreSQL의 jsonb가 받지 않아 글 전체가 저장되지 않는다.
export const clip = (value: string, budget: number): string => bounded(value, budget).replace(/\p{Cs}/gu, '');
export interface OpenPull { number: number; title: string; openedAt: number }
export interface PullReading { repository: string; pulls: OpenPull[] | null }
// 제목은 저장소에 PR을 올린 누구나 쓸 수 있는 글이다. 공개 검사에 걸리면 싣지 않는다.
function pullTitle(title: string, policy: Policy): string {
  const plain = title.replace(/[\p{C}\s]+/gu, ' ').trim();
  if (!plain || freeTextRisk(plain, policy) !== null) return '';
  return `(${unmarked(clip(plain, 80))})`;
}
export function pullPart(readings: readonly PullReading[], policy: Policy, now: number, zone: string, shown = SHOWN): NotePart {
  const unread = readings.filter(reading => !reading.pulls).map(reading => reading.repository);
  const open = readings.flatMap(({ repository, pulls }) => (pulls ?? []).map(pull => ({ repository, ...pull })))
    .sort((a, b) => a.openedAt - b.openedAt);
  if (!open.length && !unread.length) return EMPTY;
  const since = (openedAt: number) => { const days = daysBetween(openedAt, now, zone); return days < 1 ? '오늘' : days === 1 ? '어제' : `${days}일 전`; };
  const items = open.map(pull => `${pull.repository} #${pull.number}${pullTitle(pull.title, policy)}, ${since(pull.openedAt)}부터 열려 있어요.`);
  return { review: open.length, check: 0, unread: unread.length, told: true,
    text: listed('기다리는 PR', count => `${count}개가 열려 있어요.`, items, unread.length ? [BRIEFING_TEXT.pullsUnread(unread.join(', '))] : [], shown) };
}

// since가 null이면 살펴본 시간보다 먼저 울리기 시작했고, until이 null이면 아직 울린다.
export interface NightAlert { label: string; since: number | null; until: number | null }
export interface NightAlerts { named: NightAlert[]; others: { count: number; ringing: number } }
export function alertPart(night: NightAlerts | null, zone: string, shown = SHOWN): NotePart {
  if (!night) return { ...EMPTY, unread: 1, told: true, text: `→ 밤사이: ${BRIEFING_TEXT.alertsUnread}` };
  const { others } = night;
  if (!night.named.length && !others.count) return EMPTY;
  const order = (alert: NightAlert) => alert.until === null ? 0 : 1;
  const named = [...night.named].sort((a, b) => order(a) - order(b) || (a.since ?? 0) - (b.since ?? 0));
  const items = named.map(({ label, since, until }) => {
    const from = since === null ? null : hourMinute(since, zone), to = until === null ? null : hourMinute(until, zone);
    if (from === null) return to === null ? `${label} 경보가 밤새 울리고 있어요.` : `밤새 울리던 ${label} 경보가 ${to}에 풀렸어요.`;
    if (to === null) return `${from}에 ${label} 경보가 울렸고 아직 풀리지 않았어요.`;
    return from === to ? `${from}에 ${label} 경보가 잠깐 울렸다가 풀렸어요.` : `${from}에 ${label} 경보가 울렸고 ${to}에 풀렸어요.`;
  });
  return { review: 0, check: named.filter(alert => alert.until === null).length + others.ringing, unread: 0, told: true,
    text: listed('밤사이', count => `경보가 ${count}개 있었어요.`, items, others.count ? [BRIEFING_TEXT.otherAlerts(others.count, others.ringing)] : [], shown) };
}

// unsure는 읽었지만 정상인지 가를 수 없는 것, unread는 읽지 못한 것이다. alsoUnsure는 문제와 함께 가를 수 없는 것도 있다는 뜻이다.
// note는 글이 나갈 때만 덧붙인다.
export interface Checked {
  label: string; state: 'ok' | 'problem' | 'unsure' | 'unread'; text: string; alsoUnsure?: boolean | undefined; note?: string | undefined; lastReadAt: number | null;
}
export function checkedPart(checked: readonly Checked[], zone: string): NotePart {
  const of = (state: Checked['state']) => checked.filter(item => item.state === state);
  const problems = of('problem'), unsure = of('unsure'), unread = of('unread');
  const fine = [...new Set(of('ok').map(item => item.label))].filter(label => !checked.some(item => item.label === label && item.state !== 'ok'));
  const sentences = [
    ...[...problems, ...unsure].map(item => item.text),
    ...unread.map(item => `${topic(item.label)} 확인하지 못했어요.${item.lastReadAt === null ? ''
      : ` ${BRIEFING_TEXT.lastRead(`${monthDay(item.lastReadAt, zone)} ${hourMinute(item.lastReadAt, zone)}`)}`}`),
    ...(fine.length ? [`${topic(both(fine))} 정상이에요.`] : []),
    ...checked.flatMap(item => item.note ? [item.note] : []),
  ];
  const unknown = unsure.length + unread.length + problems.filter(item => item.alsoUnsure).length;
  return { review: 0, check: problems.length, unread: unknown, told: problems.length + unknown > 0,
    text: sentences.length ? `→ 살펴본 것: ${sentences.join(' ')}` : null };
}

// expiring은 30일 안에 만료되거나 이미 만료된 구독 토큰이 있다는 뜻이고, unknown은 만료를 모르는 토큰이 있다는 뜻이다. 둘은 함께 참일 수 있다.
export interface AccountNote { picked: boolean; expiring: boolean; unknown: boolean }
// 이 재료는 잠긴 계정을 보지 않는다. 그래서 모두 거짓이어도 정상이라고 적지 않고 줄을 뺀다.
export function accountPart(note: AccountNote | null): NotePart {
  if (!note) return { ...EMPTY, unread: 1, told: true, text: `→ 계정: ${BRIEFING_TEXT.accountsUnread}` };
  const { picked, expiring, unknown } = note;
  const sentences = [...(picked ? [BRIEFING_TEXT.accountPicked] : []), ...(expiring ? [BRIEFING_TEXT.tokenExpiring] : []), ...(unknown ? [BRIEFING_TEXT.tokenUnknown] : [])];
  if (!sentences.length) return EMPTY;
  // 수동 선택은 관리자가 일부러 한 것이라 할 일로 세지 않지만, 잊지 않게 그것만으로도 글을 보낸다.
  return { review: 0, check: expiring ? 1 : 0, unread: unknown ? 1 : 0, told: true, text: `→ 계정: ${sentences.join(' ')}` };
}

// 글이 오지 않은 날은 "전할 것이 없던 날"과 "보내지 못한 날"이 똑같이 보인다. 그래서 보내지 못한 날은 다음 글에 알린다.
export function deliveryPart(failures: readonly string[], late: string | null): NotePart {
  const sentences = [...failures, ...(late ? [late] : [])];
  return { ...EMPTY, told: failures.length > 0, text: sentences.length ? `→ 글 배달: ${sentences.join(' ')}` : null };
}

// null이면 전할 것이 없는 날이라 보내지 않는다. 글은 메시지 한 통이다: 넘치면 목록에 적는 수부터 줄이고, 수와 확인하지 못한 것과 배달 안내는 남긴다.
export function dailyNote(partsOf: (shown: number) => readonly NotePart[]): string | null {
  for (let shown = SHOWN; ; shown--) {
    const note = assemble(partsOf(shown));
    if (note === null || note.length <= PAGE_SIZE || shown === 0) return note;
  }
}
// 첫 줄은 관리자가 할 일의 수다.
function assemble(parts: readonly NotePart[]): string | null {
  if (!parts.some(part => part.told)) return null;
  const sum = (key: 'review' | 'check' | 'unread') => parts.reduce((total, part) => total + part[key], 0);
  const review = sum('review'), check = sum('check'), unread = sum('unread');
  const counts = [...(review ? [`봐 주실 PR이 ${review}개${parts.some(part => part.more) ? ' 이상' : ''}`] : []), ...(check ? [`확인해 주실 것이 ${check}개`] : [])].join(', ');
  const head = counts ? unread ? BRIEFING_TEXT.todoWithUnread(counts, unread) : BRIEFING_TEXT.todo(counts)
    : unread ? BRIEFING_TEXT.onlyUnread(unread) : BRIEFING_TEXT.nothingToDo;
  return [head, ...parts.flatMap(part => part.text === null ? [] : [part.text])].join('\n\n');
}
