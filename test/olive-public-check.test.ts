import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freeTextRisk } from '../src/public-check.js';

// 올리브는 이 봇이 버릴 글을 보내기 전에 scanPublicText의 사본으로 알아본다. 두 저장소가 같은 표본(test/fixtures/olive-public-check/SOURCE.md)으로
// 각자의 판정을 bot 칸과 대조한다. 판정 시험이 실패하면 사본이 봇과 갈라진 것이다. 고치는 차례는 SOURCE.md에 있다.
const ROOT = fileURLToPath(new URL('../../test/fixtures/olive-public-check/', import.meta.url));

interface Sample {
  name: string;
  text: string | string[];
  bot: 'secret_detected' | 'metadata_sensitive' | null;
}

const bytes = readFileSync(join(ROOT, 'samples.json'));
const samples = (JSON.parse(bytes.toString('utf8')) as Sample[]).map(({ name, text, bot }) => ({ name, text: [text].flat().join(''), bot }));

test('올리브 공개 검사 표본 사본은 SOURCE.md의 커밋·SHA-256과 같다(막힘 92, 통과 43)', () => {
  const source = readFileSync(join(ROOT, 'SOURCE.md'), 'utf8');
  assert.match(source, /`6aa3b76de7d3c02734bf8c13d5ea396f9a39e3aa`/);
  const listed = [...source.matchAll(/^([0-9a-f]{64}) {2}(\S+)$/gm)].map((m) => [m[2], m[1]]);
  assert.deepEqual(listed, [['samples.json', createHash('sha256').update(bytes).digest('hex')]]);
  assert.deepEqual([samples.filter((s) => s.bot !== null).length, samples.filter((s) => s.bot === null).length], [92, 43]);
});

test('봇의 공개 검사 판정이 올리브와 함께 쓰는 표본마다 bot 칸과 같다', () => {
  // 답 글 발송기가 글 전체에 거는 검사(freeTextRisk)를 그대로 부른다. 내부 표식은 올리브가 모르는 봇의 정책이라 빈 정책으로 본다.
  const judged = samples.map(({ name, text }) => ({ name, bot: freeTextRisk(text, {}) }));
  assert.deepEqual(judged, samples.map(({ name, bot }) => ({ name, bot })));
});
