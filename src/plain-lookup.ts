import { Denied, PolicyUnavailable } from './contracts.js';
import type { Scope } from './contracts.js';
import { readSummary } from './read.js';
import type { ReadAdapter } from './read.js';

// 모델 없는 조회(AC-05). 뜻이 분명한 한국어 표현만 (보기, 대상) 고정 표로 잇고, 표에 없는 말은 고르지 않는다(입구의 고정 안내로 간다).
// 자연어 전체를 이해하려 하지 않는다: 대상·기간·진단이 섞인 말은 모델이 맡을 몫이라 여기서 넓혀 잡지 않는다.
// "진행 중 작업" 보기는 없다. 그 답은 현관 입력 기록과 감독 상태에서 읽어야 하고 그 길이 정해지기 전이다.

export type LookupView = 'alive' | 'deployment';
export interface Lookup { view: LookupView; target: { service: string; template: string } | null }

// 대상 낱말: 올리브 자신을 가리키는 말만. 다른 서비스 이름이 오면 표 밖이다.
const SELF = '(?:올리브|너|봇|homelab-bot)';
const ASK = '(?:어때|어때요|알려 ?줘|알려 ?주세요|보여 ?줘|보여 ?주세요)';
// 표의 표현은 정규화한 요청 전체와 맞아야 한다(앞뒤에 다른 말이 붙으면 표 밖).
export const PLAIN_LOOKUPS = Object.freeze([
  // 현관 자신의 상태. 이 답이 나가는 것 자체가 현관이 살아 있다는 뜻이라 조회하지 않는다.
  { view: 'alive', target: null, pattern: new RegExp('^(?:(?:올리브|너) ?)?(?:지금 ?)?살아 ?있(?:어|어요|니|나|나요)$') },
  // 대상은 catalog.ts의 TEMPLATES에 있는 허용 템플릿이어야 한다(시험이 본다). 표시명이 요약의 출처 칸에 실린다.
  { view: 'deployment', target: Object.freeze({ service: 'homelab-bot', template: 'homelab-bot-deployment' }),
    pattern: new RegExp(`^${SELF} ?(?:의 ?)?배포 ?상태(?: ?(?:는|좀))?(?: ?${ASK})?$`) },
] as const);

// 끝의 문장 부호와 겹친 공백만 고른다. 낱말은 바꾸지 않는다.
const normalize = (request: string) => request.trim().replace(/[\s?？!！.~]+$/u, '').replace(/\s+/g, ' ').toLowerCase();
export function plainLookup(request: string): Lookup | undefined {
  const text = normalize(request);
  const row = PLAIN_LOOKUPS.find(entry => entry.pattern.test(text));
  return row && { view: row.view, target: row.target };
}

// 보기의 답 글. 감독 연결은 이 길에서 켜지 않으므로 살아 있는지는 현관 자신의 사실만 말한다(discord.md §1·§9의 고정 안내 꼴).
export const LOOKUP_TEXT = Object.freeze({
  alive: '살아 있어요. 본체는 아직 연결 전이라 부탁은 받을 수 없어요.',
});

// unanswered: 조회 답 대신 입구의 고정 안내로 간다. refused는 정책이 그 서비스를 열지 않음, policy_unavailable은 입구 인가 뒤
// 정책을 다시 읽지 못함, stopping은 종료 기한(front-intake.ts의 cutoff)이다.
export type LookupAnswer = { content: string; services: string[] } | { unanswered: 'refused' | 'policy_unavailable' | 'stopping' };
export class PlainLookup {
  constructor(private readonly reader: Pick<ReadAdapter, 'recent'>) {}
  // 조회기는 정책이 그 서비스를 열지 않으면 Denied, 조회 뒤 정책을 다시 읽지 못하면 PolicyUnavailable을 던진다. 관리자 글은
  // 입구 검사를 이미 지났으므로 답 없이 버리지 않고 관측값을 버린 채 입구의 고정 안내로 보낸다. Gateway는 같은 이벤트를 다시 주지 않아
  // 여기서 던지면 그 물음에는 끝내 답이 없다. 고정 안내도 게시 직전에 정책을 다시 보므로 읽지 못하는 동안은 나가지 않는다.
  async answer(actor: string, scope: Scope, lookup: Lookup): Promise<LookupAnswer> {
    if (!lookup.target) return { content: LOOKUP_TEXT.alive, services: [] };
    try {
      const result = await this.reader.recent(actor, scope, lookup.target);
      // 행의 자유 글(untrusted)은 요약에 싣지 않는다. 실린 값도 발송 직전에 공통 공개 검사를 다시 지난다.
      return { content: readSummary(result), services: result.status === 'unregistered' ? [] : [result.service] };
    } catch (error) {
      if (error instanceof Denied) return { unanswered: 'refused' };
      if (error instanceof PolicyUnavailable) return { unanswered: 'policy_unavailable' };
      throw error;
    }
  }
}
