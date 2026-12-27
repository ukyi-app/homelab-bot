// 확인 카드와 "올려": 보호 경로를 건드리는 변경을 관리자가 이번에 받은 그 메시지로만 승인하게 한다(표는 migrations/038_front_approval.sql).
// 판정은 judgeCardWord 하나다. 입력은 이번 메시지와 카드 행뿐이고 앞 대화, 인용 목록, 모델이 만든 글의 자리가 없다. 그래서 어떤 자료에 "올려"가
// 있어도 승인이 되지 않는다. 게시하는 쪽(front-publication.ts)은 카드를 띄우고, 처지를 보고, spendApproval로 승인 하나를 한 번만 쓴다.
// 카드의 ID는 그 카드로 물은 게시 후보의 작업 ID다. 그래서 후보 하나에 카드는 많아야 하나이고, 끝난 카드의 후보가 다시 묻지 않는다.
import { isWriteBlocked, repositoryKey } from './blocked-repositories.js';
import { BranchNameSchema } from './change-contracts.js';
import { isProtectedPath } from './change-policy.js';
import { DiscordRejected } from './contracts.js';
import type { EventInput } from './contracts.js';
import type { Database } from './database.js';
import { CARD_ANSWERS, renderApprovalCard, whichCard } from './front-approval-text.js';
import { forgottenSql, handledSql, holdInput, inputScope, lockInput, withdrawnSql } from './front-input-jobs.js';
import type { Log } from './log.js';
import { digestOf } from './olive-control-canonical.js';
import type { Policy } from './policy.js';
import { intakeOpen, readStopLedger } from './stop-ledger.js';
import { APPROVAL_CARD_KEY } from './store.js';
import type { Store } from './store.js';
import { z } from 'zod';

type Db = Pick<Database, 'query'>;

// 카드에 답할 수 있는 시간과, 승인한 뒤 게시를 시작해야 하는 시간. 038의 CHECK와 같은 값이다. 둘 다 정각부터 지난 것이다.
export const APPROVAL = Object.freeze({ cardMs: 24 * 3_600_000, spendMs: 10 * 60_000 });
// 카드 글이 아직 있다는 확인을 믿는 시간. 확인은 행을 잠그기 전에 하므로 그 뒤의 잠금 대기까지 들어간다.
const SEEN_MS = 30_000;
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
  // 답장이면 그 글의 ID다. 다른 사람의 글이거나 ID를 모르면 other다.
  readonly repliesTo: string | null;
}
export const OTHER_REPLY = 'other';
export const approvalMessage = (input: Pick<EventInput, 'id' | 'actor' | 'scope' | 'text' | 'edited' | 'replyTo' | 'replyRef' | 'reply'>): ApprovalMessage =>
  ({ id: input.id, authorId: input.actor, channelId: input.scope.channel, content: input.text, edited: input.edited === true,
    repliesTo: input.replyTo ?? input.replyRef ?? (input.reply ? OTHER_REPLY : null) });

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

// 열린 카드를 지금 쓸 수 없는 까닭. unverified만 잠깐이고(다시 하면 될 수 있다) 나머지는 그 카드의 끝이다.
export const CARD_BLOCKS = Object.freeze(['withdrawn', 'input_ended', 'changed', 'lapsed', 'expired', 'stopped', 'unverified'] as const);
export type CardBlock = typeof CARD_BLOCKS[number];
const CardRow = z.object({
  cardJobId: z.string(), channelId: z.string(), repository: z.string(), fileCount: z.number().int(),
  // 카드 글의 Discord ID. 발송이 확정된 카드에만 있다.
  messageId: z.string().regex(/^\d{1,20}$/).nullable(),
  // 보내는 중이거나 나갔는지 모르는 카드. 관리자에게는 보였을 수 있다.
  unclear: z.boolean(),
  subject: z.string(), expiresAt: z.coerce.number().int(), state: z.enum(['waiting', 'approved', 'spent', 'declined', 'closed']),
  approvedMessageId: z.string().nullable(), block: z.enum(CARD_BLOCKS).nullable(),
});
export type ApprovalCard = z.infer<typeof CardRow>;

