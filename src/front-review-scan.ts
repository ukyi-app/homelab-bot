// PR 리뷰 게시(front-review.ts)에만 덧대는 공개 전 검사. 함께 쓰는 검사가 통과시킨 글을 화면에 보이는 모양으로 한 번 더 본다.
// 평범한 글도 막을 수 있는 넓은 규칙이다. 리뷰에서는 그 값이 "달지 못했다"는 한 줄이지만 답 글에서는 답 전체를 잃으므로 다른 게시에 걸지 않는다.
// 올리브가 베껴 쓰는 것은 함께 쓰는 검사(scanPublicText)뿐이라 이 규칙을 바꿔도 올리브의 사본과 표본은 그대로다.
import type { PublicScan } from './outbound.js';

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
// 문자열 연결은 따옴표 하나로(머리글의 꾸밈에는 따옴표가 없어 이름만 적은 글을 잇지 않는다), 줄 끝과 들여쓰기는 줄바꿈 하나로 줄인다. 앞뒤 글자의 경계가 남아 꾸민 꼴이 이 글에서 시작점을 찾는다.
const tidyJoints = (text: string) => text.replace(/["'`]\s*\+\s*["'`]/g, '"').split('\n').map(line => line.trim()).join('\n');

// base는 함께 쓰는 검사다. base가 막는 글은 그 사유 그대로 막고, 통과한 글만 더 본다. 그래서 여기의 규칙이 base보다 덜 막는 글이 있어도 새지 않는다.
export function frontReviewScan(base: PublicScan): PublicScan {
  return (texts, parts) => {
    const found = base(texts, parts);
    if (found !== null) return found;
    // 칸을 그냥 붙인 글과 줄바꿈으로 이은 글을 모두 본다. 값이 시작하는 경계가 두 글에서 다르다.
    const lists = parts ? [parts.values, ...parts.fields] : [texts];
    const whole = [...texts, ...lists.flatMap(list => [list.join(''), list.join('\n')])];
    // 문자 참조와 링크를 풀어도 그대로인 글은 base가 이미 봤다(줄바꿈은 base가 지우고 본다). 긴 글에 같은 검사를 되풀이하면 그동안 봇이 멈춘다.
    const seen = new Set(whole.map(stripInvisible));
    for (const shape of new Set(whole.flatMap(readings))) {
      if (DECORATED_SECRETS.some(pattern => pattern.test(tidyJoints(shape)))) return 'secret_detected';
      const reason = seen.has(shape) ? null : base([shape]);
      if (reason !== null) return reason;
    }
    return null;
  };
}
