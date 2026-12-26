import { Denied } from './contracts.js';

// 봇이 GitHub에 쓰지 않는 저장소의 한 원천이다. 올리브 자신과 그 틀·운영 자료라, 올리브가 스스로 바꾸는 PR을 올리지 못하게 한다.
// GitHub 서버 규칙은 브랜치 쓰기만 막고, 이미 있는 두 브랜치 사이의 PR 만들기는 막지 못한다. 그 요청을 막는 자리는 이 판정뿐이다.
// 값은 GitHub 저장소 ID다. 이름을 바꿔도 ID는 그대로이고, 지우고 같은 이름으로 다시 만들면 ID가 바뀐다. 그래서 둘 중 하나만 맞아도 막는다.
const WRITE_BLOCKED: ReadonlyMap<string, number> = new Map([
  ['ukyi-app/homelab-bot', 1424026326], ['ukyi-app/olive', 1461465326],
  ['ukyi-app/homelab-app-template', 1265300299], ['ukyi-app/homelab-bot-ops', 1424026433],
]);
const WRITE_BLOCKED_IDS: ReadonlySet<number> = new Set(WRITE_BLOCKED.values());

// GitHub은 이름의 대소문자를 가리지 않고 끝의 .git을 같은 저장소로 받을 수 있다. 글자만 다른 이름이 다른 저장소로 읽히지 않게 접는다.
export const repositoryKey = (fullName: string): string =>
  fullName.normalize('NFKC').toLowerCase().split('/').map(part => part.trim().replace(/(?:\.git|[.\s])+$/, '')).join('/');

// id를 필수로 받아 ID를 아는 호출이 빠뜨리면 컴파일되지 않게 한다. null은 아직 모른다는 뜻이고, 알게 되는 자리에서 다시 불러야 한다.
export const isWriteBlocked = (fullName: string, id: number | null): boolean =>
  WRITE_BLOCKED.has(repositoryKey(fullName)) || (id !== null && WRITE_BLOCKED_IDS.has(id));

// GitHub 응답을 받고서야 막는 저장소임을 안 경우다. 호출자가 다른 거절과 갈라 답하게 한다.
export class RepositoryBlocked extends Denied {}