// 카드를 막는 조건은 이 식 하나다. 말을 판정할 때, 승인을 적을 때, 게시가 승인을 쓸 때 모두 이 식을 쓰고, 뒤의 둘은 상태를 바꾸는 바로 그
// UPDATE의 조건에 넣는다. 그래서 그 UPDATE보다 먼저 커밋된 정지와 취소는 빠지지 않는다. $1은 지금 시각이다.
// 정지 조건은 intakeOpen(stop-ledger.ts)에 "카드를 띄운 세대와 같다"를 더한 것이다(시험이 단계마다 견준다). 정지를 건너온 카드는 풀린 뒤에도 쓰지 않는다.
// ledger가 false면(원장을 읽지 못함) 원장을 묻지 않고 unverified로 둔다: 거절은 그때도 받아야 한다.
const blockOf = (ledger: boolean): string => `CASE WHEN ${withdrawnSql('c.input_job_id')} THEN 'withdrawn'`
  + " WHEN i.outcome IN ('refused','lapsed') OR i.expires_at <= $1::bigint THEN 'input_ended'"
  + " WHEN c.subject_now <> c.subject THEN 'changed'"
  + ` WHEN c.state = 'approved' AND c.approved_at + ${APPROVAL.spendMs} <= $1::bigint THEN 'lapsed'`
  + " WHEN c.state = 'waiting' AND c.expires_at <= $1::bigint THEN 'expired'"
  + (ledger ? " WHEN COALESCE((SELECT l.phase <> 'released' OR l.generation <> c.stop_generation FROM front_stop_ledger l ORDER BY l.seq DESC LIMIT 1), c.stop_generation <> 0) THEN 'stopped'"
    // 감독이 받았다는 확정이 아직 없는 부탁은 거절될 수 있다. 시계가 되돌아가 승인보다 이른 때도 기다린다.
    + " WHEN i.state = 'open' OR $1::bigint < COALESCE(c.approved_at, c.created_at) THEN 'unverified' END"
    : " ELSE 'unverified' END");

type Refusal = CardBlock | 'edited' | 'already' | 'settled' | 'elsewhere' | 'near' | 'which';
export type CardVerdict =
  // 카드에 대한 말이 아니다. 부른 쪽은 카드가 없던 때와 똑같이 다룬다.
  | { kind: 'pass' }
  | { kind: 'approve'; card: ApprovalCard }
  | { kind: 'decline'; card: ApprovalCard }
  // cards: which가 번호로 보일 카드.
  | { kind: 'refuse'; reason: Refusal; card?: ApprovalCard; cards?: readonly ApprovalCard[] };

const isOpen = (card: ApprovalCard) => card.state === 'waiting' || card.state === 'approved';
// 열려 있지만 다시는 쓸 수 없는 카드.
const isDead = (card: ApprovalCard) => isOpen(card) && card.block !== null && card.block !== 'unverified';
const PASS: CardVerdict = { kind: 'pass' };

