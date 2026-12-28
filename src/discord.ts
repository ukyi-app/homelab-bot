import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DEFAULTS, Denied, DiscordRejected, DiscordUnauthorized, HistoryGap, PolicyUnavailable, RateLimited, ScopeSchema } from './contracts.js';
import type { EventInput, Scope } from './contracts.js';
import { controlText, taskLaneClosedText } from './control-format.js';
import { lockAlertAdmission } from './alert-diagnosis.js';
import { alertThreadName, storedAlert } from './alert-threads.js';
import { resendFiring, resentOpening } from './alerts.js';
import { errorInfo, jsonLog } from './log.js';
import type { Log } from './log.js';
import { CHANGE_TEXT, PUBLISH_TEXT } from './change-commands.js';
import type { ChangeCommand, ChangeCommandHandler } from './change-commands.js';
import { SESSION_KEY_TEXT } from './external-task-commands.js';
import type { ExternalTaskCommand, ExternalTaskCommandHandler } from './external-task-commands.js';
import { MEMORY_GUIDE } from './memory-commands.js';
import type { MemoryCommand, MemoryCommandHandler } from './memory-commands.js';
import type { Policy, PolicyGate } from './policy.js';
import { buttonAllowed, buttonRoute, parseButton } from './discord-protocol.js';
import { previewWithoutButton } from './change-runtime.js';
import { CHAT_TASK_TEXT } from './chat-task-text.js';
import { bindProposalHandlers, PROPOSAL_BUTTONS, PROPOSAL_TEXT, pressProposal, publicRunResult } from './proposals.js';
import { finishProposalRun, withdrawRunResult } from './proposal-retention.js';
import { chooseNextAnswer, deferInGap, offerAnswer, pressQuestionPick, sealsNextMessage } from './question-pick.js';
import { CHANGE_DIRECT_BUTTON, pressChangeQuestion } from './change-question.js';
import type { ChangeQuestionPress } from './change-question.js';
import { moveReactions, ReactionSync, recordReceived, settleReactions } from './reactions.js';
import { checkOutbound, finalPayload, OutboundRefused, sendOutbound, sentId } from './outbound.js';
import { needsRef, shownDigest } from './sent-lookup.js';
import type { Found, Post, SentLookup } from './sent-lookup.js';
import { discordScan } from './public-check.js';
import { BRIEFING } from './briefing.js';
import type { OutboundBytes, OutboundTarget } from './outbound.js';
import { ALERT_POST_KEY, APPROVAL_CARD_KEY, LaneClosed } from './store.js';
import type { Delivery, OutboxButton, Store } from './store.js';
import type { TaskCommandHandler } from './task-commands.js';

// 일반 메시지 수신 표시가 리액션 대신 텍스트로 대체됐을 때의 거부 상태(권한 점검 신호).
export interface AckOutcome { fallback: 403 | 404 }
// parse는 늘 비운다(everyone·역할·이름 파싱 없음). users는 owner 호출 글에서 owner 한 사람만, replied_user는 답장 알림을 끈다.
// Discord는 parse와 users를 함께 받지만 parse에 'users'가 있으면 거부한다(parse가 비어 있으면 괜찮다).
export interface AllowedMentions { parse: never[]; users?: [string]; replied_user?: false }
// 버튼 한 줄(Discord action row type 1, button type 2). style 1 primary, 2 secondary.
export interface ButtonRow { type: 1; components: { type: 2; style: 1 | 2; label: string; custom_id: string }[] }
// 게시자가 만드는 최종 본문의 꼴. 바이트로 굳혀 발송 한 길(src/outbound.ts)로만 보낸다.
// 메시지에서 여는 스레드(from)는 Discord가 type을 받지 않는다. 그 스레드의 ID는 원 메시지 ID와 같고 한 메시지에 하나만 열린다.
export type DiscordThreadBody = { name: string; type: 11; auto_archive_duration: 1440 } | { name: string; auto_archive_duration: 1440 };
export interface DiscordMessageBody { content: string; nonce: string; enforce_nonce: true; allowed_mentions: AllowedMentions;
  message_reference?: { message_id: string; fail_if_not_exists: false }; components?: ButtonRow[] }
export interface DiscordEditBody { content: string; allowed_mentions: { parse: never[] } }
export interface DiscordRest {
  // update: 버튼 상호작용에 답하며 그 버튼이 달린 글을 content로 바꾸고 버튼을 모두 없앤다(callback type 7). 버튼에만 쓴다.
  // revision: 호출자가 응답 직전에 본 정책 판. 대체 글이 발송 한 길에서 이 판에 묶인다. 없으면 검사 규칙의 판에만 묶인다.
  acknowledge(event: EventInput, content: string, options: { allowed_mentions: { parse: never[] }; flags?: typeof SUPPRESS_EMBEDS; update?: true; revision?: string }): Promise<AckOutcome | void>;
  // 발송 한 길의 전송 자리. src/outbound.ts의 sendOutbound에 전송 자리로 넘겨서만 쓴다. 본문은 그 함수가 만든 OutboundBytes다.
  wire(method: 'POST' | 'PATCH', path: string, body: OutboundBytes): Promise<unknown>;
  // kind=thread이고 from이 있으면 그 메시지에 이미 달린 스레드로 대조한다. 없으면 표식 이름으로 찾는다.
  findDelivery(channel: string, marker: string, kind: 'message' | 'thread', from?: string): Promise<{ id: string } | undefined>;
  // 이 글에서 연 스레드의 ID. 글이 지워졌으면 같은 ID의 스레드를 부모 채널까지 본다. undefined는 없음을 확인한 것이고, 읽지 못하면 던진다.
  openedFrom(channel: string, message: string): Promise<string | undefined>;
  history(channel: string, after: string | null, limit: 100): Promise<EventInput[]>;
  // 봇 자신의 반응만 더하고 지운다(경로 @me). 반응 상태는 src/reactions.ts가 정한다.
  addReaction(channel: string, message: string, emoji: string): Promise<void>;
  removeOwnReaction(channel: string, message: string, emoji: string): Promise<void>;
}
const noMentions = { allowed_mentions: { parse: [] as never[] } };
// Discord 메시지 플래그 SUPPRESS_EMBEDS. 기억 명령 응답의 문서 링크(`doc=`)에 미리보기 카드가 붙는다(실연동).
// 기억 응답은 ID·상태를 보는 용도라 끈다. 다른 명령 응답은 그대로 둔다.
export const SUPPRESS_EMBEDS = 4 as const;
const controls = new Set(['stop', 'resume', 'list', 'cancel', 'retry', 'emergency-stop', 'resume-model', 'model-status', 'revoke',
  'review-status', 'review-resume', 'review-cancel', 'answer', 'task-status', 'task-cancel', 'task-release']);
