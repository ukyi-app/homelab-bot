// 봇이 올린 글을 꼬리의 ref 줄 없이 찾는다. 스위치(FRONT_SENT_LOOKUP)가 켜졌을 때만 만든다(main.ts).
// 길은 둘이다. nonce: 보낼 때 실은 nonce가 자기 글의 Gateway 이벤트로 돌아온다. author: 작성자·답장 대상·글의 digest가 맞는 글을 채널에서 찾는다.
// ref로 찾은 것이 늘 먼저다. 여기서는 ref로 못 찾은 글을 메우고, ID를 아는 글을 두 길도 같은 글로 짚는지 센다.
// 하나로 분명히 가려지지 않으면 모름이다. 남의 글을 가져가면 나가지 않은 답이 나간 것으로 굳으므로 모름보다 나쁘다.
// 지표와 기록에는 종류와 결과만 낸다. 글, 메시지 ID, 채널 ID는 싣지 않는다.
import { createHash } from 'node:crypto';
import { RateLimited } from './contracts.js';
import type { Database } from './database.js';
import { shownContent } from './discord.js';
import type { DiscordProtocol, OwnPost } from './discord-protocol.js';
import { errorInfo } from './log.js';
import type { Log } from './log.js';
import type { Store } from './store.js';

export const SENT_LOOKUP = Object.freeze({
  // nonce 기록의 상한. 결과 모름 행의 찾기 간격은 길어야 15분이라 한 시간이면 돌아온 nonce를 읽을 기회가 있다.
  entries: 1_000,
  keepMs: 3_600_000,
  // ID를 안 뒤 nonce를 이만큼 기다린다. 그래도 없으면 까닭을 가르고 author로 한 번 찾아본다.
  waitMs: 60_000,
  // 그 확인이 쌍둥이나 조회 실패에 막히면 이만큼까지 다시 본다. 쌍둥이는 대개 잠시 보내는 중인 행이라 곧 풀린다.
  retryMs: 300_000,
  // 봇의 시계와 Discord의 시계가 어긋날 수 있는 폭. 찾는 범위의 앞뒤에 더한다.
  skewMs: 60_000,
  // author 찾기가 쓰는 GET의 상한(미끄럼 창). 한 번의 찾기는 많아야 OWN_POST_PAGES번이다.
  requests: 30,
  requestWindowMs: 600_000,
  // 한 박자에 확인할 글 수.
  perStep: 5,
});
export const SENT_LOOKUP_TICK_MS = 5_000;

// 답의 첫 쪽, 답의 뒤 쪽, 답장 있는 발송함 글, 답장 없는 발송함 글.
export type LookupKind = 'reply_first' | 'reply_next' | 'outbox_reply' | 'outbox_plain';
export type PostRef = { table: 'outbox'; id: string } | { table: 'reply'; jobId: string; index: number };
export interface Post { ref: PostRef; kind: LookupKind; nonce: string; channel: string }
export interface Found { id: string; by: 'nonce' | 'author' }
type NonceReason = 'restarted' | 'expired' | 'evicted' | 'new_session' | 'offline' | 'timeout' | 'two_messages' | 'other_channel' | 'other_message';
type Undecided = 'no_digest' | 'early' | 'rival' | 'budget' | 'incomplete' | 'none' | 'many';
type Verdict = { id: string } | Undecided;
type AuthorResult = 'unused' | 'unchecked' | 'failed' | 'same' | 'different' | Undecided;

interface Watch { post: Post; id: string; by: 'response' | 'ref'; due: number; until: number }
// session은 이 프로세스가 그 글을 보내기 시작한 때의 Gateway 세션 번호다. 없으면 이 프로세스가 보낸 기억이 없다.
interface Entry { at: number; session?: number; seen?: { id: string; channel: string } | 'twice'; watch?: Watch }
interface Target { channel: string; replyTo: string | null; digest: string | null; createdAt: number; endedAt: number; previous: string | null }

export interface SentLookupPorts {
  db: Pick<Database, 'query'>;
  discord: () => Pick<DiscordProtocol, 'ownPosts'> | undefined;
  store: Pick<Store, 'discordPauseUntil' | 'recordRateLimit'>;
  online: () => boolean;
  now: () => number;
  log: Log;
}

