import { z } from 'zod';
import { Denied, DiscordRejected, DiscordUnauthorized, RateLimited } from './contracts.js';
import type { Clock, EventInput } from './contracts.js';
import { ackFailureReason, gatewayMessage, hasMarker } from './discord.js';
import type { AckOutcome, DiscordRest } from './discord.js';
import type { RestWatch } from './discord-rest-watch.js';
import { checkOutbound, finalPayload, openOutbound, OUTBOUND_RULES_REVISION, sendOutbound } from './outbound.js';
import type { OutboundBytes } from './outbound.js';
import { parseFrontButton, PRESS_ANSWER_MS, PressUnanswered } from './front-buttons.js';
import type { Drawn, FrontButtons } from './front-buttons.js';
import { PROPOSAL_BUTTONS } from './proposals.js';
import { QUESTION_PICK_BUTTON } from './question-pick.js';
import { PUBLISH_BUTTON } from './change-commands.js';
import { SESSION_KEY_BUTTON } from './external-task-commands.js';
import { CHANGE_CHOICE_BUTTON, CHANGE_DIRECT_BUTTON } from './change-question.js';
import type { Policy } from './policy.js';

// 기한 없는 REST(게시·대조·history 복구·명령 등록·gateway URL·typing)의 전송 제한. 1초 일괄 제한은 재시작 직후
// 복구 GET을 시간 초과로 실패시킨다(S16). 이 호출들은 게시 lease·복구 lease(각 30초)나 별도 루프 안에서 돌아 몇 초를 기다려도
// 계약이 깨지지 않는다. 늘리면 한 요청이 막혔을 때 그 루프의 한 바퀴만 길어진다.
export const DISCORD_REST_TIMEOUT_MS = 5000;
// Gateway dispatch 안에서 부르는 REST(이벤트의 채널 조회, 일반 메시지 👀 리액션과 그 대체 게시)의 제한.
// dispatch는 이벤트를 하나씩 처리하므로 여기서 오래 기다리면 뒤에 밀린 상호작용이 3초 첫 응답 기한을 놓친다.
// 실패한 메시지는 되찾지 못한다: 관리자의 말이면 세어 드러내기만 한다(front-dropped-words.ts).
export const DISCORD_DISPATCH_REST_TIMEOUT_MS = 1000;
// expiresAt: 상호작용 callback의 절대 기한. 남은 시간 전체가 제한이다(상한 없음, 기한 자체가 상한).
// timeoutMs: 기한 없는 요청의 짧은 제한. 둘 다 없으면 DISCORD_REST_TIMEOUT_MS.
export interface DiscordRequestOptions { expiresAt?: number; timeoutMs?: number }
// POST·PATCH 본문은 OutboundBytes(발송 한 길 src/outbound.ts를 지난 바이트)만 받는다. 다른 본문은 discordHttpApi가 보내지 않는다.
export interface DiscordApi {
  request(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown, options?: DiscordRequestOptions): Promise<unknown>;
}
const ChannelSchema = z.object({ id: z.string(), type: z.number(), parent_id: z.string().nullable().optional(), guild_id: z.string().optional() });
const MessageSchema = z.object({ id: z.string(), channel_id: z.string(), guild_id: z.string().optional(),
  author: z.object({ id: z.string(), bot: z.boolean().optional() }), webhook_id: z.string().optional(),
  content: z.string().optional(), mentions: z.array(z.object({ id: z.string() })).optional(),
  // 답장 참조는 ID와 작성자만 읽는다. 본문은 Discord가 준 사본이 아니라 outbox의 게시 확정 본문을 쓴다(ARCHITECTURE §13).
  referenced_message: z.object({ id: z.string(), author: z.object({ id: z.string() }) }).nullable().optional(),
  // 관리자 요청인지 가르는 칸(requestFrame). 값은 읽기만 하고 본문 사본(message_snapshots의 message)은 쓰지 않는다.
  type: z.number().optional(), message_reference: z.object({ type: z.number().optional(), message_id: z.string().optional() }).nullable().optional(),
  message_snapshots: z.array(z.unknown()).nullable().optional(),
  // 고친 적이 없으면 null이다. 있는지만 본다.
  edited_timestamp: z.unknown().optional(),
  // 우리가 보낸 값만 읽는다. 사람의 글에는 그 사람의 클라이언트가 정한 값(문자열이나 정수)이 오므로 형을 좁히면 그 글을 통째로 버리게 된다.
  nonce: z.unknown().optional() });
