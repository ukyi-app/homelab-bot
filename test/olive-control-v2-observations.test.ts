import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import {
  ACTIONS, COMMON_FORBIDDEN_FIELD_NAMES, MAX_MESSAGE_BYTES, normalizeFieldName, OBSERVATION_ALERT_SERVICES_MAX, OBSERVATION_ALERTS_MAX,
  OBSERVATION_INPUTS_MAX, OBSERVATION_SERVICE_NAME_MAX, OBSERVATION_STATUSES_MAX, OBSERVATION_VIEWS, OBSERVED_ALERT_STATUSES,
  OBSERVED_INTAKES, OBSERVED_PUBLICATION_STATES, OBSERVED_STATUSES, PROGRESS_STAGES, PROGRESS_STOP_CAUSES, seal, SealError,
  SUPERVISOR_FORBIDDEN_FIELD_NAMES, verify,
} from '../src/olive-control.js';
import type { AwaitedRequest, Envelope, Party, VerifyContext, VerifyOutcome } from '../src/olive-control.js';

// 관측 묶음(observation_lookup·observation_reply)의 표본 밖 경계. 키는 이 파일에서 새로 만든다(표본의 키와 무관).
const KEYS: Record<Party, { publicKey: KeyObject; privateKey: KeyObject }> = {
  'front-door': generateKeyPairSync('ed25519'),
  supervisor: generateKeyPairSync('ed25519'),
};
const NOW = 1_800_000_000_000;
const other = (party: Party): Party => (party === 'front-door' ? 'supervisor' : 'front-door');
const uuidOf = (n: number): string => '00000000-0000-4000-8000-' + n.toString(16).padStart(12, '0');
let counter = 0xa00;

function context(recipient: Party, over: Partial<VerifyContext> = {}): VerifyContext {
  return {
    now: NOW, expectedRecipient: recipient, publicKeyFor: (sender) => (sender === recipient ? undefined : KEYS[sender].publicKey),
    handshake: 'agreed', intakeOpen: true, generations: { stop: { known: false }, execution: { known: false } }, awaiting: () => undefined,
    nonces: { consume: () => true }, ...over,
  };
}

function sealed(sender: Party, action: string, body: unknown): Envelope {
  const n = ++counter;
  return seal({ sender, recipient: other(sender), action, requestId: uuidOf(n), nonce: n.toString(16).padStart(32, '0'),
    issuedAt: NOW - 1_000, body }, KEYS[sender].privateKey);
}

const reasonOf = (outcome: VerifyOutcome): string => (outcome.ok ? 'ok' : outcome.reason);
// 보내는 쪽의 seal과 받는 쪽의 verify가 같은 본문 판정을 낸다. seal이 거절하면 'seal:사유'.
function judge(sender: Party, action: string, body: unknown, over: Partial<VerifyContext> = {}): string {
  try {
    sealed(sender, action, body);
  } catch (error) {
    if (error instanceof SealError) return 'seal:' + error.reason;
    throw error;
  }
  return reasonOf(verify(sealed(sender, action, body), context(other(sender), over)));
}

const INPUT = uuidOf(10);
const lookupOf = (view: string, target: unknown) => ({ view, input_job_id: INPUT, target });
const ask = (body: unknown): string => judge('supervisor', 'observation_lookup', body);
// 기다리는 묻기의 본문(asked)을 보관한 감독 쪽 문맥에서 답을 판정한다. NO_BODY면 본문 없이 기다린다.
const NO_BODY = Symbol('no body');
function answer(view: string, target: unknown, observation: unknown, asked: unknown = lookupOf(view, target),
  action = 'observation_lookup', over: Partial<VerifyContext> = {}): string {
  const awaited: AwaitedRequest = asked === NO_BODY ? { action, job: null } : { action, job: null, body: asked };
  return judge('front-door', 'observation_reply', { in_reply_to: uuidOf(1), view, target, observation }, { awaiting: () => awaited, ...over });
}

const SERVICE = { service: 'grafana' };
const PUBLICATION = { publication_job_id: uuidOf(20) };
const TARGETS: Record<string, unknown> = {
  service: SERVICE, deployment: SERVICE, job_progress: { input_job_id: INPUT }, alerts: null, publication: PUBLICATION,
};
const progress = (over: Record<string, unknown> = {}) => ({
  input_job_id: INPUT, intake: 'queued', stage: 'patch', seq: 2, stop_cause: null, ...over,
});
const alert = (services: string[]) => ({ group_digest: 'a'.repeat(64), status: 'firing', services, updated_at: NOW });
const OBSERVED: Record<string, unknown> = {
  service: { state: 'observed', observed_at: NOW, statuses: ['healthy', 'degraded'] },
  deployment: { state: 'observed', observed_at: NOW, statuses: [] },
  job_progress: { state: 'observed', inputs: [progress()], truncated: false },
  alerts: { state: 'observed', alerts: [alert(['grafana'])], truncated: true },
  publication: { state: 'observed', publication: 'merged', pr_number: 12 },
};
const name = (length: number, seed = 'a'): string => seed.repeat(length);
const names = (count: number): string[] => Array.from({ length: count }, (_, i) => 's' + String(i).padStart(2, '0'));