const NONCE = /^[0-9a-f]{24}$/;
const DISCORD_ID = /^\d{1,20}$/;
const DISCORD_EPOCH = 1_420_070_400_000;
const idAt = (ms: number) => String(BigInt(Math.max(0, ms - DISCORD_EPOCH)) << 22n);
const timeOf = (id: string) => Number(BigInt(id) >> 22n) + DISCORD_EPOCH;

// 보일 글의 digest. Discord가 앞뒤 공백을 다듬을 수 있어 다듬은 글로 잰다. JSON으로 읽히는 글은 게시자가 ref를 넣으며 다시 직렬화하므로 같은 꼴로 맞춘다.
export const shownDigest = (text: string) => createHash('sha256').update(shownContent(text).trim(), 'utf8').digest('hex');

// 받은 글이 될 수 있는 본문: 그대로, 그리고 표식을 뗀 것. 표식처럼 보이는 줄로 끝나는 글도 있어 둘 다 견준다.
function bodies(content: string): { text: string; ref: string | null }[] {
  const plain = { text: content, ref: null };
  const tail = /(?:\n-# ref:([0-9a-f]{24})|\[ref:([0-9a-f]{24})\])$/.exec(content);
  if (tail) return [plain, { text: content.slice(0, tail.index), ref: tail[1] ?? tail[2]! }];
  let value: unknown;
  try { value = JSON.parse(content); } catch { return [plain]; }
  const { ref, data } = (value !== null && typeof value === 'object' ? value : {}) as { ref?: unknown; data?: unknown };
  return typeof ref === 'string' && NONCE.test(ref) && data !== undefined ? [plain, { text: JSON.stringify(data), ref }] : [plain];
}

const refParams = (ref: PostRef) => ref.table === 'outbox' ? [ref.id, null, null] : [null, ref.jobId, ref.index];
const OTHER_OUTBOX = 'o.id IS DISTINCT FROM $1::text';
const OTHER_PAGE = '(p.job_id, p.page_index) IS DISTINCT FROM ($2::text, $3::integer)';
const REPLY_INPUT = ' JOIN front_output_jobs j ON j.job_id = p.job_id JOIN front_input_jobs i ON i.job_id = j.input_job_id';
const RECORDED = `SELECT o.external_id AS id FROM outbox o WHERE o.external_id = ANY($4::text[]) AND ${OTHER_OUTBOX}`
  + ` UNION SELECT p.external_id FROM front_reply_pages p WHERE p.external_id = ANY($4::text[]) AND ${OTHER_PAGE}`;
// 같은 글을 보내기 시작했는데 메시지 ID를 모르는 다른 행. 그 글이 이미 올라와 있으면 이 행의 글과 가를 수 없다.
// digest가 빈 행은 글이 같은지 알 수 없어 같다고 본다. 끝난 행(blocked)도 글은 올라와 있을 수 있다. 다만 결과를 모르게 된 때(available_at)가
// 찾는 범위보다 앞이면 그 글은 범위 안에 없다. 보내는 중인 행의 available_at은 보내기 전 값이라 보지 않는다.
const RIVALS = `SELECT 1 FROM outbox o WHERE o.external_id IS NULL AND o.dispatch_started AND ${OTHER_OUTBOX} AND o.payload->>'kind' = 'message'`
  + " AND o.payload->>'channel' = $4 AND (o.shown_digest IS NULL OR o.shown_digest = $5) AND (o.state = 'sending' OR o.available_at >= $6)"
  + ` UNION ALL SELECT 1 FROM front_reply_pages p${REPLY_INPUT} WHERE p.external_id IS NULL AND p.dispatch_started AND ${OTHER_PAGE}`
  + " AND i.channel_id = $4 AND (p.shown_digest IS NULL OR p.shown_digest = $5) AND (p.state = 'sending' OR p.available_at >= $6) LIMIT 1";
const TARGET_OUTBOX = "SELECT o.payload->>'channel' AS channel, CASE WHEN o.page_index = 0 THEN o.payload->>'replyTo' END AS reply_to, o.shown_digest,"
  + ' o.created_at::text AS created_at, o.available_at::text AS ended_at,'
  + ' (SELECT q.external_id FROM outbox q WHERE q.message_key = o.message_key AND q.page_index = o.page_index - 1) AS previous FROM outbox o WHERE o.id = $1';
const TARGET_REPLY = 'SELECT i.channel_id AS channel, CASE WHEN p.page_index = 0 THEN i.message_id END AS reply_to, p.shown_digest,'
  + ' p.created_at::text AS created_at, p.available_at::text AS ended_at,'
  + ` (SELECT q.external_id FROM front_reply_pages q WHERE q.job_id = p.job_id AND q.page_index = p.page_index - 1) AS previous FROM front_reply_pages p${REPLY_INPUT}`
  + ' WHERE p.job_id = $1 AND p.page_index = $2';

export class SentLookup {
  readonly #entries = new Map<string, Entry>();
  readonly #startedAt: number;
  #session = 0;
  #requests: number[] = [];
  readonly #counts = { requests: 0, posts: new Map<string, number>(), filled: new Map<string, number>(), undecided: new Map<string, number>() };

  constructor(private readonly ports: SentLookupPorts) { this.#startedAt = ports.now(); }

  // 새 Gateway 세션(READY). 앞 세션에서 놓친 이벤트는 다시 오지 않는다.
  connected(): void { this.#session++; }

  // 전송 바로 앞에서 부른다. 이벤트는 POST 응답보다 먼저 올 수 있다.
  begin(nonce: string): void { this.#entry(nonce).session = this.#session; }

  // 자기 글의 이벤트. Gateway 이벤트 차례 안에서 부르므로 메모리만 쓴다: DB를 기다리면 뒤 이벤트가 밀린다.
  seen(message: { id: string; channel: string; nonce: unknown }): void {
    const { id, channel, nonce } = message;
    if (typeof nonce !== 'string' || !NONCE.test(nonce) || !DISCORD_ID.test(id)) return;
    const entry = this.#entry(nonce);
    entry.seen = entry.seen === undefined || (entry.seen !== 'twice' && entry.seen.id === id) ? { id, channel } : 'twice';
    if (entry.watch) this.#compare(nonce, entry, entry.watch);
  }

  // 그 글의 메시지 ID를 POST 응답이나 ref로 알았다. 이것을 정답으로 두고 nonce가 같은 글을 짚는지 견준다.
  placed(post: Post, id: string, by: Watch['by']): void {
    const entry = this.#entry(post.nonce);
    const due = this.ports.now() + SENT_LOOKUP.waitMs;
    entry.watch = { post, id, by, due, until: due };
    if (entry.seen) this.#compare(post.nonce, entry, entry.watch);
  }

  // ref로 못 찾은 결과 모름 글을 찾는다. 확정은 부른 쪽이 claimable을 같은 트랜잭션에서 다시 본 뒤에 한다. 429는 그대로 던진다.
  async find(post: Post): Promise<Found | undefined> {
    const seen = this.#entries.get(post.nonce)?.seen;
    if (seen !== undefined) {
      if (seen !== 'twice' && seen.channel === post.channel) return { id: seen.id, by: 'nonce' };
      this.#undecided(post, seen === 'twice' ? 'two_messages' : 'other_channel');
      return undefined;
    }
    const target = await this.#target(this.ports.db, post.ref);
    const until = target.endedAt + SENT_LOOKUP.skewMs;
    const verdict = this.ports.now() < until ? 'early' : await this.#author(post, target, until, true);
    if (typeof verdict !== 'string') return { id: verdict.id, by: 'author' };
    this.#undecided(post, verdict);
    return undefined;
  }

  // 확정하는 트랜잭션 안의 재확인. 찾은 뒤 그 글이 다른 행의 것으로 적혔거나 같은 글의 다른 행이 아직 ID를 모르면 확정하지 않는다.
  async claimable(tx: Pick<Database, 'query'>, post: Post, found: Found): Promise<boolean> {
    if ((await this.#recorded(tx, post.ref, [found.id])).size) return false;
    if (found.by === 'nonce') return true;
    const target = await this.#target(tx, post.ref);
    return target.digest !== null && !await this.#rivals(tx, post.ref, target);
  }
  filled(post: Post, found: Found): void {
    this.#entries.delete(post.nonce);
    bump(this.#counts.filled, `kind="${post.kind}",by="${found.by}"`);
    this.ports.log('sent_lookup_filled', { kind: post.kind, by: found.by });
  }

  // 정리 박자. 기다려도 nonce가 돌아오지 않은 글만 author로 한 번 찾아 정답과 견준다.
  async step(): Promise<void> {
    const now = this.ports.now();
    this.#prune(now);
    const due = [...this.#entries].filter(([, entry]) => entry.watch && entry.watch.due <= now).slice(0, SENT_LOOKUP.perStep);
    for (const [nonce, entry] of due) {
      const watch = entry.watch;
      if (!watch) continue;
      const reason = this.#missing(entry);
      const author = await this.#check(watch);
      // 찾는 사이 nonce가 왔으면 그쪽이 이미 적었다.
      if (entry.watch !== watch) continue;
      if (author === 'later') { watch.due = this.ports.now() + SENT_LOOKUP.waitMs; continue; }
      this.#settle(nonce, watch, 'missing', reason, author);
    }
  }

  // 종료. 메모리와 함께 사라질 글을 남은 시간 안에 마저 확인하고 적는다.
  async close(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    let over = false;
    const cut = new Promise<'unchecked'>(resolve => { timer = setTimeout(() => { over = true; resolve('unchecked'); }, ms); });
    try {
      for (const [nonce, entry] of [...this.#entries]) {
        const watch = entry.watch;
        if (!watch) continue;
        const author = over ? 'unchecked' : await Promise.race([this.#check(watch), cut]);
        if (entry.watch === watch) this.#settle(nonce, watch, 'missing', 'restarted', author === 'later' ? 'unchecked' : author);
      }
    } finally { clearTimeout(timer); }
  }

  metrics(): string {
    const lines = (name: string, counts: Map<string, number>) => [...counts].sort().map(([labels, n]) => `homelab_bot_sent_lookup_${name}_total{${labels}} ${n}\n`).join('');
    return `homelab_bot_sent_lookup_requests_total ${this.#counts.requests}\n` + lines('posts', this.#counts.posts)
      + lines('filled', this.#counts.filled) + lines('undecided', this.#counts.undecided);
  }

  #entry(nonce: string): Entry {
    let entry = this.#entries.get(nonce);
    if (!entry) {
      this.#entries.set(nonce, entry = { at: this.ports.now() });
      if (this.#entries.size > SENT_LOOKUP.entries) this.#drop(this.#entries.entries().next().value!, 'evicted');
    }
    return entry;
  }
  #prune(now: number): void {
    for (const row of this.#entries) if (now - row[1].at >= SENT_LOOKUP.keepMs) this.#drop(row, this.#missing(row[1]));
  }
  #drop([nonce, entry]: [string, Entry], reason: NonceReason): void {
    if (entry.watch) this.#settle(nonce, entry.watch, 'missing', reason, 'unchecked');
    this.#entries.delete(nonce);
  }
  #missing(entry: Entry): NonceReason {
    if (entry.session === undefined) return this.ports.now() - this.#startedAt < SENT_LOOKUP.keepMs ? 'restarted' : 'expired';
    if (entry.session !== this.#session) return 'new_session';
    return this.ports.online() ? 'timeout' : 'offline';
  }
  #compare(nonce: string, { seen }: Entry, watch: Watch): void {
    if (seen !== 'twice' && seen!.id === watch.id) { this.#settle(nonce, watch, 'same', null, 'unused'); return; }
    this.#settle(nonce, watch, 'different', seen === 'twice' ? 'two_messages' : seen!.channel === watch.post.channel ? 'other_message' : 'other_channel', 'unused');
  }
  #settle(nonce: string, watch: Watch, result: 'same' | 'different' | 'missing', reason: NonceReason | null, author: AuthorResult): void {
    const { kind } = watch.post;
    const entry = this.#entries.get(nonce);
    if (entry) delete entry.watch;
    this.#entries.delete(nonce);
    bump(this.#counts.posts, `kind="${kind}",by="${watch.by}",nonce="${result}",reason="${reason ?? 'none'}",author="${author}"`);
    this.ports.log('sent_lookup_post', { kind, by: watch.by, nonce: result, reason: reason ?? 'none', author });
  }
  #undecided(post: Post, reason: Undecided | NonceReason): void {
    bump(this.#counts.undecided, `kind="${post.kind}",reason="${reason}"`);
    if (reason !== 'early') this.ports.log('sent_lookup_undecided', { kind: post.kind, reason });
  }

  async #check(watch: Watch): Promise<AuthorResult | 'later'> {
    const { post } = watch;
    try {
      if (await this.ports.store.discordPauseUntil(post.channel) > this.ports.now()) return 'later';
      const verdict = await this.#author(post, await this.#target(this.ports.db, post.ref), watch.until, false);
      if (typeof verdict !== 'string') return verdict.id === watch.id ? 'same' : 'different';
      return verdict === 'budget' || (verdict === 'rival' && this.#again(watch)) ? 'later' : verdict;
    } catch (error) {
      if (error instanceof RateLimited) { await this.ports.store.recordRateLimit(error, post.channel).catch(() => {}); return 'later'; }
      this.ports.log('sent_lookup_failed', errorInfo(error));
      return this.#again(watch) ? 'later' : 'failed';
    }
  }
  #again(watch: Watch): boolean { return this.ports.now() < watch.until + SENT_LOOKUP.retryMs; }

  // filling: 결과 모름 글을 메우는 찾기다. 다른 표식이 달린 글은 다른 행의 것이 분명하므로 뺀다. 견줄 때는 표식을 보지 않는다: ref를 뺀 뒤의 판정을 재는 것이라서다.
  async #author(post: Post, target: Target, until: number, filling: boolean): Promise<Verdict> {
    if (target.digest === null) return 'no_digest';
    if (await this.#rivals(this.ports.db, post.ref, target)) return 'rival';
    const discord = this.ports.discord();
    if (!discord) return 'budget';
    let refused = false;
    const { complete, posts } = await discord.ownPosts(target.channel, startOf(target), idAt(until), () => { const ok = this.#take(); refused ||= !ok; return ok; });
    if (!complete) return refused ? 'budget' : 'incomplete';
    const matched = posts.filter(one => repliesTo(one, target.replyTo)
      && bodies(one.content).some(body => (!filling || body.ref === null || body.ref === post.nonce) && shownDigest(body.text) === target.digest));
    if (!matched.length) return 'none';
    const taken = await this.#recorded(this.ports.db, post.ref, matched.map(one => one.id));
    const left = matched.filter(one => !taken.has(one.id));
    return left.length === 1 ? { id: left[0]!.id } : left.length ? 'many' : 'none';
  }
  #take(): boolean {
    const now = this.ports.now();
    this.#requests = this.#requests.filter(at => now - at < SENT_LOOKUP.requestWindowMs);
    if (this.#requests.length >= SENT_LOOKUP.requests) return false;
    this.#requests.push(now);
    this.#counts.requests++;
    return true;
  }

  async #target(db: Pick<Database, 'query'>, ref: PostRef): Promise<Target> {
    const row = (await (ref.table === 'outbox' ? db.query<Record<string, string | null>>(TARGET_OUTBOX, [ref.id])
      : db.query<Record<string, string | null>>(TARGET_REPLY, [ref.jobId, ref.index]))).rows[0];
    if (!row || row.channel == null) throw new Error('sent_lookup_row_missing');
    return { channel: row.channel, replyTo: row.reply_to ?? null, digest: row.shown_digest ?? null, createdAt: Number(row.created_at), endedAt: Number(row.ended_at),
      previous: row.previous ?? null };
  }
  async #recorded(db: Pick<Database, 'query'>, ref: PostRef, ids: string[]): Promise<Set<string>> {
    return new Set((await db.query<{ id: string }>(RECORDED, [...refParams(ref), ids])).rows.map(row => row.id));
  }
  async #rivals(db: Pick<Database, 'query'>, ref: PostRef, target: Target): Promise<boolean> {
    return (await db.query(RIVALS, [...refParams(ref), target.channel, target.digest, timeOf(startOf(target)) - SENT_LOOKUP.skewMs])).rows.length > 0;
  }
}

// 찾기 시작하는 자리. 뒤 쪽은 앞 쪽이 올라간 뒤에만 보내므로 앞 쪽의 글 바로 뒤부터 본다.
const startOf = (target: Target) => target.previous !== null && DISCORD_ID.test(target.previous) ? target.previous : idAt(target.createdAt - SENT_LOOKUP.skewMs);
// 답장을 걸었어도 원래 말이 먼저 지워졌으면 답장 칸이 없는 글로 올라간다(fail_if_not_exists=false).
const repliesTo = (post: OwnPost, wanted: string | null) => post.repliesTo === null || post.repliesTo === wanted;
const bump = (counts: Map<string, number>, key: string) => { counts.set(key, (counts.get(key) ?? 0) + 1); };