// Discord 메시지 종류 DEFAULT 0·REPLY 19만 사람이 쓴 글이다. 고정·스레드 생성·스레드 시작 글 같은 시스템 글은 요청이 아니다.
const REQUEST_TYPES: ReadonlySet<number> = new Set([0, 19]);
// 메시지 참조 종류 FORWARD(1). 전달은 다른 글을 그 시점 사본(message_snapshots)으로 싣는다. type이 없으면 DEFAULT(0, 답장)다.
// 근거: Discord 문서 Message Resource의 Message Reference Types·Message Snapshot Object.
const FORWARD_REFERENCE = 1;
// 사람이 직접 쓴 글만 관리자 요청 후보다. 전달 글은 쓴 사람이 관리자여도 남의 글을 옮긴 자료라 요청으로 보지 않는다.
// 다른 사람 글에 단 답장(참조 type 0)은 요청이다.
export function requestFrame(frame: Pick<z.infer<typeof MessageSchema>, 'type' | 'message_reference' | 'message_snapshots'>): boolean {
  if (frame.type !== undefined && !REQUEST_TYPES.has(frame.type)) return false;
  if (frame.message_reference?.type === FORWARD_REFERENCE) return false;
  return !frame.message_snapshots?.length;
}
const byPerson = (frame: z.infer<typeof MessageSchema>): boolean => !frame.author.bot && !frame.webhook_id && requestFrame(frame);
// 이벤트만 보고 아는 것: 사람이 직접 쓴 글이면 그 ID와 작성자와 서버(DM이면 null). 봇과 webhook의 글, 시스템 글, 전달 글, 꼴이 틀린 이벤트는 undefined다.
export function personWord(raw: unknown): { id: string; author: string; guild: string | null } | undefined {
  const { data: frame } = MessageSchema.safeParse(raw);
  return frame && byPerson(frame) ? { id: frame.id, author: frame.author.id, guild: frame.guild_id ?? null } : undefined;
}
// 대화 한 쪽에서 고른 글. person은 사람이 직접 쓴 글(requestFrame), own은 이 봇이 게시한 글이다.
export interface PickedMessage { authorId: string; person: boolean; own: boolean; content: string }
// count는 쪽에 있던 글 수, oldest는 그 가운데 가장 오래된 글의 ID다(더 오래된 글이 쪽 밖에 있을 수 있는지 가른다).
export interface PickedPage { count: number; oldest: string | null; messages: ReadonlyMap<string, PickedMessage> }
export const DISCORD_PAGE_MAX = 100;
// 이 봇이 올린 글 하나. repliesTo는 답장한 글의 ID이고, 답장이 아니면 null이다.
export interface OwnPost { id: string; content: string; repliesTo: string | null }
// complete는 범위의 끝까지 봤다는 뜻이다. 아니면 posts 밖에 글이 더 있을 수 있다.
export interface OwnPosts { complete: boolean; posts: OwnPost[] }
export const OWN_POST_PAGES = 10;
const MESSAGE_ID = /^\d{1,20}$/;
// 버튼 누름(상호작용 종류 3). 어느 버튼인지부터 읽고, 받는 버튼일 때만 토큰과 누른 사람을 읽는다.
const PressedSchema = z.object({ type: z.literal(3), data: z.object({ custom_id: z.string() }) });
const PressSchema = z.object({ id: z.string(), token: z.string(), channel_id: z.string(), guild_id: z.string().nullable().optional(),
  member: z.object({ user: z.object({ id: z.string() }) }).optional(), user: z.object({ id: z.string() }).optional(), message: z.object({ id: z.string() }) });