test('닫힌 목록과 상한은 v2 문서의 값과 같고, 진행 단계·멈춤 이유는 출력 묶음의 목록이다', () => {
  assert.deepEqual([...OBSERVATION_VIEWS], ['service', 'deployment', 'job_progress', 'alerts', 'publication']);
  assert.deepEqual([...OBSERVED_STATUSES], ['healthy', 'degraded', 'unknown']);
  assert.deepEqual([...OBSERVED_INTAKES], ['queued', 'refused', 'unconfirmed']);
  assert.deepEqual([...OBSERVED_ALERT_STATUSES], ['firing', 'resolved']);
  assert.deepEqual([...OBSERVED_PUBLICATION_STATES], ['posted', 'not_posted', 'closed', 'merged']);
  assert.deepEqual([...PROGRESS_STAGES], ['cause', 'patch', 'verify', 'pull_request', 'done', 'stopped']);
  assert.equal(PROGRESS_STOP_CAUSES.length, 9);
  assert.deepEqual([OBSERVATION_SERVICE_NAME_MAX, OBSERVATION_STATUSES_MAX, OBSERVATION_ALERTS_MAX, OBSERVATION_ALERT_SERVICES_MAX,
    OBSERVATION_INPUTS_MAX], [63, 200, 16, 16, 16]);
  const lookup = ACTIONS.get('observation_lookup')!;
  const reply = ACTIONS.get('observation_reply')!;
  assert.deepEqual([lookup.duringClosedIntake, lookup.duringPolicyMismatch, lookup.generations], [true, false, null]);
  assert.deepEqual([reply.duringClosedIntake, reply.duringPolicyMismatch, reply.generations], [true, false, null]);
});

test('보기 다섯의 묻기와 답이 통과하고, 반대쪽이 내면 만들 때부터 wrong_direction이다', () => {
  for (const view of OBSERVATION_VIEWS) {
    assert.equal(ask(lookupOf(view, TARGETS[view])), 'ok', view);
    assert.equal(answer(view, TARGETS[view], OBSERVED[view]), 'ok', view);
    assert.equal(answer(view, TARGETS[view], { state: 'refused' }), 'ok', view);
    assert.equal(judge('front-door', 'observation_lookup', lookupOf(view, TARGETS[view])), 'seal:wrong_direction', view);
  }
  assert.equal(judge('supervisor', 'observation_reply', {
    in_reply_to: uuidOf(1), view: 'alerts', target: null, observation: { state: 'refused' },
  }), 'seal:wrong_direction');
  assert.equal(ask(lookupOf('job_progress', null)), 'ok');
  assert.equal(ask(lookupOf('alerts', { input_job_id: INPUT })), 'ok');
});

test('묻기의 꼴: 목록 밖 보기, 보기에 맞지 않는 대상, 다른 입력, 서비스 이름의 꼴과 길이, 질의·비밀 칸', () => {
  assert.equal(ask(lookupOf('logs', null)), 'seal:body_malformed');
  assert.equal(ask(lookupOf('service', null)), 'seal:body_malformed');
  assert.equal(ask(lookupOf('publication', SERVICE)), 'seal:unknown_field');
  assert.equal(ask(lookupOf('job_progress', { input_job_id: uuidOf(11) })), 'seal:body_malformed');
  assert.equal(ask(lookupOf('alerts', { input_job_id: INPUT.toUpperCase() })), 'seal:body_malformed');
  assert.equal(ask(lookupOf('service', { service: name(OBSERVATION_SERVICE_NAME_MAX) })), 'ok');
  assert.equal(ask(lookupOf('service', { service: name(OBSERVATION_SERVICE_NAME_MAX + 1) })), 'seal:body_malformed');
  for (const text of ['Grafana', 'grafana logs', '-grafana', 'grafana-', '', '그라파나']) {
    assert.equal(ask(lookupOf('deployment', { service: text })), 'seal:body_malformed', JSON.stringify(text));
  }
  assert.equal(ask({ ...lookupOf('alerts', null), query: 'up' }), 'seal:unknown_field');
  assert.equal(ask(lookupOf('service', { ...SERVICE, url: 'x' })), 'seal:unknown_field');
  assert.equal(ask({ ...lookupOf('alerts', null), command: 'x' }), 'seal:forbidden_field');
  assert.equal(ask(lookupOf('service', { ...SERVICE, webhook_url: 'x' })), 'seal:forbidden_field');
  const { target: _target, ...withoutTarget } = lookupOf('alerts', null);
  assert.equal(ask(withoutTarget), 'seal:body_malformed');
});

