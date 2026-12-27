// 감독의 입력 원문 조회(source_fetch)에 답하는 현관 처리기. 링크(olive-link.ts)가 받기 줄 밖에서 부르고, 링크가 꺼졌으면 만들지 않는다.
// 계약의 확인 순서를 따른다: 이 현관이 낸 입력 행(033) 한 건 → 감독 접수 확정 → 취소 → 권한·대화 소유자 → 정지 → 만료 → (경보 진단이면) 아직 진단할
// 때인가 → 보관소 읽기 → 조각 → (경보 진단이고 이미 표시된 것이 아니면) 원문을 내준다는 표시 → 읽은 뒤 다시 확인 → 입력 행을 잠그고 취소·잊기·정지를
// 다시 읽은 채로 보내기.
// 답은 조각 아니면 같은 { state: 'unavailable' } 하나다. 미발행·접수 거절·취소·다른 대화·다른 참조·삭제·잊음·만료·정지를 선로에서 가르지 않는다
// (가르면 다른 대화의 입력이 있었는지가 샌다). 근거(입력 행·정책·원장·보관소)를 읽지 못했거나 손상이 의심되면 답하지 않는다(감독에는 모름).
// 원문 바이트·base64는 기록·지표·예외에 싣지 않는다. 기록에는 고정 사유 코드만 남긴다.
import type { WaitedAlerts } from './alert-diagnosis.js';
import { Denied } from './contracts.js';
import type { Scope } from './contracts.js';
import type { Database } from './database.js';
import { holdInput, inputById, inputScope, inputWithdrawn } from './front-input-jobs.js';
import type { InputJob } from './front-input-jobs.js';
import type { Log } from './log.js';
import { SOURCE_CHUNK_MAX_BYTES } from './olive-control-limits.js';
import type { SourceFetch } from './olive-control-sources.js';
import type { PolicyGate } from './policy.js';
import { intakeOpen, readStopLedger } from './stop-ledger.js';

// 보관소에서 응답기가 쓰는 면. 접수대가 조립한 보관소 하나를 쓴다(한 프로세스 한 인스턴스 전제). 보관소 모듈을 가져오지 않고 필요한 칸만
// 꼴로 적는다: 보관소를 여는 운영 소스는 기동 설정과 접수대뿐이라는 정적 근거를 그대로 둔다.
export interface SourceRecord { bytes: Buffer; digest: string; expiresAt: number }
// 시각을 넘기지 않는다: 보관소는 연산을 한 줄로 돌리고, 넘긴 시각이 그 줄의 앞 연산이 본 시각보다 이르면 clock_regressed로 닫는다.
// 부르기 전에 잡은 시각은 줄에서 기다린 만큼 늘 이르므로, 겹친 조회·put·정리 뒤의 읽기가 실패한다. 만료는 보관소가 자기 시계로 가리고,
// 응답기는 읽은 뒤 자기 now()로 다시 본다.
export interface SourceReader { read(ref: string): Promise<SourceRecord | null> }
export interface SourceResponderPorts {
  db: Pick<Database, 'query' | 'transaction'>;
  // 지금 말 입구와 같은 권한 판정(관리자·서버·허용 채널·철회 목록). 거부는 Denied, 정책을 읽지 못하면 다른 예외다.
  gate: Pick<PolicyGate, 'authorize'>;
  // 대화 소유자 확인(스레드·DM). 말 입구와 같은 표를 읽는다.
  conversation: (scope: Scope) => Promise<{ owner_id: string } | undefined>;
  // 준비된 보관소. 접수대에 보관소가 없거나 준비되지 않았으면 null이다(답하지 않는다).
  raw: () => SourceReader | null;
  now: () => number;
  log: Log;
  // 기다리던 경보 진단을 버릴지 가르는 면(alert-diagnosis.ts의 waitedAlerts). 자동 진단을 켠 봇만 준다.
  alerts?: WaitedAlerts;
}
// 링크가 넘기는 연결 하나의 면. closed는 그 연결이 닫혔거나 다른 연결로 바뀌었는가.
export interface SourceChannel {
  closed(): boolean;
  agreed(): boolean;
  // 답 본문 하나를 서명해 싣는다. 실었으면 true.
  reply(body: Record<string, unknown>): boolean;
}

