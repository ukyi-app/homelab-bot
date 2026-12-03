import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// olive와 같은 비서명 바이트 벡터(B-F05 입력 자료, B-F04 답 글)의 대조. 이 저장소에는 아직 두 바이트를 만드는 코드가 없어 벡터 파일 자체의
// 무결성과 두 저장소가 고정한 값만 본다: 바이트 → 길이·SHA-256, 바이트 → 글자 차례, 그리고 공유 서명 표본이 같은 지문을 싣는지.
// 직렬화기가 생기면 그 코드로 같은 바이트가 나오는지를 여기에 더한다.
const ROOT = fileURLToPath(new URL('../../test/fixtures/olive-control-v2/', import.meta.url));

interface Vector {
  vector: string;
  status: string;
  description: string;
  value: unknown;
  bytes_b64url: string;
  byte_length: number;
  sha256: string;
}

const read = (rel: string): Buffer => readFileSync(ROOT + rel);
const vectorOf = (name: string): Vector => JSON.parse(read('content/' + name).toString('utf8')) as Vector;
const bytesOf = (v: Vector): Buffer => Buffer.from(v.bytes_b64url, 'base64url');
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

// olive 쪽 시험이 고정한 값과 같은 값을 여기에도 숫자·글자로 둔다. 값과 바이트를 함께 바꾸는 편집도 양쪽 중 한쪽에서 걸린다.
// text는 바이트를 UTF-8로 읽은 글 그대로다(이스케이프는 JSON 바이트 안의 글자다).
const PINNED = {
  'b-f05-input-v1.json': {
    vector: 'B-F05', byte_length: 53, sha256: '7b682c2aa6aeaeafe68efcbada04c2249d100f9e98a30c4f4652883eba2ff80c',
    text: String.raw`{"v":1,"request":"둘\n\"셋\"","quoted":["A","가"]}`,
    value: { v: 1, request: '둘\n"셋"', quoted: ['A', '가'] },
  },
  'b-f04-reply-v1.json': {
    vector: 'B-F04', byte_length: 37, sha256: '1a5130123f736fbf77379b0c3599508b10336200b22e75ba9c0cada5cb7e8319',
    text: '{"v":1,"text":"시험 답입니다."}',
    value: { v: 1, text: '시험 답입니다.' },
  },
} as const;

test('비서명 벡터: 칸이 닫혀 있고, 바이트가 정규 base64url이며, 길이·SHA-256이 양쪽이 고정한 값과 같다', () => {
  for (const [name, pin] of Object.entries(PINNED)) {
    const v = vectorOf(name);
    assert.deepEqual(Object.keys(v).sort(), ['byte_length', 'bytes_b64url', 'description', 'sha256', 'status', 'value', 'vector'], name);
    assert.deepEqual([v.vector, v.status, v.byte_length, v.sha256], [pin.vector, 'candidate', pin.byte_length, pin.sha256], name);
    assert.match(v.bytes_b64url, /^[A-Za-z0-9_-]+$/, name);
    const bytes = bytesOf(v);
    assert.equal(bytes.toString('base64url'), v.bytes_b64url, name);
    assert.equal(bytes.length, pin.byte_length, name);
    assert.equal(sha256(bytes), pin.sha256, name);
  }
});

test('비서명 벡터: 바이트는 고정한 글자 차례 그대로이고(BOM·공백·끝 개행 없음), 논리 값과 같다', () => {
  for (const [name, pin] of Object.entries(PINNED)) {
    const v = vectorOf(name);
    const bytes = bytesOf(v);
    assert.equal(bytes.toString('utf8'), pin.text, name);
    assert.deepEqual(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), pin.text, name);
    assert.deepEqual(v.value, pin.value, name);
    assert.deepEqual(JSON.parse(pin.text), pin.value, name);
  }
  // B-F05 요청 안의 줄바꿈은 실제 LF 하나다(CRLF로 바꾸지 않는다).
  assert.equal(PINNED['b-f05-input-v1.json'].value.request.split('\n').length, 2);
  assert.ok(!PINNED['b-f05-input-v1.json'].value.request.includes('\r'));
});

test('비서명 벡터: 한 바이트만 바뀌어도 지문이 달라진다(받는 쪽은 다시 직렬화해 맞추지 않는다)', () => {
  for (const [name, pin] of Object.entries(PINNED)) {
    const bytes = bytesOf(vectorOf(name));
    for (const at of [0, bytes.length >> 1, bytes.length - 1]) {
      const bad = Buffer.from(bytes);
      bad[at] = bad[at]! ^ 0x01;
      assert.notEqual(sha256(bad), pin.sha256, `${name}@${at}`);
    }
  }
});

test('공유 서명 표본이 B-F05 벡터를 따라간다: 제출의 원문 지문 → 묻기의 지문 → 조각 답의 바이트', () => {
  const input = PINNED['b-f05-input-v1.json'];
  const body = (rel: string) => (JSON.parse(read(rel).toString('utf8')) as { message: { body: Record<string, unknown> } }).message.body;
  const submit = body('accept/input-submit.json') as { job_id: string; source_ref: { ref: string; digest: string } };
  assert.equal(submit.source_ref.digest, input.sha256);
  const fetch = body('accept/source-fetch.json');
  assert.deepEqual(fetch, { input_job_id: submit.job_id, source_ref: submit.source_ref.ref, source_digest: input.sha256, offset: 0 });
  const chunk = body('accept/source-chunk.json') as { piece: { state: string; total: number; chunk_b64url: string } };
  assert.equal(chunk.piece.state, 'chunk');
  assert.equal(chunk.piece.total, input.byte_length);
  assert.equal(chunk.piece.chunk_b64url, vectorOf('b-f05-input-v1.json').bytes_b64url);
  assert.equal(Buffer.from(chunk.piece.chunk_b64url, 'base64url').toString('utf8'), input.text);
});
