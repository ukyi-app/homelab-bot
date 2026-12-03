// 관측 조회 묶음: 감독이 오케스트레이터의 관측 도구를 위해 닫힌 보기 다섯 가운데 하나를 묻고(observation_lookup), 현관이 자기 읽기
// 권한으로 모델 없이 답한다(observation_reply). 답은 모델의 맥락에 들어가므로 자유 글 칸이 없다: 닫힌 목록의 값, 시각, 개수, 좁은 꼴의
// 이름과 식별자만 싣는다. 무엇을 읽어 어떻게 답할지는 현관 처리기의 일이고 여기서는 받아도 되는 메시지인지만 가른다.
import { PUBLICATION_STATES } from './olive-control-inputs.js';
import {
  OBSERVATION_ALERT_SERVICES_MAX, OBSERVATION_ALERTS_MAX, OBSERVATION_INPUTS_MAX, OBSERVATION_SERVICE_NAME_MAX, OBSERVATION_STATUSES_MAX,
} from './olive-control-limits.js';
import { PROGRESS_STAGES, PROGRESS_STOP_CAUSES } from './olive-control-outputs.js';
import {
  bool, byTag, int, isPlainObject, literal, nullable, object, oneOf, pattern, present, SchemaError, sha256, uuid,
} from './olive-control-schema.js';
import type { Parser } from './olive-control-schema.js';

// 목록 밖의 보기는 body_malformed다. 임의의 질의·URL·명령을 싣는 보기는 없다.
export const OBSERVATION_VIEWS = ['service', 'deployment', 'job_progress', 'alerts', 'publication'] as const;
export type ObservationView = (typeof OBSERVATION_VIEWS)[number];

// 소문자·숫자·하이픈, 63자까지(Kubernetes 이름 한 칸). 공백·문장이 이 꼴이 될 수 없어 묻기와 답에 글이 실리지 않는다.
export const SERVICE_NAME = new RegExp(`^[a-z0-9](?:[a-z0-9-]{0,${OBSERVATION_SERVICE_NAME_MAX - 2}}[a-z0-9])?$`);
const serviceName = pattern(SERVICE_NAME);

export const OBSERVED_STATUSES = ['healthy', 'degraded', 'unknown'] as const;
// unconfirmed: 현관이 input_submit의 확정 결과를 아직 받지 못했다(대기·모름·무응답을 가르지 않는다).
export const OBSERVED_INTAKES = ['queued', 'refused', 'unconfirmed'] as const;
export const OBSERVED_ALERT_STATUSES = ['firing', 'resolved'] as const;
// 게시 사실(publication_changed)의 셋과 병합 관측(merge_observed)의 merged. 진행 단계·멈춤 이유는 출력 묶음의 목록을 그대로 쓴다.
export const OBSERVED_PUBLICATION_STATES = [...PUBLICATION_STATES, 'merged'] as const;

const time = int(1);

function listOf<T>(item: Parser<T>, min: number, max: number): Parser<T[]> {
  return (value, path) => {
    if (!Array.isArray(value) || value.length < min || value.length > max) throw new SchemaError('malformed', path);
    return value.map((entry, i) => item(entry, `${path}[${i}]`));
  };
}

// 작업 진행·경보의 대상은 null(이 현관의 최근 것)이거나 입력 하나다. 묻기에서는 그 입력이 묻기의 input_job_id와 같아야 한다: 이 조회가
// 돕는 입력과 무관한 작업을 가리키지 못하게. 답에는 input_job_id가 없어 꼴만 보고, 물은 값과의 대조는 observationAnswersLookup이 한다.
const serviceTarget = object({ service: serviceName });
const publicationTarget = object({ publication_job_id: uuid });
const inputTarget = object({ input_job_id: uuid });
export type ObservationTarget = { service: string } | { publication_job_id: string } | { input_job_id: string } | null;

function targetOf(view: ObservationView, value: unknown, path: string, inputJobId: string | null): ObservationTarget {
  if (view === 'service' || view === 'deployment') return serviceTarget(value, path);
  if (view === 'publication') return publicationTarget(value, path);
  if (value === null) return null;
  const target = inputTarget(value, path);
  if (inputJobId !== null && target.input_job_id !== inputJobId) throw new SchemaError('malformed', `${path}.input_job_id`);
  return target;
}

const view = oneOf(OBSERVATION_VIEWS);

export interface ObservationLookup {
  view: ObservationView;
  input_job_id: string;
  target: ObservationTarget;
}

export function parseObservationLookup(body: unknown): ObservationLookup {
  const top = object({ view, input_job_id: uuid, target: present })(body, 'body');
  return { ...top, target: targetOf(top.view, top.target, 'body.target', top.input_job_id) };
}

const serviceObserved = object({
  state: literal('observed'), observed_at: time, statuses: listOf(oneOf(OBSERVED_STATUSES), 0, OBSERVATION_STATUSES_MAX),
});