// 작업 레인 제어. 처리기가 없으면(스위치 꺼짐) 닫는다. 조회·해제는 작업자나 다른 연결을 쓸 수 있어 수신 트랜잭션 밖에서 처리한다.
const taskControls = new Set<string>(['answer', 'task-status', 'task-cancel', 'task-release']);
const taskDirect = new Set<string>(['task-status', 'task-release']);
// 수신이 아는 명령 전체. 배포 진입점은 단계에 맞춰 더 좁은 목록(FOUNDATION_COMMANDS)을 넘긴다.
export type RecoveryOutcome = 'done' | 'budget' | 'skipped';
// 기억 명령. 대화 작업·제어와 달리 받은 자리에서 기억 서비스로 처리하고 상호작용 응답으로만 답한다.
const memoryCommands = new Set<string>(['memory-save', 'memory-search', 'memory-correct', 'memory-exclude', 'memory-delete']);
// R08 연결 명령. 처리기가 없으면(스위치 꺼짐) 닫는다. 키가 든 응답을 다루므로 대화 작업·제어 경로를 타지 않는다.
const externalCommands = new Set<string>(['attach', 'detach', 'attach-list']);
// 변경 명령. 처리기가 없으면(스위치 꺼짐) 닫는다. 구독·gap·작업 큐를 거치지 않고 받은 자리에서 처리한다.
const changeCommands = new Set<string>(['change', 'change-status', 'change-cancel', 'change-publish']);
export const ALL_COMMANDS: ReadonlySet<string> = new Set(['chat', 'urgent', 'task', 'read', ...controls, ...memoryCommands, ...externalCommands, ...changeCommands]);
// 기억 명령 응답을 전하지 못했을 때 그 채널에 남기는 안내는 처리기의 guide(스위치 판)를 쓴다. 결과(기억 내용)는 싣지 않는다.
// 변경·세션 연결 명령을 받는 자리의 고정 안내. 처리기 표(CHANGE_TEXT·ATTACH_COMMAND_TEXT)처럼 첫 인자가 스위치(Store.colleague)이고
// 분기는 그 값 하나뿐이다. ackLost는 본인만 볼 응답 대신 채널에 공개 게시되므로 처리 결과를 싣지 않는다.
export const COMMAND_INGRESS_TEXT = Object.freeze({
  changeAckLost: (c: boolean) => `변경 요청의 응답을 전하지 못했어요(상호작용 만료·전송 실패). ${c
    ? '결과는 이 스레드의 알림으로 알려 드리고, 변경 상태는 물어보면 알려 드릴게요.' : '결과는 이 스레드의 알림과 /change-status로 확인해 주세요.'}`,
  changeFailed: (c: boolean) => CHANGE_TEXT.transient(c),
  attachAckLost: (c: boolean) => `세션 연결 응답을 전하지 못했어요(상호작용 만료·전송 실패). ${c
    ? '결과는 세션 연결 목록을 물어보면 알려 드릴게요.' : '결과는 /attach-list로 확인해 주세요.'}`,
  attachFailed: (c: boolean) => c ? SESSION_KEY_TEXT.failed : '처리하지 못했어요(일시 오류). /attach-list로 결과를 확인한 뒤 다시 해 주세요.',
});
const EventSchema = z.strictObject({
  id: z.string().min(1), actor: z.string().min(1), scope: ScopeSchema,
  text: z.string().max(DEFAULTS.maxInputChars), kind: z.enum(['message', 'command', 'button']),
  bot: z.boolean().optional(), webhook: z.boolean().optional(), mention: z.boolean().optional(),
  command: z.string().optional(), target: z.string().optional(), urgent: z.boolean().optional(),
  botUser: z.string().regex(/^\d{1,20}$/).optional(), replyTo: z.string().regex(/^\d{1,20}$/).optional(), reply: z.literal(true).optional(),
  replyRef: z.string().regex(/^\d{1,20}$/).optional(), replyToMessage: z.string().regex(/^\d{1,20}$/).optional(), edited: z.literal(true).optional(),
});
export class DiscordIngress {
  constructor(private readonly store: Store, private readonly gate: PolicyGate,
    private readonly rest: DiscordRest, public readonly messageContent = true,
    private readonly commands: ReadonlySet<string> = ALL_COMMANDS, private readonly log: Log = jsonLog,
    private readonly memory?: MemoryCommandHandler, private readonly tasks?: TaskCommandHandler,
    private readonly external?: ExternalTaskCommandHandler, private readonly changes?: ChangeCommandHandler) {
    // 말로 한 읽기 요청과 실행 확인 제안 준비(Runtime의 ProposalDesk)가 '/'와 같은 처리기를 쓰게 같은 Store에 묶는다.
    bindProposalHandlers(store, { tasks, memory, external, changes });
  }
  async receive(input: EventInput, recovered = false, recovery?: { token: string; epoch: number }): Promise<string | undefined> {
    const event = EventSchema.parse(input);
    if (event.bot || event.webhook) return;
    if (event.kind === 'button' && buttonRoute(event.command) === 'proposal') return this.proposalButton(event, recovered);
    if (event.kind === 'button' && buttonRoute(event.command) === 'question') return this.questionButton(event, recovered);
    if (event.kind === 'button' && buttonRoute(event.command) === 'publish') return this.publishButton(event, recovered);
    if (event.kind === 'button' && buttonRoute(event.command) === 'session-key') return this.sessionKeyButton(event, recovered);
    if (event.kind === 'button' && buttonRoute(event.command) === 'change-question') return this.changeQuestionButton(event, recovered);
    // 이 단계에서 열지 않은 명령·버튼은 저장·권한 확인 전에 닫는다(task·review-*는 FOUNDATION 밖).
    if (event.kind !== 'message' && !this.commands.has(event.command ?? '')) throw new Denied();
    if (event.kind !== 'message' && taskControls.has(event.command ?? '') && !this.tasks) throw new Denied();
    if (event.kind !== 'message' && externalCommands.has(event.command ?? '') && !this.external) throw new Denied();
    if (event.kind !== 'message' && changeCommands.has(event.command ?? '') && !this.changes) throw new Denied();
    const p = await this.gate.authorize(event.actor, event.scope);
    if (!this.messageContent && event.kind === 'message') return;
    const conversation = await this.store.conversation(event.scope);
    const explicit = event.mention || event.kind === 'command';
    const isControl = event.kind !== 'message' && controls.has(event.command ?? '');
    const isMemory = event.kind === 'command' && memoryCommands.has(event.command ?? '');
    const isExternal = event.kind === 'command' && externalCommands.has(event.command ?? '');
    const isChange = event.kind === 'command' && changeCommands.has(event.command ?? '');
    if (event.scope.kind === 'channel' && !explicit) return;
    if (conversation && event.scope.kind !== 'channel' && conversation.owner_id !== event.actor) throw new Denied();
    if (event.kind === 'button' && !conversation) throw new Denied();
    // 기억 명령도 제어처럼 알림 채널에서 쓸 수 있다(기억의 접근 채널은 대화·알림 채널 둘이다, memory.ts access).
    // 연결 명령도 채널까지 들어와 "스레드에서 쓰세요"로 답한다. 실패 표시만 보면 왜 안 되는지 알 수 없다.
    // 멘션 요청은 알림 채널 부모에서도 받는다(경보 글 아래에서 부르면 그 메시지에서 스레드가 열린다). '/' 대화 명령은 대화 채널만이다.
    // 채널 부모의 일반 메시지는 위에서 멘션만 남았다.
    const mentionHere = event.kind === 'message' && event.scope.channel === p.notificationChannel;
    if (event.scope.kind === 'channel' && event.scope.channel !== p.conversationChannel && !mentionHere && !isControl && !isMemory && !isExternal && !isChange) throw new Denied();
    if ((!conversation || !conversation.active) && !explicit && !isControl) return;
    if (isExternal) return this.externalCommand(event, p.revision, recovered);
    if (isChange) return this.changeCommand(event, p.revision, recovered);
    // Unsupported commands cannot acquire model or control authority.
    if (event.kind !== 'message' && !['chat', 'urgent', 'task', 'read', ...controls, ...memoryCommands].includes(event.command ?? '')) throw new Denied();
    if (isMemory) return this.memoryCommand(event, p.revision, recovered);
    if (['cancel', 'retry', 'resume-model', 'revoke', 'read', 'review-resume', 'review-cancel', ...taskControls].includes(event.command ?? '') && !event.target) throw new Denied();
    if (event.command === 'read' && !event.text.trim()) throw new Denied();
    if (event.command === 'task' && this.tasks && (!event.target || !event.text.trim())) throw new Denied();
    if (event.kind === 'command' && taskDirect.has(event.command ?? '')) return this.taskDirectCommand(event, p.revision, recovered);
    const started = this.store.now();
    // 작업 접수를 막은 안내. 받은 자리면 상호작용 응답으로, 복구 중이면 대화에 게시한다.
    let refused: string | undefined;
    // 작업 질문 경로(바로 답 또는 질문 고르기)로 보냈다. 대화 작업이 없고, 받았다는 표시는 그 안내 글이 대신한다.
    let answered = false;
    // 처리기가 맡은 답은 events에 원문을 남기지 않고 이 호출의 값으로만 넘긴다. /answer는 버퍼에 들어가지 않아 저장한 원문으로 되살릴 일이 없다.
    const spoken = event.text;
    // 변경 질문의 답이 될 수 있는 일반 메시지(스위치 켜짐, owner, 열린 변경 질문이 있는 스레드)도 저장 전에 봉인한다. 수신 트랜잭션에서
    // 답으로 쓰지 않게 되면 일반 대화라 원문을 되돌린다.
    const messageSealed = event.kind === 'message' && this.store.colleague && !!this.tasks && event.scope.kind !== 'channel'
      && conversation?.owner_id === event.actor && await sealsNextMessage(this.store, this.tasks, this.store.scopeId(event.scope), event.actor);
    const sealed = messageSealed || event.kind !== 'message' && event.command === 'answer' && !!event.target && await this.tasks?.sealsAnswer?.(this.store.db, event.target) === true;
    const saved = await this.store.save(sealed ? { ...event, text: '' } : event, p.revision, !!explicit && (!isControl || event.command === 'resume'));
    if (!recovered && this.store.now() - started > DEFAULTS.inboxTimeoutMs) throw new Error('inbox_deadline');
    // Route durably before ACK: a lost response or process exit cannot orphan an acknowledged request.
    const routed = await this.store.atomic(async store => {
      answered = false;
      const subscription = await store.ownedConversation(event.scope, event.actor, true);
      if (recovery && (!subscription.active || subscription.recovery_token !== recovery.token
        || subscription.subscription_epoch !== recovery.epoch || Number(subscription.recovery_until) <= store.now())) return false;
      const inbox = (await store.db.query<{ buffered: boolean; accepted: boolean; actor_id: string; scope: Scope; text_purged_at: string | null; payload: { text: string; command?: string; target?: string; kind: EventInput['kind']; urgent?: boolean; mention?: boolean; activate?: boolean } }>(
        'SELECT * FROM events WHERE id=$1 FOR UPDATE', [saved.id])).rows[0]!;
      if (inbox.accepted || (inbox.buffered && !recovered)) return false;
      // 받지 못한 채 보존 기간(7일)이 지나 원문을 비운 입력이 누락 복구 등으로 다시 왔다. 저장된 빈 원문으로 처리하지 않는다.
      if (inbox.text_purged_at !== null) {
        await store.db.query(`UPDATE events SET buffered=false,payload=payload || '{"ignored":"text_purged"}'::jsonb WHERE id=$1`, [saved.id]);
        await moveReactions(store.db, [saved.id], 'cleared');
        return false;
      }
      // Replay durable input, not a later delivery's content. Scope/actor must agree.
      if (inbox.actor_id !== event.actor || store.scopeId(inbox.scope) !== store.scopeId(event.scope)
        || inbox.scope.parent !== event.scope.parent) throw new Denied();
      event.text = sealed ? spoken : inbox.payload.text; event.command = inbox.payload.command;
      event.target = inbox.payload.target; event.kind = inbox.payload.kind; event.urgent = inbox.payload.urgent; event.mention = inbox.payload.mention;
      const durableControl = event.kind !== 'message' && controls.has(event.command ?? '');
      const gate = this.gate.withDatabase(store.db);
      const current = await gate.authorize(event.actor, event.scope);
      const conversationId = store.scopeId(event.scope);
      const oldMessage = event.kind === 'message' && subscription.activation_after && /^\d+$/.test(event.id)
        && BigInt(event.id) <= BigInt(subscription.activation_after);
      if (oldMessage || (!subscription.active && !inbox.payload.activate && !durableControl)) {
        await store.db.query(`UPDATE events SET buffered=false,payload=payload || '{"ignored":"subscription_boundary"}'::jsonb WHERE id=$1`, [saved.id]);
        // 복구 버퍼에서 버려지는 입력이면 gap 동안 단 👀가 남지 않게 지운다(반응 행이 없으면 아무것도 안 한다).
        await moveReactions(store.db, [saved.id], 'cleared');
        return false;
      }
      // 이 수신 뒤 👀를 달 일반 메시지. 원문의 채널은 지금 scope다(채널 멘션은 뒤에 스레드로 옮겨져도 원문은 채널에 있다).
      // history 복구로 받은 메시지에는 표시하지 않으므로 행도 만들지 않는다.
      const received = () => event.kind === 'message' && !recovered
        ? recordReceived(store.db, { id: saved.id, channel: event.scope.channel, message: event.id, owner: event.actor }) : undefined;
      const buffer = async () => {
        const count = (await store.db.query<{ count: string }>('SELECT count(*) FROM events WHERE conversation_id=$1 AND buffered=true', [conversationId])).rows[0]!;
        if (Number(count.count) >= DEFAULTS.maxQueue) throw new Error('recovery_buffer_full');
        await store.db.query('UPDATE events SET buffered=true WHERE id=$1', [saved.id]);
        await received();
        return true;
      };
      // gap 동안에는 checkpoint가 움직이지 않아 복구가 앞선 메시지를 그대로 다시 읽는다.
      // 봉인한 말은 버퍼 재생이 원문을 읽을 수 없어 버퍼에 두지 않는다. 누락된 앞선 말보다 먼저 답이 되지 않게 답으로도 쓰지 않고
      // 다시 말해 달라고 한다. 누락된 말은 복구가 같은 봉인 판단(sealsNextMessage)으로 받는다.
      if (subscription.gap && !recovered && !durableControl) {
        if (!messageSealed) return buffer();
        await deferInGap(store, { event: saved.id, message: event.id, actor: event.actor, scope: event.scope, conversation: conversationId,
          text: '', revision: current.revision, sealed: true });
        answered = true;
        return true;
      }
      // 스레드를 만들기 전에 본다. 프로젝트가 없거나 레인이 닫혔으면 빈 스레드를 남기지 않고, 구독도 켜지 않는다.
      const refuse = async (text: string) => {
        await store.db.query(`UPDATE events SET accepted=true,buffered=false,payload=payload || '{"ignored":"task_refused"}'::jsonb WHERE id=$1`, [saved.id]);
        refused = text;
        if (recovered) await store.enqueue({ key: `task-refused:${saved.id}`, actor: event.actor, scope: event.scope, revision: current.revision,
          payload: { kind: 'message', channel: event.scope.channel, content: text, classification: 'safe_summary' } });
        return true;
      };
      if (event.kind === 'command' && event.command === 'task' && this.tasks) {
        const refusal = await this.tasks.admit(store, event.target);
        if (refusal) return refuse(refusal);
      }
      if (inbox.buffered) await store.db.query("UPDATE events SET event_order=nextval('events_event_order_seq') WHERE id=$1", [saved.id]);
      if (event.scope.kind === 'channel') await store.db.query('UPDATE conversations SET active=false WHERE id=$1', [conversationId]);
      if (inbox.payload.activate && event.command !== 'resume') await store.activate(subscription, event.id);
      if (durableControl) {
        const result = event.command === 'revoke'
          ? await gate.revoke(event.actor, event.scope, event.target!)
          // 대화 행을 위에서 잠갔고 답 처리도 이 트랜잭션 안이다. 같은 대화의 /revoke와 직렬화되고, 중복 전달은 inbox.accepted가 막는다.
          : event.command === 'answer'
            ? await this.tasks!.answerIn(store, { question: event.target!, actor: event.actor, scope: event.scope, text: event.text, event: event.id })
            : event.command === 'task-cancel'
              ? await this.tasks!.cancelIn(store, event.actor, conversationId, event.target!, event.id)
              : await store.control(event.actor, conversationId, event.command!, event.target, event.id,
                // 리뷰 작업 제어의 별도 권한: 현재 정책의 owner가 알림 채널(부모 없는 채널)에서 보낸 명령만.
                { review: event.scope.kind === 'channel' && event.scope.parent === null && event.scope.channel === current.notificationChannel
                  && event.actor === current.owner });
        if (event.command !== 'revoke') await store.enqueue({ key: `control:${saved.id}`, actor: event.actor,
          scope: event.scope, revision: current.revision, payload: { kind: 'message', channel: event.scope.channel,
            content: controlText(event.command!, result, store.colleague), classification: 'safe_summary' } });
      } else if (event.scope.kind === 'channel') {
        // 멘션 메시지는 그 메시지에서 스레드를 연다. '/' 명령은 원문 메시지가 없어 독립 스레드다.
        await store.enqueue({ key: `thread:${saved.id}`, conversation: conversationId,
          actor: event.actor, scope: event.scope, revision: current.revision,
          payload: { kind: 'thread', channel: event.scope.channel, content: saved.id, classification: 'safe_summary',
            ...(event.kind === 'message' ? { fromMessage: event.id } : {}) } });
      } else {
        // 작업 질문 바로 답(스위치 켜짐). 이 스레드에 owner가 답할 열린 작업 질문이 있으면 대화 작업을 만들지 않고 답 경로로 보낸다.
        // 결과 안내 글이 받았다는 표시라 👀를 달지 않는다.
        answered = event.kind === 'message' && store.colleague && this.tasks
          ? await offerAnswer(store, this.tasks, { event: saved.id, message: event.id, actor: event.actor, scope: event.scope, conversation: conversationId,
            text: event.text, revision: current.revision, sealed: messageSealed }) !== undefined
          : false;
        if (!answered && messageSealed) await store.db.query(`UPDATE events SET payload=jsonb_set(payload,'{text}',to_jsonb($2::text)) WHERE id=$1`, [saved.id, spoken]);
        // admit 뒤에 레인이 닫힌 경합. SQL 오류가 아니라 트랜잭션은 그대로 쓸 수 있다.
        if (!answered) {
          try { await store.accept(saved.id, event.command === 'task' ? 'task' : event.command === 'read' ? 'read' : 'chat', current.revision, event.urgent || event.command === 'urgent'); }
          catch (error) {
            if (!(error instanceof LaneClosed) || !this.tasks) throw error;
            return refuse(taskLaneClosedText(error.reason, store.colleague));
          }
        }
        if ((!recovered || inbox.buffered) && event.kind === 'message') await store.checkpoint(conversationId, event.id, inbox.buffered);
      }
      // gap 버퍼에 둘 때 단 👀는 대화 작업이 없어 작업 정리(settleReactions)가 보지 못한다. 답·고르기로 보낸 여기서 지운다.
      if (answered) await moveReactions(store.db, [saved.id], 'cleared');
      else await received();
      if (!recovered && store.now() - started > DEFAULTS.inboxTimeoutMs) throw new Error('inbox_deadline');
      await store.db.query('UPDATE events SET accepted=true WHERE id=$1', [saved.id]);
      await store.db.query('UPDATE events SET buffered=false WHERE id=$1', [saved.id]);
      return true;
    }, recovered ? undefined : { expiresAt: started + DEFAULTS.inboxTimeoutMs, now: this.store.now });
    if (routed && !recovered && !answered) await this.acknowledge(event, saved.id, refused);
    return saved.id;
  }
  // 작업 상태·해제. 수신 트랜잭션을 쥔 채 다른 연결을 쓰거나 작업자를 기다리지 않는다. 처리 방식은 기억 명령과 같다(같은 상호작용은 한 번만 처리한다).
  private async taskDirectCommand(event: z.infer<typeof EventSchema>, revision: string, recovered: boolean): Promise<string | undefined> {
    if (recovered || !this.tasks) throw new Denied();
    const started = this.store.now();
    const saved = await this.store.save(event, revision, false);
    if (!await this.claimOnce(event, saved.id, started)) return saved.id;
    let content: string;
    try {
      content = event.command === 'task-status' ? await this.tasks.status(event.actor, event.scope, event.target!)
        : this.tasks.release({ id: saved.id, actor: event.actor, scope: event.scope, job: event.target!, revision });
    } catch (error) {
      if (!(error instanceof Denied)) this.log('task_command_failed', { command: event.command!, ...errorInfo(error) });
      // 타인 작업과 다른 대화의 작업은 존재 여부도 구별해 알리지 않는다.
      content = error instanceof Denied ? '이 대화에서 볼 수 있는 작업이 아니에요.' : '처리하지 못했어요(일시 오류). 다시 시도해 주세요.';
    }
    await this.acknowledge(event, saved.id, content);
    return saved.id;
  }
  // 같은 상호작용 ID는 events의 accepted를 먼저 잡은 쪽만 처리한다.
  private claimOnce(event: z.infer<typeof EventSchema>, id: string, started: number): Promise<boolean> {
    return this.store.atomic(store => this.claimIn(store, event, id), { expiresAt: started + DEFAULTS.inboxTimeoutMs, now: this.store.now });
  }
  private async claimIn(store: Store, event: z.infer<typeof EventSchema>, id: string): Promise<boolean> {
    const inbox = (await store.db.query<{ accepted: boolean; actor_id: string; scope: Scope; payload: { command?: string; target?: string } }>(
      'SELECT accepted,actor_id,scope,payload FROM events WHERE id=$1 FOR UPDATE', [id])).rows[0]!;
    if (inbox.accepted) return false;
    if (inbox.actor_id !== event.actor || store.scopeId(inbox.scope) !== store.scopeId(event.scope) || inbox.scope.parent !== event.scope.parent
      || inbox.payload.command !== event.command || inbox.payload.target !== event.target) throw new Denied();
    await this.gate.withDatabase(store.db).authorize(event.actor, event.scope);
    await store.db.query('UPDATE events SET accepted=true WHERE id=$1', [id]);
    return true;
  }
  // 실행 확인 버튼("할게요"·"아니에요"). 스위치가 꺼져 있으면 그 버튼을 만들지 않으므로 받지도 않는다. 상호작용은 history 복구로
  // 들어오지 않아(재생 없음) 늦은 실행이 생기지 않는다. 같은 상호작용은 한 번만 처리하고, 제안 상태 전이·실행·accepted를 한 트랜잭션에 둔다.
  private async proposalButton(event: z.infer<typeof EventSchema>, recovered: boolean): Promise<string | undefined> {
    if (recovered || !this.store.colleague || !event.target) throw new Denied();
    const p = await this.gate.authorize(event.actor, event.scope);
    const conversation = await this.store.conversation(event.scope);
    if (!conversation || (event.scope.kind !== 'channel' && conversation.owner_id !== event.actor)) throw new Denied();
    const started = this.store.now();
    const saved = await this.store.save({ ...event, text: '' }, p.revision, false);
    if (this.store.now() - started > DEFAULTS.inboxTimeoutMs) throw new Error('inbox_deadline');
    const outcome = await this.store.atomic(async store => {
      if (!await this.claimIn(store, event, saved.id)) return;
      return pressProposal(store, { proposal: event.target!, answer: event.command === PROPOSAL_BUTTONS.yes ? 'yes' : 'no', actor: event.actor,
        scope: event.scope, event: saved.id, context: { tasks: this.tasks, memory: this.memory, external: this.external, changes: this.changes,
          revision: p.revision, policy: p } });
    }, { expiresAt: started + DEFAULTS.inboxTimeoutMs, now: this.store.now });
    this.log('proposal_button', { command: event.command!, outcome: outcome ? (outcome.update ? 'settled' : 'refused') : 'duplicate' });
    // 기억·변경·세션 연결 처리기는 커밋 뒤 '/' 명령과 같은 호출로 한 번 부른다. 실패하면 다시 하지 않고 확인을 권한다.
    // 버튼 트랜잭션이 남긴 실행 의도(사유 run_pending과 실행 입력)는 끝난 뒤 지운다. 그 전에 멈추면 주기 정리가 실패 안내를 남긴다.
    // 지우는 트랜잭션이 결과 문장을 늦게 게시할 글로 남기고, 응답이 전해지면 그 글을 지운다. 그 사이에 멈추면 그 글이 결과를 전한다.
    // later 없이 버튼 트랜잭션에서 끝난 실행은 그 트랜잭션이 이미 결과 글을 남겼다(resultPending).
    let pendingResult = outcome?.resultPending === true;
    if (outcome?.later) {
      let failed = false;
      outcome.content = await outcome.later().catch(error => {
        failed = true;
        this.log('proposal_execute_failed', { command: event.command!, ...errorInfo(error) });
        return PROPOSAL_TEXT.failed;
      });
      // 지우지 못해도 응답은 보낸다. 남은 의도는 주기 정리가 실패 안내로 끝낸다.
      pendingResult = await finishProposalRun(this.store.db, { proposal: event.target!, failed, publicNotice: publicRunResult(outcome.content, p),
        revision: p.revision, now: this.store.now() }).catch(error => { this.log('proposal_run_finish_failed', errorInfo(error)); return false; });
    }
    // 응답을 전하지 못하면 결과 문장을 그 스레드 일반 글로 남긴다(결과 글과 같은 공개 검사를 거친다).
    // 버튼은 남지만 다시 누르면 "이미 처리"로 답한다. 정상 응답(update)도 공개된 확인 글을 바꾸므로 acknowledge가 같은 검사를 건다.
    if (!outcome) return saved.id;
    const replied = await this.acknowledge(event, saved.id, outcome.content, { revision: p.revision, notice: publicRunResult(outcome.content, p), update: outcome.update, policy: p });
    if (pendingResult && replied) await withdrawRunResult(this.store.db, event.target!).catch(error => { this.log('proposal_result_withdraw_failed', errorInfo(error)); });
    return saved.id;
  }
  // 질문 고르기 버튼(작업 질문 바로 답에서 열린 질문이 둘 이상일 때). 스위치가 꺼져 있으면 그 버튼을 만들지 않으므로 받지도 않는다.
  // 처리 방식은 실행 확인 버튼과 같다(같은 상호작용은 한 번만, 고르기·답 쓰기·accepted를 한 트랜잭션에).
  private async questionButton(event: z.infer<typeof EventSchema>, recovered: boolean): Promise<string | undefined> {
    if (recovered || !this.store.colleague || !this.tasks || !event.target) throw new Denied();
    const tasks = this.tasks;
    const p = await this.gate.authorize(event.actor, event.scope);
    const conversation = await this.store.conversation(event.scope);
    if (!conversation || (event.scope.kind !== 'channel' && conversation.owner_id !== event.actor)) throw new Denied();
    const started = this.store.now();
    const saved = await this.store.save({ ...event, text: '' }, p.revision, false);
    if (this.store.now() - started > DEFAULTS.inboxTimeoutMs) throw new Error('inbox_deadline');
    const outcome = await this.store.atomic(async store => {
      if (!await this.claimIn(store, event, saved.id)) return;
      return pressQuestionPick(store, tasks, { button: event.target!, actor: event.actor, scope: event.scope });
    }, { expiresAt: started + DEFAULTS.inboxTimeoutMs, now: this.store.now });
    this.log('question_pick', { outcome: outcome ? (outcome.update ? 'settled' : 'refused') : 'duplicate' });
    if (outcome) await this.acknowledge(event, saved.id, outcome.content, { revision: p.revision, notice: outcome.content, update: outcome.update, policy: p });
    return saved.id;
  }
  // 변경 질문의 선택지·"직접 답하기" 버튼. 스위치가 꺼져 있으면 그 버튼을 만들지 않으므로 받지도 않는다. 처리 방식은 질문 고르기 버튼과 같다
  // (같은 상호작용은 한 번만, 답 쓰기·accepted를 한 트랜잭션에). 버튼 이벤트에는 질문 ID와 순번만 남고 선택지 글은 질문 행에서 읽는다.
  private async changeQuestionButton(event: z.infer<typeof EventSchema>, recovered: boolean): Promise<string | undefined> {
    if (recovered || !this.store.colleague || !this.tasks || !event.target) throw new Denied();
    const tasks = this.tasks;
    const p = await this.gate.authorize(event.actor, event.scope);
    const conversation = await this.store.conversation(event.scope);
    if (!conversation || (event.scope.kind !== 'channel' && conversation.owner_id !== event.actor)) throw new Denied();
    const started = this.store.now();
    const saved = await this.store.save({ ...event, text: '' }, p.revision, false);
    if (this.store.now() - started > DEFAULTS.inboxTimeoutMs) throw new Error('inbox_deadline');
    const outcome = await this.store.atomic(async store => {
      if (!await this.claimIn(store, event, saved.id)) return;
      const pressed = await pressChangeQuestion(store, tasks, { button: event.command as ChangeQuestionPress['button'], target: event.target!, actor: event.actor, scope: event.scope, event: event.id });
      // 질문 고르기로 다른 질문을 골라 두었어도 "직접 답하기"를 누른 질문이 다음 말의 대상이 된다.
      if (pressed.next) await chooseNextAnswer(store.db, store.scopeId(event.scope), pressed.next, event.actor);
      return pressed;
    }, { expiresAt: started + DEFAULTS.inboxTimeoutMs, now: this.store.now });
    this.log('change_question_button', { command: event.command!, outcome: outcome ? (outcome.update ? 'settled' : 'refused') : 'duplicate' });
    if (outcome) await this.acknowledge(event, saved.id, outcome.content, { revision: p.revision, notice: publicRunResult(outcome.content, p), update: outcome.update, policy: p });
    return saved.id;
  }
  // 게시 승인 버튼("게시해 주세요"). 스위치가 꺼져 있으면 그 버튼을 만들지 않으므로 받지도 않는다. 처리는 변경 명령처럼 받은 자리에서
  // 같은 상호작용을 한 번만 하고, 승인 자체는 '/change-publish'와 같은 저장 경로(ChangeStore.approve)라 이벤트 멱등·owner·digest 검사가 같다.
  private async publishButton(event: z.infer<typeof EventSchema>, recovered: boolean): Promise<string | undefined> {
    if (recovered || !this.store.colleague || !this.changes?.pressPublish || !event.target) throw new Denied();
    const p = await this.gate.authorize(event.actor, event.scope);
    const conversation = await this.store.conversation(event.scope);
    if (!conversation || (event.scope.kind !== 'channel' && conversation.owner_id !== event.actor)) throw new Denied();
    const started = this.store.now();
    const saved = await this.store.save({ ...event, text: '' }, p.revision, false);
    if (this.store.now() - started > DEFAULTS.inboxTimeoutMs) throw new Error('inbox_deadline');
    if (!await this.claimOnce(event, saved.id, started)) return saved.id;
    let reply;
    try {
      // 실행 확인 버튼과 같이, 구독을 끈 대화에서는 버튼으로 실행하지 않는다. '/change-publish' 예비는 그대로다.
      reply = conversation.active ? await this.changes.pressPublish({ id: event.id, actor: event.actor, scope: event.scope, target: event.target })
        : { content: PUBLISH_TEXT.stopped, outcome: 'subscription_stopped' };
    } catch (error) {
      this.log('change_command_failed', { command: event.command!, ...errorInfo(error) });
      reply = { content: PUBLISH_TEXT.failed, outcome: 'error' };
    }
    this.log('change_command', { command: event.command!, outcome: reply.outcome });
    await this.acknowledge(event, saved.id, reply.content, { revision: p.revision, notice: COMMAND_INGRESS_TEXT.changeAckLost(this.store.colleague), ...('update' in reply && reply.update ? { update: true, policy: p } : {}) });
    return saved.id;
  }
  // 세션 연결 "키 보기". 키가 든 응답은 연결 명령과 같은 deliverPrivate(본인만 보는 새 메시지)로만 나가고, 버튼 글은 바꾸지 않는다.
  // 동료 기능 스위치나 R08 처리기가 없으면 그 버튼을 만들지 않으므로 받지도 않는다. 버튼 이벤트에는 제안 ID만 남는다.
  private async sessionKeyButton(event: z.infer<typeof EventSchema>, recovered: boolean): Promise<string | undefined> {
    if (recovered || !this.store.colleague || !this.external?.showKey || !event.target) throw new Denied();
    const p = await this.gate.authorize(event.actor, event.scope);
    const conversation = await this.store.conversation(event.scope);
    if (!conversation || (event.scope.kind !== 'channel' && conversation.owner_id !== event.actor)) throw new Denied();
    const started = this.store.now();
    const saved = await this.store.save({ ...event, text: '' }, p.revision, false);
    if (this.store.now() - started > DEFAULTS.inboxTimeoutMs) throw new Error('inbox_deadline');
    if (!await this.claimOnce(event, saved.id, started)) return saved.id;
    let reply;
    try {
      reply = await this.external.showKey({ store: this.store, actor: event.actor, scope: event.scope, proposal: event.target,
        deadline: { expiresAt: started + DEFAULTS.inboxTimeoutMs, now: this.store.now } }, content => this.deliverPrivate(event, saved.id, content));
    } catch (error) {
      this.log('session_key_failed', errorInfo(error));
      reply = { content: SESSION_KEY_TEXT.failed, outcome: 'error' };
    }
    this.log('session_key_button', { outcome: reply.outcome });
    if (reply.content !== undefined) await this.acknowledge(event, saved.id, reply.content, { revision: p.revision, notice: SESSION_KEY_TEXT.ackLost });
    return saved.id;
  }
  // 기억 명령. 구독·gap·작업 큐를 거치지 않고 받은 자리에서 한 번 처리한 뒤 상호작용 응답으로 답한다.
  // 중복 전달(같은 상호작용 ID)은 events의 accepted를 먼저 잡은 쪽만 처리한다. 잡은 뒤 처리 중에 죽으면 다시 하지 않는다
  // (응답 토큰이 3초라 되살릴 수 없다. 사용자가 새 명령으로 다시 보낸다).
  private async memoryCommand(event: z.infer<typeof EventSchema>, revision: string, recovered: boolean): Promise<string | undefined> {
    // 기억 명령은 history 복구로 들어오지 않는다(상호작용은 메시지 기록에 없다). 처리기가 없으면(원장 꺼짐) 닫는다.
    if (recovered || !this.memory) throw new Denied();
    const started = this.store.now();
    // 진술·검색어(text)는 events에 남기지 않는다. events는 대화 맥락으로 모델에 들어가고(chat-context.ts) 기억 삭제가 지우지 못한다.
    // target(종류·기억 ID·출처 키)만 남긴다. 대화 출처 확인(memory.ts)은 이 행의 actor·accepted·scope를 본다.
    const saved = await this.store.save({ ...event, text: '' }, revision, false);
    if (this.store.now() - started > DEFAULTS.inboxTimeoutMs) throw new Error('inbox_deadline');
    if (!await this.claimOnce(event, saved.id, started)) return saved.id;
    const guide = this.memory.guide ?? MEMORY_GUIDE.slash;
    let reply;
    try {
      reply = await this.memory.handle({ id: event.id, actor: event.actor, scope: event.scope,
        command: event.command as MemoryCommand, text: event.text, target: event.target });
    } catch (error) {
      // DB·원장 일시 오류 등. 처리됐는지 모를 수 있어 확인 방법을 알린다. 오류 원문은 남기지 않는다(errorInfo가 코드만 싣는다).
      this.log('memory_command_failed', { command: event.command!, ...errorInfo(error) });
      reply = { content: guide.failed, outcome: 'error' };
    }
    // 로그에는 명령과 결과 코드만 남긴다(진술·검색어·기억 내용 없음).
    this.log('memory_command', { command: event.command!, outcome: reply.outcome });
    await this.acknowledge(event, saved.id, reply.content, { revision, notice: guide.ackLost });
    return saved.id;
  }
  // 연결 명령. 처리 방식은 기억 명령과 같다(같은 상호작용은 한 번만 처리하고 상호작용 응답으로만 답한다).
  // 실행기 선택(text)은 처리에만 쓰고 events에 두지 않는다. events는 대화 맥락으로 모델에 들어간다.
  private async externalCommand(event: z.infer<typeof EventSchema>, revision: string, recovered: boolean): Promise<string | undefined> {
    if (recovered || !this.external) throw new Denied();
    const started = this.store.now();
    const saved = await this.store.save({ ...event, text: '' }, revision, false);
    if (this.store.now() - started > DEFAULTS.inboxTimeoutMs) throw new Error('inbox_deadline');
    if (!await this.claimOnce(event, saved.id, started)) return saved.id;
    let reply;
    try {
      reply = await this.external.handle({ actor: event.actor, scope: event.scope, command: event.command as ExternalTaskCommand, text: event.text, target: event.target },
        content => this.deliverPrivate(event, saved.id, content));
    } catch (error) {
      this.log('external_task_command_failed', { command: event.command!, ...errorInfo(error) });
      reply = { content: COMMAND_INGRESS_TEXT.attachFailed(this.store.colleague), outcome: 'error' };
    }
    // 로그에는 명령과 결과 코드만 남긴다(세션 ID·키 ID·seed 없음).
    this.log('external_task_command', { command: event.command!, outcome: reply.outcome });
    if (reply.content !== undefined) await this.acknowledge(event, saved.id, reply.content, { revision, notice: COMMAND_INGRESS_TEXT.attachAckLost(this.store.colleague) });
    return saved.id;
  }
  // 변경 명령. 요청 글은 events에 두지 않는다(대화 맥락으로 모델에 들어간다). 처리기는 DB만 만져 응답 기한 안에 끝난다.
  private async changeCommand(event: z.infer<typeof EventSchema>, revision: string, recovered: boolean): Promise<string | undefined> {
    if (recovered || !this.changes) throw new Denied();
    const started = this.store.now();
    // text와 target 모두 owner가 자유롭게 적는 칸이다. events는 대화 맥락으로 모델에 들어가므로 명령 이름만 남긴다.
    const recorded = { ...event, text: '', target: undefined };
    const saved = await this.store.save(recorded, revision, false);
    if (this.store.now() - started > DEFAULTS.inboxTimeoutMs) throw new Error('inbox_deadline');
    if (!await this.claimOnce(recorded, saved.id, started)) return saved.id;
    let reply;
    try {
      reply = await this.changes.handle({ id: event.id, actor: event.actor, scope: event.scope, command: event.command as ChangeCommand, text: event.text, target: event.target });
    } catch (error) {
      this.log('change_command_failed', { command: event.command!, ...errorInfo(error) });
      reply = { content: COMMAND_INGRESS_TEXT.changeFailed(this.store.colleague), outcome: 'error' };
    }
    this.log('change_command', { command: event.command!, outcome: reply.outcome });
    await this.acknowledge(event, saved.id, reply.content, { revision, notice: COMMAND_INGRESS_TEXT.changeAckLost(this.store.colleague) });
    return saved.id;
  }
  // 키가 든 응답. acknowledge와 달리 실패를 돌려준다. 호출자가 그 키를 폐기해야 하기 때문이다.
  // 명령 상호작용이라 rest.acknowledge는 EPHEMERAL callback만 쓴다. 메시지 이벤트의 채널 게시 대체 경로로 가지 않는다.
  // 오류는 고정 사유 코드로만 남긴다. 전송 계층 오류에 요청 본문이 실려도 여기서 끊긴다.
  private async deliverPrivate(event: z.infer<typeof EventSchema>, id: string, content: string): Promise<boolean> {
    try {
      const revision = await this.beforeReply(event);
      await this.rest.acknowledge(event, content, { ...noMentions, flags: SUPPRESS_EMBEDS, revision });
      return true;
    } catch (error) {
      try {
        if (error instanceof RateLimited) await this.store.recordRateLimit(error, event.scope.channel);
        await this.store.audit('ack_uncertain', id, { processing: 'durable', reason: ackFailureReason(error) });
      } catch (recording) { this.log('ack_failure_unrecorded', { kind: event.kind, ...errorInfo(recording) }); }
      return false;
    }
  }
  // 상호작용 응답·👀·대체 게시 직전의 확인. outbox와 달리 영속 표시가 없으므로 철회 확인(authorize의 denied_actors 조회)을
  // REST 전 마지막 DB 읽기로 둔다. 그 조회 전에 커밋된 /revoke면 보내지 않는다. 그 뒤의 철회는 이미 시작한 요청을 막지 못한다.
  private async beforeReply(event: EventInput): Promise<string> {
    const pause = await this.store.discordPauseUntil(event.scope.channel);
    if (pause > this.store.now()) throw new Error('discord_global_pause');
    await this.store.ownedConversation(event.scope, event.actor);
    return (await this.gate.authorize(event.actor, event.scope)).revision;
  }
  // 처리는 이미 영속됐다. 여기서 나는 오류(ACK 실패를 기록하는 DB 쓰기 포함)는 수신 결과를 바꾸지 않는다.
  // 메시지 이벤트에서 던지면 main의 guard()가 그 대화에 history gap 장벽을 세운다.
  // content: 상호작용 응답 본문(기억·연결 명령은 처리 결과). direct가 있으면 응답 실패 때 결과 대신 그 고정 안내를 채널에 남긴다.
  // direct.update: 버튼 응답으로 그 글을 content로 바꾸고 버튼을 없앤다(실행 확인·변경 질문·게시 승인 등).
  // 응답을 보냈거나 응답 실패를 기록했으면(안내 글 포함) true. 그 기록마저 못 했으면 false다.
  private async acknowledge(event: EventInput, id: string, content?: string,
    direct?: { revision: string; notice: string; update?: boolean; policy?: Policy }): Promise<boolean> {
    // update는 본인 전용이 아니라 스레드에 보이는 버튼 글 자체를 바꾼다(type 7). 그래서 결과 글과 같은 공개 검사를 지나야 하고,
    // 걸리면 값 없는 고정 안내로 바꾼다. 정책을 넘기지 않은 호출은 검사를 통과하지 못하는 쪽으로 닫힌다.
    const shown = direct?.update && content !== undefined ? publicRunResult(content, direct.policy) : content;
    let outcome: AckOutcome | void;
    let delivered = false;
    try {
      try {
        const revision = await this.beforeReply(event);
        // 일반 메시지는 👀 리액션이고 이 문구는 권한 거부 때의 대체 텍스트로만 쓰인다.
        outcome = await this.rest.acknowledge(event, shown
          ?? (this.messageContent ? '받아서 기록해 뒀어요. 처리 상태는 따로 알려 드릴게요.' : '받아서 기록해 뒀어요. 지금은 명령과 버튼으로만 받아요.'),
        direct?.update ? { ...noMentions, update: true, revision } : direct ? { ...noMentions, flags: SUPPRESS_EMBEDS, revision } : { ...noMentions, revision });
      } catch (error) {
        if (error instanceof RateLimited) await this.store.recordRateLimit(error, event.scope.channel);
        await this.store.atomic(async store => {
          await store.audit('ack_uncertain', id, { processing: 'durable', reason: ackFailureReason(error) });
          if (event.kind !== 'message') {
            await store.db.query(`UPDATE events SET payload=payload || '{"ackUncertain":true}'::jsonb WHERE id=$1`, [id]);
            // 기억·연결 명령의 결과는 채널에 다시 게시하지 않는다(본인만 볼 응답이었다). 고정 안내만 남긴다.
            if (direct) await store.enqueue({ key: `ack-notice:${id}`, actor: event.actor, scope: event.scope,
              revision: direct.revision,
              payload: { kind: 'message', channel: event.scope.channel, content: direct.notice, classification: 'safe_summary' } });
            else await store.ackNotice(id);
          }
        });
        return true;
      }
      delivered = true;
      if (outcome) await this.store.audit('ack_reaction_fallback', id, { status: outcome.fallback });
      return true;
    } catch (error) {
      this.log('ack_failure_unrecorded', { kind: event.kind, ...errorInfo(error) });
      return delivered;
    }
  }
  // 결과: done(빈틈 없이 따라잡고 gap 해제), budget(쪽 수·30초 복구 한도를 넘어 gap 유지, 수동 처리. 도중 lease 만료 포함),
  // skipped(구독 꺼짐·다른 복구 진행 중·도중에 토큰이나 구독 세대가 바뀜. 이 복구는 손을 뗀다). 일시적인 통신 실패는 예외로 던진다.
  async recover(scope: Scope, actor: string): Promise<RecoveryOutcome> {
    await this.gate.authorize(actor, scope);
    const token = randomUUID();
    const started = this.store.now();
    const conversation = await this.store.atomic(async store => {
      const row = await store.ownedConversation(scope, actor, true);
      if (!row.active || (row.recovery_token && Number(row.recovery_until) > store.now())) return;
      await store.db.query('UPDATE conversations SET gap=true,recovery_token=$2,recovery_until=$3 WHERE id=$1',
        [row.id, token, started + DEFAULTS.recoveryMs]);
      return row;
    });
    if (!conversation) return 'skipped';
    // 토큰·구독 세대가 바뀌었으면(구독 중지, 새 READY 장벽) 이 복구는 끝(stale). 자기 토큰이 그대로인데 시각만 지났으면
    // 30초 복구 한도를 쓴 것(expired)이라 수동 gap(budget)으로 남긴다. 둘을 섞으면 한도 초과가 재시도로 반복된다.
    const check = async (store: Store): Promise<'ok' | 'stale' | 'expired'> => {
      await this.gate.withDatabase(store.db).authorize(actor, scope);
      const row = await store.ownedConversation(scope, actor, true);
      if (!row.active || row.subscription_epoch !== conversation.subscription_epoch || row.recovery_token !== token) return 'stale';
      return Number(row.recovery_until) > store.now() ? 'ok' : 'expired';
    };
    let after = conversation.checkpoint;
    try {
      pages: for (let page = 0; page < DEFAULTS.recoveryPages; page++) {
        await this.gate.authorize(actor, scope);
        if (this.store.now() - started >= DEFAULTS.recoveryMs) break;
        let state = await this.store.atomic(check);
        if (state === 'stale') return 'skipped';
        if (state === 'expired') break;
        const pause = await this.store.discordPauseUntil(scope.channel);
        if (pause > this.store.now()) throw new RateLimited(pause - this.store.now());
        const messages = await this.rest.history(scope.channel, after, 100).catch(async error => {
          if (error instanceof RateLimited) await this.store.recordRateLimit(error, scope.channel);
          throw error;
        });
        state = await this.store.atomic(check);
        if (state === 'stale') return 'skipped';
        if (state === 'expired') break;
        if (messages.length > 100) throw new Error('history_page_overflow');
        messages.sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
        for (const message of messages) {
          if (message.scope.kind !== scope.kind || message.scope.guild !== scope.guild
            || message.scope.channel !== scope.channel || message.scope.parent !== scope.parent) throw new Denied();
          if (after && BigInt(message.id) <= BigInt(after)) throw new Error('history_not_advancing');
          state = await this.store.atomic(check);
          if (state === 'stale') return 'skipped';
          if (state === 'expired') break pages;
          try { await this.receive(message, true, { token, epoch: conversation.subscription_epoch }); } catch (error) { if (!(error instanceof Denied)) throw error; }
          after = message.id;
        }
        state = await this.store.atomic(async store => {
          const current = await check(store);
          if (current !== 'ok') return current;
          await store.db.query(`UPDATE conversations SET checkpoint=$2 WHERE id=$1 AND $2::text IS NOT NULL
            AND (checkpoint IS NULL OR checkpoint::numeric<$2::numeric)`, [conversation.id, after]);
          return current;
        });
        if (state === 'stale') return 'skipped';
        if (state === 'expired') break;
        if (messages.length < 100) {
          // The same conversation lock decides whether a live event is buffered or routed directly.
          for (let drained = 0; drained <= DEFAULTS.recoveryPages * 100; drained++) {
            if (this.store.now() - started >= DEFAULTS.recoveryMs) break;
            // gap을 푸는 마지막 transaction은 lease 마감 안에서만 commit한다. check() 뒤의 조회·UPDATE 왕복 중에 마감을 넘기면
            // (마감 전달로 다음 질의 전 또는 마지막 확인에서) 되돌려 gap을 남기고 budget으로 끝낸다. 토큰·구독 변경은 그대로 skipped다.
            const lease = { expiresAt: started + DEFAULTS.recoveryMs, now: this.store.now };
            let next;
            try {
              next = await this.store.atomic(async store => {
                const current = await check(store);
                if (current !== 'ok') return { done: true, cleared: false, state: current };
                const event = (await store.db.query<{ delivery_id: string; actor_id: string; scope: Scope; payload: EventInput }>(
                  'SELECT * FROM events WHERE conversation_id=$1 AND buffered=true ORDER BY event_order LIMIT 1', [conversation.id])).rows[0];
                if (event) return { event };
                await store.db.query('UPDATE conversations SET gap=false WHERE id=$1', [conversation.id]);
                if (store.now() >= lease.expiresAt) throw new Error('recovery_expired');
                return { done: true, cleared: true };
              }, lease);
            } catch (error) {
              // 마감을 넘겨 실패했으면(우리 확인·마감 검사·DB의 transaction/statement timeout 무엇이든) 한도 초과다.
              if (this.store.now() >= lease.expiresAt) break pages;
              throw error;
            }
            if (next.done) {
              if (next.cleared) return 'done';
              if (next.state === 'expired') break pages;
              return 'skipped';
            }
            const buffered = next.event!;
            try { await this.receive({ id: buffered.delivery_id, actor: buffered.actor_id, scope: buffered.scope, text: buffered.payload.text,
              kind: buffered.payload.kind, command: buffered.payload.command, target: buffered.payload.target, mention: buffered.payload.mention, urgent: buffered.payload.urgent }, true, { token, epoch: conversation.subscription_epoch }); }
            catch (error) {
              if (!(error instanceof Denied)) throw error;
              const dropped = (await this.store.db.query<{ id: string }>("UPDATE events SET buffered=false WHERE delivery_id=$1 AND provider='discord' RETURNING id", [buffered.delivery_id])).rows;
              await moveReactions(this.store.db, dropped.map(row => row.id), 'cleared');
            }
          }
          break;
        }
      }
      await this.store.audit('history_gap', conversation.id, { reason: 'recovery_budget' });
      return 'budget';
    } finally {
      await this.store.db.query('UPDATE conversations SET recovery_token=NULL,recovery_until=NULL WHERE id=$1 AND recovery_token=$2', [conversation.id, token]);
    }
  }
}

