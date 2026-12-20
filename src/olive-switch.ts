// 현관 → 감독 v2 연결(olive 링크)의 스위치 판정만 둔다. 관리 진입점(admin-main.ts)도 이 판정을 부르므로 TLS·키 재료 코드를 가져오지 않는다.
// 켤 수 있는 곳은 OLIVE_LINK_ENVIRONMENTS의 클러스터뿐이다: 감독의 같은 판정처럼 클러스터 이름을 코드 목록과 글자까지 견준다.

// 연결을 켤 수 있는 클러스터 이름의 닫힌 목록. 시험 클러스터 vm과 운영 prod다.
// 값은 그 클러스터의 감독 OLIVE_ENVIRONMENT·등록표 environment와 같은 이름이다(현관 env ConfigMap이 감독 값을 그대로 옮긴다).
// 이 목록은 링크를 켜는 데만 쓴다. 시험 대역·고정 답처럼 시험 클러스터에만 열어야 하는 길의 판정에 재사용하지 않는다.
export const OLIVE_LINK_ENVIRONMENTS: readonly string[] = Object.freeze(['vm', 'prod']);
export const OLIVE_LINK_SWITCH_KEYS = Object.freeze(['OLIVE_LINK', 'OLIVE_LINK_ENVIRONMENT'] as const);

type Env = Readonly<Record<string, string | undefined>>;

// 스위치 판정. 켜짐은 OLIVE_LINK=on이고 OLIVE_LINK_ENVIRONMENT가 OLIVE_LINK_ENVIRONMENTS의 한 이름과 글자까지 같을 때뿐이다.
// 없거나 off면 꺼짐이고 그때는 OLIVE_LINK_ENVIRONMENT도 읽지 않는다. 빈 값과 그 밖의 값은 봇의 다른 스위치처럼 기동 거절이다.
// on인데 이름이 다르면 기동을 거절한다: 잘못 켠 설정을 꺼짐으로 조용히 받지 않는다.
export function oliveLinkSwitch(env: Env): { on: boolean; problems: string[] } {
  const raw = env.OLIVE_LINK;
  if (raw === undefined || raw === 'off') return { on: false, problems: [] };
  if (raw !== 'on') return { on: false, problems: ['OLIVE_LINK(invalid)'] };
  const environment = env.OLIVE_LINK_ENVIRONMENT;
  if (environment === undefined) return { on: false, problems: ['OLIVE_LINK_ENVIRONMENT(missing)'] };
  if (!OLIVE_LINK_ENVIRONMENTS.includes(environment)) return { on: false, problems: ['OLIVE_LINK_ENVIRONMENT(not_allowed)'] };
  return { on: true, problems: [] };
}
