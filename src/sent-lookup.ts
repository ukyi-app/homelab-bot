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
  // ID를 안 뒤 이만큼 기다렸다가 한 번 센다. nonce가 이미 맞았어도 기다린다: 같은 nonce의 둘째 글이 늦게 올 수 있다.
  // 그때까지 nonce가 없으면 까닭을 가른다. nonce가 왔든 안 왔든 author로도 찾아 견준다.
  waitMs: 60_000,
  // nonce가 없는 글의 확인이 쌍둥이나 조회 실패에 막히면 이만큼까지 다시 본다. 쌍둥이는 대개 잠시 보내는 중인 행이라 곧 풀린다.
  retryMs: 300_000,
  // 봇의 시계와 Discord의 시계가 어긋날 수 있는 폭. 찾는 범위의 앞뒤에 더한다.
  skewMs: 60_000,
  // author 찾기가 쓰는 GET의 상한(미끄럼 창). 한 번의 찾기는 많아야 OWN_POST_PAGES번이다.
  requests: 30,
  // 그 가운데 세기만 하는 확인이 쓸 수 있는 몫. 나머지는 늘 결과 모름 글을 메우는 찾기에 남는다.
  countRequests: 15,
  requestWindowMs: 600_000,
  // 한 박자에 author로 확인할 글 수. nonce가 온 글은 거의 모든 글이라 하나씩만 한다:
  // 종료는 도는 박자가 끝나기를 기다리고, 조회가 몰리면 429가 그 채널의 발송까지 쉬게 한다.
  perStep: 5,
  confirmedPerStep: 1,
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
type AuthorResult = 'unchecked' | 'failed' | 'same' | 'different' | Undecided;

