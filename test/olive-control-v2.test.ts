import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterHandshake, canonicalJson, digestOf, KNOWLEDGE_UNAVAILABLE_REASONS, verify } from '../src/olive-control.js';
import type { AwaitedRequest, Generations, HandshakeState, Party, VerifyContext, VerifyOutcome } from '../src/olive-control.js';

// olive-control/v2 표본 재생. olive 저장소의 표본 사본(test/fixtures/olive-control-v2/SOURCE.md)을 받는 쪽 문맥 그대로
// 검증하고 expect와 맞춘다. node --test는 시험이 0개인 파일도 통과시키므로 재생한 수를 정확한 수로 단언한다(201개 전부, 남김 0).
const ROOT = fileURLToPath(new URL('../../test/fixtures/olive-control-v2/', import.meta.url));
// 재생기가 읽는 폴더는 서명 표본 둘뿐이다. content/의 비서명 바이트 벡터는 봉투가 아니라서 여기 넣으면 꼴 검사·재생 수가 깨진다.
const SIGNED_DIRS = ['accept', 'reject'] as const;
const UNSIGNED_DIR = 'content';

interface Fixture {
  fixture: string;
  name: string;
  expect: { ok: true; handshake_after: HandshakeState | null } | { ok: false; reason: string };
  keys: Record<string, string>;
  context: {
    now: number;
    expected_recipient: Party;
    own_policy_revision: string;
    handshake: HandshakeState;
    intake_open: boolean;
    generations: Generations;
    awaiting: Record<string, AwaitedRequest>;
    spent_nonces: { sender: Party; nonce: string }[];
  };
  message: { header: Record<string, unknown>; signature: string; body: unknown };
  signing_input: string;
}

interface Loaded {
  rel: string;
  bytes: Buffer;
  fx: Fixture;
}

const loaded: Loaded[] = SIGNED_DIRS.flatMap((kind) =>
  readdirSync(join(ROOT, kind)).filter((name) => name.endsWith('.json')).sort().map((name) => {
    const rel = `${kind}/${name}`;
    const bytes = readFileSync(join(ROOT, rel));
    return { rel, bytes, fx: JSON.parse(bytes.toString('utf8')) as Fixture };
  }));

const other = (party: Party): Party => (party === 'front-door' ? 'supervisor' : 'front-door');

