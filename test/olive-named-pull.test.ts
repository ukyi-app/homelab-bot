import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { withoutMention } from '../src/front-intake.js';
import { readNamedPull } from '../src/olive-named-pull.js';
import type { NamedPull } from '../src/olive-named-pull.js';

// 올리브에서 이 파일을 고치면 봇도 함께 고쳐야 한다. 차례는 test/fixtures/olive-named-pull/SOURCE.md에 있다.
const ROOT = new URL('../../', import.meta.url);
const SAMPLES = 'test/fixtures/olive-named-pull/samples.json';

test('올리브의 PR 읽기와 표본 사본은 SOURCE.md의 SHA-256과 같다', () => {
  const source = readFileSync(new URL('test/fixtures/olive-named-pull/SOURCE.md', ROOT), 'utf8');
  const listed = [...source.matchAll(/^([0-9a-f]{64}) {2}(\S+)$/gm)].map(match => [match[2], match[1]]);
  assert.deepEqual(listed, ['src/olive-named-pull.ts', SAMPLES].map(path => [path, createHash('sha256').update(readFileSync(new URL(path, ROOT))).digest('hex')]));
});

test('봇의 PR 읽기가 올리브와 함께 쓰는 표본마다 같은 답을 낸다', () => {
  const samples = JSON.parse(readFileSync(new URL(SAMPLES, ROOT), 'utf8')) as { said: string; read: NamedPull }[];
  assert.ok(samples.length > 0);
  for (const { said, read } of samples) assert.deepEqual(readNamedPull(said), read, JSON.stringify(said));
});

test('번호 사이의 봇 멘션을 지운 말은 되묻고, 맨 앞이나 이름 앞의 멘션은 읽는 PR을 바꾸지 않는다', () => {
  for (const said of ['example-org/example-app#12', 'https://github.com/example-org/example-app/pull/12']) {
    for (const mention of ['<@42>', '<@!42>', '<@42><@!42>']) {
      assert.deepEqual(readNamedPull(withoutMention(`${said}${mention}3번 파일만 봐 줘`, '42')), { state: 'unclear' });
      for (const before of [`${mention} `, `PR${mention}`, `## \u{1f50d} 리뷰 요청\nPR${mention}`]) {
        assert.deepEqual(readNamedPull(withoutMention(`${before}${said} 리뷰해 줘`, '42')), { state: 'one', pull: { owner: 'example-org', repo: 'example-app', number: 12 } }, before);
      }
    }
  }
});