interface Watch { post: Post; id: string; by: 'response' | 'ref'; due: number; until: number }
// session은 이 프로세스가 그 글을 보내기 시작한 때의 Gateway 세션 번호다. 없으면 이 프로세스가 보낸 기억이 없다.
// bare는 마지막으로 보낸 바이트에 ref가 없었다는 뜻이다. 429로 미룬 글은 지금 설정과 다른 꼴로 나갈 수 있어 설정으로는 알 수 없다.
interface Entry { at: number; session?: number; bare?: boolean; seen?: Seen; watch?: Watch }
type Seen = { id: string; channel: string } | 'twice';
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
// 공백뿐인 쪽은 Discord가 앞을 다듬어 ref 줄이 글의 첫 줄이 된다.
function bodies(content: string): { text: string; ref: string | null }[] {
  const plain = { text: content, ref: null };
  const tail = /(?:(?:^|\n)-# ref:([0-9a-f]{24})|\[ref:([0-9a-f]{24})\])$/.exec(content);
  if (tail) return [plain, { text: content.slice(0, tail.index), ref: tail[1] ?? tail[2]! }];
  let value: unknown;
  try { value = JSON.parse(content); } catch { return [plain]; }
  const { ref, data } = (value !== null && typeof value === 'object' ? value : {}) as { ref?: unknown; data?: unknown };
  return typeof ref === 'string' && NONCE.test(ref) && data !== undefined ? [plain, { text: JSON.stringify(data), ref }] : [plain];
}

// ref를 달지 않는 봇도 자기 ref를 달아야 하는 글(쪽)인가. 공백뿐이면 Discord가 빈 글로 거절해 뒤 쪽까지 나가지 못한다.
// 다듬은 글이 표식으로 읽히면(남의 ref를 옮긴 글) 그 ref를 찾는 다른 행이 이 글을 자기 글로 확정한다.
// 다시 직렬화하면 글자가 달라지는 JSON이면 다른 글과 digest가 같거나([1e400]과 [null]) 같은 글의 digest가 다듬기 앞뒤로 갈린다.
// 그래서 ref 없이 나가는 글의 shownDigest는 언제나 다듬은 글자 그대로의 digest다.
export function needsRef(text: string): boolean {
  const shown = text.trim();
  return shown === '' || shownContent(shown) !== shown || bodies(shown).some(({ ref }) => ref !== null);
}

const refParams = (ref: PostRef) => ref.table === 'outbox' ? [ref.id, null, null] : [null, ref.jobId, ref.index];
const OTHER_OUTBOX = 'o.id IS DISTINCT FROM $1::text';
const OTHER_PAGE = '(p.job_id, p.page_index) IS DISTINCT FROM ($2::text, $3::integer)';
const REPLY_INPUT = ' JOIN front_output_jobs j ON j.job_id = p.job_id JOIN front_input_jobs i ON i.job_id = j.input_job_id';
// 글에서 연 스레드의 행에는 그 글과 같은 ID가 적힌다. 글의 임자가 아니므로 message 행만 본다.
const RECORDED = `SELECT o.external_id AS id FROM outbox o WHERE o.external_id = ANY($4::text[]) AND ${OTHER_OUTBOX} AND o.payload->>'kind' = 'message'`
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
  #requests: { at: number; filling: boolean }[] = [];
  readonly #counts = { requests: 0, posts: new Map<string, number>(), filled: new Map<string, number>(), undecided: new Map<string, number>() };

  constructor(private readonly ports: SentLookupPorts) { this.#startedAt = ports.now(); }

  // 새 Gateway 세션(READY). 앞 세션에서 놓친 이벤트는 다시 오지 않는다.
  connected(): void { this.#session++; }

  // 전송 바로 앞에서 부른다. 이벤트는 POST 응답보다 먼저 올 수 있다.
  // 기록의 나이도 지금부터 다시 센다: 첫 시도의 나이로 버리면 다시 보낸 글이 응답을 기다리는 사이 이미 받은 이벤트를 잃는다.
  begin(nonce: string, bare = false): void {
    const entry = this.#entry(nonce);
    entry.session = this.#session;
    entry.bare = bare;
    entry.at = this.ports.now();
  }

  // 자기 글의 이벤트. Gateway 이벤트 차례 안에서 부르므로 메모리만 쓴다: DB를 기다리면 뒤 이벤트가 밀린다.
  seen(message: { id: string; channel: string; nonce: unknown }): void {
    const { id, channel, nonce } = message;
    if (typeof nonce !== 'string' || !NONCE.test(nonce) || !DISCORD_ID.test(id)) return;
    const entry = this.#entry(nonce);
    entry.seen = entry.seen === undefined || (entry.seen !== 'twice' && entry.seen.id === id) ? { id, channel } : 'twice';
  }

  // 그 글의 메시지 ID를 POST 응답이나 ref로 알았다. 이것을 정답으로 두고, 기다리는 기한이 되면 nonce가 같은 글을 짚는지 견준다.
  // 기록의 나이도 지금부터 다시 센다: 첫 시도의 나이로 버리면 다시 보낸 글은 기한 전에 세어지고, 그 뒤 온 둘째 글을 놓친다.
  placed(post: Post, id: string, by: Watch['by']): void {
    const now = this.ports.now();
    const due = now + SENT_LOOKUP.waitMs;
    const entry = this.#entry(post.nonce);
    entry.at = now;
    entry.watch = { post, id, by, due, until: due };
    // 빈 기록이 없으면 Map의 앞에서부터 버리므로 맨 뒤로 옮긴다.
    this.#entries.delete(post.nonce);
    this.#entries.set(post.nonce, entry);
  }

  // 이 프로세스가 ref 없이 보낸 글인가. 그런 글은 ref로 찾을 수 없으므로 부른 쪽은 그 조회를 건너뛴다: 그 GET이 거듭 실패하면
  // nonce로도 작성자로도 찾지 못한다. 기억이 없으면(다시 뜬 봇) ref가 있었는지 알 수 없어 거짓이다.
  bare(post: Post): boolean { return this.#entries.get(post.nonce)?.bare === true; }

  // 이미 받은 nonce가 하나로 짚는 글. Discord를 읽지 않으므로 채널이 쉬는 중에도 쓸 수 있다. 확정은 find처럼 claimable을 거친다.
  received(post: Post): Found | undefined { return byNonce(this.#entries.get(post.nonce)?.seen, post); }

  // ref로 못 찾은 결과 모름 글을 찾는다. 확정은 부른 쪽이 claimable을 같은 트랜잭션에서 다시 본 뒤에 한다. 429는 그대로 던진다.
  async find(post: Post): Promise<Found | undefined> {
    const seen = this.#entries.get(post.nonce)?.seen;
    if (seen !== undefined) {
      const found = byNonce(seen, post);
      if (found) return found;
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
  // 찾은 뒤 온 이벤트가 다른 글을 짚어도 확정하지 않는다.
  async claimable(tx: Pick<Database, 'query'>, post: Post, found: Found): Promise<boolean> {
    if (found.by === 'author') {
      const target = await this.#target(tx, post.ref);
      if (target.digest === null || await this.#rivals(tx, post.ref, target)) return false;
    }
    // 쌍둥이보다 나중에 본다: 쌍둥이는 ID를 적는 순간 쌍둥이 조회에서 빠지므로, 먼저 보면 두 조회 사이에 커밋된 ID를 둘 다 놓친다.
    if ((await this.#recorded(tx, post.ref, [found.id])).size) return false;
    // 이벤트는 위 조회를 기다리는 사이에도 온다. 그래서 nonce 기록은 마지막에 읽는다.
    const seen = this.#entries.get(post.nonce)?.seen;
    if (seen === undefined) return found.by === 'author';
    const reason = conflict(seen, found.id, post.channel);
    if (reason) this.#undecided(post, reason);
    return reason === null;
  }
  filled(post: Post, found: Found): void {
    this.#entries.delete(post.nonce);
    bump(this.#counts.filled, `kind="${post.kind}",by="${found.by}"`);
    this.ports.log('sent_lookup_filled', { kind: post.kind, by: found.by });
  }

  // 정리 박자. 기한이 된 글을 author로 찾아 정답과 견주고 센다. 결과는 적기만 하고 글의 상태에는 쓰지 않는다.
  // nonce가 온 글은 미루지 않는다: 세기의 몫이 없거나 채널이 쉬는 중이면 unchecked로 적는다.
  async step(): Promise<void> {
    const now = this.ports.now();
    this.#prune(now);
    const due = [...this.#entries].filter(([, entry]) => entry.watch && entry.watch.due <= now);
    let asked = 0;
    let confirmed = 0;
    for (const [nonce, entry] of due) {
      const watch = entry.watch;
      if (!watch) continue;
      const spent = entry.seen !== undefined && !this.#spare(false);
      if (!spent && (entry.seen ? confirmed++ >= SENT_LOOKUP.confirmedPerStep : asked++ >= SENT_LOOKUP.perStep)) continue;
      const reason = this.#missing(entry);
      const author = spent ? 'unchecked' : await this.#check(watch, !entry.seen);
      // 찾는 사이 상한에 밀려 이미 적혔거나 ID를 새로 받았다.
      if (entry.watch !== watch) continue;
      if (author === 'later' && !entry.seen) { watch.due = this.ports.now() + SENT_LOOKUP.waitMs; continue; }
      this.#settle(nonce, entry, reason, author === 'later' ? 'unchecked' : author);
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
        const author = over || entry.seen ? 'unchecked' : await Promise.race([this.#check(watch, true), cut]);
        if (entry.watch === watch) this.#settle(nonce, entry, 'restarted', author === 'later' ? 'unchecked' : author);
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
      // 새 기록도 아직 비어 있어, 넣은 뒤에 고르면 그것이 버려질 수 있다.
      if (this.#entries.size >= SENT_LOOKUP.entries) this.#evict();
      this.#entries.set(nonce, entry = { at: this.ports.now() });
    }
    return entry;
  }
  // 이벤트를 받은 기록을 버리면 뒤에 온 둘째 글이 첫 글로 보여 어긋남을 일치로 센다. 그래서 이벤트도 ID도 없는 기록부터 버린다.
  #evict(): void {
    const rows = [...this.#entries];
    this.#drop(rows.find(([, entry]) => !entry.seen && !entry.watch) ?? rows[0]!, 'evicted');
  }
  #prune(now: number): void {
    for (const row of this.#entries) if (now - row[1].at >= SENT_LOOKUP.keepMs) this.#drop(row, this.#missing(row[1]));
  }
  #drop([nonce, entry]: [string, Entry], reason: NonceReason): void {
    this.#settle(nonce, entry, reason, 'unchecked');
  }
  #missing(entry: Entry): NonceReason {
    if (entry.session === undefined) return this.ports.now() - this.#startedAt < SENT_LOOKUP.keepMs ? 'restarted' : 'expired';
    if (entry.session !== this.#session) return 'new_session';
    return this.ports.online() ? 'timeout' : 'offline';
  }
  // 기록을 버리고, ID를 아는 글이면 한 번 센다. missing은 nonce가 오지 않은 글에만 쓴다.
  #settle(nonce: string, entry: Entry, missing: NonceReason, author: AuthorResult): void {
    const { seen, watch } = entry;
    this.#entries.delete(nonce);
    delete entry.watch;
    if (!watch) return;
    const { post: { kind, channel }, id, by } = watch;
    const reason = (seen ? conflict(seen, id, channel) : missing) ?? 'none';
    const result = !seen ? 'missing' : reason === 'none' ? 'same' : 'different';
    bump(this.#counts.posts, `kind="${kind}",by="${by}",nonce="${result}",reason="${reason}",author="${author}"`);
    this.ports.log('sent_lookup_post', { kind, by, nonce: result, reason, author });
  }
  #undecided(post: Post, reason: Undecided | NonceReason): void {
    bump(this.#counts.undecided, `kind="${post.kind}",reason="${reason}"`);
    if (reason !== 'early') this.ports.log('sent_lookup_undecided', { kind: post.kind, reason });
  }

  // again: 쌍둥이나 조회 실패에 막히면 나중에 다시 본다. 아니면 막힌 결과를 그대로 돌려준다.
  async #check(watch: Watch, again: boolean): Promise<AuthorResult | 'later'> {
    const { post } = watch;
    try {
      if (await this.ports.store.discordPauseUntil(post.channel) > this.ports.now()) return 'later';
      const verdict = await this.#author(post, await this.#target(this.ports.db, post.ref), watch.until, false);
      if (typeof verdict !== 'string') return verdict.id === watch.id ? 'same' : 'different';
      return verdict === 'budget' || (verdict === 'rival' && again && this.#again(watch)) ? 'later' : verdict;
    } catch (error) {
      if (error instanceof RateLimited) { await this.ports.store.recordRateLimit(error, post.channel).catch(() => {}); return 'later'; }
      this.ports.log('sent_lookup_failed', errorInfo(error));
      return again && this.#again(watch) ? 'later' : 'failed';
    }
  }
  #again(watch: Watch): boolean { return this.ports.now() < watch.until + SENT_LOOKUP.retryMs; }

  // filling: 결과 모름 글을 메우는 찾기다. 다른 표식이 달린 글은 다른 행의 것이므로 통째로 뺀다: 그 글을 표식까지 그대로 옮긴 답이면
  // 본문은 같다. 우연히 표식처럼 끝나는 글은 모름으로 남는다. 견줄 때는 표식을 보지 않는다: ref를 뺀 뒤의 판정을 재는 것이라서다.
  async #author(post: Post, target: Target, until: number, filling: boolean): Promise<Verdict> {
    if (target.digest === null) return 'no_digest';
    if (await this.#rivals(this.ports.db, post.ref, target)) return 'rival';
    const discord = this.ports.discord();
    if (!discord) return 'budget';
    let refused = false;
    const { complete, posts } = await discord.ownPosts(target.channel, startOf(target), idAt(until), () => { const ok = this.#take(filling); refused ||= !ok; return ok; });
    if (!complete) return refused ? 'budget' : 'incomplete';
    const matched = posts.filter(one => {
      const texts = bodies(one.content);
      if (filling && texts.some(({ ref }) => ref !== null && ref !== post.nonce)) return false;
      return repliesTo(one, target.replyTo) && texts.some(({ text }) => shownDigest(text) === target.digest);
    });
    if (!matched.length) return 'none';
    const taken = await this.#recorded(this.ports.db, post.ref, matched.map(one => one.id));
    const left = matched.filter(one => !taken.has(one.id));
    return left.length === 1 ? { id: left[0]!.id } : left.length ? 'many' : 'none';
  }
  #spare(filling: boolean): boolean {
    const now = this.ports.now();
    this.#requests = this.#requests.filter(({ at }) => now - at < SENT_LOOKUP.requestWindowMs);
    return this.#requests.length < SENT_LOOKUP.requests && (filling || this.#requests.filter(one => !one.filling).length < SENT_LOOKUP.countRequests);
  }
  #take(filling: boolean): boolean {
    if (!this.#spare(filling)) return false;
    this.#requests.push({ at: this.ports.now(), filling });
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
const byNonce = (seen: Seen | undefined, post: Post): Found | undefined =>
  seen !== undefined && seen !== 'twice' && seen.channel === post.channel ? { id: seen.id, by: 'nonce' } : undefined;
// nonce로 온 글이 id의 글과 어긋나는 까닭. 같은 글이면 null이다.
const conflict = (seen: Seen, id: string, channel: string) => seen === 'twice' ? 'two_messages' : seen.id === id ? null : seen.channel === channel ? 'other_message' : 'other_channel';
const bump = (counts: Map<string, number>, key: string) => { counts.set(key, (counts.get(key) ?? 0) + 1); };
