// 거둔 부탁으로 올린 PR이 열려 있으면 닫을지 묻고, 그 물음에 답장으로 온 "닫아 줘"에만 닫는다. 스위치(FRONT_CLOSE_PULL)를 켰을 때만 조립한다(main.ts).
// 취소만으로는 닫지 않는다: 취소는 하던 일을 멈추라는 말이고, 공개 PR을 닫는 것은 바깥에 남는 일이다.
// 닫을 PR의 번호는 관리자의 글에서 읽지 않는다. 물음의 키에서 거둔 말을, 그 말의 게시 행(034)에서 번호와 저장소를 찾는다. 브랜치는 지우지 않는다.
import { randomUUID } from 'node:crypto';
import { sha256Hex } from './change-contracts.js';
import type { ChangeTarget, WriterPullSnapshot } from './change-contracts.js';
import type { ChangeRepositoryPolicy } from './change-policy.js';
import { PublicReceipts, pullCarries } from './change-publication.js';
import { changeRepositoryPolicies } from './change-runtime.js';
import { Denied } from './contracts.js';
import type { Clock, EventInput, Scope } from './contracts.js';
import type { Database } from './database.js';
import { inputByMessage, inputScope, withdrawnSql } from './front-input-jobs.js';
import { PUBLICATION_REPOSITORIES, publicationBranch } from './front-publication.js';
import { lockedStop, stopClosed } from './front-remember.js';
import type { GitHubAppCredentials } from './github-app.js';
import { PublicationStopped, createGitHubWriter, policyWriterRepositories } from './github-writer.js';
import { errorInfo } from './log.js';
import type { Log } from './log.js';
import type { PolicyGate } from './policy.js';
import { CLOSE_ASK_KEY } from './store.js';
import type { Store } from './store.js';

export const CLOSE_PULL_TICK_MS = 5_000;
// "닫아 줘" 하나의 controls 행. 뒤에 그 말의 메시지 ID가 온다.
const CLOSE_KEY = 'front-close-pull:';
// 말 입구의 답과 같은 키라 이 말의 답은 하나뿐이다.
const ANSWER_KEY = 'front:';
export const closeAskText = (link: string): string => `취소한 일로 올린 PR이 열려 있어요. 닫으려면 이 글에 답장으로 "닫아 줘"라고 써 주세요. ${link}`;
export const CLOSE_TEXT = Object.freeze({
  closed: 'PR을 닫았어요.',
  ended: '이미 닫혔거나 병합된 PR이에요.',
  refused: 'PR을 닫지 못했어요. GitHub에서 직접 닫아 주세요.',
  unknown: '닫혔는지 확인하지 못했어요. GitHub에서 봐 주세요.',
});
type End = keyof typeof CLOSE_TEXT;

// 취소와 게시 가운데 늦은 때부터 이 안에만 묻는다. 스위치를 처음 켠 날 오래전에 거둔 일까지 묻지 않는다.
export const ASK_WITHIN_MS = 86_400_000;
const ASK_BATCH = 5;
const ASK_RETRY_MIN_MS = 30_000;
const ASK_RETRY_MAX_MS = 3_600_000;
// "닫아 줘"를 받은 뒤 이 안에 닫기를 보내지 못하면 못 닫았다고 답한다. 더 늦게 닫히면 관리자가 이미 손으로 한 일과 엇갈린다.
export const CLOSE_WITHIN_MS = 120_000;
const CLOSE_RETRY_MS = 5_000;
// 닫기 하나가 쓰는 요청들의 전송 제한(github-writer.ts)보다 길어야 다른 봇이 같은 말을 함께 다루지 않는다.
const LEASE_MS = 120_000;

// 읽기와 닫기의 토큰을 나누는 이름일 뿐이다. 이 일은 브랜치나 커밋을 쓰지 않는다.
const TARGET_KEY = { changeId: sha256Hex(Buffer.from('front-close-pull')).slice(0, 32), generation: 1 };

