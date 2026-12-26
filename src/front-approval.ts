// 확인 카드와 "올려": 보호 경로를 건드리는 변경을 관리자가 이번에 받은 그 메시지로만 승인하게 한다(표는 migrations/038_front_approval.sql).
// 판정은 judgeCardWord 하나다. 입력은 이번 메시지와 카드 행뿐이고 앞 대화, 인용 목록, 모델이 만든 글의 자리가 없다. 그래서 어떤 자료에 "올려"가
// 있어도 승인이 되지 않는다. 게시하는 쪽은 spendApproval로 승인 하나를 한 번만 쓴다.
import { isWriteBlocked, repositoryKey } from './blocked-repositories.js';
import { BranchNameSchema } from './change-contracts.js';
import { isProtectedPath } from './change-policy.js';
import { DiscordRejected } from './contracts.js';
import type { EventInput } from './contracts.js';
import type { Database } from './database.js';
import { CARD_ANSWERS, renderApprovalCard, whichCard } from './front-approval-text.js';
import { inputById, inputScope, inputWithdrawn } from './front-input-jobs.js';
import type { Log } from './log.js';
import { digestOf } from './olive-control-canonical.js';
import type { Policy } from './policy.js';
import { intakeOpen, readStopLedger } from './stop-ledger.js';
import type { Store } from './store.js';
import { z } from 'zod';

type Db = Pick<Database, 'query'>;

// 카드에 답할 수 있는 시간과, 승인한 뒤 게시를 시작해야 하는 시간. 038의 CHECK와 같은 값이다. 둘 다 정각부터 지난 것이다.
export const APPROVAL = Object.freeze({ cardMs: 24 * 3_600_000, spendMs: 10 * 60_000 });
export const APPROVE_WORD = '올려';
export const DECLINE_WORD = '취소';

// ---- 이번 메시지

export interface ApprovalMessage {
  readonly id: string;
  readonly authorId: string;
  readonly channelId: string;
  // Discord가 준 글 전체. 멘션이나 인용을 떼지 않는다.
  readonly content: string;
  readonly edited: boolean;
  // 봇 글에 단 답장이면 그 글의 ID, 다른 글이나 알 수 없는 글에 단 답장이면 other다.
  readonly repliesTo: string | null;
}
export const OTHER_REPLY = 'other';
export const approvalMessage = (input: Pick<EventInput, 'id' | 'actor' | 'scope' | 'text' | 'edited' | 'replyTo' | 'reply'>): ApprovalMessage =>
  ({ id: input.id, authorId: input.actor, channelId: input.scope.channel, content: input.text, edited: input.edited === true,
    repliesTo: input.replyTo ?? (input.reply ? OTHER_REPLY : null) });

// 비슷하지만 승인이나 거절이 아닌 말. 카드가 기다릴 때만 안내한다. "응", "네"는 올리브의 다른 물음에 한 답일 수 있어 넣지 않는다.
const NEAR = /^(?:올려(?:\s*(?:줘요?|주세요|라|요))?|취소(?:\s*해)?(?:\s*(?:줘요?|주세요|요))?|ㅇㅋ|오케이|ok(?:ay)?)[\s.!~?]*$/iu;
export type CardWord = 'approve' | 'decline' | 'near';
export function cardWord(content: string): CardWord | undefined {
  // 고쳐서 맞추지 않는다. Discord는 보낼 때 앞뒤 공백을 떼므로 여기서 떼지 않는다.
  if (content === APPROVE_WORD) return 'approve';
  if (content === DECLINE_WORD) return 'decline';
  return NEAR.test(content.replace(/<@!?\d+>/g, '').trim()) ? 'near' : undefined;
}

// ---- 카드

