import { test } from 'node:test';
import assert from 'node:assert/strict';
import { frontReviewScan } from '../src/front-review-scan.js';
import { reviewPublicScan } from '../src/review.js';
import type { ReviewPolicy } from '../src/review.js';

// PR 리뷰 게시에만 덧대는 검사. 값은 모두 합성이다. 게시까지 이어지는 길은 front-review.test.ts가 본다.
const TOKEN = `ghs_${'A1b2C3d4'.repeat(4)}`;
const base = reviewPublicScan({ internalMarkers: ['fixture-corp-host'] } as ReviewPolicy, []);
const strict = frontReviewScan(base);
const scan = (text: string) => strict([text], { values: [text], fields: [[text]] });

test('리뷰 게시의 덧댄 검사: 글 꾸밈, 줄바꿈, 문자 참조, 링크로 쪼갠 값을 막는다', () => {
  const values = [TOKEN, `github_pat_${'x1'.repeat(15)}`, `sk-${'y2'.repeat(15)}`, ['fixture-node', 'fixture-tail', 'ts', 'net'].join('.'), [100, 72, 13, 24].join('.')];
  for (const value of values) for (const at of [2, 3, 5, 8, value.length - 1]) for (const [open, close] of [['', ''], ['_', '_'], ['__', '__'], ['*', '*'], ['~~', '~~'], ['`', '`'], ['" + "', ''], ['\n', ''], ['[', '](//x)'], ['&#42;', '&ast;']] as const) {
    for (const before of ['', '값 ', 'key ', '_', 'x_', '(']) for (const after of ['', ' 이다', '_', '.', ' end']) {
      // 밑줄은 토큰과 호스트의 글자라 값의 가운데가 아니라 바깥에만 두른다.
      const text = before + (open.startsWith('_') ? `${open}${value}${close}` : `${value.slice(0, at)}${open}${value.slice(at)}${close}`) + after;
      assert.equal(scan(text), 'secret_detected', JSON.stringify([open, before, after, at, value.slice(0, 3)]));
    }
  }
  for (const text of ['"refresh_token": 1', "{'refresh_token' : 1}", '-----BEGIN RSA PRIVATE KEY-----', '-----BEGIN **PRIVATE** KEY-----', '"_refresh_token_": 1']) assert.equal(scan(text), 'secret_detected', text);
  // 숫자가 없는 값도 한 줄 안의 꾸밈과 문자열 연결로는 숨지 못한다. 이름_ 뒤에 붙은 값은 숫자가 있으면 막는다.
  const letters = `sk-${'abcdefghij'.repeat(3)}`;
  for (const text of [`값 _${letters}_`, `key ${letters.slice(0, 9)}**${letters.slice(9)}**`, `key "${letters.slice(0, 9)}" + "${letters.slice(9)}"`, `key ${letters.slice(0, 15)}\n  ${letters.slice(15)}`, `backup_${values[2]}`, `backup_${TOKEN}`]) assert.equal(scan(text), 'secret_detected', text.slice(0, 12));
  // 표식도 화면에 보이는 모양으로 본다.
  assert.equal(scan('fixture&#45;corp&#45;host'), 'internal_marker');
});

test('리뷰 게시의 덧댄 검사: 칸 사이에 줄을 바꿔 이은 값도 막는다', () => {
  // 앞 칸의 글자에 그냥 붙이면 값이 시작하는 경계가 사라진다.
  const list = ['abc', TOKEN.slice(0, 12), TOKEN.slice(12)];
  assert.equal(base(list, { values: list, fields: [list] }), null);
  assert.equal(strict(list, { values: list, fields: [list] }), 'secret_detected');
});

test('리뷰 게시의 덧댄 검사: 함께 쓰는 검사가 막은 글은 그 사유 그대로 막고, 통과시킨 평범한 글은 통과한다', () => {
  // 함께 쓰는 검사만 아는 사유. 덧댄 규칙이 모르는 글도 바닥이 막아야 한다.
  assert.equal(frontReviewScan(texts => texts.includes('바닥만 아는 글') ? 'floor' : null)(['바닥만 아는 글']), 'floor');
  for (const text of ['disk-usage-of-the-longest-volume', '**task-queue-handler-implementation**', '`ghp_` 로 시작한다', 'refresh_token 칸', 'foo.ts 와 .net', '100.72 는 비율', '[문서](docs/a.md) 를 *본다*',
    // 값의 앞머리와 닮은 이름 뒤에 옵션, 목록, 다른 이름이 오는 글.
    'ssh -i ~/.ssh/id_ed25519_sk -o StrictHostKeyChecking=yes example.org', 'ssh -i ~/.ssh/id_ecdsa_sk -p 2222 -o ServerAliveInterval=30 node1',
    '-rw------- 1 u u 411 id_ed25519_sk\n-rw-r--r-- 1 u u 120 id_ed25519_sk.pub', '~/.ssh/id_ed25519_sk\n--------------------\n2026-12-27', 'id_ed25519_sk-homelab-backup-server',
    '["ru-RU","sk-SK","sl-SI","sv-SE","th-TH","tr-TR","uk-UA"]', 'ru-RU sk-SK sl-SI sv-SE th-TH tr-TR uk-UA', 'ru-RU\nsk-SK\nsl-SI\nsv-SE\nth-TH\ntr-TR\nuk-UA', 'numpy\nsk-learn\nscikit-learn-intelex',
    'GitHub prefixes ghp_, gho_, ghs_, ghu_, ghr_, github_pat_', 'env: vault_github_pat_for_homelab_bot_repository', 'index.ts, .NET runtime', 'values are 10, 0.70.1.2 and 0.71',
    '{"has_refresh_token": true}']) assert.equal(scan(text), null, text);
});