test('답의 상한: 상태 200·입력 16·경보 16·경보 하나의 서비스 16까지 받고, 하나 더면 body_malformed다', () => {
  const statuses = (count: number) => ({ state: 'observed', observed_at: NOW, statuses: Array(count).fill('unknown') });
  assert.equal(answer('service', SERVICE, statuses(OBSERVATION_STATUSES_MAX)), 'ok');
  assert.equal(answer('service', SERVICE, statuses(OBSERVATION_STATUSES_MAX + 1)), 'seal:body_malformed');
  const inputs = (count: number) => ({
    state: 'observed', inputs: Array.from({ length: count }, (_, i) => progress({ input_job_id: uuidOf(100 + i) })), truncated: true,
  });
  assert.equal(answer('job_progress', null, inputs(OBSERVATION_INPUTS_MAX)), 'ok');
  assert.equal(answer('job_progress', null, inputs(OBSERVATION_INPUTS_MAX + 1)), 'seal:body_malformed');
  const alerts = (count: number, services = 1) => ({ state: 'observed', alerts: Array(count).fill(alert(names(services))), truncated: false });
  assert.equal(answer('alerts', null, alerts(OBSERVATION_ALERTS_MAX)), 'ok');
  assert.equal(answer('alerts', null, alerts(OBSERVATION_ALERTS_MAX + 1)), 'seal:body_malformed');
  assert.equal(answer('alerts', null, alerts(1, OBSERVATION_ALERT_SERVICES_MAX)), 'ok');
  assert.equal(answer('alerts', null, alerts(1, OBSERVATION_ALERT_SERVICES_MAX + 1)), 'seal:body_malformed');
  assert.equal(answer('alerts', null, alerts(1, 0)), 'seal:body_malformed');
});

test('답의 닫힌 꼴: 자유 글·사유 칸, 목록 밖 값, 게시 번호, 진행의 단계·순번·멈춤 이유, 좁힌 진행의 입력', () => {
  assert.equal(answer('service', SERVICE, { ...(OBSERVED.service as object), summary: 'ok' }), 'seal:unknown_field');
  assert.equal(answer('alerts', null, { state: 'observed', alerts: [{ ...alert(['x']), description: 'disk' }], truncated: false }),
    'seal:unknown_field');
  assert.equal(answer('service', SERVICE, { state: 'refused', reason: 'not_allowed' }), 'seal:unknown_field');
  assert.equal(answer('service', SERVICE, { state: 'failed' }), 'seal:body_malformed');
  assert.equal(answer('service', SERVICE, { state: 'observed', observed_at: NOW, statuses: ['ok'] }), 'seal:body_malformed');
  assert.equal(answer('service', SERVICE, { state: 'observed', observed_at: 0, statuses: [] }), 'seal:body_malformed');
  assert.equal(answer('alerts', null, { state: 'observed', alerts: [alert(['x'])], truncated: 'no' }), 'seal:body_malformed');
  const publication = (state: string, pr: number | null) => answer('publication', PUBLICATION, { state: 'observed', publication: state, pr_number: pr });
  assert.equal(publication('not_posted', null), 'ok');
  assert.equal(publication('not_posted', 3), 'seal:body_malformed');
  for (const state of ['posted', 'closed', 'merged']) assert.equal(publication(state, null), 'seal:body_malformed', state);
  const one = (entry: Record<string, unknown>) => answer('job_progress', null, { state: 'observed', inputs: [entry], truncated: false });
  assert.equal(one(progress({ intake: 'unconfirmed', stage: null, seq: null })), 'ok');
  assert.equal(one(progress({ stage: null })), 'seal:body_malformed');
  assert.equal(one(progress({ seq: null })), 'seal:body_malformed');
  assert.equal(one(progress({ stage: 'stopped', stop_cause: 'deadline' })), 'ok');
  assert.equal(one(progress({ stage: 'stopped' })), 'seal:body_malformed');
  assert.equal(one(progress({ stop_cause: 'deadline' })), 'seal:body_malformed');
  assert.equal(one(progress({ stage: 'stopped', stop_cause: 'other' })), 'seal:body_malformed');
  assert.equal(one(progress({ intake: 'pending' })), 'seal:body_malformed');
  const narrowed = (inputs: unknown[]) => answer('job_progress', { input_job_id: INPUT }, { state: 'observed', inputs, truncated: false });
  assert.equal(narrowed([]), 'ok');
  assert.equal(narrowed([progress(), progress()]), 'seal:body_malformed');
  assert.equal(narrowed([progress({ input_job_id: uuidOf(11) })]), 'seal:body_malformed');
});