const CardRow = z.object({
  cardJobId: z.string(), inputJobId: z.string(), channelId: z.string(), repository: z.string(), fileCount: z.number().int(),
  // 카드 글의 Discord ID. 아직 나가지 않은 카드는 null이고, 관리자가 본 적이 없으므로 승인할 수 없다.
  messageId: z.string().regex(/^\d{1,20}$/).nullable(),
  subject: z.string(), subjectNow: z.string(), stopGeneration: z.coerce.number().int(),
  expiresAt: z.coerce.number().int(), state: z.enum(['waiting', 'approved', 'spent', 'declined', 'closed']),
  approvedAt: z.coerce.number().int().nullable(), approvedMessageId: z.string().nullable(), withdrawn: z.boolean(),
});
export type ApprovalCard = z.infer<typeof CardRow>;
// 정지 원장의 지금 값. 읽지 못했으면 null이고, 정지가 아니라고 보지 않는다.
export type StopNow = { open: boolean; generation: number } | null;
export type CardBlock = 'withdrawn' | 'stopped' | 'changed' | 'lapsed' | 'expired' | 'unverified';

// 열린 카드를 지금 쓸 수 없는 까닭. 승인할 때와 게시가 승인을 쓸 때 같은 함수로 본다.
export function cardBlock(card: ApprovalCard, stop: StopNow, now: number): CardBlock | null {
  if (card.withdrawn) return 'withdrawn';
  if (card.subject !== card.subjectNow) return 'changed';
  if (card.state === 'approved') { if (now >= card.approvedAt! + APPROVAL.spendMs) return 'lapsed'; }
  else if (now >= card.expiresAt) return 'expired';
  if (stop === null) return 'unverified';
  // 정지를 건너온 카드는 풀린 뒤에도 쓰지 않는다.
  return stop.open && stop.generation === card.stopGeneration ? null : 'stopped';
}

type Refusal = CardBlock | 'edited' | 'already' | 'settled' | 'elsewhere' | 'near' | 'which';
export type CardVerdict =
  // 카드에 대한 말이 아니다. 부른 쪽은 카드가 없던 때와 똑같이 다룬다.
  | { kind: 'pass' }
  | { kind: 'approve'; card: ApprovalCard }
  | { kind: 'decline'; card: ApprovalCard }
  // ended: 이번에 까닭을 알리고 닫을 카드. cards: which가 번호로 보일 카드.
  | { kind: 'refuse'; reason: Refusal; card?: ApprovalCard; ended?: readonly ApprovalCard[]; cards?: readonly ApprovalCard[] };

const isOpen = (card: ApprovalCard) => card.state === 'waiting' || card.state === 'approved';
const PASS: CardVerdict = { kind: 'pass' };

export function judgeCardWord(input: { message: ApprovalMessage; adminId: string; cards: readonly ApprovalCard[]; stop: StopNow; now: number }): CardVerdict {
  const { message, adminId, stop, now } = input;
  const word = cardWord(message.content);
  if (!word || message.authorId !== adminId || !/^\d{1,20}$/.test(message.id)) return PASS;
  // 카드보다 먼저 쓴 글(늦게 온 재전달 등)은 그 카드를 보고 쓴 말이 아니다. Discord ID는 쓴 차례대로 커진다.
  const seen = input.cards.filter(card => card.channelId === message.channelId && card.messageId !== null && BigInt(card.messageId) < BigInt(message.id));
  const block = (card: ApprovalCard) => cardBlock(card, stop, now);
  // 거절은 일을 줄이기만 해서 정지 원장을 읽지 못해도, 승인한 뒤 아직 게시가 쓰지 않은 카드에도 받는다.
  const usable = (card: ApprovalCard) => word === 'decline' ? isOpen(card) && [null, 'unverified'].includes(block(card)) : card.state === 'waiting' && block(card) === null;
  const open = seen.filter(usable);

  if (message.repliesTo !== null) {
    const card = seen.find(item => item.messageId === message.repliesTo);
    if (word === 'near') return card && usable(card) ? { kind: 'refuse', reason: 'near', card } : PASS;
    // 다른 글에 단 "취소"는 카드에 대한 말이 아니다.
    if (!card) return word === 'approve' && open.length ? { kind: 'refuse', reason: 'elsewhere' } : PASS;
    if (!isOpen(card)) return { kind: 'refuse', reason: 'settled', card };
    const why = block(card);
    if (!usable(card)) return why ? { kind: 'refuse', reason: why, card, ended: [card] } : { kind: 'refuse', reason: 'already', card };
    return message.edited ? { kind: 'refuse', reason: 'edited', card } : { kind: word, card };
  }
  if (word === 'near') return open.length ? { kind: 'refuse', reason: 'near' } : PASS;
  if (open.length === 0) {
    if (word === 'decline') return PASS;
    const approved = seen.find(card => card.state === 'approved' && block(card) === null);
    if (approved) return { kind: 'refuse', reason: 'already', card: approved };
    const ended = seen.filter(isOpen);
    const last = ended.at(-1);
    return last ? { kind: 'refuse', reason: block(last)!, card: last, ended } : PASS;
  }
  if (message.edited) return { kind: 'refuse', reason: 'edited' };
  return open.length === 1 ? { kind: word, card: open[0]! } : { kind: 'refuse', reason: 'which', cards: open };
}

