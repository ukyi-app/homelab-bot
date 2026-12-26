// 봇이 GitHub에 쓰지 않는 저장소의 한 원천이다. 올리브 자신과 그 틀·운영 자료라, 올리브가 스스로 바꾸는 PR을 올리지 못하게 한다.
// GitHub 서버 규칙은 브랜치 쓰기만 막고, 이미 있는 두 브랜치 사이의 PR 만들기는 막지 못한다. 그 요청을 막는 자리는 이 판정뿐이다.
// 함정: 이름으로 견준다. 저장소 이름을 바꾸면 새 이름을 여기에 더해야 한다.
const WRITE_BLOCKED: ReadonlySet<string> = new Set([
  'ukyi-app/homelab-bot', 'ukyi-app/olive', 'ukyi-app/homelab-app-template', 'ukyi-app/homelab-bot-ops',
]);

// GitHub은 이름의 대소문자를 가리지 않고 끝의 .git을 같은 저장소로 받을 수 있다. 글자만 다른 이름이 다른 저장소로 읽히지 않게 접는다.
export const repositoryKey = (fullName: string): string =>
  fullName.normalize('NFKC').toLowerCase().split('/').map(part => part.trim().replace(/(?:\.git|[.\s])+$/, '')).join('/');

export const isWriteBlocked = (fullName: string): boolean => WRITE_BLOCKED.has(repositoryKey(fullName));
