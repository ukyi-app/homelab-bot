import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { LEARNED_ASK_MAX, LEARNED_BUNDLE_FAULTS, LEARNED_MAX_BYTES, LEARNED_NOTES_MAX, readLearnedBundle } from '../src/olive-control.js';
import type { LearnedBundleFault } from '../src/olive-control.js';
import { isKnowledgeFile } from '../src/repository-knowledge.js';

// 배운 문장 묶음의 바이트를 읽는 쪽. 봉투의 표본은 olive-control-v2.test.ts가 재생한다. 문장은 모두 꾸며 낸 것이다.
const idOf = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const MONTH = 2_592_000_000;
const SAID = 1_795_000_000_000;
const noteOf = (n: number, over: Record<string, unknown> = {}) => ({ note_id: idOf(n), input_job_ids: [idOf(0x900 + n)], said_at: SAID + n, expires_at: SAID + n + MONTH, kind: 'rule', grade: 'said', replaces: null,
  sentence: `온실 ${n}번의 창은 낮에만 연다.`, ...over });
const bundleOf = (over: Record<string, unknown> = {}) => ({ v: 1, ledger: '5e'.repeat(32), notes: [noteOf(1), noteOf(2)], erase: [idOf(0x50)], ...over });
const ASKED = [idOf(0x50), idOf(0x51)];
const readText = (text: string, asked: readonly string[] = ASKED) => { const bytes = Buffer.from(text, 'utf8'); return readLearnedBundle(bytes, sha(bytes), asked); };
const read = (value: unknown, asked?: readonly string[]) => readText(JSON.stringify(value), asked);
const sample = (name: string) => (JSON.parse(readFileSync(new URL(`../../test/fixtures/olive-control-v2/accept/${name}.json`, import.meta.url), 'utf8')) as { message: { body: Record<string, unknown> } }).message.body;

test('감독이 지은 표본의 묶음을 그대로 읽는다', () => {
  const ask = sample('learned-fetch').ask as string[];
  for (const [name, notes, erase] of [['learned-chunk', 2, 1], ['learned-chunk-empty', 0, 0]] as const) {
    const { bundle_digest: digest, chunk_b64url: chunk } = sample(name).piece as { bundle_digest: string; chunk_b64url: string };
    const got = readLearnedBundle(Buffer.from(chunk, 'base64url'), digest, ask);
    assert.ok(got.ok, name);
    assert.deepEqual([got.bundle.notes.length, got.bundle.erase.length], [notes, erase], name);
    assert.equal(JSON.stringify(got.bundle), Buffer.from(chunk, 'base64url').toString('utf8'), name);
  }
});

test('가장 큰 묶음이 조각 하나에 들고 읽힌다', () => {
  const wide = (count: number) => '\u{1F33F}'.repeat(count);
  const ask = Array.from({ length: LEARNED_ASK_MAX }, (_, at) => idOf(0x100 + at));
  const notes = Array.from({ length: LEARNED_NOTES_MAX }, (_, at) => noteOf(at + 1, { input_job_ids: [1, 2, 3].map(n => idOf(0x1000 * n + at)), kind: 'preference',
    replaces: `skills/${wide(120 - 'skills/.md'.length)}.md`, sentence: wide(200) }));
  const text = JSON.stringify(bundleOf({ notes, erase: ask }));
  assert.ok(Buffer.byteLength(text) <= LEARNED_MAX_BYTES, String(Buffer.byteLength(text)));
  assert.equal(readText(text, ask).ok, true);
});

test('바로잡을 경로는 지식 글 조회의 대상이고, 그 가운데 120자를 넘거나 괄호와 제어 문자가 있거나 폴더를 벗어나는 표기만 더 버린다', () => {
  const takes = (replaces: string) => read(bundleOf({ notes: [noteOf(1, { replaces })] })).ok;
  const target = (path: string) => isKnowledgeFile({ path, mode: '100644' });
  // 한 줄이라는 조건은 문장의 것이다. 줄을 나누는 글자와 보이지 않는 글자는 제어 문자가 아니라 경로에 올 수 있다.
  const same: [string, boolean][] = [['INDEX.md', true], ['lessons/a.md', true], ['runbooks/a/b/c.md', true], ['skills/.md', true], ['skills/a\u2028b.md', true], ['skills/a\u2029b.md', true], ['lessons/a\u200bb.md', true],
    ['lessons/..a/b...md', true], ['lessons/온실 창.md', true], [`skills/${'a'.repeat(110)}.md`, true],
    ['README.md', false], ['a/INDEX.md', false], ['INDEX.md/a.md', false], ['lessons', false], ['lessons/a.txt', false], ['lessons/a.MD', false], ['Lessons/a.md', false], ['notes/lessons/a.md', false], ['lessons.md', false], ['/lessons/a.md', false], ['', false]];
  for (const [path, ok] of same) assert.deepEqual([takes(path), target(path)], [ok, ok], JSON.stringify(path));
  // Git 트리의 경로에는 빈 칸과 점 칸이 없어 지식 글 조회는 이런 이름을 볼 일이 없다.
  for (const path of ['skills/../README.md', 'lessons/../lessons/a.md', 'lessons/./a.md', 'lessons//a.md', 'lessons/a/../../b.md',
    'runbooks/a(b.md', 'runbooks/a)b.md', 'lessons/a\nb.md', 'lessons/a\tb.md', 'lessons/a\u007fb.md', 'lessons/a\u0085b.md', 'lessons/a\ud800b.md', `skills/${'a'.repeat(111)}.md`]) assert.deepEqual([takes(path), target(path)], [false, true], JSON.stringify(path));
});