// ---- 후보와 지문

export interface ApprovalCandidate {
  // 이 변경을 부탁한 입력(033의 job_id). 같은 입력의 같은 저장소면 같은 일이다.
  readonly inputJobId: string;
  readonly candidateDigest: string;
  readonly repository: string;
  readonly base: string;
  // 바뀌는 파일의 경로 모두.
  readonly files: readonly string[];
}
const protectedFiles = (candidate: ApprovalCandidate) => [...new Set(candidate.files)].filter(path => isProtectedPath(path, candidate.repository)).sort();
// 카드가 묶이는 지문. 내용의 digest에 대상과, 이 현관의 규칙으로 고른 보호 경로를 더한다. 규칙이 바뀌어 목록이 달라져도 옛 승인은 맞지 않는다.
export const approvalSubject = (candidate: ApprovalCandidate): string => digestOf({ v: 1, candidate: candidate.candidateDigest,
  repository: repositoryKey(candidate.repository), base: candidate.base, protected: protectedFiles(candidate) });

const CARD_FROM = 'SELECT c.card_job_id AS "cardJobId", c.input_job_id AS "inputJobId", c.channel_id AS "channelId", c.repository, c.file_count AS "fileCount",'
  + ' o.external_id AS "messageId", c.subject, c.subject_now AS "subjectNow", c.stop_generation::text AS "stopGeneration", c.expires_at::text AS "expiresAt", c.state,'
  + ' c.approved_at::text AS "approvedAt", c.approved_message_id AS "approvedMessageId",'
  + ' EXISTS (SELECT 1 FROM front_input_cancels w WHERE w.input_job_id = c.input_job_id) AS withdrawn'
  + " FROM front_approval_cards c LEFT JOIN outbox o ON o.idempotency_key = 'approval-card:' || c.card_job_id AND o.state = 'sent'";
const cardsOf = (rows: readonly unknown[]): ApprovalCard[] => rows.map(row => CardRow.parse(row));
const LOCK = ' FOR UPDATE OF c';

async function cardsFor(db: Db, message: ApprovalMessage, lock = ''): Promise<ApprovalCard[]> {
  return cardsOf((await db.query(`${CARD_FROM} WHERE c.channel_id = $1 AND c.actor_id = $2 AND (c.state IN ('waiting','approved') OR o.external_id = $3)`
    + ` ORDER BY c.created_at, c.card_job_id${lock}`, [message.channelId, message.authorId, message.repliesTo])).rows);
}
async function stopNow(db: Db): Promise<StopNow> {
  const ledger = await readStopLedger(db);
  if (ledger.state === 'unreadable') return null;
  return { open: intakeOpen(ledger), generation: ledger.state === 'recorded' ? ledger.generation : 0 };
}
async function closeCard(db: Db, cardJobId: string, reason: string, now: number): Promise<void> {
  await db.query("UPDATE front_approval_cards SET state = 'closed', closed_reason = $2, settled_at = $3 WHERE card_job_id = $1 AND state IN ('waiting','approved')", [cardJobId, reason, now]);
}