// ack_uncertain의 원인 분류. 다음 실측에서 시간 초과·기한 만료·429·거부를 가르려는 것이다.
// 오류 메시지 원문은 남기지 않는다(callback 경로에 상호작용 토큰이 들어가므로). 아는 값만 고정 문자열로 바꾼다.
export function ackFailureReason(error: unknown): string {
  if (error instanceof RateLimited) return 'rate_limited';
  if (error instanceof DiscordRejected) return `rejected:${error.status}`;
  if (error instanceof DiscordUnauthorized) return 'unauthorized';
  if (error instanceof Denied) return 'denied';
  if (error instanceof PolicyUnavailable) return 'policy_unavailable';
  // AbortSignal.timeout이 끊은 fetch는 name이 TimeoutError인 DOMException으로 실패한다.
  if ((error as { name?: unknown } | null)?.name === 'TimeoutError') return 'timeout';
  const message = error instanceof Error ? error.message : undefined;
  if (message === 'interaction_expired') return 'expired';
  if (message === 'discord_global_pause') return 'paused';
  if (message === 'discord_request_failed') return 'http_error';
  return 'error';
}
// 켜짐 판으로 저장한 버튼 글의 꺼짐 판. 버튼은 늘 뺀다. 게시 미리보기·변경 질문은 계속 필요한 글이라 버튼 안내를 '/' 안내로 바꾸고,
// 꺼짐 판이 없는 동료 기능 전용 글(실행 확인·세션 키 보기·질문 고르기)은 undefined(보내지 않음)다. '/' 제어 버튼은 스위치 밖이라 그대로다.
function unbuttoned(payload: Delivery['payload']): Delivery['payload'] | undefined {
  const { buttons = [], ...rest } = payload;
  const parsed = buttons.map(button => parseButton(button.id));
  if (parsed.every(button => button?.route === 'control')) return payload;
  if (parsed.every(button => button?.route === 'publish')) {
    // custom_id 대상 칸은 `<변경 ID>.<generation>.<digest 앞 16자>`다.
    const changeId = parsed[0]!.parts[1]!.split('.').slice(0, -2).join('.');
    return { ...rest, content: previewWithoutButton(rest.content, changeId) };
  }
  const direct = parsed.find(button => button?.parts[0] === CHANGE_DIRECT_BUTTON);
  if (direct && parsed.every(button => button?.route === 'change-question')) {
    // "직접 답하기" 대상 칸은 질문 ID(`job:세션:턴`)의 ':'를 '.'로 바꾼 꼴이다(change-question.ts).
    return { ...rest, content: changeQuestionWithoutButtons(rest.content, direct.parts[1]!.split('.').join(':')) };
  }
  return undefined;
}
// 변경 질문 글 끝의 켜짐 판 안내(버튼·말로 답하기)를 같은 기한의 꺼짐 판 안내('/answer')로 바꾼다. 못 찾으면 꺼짐 판 안내를 붙인다.
function changeQuestionWithoutButtons(content: string, question: string): string {
  const [head, tail] = CHAT_TASK_TEXT.changeQuestionFooter(true, question, '\u0000').split('\u0000') as [string, string];
  const at = content.lastIndexOf(head);
  if (at >= 0 && content.endsWith(tail) && at + head.length <= content.length - tail.length) {
    return `${content.slice(0, at)}${CHAT_TASK_TEXT.changeQuestionFooter(false, question, content.slice(at + head.length, content.length - tail.length))}`;
  }
  return `${content}\n${CHAT_TASK_TEXT.changeQuestionFooter(false, question, '질문 기한')}`;
}
export function deliveryMarker(row: Delivery): string {
  return createHash('sha256').update(row.idempotency_key).digest('hex').slice(0, 24);
}
function jsonBody(content: string): object | undefined {
  try {
    const value: unknown = JSON.parse(content);
    return value !== null && typeof value === 'object' ? value : undefined;
  } catch { return undefined; }
}
// JSON 본문(목록 페이지·제어 결과)은 marker를 JSON 필드로 넣어 메시지 전체가 그대로 파싱되게 한다.
// 일반 문장은 끝에 Discord 작은 글씨 줄(`-# `)로 붙인다(32자). 감싸기는 42자라 본문 상한 1900자에 owner 호출(최대 24자)이
// 붙어도 Discord 2000자 안이다.
export function markedContent(content: string, marker: string): string {
  const data = jsonBody(content);
  return data === undefined ? `${content}\n-# ref:${marker}` : JSON.stringify({ ref: marker, data });
}
// markedContent가 표식 밖에 싣는 본문. JSON으로 읽히면 다시 직렬화한 글이라 저장한 글과 다를 수 있다(게시 직전 검사가 둘을 견준다).
export function shownContent(content: string): string {
  const data = jsonBody(content);
  return data === undefined ? content : JSON.stringify(data);
}
// 옛 꼬리(`[ref:<marker>]`)도 찾는다. 배포 전에 보낸 글이 unknown으로 남아 있을 수 있어서다.
export function hasMarker(content: string, marker: string): boolean {
  if (content.endsWith(`\n-# ref:${marker}`) || content.endsWith(`[ref:${marker}]`)) return true;
  const body = jsonBody(content) as { ref?: unknown; data?: unknown } | undefined;
  return !!body && !Array.isArray(body) && body.ref === marker && 'data' in body;
}
// 멘션으로 연 스레드의 제목. owner 메시지 앞부분에서 멘션·채널·역할·사용자 이모지·시각 표기와 마크업을 뺀다.
export const THREAD_TITLE_MAX = 40;
export const THREAD_TITLE_FALLBACK = '새 대화';
export function threadTitle(text: string): string {
  const plain = text
    .replace(/<(?:@[!&]?|#)\d+>|<a?:\w+:\d+>|<t:-?\d+(?::[tTdDfFR])?>|@(?:everyone|here)\b/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(?:-#|#{1,3}|>{1,3}|[-*]|\d+\.)\s+/gm, '')
    .replace(/[*_~`|]/g, '')
    .replace(/\s+/g, ' ').trim();
  return Array.from(plain).slice(0, THREAD_TITLE_MAX).join('').trim() || THREAD_TITLE_FALLBACK;
}
// 게시 루프 한 바퀴가 반응 동기화를 기다리는 상한. 반응 REST가 멈춰도 다음 답 게시는 이만큼만 늦는다.
export const REACTION_WAIT_MS = 1000;
// 채널 글에서 여는 경보 스레드의 행. 글 하나에는 스레드를 하나만 열 수 있어 같은 글에서 다시 열어도 둘이 되지 않는다.
// 그래서 이 행은 결과를 몰라도 unknown으로 두지 않고 pending으로 돌려 다시 연다. 같은 조건의 SQL이 store.ts의 OPENS_FROM_POST다.
const opensFromPost = (row: Pick<Delivery, 'payload'>): boolean => row.payload.kind === 'thread' && row.payload.after !== undefined;
// 이름 경보의 채널 글. 경보의 이름, 심각도, 네임스페이스, 건수만 보여야 해서 설정과 상관없이 ref 줄을 달지 않는다.
const alertPost = (row: Pick<Delivery, 'idempotency_key'>): boolean => row.idempotency_key.startsWith(ALERT_POST_KEY);
export class DiscordPublisher {
  private readonly reactions: ReactionSync;
  constructor(private readonly store: Store, private readonly gate: PolicyGate, private readonly rest: DiscordRest, private readonly log: Log = jsonLog,
    private readonly dailyNotes = true,
    // 확인 카드에 대한 말을 받는가(FRONT_APPROVAL).
    private readonly approvalCards = false,
    // ref 줄 없이 찾는 길(FRONT_SENT_LOOKUP). 없으면 ref로만 찾는다.
    private readonly lookup?: SentLookup,
    // 새 글에 ref 줄을 달지 않는가(FRONT_POST_REF=off). lookup이 있을 때만 켠다: 없으면 응답을 잃은 글을 찾을 길이 없다.
    private readonly withoutRef = false,
    // lookup을 모든 글에 쓰는가(FRONT_SENT_LOOKUP). 거짓이면 ref 줄이 없는 이름 경보의 채널 글에만 쓴다.
    private readonly lookupAll = true,
    // 감독의 답을 지금 보낼 수 있는가(감독 연결). 거짓이면 경보 스레드가 그 답을 기다리지 않는다.
    private readonly repliesOpen: () => boolean = () => false) {
    this.reactions = new ReactionSync(store, rest, log);
  }
  private reactionRound: Promise<void> | undefined;
  // 반응 상태를 Discord에 맞춘다. 게시 루프 한 바퀴마다(게시 확정 직후 포함) 부른다.
  // 반응 REST는 호출마다 수 초까지 걸릴 수 있어, 게시 루프는 REACTION_WAIT_MS까지만 기다리고 남은 동기화는 뒤에서 끝나게 둔다.
  // 동기화는 한 번에 하나만 돈다. 앞 바퀴가 아직 돌면 새로 시작하지 않고 그것을 다시 같은 상한만큼 기다린다.
  // 반응 오류·DB 오류는 로그만 남긴다. 게시 결과와 루프의 바쁨 판단을 바꾸지 않는다.
  private async syncReactions(): Promise<void> {
    this.reactionRound ??= this.reactions.sync().then(() => undefined, error => { this.log('reaction_sync_failed', errorInfo(error)); })
      .finally(() => { this.reactionRound = undefined; });
    let timer: NodeJS.Timeout | undefined;
    const wait = new Promise<void>(resolve => { timer = setTimeout(resolve, REACTION_WAIT_MS); timer.unref?.(); });
    try { await Promise.race([this.reactionRound, wait]); } finally { clearTimeout(timer); }
  }
  private async authorized(row: Delivery): Promise<Policy> {
    // Alert coalescing may have replaced the scope since this delivery was claimed.
    const current = (await this.store.db.query<{ service_ids: string[] }>('SELECT service_ids FROM outbox WHERE id=$1', [row.id])).rows[0];
    if (!current) throw new Denied();
    row.service_ids = current.service_ids;
    const policy = await this.gate.authorize(row.owner_id, row.scope);
    if (!row.service_ids.every(service => policy.services.includes(service))) throw new Denied();
    row.policy_revision = policy.revision;
    await this.store.db.query('UPDATE outbox SET policy_revision=$2 WHERE id=$1', [row.id, policy.revision]);
    if (row.payload.channel !== row.scope.channel || row.payload.classification !== 'safe_summary') throw new Denied();
    if (row.scope.kind !== 'channel') {
      const conversation = await this.store.conversation(row.scope);
      if (conversation && conversation.owner_id !== row.owner_id) throw new Denied();
      if (row.conversation_id && !conversation?.active) throw new Denied();
      if (row.conversation_id && conversation?.gap) throw new HistoryGap();
    }
    return policy;
  }
  // 예약 브리핑 사본은 그 예약이 지금 켜져 있고 예정 시각에서 skipAfterMs가 지나지 않았을 때만 보낸다. 예약 끄기가 막지 못한 행(발송 중에 끈 뒤 429로 돌아온 행)을 여기서 막는다.
  // 이 확인 뒤에 끄기가 끝나도 발송 전 sending은 끄기가 blocked로 바꾸고 dispatch 표시가 lost로 실패한다.
  // reconcile(unknown 확인)에는 걸지 않는다. 보냈을 수 있는 행을 blocked로 바꾸면 안 된다.
  private async scheduled(row: Delivery): Promise<void> {
    const copy = (await this.store.db.query<{ enabled: boolean | null; slot_at: string | number | null }>(`SELECT s.enabled,r.slot_at FROM briefing_copies c
      LEFT JOIN schedules s ON s.id=c.schedule_id LEFT JOIN briefing_runs r ON r.schedule_id=c.schedule_id AND r.slot_date=c.slot_date WHERE c.message_key=$1`, [row.message_key])).rows[0];
    if (copy && (!copy.enabled || (copy.slot_at !== null && this.store.now() - Number(copy.slot_at) > BRIEFING.skipAfterMs))) throw new Denied();
  }
  async deliver(): Promise<boolean> {
    const row = await this.store.claimDelivery(this.dailyNotes);
    if (!row) { await this.syncReactions(); return false; }
    try { return await this.deliverRow(row); }
    finally { await this.syncReactions(); }
  }
  private async deliverRow(row: Delivery): Promise<boolean> {
    let dispatched = false;
    let wired = false;
    let remoteId: string | null = null;
    try {
      const policy = await this.authorized(row);
      await this.scheduled(row);
      // 켜져 있을 때 발송함에 남긴 카드를 끈 뒤에 보내면, 답해도 아무 일이 없는 카드가 뜬다.
      // 보내기 전에 정지나 취소로 끝난 카드도 같다.
      if (row.idempotency_key.startsWith(APPROVAL_CARD_KEY) && !(this.approvalCards && (await this.store.db.query("SELECT 1 FROM front_approval_cards WHERE card_job_id = $1 AND state = 'waiting'",
        [row.idempotency_key.slice(APPROVAL_CARD_KEY.length)])).rows.length)) throw new Denied();
      // 켜짐 때 저장한 버튼 글을 스위치를 끈 게시 서버가 보낸다(AC-23). 지금 스위치로 다시 고르고, 꺼짐 판이 없는 글은 막는다.
      if (!this.store.colleague) {
        // 여러 쪽 글의 버튼은 마지막 쪽에만 있다. 앞 쪽도 같은 글(message_key)의 버튼으로 판단해야 동료 전용 글의 앞 쪽이 새지 않는다.
        const buttons = row.payload.buttons?.length ? row.payload.buttons : await this.laterPageButtons(row);
        const payload = buttons?.length ? unbuttoned({ ...row.payload, buttons }) : row.payload;
        if (!payload) {
          await this.blockColleagueOnly(row);
          throw new Denied();
        }
        // 앞 쪽은 본문을 바꾸지 않는다. 버튼 안내는 마지막 쪽 끝에만 있다.
        if (row.payload.buttons?.length) row = { ...row, payload };
      }
      const pause = await this.store.discordPauseUntil(row.payload.channel);
      if (pause > this.store.now()) { await this.store.pauseDelivery(row, 'discord_global_pause'); return true; }
      const marker = deliveryMarker(row);
      if (row.payload.kind === 'message' && row.payload.content.length > 1900) throw new Denied();
      if (opensFromPost(row)) {
        const post = await this.store.openFrom(row);
        // 채널 글이 나가지 않았는데 스레드만 따로 열지 않는다. 닫으면 다음 알림이 글과 스레드를 새로 연다.
        if (!post) throw new Denied();
        // 감독의 답은 다른 루프(front-reply-sender.ts)가 보내 발송함의 차례가 닿지 않는다. 아래의 요청이 429를 받으면 그 답도 채널의 휴지만큼 밀린다.
        if (this.repliesOpen() && await this.store.replyWaits(row.payload.channel, post.at)) { await this.store.pauseDelivery(row, 'reply_first'); return true; }
        row = { ...row, payload: { ...row.payload, fromMessage: post.id } };
        if (this.store.now() - post.at >= DEFAULTS.unknownDeliveryMs) {
          await this.settleOpening(row, 'delivery_unresolved_retired', { reason: 'unknown_deadline', resend: false });
          return true;
        }
      }
      // 최종 본문을 바이트로 굳혀 검사하고 정책 판·목적지에 묶는다. 이 뒤로는 그 바이트만 나간다(src/outbound.ts).
      const target: OutboundTarget = row.payload.kind === 'thread'
        ? { kind: 'discord-thread', channel: row.payload.channel, ...(row.payload.fromMessage ? { from: row.payload.fromMessage } : {}) }
        : { kind: 'discord-message', channel: row.payload.channel };
      const bare = this.bare(row);
      const payload = finalPayload(target, row.payload.kind === 'thread' ? await this.threadBody(row, marker) : this.messageBody(row, marker, bare));
      const post = this.post(row);
      // 공개 검사는 이 행을 인가한 그 정책의 표식으로 한다. 결과는 같은 판에 묶여, 보내기 전에 판이 바뀌면 다시 검사된다.
      // 저장된 라벨(safe_summary)은 통과 근거가 아니다. 걸리면 blocked이고 사유 코드만 감사에 남는다.
      const pages = await this.storedPages(row);
      const check = checkOutbound(payload, { policyRevision: row.policy_revision, scan: discordScan(policy, pages.length > 1 ? pages.join('') : undefined,
        pages.map(stored => ({ stored, shown: shownContent(stored) }))) });
      // authorized() 뒤의 대기 사이에 커밋된 /revoke·구독 끄기는 여기서 막힌다(발송 시작 기준점, store.dispatchDelivery).
      const dispatch = await this.store.dispatchDelivery(row);
      if (dispatch === 'gap') throw new HistoryGap();
      if (dispatch === 'blocked') await this.store.audit('delivery_blocked_before_dispatch', row.id, { attempt: row.attempt });
      if (dispatch !== 'dispatched') return true;
      dispatched = true;
      const sent = sentId(await sendOutbound(payload, check, {
        // 검사 뒤 정책 판이 바뀌었으면 보내지 않는다. 행은 다시 잡혀 새 판으로 인가·검사된다.
        revision: async () => (await this.gate.authorize(row.owner_id, row.scope)).revision,
        ledger: { admit: (target, digest) => this.store.admitOutbound(row, target, digest, post && shownDigest(this.bareContent(row))) },
        wire: { wire: (method, path, body) => { wired = true; if (post) this.lookup?.begin(post.nonce, bare); return this.rest.wire(method, path, body); } },
      }));
      remoteId = sent.id;
      if (post) this.lookup?.placed(post, sent.id, 'response');
      await this.confirm(row, sent.id);
    } catch (error) {
      if (remoteId !== null) await this.store.deliveryState(row, 'unknown', remoteId);
      else if (error instanceof PolicyUnavailable || error instanceof DiscordUnauthorized || error instanceof HistoryGap) {
        await this.store.pauseDelivery(row, error.message);
      // 첫 만들기가 403이면 생긴 스레드가 없으므로 아래의 거절로 닫는다. 앞서 보낸 적이 있으면(sent_digest) 응답만 잃은 스레드가 있을 수 있다.
      } else if (wired && opensFromPost(row) && !(error instanceof DiscordRejected && error.status === 403 && !row.sent_digest)) {
        // 400은 그 글에 스레드가 이미 있을 때, 404는 글이 지워졌을 때도 온다. 둘 다 스레드가 이미 열려 있을 수 있다.
        if (error instanceof DiscordRejected) await this.settleOpening(row, 'discord_delivery_rejected', { status: error.status });
        else await this.reopen(row, error);
      } else if (error instanceof OutboundRefused && error.reason === 'policy_changed') await this.store.pauseDelivery(row, 'policy_changed');
      else if (error instanceof OutboundRefused && error.reason === 'public_check') await this.store.atomic(async store => {
        await store.deliveryState(row, 'blocked');
        // 뒤 쪽은 이 쪽이 sent가 아니라 게시되지 않지만, pending으로 두면 원문 정리(끝 상태만 고른다)가 걸린 본문을 비우지 못한다.
        await store.db.query("UPDATE outbox SET state='blocked' WHERE message_key=$1 AND page_index>$2 AND state='pending'", [row.message_key, row.page_index]);
        await store.audit('delivery_public_check_blocked', row.id, { attempt: row.attempt });
      });
      else if (error instanceof DiscordRejected) await this.store.atomic(async store => {
        const resend = error.status === 404 && row.payload.resend;
        // confirm과 같은 잠금 차례다: 경보 수신의 잠금이 먼저고 발송함의 행이 나중이다.
        if (resend) await lockAlertAdmission(store.db);
        await store.deliveryState(row, 'blocked');
        await store.audit('discord_delivery_rejected', row.id, { status: error.status });
        if (resend) await resendFiring(store, row);
      });
      else if (error instanceof Denied) await this.store.deliveryState(row, 'blocked');
      else if (error instanceof RateLimited) {
        await this.store.recordRateLimit(error, row.payload.channel);
        await this.store.deliveryState(row, row.attempt > DEFAULTS.maxRetries ? 'blocked' : 'pending', null, Math.max(1000, error.retryAfterMs));
        await this.store.audit('discord_rate_limit', row.id, { attempt: row.attempt, retryAfterMs: error.retryAfterMs, global: error.global, bucket: error.bucket });
      }
      // 전송 자리에 닿기 전의 실패(발송함 대조의 DB 오류 등)는 보낸 것이 없다. 닿은 뒤의 실패만 결과 불명이다.
      else if (!dispatched || !wired) await this.store.pauseDelivery(row, 'before_dispatch');
      else await this.store.deliveryState(row, 'unknown');
    }
    return true;
  }
  // 채널 글에서 연 스레드가 있으면 그것으로 확정하고, 없으면 닫는다. 읽지 못한 것은 없음이 아니므로 닫지 않고 다시 연다.
  private async settleOpening(row: Delivery, kind: string, detail: Record<string, unknown>): Promise<void> {
    let thread: string | undefined;
    try { thread = await this.rest.openedFrom(row.payload.channel, row.payload.fromMessage!); }
    catch (error) { return this.reopen(row, error); }
    if (thread === undefined) return this.store.atomic(async store => {
      await store.deliveryState(row, 'blocked');
      await store.audit(kind, row.id, detail);
    });
    // ID를 아는 스레드를 적지 못한 것은 대조가 그 ID로 다시 적는다.
    try { await this.confirm(row, thread); } catch { await this.store.deliveryState(row, 'unknown', thread); }
  }
  private async reopen(row: Delivery, error: unknown): Promise<void> {
    if (error instanceof RateLimited) {
      await this.store.recordRateLimit(error, row.payload.channel);
      await this.store.recordOpeningPause(row.payload.channel, error.retryAfterMs);
      await this.store.audit('discord_rate_limit', row.id, { attempt: row.attempt, retryAfterMs: error.retryAfterMs, global: error.global, bucket: error.bucket });
    }
    await this.store.pauseDelivery(row, 'thread_reopen', error instanceof RateLimited ? Math.max(1000, error.retryAfterMs) : 0);
  }
  // 봇이 이미 보낸 글을 고친다(카드 상태 표시 등). 같은 채널에 보낸 글(outbox의 sent 메시지)에만 가고, 본문은 발송 한 길의 검사를 지난다.
  async edit(input: { owner: string; scope: Scope; message: string; content: string }): Promise<void> {
    const policy = await this.gate.authorize(input.owner, input.scope);
    const body: DiscordEditBody = { content: input.content, allowed_mentions: { parse: [] } };
    const payload = finalPayload({ kind: 'discord-edit', channel: input.scope.channel, message: input.message }, body);
    await sendOutbound(payload, checkOutbound(payload, { policyRevision: policy.revision, scan: discordScan(policy) }), {
      revision: async () => (await this.gate.authorize(input.owner, input.scope)).revision,
      ledger: { admit: target => target.kind === 'discord-edit' ? this.store.admitEdit(target.channel, target.message) : Promise.resolve(false) },
      wire: this.rest,
    });
  }
  // 같은 글(같은 message_key)의 저장한 쪽을 차례대로. 쪽은 원래 본문을 자른 조각이라 빈 문자열로 이으면 되살아난다.
  // 모든 쪽이 같은 쪽 목록을 보므로 한 쪽이 걸리면 그 글의 모든 쪽이 막힌다. 스레드 행은 빈 목록이다.
  private async storedPages(row: Delivery): Promise<string[]> {
    if (row.payload.kind !== 'message') return [];
    return (await this.store.db.query<{ content: string }>(`SELECT payload->>'content' AS content FROM outbox
      WHERE message_key=$1 ORDER BY page_index`, [row.message_key])).rows.map(page => page.content);
  }
  private async laterPageButtons(row: Delivery): Promise<OutboxButton[] | undefined> {
    if (row.payload.kind !== 'message') return;
    const found = (await this.store.db.query<{ buttons: OutboxButton[] | string }>(`SELECT payload->'buttons' AS buttons FROM outbox
      WHERE message_key=$1 AND page_index>$2 AND payload ? 'buttons' ORDER BY page_index DESC LIMIT 1`, [row.message_key, row.page_index])).rows[0];
    if (!found) return;
    return typeof found.buttons === 'string' ? JSON.parse(found.buttons) as OutboxButton[] : found.buttons;
  }
  // 이 쪽은 호출자가 Denied로 blocked로 바꾼다. 뒤 쪽은 앞 쪽이 sent가 아니라 게시되지 않지만, pending으로 두면 원문 정리
  // (끝 상태만 고른다)가 본문을 비우지 못하므로 같이 끝낸다. 뒤 쪽은 아직 잡힌 적이 없어 pending이다.
  private async blockColleagueOnly(row: Delivery): Promise<void> {
    await this.store.atomic(async store => {
      await store.db.query("UPDATE outbox SET state='blocked' WHERE message_key=$1 AND page_index>$2 AND state='pending'", [row.message_key, row.page_index]);
      await store.audit('delivery_blocked_colleague_off', row.id, { attempt: row.attempt });
    });
  }
  // 새 찾기가 다루는 글. 스레드는 연 메시지의 ID나 이름의 표식으로 찾으므로 넣지 않는다. 새 찾기가 꺼져 있으면 없다.
  private post(row: Delivery): Post | undefined {
    if (!this.lookup || row.payload.kind !== 'message' || !(this.lookupAll || alertPost(row))) return undefined;
    return { ref: { table: 'outbox', id: row.id }, kind: row.page_index === 0 && row.payload.replyTo ? 'outbox_reply' : 'outbox_plain',
      nonce: deliveryMarker(row), channel: row.payload.channel };
  }
  // 표식을 넣기 전의 본문.
  private bareContent(row: Delivery): string {
    return row.page_index === 0 && row.payload.ownerCall === true ? `<@${row.owner_id}> ${row.payload.content}` : row.payload.content;
  }
  // ref 없이 저장한 글 그대로 보낼 글인가. 다시 직렬화해도 글자가 같은 JSON은 {ref,data}로 감싸지 않는다(그 칸도 관리자에게 보인다).
  private bare(row: Delivery): boolean {
    return (this.withoutRef || alertPost(row)) && row.payload.kind === 'message' && !needsRef(this.bareContent(row));
  }
  // 답장·owner 호출은 첫 쪽에만 건다. 뒤 쪽까지 걸면 한 답에 알림·답장 줄이 쪽 수만큼 붙는다.
  // 답장 대상이 지워졌으면(fail_if_not_exists=false) Discord가 일반 글로 게시해 답이 막히지 않는다.
  private messageBody(row: Delivery, marker: string, bare: boolean): DiscordMessageBody {
    const first = row.page_index === 0;
    const call = first && row.payload.ownerCall === true;
    const reply = first ? row.payload.replyTo : undefined;
    const allowed: AllowedMentions = { parse: [], ...(call ? { users: [row.owner_id] as [string] } : {}), ...(reply ? { replied_user: false as const } : {}) };
    const buttons = row.payload.buttons;
    if (buttons?.some(button => !buttonAllowed(button.id))) throw new Denied();
    const content = this.bareContent(row);
    return { content: bare ? content : markedContent(content, marker), nonce: marker, enforce_nonce: true, allowed_mentions: allowed,
      ...(reply ? { message_reference: { message_id: reply, fail_if_not_exists: false as const } } : {}),
      ...(buttons?.length ? { components: [{ type: 1 as const, components: buttons.map(button => ({ type: 2 as const,
        style: button.style === 'primary' ? 1 as const : 2 as const, label: button.label, custom_id: button.id })) }] } : {}) };
  }
  private async threadBody(row: Delivery, marker: string): Promise<DiscordThreadBody> {
    const name = await this.threadName(row, marker);
    return row.payload.fromMessage ? { name, auto_archive_duration: 1440 } : { name, type: 11, auto_archive_duration: 1440 };
  }
  // 메시지에서 여는 스레드는 owner 원문으로 제목을 짓는다. 원문은 outbox에 두지 않고 게시 때 events에서 읽는다
  // (outbox 본문 보존 정리가 이 칸을 모른다). 경보 글에서 여는 스레드는 경보의 이름이고 표식이 없다.
  // 메시지 없이 여는 스레드는 표식 이름이다. 경보 행이면 표식 이름을 끝에 둔다. 대조는 그 표식으로 한다.
  private async threadName(row: Delivery, marker: string): Promise<string> {
    const posted = opensFromPost(row);
    if (posted || !row.payload.fromMessage) {
      const event = (await this.store.db.query<{ alert: unknown }>("SELECT payload->'alert' AS alert FROM events WHERE id=$1", [row.payload.content])).rows[0];
      return alertThreadName(storedAlert(event?.alert), posted ? undefined : `homelab-${marker}`);
    }
    const event = (await this.store.db.query<{ text: string | null }>("SELECT payload->>'text' AS text FROM events WHERE id=$1", [row.payload.content])).rows[0];
    return threadTitle(event?.text ?? '');
  }
  async reconcile(): Promise<void> {
    await this.store.retireUnknownDeliveries();
    const pause = (await this.store.db.query<{ value: number }>("SELECT value FROM controls WHERE key='discord_reconcile_after'")).rows[0];
    let searchPaused = !!pause && pause.value > this.store.now();
    // 외부 ID가 없는 행은 available_at이 unknown 진입 시각(24시간 폐기 기준)이라, 검색 간격은 reconcile_after로 따로 본다.
    for (const row of (await this.store.db.query<Delivery>(`SELECT * FROM outbox WHERE state='unknown'
      AND (external_id IS NOT NULL AND available_at<=$1 OR external_id IS NULL AND COALESCE(reconcile_after,0)<=$1)
      ORDER BY (external_id IS NOT NULL) DESC,created_at LIMIT 100`, [this.store.now()])).rows) {
      const post = this.post(row);
      const bare = !!post && this.lookup?.bare(post) === true;
      // ref 없이 보낸 글을 이미 받은 nonce가 짚으면 Discord를 읽지 않으므로 일시정지와 상관없이 확정한다. ref를 끈 봇은 찾기가 쉬는 동안
      // ref를 단 글도 그렇게 한다: 앞 행이 바퀴마다 429를 받으면 뒤 행의 차례가 오지 않는다.
      const received = !row.external_id && post && (bare || (searchPaused && this.withoutRef)) ? this.lookup?.received(post) : undefined;
      if (!row.external_id && !received && (searchPaused || await this.store.discordPauseUntil(row.payload.channel) > this.store.now())) continue;
      let searched = false;
      try {
        await this.authorized(row);
        let found: { id: string } | undefined = row.external_id ? { id: row.external_id } : undefined;
        if (!found) {
          searched = true;
          if (!received && !bare) found = await this.rest.findDelivery(row.payload.channel, deliveryMarker(row), row.payload.kind, row.payload.fromMessage);
        }
        if (found) {
          const confirmed = await this.confirm(row, found.id);
          if (confirmed && searched && post) this.lookup?.placed(post, found.id, 'ref');
        }
        // A bounded search miss is not proof of absence; keep unknown, never auto-resend.
        else if (!post || !await this.fill(row, post, received)) await this.store.deferSearch(row);
      } catch (error) {
        if (error instanceof RateLimited) {
          await this.store.recordRateLimit(error, row.payload.channel);
          // GREATEST의 controls.value는 충돌한 discord_reconcile_after 한 행뿐이고 늘 숫자로만 쓴다(다른 키 값과 무관).
          await this.store.db.query(`INSERT INTO controls VALUES ('discord_reconcile_after',to_jsonb($1::bigint))
            ON CONFLICT (key) DO UPDATE SET value=to_jsonb(GREATEST(controls.value::bigint,$1::bigint))`,
          [this.store.now() + Math.max(1000, error.retryAfterMs)]);
          await this.store.audit('discord_reconcile_rate_limit', row.id, { retryAfterMs: error.retryAfterMs });
          searchPaused = true;
          continue;
        }
        if (error instanceof Denied) await this.store.deliveryState(row, 'blocked');
        else if (row.external_id) await this.store.deferConfirmation(row);
        else if (searched) await this.store.deferSearch(row);
      }
    }
  }
  // ref로 못 찾은 글을 새 찾기로 메운다. received는 nonce로 이미 찾은 글이다. 확정했으면 true.
  private async fill(row: Delivery, post: Post, received: Found | undefined): Promise<boolean> {
    const lookup = this.lookup!;
    const found = received ?? await lookup.find(post);
    if (!found || !await this.confirm(row, found.id, store => lookup.claimable(store.db, post, found))) return false;
    lookup.filled(post, found);
    return true;
  }
  // guard는 확정하는 트랜잭션 안에서 본다. 거짓이면 아무것도 바꾸지 않는다. 이 호출이 확정했으면 true.
  private async confirm(row: Delivery, externalId: string, guard?: (store: Store) => Promise<boolean>): Promise<boolean> {
    return this.store.atomic(async store => {
      if (row.payload.kind === 'thread') {
        // Same lock order as alert admission; payload coalescing and thread confirmation cannot cross.
        await store.db.query(`INSERT INTO controls VALUES ('alert_admission','false') ON CONFLICT DO NOTHING`);
        await store.db.query(`SELECT * FROM controls WHERE key='alert_admission' FOR UPDATE`);
      }
      const current = (await store.db.query<{ state: string; service_ids: string[] }>(
        'SELECT state,service_ids FROM outbox WHERE id=$1 AND lease_token=$2 FOR UPDATE', [row.id, row.lease_token])).rows[0];
      if (!current || !['sending', 'unknown'].includes(current.state)) return false;
      if (guard && !await guard(store)) return false;
      const policy = await this.gate.withDatabase(store.db).authorize(row.owner_id, row.scope);
      if (!current.service_ids.every(service => policy.services.includes(service))) throw new Denied();
      if (row.payload.kind === 'thread') {
        const scope: Scope = { ...row.scope, kind: 'thread', parent: row.scope.channel, channel: externalId };
        const id = store.scopeId(scope);
        await store.db.query(`INSERT INTO conversations(id,owner_id,scope,channel_id,created_at) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT DO NOTHING`, [id, row.owner_id, JSON.stringify(scope), externalId, store.now()]);
        await store.ownedConversation(scope, row.owner_id, true);
        await store.db.query('UPDATE events SET conversation_id=$2,scope=$3 WHERE id=$1', [row.payload.content, id, JSON.stringify(scope)]);
        const event = (await store.db.query<{ payload: { command?: string; urgent?: boolean; group?: string; text: string; alert?: unknown } }>(
          'SELECT payload FROM events WHERE id=$1', [row.payload.content])).rows[0]!;
        if (event.payload.command === 'alert') {
          const key = `incident-summary:${row.id}`;
          await store.db.query('UPDATE incidents SET conversation_id=$2,delivery_key=$3 WHERE group_key=$1', [event.payload.group, id, key]);
          await store.db.query('UPDATE events SET accepted=true WHERE id=$1', [row.payload.content]);
          await store.enqueue({ key, actor: row.owner_id, scope, conversation: id, revision: row.policy_revision, services: current.service_ids,
            payload: { kind: 'message', channel: externalId, content: event.payload.text, classification: 'safe_summary',
              ...(storedAlert(event.payload.alert)?.status === 'firing' && !resentOpening(row.idempotency_key) ? { resend: true } : {}) } });
        } else {
          // 스레드를 만드는 사이 작업 레인이 닫혔다. 이미 만든 스레드에 이유를 남긴다. 던지면 이 전달이 unknown으로 남아 되풀이된다.
          try {
            await store.accept(row.payload.content, event.payload.command === 'task' ? 'task' : event.payload.command === 'read' ? 'read' : 'chat', row.policy_revision,
              event.payload.urgent || event.payload.command === 'urgent');
          } catch (error) {
            if (!(error instanceof LaneClosed)) throw error;
            await store.db.query(`UPDATE events SET accepted=true,payload=payload || '{"ignored":"task_refused"}'::jsonb WHERE id=$1`, [row.payload.content]);
            await store.enqueue({ key: `task-refused:${row.id}`, actor: row.owner_id, scope, conversation: id, revision: row.policy_revision, services: current.service_ids,
              payload: { kind: 'message', channel: externalId, content: taskLaneClosedText(error.reason, store.colleague), classification: 'safe_summary' } });
          }
        }
        await store.ackNotice(row.payload.content);
      }
      await store.deliveryState(row, 'sent', externalId);
      // 대화 답의 마지막 쪽이 sent로 확정되면 그 owner 메시지의 봇 반응을 모두 지운다. unknown인 동안은 여기 오지 않는다.
      if (row.job_id && row.message_key === `result:${row.job_id}` && !(await store.db.query(
        'SELECT 1 FROM outbox WHERE message_key=$1 AND page_index>$2', [row.message_key, row.page_index])).rows.length) {
        await settleReactions(store.db, row.job_id, 'cleared');
      }
      return true;
    });
  }
}

// An injected authenticated Gateway supplies metadata; arbitrary message content never supplies scope.
export interface GatewayFrame {
  id: string; author: { id: string; bot?: boolean }; webhook_id?: string;
  channel_id: string; guild_id?: string; content?: string; mentions?: { id: string }[];
  // 답장의 참조 글. 참조 글이 지워졌으면 null이고, Discord가 싣지 않으면 없다. 둘 다 답장 참조 없음으로 본다.
  referenced_message?: { id: string; author: { id: string } } | null;
  message_reference?: { message_id?: string } | null;
  type?: number; edited_timestamp?: unknown;
}
// Discord 메시지 종류 REPLY. 참조 글이 지워지거나 빠져도 남고, 전달 글은 참조가 있어도 이 종류가 아니라서 답장을 이 값으로 가른다.
const REPLY_TYPE = 19;
export async function gatewayMessage(frame: GatewayFrame, botId: string,
  lookup: (channel: string) => Promise<{ type: number; parent_id?: string; guild_id?: string }>): Promise<EventInput> {
  const channel = await lookup(frame.channel_id);
  const kind = channel.type === 1 ? 'dm' : channel.type === 11 ? 'thread' : channel.type === 0 ? 'channel' : undefined;
  if (!kind || (kind !== 'dm' && (!frame.guild_id || channel.guild_id !== frame.guild_id))) throw new Denied();
  const repliedId = frame.message_reference?.message_id ?? frame.referenced_message?.id ?? '';
  return { id: frame.id, actor: frame.author.id, bot: frame.author.bot, webhook: !!frame.webhook_id,
    // 일반 채널(type 0)의 parent_id는 카테고리다. scope.parent는 스레드의 부모 채널만 뜻한다.
    scope: { kind, guild: frame.guild_id ?? null, channel: frame.channel_id, parent: kind === 'thread' ? channel.parent_id ?? null : null },
    text: frame.content ?? '', kind: 'message', mention: frame.mentions?.some(m => m.id === botId),
    ...(snowflake(botId) ? { botUser: botId } : {}),
    ...(frame.type === REPLY_TYPE ? { reply: true as const } : {}),
    ...(frame.type === REPLY_TYPE && !frame.referenced_message && snowflake(frame.message_reference?.message_id ?? '') ? { replyRef: frame.message_reference!.message_id! } : {}),
    ...(frame.type === REPLY_TYPE && snowflake(repliedId) ? { replyToMessage: repliedId } : {}),
    ...(frame.edited_timestamp ? { edited: true as const } : {}),
    ...(frame.referenced_message?.author.id === botId && snowflake(frame.referenced_message.id) ? { replyTo: frame.referenced_message.id } : {}) };
}
const snowflake = (value: string) => /^\d{1,20}$/.test(value);
