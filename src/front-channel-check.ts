// 정책의 두 채널이 지금도 우리 서버의 일반 텍스트 채널인지 물어 게이지로 낸다. 두 채널의 말은 종류를 묻지 않고 받으므로(discord-protocol.ts의 gateway)
// 지워지거나 종류가 바뀐 것은 여기서만 드러난다. 보기만 한다: 결과가 어떻든 접수와 게시를 막지 않는다.
import { z } from 'zod';
import { DiscordRejected } from './contracts.js';
import type { DiscordApi } from './discord-protocol.js';
import type { Log } from './log.js';
import type { Policy } from './policy.js';

export const CHANNEL_CHECK_MS = 3_600_000;
const Answer = z.object({ type: z.number(), guild_id: z.string().optional() });
type Verdict = 'usable' | 'type' | 'guild' | 'forbidden' | 'not_found';

export class FrontChannelCheck {
  private readonly seen = new Map<string, Verdict>();
  private next = 0;
  constructor(private readonly policy: Pick<Policy, 'guild' | 'conversationChannel' | 'notificationChannel'>, private readonly api: DiscordApi,
    private readonly log: Log, private readonly everyMs = CHANNEL_CHECK_MS) {}
  // 새 READY. 다음 바퀴가 시각을 기다리지 않고 묻는다.
  ready(): void { this.next = 0; }
  async step(): Promise<boolean> {
    if (performance.now() < this.next) return false;
    this.next = performance.now() + this.everyMs;
    const places = Object.entries({ conversation: this.policy.conversationChannel, notification: this.policy.notificationChannel });
    await Promise.all([...new Set(places.map(([, id]) => id))].map(async id => {
      const verdict = await this.look(id);
      for (const [channel] of verdict ? places.filter(place => place[1] === id) : []) {
        if (this.seen.get(channel) !== verdict && verdict !== 'usable') this.log('front_channel_changed', { channel, reason: verdict });
        this.seen.set(channel, verdict!);
      }
    }));
    return false;
  }
  // undefined는 알 수 없음(시간 초과, 429, 5xx, 401, 꼴이 다른 답)이다. 부른 쪽은 앞 값을 둔다.
  private async look(id: string): Promise<Verdict | undefined> {
    try {
      const answer = Answer.parse(await this.api.request('GET', `/channels/${encodeURIComponent(id)}`));
      return answer.type !== 0 ? 'type' : answer.guild_id !== this.policy.guild ? 'guild' : 'usable';
    } catch (error) {
      if (!(error instanceof DiscordRejected) || error.status === 400) return undefined;
      return error.status === 403 ? 'forbidden' : 'not_found';
    }
  }
  // 한 번도 알지 못한 채널은 내지 않는다.
  metrics(): string {
    return [...this.seen].map(([channel, verdict]) => `homelab_bot_front_channel_usable{channel="${channel}"} ${Number(verdict === 'usable')}\n`).join('');
  }
}