const SourceSchema = z.object({ id: z.string(), thread: z.object({ id: z.string() }).nullable().optional() });
// 버튼 custom_id 허용 목록. custom_id는 `이름` 또는 `이름:대상`이고 parts는 ':'로 나눈 칸 수다(정확히 그 수만 받는다).
// route는 수신(DiscordIngress.receive)의 처리 분기다: control은 '/' 제어와 같은 경로, proposal은 실행 확인(src/proposals.ts),
// publish는 변경 게시 승인(src/change-commands.ts, '/change-publish'와 같은 승인 경로),
// session-key는 세션 연결 "키 보기"(src/external-task-commands.ts), change-question은 변경 질문의 선택지·"직접 답하기"(src/change-question.ts).
// 게시자도 이 표로 보낼 버튼을 대조한다. 누름으로 받는 버튼은 여기가 아니라 front-buttons.ts의 표에 있다. Discord custom_id 상한은 100자다.
export const BUTTONS = Object.freeze([
  { name: 'list', parts: 1, route: 'control' },
  { name: 'stop', parts: 1, route: 'control' },
  { name: 'resume', parts: 1, route: 'control' },
  { name: 'cancel', parts: 2, route: 'control' },
  { name: PROPOSAL_BUTTONS.yes, parts: 2, route: 'proposal' },
  { name: PROPOSAL_BUTTONS.no, parts: 2, route: 'proposal' },
  { name: QUESTION_PICK_BUTTON, parts: 2, route: 'question' },
  { name: PUBLISH_BUTTON, parts: 2, route: 'publish' },
  { name: SESSION_KEY_BUTTON, parts: 2, route: 'session-key' },
  { name: CHANGE_CHOICE_BUTTON, parts: 2, route: 'change-question' },
  { name: CHANGE_DIRECT_BUTTON, parts: 2, route: 'change-question' },
] as const);
export type ButtonRoute = typeof BUTTONS[number]['route'];
export const CUSTOM_ID_MAX = 100;
// 표에 있는 버튼이면 그 줄과 나눈 칸을 돌려준다. 빈 칸·상한 초과·칸 수 불일치는 받지 않는다.
export function parseButton(customId: string | undefined): { route: ButtonRoute; parts: string[] } | undefined {
  if (customId === undefined || customId.length > CUSTOM_ID_MAX) return;
  const parts = customId.split(':');
  const row = BUTTONS.find(button => button.name === parts[0]);
  if (!row || parts.length !== row.parts || parts.some(value => !value)) return;
  return { route: row.route, parts };
}
export const buttonAllowed = (customId: string) => parseButton(customId) !== undefined;
export const buttonRoute = (name: string | undefined): ButtonRoute | undefined => BUTTONS.find(button => button.name === name)?.route;
const part = encodeURIComponent;
const ownReaction = (channel: string, message: string, emoji: string) =>
  `/channels/${part(channel)}/messages/${part(message)}/reactions/${part(emoji)}/@me`;
