// olive-control/v2(후보)의 판 이름과 시간 상수. 값은 v2 문서의 상한 표와 같다.

export const CONTRACT = 'olive-control/v2';

// 봉투 수명(expires_at - issued_at)의 받는 쪽 상한. 0 초과 이 값 이하만 받는다.
export const MESSAGE_TTL_MAX_MS = 30_000;
// 내는 쪽 기본 수명. MESSAGE_TTL_MAX_MS 이하에서만 바꾼다.
export const MESSAGE_TTL_MS = 30_000;
// 발급 시각이 받는 쪽 시계보다 이만큼까지 앞서도 받는다. 만료 쪽에는 더하지 않는다(만료 시각 정각은 expired).
export const CLOCK_SKEW_MS = 1_000;
// nonce 기록을 지워도 되는 시간. 받아들인 봉투는 받은 때부터 CLOCK_SKEW_MS + MESSAGE_TTL_MAX_MS 안에 만료되므로,
// 이보다 오래된 기록의 재전송은 시한에서 먼저 거절된다.
export const NONCE_RETENTION_MS = 2 * (MESSAGE_TTL_MAX_MS + CLOCK_SKEW_MS);
// 봉투 하나의 바이트 상한. 이 모듈은 집행하지 않는다: 바이트 틀이 JSON 해석 전에 잘라야 한다.
export const MAX_MESSAGE_BYTES = 64 * 1024;

// 후보 내용(candidate_fetch·candidate_chunk)의 받는 쪽 경계. 조각 하나는 base64url로 4/3배가 되어도 봉투 하나(MAX_MESSAGE_BYTES)에
// 드는 가장 큰 2의 거듭제곱이다(48KiB는 base64url만으로 64KiB). 전체와 조각 수는 관리자 결정(2026-11-19): 1MiB, 32조각.
export const CANDIDATE_CHUNK_MAX_BYTES = 32 * 1024;
export const CANDIDATE_MAX_BYTES = 1024 * 1024;
export const CANDIDATE_MAX_CHUNKS = CANDIDATE_MAX_BYTES / CANDIDATE_CHUNK_MAX_BYTES;

// 입력 원문(source_fetch·source_chunk)의 받는 쪽 경계. 후보 내용의 1MiB와 따로 둔다: 원문은 B-F05 입력 자료 하나이고 그 완성된
// UTF-8 상한이 64KiB라 선로 경계도 그 값이다. 조각 크기는 후보 조각과 같은 근거(base64url 4/3배 뒤에도 봉투 하나에 든다)이고,
// 마지막이 아닌 조각은 이 값을 꽉 채우므로 서로 다른 위치는 둘이다.
export const SOURCE_MAX_BYTES = 64 * 1024;
export const SOURCE_CHUNK_MAX_BYTES = 32 * 1024;
export const SOURCE_MAX_CHUNKS = SOURCE_MAX_BYTES / SOURCE_CHUNK_MAX_BYTES;

// 지식 글 조회(knowledge_fetch·knowledge_chunk)의 경계. 묶음 하나의 전체 바이트와 조각 하나의 바이트다. 위치는 전체 상한 미만이고, 전체를
// 넘는 묶음은 옮기지 않는다(too_large). 조각 크기는 후보 조각과 같은 근거이고 마지막이 아닌 조각은 이 값을 꽉 채운다.
export const KNOWLEDGE_MAX_BYTES = 256 * 1024;
export const KNOWLEDGE_CHUNK_MAX_BYTES = 32 * 1024;

// 배운 문장 조회(learned_fetch·learned_chunk)의 경계. 묶음은 조각 하나에 모두 담기고, 묻는 번호와 문장의 수는 그 안에 들도록 정한 값이다.
export const LEARNED_MAX_BYTES = 32 * 1024;
export const LEARNED_REJECTED_MAX = 20;
export const LEARNED_NOTES_MAX = 20;
export const LEARNED_ASK_MAX = 40;

// 관측 조회(observation_lookup·observation_reply)의 받는 쪽 경계. 모두 본문 해석에서 강제한다. 서비스 이름은 Kubernetes 이름 한 칸의
// 길이, 상태 목록은 현관 조회 템플릿의 행 수 상한과 같다. 입력·경보 묶음 목록이 상한보다 길면 현관이 최근 것부터 싣고 truncated로 알린다.
// 경보 하나의 서비스 목록은 예외다: 넘치면 이름순 앞 16개를 싣고 truncated를 true로 한다. 잘리기 전 목록을 모르므로 검증기는 이 순서를 가르지 못한다.
export const OBSERVATION_SERVICE_NAME_MAX = 63;
export const OBSERVATION_STATUSES_MAX = 200;
export const OBSERVATION_ALERTS_MAX = 16;
export const OBSERVATION_ALERT_SERVICES_MAX = 16;
export const OBSERVATION_INPUTS_MAX = 16;