// 같은 일의 새 후보를 적는다. 카드가 보여 준 것과 다르면 그 카드와 승인은 무효가 되고, 옛 후보가 다시 와도 살아나지 않는다.
export async function noteCandidate(tx: Db, candidate: ApprovalCandidate): Promise<void> {
  await tx.query("UPDATE front_approval_cards SET subject_now = $3 WHERE input_job_id = $1 AND repository = $2 AND state IN ('waiting','approved')"
    + ' AND subject_now = subject AND subject <> $3', [candidate.inputJobId, repositoryKey(candidate.repository), approvalSubject(candidate)]);
}

export type ApprovalSpend =
  | { spent: true; cardJobId: string; messageId: string }
  | { spent: false; reason: CardBlock | 'no_card' | 'not_approved' | 'declined' | 'used' | 'closed' };
// 이 후보에 쓰지 않은 승인이 있으면 써서 없앤다. 게시를 시작했다는 기록과 같은 트랜잭션에서 부른다: 따로 커밋하면 그사이 죽었을 때 승인만
// 사라진다. 게시를 다시 시도하는 것은 그 기록으로 이어 가고 이 함수를 다시 부르지 않는다.
export async function spendApproval(tx: Db, candidate: ApprovalCandidate, now: number): Promise<ApprovalSpend> {
  await noteCandidate(tx, candidate);
  const card = cardsOf((await tx.query(`${CARD_FROM} WHERE c.input_job_id = $1 AND c.repository = $2 ORDER BY c.created_at DESC, c.card_job_id DESC LIMIT 1${LOCK}`,
    [candidate.inputJobId, repositoryKey(candidate.repository)])).rows)[0];
  if (!card) return { spent: false, reason: 'no_card' };
  if (card.subject !== approvalSubject(candidate)) return { spent: false, reason: 'changed' };
  if (card.state === 'spent') return { spent: false, reason: 'used' };
  if (card.state === 'declined' || card.state === 'closed') return { spent: false, reason: card.state };
  if (card.state === 'waiting') return { spent: false, reason: 'not_approved' };
  const why = cardBlock(card, await stopNow(tx), now);
  if (why) {
    if (why !== 'unverified') await closeCard(tx, card.cardJobId, why, now);
    return { spent: false, reason: why };
  }
  const spent = (await tx.query("UPDATE front_approval_cards SET state = 'spent', settled_at = $2 WHERE card_job_id = $1 AND state = 'approved' RETURNING card_job_id",
    [card.cardJobId, now])).rows.length === 1;
  return spent ? { spent: true, cardJobId: card.cardJobId, messageId: card.approvedMessageId! } : { spent: false, reason: 'used' };
}

// ---- 카드 띄우기와 말 받기

export interface CardRequest extends ApprovalCandidate {
  // 감독의 approval_card_request job_id.
  readonly cardJobId: string;
  // 변경 묶음의 PR 제목. 모델이 쓴 글이라 카드에 보이기만 하고 판정에는 쓰지 않는다.
  readonly title: string;
}
export type CardOpened = { opened: true } | { opened: false; reason: 'malformed' | 'blocked_repository' | 'not_protected' | 'not_public' | 'stopped' | 'unverified'
  | 'unknown_input' | 'input_withdrawn' | 'input_expired' | 'conflict' };
export interface FrontApprovalPorts {
  db: Pick<Database, 'query' | 'transaction'>;
  store: Pick<Store, 'enqueue'>;
  // 카드 글이 아직 그 자리에 있는가.
  discord: { messageStands(channel: string, message: string): Promise<boolean> };
  now: () => number;
  log: Log;
}

export class FrontApprovals {
  constructor(private readonly ports: FrontApprovalPorts) {}