const RECEIVED = '👀';
const DISPATCH = { timeoutMs: DISCORD_DISPATCH_REST_TIMEOUT_MS };
export class DiscordProtocol implements DiscordRest {
  constructor(private readonly api: DiscordApi, private readonly botId: string, private readonly now: Clock = Date.now,
    // 자기 글의 이벤트가 실어 온 nonce를 받는 자리. 이벤트 차례 안에서 부르므로 기다리는 일을 하지 않는 것만 넘긴다.
    private readonly own?: { seen(message: { id: string; channel: string; nonce: unknown }): void },
    // 이 서버의 두 채널에 온 말은 Discord에 채널을 묻지 않고 일반 채널로 받는다. 없으면 말마다 묻는다.
    private readonly policy?: Pick<Policy, 'guild' | 'conversationChannel' | 'notificationChannel'>,
    // 버튼 누름을 처리하는 쪽과 응답만의 전송. 없으면 상호작용을 모두 닫는다.
    private readonly buttons?: { desk: FrontButtons; api: DiscordApi }) {}
  private async channel(id: string, options?: DiscordRequestOptions) {
    const c = ChannelSchema.parse(await this.api.request('GET', `/channels/${part(id)}`, undefined, options));
    if (c.id !== id) throw new Denied();
    return { type: c.type, parent_id: c.parent_id ?? undefined, guild_id: c.guild_id };
  }
  // 현관의 Discord 수신. 메시지와, 스위치를 켰을 때 front-buttons.ts의 표에 있는 버튼의 누름만 받는다.
  // '/' 명령과 그 밖의 버튼은 토큰을 읽기 전에 닫아 어느 처리기에도 닿지 않고 응답(callback)도 나가지 않는다. 버튼을 켜지 않았으면 내용도 읽지 않는다.
  async gateway(type: 'MESSAGE_CREATE' | 'INTERACTION_CREATE', raw: unknown, intake: { receive(input: EventInput): Promise<unknown> }): Promise<void> {
    if (type !== 'MESSAGE_CREATE') return this.press(raw);
    const frame = MessageSchema.parse(raw);
    if (frame.author.id === this.botId && !frame.webhook_id) this.own?.seen({ id: frame.id, channel: frame.channel_id, nonce: frame.nonce });
    if (!byPerson(frame)) return;
    // 조회 하나가 늦으면 아직 어디에도 적히지 않은 말이 사라진다. 허용된 곳인지는 어느 쪽이든 입구가 PolicyGate.authorize로 정한다.
    // 종류가 바뀐 것은 여기서 알 수 없고 front-channel-check.ts가 드러낸다.
    const { policy } = this;
    const known = policy !== undefined && frame.guild_id === policy.guild && [policy.conversationChannel, policy.notificationChannel].includes(frame.channel_id);
    await intake.receive(await gatewayMessage(frame, this.botId, async id => known ? { type: 0, guild_id: policy.guild } : this.channel(id, DISPATCH)));
  }
  private async press(raw: unknown): Promise<void> {
    if (!this.buttons) throw new Denied();
    const receivedAt = this.now();
    const { desk } = this.buttons;
    const pressed = PressedSchema.safeParse(raw).data;
    const button = pressed && parseFrontButton(pressed.data.custom_id, desk.on);
    const frame = button && PressSchema.safeParse(raw).data;
    const actorId = frame?.member?.user.id ?? frame?.user?.id;
    if (!button || !frame || !actorId) throw new Denied();
    const drawn = await desk.press({ id: frame.id, token: frame.token, actorId, channelId: frame.channel_id, guildId: frame.guild_id ?? null,
      messageId: frame.message.id, button, receivedAt }).catch((error: unknown) => {
        // 처리하는 쪽은 토큰이 든 누름을 받으므로 그 오류를 그대로 내지 않는다.
        if (error instanceof Denied || error instanceof z.ZodError || error instanceof DiscordRejected) throw new Denied();
        throw new Error('front_button_failed');
      });
    try { await this.redraw(frame, drawn, receivedAt + PRESS_ANSWER_MS, this.buttons.api); }
    catch (error) {
      // 결과는 이미 DB에 있다. 이것까지 실패해도 던지는 것은 응답의 실패 하나다.
      await drawn.unanswered?.().catch(() => {});
      throw new PressUnanswered(ackFailureReason(error));
    }
  }
  // 누른 글을 그 자리에서 다시 그린다. 누름 하나에 한 번만 보내고, 기한이 지났으면 보내지 않는다.
  // 영속 행이 없는 글이라 묶을 정책 판은 검사 규칙의 판이다. 누른 사람과 글은 처리하는 쪽이 이미 봤다.
  private async redraw(frame: { id: string; token: string }, drawn: Drawn, expiresAt: number, api: DiscordApi): Promise<void> {
    const payload = finalPayload({ kind: 'discord-interaction', interaction: frame.id, token: frame.token }, { type: 7, data: drawn.kind === 'buttons'
      ? { components: drawn.rows } : { content: drawn.content, allowed_mentions: { parse: [] }, components: drawn.rows } });
    await sendOutbound(payload, checkOutbound(payload, { policyRevision: OUTBOUND_RULES_REVISION }), { revision: () => OUTBOUND_RULES_REVISION,
      ledger: { admit: async () => true }, wire: { wire: async (method, path, body) => {
        if (this.now() >= expiresAt) throw new Error('interaction_expired');
        return api.request(method, path, body, { expiresAt });
      } } });
  }
  async acknowledge(event: EventInput, content: string, options: Parameters<DiscordRest['acknowledge']>[2]): Promise<AckOutcome | void> {
    // 명령과 옛 버튼은 받지 않으므로 답할 토큰이 없다.
    if (event.kind !== 'message') throw new Denied();
    // 일반 메시지는 원문에 👀만 단다. 텍스트 ACK는 대화를 덮는다. 같은 봇·메시지·emoji의 PUT은 다시 해도 하나다.
    try {
      await this.api.request('PUT', ownReaction(event.scope.channel, event.id, RECEIVED), undefined, DISPATCH);
      return;
    } catch (error) {
      // 403/404는 채널에 Add Reactions·Read Message History가 없거나 원문이 지워진 경우다. 수신 신호가 아예 없지 않게
      // 기존 텍스트 ACK로 한 번만 대체한다. 429·일시 오류는 그대로 던져 호출자가 rate limit을 기록하게 한다.
      if (!(error instanceof DiscordRejected) || error.status === 400) throw error;
      // 대체 글도 발송 한 길로 간다. 영속 행이 없는 글이라 정책 판은 호출자가 방금 본 판(options.revision, 없으면 검사 규칙의 판)이고,
      // 같은 글 두 번은 Discord의 enforce_nonce(수신 이벤트 ID)가 막는다.
      const { revision = OUTBOUND_RULES_REVISION, ...shown } = options;
      const payload = finalPayload({ kind: 'discord-message', channel: event.scope.channel },
        { content, nonce: event.id, enforce_nonce: true, ...shown });
      await sendOutbound(payload, checkOutbound(payload, { policyRevision: revision }), { revision: () => revision,
        ledger: { admit: async () => true }, wire: { wire: (method, path, body) => this.api.request(method, path, body, DISPATCH) } });
      return { fallback: error.status };
    }
  }
  // 반응 상태 동기화(게시 루프)에서 부른다. dispatch 밖이라 기본 제한이다. 같은 봇·메시지·emoji의 PUT·DELETE는 다시 해도 결과가 같다.
  async addReaction(channel: string, message: string, emoji: string): Promise<void> {
    await this.api.request('PUT', ownReaction(channel, message, emoji));
  }
  // 경로가 늘 @me라 다른 사람의 반응은 지울 수 없다. 남의 반응을 지우는 경로(.../reactions/{emoji}/{user})는 두지 않는다.
  async removeOwnReaction(channel: string, message: string, emoji: string): Promise<void> {
    await this.api.request('DELETE', ownReaction(channel, message, emoji));
  }
  // 발송 한 길(src/outbound.ts)의 전송 자리. 경로와 바이트는 그 파일이 정하고 여기서는 그대로 넘긴다.
  async wire(method: 'POST' | 'PATCH', path: string, body: OutboundBytes): Promise<unknown> {
    if (openOutbound(body, method, path) === undefined) throw new Denied();
    return this.api.request(method, path, body);
  }
  async findDelivery(channel: string, marker: string, kind: 'message' | 'thread', from?: string): Promise<{ id: string } | undefined> {
    // 메시지에서 여는 스레드는 그 메시지에 이미 스레드가 달렸는지(message.thread)로 대조한다. 원문이 지워졌으면 404가 그대로 올라간다.
    if (kind === 'thread' && from !== undefined) {
      const message = SourceSchema.parse(await this.api.request('GET', `/channels/${part(channel)}/messages/${part(from)}`));
      return message.id === from && message.thread ? { id: message.thread.id } : undefined;
    }
    if (kind === 'thread') {
      const c = await this.channel(channel);
      if (!c.guild_id) throw new Denied();
      const threads = z.object({ threads: z.array(z.object({ id: z.string(), parent_id: z.string(), name: z.string() })) });
      const active = threads.parse(await this.api.request('GET', `/guilds/${part(c.guild_id)}/threads/active`));
      const archived = threads.parse(await this.api.request('GET', `/channels/${part(channel)}/threads/archived/public?limit=100`));
      return [...active.threads, ...archived.threads].find(t => t.parent_id === channel && (t.name === `homelab-${marker}` || t.name.endsWith(` homelab-${marker}`)));
    }
    let before = '';
    for (let page = 0; page < 10; page++) {
      const messages = z.array(MessageSchema).parse(await this.api.request('GET', `/channels/${part(channel)}/messages?limit=100${before ? `&before=${part(before)}` : ''}`));
      const found = messages.find(m => m.author.id === this.botId && m.content !== undefined && hasMarker(m.content, marker));
      if (found) return found;
      if (messages.length < 100) return;
      before = messages[messages.length - 1]!.id;
    }
  }
  // after 뒤부터 until까지 이 봇이 올린 글. webhook 글, 고친 글, 시스템 글, 전달 글은 뺀다. take는 요청마다 먼저 부르고 거짓이면 멈춘다.
  // after를 주면 Discord는 그 뒤의 가장 가까운 글부터 한 쪽을 준다. 쪽 안의 차례에는 기대지 않는다.
  async ownPosts(channel: string, after: string, until: string, take: () => boolean): Promise<OwnPosts> {
    const posts: OwnPost[] = [];
    const end = BigInt(until);
    let cursor = BigInt(after);
    for (let page = 0; page < OWN_POST_PAGES; page++) {
      if (!take()) return { complete: false, posts };
      const messages = z.array(MessageSchema).parse(await this.api.request('GET', `/channels/${part(channel)}/messages?limit=${DISCORD_PAGE_MAX}&after=${cursor}`));
      let newest = cursor;
      for (const m of messages) {
        if (!MESSAGE_ID.test(m.id)) return { complete: false, posts };
        const id = BigInt(m.id);
        if (id > newest) newest = id;
        if (id > end || m.channel_id !== channel || m.author.id !== this.botId || m.webhook_id || m.edited_timestamp || !requestFrame(m)) continue;
        posts.push({ id: m.id, content: m.content ?? '', repliesTo: m.message_reference?.message_id ?? null });
      }
      if (messages.length < DISCORD_PAGE_MAX || newest >= end) return { complete: true, posts };
      if (newest === cursor) return { complete: false, posts };
      cursor = newest;
    }
    return { complete: false, posts };
  }
  // before보다 앞의 글 한 쪽에서 wanted에 든 글만 돌려준다. 나머지 글은 여기서 버려 부른 쪽에 닿지 않는다.
  // Discord는 최신부터 준다. Read Message History 권한이 없으면 거절하지 않고 빈 목록을 준다(Discord 문서 Get Channel Messages).
  // Gateway 이벤트 차례 안에서 부르므로 짧은 제한을 쓴다.
  async pickMessages(channel: string, before: string, wanted: ReadonlySet<string>): Promise<PickedPage> {
    const page = z.array(MessageSchema).parse(await this.api.request('GET',
      `/channels/${part(channel)}/messages?limit=${DISCORD_PAGE_MAX}&before=${part(before)}`, undefined, DISPATCH));
    const messages = new Map<string, PickedMessage>();
    for (const m of page) {
      if (!wanted.has(m.id) || m.channel_id !== channel) continue;
      messages.set(m.id, { authorId: m.author.id, person: !m.author.bot && !m.webhook_id && requestFrame(m),
        own: m.author.id === this.botId && !m.webhook_id, content: m.content ?? '' });
    }
    return { count: page.length, oldest: page.at(-1)?.id ?? null, messages };
  }
  // 이 봇이 쓴 그 글이 아직 있는가. 지워졌으면(404) false다. 권한이 없거나 늦으면 던진다: 확인하지 못한 것을 없음으로 답하지 않는다.
  // Gateway 이벤트 차례 안에서 부르므로 짧은 제한을 쓴다.
  async messageStands(channel: string, message: string): Promise<boolean> {
    try {
      const found = MessageSchema.parse(await this.api.request('GET', `/channels/${part(channel)}/messages/${part(message)}`, undefined, DISPATCH));
      return found.id === message && found.author.id === this.botId && !found.webhook_id;
    } catch (error) {
      if (error instanceof DiscordRejected && error.status === 404) return false;
      throw error;
    }
  }
  async history(channel: string, after: string | null, limit: 100): Promise<EventInput[]> {
    const metadata = await this.channel(channel);
    // after selects the nearest newer page; omit it and Discord selects the latest page instead.
    const messages = z.array(MessageSchema).parse(await this.api.request('GET', `/channels/${part(channel)}/messages?limit=${limit}&after=${part(after ?? '0')}`));
    return Promise.all(messages.map(m => gatewayMessage({ ...m, guild_id: metadata.guild_id }, this.botId, async () => metadata)));
  }
}