test('답은 물은 보기와 대상을 되풀이하고, 묻기의 본문을 보관한 기다리는 observation_lookup에만 맞는다(refused도 같다)', () => {
  const refused = { state: 'refused' };
  assert.equal(answer('service', SERVICE, refused, lookupOf('service', { service: 'loki' })), 'reply_mismatch');
  assert.equal(answer('service', SERVICE, refused, lookupOf('deployment', SERVICE)), 'reply_mismatch');
  assert.equal(answer('alerts', null, refused, lookupOf('alerts', { input_job_id: INPUT })), 'reply_mismatch');
  assert.equal(answer('alerts', { input_job_id: INPUT }, refused, lookupOf('alerts', null)), 'reply_mismatch');
  assert.equal(answer('job_progress', { input_job_id: uuidOf(11) }, refused, lookupOf('job_progress', { input_job_id: INPUT })),
    'reply_mismatch');
  assert.equal(answer('publication', PUBLICATION, refused, lookupOf('publication', { publication_job_id: uuidOf(21) })), 'reply_mismatch');
  assert.equal(answer('service', SERVICE, OBSERVED.service, NO_BODY), 'reply_mismatch');
  assert.equal(answer('service', SERVICE, OBSERVED.service, null), 'reply_mismatch');
  assert.equal(answer('service', SERVICE, OBSERVED.service, lookupOf('service', SERVICE), 'candidate_fetch'), 'reply_mismatch');
  assert.equal(judge('front-door', 'observation_reply', { in_reply_to: uuidOf(1), view: 'alerts', target: null, observation: refused }),
    'reply_mismatch');
});

test('정책이 어긋난 연결에서는 둘 다 policy_mismatch, 접수가 닫혀도 받고, 인사 전에는 handshake_required다', () => {
  const body = lookupOf('alerts', null);
  for (const [over, reason] of [
    [{ handshake: 'policy_mismatch' }, 'policy_mismatch'], [{ intakeOpen: false }, 'ok'], [{ handshake: 'none' }, 'handshake_required'],
  ] as const) {
    assert.equal(judge('supervisor', 'observation_lookup', body, over), reason, reason);
    assert.equal(answer('alerts', null, { state: 'refused' }, body, 'observation_lookup', over), reason, reason);
  }
});

test('가장 큰 답(경보 16 × 서비스 16, 이름 63자)의 봉투도 바이트 틀(64KiB) 안에 들고, 칸 이름은 금지 이름과 겹치지 않는다', () => {
  // 상태와 시각도 허용되는 가장 긴 값(resolved, Number.MAX_SAFE_INTEGER)으로 채운다.
  const group = {
    ...alert(Array.from({ length: OBSERVATION_ALERT_SERVICES_MAX }, (_, i) => name(OBSERVATION_SERVICE_NAME_MAX - 2) + String(i).padStart(2, '0'))),
    status: 'resolved', updated_at: Number.MAX_SAFE_INTEGER,
  };
  const body = {
    in_reply_to: uuidOf(1), view: 'alerts', target: { input_job_id: INPUT },
    observation: { state: 'observed', alerts: Array(OBSERVATION_ALERTS_MAX).fill(group), truncated: false },
  };
  assert.equal(answer('alerts', body.target, body.observation), 'ok');
  const size = Buffer.byteLength(JSON.stringify(sealed('front-door', 'observation_reply', body)), 'utf8');
  assert.ok(size <= MAX_MESSAGE_BYTES, String(size));
  // olive 시험의 가장 큰 사례(경보 보기)와 같은 꼴이다. 머리·서명·ID의 길이가 고정이라 값이 흔들리지 않는다.
  assert.equal(size, 19_903);
  const forbidden = new Set<string>([...COMMON_FORBIDDEN_FIELD_NAMES, ...SUPERVISOR_FORBIDDEN_FIELD_NAMES]);
  for (const field of ['view', 'input_job_id', 'target', 'service', 'publication_job_id', 'in_reply_to', 'observation', 'state', 'observed_at',
    'statuses', 'inputs', 'intake', 'stage', 'seq', 'stop_cause', 'truncated', 'alerts', 'group_digest', 'status', 'services', 'updated_at',
    'publication', 'pr_number']) {
    assert.equal(forbidden.has(normalizeFieldName(field)), false, field);
  }
});
