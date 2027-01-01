// 지식 저장소의 lessons/learned.md를 읽고 짓는 규칙. 대화에서 배운 문장이 한 줄에 하나씩 있고, 줄 끝의 번호로 가른다.
// 읽거나 보내지 않는다. 줄의 꼴은 지식 저장소의 검사(tools/check.py)와 올리브가 저마다 읽으므로 셋이 함께 바꾼다. 표본은 test/fixtures/olive-knowledge-learned/ 다.
import type { LearnedNote } from './front-learn-types.js';
import { localDate } from './zoned-time.js';

export const LEARNED_PATH = 'lessons/learned.md';
// 지식 저장소의 검사가 막는 크기. 새 대화의 첫 읽기는 늘 읽는 글과 색인과 이 파일을 답 하나에 싣는다. 넘긴 PR은 병합하지 못한다.
export const LEARNED_MAX_CHARS = 5_000;
export const FIRST_READ_MAX_CHARS = 10_000;
// 첫 읽기에 이 파일과 함께 실리는 글인가.
export const isFirstRead = (path: string): boolean => path === 'INDEX.md' || (path.startsWith('lessons/always/') && path.endsWith('.md'));
export const charsOf = (text: string): number => [...text].length;

export const LEARNED_TOP = `# 대화에서 배운 것

봇이 아침마다 이 파일에 줄을 더하고 뺍니다. 손으로 고칠 때는 문장만 바꾸고 줄 끝의 번호는 그대로 둡니다.

`;
const KIND: Record<LearnedNote['kind'], string> = { fact: '사실', rule: '운영 규칙', preference: '일하는 방식', cause: '추론한 원인' };
const GRADE: Record<LearnedNote['grade'], string> = { said: '관리자의 말', arranged: '올리브가 정리한 말' };
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const LINE = new RegExp(`^- (?<sentence>.{1,200}) \\((?:${Object.values(KIND).join('|')}), (?:${Object.values(GRADE).join('|')}), (?<day>\\d{4}-\\d{2}-\\d{2})(?:, 고칠 글: [^()\\n]{1,120})?\\) <!-- (?<id>${UUID}) -->$`, 'u');
const NOTE_ID = new RegExp(`^${UUID}$`);
// 주석 표시가 문장에 있으면 두 줄이 한 줄로 붙은 것일 수 있다: 그대로 읽으면 앞 문장의 번호를 잃는다.
const UNFIT = /\p{Cc}|<!--|-->/u;
const onCalendar = (day: string) => { const at = Date.parse(`${day}T00:00:00Z`); return Number.isFinite(at) && new Date(at).toISOString().startsWith(day); };

// text는 저장소에 있는 줄 그대로다. 관리자가 문장을 고쳤을 수 있어 묶음의 문장으로 다시 짓지 않는다.
export interface LearnedLine { id: string; text: string }
function lineFrom(text: string): LearnedLine | null {
  const found = LINE.exec(text)?.groups;
  return found && !UNFIT.test(found.sentence!) && onCalendar(found.day!) ? { id: found.id!, text } : null;
}
// null은 읽지 못한 것이다. 꼴이 어긋난 줄이 하나라도 있으면 통째로 읽지 못한 것으로 본다: 번호를 모르는 줄은 지울 수도, 이미 있는지 가를 수도 없다.
export function parseLearned(text: string): LearnedLine[] | null {
  if (!text.startsWith(LEARNED_TOP)) return null;
  const rows = text.slice(LEARNED_TOP.length).split('\n');
  // 줄바꿈 없이 끝난 파일에 더하면 마지막 줄에 붙는다.
  if (rows.pop() !== '') return null;
  const lines: LearnedLine[] = [];
  for (const row of rows) {
    const line = lineFrom(row);
    if (!line || lines.some(other => other.id === line.id)) return null;
    lines.push(line);
  }
  return lines;
}
const textOf = (lines: readonly LearnedLine[]) => LEARNED_TOP + lines.map(line => `${line.text}\n`).join('');

// 바로잡는 대상이 지식 글의 경로일 때 그 경로. 배운 문장의 번호면 그 줄을 바꿔 끼우므로 적지 않는다.
export const targetPath = (note: Pick<LearnedNote, 'replaces'>): string | null => note.replaces === null || NOTE_ID.test(note.replaces) ? null : note.replaces;
// 날짜는 지식 저장소의 검사와 같은 시간대로 적는다. 정해진 꼴이 되지 않는 문장이면 null이다.
export function learnedLine(note: LearnedNote): LearnedLine | null {
  const path = targetPath(note);
  const line = lineFrom(`- ${note.sentence} (${KIND[note.kind]}, ${GRADE[note.grade]}, ${localDate(note.said_at, 'Asia/Seoul')}${path === null ? '' : `, 고칠 글: ${path}`}) <!-- ${note.note_id} -->`);
  return line?.id === note.note_id ? line : null;
}

// notes는 main에 더한 문장의 번호다(이미 main에 있던 것은 넣지 않는다). full이면 상한에 걸려 싣지 못한 것이 있거나, 이미 올린 문장만으로 상한을 넘었다.
export interface LearnedDraft { text: string; notes: string[]; full: boolean }
// main의 줄에서 erase를 빼고 notes를 더한 새 내용. beside는 첫 읽기에 함께 실리는 글의 글자 수다. null은 꼴이 되지 않는 문장이 있는 것이다.
// posted는 열린 PR에 이미 올린 번호다. 상한을 보지 않고 먼저 싣는다: 빼면 아직 쓰는 문장이 PR에서 사라져, 관리자가 그 PR을 닫아도 그 문장의 거절로 읽지 못한다.
export function draftLearned(main: readonly LearnedLine[], notes: readonly LearnedNote[], erase: readonly string[], beside: number, posted: readonly string[] = []): LearnedDraft | null {
  const held = new Set(main.map(line => line.id));
  const fresh = notes.filter(note => !held.has(note.note_id)).sort((a, b) => a.said_at - b.said_at || (a.note_id < b.note_id ? -1 : 1));
  const build = (some: readonly LearnedNote[]): string | null => {
    let lines = [...main];
    for (const note of some) {
      const line = learnedLine(note);
      if (!line) return null;
      const at = lines.findIndex(old => old.id === note.replaces);
      lines = at < 0 ? [...lines, line] : lines.with(at, line);
    }
    return textOf(lines.filter(line => !erase.includes(line.id)));
  };
  const over = (text: string) => charsOf(text) > LEARNED_MAX_CHARS || charsOf(text) + beside > FIRST_READ_MAX_CHARS;
  let placed = fresh.filter(note => posted.includes(note.note_id));
  let text = build(placed);
  if (text === null) return null;
  let missed = false;
  for (const note of fresh.filter(item => !posted.includes(item.note_id))) {
    // 싣는 차례와 상관없이 줄은 말한 차례로 둔다. 차례가 날마다 바뀌면 내용이 같아도 커밋이 생긴다.
    const next = fresh.filter(item => item === note || placed.includes(item));
    const made = build(next);
    if (made === null) return null;
    // 넘는 문장부터 모두 미룬다. 뒤의 짧은 문장만 먼저 올리면 밀린 문장이 계속 밀린다.
    if (over(made)) { missed = true; break; }
    [placed, text] = [next, made];
  }
  return { text, notes: placed.map(note => note.note_id), full: missed || (placed.length > 0 && over(text)) };
}
