import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { LearnedNote } from '../src/front-learn-types.js';
import { FIRST_READ_MAX_CHARS, LEARNED_MAX_CHARS, LEARNED_TOP, draftLearned, learnedLine, parseLearned } from '../src/learned-file.js';

// 지식 저장소의 tools/learned_sample.txt와 바이트까지 같은 사본. 그 저장소의 검사와 올리브도 같은 표본을 읽는다.
const SAMPLE = readFileSync('test/fixtures/olive-knowledge-learned/learned_sample.txt', 'utf8');
const A = '3f2b8c1e-5a47-4c0d-9b1e-7d2a6f4e8c90';
const B = 'a1c4e7f0-2b3d-4e5f-8a9b-0c1d2e3f4a5b';
const DAY = 86_400_000;
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const note = (extra: Partial<LearnedNote> = {}): LearnedNote => {
  const said_at = extra.said_at ?? Date.UTC(2027, 0, 1, 3);
  return { note_id: id(1), input_job_ids: [id(901)], said_at, expires_at: said_at + 30 * DAY, kind: 'rule', grade: 'said', replaces: null, sentence: '시험 문장이다.', ...extra };
};
const first = note({ note_id: A, sentence: '크론잡은 5분 늦게 시작해도 정상이다.' });
const second = note({ note_id: B, said_at: Date.UTC(2027, 0, 2, 3), sentence: '온실 알림은 습도가 90%를 넘을 때만 알린다.', replaces: 'runbooks/greenhouse.md' });
const lines = (text: string) => text.slice(LEARNED_TOP.length).split('\n').slice(0, -1);
const draft = (main: string, notes: LearnedNote[], erase: string[] = [], beside = 0) => draftLearned(parseLearned(main)!, notes, erase, beside)!;

test('표본: 지식 저장소의 것과 바이트까지 같고, 번호 둘을 읽고, 같은 문장 둘로 같은 바이트를 짓는다', () => {
  assert.deepEqual([Buffer.byteLength(SAMPLE), createHash('sha256').update(SAMPLE).digest('hex')], [511, '53ae8f82a3861734c7b1078b43e891eca6e77b25fbe76611da5271a6297e8819']);
  assert.deepEqual(parseLearned(SAMPLE)!.map(line => line.id), [A, B]);
  // 받은 차례와 상관없이 처음 말한 차례로 적는다.
  assert.deepEqual(draft(LEARNED_TOP, [second, first]), { text: SAMPLE, notes: [A, B], full: false });
});

test('읽기: 꼴이 어긋난 줄이 하나라도 있으면 통째로 읽지 못한 것이다', () => {
  assert.deepEqual(parseLearned(LEARNED_TOP), []);
  const good = lines(SAMPLE)[0]!;
  const swap = (from: string, to: string) => LEARNED_TOP + good.replace(from, () => to) + '\n';
  assert.equal(parseLearned(swap('5분', '6분'))!.length, 1);
  const bad: [string, string][] = [
    ['머리가 다름', SAMPLE.replace('아침마다', '저녁마다')], ['빈 글', ''], ['끝에 줄바꿈이 없음', SAMPLE.slice(0, -1)], ['빈 줄', SAMPLE + '\n'], ['보통 줄', SAMPLE + '- 손으로 적은 줄\n'],
    ['번호가 거듭됨', SAMPLE + good + '\n'], ['모르는 종류', swap('운영 규칙', '규칙')], ['모르는 등급', swap('관리자의 말', '누군가의 말')], ['달력에 없는 날', swap('2027-01-01', '2027-02-30')],
    ['번호가 대문자', swap(A, A.toUpperCase())], ['201자', swap('크론잡은 5분 늦게 시작해도 정상이다.', '가'.repeat(201))], ['CRLF', swap(' -->', ' -->\r')], ['탭', swap('5분', '\t')], ['U+2028', swap('5분', '\u2028')],
    ['두 줄이 붙음', LEARNED_TOP + good + good.replace(A, B) + '\n'], ['괄호가 든 경로', swap('2027-01-01', '2027-01-01, 고칠 글: a(b).md')],
  ];
  for (const [name, text] of bad) assert.equal(parseLearned(text), null, name);
  assert.equal(parseLearned(swap('크론잡은 5분 늦게 시작해도 정상이다.', '😀'.repeat(200)))!.length, 1, '글자는 코드 포인트로 센다');
});

test('줄: 종류와 등급의 말, 한국 날짜, 고칠 글은 경로일 때만 적는다', () => {
  const at = Date.UTC(2026, 11, 31, 15);
  const shown = (extra: Partial<LearnedNote>) => learnedLine(note({ said_at: at, ...extra }))!.text;
  const end = ' <!-- ' + id(1) + ' -->';
  assert.equal(shown({ kind: 'fact' }), '- 시험 문장이다. (사실, 관리자의 말, 2027-01-01)' + end);
  assert.equal(shown({ kind: 'preference', grade: 'arranged', said_at: at - 1 }), '- 시험 문장이다. (일하는 방식, 올리브가 정리한 말, 2026-12-31)' + end);
  assert.equal(shown({ kind: 'cause', replaces: id(7) }), '- 시험 문장이다. (추론한 원인, 관리자의 말, 2027-01-01)' + end);
  for (const sentence of ['', '두\n줄', '주석 <!-- x', '가'.repeat(201)]) assert.equal(learnedLine(note({ sentence })), null, sentence.slice(0, 9));
});