// asked는 거둔 말의 메시지 ID다. sending은 닫기를 보내기 시작했다는 뜻이다: 이 칸이 있는 채로 다시 집은 행은 닫혔는지 모르므로 다시 보내지 않는다.
interface CloseRow { asked: string; actor: string; scope: Scope; since: number; next: number; lease?: string; sending?: true }
interface Held { readonly key: string; readonly message: string; readonly lease: string; readonly row: CloseRow }
// head는 이 게시가 PR에 실은 커밋이다. 이미 있던 PR을 찾기만 한 게시에는 없어 null이다.
interface Published { job: string; message: string; digest: string; repo: number; number: number; head: string | null }

// 거둔 말의 일로 봇이 올린 PR. 게시 행에는 PR 리뷰의 행도 있고 그 번호는 사람의 PR이라 뺀다.
// 같은 지문의 후보는 이미 있는 PR의 번호를 함께 적는다. 거두지 않은 다른 부탁이 같은 PR을 가리키면 그 부탁의 일이기도 하므로 묻지도 닫지도 않는다.
const notReview = (o: string) => `NOT EXISTS (SELECT 1 FROM front_reviews v WHERE v.job_id = ${o}.job_id)`;
const PUBLISHED = 'SELECT o.job_id, i.message_id, o.candidate_digest, o.publish_repo::text AS repo, o.pr_number AS number, o.head_sha AS head FROM front_input_cancels c'
  + " JOIN front_input_jobs i ON i.job_id = c.input_job_id JOIN front_output_jobs o ON o.input_job_id = i.job_id AND o.action = 'publication_candidate'"
  + ` AND o.outcome = 'posted' AND o.pr_number IS NOT NULL AND ${notReview('o')}`
  + " WHERE i.source = 'admin' AND NOT EXISTS (SELECT 1 FROM front_output_jobs x WHERE x.action = 'publication_candidate' AND x.publish_repo = o.publish_repo"
  + ` AND x.pr_number = o.pr_number AND x.job_id <> o.job_id AND ${notReview('x')} AND NOT ${withdrawnSql('x.input_job_id')})`;
const publishedOf = (row: Record<string, unknown>): Published =>
  ({ job: String(row.job_id), message: String(row.message_id), digest: String(row.candidate_digest), repo: Number(row.repo), number: Number(row.number), head: row.head === null ? null : String(row.head) });

export interface ClosePullPorts {
  readonly db: Pick<Database, 'query' | 'transaction'>;
  readonly store: Pick<Store, 'enqueue'>;
  readonly gate: PolicyGate;
  readonly app: GitHubAppCredentials;
  readonly now: Clock;
  readonly log: Log;
  readonly send: typeof fetch;
  readonly repositories?: ReadonlyMap<number, string>;
}