// Discord의 오류 본문. 칸의 오류는 errors 아래 그 칸 이름의 _errors에 든다(Discord 문서 "Error Messages").
// 함정: 이 칸의 다른 코드는 기록을 읽을 권한이 없거나 답장할 수 없는 글이라는 뜻이라 대상이 없는 것이 아니다.
const REPLY_GONE: ReadonlySet<string> = new Set(['MESSAGE_REFERENCE_UNKNOWN_MESSAGE', 'REPLIES_UNKNOWN_MESSAGE']);
const UNKNOWN_MESSAGE = 10008;
const RejectedSchema = z.object({ code: z.number(), errors: z.object({ message_reference: z.object({ _errors: z.array(z.object({ code: z.string() })) }) }).optional().catch(undefined) });
const StrictReplySchema = z.object({ message_reference: z.object({ fail_if_not_exists: z.literal(true) }) });
// 거절이 답장할 글이 없어서인가. 본문을 읽지 못하거나 모르는 꼴이면 false다: 모르는 까닭을 없음으로 답하지 않는다.
async function replyGone(sent: string | undefined, response: Response): Promise<boolean> {
  try {
    if (sent === undefined || !StrictReplySchema.safeParse(JSON.parse(sent)).success) return false;
    const { code, errors } = RejectedSchema.parse(await response.json());
    return code === UNKNOWN_MESSAGE || errors?.message_reference._errors.some(error => REPLY_GONE.has(error.code)) === true;
  } catch { return false; }
}