test('어긋난 묶음은 통째로 버리고 까닭의 이름만 준다', () => {
  assert.equal(read(bundleOf()).ok, true);
  assert.equal(read(bundleOf({ notes: [noteOf(1, { said_at: SAID, expires_at: SAID + MONTH }), noteOf(2, { said_at: SAID, expires_at: SAID + MONTH })] })).ok, true, '같은 때면 번호의 차례다');
  for (const replaces of [idOf(7), 'INDEX.md', 'runbooks/a/b.md']) assert.equal(read(bundleOf({ notes: [noteOf(1, { replaces })] })).ok, true, replaces);
  const good = JSON.stringify(bundleOf());
  const one = (over: Record<string, unknown>) => bundleOf({ notes: [noteOf(1, over)] });
  const cases: [string, LearnedBundleFault, () => ReturnType<typeof read>][] = [
    ['다른 지문', 'digest', () => readLearnedBundle(Buffer.from(good), 'a'.repeat(64), ASKED)],
    ['JSON이 아님', 'bytes', () => readText(good.slice(0, -1))],
    ['UTF-8이 아님', 'bytes', () => { const bytes = Buffer.concat([Buffer.from(good.slice(0, -1)), Buffer.from([0xff, 0x7d])]); return readLearnedBundle(bytes, sha(bytes), ASKED); }],
    ['BOM', 'bytes', () => readText('\ufeff' + good)],
    ['끝 개행', 'bytes', () => readText(good + '\n')],
    ['겹친 칸', 'bytes', () => readText(good.replace('{"v":1,', '{"v":1,"v":1,'))],
    ['칸의 차례', 'bytes', () => { const { v, ledger, notes, erase } = bundleOf(); return read({ v, ledger, erase, notes }); }],
    ['소수로 쓴 시각', 'bytes', () => readText(good.replace(`"said_at":${SAID + 1}`, `"said_at":${SAID + 1}.0`))],
    ['비정규 이스케이프', 'bytes', () => readText(good.replace('온실', '\\uc628실'))],
    ['모르는 칸', 'shape', () => read({ ...bundleOf(), total: 2 })],
    ['다른 판', 'shape', () => read(bundleOf({ v: 2 }))],
    ['문장 스물하나', 'shape', () => read(bundleOf({ notes: Array.from({ length: LEARNED_NOTES_MAX + 1 }, (_, at) => noteOf(at + 1)) }))],
    ['근거 없음', 'shape', () => read(one({ input_job_ids: [] }))],
    ['근거 넷', 'shape', () => read(one({ input_job_ids: [1, 2, 3, 4].map(idOf) }))],
    ['거듭된 근거', 'shape', () => read(one({ input_job_ids: [idOf(1), idOf(1)] }))],
    ['다른 기한', 'shape', () => read(one({ expires_at: SAID + 2 + MONTH }))],
    ['모르는 종류', 'shape', () => read(one({ kind: 'guess' }))],
    ['정리한 말의 바로잡기', 'shape', () => read(one({ grade: 'arranged', replaces: idOf(7) }))],
    ['대상이 아닌 경로', 'shape', () => read(one({ replaces: 'README.md' }))],
    ['괄호가 든 경로', 'shape', () => read(one({ replaces: 'runbooks/a(b).md' }))],
    ['긴 경로', 'shape', () => read(one({ replaces: `skills/${'a'.repeat(111)}.md` }))],
    ['빈 문장', 'shape', () => read(one({ sentence: '' }))],
    ['긴 문장', 'shape', () => read(one({ sentence: '가'.repeat(201) }))],
    ['두 줄', 'shape', () => read(one({ sentence: '창을\n연다.' }))],
    ['줄 나눔 글자', 'shape', () => read(one({ sentence: '창을\u2028연다.' }))],
    ['짝 없는 서로게이트', 'shape', () => read(one({ sentence: '창을 \ud800 연다.' }))],
    ['erase의 차례', 'shape', () => read(bundleOf({ erase: [...ASKED].reverse() }))],
    ['거듭된 erase', 'shape', () => read(bundleOf({ erase: [ASKED[0], ASKED[0]] }))],
    ['문장의 차례', 'order', () => read(bundleOf({ notes: [noteOf(2), noteOf(1)] }))],
    ['같은 때의 번호 차례', 'order', () => read(bundleOf({ notes: [noteOf(2), noteOf(1, { said_at: SAID + 2, expires_at: SAID + 2 + MONTH })] }))],
    ['거듭된 번호', 'repeated', () => read(bundleOf({ notes: [noteOf(1), noteOf(2, { note_id: idOf(1) })] }))],
    ['문장과 erase의 겹침', 'overlap', () => read(bundleOf({ erase: [idOf(1)] }), [idOf(1)])],
    ['묻지 않은 번호', 'not_asked', () => read(bundleOf({ erase: [idOf(0x52)] }))],
  ];
  for (const [name, fault, run] of cases) assert.deepEqual(run(), { ok: false, fault }, name);
  assert.deepEqual([...new Set(cases.map(([, fault]) => fault))].sort(), [...LEARNED_BUNDLE_FAULTS].sort(), '까닭마다 경우가 있다');
});