export function judgeCardWord(input: { message: ApprovalMessage; adminId: string; cards: readonly ApprovalCard[] }): CardVerdict {
  const { message, adminId } = input;
  const word = cardWord(message.content);
  if (!word || message.authorId !== adminId || !/^\d{1,20}$/.test(message.id)) return PASS;
  const cards = input.cards.filter(card => card.channelId === message.channelId);
  // 카드보다 먼저 쓴 글(늦게 온 재전달 등)은 그 카드를 보고 쓴 말이 아니다. Discord ID는 쓴 차례대로 커진다.
  const seen = cards.filter(card => card.messageId !== null && BigInt(card.messageId) < BigInt(message.id));
  const alive = (card: ApprovalCard) => isOpen(card) && !isDead(card);
  // 거절은 일을 줄이기만 해서 정지 원장을 읽지 못해도, 승인한 뒤 아직 게시가 쓰지 않은 카드에도 받는다.
  const usable = (card: ApprovalCard) => word === 'decline' ? alive(card) : card.state === 'waiting' && card.block === null;
  const open = seen.filter(usable);
  // 나갔는지 모르는 카드가 있으면 어느 카드에 한 말인지 정하지 않는다.
  const unclear = cards.some(card => card.unclear && alive(card));
  const lost: CardVerdict = { kind: 'refuse', reason: 'unverified' };

  if (message.repliesTo !== null) {
    const card = seen.find(item => item.messageId === message.repliesTo);
    if (!card && unclear && message.repliesTo !== OTHER_REPLY) return lost;
    if (word === 'near') return card && usable(card) ? { kind: 'refuse', reason: 'near', card } : PASS;
    // 다른 글에 단 "취소"는 카드에 대한 말이 아니다.
    if (!card) return word === 'approve' && (open.length || unclear) ? { kind: 'refuse', reason: 'elsewhere' } : PASS;
    if (!isOpen(card)) return { kind: 'refuse', reason: 'settled', card };
    if (!usable(card)) return { kind: 'refuse', reason: card.block ?? 'already', card };
    return message.edited ? { kind: 'refuse', reason: 'edited', card } : { kind: word, card };
  }
  // 잠시 확인하지 못하는 카드도 관리자에게는 보인다. 빼고 세면 남은 카드가 하나뿐인 것처럼 승인된다.
  if (unclear || (word === 'approve' && seen.some(card => card.state === 'waiting' && card.block === 'unverified'))) return lost;
  if (word === 'near') return open.length ? { kind: 'refuse', reason: 'near' } : PASS;
  if (open.length === 0) {
    if (word === 'decline') return PASS;
    const approved = seen.find(card => card.state === 'approved' && card.block === null);
    if (approved) return { kind: 'refuse', reason: 'already', card: approved };
    const last = seen.filter(isOpen).at(-1);
    return last ? { kind: 'refuse', reason: last.block!, card: last } : PASS;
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

// blocked는 보내기 전에 막은 것과, 보내기 시작한 뒤 결과를 찾지 못해 닫은 것 둘 다다. dispatch_started가 둘을 가른다.
const cardFrom = (ledger: boolean): string => 'SELECT c.card_job_id AS "cardJobId", c.channel_id AS "channelId", c.repository, c.file_count AS "fileCount",'
  + ` CASE WHEN o.state = 'sent' THEN o.external_id END AS "messageId",`
  + " COALESCE(o.state IN ('sending','unknown') OR (o.state = 'blocked' AND o.dispatch_started), false) AS unclear,"
  + ' c.subject, c.expires_at::text AS "expiresAt", c.state, c.approved_message_id AS "approvedMessageId",'
  + ` ${blockOf(ledger)} AS block FROM ${CARDS}`;
const CARDS = 'front_approval_cards c JOIN front_input_jobs i ON i.job_id = c.input_job_id'
  + ` LEFT JOIN outbox o ON o.idempotency_key = '${APPROVAL_CARD_KEY}' || c.card_job_id`;
// where의 값은 $2부터다($1은 지금 시각).
async function readCards(db: Db, where: string, params: readonly unknown[], now: number, ledger = true): Promise<ApprovalCard[]> {
  return (await db.query(`${cardFrom(ledger)} WHERE ${where}`, [now, ...params])).rows.map(row => CardRow.parse(row));
}
// 메시지가 가리킬 수 있는 카드: 그 대화의 열린 카드와, 답장한 카드(끝났어도).
const HEARD = "c.channel_id = $2 AND c.actor_id = $3 AND (c.state IN ('waiting','approved') OR (o.state = 'sent' AND o.external_id = $4)) ORDER BY c.created_at, c.card_job_id";
const heardParams = (message: ApprovalMessage) => [message.channelId, message.authorId, message.repliesTo];
// 한 일의 카드. 열린 카드는 많아야 하나이고(038의 유일 인덱스) 늘 맨 앞이다. 끝난 카드는 까닭을 말할 때만 쓴다.
const WORK = "c.input_job_id = $2 AND c.repository = $3 ORDER BY (c.state IN ('waiting','approved')) DESC, c.created_at DESC, c.card_job_id DESC LIMIT 1";
const workParams = (candidate: ApprovalCandidate) => [candidate.inputJobId, repositoryKey(candidate.repository)];

async function stopNow(db: Db): Promise<{ open: boolean; generation: number } | null> {
  const ledger = await readStopLedger(db);
  if (ledger.state === 'unreadable') return null;
  return { open: intakeOpen(ledger), generation: ledger.state === 'recorded' ? ledger.generation : 0 };
}
async function closeCard(db: Db, cardJobId: string, reason: CardBlock | 'deleted' | 'ended', now: number): Promise<void> {
  await db.query("UPDATE front_approval_cards SET state = 'closed', closed_reason = $2, settled_at = $3 WHERE card_job_id = $1 AND state IN ('waiting','approved')", [cardJobId, reason, now]);
}

// 꺼진 봇이 Discord에 붙기 전에 부른다. 꺼진 봇은 카드의 낱말을 적지 않으므로, 그 글이 다시 켠 뒤 또 들어와도 승인할 카드가 없게 남은 카드를 닫는다.
// 카드만 켜고 게시를 끈 봇은 published로 부른다: 게시 후보의 카드만 닫는다. 승인해도 올릴 쪽이 없는데 "이제 올릴게요"라고 답하지 않게 한다.
export async function closeLeftCards(db: Db, now: number, only?: 'published'): Promise<number> {
  return (await db.query("UPDATE front_approval_cards SET state = 'closed', closed_reason = 'switched_off', settled_at = $1 WHERE state IN ('waiting','approved')"
    + `${only ? " AND card_job_id IN (SELECT job_id FROM front_output_jobs WHERE action = 'publication_candidate')" : ''} RETURNING card_job_id`, [now])).rows.length;
}

// 카드 글이 아직 그 자리에 있는지 Discord에 물은 결과. 행을 잠근 채 묻지 않으려고 트랜잭션 앞에서 만들고 안에서 대조한다.
export interface CardSeen { readonly cardJobId: string; readonly stands: boolean; readonly at: number }
type Advance = { state: 'approved'; messageId: string } | { state: 'spent' };
// 승인과 소비가 함께 지나는 문. 카드 행을 잠근 트랜잭션에서, 잠근 뒤에 읽은 카드로 부른다. 시각은 여기서 다시 읽는다: 잠금을 기다린 시간도 시한에 든다.
async function advance(tx: Db, card: ApprovalCard, seen: CardSeen | null, clock: () => number, to: Advance):
Promise<{ moved: true; approvedAt: number } | { moved: false; reason: CardBlock | 'deleted' }> {
  const refuse = async (reason: CardBlock | 'deleted') => {
    if (reason !== 'unverified') await closeCard(tx, card.cardJobId, reason, clock());
    return { moved: false as const, reason };
  };
  if (card.block) return refuse(card.block);
  if (seen?.cardJobId !== card.cardJobId || clock() - seen.at > SEEN_MS) return refuse('unverified');
  if (!seen.stands) return refuse('deleted');
  const now = clock();
  const [set, from, extra] = to.state === 'approved' ? ['approved_at = $1::bigint, approved_message_id = $3', 'waiting', [to.messageId]] as const
    : ['settled_at = $1::bigint', 'approved', []] as const;
  const row = (await tx.query<{ approved_at: string }>(`UPDATE front_approval_cards c SET state = '${to.state}', ${set} FROM front_input_jobs i`
    + ` WHERE c.card_job_id = $2 AND i.job_id = c.input_job_id AND c.state = '${from}' AND (${blockOf(true)}) IS NULL RETURNING c.approved_at::text AS approved_at`,
  [now, card.cardJobId, ...extra])).rows[0];
  if (row) return { moved: true, approvedAt: Number(row.approved_at) };
  // 판정한 뒤에 커밋된 정지나 취소가 막았다.
  return refuse((await readCards(tx, 'c.card_job_id = $2', [card.cardJobId], clock()))[0]?.block ?? 'unverified');
}

// 같은 일의 새 후보를 적는다. 카드가 보여 준 것과 다르면 그 카드와 승인은 무효가 되고, 옛 후보가 다시 와도 살아나지 않는다.
export async function noteCandidate(tx: Db, candidate: ApprovalCandidate): Promise<void> {
  await tx.query("UPDATE front_approval_cards SET subject_now = $3 WHERE input_job_id = $1 AND repository = $2 AND state IN ('waiting','approved')"
    + ' AND subject_now = subject AND subject <> $3', [candidate.inputJobId, repositoryKey(candidate.repository), approvalSubject(candidate)]);
}

export type ApprovalSpend =
  // until: 이 시각 전에 커밋해야 한다. 부른 쪽은 COMMIT 직전 확인(database.ts의 commitIf)에 넣는다.
  | { spent: true; cardJobId: string; messageId: string; until: number }
  | { spent: false; reason: CardBlock | 'deleted' | 'no_card' | 'not_approved' | 'declined' | 'used' | 'closed' };
// 이 후보에 쓰지 않은 승인이 있으면 써서 없앤다. 게시를 시작했다는 기록과 같은 트랜잭션에서 부른다: 따로 커밋하면 그사이 죽었을 때 승인만
// 사라진다. 게시를 다시 시도하는 것은 그 기록으로 이어 가고 이 함수를 다시 부르지 않는다.
// seen은 트랜잭션 바로 앞에서 부른 FrontApprovals.look의 값이다. unverified면 아무것도 쓰지 않았으므로 look부터 다시 할 수 있다.
export async function spendApproval(tx: Db, candidate: ApprovalCandidate, seen: CardSeen | null, clock: () => number): Promise<ApprovalSpend> {
  // 같은 부탁의 카드 띄우기와 승인 쓰기가 이 잠금으로 한 줄에 선다.
  await lockInput(tx, candidate.inputJobId);
  await noteCandidate(tx, candidate);
  await tx.query("SELECT 1 FROM front_approval_cards WHERE input_job_id = $1 AND repository = $2 AND state IN ('waiting','approved') FOR UPDATE", workParams(candidate));
  const [card] = await readCards(tx, WORK, workParams(candidate), clock());
  if (!card) return { spent: false, reason: 'no_card' };
  if (card.subject !== approvalSubject(candidate)) return { spent: false, reason: 'changed' };
  if (card.state === 'spent') return { spent: false, reason: 'used' };
  if (card.state === 'declined' || card.state === 'closed') return { spent: false, reason: card.state };
  if (card.state === 'waiting') return { spent: false, reason: 'not_approved' };
  const done = await advance(tx, card, seen, clock, { state: 'spent' });
  return done.moved ? { spent: true, cardJobId: card.cardJobId, messageId: card.approvedMessageId!, until: done.approvedAt + APPROVAL.spendMs } : { spent: false, reason: done.reason };
}

// ---- 게시 후보가 보는 카드의 처지

// 다시 살아나지 않는 처지. blockOf의 까닭과 끝난 카드의 상태·까닭에, 카드 글이 나가지 못한 undelivered를 더한 것이다.
export const CARD_ENDS = Object.freeze(['withdrawn', 'input_ended', 'changed', 'lapsed', 'expired', 'stopped', 'declined', 'deleted', 'superseded', 'undelivered', 'switched_off', 'ended', 'spent'] as const);
export type CardEnd = typeof CARD_ENDS[number];
// waiting과 unverified는 기다리고, approved만 올릴 수 있다.
const Standing = z.enum(['waiting', 'unverified', 'approved', ...CARD_ENDS]);
export type CardStanding = z.infer<typeof Standing>;
export const cardEnded = (standing: string): standing is CardEnd => (CARD_ENDS as readonly string[]).includes(standing);
// 발송함의 blocked는 끝 상태다. 그 카드에는 승인이 대조할 글 ID가 생기지 않으므로 24시간을 기다릴 까닭이 없다.
const STANDING = "COALESCE(c.closed_reason, CASE WHEN c.state IN ('spent','declined') THEN c.state END, " + blockOf(true)
  + ", CASE WHEN c.state = 'waiting' AND COALESCE(o.state, 'blocked') = 'blocked' THEN 'undelivered' END, c.state)";

// ---- 카드 띄우기와 말 받기

export interface CardRequest extends ApprovalCandidate {
  // 이 카드로 물은 게시 후보의 작업 ID.
  readonly cardJobId: string;
}
export type CardOpened = { opened: true } | { opened: false; reason: 'malformed' | 'blocked_repository' | 'not_protected' | 'not_public' | 'stopped' | 'unverified'
  // repeated: 이 부탁이 같은 내용으로 이미 물었다. outdated: 이 부탁이 더 나중의 내용으로 이미 물었다.
  | 'unknown_input' | 'input_withdrawn' | 'input_ended' | 'input_expired' | 'conflict' | 'repeated' | 'outdated' };
export interface FrontApprovalPorts {
  db: Pick<Database, 'query' | 'transaction'>;
  store: Pick<Store, 'enqueue'>;
  // 카드 글이 아직 그 자리에 있는가.
  discord: { messageStands(channel: string, message: string): Promise<boolean> };
  now: () => number;
  log: Log;
  // 잊기를 켰는가. 켰을 때만 잊은 말의 카드에 취소가 아니라 잊었다고 답한다.
  forgets?: boolean;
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
    const stop = await stopNow(this.ports.db);
    if (!stop) return refuse('unverified');
    if (!stop.open) return refuse('stopped');
    const subject = approvalSubject(request);
    const repository = repositoryKey(request.repository);
    const result = await this.ports.db.transaction(async (tx): Promise<'opened' | 'repeat' | Extract<CardOpened, { opened: false }>['reason']> => {
      const { input, withdrawn } = await holdInput(tx, request.inputJobId);
      const existing = (await tx.query<{ subject: string }>('SELECT subject FROM front_approval_cards WHERE card_job_id = $1', [request.cardJobId])).rows[0];
      if (existing) return existing.subject === subject ? 'repeat' : 'conflict';
      const { repeated, outdated } = (await tx.query<{ repeated: boolean | null; outdated: boolean | null }>('SELECT bool_or(j.candidate_digest = $3) AS repeated,'
        + ' bool_or(j.received_at > (SELECT received_at FROM front_output_jobs WHERE job_id = $4)) AS outdated'
        + ' FROM front_approval_cards c JOIN front_output_jobs j ON j.job_id = c.card_job_id WHERE c.input_job_id = $1 AND c.repository = $2',
      [request.inputJobId, repository, request.candidateDigest, request.cardJobId])).rows[0]!;
      if (repeated) return 'repeated';
      if (outdated) return 'outdated';
      if (input === null) throw new Error('input_row_malformed');
      if (!input) return 'unknown_input';
      const now = this.ports.now();
      if (withdrawn) return 'input_withdrawn';
      if (input.outcome === 'refused' || input.outcome === 'lapsed') return 'input_ended';
      if (now >= input.expiresAt) return 'input_expired';
      // 감독이 받았다는 확정이 아직 없다. 거절로 끝날 수도 있어 확정된 뒤에 다시 부르게 한다.
      if (input.state === 'open') return 'unverified';
      const expiresAt = now + APPROVAL.cardMs;
      const content = renderApprovalCard({ repository: request.repository, base: request.base, guarded, fileCount: files.length, expiresAt }, policy);
      if (content === null) return 'not_public';
      await tx.query("UPDATE front_approval_cards SET state = 'closed', closed_reason = 'superseded', settled_at = $3 WHERE input_job_id = $1 AND repository = $2"
        + " AND state IN ('waiting','approved')", [input.jobId, repository, now]);
      await tx.query('INSERT INTO front_approval_cards(card_job_id,input_job_id,channel_id,actor_id,repository,file_count,subject,subject_now,stop_generation,created_at,expires_at,state)'
        + " VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,$9,$10,'waiting')", [request.cardJobId, input.jobId, input.channelId, input.actorId, repository, files.length, subject,
        stop.generation, now, expiresAt]);
      await this.ports.store.enqueue({ key: `${APPROVAL_CARD_KEY}${request.cardJobId}`, actor: input.actorId, scope: inputScope(input), revision: policy.revision,
        payload: { kind: 'message', channel: input.channelId, content, classification: 'safe_summary', replyTo: input.messageId } }, tx as Database);
      return 'opened';
    });
    if (result !== 'opened' && result !== 'repeat') return refuse(result);
    this.ports.log('front_approval_card', { result });
    return { opened: true };
  }

  // 끝나지 않은 게시 후보에 딸린 카드와 그 처지. 게시기는 이것으로 기다리는 후보를 건너뛰고 끝난 후보의 까닭을 말한다.
  async standings(): Promise<Map<string, CardStanding>> {
    const rows = (await this.ports.db.query<{ id: string; standing: string }>(`SELECT c.card_job_id AS id, ${STANDING} AS standing FROM ${CARDS}`
      + " JOIN front_output_jobs j ON j.job_id = c.card_job_id WHERE j.state = 'open'", [this.ports.now()])).rows;
    return new Map(rows.map(row => [row.id, Standing.parse(row.standing)]));
  }
  // 그 카드로 이 후보를 올려도 되는가. 카드가 보여 준 것과 대상이나 보호 경로가 다르면 changed다. 쓰기 직전에는 그 트랜잭션으로 부른다.
  async standing(db: Db, cardJobId: string, candidate: ApprovalCandidate): Promise<CardStanding> {
    const row = (await db.query<{ subject: string; standing: string }>(`SELECT c.subject, ${STANDING} AS standing FROM ${CARDS} WHERE c.card_job_id = $2`, [this.ports.now(), cardJobId])).rows[0];
    if (!row) throw new Error('card_missing');
    const standing = Standing.parse(row.standing);
    return cardEnded(standing) || row.subject === approvalSubject(candidate) ? standing : 'changed';
  }
  spend(tx: Db, candidate: ApprovalCandidate, seen: CardSeen | null): Promise<ApprovalSpend> {
    return spendApproval(tx, candidate, seen, this.ports.now);
  }
  // 후보가 끝났다. 남은 카드에 쓴 "올려"가 "이제 올릴게요"라는 답을 받지 않게, 후보를 확정하는 트랜잭션에서 함께 닫는다.
  async end(tx: Db, cardJobId: string): Promise<void> {
    await closeCard(tx, cardJobId, 'ended', this.ports.now());
  }

  // 게시가 승인을 쓰기 바로 앞에서, 트랜잭션 밖에서 부른다. 승인된 카드가 없거나 확인하지 못했으면 null이다.
  async look(candidate: ApprovalCandidate): Promise<CardSeen | null> {
    const [card] = await readCards(this.ports.db, WORK, workParams(candidate), this.ports.now());
    return card?.state === 'approved' ? this.#look(card) : null;
  }

  // 관리자의 메시지 하나. 카드에 대한 말이면 판정과 답 글을 함께 적고 결과를 돌려준다. 아니면 null이고 부른 쪽이 보통 말로 다룬다.
  // 승인은 처음 온 글로만 한다: 열린 카드가 있을 때 온 카드의 낱말은 보통 말로 넘긴 것도 적고, 같은 ID는 카드나 시계가 바뀌어도 다시 가르지 않는다.
  // 권한과 대화 범위는 부른 쪽(말 입구)이 먼저 본다. 읽기·쓰기 실패는 던진다: "올려"가 새 부탁으로 넘어가지 않게 한다.
  async receive(input: EventInput, policy: Pick<Policy, 'owner' | 'revision'>): Promise<string | null> {
    const message = approvalMessage(input);
    if (!cardWord(message.content)) return null;
    const { db } = this.ports;
    const ledger = (await readStopLedger(db)).state !== 'unreadable';
    const read = (from: Db) => readCards(from, HEARD, heardParams(message), this.ports.now(), ledger);
    const judge = (cards: readonly ApprovalCard[]) => judgeCardWord({ message, adminId: policy.owner, cards });
    const cards = await read(db);
    const first = judge(cards);
    // 카드를 읽은 뒤에 묻는다. 먼저 물으면, 그사이 같은 메시지의 다른 처리가 카드를 끝냈을 때 카드가 없는 줄 알고 보통 말로 넘긴다.
    const prior = await handledAs(db, message.id);
    if (prior) return prior === PLAIN ? null : prior;
    // 이 글이 나중에 승인할 카드가 없다. 뒤에 뜨는 카드는 글의 ID가 더 크다.
    if (!cards.length) return null;
    // Discord를 부르는 동안 행을 잠그지 않는다. 그 뒤 잠그고 처음부터 다시 판정해, 그사이 바뀐 카드를 승인하지 않는다.
    const seen = first.kind === 'approve' ? await this.#look(first.card) : null;
    const result = await db.transaction(async tx => {
      // 잠금을 기다린 문장은 다른 표를 기다리기 전의 모습으로 읽는다. 그래서 잠그기와 읽기를 나눈다.
      await tx.query("SELECT 1 FROM front_approval_cards WHERE channel_id = $1 AND actor_id = $2 AND state IN ('waiting','approved') ORDER BY created_at, card_job_id FOR UPDATE",
        [message.channelId, message.authorId]);
      const held = await read(tx);
      const verdict = judge(held);
      // 끝난 카드는 처음 본 때에 닫는다. 봇의 시계가 되돌아가도 살아나지 않는다.
      for (const card of held) if (isDead(card)) await closeCard(tx, card.cardJobId, card.block!, this.ports.now());
      const done = first.kind === 'pass' && verdict.kind === 'pass' ? { result: PLAIN, cardJobId: null, content: null } : await this.#apply(tx, verdict, seen, message);
      const added = (await tx.query('INSERT INTO front_approval_words(message_id,card_job_id,result,created_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING message_id',
        [message.id, done.cardJobId, done.result, this.ports.now()])).rows.length === 1;
      // 다른 처리가 같은 메시지를 먼저 끝냈다. 이번 것은 모두 되돌린다.
      if (!added) throw new RepeatedMessage();
      if (done.content !== null) await this.ports.store.enqueue({ key: `front:${message.id}`, actor: input.actor, scope: input.scope, revision: policy.revision,
        payload: { kind: 'message', channel: message.channelId, content: done.content, classification: 'safe_summary', replyTo: message.id } }, tx as Database);
      return done.result;
    }).catch(async (error: unknown) => {
      const done = error instanceof RepeatedMessage ? await handledAs(db, message.id) : null;
      if (!done) throw error;
      return done;
    });
    this.ports.log('front_approval_word', { result });
    return result === PLAIN ? null : result;
  }

  async #apply(tx: Db, verdict: CardVerdict, seen: CardSeen | null, message: ApprovalMessage): Promise<{ result: string; cardJobId: string | null; content: string }> {
    const answer = async (result: Exclude<keyof typeof CARD_ANSWERS, 'forgotten'>, card?: ApprovalCard) => ({ result, cardJobId: card?.cardJobId ?? null,
      content: CARD_ANSWERS[this.ports.forgets && result === 'withdrawn' && card && await forgottenCard(tx, card.cardJobId) ? 'forgotten' : result] });
    // 처음 판정한 뒤 다른 처리가 그 카드를 끝냈다. 올라갔을 수도 있으므로 올리지 않았다고 말하지 않는다.
    if (verdict.kind === 'pass') return answer('settled');
    if (verdict.kind === 'decline') {
      await tx.query("UPDATE front_approval_cards SET state = 'declined', settled_at = $2 WHERE card_job_id = $1", [verdict.card.cardJobId, this.ports.now()]);
      return answer('declined', verdict.card);
    }
    if (verdict.kind === 'approve') {
      const done = await advance(tx, verdict.card, seen, this.ports.now, { state: 'approved', messageId: message.id });
      return answer(done.moved ? 'approved' : done.reason, verdict.card);
    }
    if (verdict.reason === 'which') return { result: 'which', cardJobId: null, content: whichCard(verdict.cards ?? []) };
    return answer(verdict.reason, verdict.card);
  }

  // 확인하지 못했으면 null이다.
  async #look(card: ApprovalCard): Promise<CardSeen | null> {
    const at = this.ports.now();
    try { return { cardJobId: card.cardJobId, stands: await this.ports.discord.messageStands(card.channelId, card.messageId!), at }; }
    catch (error) {
      this.ports.log('front_approval_unverified', { error: error instanceof DiscordRejected ? error.message : error instanceof Error ? error.name : 'unknown' });
      return null;
    }
  }
}
// 카드의 끝은 취소와 잊기가 같은 withdrawn이고, 관리자에게 하는 말만 가른다.
const forgottenCard = async (db: Db, cardJobId: string): Promise<boolean> =>
  (await db.query(`SELECT 1 FROM front_approval_cards c WHERE c.card_job_id = $1 AND ${forgottenSql('c.input_job_id')}`, [cardJobId])).rows.length > 0;
// 카드에 대한 말이 아니라고 보고 보통 말로 넘긴 글의 기록.
const PLAIN = 'plain';
// 이 메시지를 처음에 어떻게 다뤘는가. 처음이면 null이다. 카드의 판정과 그 답 글은 함께 커밋되므로 한 문장으로 읽고 판정을 앞세운다: 나눠 읽으면 답 글만 보고
// 보통 말로 잘못 안다. 스위치가 꺼져 있을 때 받은 글은 판정 행이 없어 답 글(front:<ID>)로, 글 없이 반응만 다는 접수와 답을 넣기 전에 끊긴 것은 입력과 취소의 행으로 안다(handledSql).
async function handledAs(db: Db, messageId: string): Promise<string | null> {
  return (await db.query<{ result: string | null }>("SELECT COALESCE((SELECT result FROM front_approval_words WHERE message_id = $1), CASE WHEN"
    + ` ${handledSql('$1')} THEN '${PLAIN}' END) AS result`, [messageId])).rows[0]?.result ?? null;
}
class RepeatedMessage extends Error { constructor() { super('approval_message_repeated'); } }
