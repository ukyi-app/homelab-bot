// 접수가 던진 관리자의 말과, 접수가 기다리지 않는 처리기가 끝내 답을 적지 못한 말을 센다. 그 이벤트는 다시 오지 않고 관리자에게 아무 표시도 없으므로 여기서만 드러난다.
// 뜻은 "받지 못했거나, 받았는지 모름"이다: 접수가 커밋되고 응답만 잃어도 하나 오른다.
// DB를 읽지 않는다: DB가 끊긴 때의 말도 세어야 한다. 그래서 봇을 부르지 않은 말인지, 올리브가 받지 않는 채널의 말인지도 가리지 못하고 함께 센다.
import { z } from 'zod';
import { Denied } from './contracts.js';
import { ackFailureReason } from './discord.js';
import { personWord } from './discord-protocol.js';
import type { Log } from './log.js';
import type { Policy } from './policy.js';

// 같은 이벤트가 또 와도 말마다 하나만 세려고 기억하는 메시지 ID의 수. 넘으면 오래된 것부터 잊는다.
const REMEMBERED = 1000;

export class FrontDroppedWords {
  private total = 0;
  private readonly counted = new Set<string>();
  constructor(private readonly policy: Pick<Policy, 'owner' | 'guild' | 'dmEnabled'>, private readonly log: Log) {}
  failed(raw: unknown, error: unknown): void {
    if (error instanceof Denied || error instanceof z.ZodError) return;
    const word = personWord(raw);
    if (!word || word.author !== this.policy.owner) return;
    if (word.guild === null ? this.policy.dmEnabled !== true : word.guild !== this.policy.guild) return;
    this.count(word.id, error);
  }
  // 접수를 지난 말은 권한과 대화 범위를 이미 봤으므로 바로 부른다. 접수가 던진 말과 같은 글이면 하나다.
  count(messageId: string, error: unknown): void {
    if (this.counted.has(messageId)) return;
    this.counted.add(messageId);
    if (this.counted.size > REMEMBERED) this.counted.delete(this.counted.values().next().value!);
    this.total++;
    this.log('front_word_dropped', { reason: ackFailureReason(error) });
  }
  metrics(): string { return `homelab_bot_front_words_dropped_total ${this.total}\n`; }
}
