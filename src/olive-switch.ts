// 현관 → 감독 v2 연결(olive 링크)의 스위치 판정만 둔다. 관리 진입점(admin-main.ts)도 이 판정을 부르므로 TLS·키 재료 코드를 가져오지 않는다.
// 켤 수 있는 곳은 시험 클러스터 하나다(D-87·D-202): 감독의 같은 판정처럼 클러스터 이름을 코드 상수와 글자까지 견준다.

// 연결을 켤 수 있는 유일한 클러스터 이름. 운영 연결은 후보 표시를 뗀 계약과 별도 결정 뒤에 이 상수를 바꾸는 PR로 연다.
export const OLIVE_LINK_ENVIRONMENT = 'vm';
export const OLIVE_LINK_SWITCH_KEYS = Object.freeze(['OLIVE_LINK', 'OLIVE_LINK_ENVIRONMENT'] as const);

type Env = Readonly<Record<string, string | undefined>>;

// 스위치 판정. 켜짐은 OLIVE_LINK=on이고 OLIVE_LINK_ENVIRONMENT가 OLIVE_LINK_ENVIRONMENT 상수와 글자까지 같을 때뿐이다.
// 없거나 off면 꺼짐이고 그때는 OLIVE_LINK_ENVIRONMENT도 읽지 않는다. 빈 값과 그 밖의 값은 봇의 다른 스위치처럼 기동 거절이다.
// on인데 이름이 다르면 기동을 거절한다: 잘못 켠 설정을 꺼짐으로 조용히 받지 않는다.
export function oliveLinkSwitch(env: Env): { on: boolean; problems: string[] } {
  const raw = env.OLIVE_LINK;
  if (raw === undefined || raw === 'off') return { on: false, problems: [] };
  if (raw !== 'on') return { on: false, problems: ['OLIVE_LINK(invalid)'] };
  const environment = env.OLIVE_LINK_ENVIRONMENT;
  if (environment === undefined) return { on: false, problems: ['OLIVE_LINK_ENVIRONMENT(missing)'] };
  if (environment !== OLIVE_LINK_ENVIRONMENT) return { on: false, problems: ['OLIVE_LINK_ENVIRONMENT(not_allowed)'] };
  return { on: true, problems: [] };
}