function replay(fx: Fixture): { outcome: VerifyOutcome; consumed: number } {
  const keys = new Map<string, KeyObject>(Object.entries(fx.keys).map(([party, x]) =>
    [party, createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' })]));
  const spent = new Set(fx.context.spent_nonces.map((spentNonce) => `${spentNonce.sender} ${spentNonce.nonce}`));
  let consumed = 0;
  const ctx: VerifyContext = {
    now: fx.context.now,
    expectedRecipient: fx.context.expected_recipient,
    publicKeyFor: (sender) => keys.get(sender),
    handshake: fx.context.handshake,
    intakeOpen: fx.context.intake_open,
    generations: fx.context.generations,
    awaiting: (requestId) => (Object.hasOwn(fx.context.awaiting, requestId) ? fx.context.awaiting[requestId] : undefined),
    nonces: {
      consume(sender, nonce) {
        consumed++;
        const key = `${sender} ${nonce}`;
        if (spent.has(key)) return false;
        spent.add(key);
        return true;
      },
    },
  };
  return { outcome: verify(structuredClone(fx.message), ctx), consumed };
}

// 공통부·정지 묶음의 동작. job_lookup·job_status는 다른 묶음의 작업도 가리킬 수 있다.
const F1_ACTIONS = new Set(['handshake', 'handshake_reply', 'job_lookup', 'job_status', 'stop_record_lookup', 'stop_record',
  'stop_prepare', 'stop_commit', 'release_prepare', 'release_commit']);
const STOP_EFFECTS = new Set(['stop_prepare', 'stop_commit', 'release_prepare', 'release_commit']);
// 본문 해석 단계와 그 뒤의 사유.
const AFTER_BODY_PARSE = new Set(['body_malformed', 'unknown_field', 'reply_mismatch', 'replayed']);
// 입력·이벤트·출력·후보 내용·관측·입력 원문·저장소 기준 묶음의 해석기가 판정을 정하는 표본: 그 묶음의 동작이거나 그 효과의 확정 결과를 실은 job_status이고,
// 기대가 통과이거나 본문 해석 뒤의 사유다. 세대 칸 단계(해석 전)의 body_malformed 하나는 공통 검사가 정한다.
const GENERATION_FIELD_STAGE = new Set(['reject/input-cancel-with-stop-generation.json']);
function needsBundleParsers({ rel, fx }: Loaded): boolean {
  const action = String(fx.message.header.action);
  const body = fx.message.body as { action?: string; status?: { state?: string } };
  const late = fx.expect.ok || AFTER_BODY_PARSE.has(fx.expect.reason);
  const bundleAction = !F1_ACTIONS.has(action)
    || (action === 'job_status' && body.status?.state === 'confirmed' && !STOP_EFFECTS.has(String(body.action)));
  return late && bundleAction && !GENERATION_FIELD_STAGE.has(rel);
}

const results = loaded.map((item) => ({ ...item, ...replay(item.fx) }));
const bundled = results.filter(needsBundleParsers);
const accepts = (list: typeof results) => list.filter((result) => result.fx.expect.ok).length;
const matches = (result: (typeof results)[number]): boolean => {
  const { fx, outcome } = result;
  return fx.expect.ok ? outcome.ok : !outcome.ok && outcome.reason === fx.expect.reason;
};

const SOURCE_MD = readFileSync(join(ROOT, 'SOURCE.md'), 'utf8');
const sha256Of = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const listedIn = (re: RegExp) => new Map([...SOURCE_MD.matchAll(re)].map((m) => [m[2]!, m[1]!]));
const signedListed = listedIn(/^([0-9a-f]{64}) {2}((?:accept|reject)\/[a-z0-9-]+\.json)$/gm);
const unsignedListed = listedIn(/^([0-9a-f]{64}) {2}(content\/[a-z0-9-]+\.json)$/gm);

test('서명 표본 사본은 SOURCE.md의 목록·SHA-256과 같다(통과 95, 거절 208)', () => {
  assert.match(SOURCE_MD, /`0e6b48fb573d57d5e5c9b1910a8e84ff356f0167`/);
  assert.equal(signedListed.size, 303);
  assert.deepEqual([...signedListed.keys()].sort(), loaded.map((item) => item.rel).sort());
  for (const item of loaded) assert.equal(sha256Of(item.bytes), signedListed.get(item.rel), item.rel);
  assert.equal(loaded.filter((item) => item.rel.startsWith('accept/')).length, 95);
  assert.equal(loaded.filter((item) => item.rel.startsWith('reject/')).length, 208);
});

test('비서명 바이트 벡터 2개는 따로 세고 재생기에 들어가지 않는다: 폴더의 모든 파일이 두 목록 중 하나에만 있다', () => {
  const unsigned = readdirSync(join(ROOT, UNSIGNED_DIR)).sort().map((name) => `${UNSIGNED_DIR}/${name}`);
  assert.deepEqual(unsigned, ['content/b-f04-reply-v1.json', 'content/b-f05-input-v1.json']);
  assert.deepEqual([...unsignedListed.keys()].sort(), unsigned);
  for (const rel of unsigned) assert.equal(sha256Of(readFileSync(join(ROOT, rel))), unsignedListed.get(rel), rel);
  for (const { rel } of loaded) assert.ok(!rel.startsWith(`${UNSIGNED_DIR}/`), rel);
  const everyFile = readdirSync(ROOT, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)))
    .sort();
  assert.deepEqual(everyFile, ['SOURCE.md', ...signedListed.keys(), ...unsignedListed.keys()].sort());
  assert.equal(new Set([...signedListed.keys(), ...unsignedListed.keys()]).size, 305);
});

test('표본의 꼴: 후보 표시(status 칸)가 없고, 이름이 파일 이름과 같고, 받는 쪽은 상대 키 하나만 믿는다', () => {
  for (const { rel, fx } of loaded) {
    assert.equal(fx.fixture, 'olive-control/v2', rel);
    assert.equal(Object.hasOwn(fx, 'status'), false, rel);
    assert.equal(`${fx.name}.json`, rel);
    assert.deepEqual(Object.keys(fx.keys), [other(fx.context.expected_recipient)], rel);
  }
});

test('독립 정규화가 표본 303개의 서명 입력과 본문 digest를 같은 바이트로 만든다', () => {
  const digestDiffers: string[] = [];
  for (const { rel, fx } of loaded) {
    assert.equal(canonicalJson(fx.message.header), fx.signing_input, rel);
    if (digestOf(fx.message.body) !== fx.message.header.body_digest) digestDiffers.push(rel);
  }
  // 서명 뒤 본문을 바꾼 표본 하나만 digest가 다르다.
  assert.deepEqual(digestDiffers, ['reject/body-changed-after-signing.json']);
});

test('재생 수: 303개 전부가 expect와 같다(통과 95, 거절 208), 남김 0', () => {
  assert.equal(results.length, 303);
  const mismatched = results.filter((result) => !matches(result)).map((result) => result.rel);
  assert.deepEqual(mismatched, []);
  assert.equal(results.filter((result) => result.outcome.ok).length, 95);
  assert.equal(results.filter((result) => !result.outcome.ok).length, 208);
  // 결과는 통과나 거절 사유 둘뿐이다(해석기 없는 동작의 "받지 않음" 갈래가 없다).
  for (const { rel, outcome } of results) assert.ok(outcome.ok || Object.keys(outcome).join() === 'ok,reason', rel);
});

test('입력·이벤트·출력·후보 내용·관측·입력 원문·저장소 기준·PR 고정·지식 글·배운 문장 묶음의 해석기가 정하는 표본 185개(통과 74, 거절 111), 공통 검사가 정하는 118개(통과 21)', () => {
  assert.equal(bundled.length, 185);
  assert.equal(accepts(bundled), 74);
  const reasons: Record<string, number> = {};
  for (const { fx } of bundled) if (!fx.expect.ok) reasons[fx.expect.reason] = (reasons[fx.expect.reason] ?? 0) + 1;
  assert.deepEqual(reasons, { body_malformed: 62, unknown_field: 28, reply_mismatch: 21 });
  for (const result of bundled) assert.ok(matches(result), result.rel);
  assert.equal(results.length - bundled.length, 118);
  assert.equal(accepts(results) - accepts(bundled), 21);
});

test('입력 원문 묶음 표본 30개(통과 8, 거절 22): 방향·연결은 공통 검사, 나머지 25개는 두 새 행의 해석기·대조가 정한다', () => {
  const source = results.filter(({ fx }) => fx.message.header.action === 'source_fetch' || fx.message.header.action === 'source_chunk');
  assert.equal(source.length, 30);
  assert.equal(accepts(source), 8);
  const reasons: Record<string, number> = {};
  for (const { fx } of source) if (!fx.expect.ok) reasons[fx.expect.reason] = (reasons[fx.expect.reason] ?? 0) + 1;
  assert.deepEqual(reasons, {
    wrong_direction: 2, handshake_required: 1, policy_mismatch: 2, unknown_field: 5, body_malformed: 7, reply_mismatch: 5,
  });
  assert.equal(source.filter(needsBundleParsers).length, 25);
  for (const result of source) assert.ok(matches(result), result.rel);
});

test('저장소 기준 묶음 표본 21개(통과 5, 거절 16): 방향·연결·금지 이름은 공통 검사, 나머지 15개는 두 행의 해석기·대조가 정한다', () => {
  const base = results.filter(({ fx }) => fx.message.header.action === 'base_lookup' || fx.message.header.action === 'base_reply');
  assert.equal(base.length, 21);
  assert.equal(accepts(base), 5);
  const reasons: Record<string, number> = {};
  for (const { fx } of base) if (!fx.expect.ok) reasons[fx.expect.reason] = (reasons[fx.expect.reason] ?? 0) + 1;
  assert.deepEqual(reasons, {
    wrong_direction: 2, handshake_required: 1, policy_mismatch: 2, forbidden_field: 1, unknown_field: 3, body_malformed: 5, reply_mismatch: 2,
  });
  assert.equal(base.filter(needsBundleParsers).length, 15);
  for (const result of base) assert.ok(matches(result), result.rel);
});

test('PR 고정 묶음 표본 28개(통과 10, 거절 18): 방향·연결·금지 이름은 공통 검사, 나머지 22개는 두 행의 해석기·대조가 정한다', () => {
  const pull = results.filter(({ fx }) => fx.message.header.action === 'pull_lookup' || fx.message.header.action === 'pull_reply');
  assert.equal(pull.length, 28);
  assert.equal(accepts(pull), 10);
  const reasons: Record<string, number> = {};
  for (const { fx } of pull) if (!fx.expect.ok) reasons[fx.expect.reason] = (reasons[fx.expect.reason] ?? 0) + 1;
  assert.deepEqual(reasons, {
    wrong_direction: 2, handshake_required: 1, policy_mismatch: 2, forbidden_field: 1, unknown_field: 4, body_malformed: 5, reply_mismatch: 3,
  });
  assert.equal(pull.filter(needsBundleParsers).length, 22);
  for (const result of pull) assert.ok(matches(result), result.rel);
});

test('지식 글 묶음 표본 33개(통과 9, 거절 24): 방향·연결·금지 이름은 공통 검사, 나머지 27개는 두 행의 해석기·대조가 정한다. 까닭마다 통과 표본이 하나다', () => {
  const knowledge = results.filter(({ fx }) => fx.message.header.action === 'knowledge_fetch' || fx.message.header.action === 'knowledge_chunk');
  assert.equal(knowledge.length, 33);
  assert.equal(accepts(knowledge), 9);
  const reasons: Record<string, number> = {};
  for (const { fx } of knowledge) if (!fx.expect.ok) reasons[fx.expect.reason] = (reasons[fx.expect.reason] ?? 0) + 1;
  assert.deepEqual(reasons, {
    wrong_direction: 2, handshake_required: 1, policy_mismatch: 2, forbidden_field: 1, unknown_field: 4, body_malformed: 10, reply_mismatch: 4,
  });
  assert.equal(knowledge.filter(needsBundleParsers).length, 27);
  for (const result of knowledge) assert.ok(matches(result), result.rel);
  // 봇이나 olive가 까닭을 혼자 더하거나 빼면 여기서 갈라진다.
  const sampled = knowledge.filter(({ fx }) => fx.expect.ok).map(({ fx }) => (fx.message.body as { piece?: { reason?: string } }).piece?.reason).filter((reason) => reason !== undefined);
  assert.deepEqual(sampled.sort(), [...KNOWLEDGE_UNAVAILABLE_REASONS].sort());
});

test('배운 문장 묶음 표본 20개(통과 5, 거절 15): 방향·연결은 공통 검사, 나머지 15개는 두 행의 해석기와 기다림이 정한다', () => {
  const learned = results.filter(({ fx }) => fx.message.header.action === 'learned_fetch' || fx.message.header.action === 'learned_chunk');
  assert.equal(learned.length, 20);
  assert.equal(accepts(learned), 5);
  const reasons: Record<string, number> = {};
  for (const { fx } of learned) if (!fx.expect.ok) reasons[fx.expect.reason] = (reasons[fx.expect.reason] ?? 0) + 1;
  assert.deepEqual(reasons, { wrong_direction: 2, handshake_required: 1, policy_mismatch: 2, unknown_field: 2, body_malformed: 7, reply_mismatch: 1 });
  assert.equal(learned.filter(needsBundleParsers).length, 15);
  for (const result of learned) assert.ok(matches(result), result.rel);
});

for (const { rel, fx, outcome, consumed } of results) {
  test(`재생 ${rel}`, () => {
    if (fx.expect.ok) {
      assert.equal(outcome.ok, true, `${rel}: ${JSON.stringify(outcome)}`);
      if (!outcome.ok) return;
      assert.equal(outcome.action, fx.message.header.action);
      const after = outcome.class === 'handshake' ? afterHandshake(outcome, fx.context.own_policy_revision) : null;
      assert.equal(after, fx.expect.handshake_after);
      assert.equal(consumed, 1);
    } else {
      assert.deepEqual(outcome, { ok: false, reason: fx.expect.reason });
      // nonce는 받아들일 봉투만 쓴다. 이미 쓴 nonce를 묻는 한 번만 예외다.
      assert.equal(consumed, fx.expect.reason === 'replayed' ? 1 : 0);
    }
  });
}