// 같은 unavailable 뒤의 사유. 기록·지표의 라벨로만 쓴다.
const UNAVAILABLE = ['unknown_input', 'source_mismatch', 'not_queued', 'withdrawn', 'denied', 'conversation', 'stopped', 'expired', 'missing', 'offset'] as const;
// 답하지 않은 사유. busy는 링크가 연결당 동시 처리 상한에서 센다.
const UNANSWERED = ['busy', 'input_unreadable', 'acceptance_unknown', 'policy_unreadable', 'ledger_unreadable', 'not_ready', 'store_error',
  'digest_mismatch', 'closed', 'failed'] as const;
type UnavailableCode = typeof UNAVAILABLE[number];
export type UnansweredCode = typeof UNANSWERED[number];
type Verdict = { kind: 'unavailable'; code: UnavailableCode } | { kind: 'unanswered'; code: UnansweredCode };
const unavailable = (code: UnavailableCode): Verdict => ({ kind: 'unavailable', code });
const unanswered = (code: UnansweredCode): Verdict => ({ kind: 'unanswered', code });

export class FrontSourceResponder {
  readonly #counts = { chunk: 0, unavailable: 0, unanswered: new Map<UnansweredCode, number>(UNANSWERED.map(code => [code, 0])) };

  constructor(private readonly ports: SourceResponderPorts) {}