test('새 내용: 지울 줄을 빼고, 바로잡는 줄은 그 자리에서 바꾸고, 나머지는 끝에 더한다. 이미 있는 번호와 모르는 번호는 그대로 둔다', () => {
  const lineB = lines(SAMPLE)[1]!;
  const fix = note({ note_id: id(5), replaces: A, sentence: '크론잡은 10분 늦어도 정상이다.' });
  const late = note({ note_id: id(3), said_at: Date.UTC(2027, 0, 5), sentence: '나중 문장이다.' });
  const early = note({ note_id: id(4), said_at: Date.UTC(2027, 0, 4), sentence: '먼저 문장이다.' });
  assert.deepEqual(draft(SAMPLE, []), { text: SAMPLE, notes: [], full: false });
  assert.deepEqual(draft(SAMPLE, [late, early, fix]), { text: LEARNED_TOP + [learnedLine(fix)!.text, lineB, learnedLine(early)!.text, learnedLine(late)!.text, ''].join('\n'), notes: [id(5), id(4), id(3)], full: false });
  // 관리자가 손본 문장이 든 줄도 번호가 같으면 그대로다.
  assert.deepEqual(draft(SAMPLE, [note({ note_id: A, sentence: '묶음의 옛 문장' })]), { text: SAMPLE, notes: [], full: false });
  assert.deepEqual(draft(SAMPLE, [], [A, id(99)]), { text: LEARNED_TOP + lineB + '\n', notes: [], full: false });
  assert.equal(draft(SAMPLE, [fix], [A]).text, LEARNED_TOP + learnedLine(fix)!.text + '\n' + lineB + '\n');
  // 바로잡을 줄이 main에 없으면 끝에 더한다.
  assert.deepEqual(lines(draft(LEARNED_TOP + lineB + '\n', [fix]).text), [lineB, learnedLine(fix)!.text]);
  assert.equal(draftLearned([], [note({ sentence: '' })], [], 0), null);
});

test('상한: 파일과 첫 읽기의 합을 꼭 채우면 싣고, 한 글자라도 넘는 문장부터 모두 미룬다', () => {
  const some = Array.from({ length: 30 }, (_, n) => note({ note_id: id(n + 1), said_at: Date.UTC(2027, 0, 1) + n, sentence: '가'.repeat(200) }));
  const made = draft(LEARNED_TOP, [...some, note({ note_id: id(50), said_at: Date.UTC(2027, 0, 9), sentence: '짧다' })]);
  const size = [...made.text].length;
  assert.equal(made.full, true);
  assert.ok(size <= LEARNED_MAX_CHARS && size + [...learnedLine(some[made.notes.length]!)!.text].length + 1 > LEARNED_MAX_CHARS);
  assert.deepEqual(made.notes, some.slice(0, made.notes.length).map(item => item.note_id), '뒤의 짧은 문장도 먼저 싣지 않는다');
  const one = [...draft(LEARNED_TOP, [some[0]!]).text].length;
  assert.deepEqual([draft(LEARNED_TOP, [some[0]!], [], FIRST_READ_MAX_CHARS - one).full, draft(LEARNED_TOP, [some[0]!], [], FIRST_READ_MAX_CHARS - one + 1).full], [false, true]);
  // 가득 찬 파일에서도 지우기는 된다.
  assert.deepEqual(draft(made.text, [], [id(1)], FIRST_READ_MAX_CHARS).notes, []);
  assert.ok([...draft(made.text, [], [id(1)], FIRST_READ_MAX_CHARS).text].length < size);
});

test('이미 올린 문장은 상한과 상관없이 먼저 싣고, 줄은 말한 차례로 둔다. 먼저 말했어도 새 문장은 남은 자리에만 싣는다', () => {
  const [older, posted] = [1, 2].map(n => note({ note_id: id(n), said_at: Date.UTC(2027, 0, n), sentence: '지어낸 문장 ' + n }));
  const textOf = (...some: LearnedNote[]) => LEARNED_TOP + some.map(item => learnedLine(item)!.text + '\n').join('');
  const made = (beside: number) => draftLearned([], [older!, posted!], [], beside, [id(2)]);
  const room = (text: string) => FIRST_READ_MAX_CHARS - [...text].length;
  const [one, both] = [textOf(posted!), textOf(older!, posted!)];
  assert.deepEqual(made(room(both)), { text: both, notes: [id(1), id(2)], full: false });
  for (const beside of [room(both) + 1, room(one), room(one) + 1]) assert.deepEqual(made(beside), { text: one, notes: [id(2)], full: true });
  // 새 문장이 없어도 올린 것만으로 넘으면 알린다.
  const alone = (beside: number) => draftLearned([], [posted!], [], beside, [id(2)])!.full;
  assert.deepEqual([alone(room(one)), alone(room(one) + 1)], [false, true]);
});