export class FrontClosePull {
  // 게시 행마다 다음에 물을지 볼 때와 지금까지 실패한 수. 다 본 것은 Infinity다. 다시 뜨면 비지만 물음의 키가 하나라 두 번 묻지 않는다.
  // until이 지나면 질의가 그 행을 고르지 않으므로 버린다. 남겨 두면 눈금마다 DB에 보내는 목록이 계속 는다.
  readonly #looked = new Map<string, { next: number; failed: number; until: number }>();
  readonly #repositories: ReadonlyMap<number, string>;
  constructor(private readonly ports: ClosePullPorts) { this.#repositories = ports.repositories ?? PUBLICATION_REPOSITORIES; }

  // 말 입구가 부른다. 이 말이 봇의 물음에 단 답장이면 적고 true다. 아니면 false이고 그 말은 보통 말이다. GitHub은 기다리지 않는다.
  async receive(input: Pick<EventInput, 'id' | 'actor' | 'scope'>, repliedTo: string | undefined): Promise<boolean> {
    if (repliedTo === undefined) return false;
    const { db, now } = this.ports;
    const asked = (await db.query<{ key: string }>("SELECT idempotency_key AS key FROM outbox WHERE external_id = $1 AND starts_with(idempotency_key, $2) AND owner_id = $3 AND payload->>'channel' = $4",
      [repliedTo, CLOSE_ASK_KEY, input.actor, input.scope.channel])).rows[0];
    if (!asked) return false;
    const row: CloseRow = { asked: asked.key.slice(CLOSE_ASK_KEY.length), actor: input.actor, scope: input.scope, since: now(), next: 0 };
    // 이미 답한 말이 다시 오면 적지 않는다.
    await db.query('INSERT INTO controls(key, value) SELECT $1, $2::jsonb WHERE NOT EXISTS (SELECT 1 FROM outbox WHERE idempotency_key = $3) ON CONFLICT DO NOTHING',
      [CLOSE_KEY + input.id, JSON.stringify(row), ANSWER_KEY + input.id]);
    return true;
  }

  async step(): Promise<void> {
    await this.#closeDue();
    await this.#askDue();
  }

  // ---- 묻기 ----

  async #askDue(): Promise<void> {
    const { db, now, log } = this.ports;
    const at = now();
    for (const [job, { until }] of this.#looked) if (until <= at) this.#looked.delete(job);
    const waiting = [...this.#looked].filter(([, { next }]) => next > at).map(([job]) => job);
    const due = (await db.query<Record<string, unknown>>(`${PUBLISHED} AND GREATEST(c.created_at, o.settled_at) > $1::bigint AND NOT (o.job_id = ANY($2::text[]))`
      + ' AND NOT EXISTS (SELECT 1 FROM outbox a WHERE a.idempotency_key = $3::text || i.message_id) ORDER BY o.settled_at DESC, o.job_id LIMIT $4', [at - ASK_WITHIN_MS, waiting, CLOSE_ASK_KEY, ASK_BATCH])).rows.map(publishedOf);
    // 정지 중에는 묻지 않는다. 풀린 뒤의 눈금이 묻는다.
    if (!due.length || await stopClosed(db)) return;
    const until = at + ASK_WITHIN_MS;
    for (const pull of due) {
      const failed = this.#looked.get(pull.job)?.failed ?? 0;
      try {
        if (await this.#open(pull)) await this.#ask(pull);
        this.#looked.set(pull.job, { next: Infinity, failed: 0, until });
      } catch (error) {
        this.#looked.set(pull.job, { next: now() + Math.min(ASK_RETRY_MAX_MS, ASK_RETRY_MIN_MS * 2 ** failed), failed: failed + 1, until });
        log('front_close_ask_failed', errorInfo(error));
      }
    }
  }
  async #open(published: Published): Promise<boolean> {
    const policy = await this.#policy(published.repo);
    if (!policy) return false;
    const pull = await this.#writer(async () => { throw new Denied(); }).writer.readPull({ target: this.#target(published), number: published.number });
    return pull !== null && pull.state === 'open' && !pull.merged && ours(pull, published, policy);
  }
  async #ask(published: Published): Promise<void> {
    const input = await inputByMessage(this.ports.db, published.message);
    if (!input) throw new Error('front_input_jobs_malformed');
    const asked = await this.ports.store.enqueue({ key: CLOSE_ASK_KEY + published.message, actor: input.actorId, scope: inputScope(input), revision: 'at-send',
      payload: { kind: 'message', channel: input.channelId, content: closeAskText(this.#link(published)), classification: 'safe_summary', replyTo: published.message } });
    if (asked) this.ports.log('front_close_ask', { job: published.job, pull: published.number });
  }

  // ---- 닫기 ----

  async #closeDue(): Promise<void> {
    const { db, now, log } = this.ports;
    const rows = (await db.query<{ key: string; value: CloseRow }>('SELECT key, value FROM controls WHERE starts_with(key, $1) ORDER BY key', [CLOSE_KEY])).rows;
    for (const { key, value } of rows) {
      if (value.next > now()) continue;
      const lease = randomUUID();
      // 읽은 그대로일 때만 쥔다. 겹쳐 뜬 다른 봇이 먼저 쥐었으면 건너뛴다.
      const held = (await db.query('UPDATE controls SET value = value || $3::jsonb WHERE key = $1 AND value = $2::jsonb RETURNING key', [key, JSON.stringify(value), JSON.stringify({ next: now() + LEASE_MS, lease })])).rows.length === 1;
      if (held) await this.#settle({ key, message: key.slice(CLOSE_KEY.length), lease, row: value }).catch((error: unknown) => { log('front_close_pull_failed', errorInfo(error)); });
    }
  }
  async #settle(held: Held): Promise<void> {
    const { db, store, now, log } = this.ports;
    // 이미 답한 말의 행은 지우기만 한다. 다른 봇이 답을 커밋하는 사이 같은 말이 다시 들어오면 receive의 NOT EXISTS는 그 답을 보지 못하고, 행이 지워진 자리에 새 행을 넣는다.
    // 그 행은 커밋 뒤에야 생기므로 쥔 뒤의 이 문장에는 답이 보인다.
    if ((await db.query("DELETE FROM controls WHERE key = $1 AND value->>'lease' = $2 AND EXISTS (SELECT 1 FROM outbox WHERE idempotency_key = $3) RETURNING key",
      [held.key, held.lease, ANSWER_KEY + held.message])).rows.length) return;
    let end: { end: End; code?: string } | { end: null; code: string };
    // 보내기 시작한 뒤 답을 적지 못하고 끊겼다.
    if (held.row.sending) end = { end: 'unknown', code: 'interrupted' };
    // 봇이 오래 꺼졌다 뜬 것도 여기서 끝난다.
    else if (now() - held.row.since >= CLOSE_WITHIN_MS) end = { end: 'refused', code: 'expired' };
    else try { end = await this.#close(held); } catch (error) {
      if (error instanceof Denied) end = { end: 'refused', code: 'authorization_revoked' };
      else { log('front_close_pull_failed', errorInfo(error)); end = { end: null, code: 'unavailable' }; }
    }
    if (end.end === null) {
      log('front_close_pull_retry', { code: end.code });
      await db.query("UPDATE controls SET value = (value - 'lease' - 'sending') || $3::jsonb WHERE key = $1 AND value->>'lease' = $2", [held.key, held.lease, JSON.stringify({ next: now() + CLOSE_RETRY_MS })]);
      return;
    }
    const { end: result, code } = end;
    // 행의 끝과 답을 한 트랜잭션에 적는다. 따로 적으면 그 사이에 끊겼을 때 답이 없거나 다시 닫는다.
    const told = await db.transaction(async tx => {
      if ((await tx.query("DELETE FROM controls WHERE key = $1 AND value->>'lease' = $2 RETURNING key", [held.key, held.lease])).rows.length !== 1) return false;
      await store.enqueue({ key: ANSWER_KEY + held.message, actor: held.row.actor, scope: held.row.scope, revision: 'at-send',
        payload: { kind: 'message', channel: held.row.scope.channel, content: CLOSE_TEXT[result], classification: 'safe_summary', replyTo: held.message } }, tx);
      return true;
    });
    if (told) log('front_close_pull', { result, ...(code ? { code } : {}) });
  }
  // end가 null이면 아직 보내지 않았고 다시 해도 되는 것이다. 던진 오류도 보내기 전의 것이다.
  async #close(held: Held): Promise<{ end: End; code?: string } | { end: null; code: string }> {
    const { db, gate, now } = this.ports;
    const { row } = held;
    let expired = false;
    const refused = (code: string) => ({ end: 'refused' as const, code });
    const published = await this.#askedPull(db, row);
    if (!published) return refused('pull_unmatched');
    await gate.authorize(row.actor, row.scope);
    const policy = await this.#policy(published.repo);
    if (!policy) return refused('repository_denied');
    // 쓰기 기관이 닫기를 보내기 직전에 부른다. 앞의 읽기를 기다리는 사이 바뀔 수 있는 것을 다시 본다.
    // 정책은 파일이나 네트워크에서 읽으므로 잠금을 잡기 전에 본다. 잠금을 기다리는 사이 거둔 권한은 트랜잭션 안에서, 지난 시한은 그 뒤에 본다.
    const { writer, expiry } = this.#writer(async () => {
      await gate.authorize(row.actor, row.scope);
      const closed = await lockedStop(db, Infinity, async tx => {
        if ((await tx.query('SELECT 1 FROM denied_actors WHERE actor_id = $1', [row.actor])).rows.length) throw new Denied();
        if ((await this.#askedPull(tx, row))?.job !== published.job) throw new PublicationStopped();
      });
      expired = now() - row.since >= CLOSE_WITHIN_MS;
      if (closed || expired) throw new PublicationStopped();
    }, true);
    const target = this.#target(published);
    const pull = await writer.readPull({ target, number: published.number });
    if (!pull) return refused('pull_missing');
    if (!ours(pull, published, policy)) return refused('pull_not_ours');
    if (pull.state !== 'open' || pull.merged) return { end: 'ended' };
    if ((await db.query("UPDATE controls SET value = value || '{\"sending\":true}'::jsonb WHERE key = $1 AND value->>'lease' = $2 RETURNING key", [held.key, held.lease])).rows.length !== 1) return { end: null, code: 'claim_lost' };
    const outcome = await expiry.closePull({ target, number: published.number }).catch((error: unknown) => ({ kind: 'unknown' as const, code: errorInfo(error).error ?? 'error' }));
    if (outcome.kind === 'confirmed') return { end: 'closed' };
    if (outcome.kind === 'unknown') return { end: 'unknown', code: outcome.code };
    if (expired) return refused('expired');
    return outcome.kind === 'rejected' || FINAL.has(outcome.code) ? refused(outcome.code) : { end: null, code: outcome.code };
  }
  // 물음이 가리킨 그 PR. 한 말의 일로 PR이 둘 이상 생겼을 수 있어, 보낸 물음의 글과 똑같은 글이 나오는 행만 고른다.
  async #askedPull(db: Pick<Database, 'query'>, row: CloseRow): Promise<Published | undefined> {
    const input = await inputByMessage(db, row.asked);
    if (!input || input.actorId !== row.actor || input.channelId !== row.scope.channel) return undefined;
    const asked = (await db.query<{ content: string }>("SELECT payload->>'content' AS content FROM outbox WHERE idempotency_key = $1 AND owner_id = $2", [CLOSE_ASK_KEY + row.asked, row.actor])).rows[0];
    if (!asked) return undefined;
    return (await db.query<Record<string, unknown>>(`${PUBLISHED} AND i.message_id = $1 ORDER BY o.settled_at DESC, o.job_id`, [row.asked])).rows.map(publishedOf)
      .find(published => this.#repositories.has(published.repo) && closeAskText(this.#link(published)) === asked.content);
  }

  // ---- 함께 쓰는 것 ----

  // 지금 정책으로 봇이 PR을 올릴 수 있는 저장소만 연다. 게시(front-publication.ts)와 같은 조건이다.
  async #policy(repo: number): Promise<ChangeRepositoryPolicy | null> {
    const policy = this.#repositories.has(repo) ? await changeRepositoryPolicies(this.ports.gate)(repo) : null;
    return policy && policy.writerAccepted && policy.fullName === this.#repositories.get(repo) ? policy : null;
  }
  #writer(authorizeWrite: () => Promise<void>, close = false) {
    const { app, send, now } = this.ports;
    return createGitHubWriter({ app, send, now, receipts: new PublicReceipts(), repositories: policyWriterRepositories(repo => this.#policy(repo)), authorizeWrite, ...(close ? { closePublished: true as const } : {}) });
  }
  #target({ repo }: Published): ChangeTarget { return { key: TARGET_KEY, repoId: repo }; }
  #link({ repo, number }: Published): string { return `https://github.com/${this.#repositories.get(repo)}/pull/${number}`; }
}
// 다시 해도 같은 까닭으로 보내지 않는 코드.
const FINAL: ReadonlySet<string> = new Set(['authorization_revoked', 'publication_stopped', 'route_denied', 'repository_denied', 'public_check_unbound']);
// 봇이 이 게시 행으로 만든 그대로의 PR인가. 누가 커밋을 더했으면 그 사람의 일이기도 하므로 봇이 닫지 않는다.
const ours = (pull: WriterPullSnapshot, { digest, repo, number, head }: Published, policy: ChangeRepositoryPolicy): boolean =>
  pull.number === number && head !== null && pullCarries(pull, { repoId: repo, authorId: policy.writerBotUserId, headBranch: publicationBranch(digest), headSha: head });