  // 물음 하나에 답하거나 답하지 않는다. 던지지 않는다.
  async respond(fetch: SourceFetch, inReplyTo: string, channel: SourceChannel): Promise<void> {
    let record: SourceRecord | null = null;
    try {
      const outcome = await this.#decide(fetch, channel, piece => channel.reply({ ...echo(fetch, inReplyTo), piece }), read => { record = read; });
      if (outcome === 'sent') {
        this.#counts.chunk++;
        this.ports.log('olive_link_source_answered', { result: 'chunk' });
        return;
      }
      if (outcome.kind === 'unanswered') { this.#unanswered(outcome.code); return; }
      if (!channel.reply({ ...echo(fetch, inReplyTo), piece: { state: 'unavailable' } })) { this.#unanswered('closed'); return; }
      this.#counts.unavailable++;
      this.ports.log('olive_link_source_answered', { result: 'unavailable', reason: outcome.code });
    } catch (error) {
      // 예외 메시지는 싣지 않는다(입력 조각이 실릴 수 있는 오류가 있다). 이름만 남긴다.
      this.#unanswered('failed', error instanceof Error ? error.name : 'unknown');
    } finally {
      // 보관소가 건넨 원문 사본만 지운다(조각은 이 버퍼의 일부라 함께 지워진다). 보관소가 파일을 읽은 내부 버퍼, base64 글, 봉투 JSON 글은
      // 이 처리기가 덮어쓸 수 없어 GC를 기다린다.
      (record as SourceRecord | null)?.bytes.fill(0);
    }
  }

  // 링크가 연결당 동시 처리 상한을 넘은 물음을 답하지 않고 버렸다.
  busy(): void { this.#unanswered('busy'); }

  metrics(): string {
    return `homelab_bot_olive_link_source_fetch_total{result="chunk"} ${this.#counts.chunk}\n`
      + `homelab_bot_olive_link_source_fetch_total{result="unavailable"} ${this.#counts.unavailable}\n`
      + `homelab_bot_olive_link_source_fetch_total{result="unanswered"} ${[...this.#counts.unanswered.values()].reduce((a, b) => a + b, 0)}\n`
      + [...this.#counts.unanswered].map(([code, n]) => `homelab_bot_olive_link_source_unanswered_total{reason="${code}"} ${n}\n`).join('');
  }

  // 조각은 여기서 send로 보내고 sent를 돌려준다. 그 밖의 답은 부른 쪽이 보낸다.
  async #decide(fetch: SourceFetch, channel: SourceChannel, send: (piece: { state: 'chunk'; total: number; chunk_b64url: string }) => boolean, hold: (record: SourceRecord) => void)
    : Promise<Verdict | 'sent'> {
    // 발행 기록 한 건. 요청이 준 참조로 보관소부터 열지 않는다.
    let job: InputJob | null | undefined;
    try { job = await inputById(this.ports.db, fetch.input_job_id); } catch { return unanswered('input_unreadable'); }
    if (job === null) return unanswered('input_unreadable');
    if (job === undefined) return unavailable('unknown_input');
    if (job.sourceRef !== fetch.source_ref || job.sourceDigest !== fetch.source_digest) return unavailable('source_mismatch');
    // 감독의 접수 확정. 모르면(open) 답하지 않는다: 확정은 입력 따라잡기(olive-link-input.ts)가 job_lookup으로 한다.
    if (job.state === 'open') return unanswered('acceptance_unknown');
    if (job.outcome !== 'queued') return unavailable('not_queued');
    let withdrawn: boolean;
    try { withdrawn = await inputWithdrawn(this.ports.db, job.jobId); } catch { return unanswered('input_unreadable'); }
    // 관리자가 거둔 부탁의 원문은 내주지 않는다(취소가 열렸든 확정됐든).
    if (withdrawn) return this.#withdrawn(job);
    const before = await this.#denied(job) ?? await this.#stopped(this.ports.db, job.expiresAt);
    if (before) return before;
    const alerts = job.source === 'alert' ? this.ports.alerts : undefined;
    const waited = await alerts?.dropStale(job);
    if (waited === 'dropped') return this.#withdrawn(job);
    const raw = this.ports.raw();
    if (!raw) return unanswered('not_ready');
    let record: SourceRecord | null;
    try { record = await raw.read(job.sourceRef); } catch { return unanswered('store_error'); }
    // 없음·만료·잊어서 지움은 모두 null이다.
    if (!record) return unavailable('missing');
    hold(record);
    // 보관소는 머리와 원문을 대조하지만, 그 digest가 발행 기록과 다르면 바뀐 파일이다. 손상 의심이라 답하지 않고 경보만 남긴다(내용 없음).
    if (record.digest !== job.sourceDigest) {
      this.ports.log('olive_link_source_alert', { reason: 'digest_mismatch' });
      return unanswered('digest_mismatch');
    }
    const total = record.bytes.length;
    if (fetch.offset >= total) return unavailable('offset');
    // 끝이 아닌 조각은 늘 SOURCE_CHUNK_MAX_BYTES를 채운다(감독 검증기가 덜 찬 중간 조각을 거절한다).
    const chunk = record.bytes.subarray(fetch.offset, Math.min(fetch.offset + SOURCE_CHUNK_MAX_BYTES, total));
    const expiresAt = Math.min(job.expiresAt, record.expiresAt);
    // 아래 확인보다 먼저 적는다: 적는 사이 커밋된 취소를 그 확인이 읽는다. 입력 행을 잠근 트랜잭션 밖이라 판정의 잠금(진단 행, 취소의 외래 키)과 엇갈리지 않는다.
    // 이미 적힌 표시는 다시 쓰지 않는다: 바꿀 행이 없는 그 질의만 실패해도 답이 끊겨, 감독이 기다리는 동안 뒤의 말까지 늦어진다.
    if (waited !== 'alreadyGiven') {
      try { await alerts?.markGiven(job); } catch { return unanswered('input_unreadable'); }
    }
    // 읽은 뒤에 다시 본다: 읽는 사이 취소·잊기·자격 상실·정지·만료가 확정됐으면 이 조각은 내지 않는다.
    // 정책은 파일이나 네트워크에서 읽으므로 입력 행을 잠그기 전에 본다.
    const denied = await this.#denied(job);
    // 권한을 읽지 못해도 이미 거둔 부탁이면 줄 수 없음이 확정이다. 답하지 않으면 감독이 시한까지 기다리고, 그동안 뒤의 입력도 멈춘다.
    if (denied?.kind === 'unanswered' && await inputWithdrawn(this.ports.db, job.jobId).catch(() => false)) return this.#withdrawn(job);
    if (denied) return denied;
    let sending = false;
    let sent = false;
    try {
      return await this.ports.db.transaction(async (tx): Promise<Verdict | 'sent'> => {
        if ((await holdInput(tx, job.jobId)).withdrawn) return this.#withdrawn(job);
        const stopped = await this.#stopped(tx, expiresAt);
        if (stopped) return stopped;
        // 마지막 await 뒤다. 여기부터 보내기까지 동기라 연결·시각 판단과 송신 사이에 다른 처리가 끼지 않는다.
        if (channel.closed() || !channel.agreed()) return unanswered('closed');
        if (this.ports.now() >= expiresAt) return unavailable('expired');
        sending = true;
        sent = send({ state: 'chunk', total, chunk_b64url: chunk.toString('base64url') });
        return sent ? 'sent' : unanswered('closed');
      });
    } catch (error) {
      // 쓴 것이 없는 트랜잭션이라 커밋이 실패해도 이미 보낸 조각은 보낸 것이다.
      if (sent) return 'sent';
      if (sending) throw error;
      return unanswered('input_unreadable');
    }
  }

  // 권한과 대화 소유자. 지금 다시 읽는다. 열려 있으면 null.
  async #denied(job: InputJob): Promise<Verdict | null> {
    const scope = inputScope(job);
    try { await this.ports.gate.authorize(job.actorId, scope); }
    catch (error) { return error instanceof Denied ? unavailable('denied') : unanswered('policy_unreadable'); }
    if (scope.kind !== 'channel') {
      let owner: string | undefined;
      try { owner = (await this.ports.conversation(scope))?.owner_id; } catch { return unanswered('policy_unreadable'); }
      // 말 입구와 같은 규칙: 다른 사람이 맡은 대화면 거부다. 대화 행이 없으면 입구도 받았다.
      if (owner !== undefined && owner !== job.actorId) return unavailable('conversation');
    }
    return null;
  }

  // 정지 원장과 만료. 지금 다시 읽는다. 열려 있으면 null.
  async #stopped(db: Pick<Database, 'query'>, expiresAt: number): Promise<Verdict | null> {
    // 봉투는 닫힌 접수에서도 받으므로 정지 중 가림은 이 처리기의 몫이다.
    const ledger = await readStopLedger(db);
    if (ledger.state === 'unreadable') return unanswered('ledger_unreadable');
    if (!intakeOpen(ledger)) return unavailable('stopped');
    // 만료 정각부터 지난 것이다.
    if (this.ports.now() >= expiresAt) return unavailable('expired');
    return null;
  }

  // 경보 진단의 취소는 적은 때 링크를 깨우지 못했을 수 있어(커밋 결과를 모름) 볼 때마다 깨운다. 취소가 실리지 않으면 감독의 대기열이 이 입력에서 멈춘다.
  #withdrawn(job: InputJob): Verdict {
    if (job.source === 'alert') this.ports.alerts?.kick();
    return unavailable('withdrawn');
  }

  #unanswered(code: UnansweredCode, error?: string): void {
    this.#counts.unanswered.set(code, (this.#counts.unanswered.get(code) ?? 0) + 1);
    this.ports.log('olive_link_source_unanswered', { reason: code, ...(error ? { error } : {}) });
  }
}

// 답은 물은 네 칸을 그대로 되풀이한다(감독은 하나라도 다르면 reply_mismatch로 버린다).
const echo = (fetch: SourceFetch, inReplyTo: string) => ({ in_reply_to: inReplyTo, input_job_id: fetch.input_job_id, source_ref: fetch.source_ref,
  source_digest: fetch.source_digest, offset: fetch.offset });
