import type { RememberedSource } from './briefing.js';
import { learnPullOwner } from './front-learn-pull-state.js';
import { EXPIRY_AGE_MS, knowledgePulls } from './front-remember-expiry.js';
import type { RememberExpiryPorts } from './front-remember-expiry.js';

// 하루 글의 "배운 것" 원본: "기억해 둬"로 올려 관리자의 병합을 기다리는 PR. 스위치(FRONT_REMEMBER)가 켜졌을 때만 만든다(main.ts).
// 어느 PR이 봇의 것인지와 언제 닫는지는 30일 정리와 같은 규칙을 쓴다: 갈라지면 글이 말한 날과 닫는 날이 어긋난다.
// 번호와 만든 때만 돌려준다. 제목, 브랜치와 파일 이름은 글로 가지 않는다.
// 글의 원본 시간 제한(BRIEFING.sourceTimeoutMs)보다 짧게 끊어 늦은 요청이 뒤에 남지 않게 한다. 요청 하나가 아니라 읽기 전체의 시한이다.
const READ_TIMEOUT_MS = 8000;

export function rememberedSource({ db, source, send, now, shutdown }: Pick<RememberExpiryPorts, 'db' | 'source' | 'send' | 'now' | 'shutdown'>): RememberedSource {
  return { async read() {
    const cut = AbortSignal.any([shutdown, AbortSignal.timeout(READ_TIMEOUT_MS)]);
    const { open, ours, full } = await knowledgePulls(source, async (target, init) => {
      cut.throwIfAborted();
      return send(target, { ...init, signal: init?.signal ? AbortSignal.any([cut, init.signal]) : cut });
    }, now);
    // 배운 문장의 PR은 자기 줄이 따로 있고 30일이 지나도 통째로 닫히지 않는다.
    const learned = await learnPullOwner(db);
    const pulls = open.filter(pull => ours(pull) && !learned(pull)).map(pull => {
      const openedAt = Date.parse(pull.created_at);
      return { number: pull.number, openedAt, closesAt: openedAt + EXPIRY_AGE_MS };
    });
    // 가득 찬 목록에 하나도 없으면 없는 것인지 뒤에 있는 것인지 모른다. 없다고 말하지 않는다.
    if (full && !pulls.length) throw new Error('list_full');
    return { pulls, more: full };
  } };
}