const inputProgressShape = object({
  input_job_id: uuid, intake: oneOf(OBSERVED_INTAKES), stage: nullable(oneOf(PROGRESS_STAGES)), seq: nullable(int(0)),
  stop_cause: nullable(oneOf(PROGRESS_STOP_CAUSES)),
});
// 진행을 받은 적이 없으면 단계·순번이 함께 null이고, 멈춤 이유는 stopped 단계에만 있다(progress_update와 같은 규칙).
const inputProgress: Parser<ReturnType<typeof inputProgressShape>> = (value, path) => {
  const entry = inputProgressShape(value, path);
  if ((entry.stage === null) !== (entry.seq === null)) throw new SchemaError('malformed', `${path}.seq`);
  if ((entry.stage === 'stopped') !== (entry.stop_cause !== null)) throw new SchemaError('malformed', `${path}.stop_cause`);
  return entry;
};
const jobProgressObserved = object({
  state: literal('observed'), inputs: listOf(inputProgress, 0, OBSERVATION_INPUTS_MAX), truncated: bool,
});

// group_digest는 현관이 경보 묶음 키에서 만든 SHA-256이다. 경보의 이름·라벨·설명 원문은 싣지 않는다.
const alertGroup = object({
  group_digest: sha256, status: oneOf(OBSERVED_ALERT_STATUSES), services: listOf(serviceName, 1, OBSERVATION_ALERT_SERVICES_MAX),
  updated_at: time,
});
const alertsObserved = object({ state: literal('observed'), alerts: listOf(alertGroup, 0, OBSERVATION_ALERTS_MAX), truncated: bool });

const publicationShape = object({
  state: literal('observed'), publication: oneOf(OBSERVED_PUBLICATION_STATES), pr_number: nullable(int(1)),
});
// PR이 있었던 상태(게시됨·닫힘·병합됨)만 번호가 있다. publication_candidate의 확정 결과와 같은 규칙이다.
const publicationObserved: Parser<ReturnType<typeof publicationShape>> = (value, path) => {
  const parsed = publicationShape(value, path);
  if ((parsed.publication === 'not_posted') !== (parsed.pr_number === null)) throw new SchemaError('malformed', `${path}.pr_number`);
  return parsed;
};

const OBSERVED: Readonly<Record<ObservationView, Parser<unknown>>> = {
  service: serviceObserved, deployment: serviceObserved, job_progress: jobProgressObserved, alerts: alertsObserved,
  publication: publicationObserved,
};
// refused는 한 값이다. 정책이 열지 않음, 등록되지 않음, 이 입력과 무관함을 가르면 현관 정책과 목록의 모양이 샌다(사유 칸은 unknown_field).
// 읽기 실패의 답은 없다: 현관이 읽지 못하면 답하지 않고, 감독은 그것을 모름으로 받는다.
const refused = object({ state: literal('refused') });

export interface ObservationReply {
  in_reply_to: string;
  view: ObservationView;
  target: ObservationTarget;
  observation: unknown;
}

// 칸 확인 → 대상 → 관측 순서다. 대상을 좁힌 작업 진행 답은 그 입력 하나만 싣는다.
export function parseObservationReply(body: unknown): ObservationReply {
  const top = object({ in_reply_to: uuid, view, target: present, observation: present })(body, 'body');
  const target = targetOf(top.view, top.target, 'body.target', null);
  const observation = byTag<unknown>('state', { refused, observed: OBSERVED[top.view] })(top.observation, 'body.observation');
  if (top.view === 'job_progress' && target !== null && (observation as { state: string }).state === 'observed') {
    const only = (target as { input_job_id: string }).input_job_id;
    const inputs = (observation as { inputs: { input_job_id: string }[] }).inputs;
    if (inputs.length > 1 || inputs.some((entry) => entry.input_job_id !== only)) {
      throw new SchemaError('malformed', 'body.observation.inputs');
    }
  }
  return { ...top, target, observation };
}

function sameTarget(asked: unknown, answered: unknown): boolean {
  if (asked === null || answered === null) return asked === answered;
  if (!isPlainObject(asked) || !isPlainObject(answered)) return false;
  const keys = Object.keys(asked);
  return keys.length === Object.keys(answered).length && keys.every((key) => Object.hasOwn(answered, key) && asked[key] === answered[key]);
}

// 답은 물은 보기와 대상을 되풀이해야 한다. 묻기의 본문을 보관하지 않은 기다리는 요청에는 어떤 답도 맞지 않는다: refused도 같다.
// 그래야 다른 대상을 되풀이한 refused가 이 묻기의 "답하지 않음"으로 읽히지 않는다.
export function observationAnswersLookup(lookupBody: unknown, reply: Readonly<Record<string, unknown>>): boolean {
  return isPlainObject(lookupBody) && lookupBody.view === reply.view && sameTarget(lookupBody.target, reply.target);
}