  // 카드 하나를 적고 그 글을 발송함에 넣는다. 둘은 함께 커밋된다. 같은 일의 앞 카드와 쓰지 않은 승인은 무효가 된다.
  async open(request: CardRequest, policy: Policy): Promise<CardOpened> {
    const refuse = (reason: Extract<CardOpened, { opened: false }>['reason']): CardOpened => {
      this.ports.log('front_approval_card', { result: 'refused', reason });
      return { opened: false, reason };
    };
    const files = [...new Set(request.files)].sort();
    if (!files.length || !BranchNameSchema.safeParse(request.base).success || !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(request.repository)) return refuse('malformed');
    if (isWriteBlocked(request.repository, null)) return refuse('blocked_repository');
    const guarded = protectedFiles(request);
    if (!guarded.length) return refuse('not_protected');
    const now = this.ports.now();
    const expiresAt = now + APPROVAL.cardMs;
    const content = renderApprovalCard({ repository: request.repository, base: request.base, title: request.title, guarded,
      others: files.filter(path => !guarded.includes(path)), expiresAt }, policy);
    if (content === null) return refuse('not_public');
    const stop = await stopNow(this.ports.db);
    if (!stop) return refuse('unverified');
    if (!stop.open) return refuse('stopped');
    const subject = approvalSubject(request);
    const repository = repositoryKey(request.repository);
    const result = await this.ports.db.transaction(async (tx): Promise<'opened' | 'repeat' | Extract<CardOpened, { opened: false }>['reason']> => {
      const existing = (await tx.query<{ subject: string }>('SELECT subject FROM front_approval_cards WHERE card_job_id = $1', [request.cardJobId])).rows[0];
      if (existing) return existing.subject === subject ? 'repeat' : 'conflict';
      const input = await inputById(tx, request.inputJobId);
      if (input === null) throw new Error('input_row_malformed');
      if (!input) return 'unknown_input';
      if (await inputWithdrawn(tx, input.jobId)) return 'input_withdrawn';
      if (now >= input.expiresAt) return 'input_expired';
      await tx.query("UPDATE front_approval_cards SET state = 'closed', closed_reason = 'superseded', settled_at = $3 WHERE input_job_id = $1 AND repository = $2"
        + " AND state IN ('waiting','approved')", [input.jobId, repository, now]);
      await tx.query('INSERT INTO front_approval_cards(card_job_id,input_job_id,channel_id,actor_id,repository,file_count,subject,subject_now,stop_generation,created_at,expires_at,state)'
        + " VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,$9,$10,'waiting')", [request.cardJobId, input.jobId, input.channelId, input.actorId, repository, files.length, subject,
        stop.generation, now, expiresAt]);
      await this.ports.store.enqueue({ key: `approval-card:${request.cardJobId}`, actor: input.actorId, scope: inputScope(input), revision: policy.revision,
        payload: { kind: 'message', channel: input.channelId, content, classification: 'safe_summary', replyTo: input.messageId } }, tx as Database);
      return 'opened';
    });
    if (result !== 'opened' && result !== 'repeat') return refuse(result);
    this.ports.log('front_approval_card', { result });
    return { opened: true };
  }

