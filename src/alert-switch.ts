// 경보 스레드 스위치(ALERT_THREADS)의 판정만 둔다. 게시 서버 설정(config.ts)과 관리 진입점(admin-main.ts)이 같은 판정을 쓴다.
export const ALERT_THREADS_KEY = 'ALERT_THREADS';
// off는 꺼짐, post는 이름을 실은 글과 스레드까지, diagnose는 거기에 심각 경보의 자동 진단을 더한다.
export const ALERT_THREADS_MODES = Object.freeze(['off', 'post', 'diagnose'] as const);
export type AlertThreadsMode = (typeof ALERT_THREADS_MODES)[number];
// 없으면 off다. 빈 값과 그 밖의 값은 undefined이고, 부르는 쪽이 거절한다.
export const alertThreadsMode = (env: Readonly<Record<string, string | undefined>>): AlertThreadsMode | undefined =>
  env[ALERT_THREADS_KEY] === undefined ? 'off' : ALERT_THREADS_MODES.find(mode => mode === env[ALERT_THREADS_KEY]);