// watch: 요청이 어디서 멈췄는지 남기는 쪽(discord-rest-watch.ts). 없으면 그대로 돌린다.
export function discordHttpApi(token: string, send: typeof fetch, now: Clock = Date.now, watch: RestWatch = run => run()): DiscordApi {
  let halted = false;
  return { async request(method, path, body, options) {
    if (halted) throw new DiscordUnauthorized();
    if (!path.startsWith('/') || path.includes('..')) throw new Denied();
    // 글을 만드는 쓰기(POST·PATCH 본문)는 발송 한 길을 지난 바이트만 보낸다. typing처럼 본문 없는 POST는 그대로다.
    const sealed = openOutbound(body, method, path);
    if ((method === 'POST' || method === 'PATCH') && body !== undefined && sealed === undefined) throw new Denied();
    let limit = options?.timeoutMs ?? DISCORD_REST_TIMEOUT_MS;
    if (options?.expiresAt !== undefined) {
      limit = Math.floor(options.expiresAt - now());
      if (limit <= 0) throw new Error('interaction_expired');
    }
    return watch(async () => {
      const response = await send(`https://discord.com/api/v10${path}`, { method, redirect: 'error',
        headers: { authorization: `Bot ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : sealed ?? JSON.stringify(body), signal: AbortSignal.timeout(limit) });
      if (response.status === 401) { halted = true; throw new DiscordUnauthorized(); }
      if (response.status === 429) {
        const error = z.object({ retry_after: z.number().finite().nonnegative(), global: z.boolean().optional() }).parse(await response.json());
        throw new RateLimited(Math.ceil(error.retry_after * 1000), error.global === true, response.headers.get('x-ratelimit-bucket') ?? undefined);
      }
      if (response.status === 400 || response.status === 403 || response.status === 404) throw new DiscordRejected(response.status, await replyGone(sealed, response));
      if (!response.ok) throw new Error('discord_request_failed');
      return response.status === 204 ? undefined : response.json();
    });
  } };
}