  // 관리자의 메시지 하나. 카드에 대한 말이면 판정과 답 글을 함께 적고 결과를 돌려준다. 아니면 null이고 아무것도 적지 않는다.
  // 권한과 대화 범위는 부른 쪽(말 입구)이 먼저 본다. 읽기·쓰기 실패는 던진다: "올려"가 새 부탁으로 넘어가지 않게 한다.
  async receive(input: EventInput, policy: Pick<Policy, 'owner' | 'revision'>): Promise<string | null> {
    const message = approvalMessage(input);
    if (!cardWord(message.content)) return null;
    const { db } = this.ports;
    const prior = await this.#recorded(db, message.id);
    if (prior) return prior;
    const judge = (cards: readonly ApprovalCard[], stop: StopNow) => judgeCardWord({ message, adminId: policy.owner, cards, stop, now: this.ports.now() });
    const first = judge(await cardsFor(db, message), await stopNow(db));
    if (first.kind === 'pass') return null;
    // Discord를 부르는 동안 행을 잠그지 않는다. 그 뒤 잠그고 처음부터 다시 판정해, 그사이 바뀐 카드를 승인하지 않는다.
    const card = first.kind === 'approve' ? { id: first.card.cardJobId, stands: await this.#stands(first.card) } : null;
    const stop = await stopNow(db);
    const result = await db.transaction(async tx => {
      const verdict = judge(await cardsFor(tx, message, LOCK), stop);
      const now = this.ports.now();
      const done = await this.#apply(tx, verdict, card, stop, message, now);
      const added = (await tx.query('INSERT INTO front_approval_words(message_id,card_job_id,result,created_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING message_id',
        [message.id, done.cardJobId, done.result, now])).rows.length === 1;
      // 다른 처리가 같은 메시지를 먼저 끝냈다. 이번 것은 모두 되돌린다.
      if (!added) throw new RepeatedMessage();
      await this.ports.store.enqueue({ key: `front:${message.id}`, actor: input.actor, scope: input.scope, revision: policy.revision,
        payload: { kind: 'message', channel: message.channelId, content: done.content, classification: 'safe_summary', replyTo: message.id } }, tx as Database);
      return done.result;
    }).catch(async (error: unknown) => {
      const done = error instanceof RepeatedMessage ? await this.#recorded(db, message.id) : null;
      if (!done) throw error;
      return done;
    });
    this.ports.log('front_approval_word', { result });
    return result;
  }

  async #apply(tx: Db, verdict: CardVerdict, checked: { id: string; stands: boolean | null } | null, stop: StopNow, message: ApprovalMessage, now: number):
  Promise<{ result: string; cardJobId: string | null; content: string }> {
    const answer = (result: keyof typeof CARD_ANSWERS, card?: ApprovalCard) => ({ result, cardJobId: card?.cardJobId ?? null, content: CARD_ANSWERS[result] });
    // 처음 판정한 뒤 다른 처리가 그 카드를 끝냈다. 올라갔을 수도 있으므로 올리지 않았다고 말하지 않는다.
    if (verdict.kind === 'pass') return answer('settled');
    if (verdict.kind === 'decline') {
      await tx.query("UPDATE front_approval_cards SET state = 'declined', settled_at = $2 WHERE card_job_id = $1", [verdict.card.cardJobId, now]);
      return answer('declined', verdict.card);
    }
    if (verdict.kind === 'approve') {
      const { card } = verdict;
      if (checked?.id !== card.cardJobId || checked.stands === null) return answer('unverified', card);
      if (!checked.stands) { await closeCard(tx, card.cardJobId, 'deleted', now); return answer('deleted', card); }
      await tx.query("UPDATE front_approval_cards SET state = 'approved', approved_message_id = $2, approved_at = $3 WHERE card_job_id = $1", [card.cardJobId, message.id, now]);
      return answer('approved', card);
    }
    for (const card of verdict.ended ?? []) {
      const why = cardBlock(card, stop, now);
      if (why && why !== 'unverified') await closeCard(tx, card.cardJobId, why, now);
    }
    if (verdict.reason === 'which') return { result: 'which', cardJobId: null, content: whichCard(verdict.cards ?? []) };
    return answer(verdict.reason, verdict.card);
  }

  // 지워졌으면 false, 확인하지 못했으면 null이다.
  async #stands(card: ApprovalCard): Promise<boolean | null> {
    try { return await this.ports.discord.messageStands(card.channelId, card.messageId!); }
    catch (error) {
      this.ports.log('front_approval_unverified', { error: error instanceof DiscordRejected ? error.message : error instanceof Error ? error.name : 'unknown' });
      return null;
    }
  }
  async #recorded(db: Db, messageId: string): Promise<string | null> {
    return (await db.query<{ result: string }>('SELECT result FROM front_approval_words WHERE message_id = $1', [messageId])).rows[0]?.result ?? null;
  }
}
class RepeatedMessage extends Error { constructor() { super('approval_message_repeated'); } }
