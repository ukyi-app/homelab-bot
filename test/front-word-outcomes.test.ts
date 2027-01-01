import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import type { Database } from '../src/database.js';
import { insertCancel, insertInput } from '../src/front-input-jobs.js';
import { replyKind } from '../src/front-reactions.js';
import { FrontWordOutcomes, WORD_NOTES_MAX, wordKind, WordKindNotes } from '../src/front-word-outcomes.js';
import { fixture, localDatabase, thread } from './helpers.js';

// 접수한 말의 끝을 세는 창과 박자, 실패와 기록. 갈래는 실제 발송기와 게시자를 거친 말로 front-reactions 시험이 본다.

const opened: { pg: PGlite }[] = [];
afterEach(async () => { for (const d of opened.splice(0)) await d.pg.close(); });
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// 한국 시각 2027-01-15 00:00.
const MIDNIGHT = Date.parse('2027-01-15T00:00:00+09:00');

async function setup() {
  const local = await localDatabase();
  opened.push(local);
  const { db } = local;
  const f = await fixture(db, { start: MIDNIGHT + 2 * HOUR });
  const clock = { at: f.now() };
  let ids = 0;
  const h = {
    db, clock,
    async word(at: number, spec: { receivedAt?: number; source?: 'admin' | 'alert' } = {}): Promise<string> {
      const jobId = randomUUID();
      assert.ok(await insertInput(db, { messageId: String(++ids), scope: thread, actorId: f.policy.owner, sourceRef: `front-raw/${randomUUID()}`, sourceDigest: 'a'.repeat(64),
        receivedAt: spec.receivedAt ?? at, stopGeneration: 0, source: spec.source }, at, jobId));
      return jobId;
    },
    async posted(inputJobId: string, at: number, kind: string | null, purpose: 'answer' | 'start' = 'answer'): Promise<string> {
      const jobId = randomUUID();
      await db.query('INSERT INTO front_output_jobs(job_id,action,request_digest,input_job_id,candidate_digest,purpose,stop_generation,execution_generation,received_at,'
        + "deadline_at,next_attempt_at,state,outcome,settled_at) VALUES ($1,'reply_candidate',$2,$3,$2,$6,0,1,$4,$5,$4,'confirmed','posted',$4)", [jobId, 'b'.repeat(64), inputJobId, at, at + 168 * HOUR, purpose]);
      if (kind) await db.query('INSERT INTO controls(key, value) VALUES ($1, $2::jsonb)', [`front-reply-kind:${jobId}`, JSON.stringify({ kind, at })]);
      return jobId;
    },
    // 글을 발송기와 같은 길로 적는다. 갈래를 시험이 정하지 않는다.
    async said(inputJobId: string, at: number, text: string, purpose: 'answer' | 'start' = 'answer'): Promise<void> {
      const jobId = await h.posted(inputJobId, at, null, purpose);
      await new Promise<void>((resolve, reject) => {
        new WordKindNotes({ now: () => at, log: (event, detail) => { reject(new Error(`${event} ${JSON.stringify(detail)}`)); },
          db: { query: async (sql, params) => { const done = await db.query(sql, params); resolve(); return done as never; } } }).note(jobId, text);
      });
    },
    // 올리브가 낸 초안 PR의 후보.
    async candidate(inputJobId: string, at: number, digest: string): Promise<void> {
      await db.query('INSERT INTO front_output_jobs(job_id,action,request_digest,input_job_id,candidate_digest,stop_generation,execution_generation,received_at,deadline_at,next_attempt_at,state)'
        + " VALUES ($1,'publication_candidate',$2,$3,$4,0,1,$5,$6,$5,'open')", [randomUUID(), 'b'.repeat(64), inputJobId, digest, at, at + 168 * HOUR]);
    },
    // 쪽의 응답을 잃은 답이 거절로 닫힌 뒤에 그 쪽들을 표식으로 찾은 꼴. found는 찾은 쪽의 수다(둘 가운데).
    async foundLate(inputJobId: string, at: number, found: number, purpose: 'answer' | 'start' = 'answer'): Promise<string> {
      const jobId = randomUUID();
      await db.query('INSERT INTO front_output_jobs(job_id,action,request_digest,input_job_id,candidate_digest,purpose,stop_generation,execution_generation,received_at,'
        + "deadline_at,next_attempt_at,page_count,state) VALUES ($1,'reply_candidate',$2,$3,$2,$6,0,1,$4,$5,$4,2,'open')", [jobId, 'b'.repeat(64), inputJobId, at, at + 168 * HOUR, purpose]);
      for (const index of [0, 1]) await db.query("INSERT INTO front_reply_pages(job_id,page_index,delivery_key,page_digest,state,available_at,created_at) VALUES ($1,$2,$3,$4,'pending',$5,$5)",
        [jobId, index, `olive-reply:${jobId}:${index}`, 'c'.repeat(64), at]);
      await db.query("UPDATE front_reply_pages SET state = 'unknown' WHERE job_id = $1", [jobId]);
      await db.query("UPDATE front_output_jobs SET state = 'confirmed', outcome = 'refused', refusal = 'generation_mismatch', settled_at = $2 WHERE job_id = $1", [jobId, at]);
      await db.query("UPDATE front_reply_pages SET state = 'sent', external_id = '9' WHERE job_id = $1 AND page_index < $2", [jobId, found]);
      await db.query('INSERT INTO controls(key, value) VALUES ($1, $2::jsonb)', [`front-reply-kind:${jobId}`, JSON.stringify({ kind: 'answer', at })]);
      return jobId;
    },
    // 말에 붙은 봇의 고정 안내.
    async notice(inputJobId: string, state: string, externalId: string | null): Promise<void> {
      const message = (await db.query<{ message_id: string }>('SELECT message_id FROM front_input_jobs WHERE job_id = $1', [inputJobId])).rows[0]!.message_id;
      const key = `front-refused:${message}`;
      await f.store.enqueue({ key, actor: f.policy.owner, scope: thread, revision: 'at-send', payload: { kind: 'message', channel: 'fixture-chat', content: '안내', classification: 'safe_summary', replyTo: message } });
      await db.query('UPDATE outbox SET state = $2, external_id = $3 WHERE idempotency_key = $1', [key, state, externalId]);
    },
    // 부를 때마다 봇이 새로 뜬 것과 같다.
    bot(over: Pick<Database, 'query'> = db) {
      const logs: [string, unknown][] = [];
      const words = new FrontWordOutcomes({ db: over, now: () => clock.at, log: (event, detail) => { logs.push([event, detail]); } });
      return { words, logs, count: async () => { await words.step(); return counts(words.metrics()); } };
    },
  };
  return h;
}
const counts = (text: string) => Object.fromEntries(text.trimEnd().split('\n').filter(Boolean).map(line => {
  const [, result, n] = /^homelab_bot_front_words\{result="([a-z]+)"\} (\d+)$/.exec(line)!;
  return [result, Number(n)];
}));
const ZERO = { answered: 0, notice: 0, cancelled: 0, forgotten: 0, unanswered: 0, unknown: 0 };

test('한국 시각 02:00의 창은 앞날 하루다: 실제로 받은 때가 0시 정각인 말부터 24시 앞의 말까지, 관리자의 말만 센다', async () => {
  const h = await setup();
  assert.deepEqual(await h.bot().count(), ZERO, '말이 없어도 모든 갈래를 낸다');
  const inside = [await h.word(MIDNIGHT - DAY), await h.word(MIDNIGHT - 1)];
  // 앞말을 붙인 말은 received_at만 며칠 앞이다.
  inside.push(await h.word(MIDNIGHT - HOUR, { receivedAt: MIDNIGHT - 4 * DAY }));
  await h.word(MIDNIGHT - DAY - 1);
  await h.word(MIDNIGHT);
  await h.word(MIDNIGHT - HOUR, { source: 'alert' });
  // 원문과 글이 지워진 7일 뒤의 말은 답이 있든 없든 창 밖이다.
  await h.posted(await h.word(MIDNIGHT - 8 * DAY), MIDNIGHT - 8 * DAY, null);
  const bot = h.bot();
  assert.deepEqual(await bot.count(), { ...ZERO, unanswered: 3 });
  assert.deepEqual(bot.logs.map(([, detail]) => (detail as { job: string }).job).sort(), inside.sort());
});

test('뜬 때가 달라도 같은 눈금으로 세고, 센 눈금은 다시 묻지 않는다', async () => {
  const h = await setup();
  await h.word(MIDNIGHT - DAY);
  await h.word(MIDNIGHT);
  let asked = 0;
  const bot = h.bot({ query: (sql, params) => { asked++; return h.db.query(sql, params); } });
  const seen = await bot.count();
  const once = asked;
  h.clock.at += 299_999;
  assert.deepEqual([await bot.count(), asked, await h.bot().count()], [{ ...ZERO, unanswered: 1 }, once, seen]);
  // 다음 눈금에서 첫 말은 나가고 0시 정각의 말이 들어온다.
  h.clock.at += 1;
  await bot.count();
  assert.ok(asked > once);
  assert.equal(bot.logs.length, 2);
});

test('갈래마다의 합이 접수한 수와 같고, 다시 뜬 봇도 같은 값을 낸다. 적힌 갈래가 없는 답은 짐작하지 않는다', async () => {
  const h = await setup();
  const at = MIDNIGHT - HOUR;
  for (const kind of ['answer', 'failed', 'start', null]) await h.posted(await h.word(at), at, kind);
  // 답이 여럿이어도 말은 하나로 센다. 모르는 답이 섞여도 확실한 답이 있으면 답한 말이다.
  const twice = await h.word(at);
  await h.posted(twice, at, 'answer');
  await h.posted(twice, at + 1, null);
  const expected = { ...ZERO, answered: 2, notice: 1, unanswered: 1, unknown: 1 };
  assert.deepEqual([await h.bot().count(), await h.bot().count()], [expected, expected]);
  const accepted = (await h.db.query<{ n: number }>('SELECT count(*)::int AS n FROM front_input_jobs')).rows[0]!.n;
  assert.equal(Object.values(expected).reduce((sum, n) => sum + n), accepted);
});

test('질의가 실패하면 옛 값 대신 지표를 빼고 한 줄을 남기며, 같은 눈금이어도 다시 세면 돌아온다', async () => {
  const h = await setup();
  await h.word(MIDNIGHT - HOUR);
  let broken = false;
  const bot = h.bot({ query: (sql, params) => { if (broken) throw Object.assign(new Error('Connection terminated: secret-host'), { code: '08006' }); return h.db.query(sql, params); } });
  assert.equal(bot.words.metrics(), '', '세기 전에는 0도 내지 않는다');
  await bot.count();
  broken = true;
  h.clock.at += 300_000;
  await bot.words.step();
  assert.equal(bot.words.metrics(), '');
  assert.deepEqual(bot.logs.slice(1).map(([event]) => event), ['front_words_failed', 'front_word_kinds_cleanup_failed']);
  assert.deepEqual(bot.logs[1], ['front_words_failed', { error: 'Error', code: '08006' }]);
  broken = false;
  h.clock.at += 60_000;
  assert.deepEqual(await bot.count(), { ...ZERO, unanswered: 1 });
});

test('답도 안내도 없는 말과 모르는 말은 프로세스마다 한 번, 작업 ID와 실제로 받은 때, 모르는 까닭만 기록한다', async () => {
  const h = await setup();
  // 앞말을 붙인 말은 received_at이 며칠 앞이라, 그때의 대화를 보면 이 말이 없다.
  const lost = await h.word(MIDNIGHT - HOUR, { receivedAt: MIDNIGHT - 4 * DAY });
  const unclear = await h.word(MIDNIGHT - HOUR + 1);
  // 글이 온 때가 말을 받은 때와 달라야, 글의 때를 적은 기록이 드러난다.
  await h.posted(unclear, MIDNIGHT - HOUR + 60_000, 'unsure');
  await h.posted(await h.word(MIDNIGHT - HOUR), MIDNIGHT - HOUR, 'answer');
  const bot = h.bot();
  for (let i = 0; i < 3; i++) { await bot.count(); h.clock.at += 300_000; }
  const sorted = (logs: [string, unknown][]) => logs.toSorted(([a], [b]) => a < b ? -1 : 1);
  assert.deepEqual(sorted(bot.logs), [['front_word_unanswered', { job: lost, received_at: '2027-01-14T14:00:00.000Z' }],
    ['front_word_unknown', { job: unclear, why: 'progress_word', received_at: '2027-01-14T14:00:00.001Z' }]]);
  const again = h.bot();
  await again.count();
  assert.deepEqual(sorted(again.logs), sorted(bot.logs));
});

test('창보다 먼저 적힌 갈래만 지우고 다른 기록은 두며, 창의 첫 말의 답은 남는다', async () => {
  const h = await setup();
  const first = await h.word(MIDNIGHT - DAY);
  const kept = await h.posted(first, MIDNIGHT - DAY, 'answer');
  await h.posted(await h.word(MIDNIGHT - DAY - 1), MIDNIGHT - DAY - 1, 'answer');
  await h.db.query(`INSERT INTO controls(key, value) VALUES ('fixture-flag', 'false'), ('fixture-row', '{"at":"어제"}') ON CONFLICT DO NOTHING`);
  assert.deepEqual(await h.bot().count(), { ...ZERO, answered: 1 });
  assert.deepEqual((await h.db.query<{ key: string }>("SELECT key FROM controls WHERE key LIKE 'fixture-%' OR key LIKE 'front-reply-kind:%' ORDER BY key")).rows.map(row => row.key),
    ['fixture-flag', 'fixture-row', `front-reply-kind:${kept}`]);
});

test('지표의 갈래: 공백뿐인 글과 시작 글일 수 있는 짧은 글은 답이 아니고, 반응이 보는 갈래는 그대로다', () => {
  const long = '점검을 이제 시작했어요. 길면 5분 걸려요.\n\n' + '조사해 보니 메모리 상한이 낮아 파드가 밀려났어요. '.repeat(16);
  const table: [string, string, string][] = [
    // 글, 지표의 갈래, 반응의 갈래
    ['점검을 이제 시작했어요. 길면 5분 걸려요.', 'unsure', 'answer'],
    ['조사를 시작했을 때 이미 메모리가 가득 차 있었어요. 원인은 메모리 부족이었어요.', 'start', 'start'],
    ['맡아 볼게요. 끝나면 말씀드릴게요.', 'unsure', 'answer'],
    ['로그를 살펴볼 테니 잠시만요.', 'unsure', 'answer'],
    ['설정을 확인해 보겠습니다.', 'unsure', 'answer'],
    ['지금 로그를 찾고 있어요.', 'unsure', 'answer'],
    ['재시작한 뒤 배포를 시작했어요.', 'unsure', 'answer'],
    [' \n ', 'blank', 'answer'],
    ['\u200b\n\u3164', 'blank', 'answer'],
    ['\u0085\u2800', 'blank', 'answer'],
    [long, 'answer', 'answer'],
    ['지금은 답하지 못했어요. 모델을 쓰는 중에 오류가 났어요.', 'failed', 'failed'],
    ['네, 지금은 모두 정상이에요.', 'answer', 'answer'],
    ['디스크는 62% 찼어요. 아직 여유가 있어요.', 'answer', 'answer'],
    ['메모리 상한에 걸려 다시 시작됐어요.', 'answer', 'answer'],
    ['확인해 보니 파드 셋이 모두 떠 있어요.', 'answer', 'answer'],
    ['어제 재시작은 두 번이었고 지금은 잠잠해요.', 'answer', 'answer'],
    // 진짜 답이지만 시작 글과 가를 수 없다. 모름이면 사람이 본다.
    ['백업은 매일 시작해요.', 'unsure', 'answer'],
  ];
  assert.deepEqual(table.map(([text]) => [text, wordKind(text), replyKind(text)]), table);
});

test('지표의 갈래: 기억하겠다거나 그렇게 하겠다는 한 문장만 다짐으로 빼고, 나머지에 진행 낱말이 있으면 모름이다', () => {
  const answers = [
    '알겠습니다. 오늘의 번호는 5317로 기억하겠습니다.', '오늘의 번호는 5317로 기억할게요', '기억하겠습니다.', '기억할게요!', '네, 이 번호를 기억하겠습니다.', '알겠습니다 기억할게요.',
    '그렇게 하겠습니다.', '그렇게 할게요.', '네, 그렇게 하겠습니다.', '예 그렇게 할게요~', '앞으로 그렇게 할게요.', '앞으로는 그렇게 하겠습니다.', '네, 다음에도 그렇게 할게요.',
    '파드 셋이 모두 떠 있어요. 다음에도 그렇게 할게요.', '네.\n오늘의 번호는 5317로 기억할게요.\n그렇게 하겠습니다.',
    '알겠습니다.', '적어 두겠습니다.', '확인했습니다. 찾아보니 메모리 부족이었어요.',
    // 긴 글은 시작 알림이 아니다.
    `조사하겠습니다. ${'가'.repeat(400)}`,
  ];
  const unsure = [
    '조사하겠습니다.', '확인해 보겠습니다.', '확인하겠습니다.', '살펴볼게요.', '알아보고 말씀드리겠습니다.', '끝나면 알려 드리겠습니다.', '잠시만 기다려 주세요.', '로그를 볼게요.',
    '설정을 고치겠습니다. 바로 처리하겠습니다.', '원인을 보고하겠습니다.', '조사를 부탁했어요.', '확인해보겠습니다', '살펴 볼게요', '지금 로그를 찾고있어요.',
    // 다짐을 뺀 나머지에 할 일이 있다.
    '기억하겠습니다. 이제 조사하겠습니다.', '살펴볼게요.\n기억하겠습니다.', '그렇게 할게요. 잠시만 기다려 주세요.', '그렇게 할게요. 지금 로그를 찾고있어요.', '점검했어요. 다음에도 그렇게 할게요.',
    '조사하겠습니다.오늘의 번호는 5317로 기억하겠습니다.',
    // 한 문장 안에 먼저 할 일이 있다.
    '로그를 읽고 기억하겠습니다.', '원인을 찾는 대로 기억하겠습니다.', '원인을 찾자마자 기억하겠습니다.', '결과를 받는 즉시 기억하겠습니다.', '결과가나오면기억하겠습니다.',
    '확인하고 그렇게 하겠습니다.', '로그를 읽고 그렇게 하겠습니다.', '배포한 뒤 그렇게 할게요.', '결과를 받는 즉시 그렇게 할게요.', '10분 안에 그렇게 하겠습니다.',
    // 다짐으로 끝나지 않거나 묻는다.
    '그렇게 하겠습니다만 먼저 로그를 읽어요.', '그렇게 하겠다는 답을 받아 달라고 부탁했어요.', '기억할게요, 먼저 로그를 읽어요.', '그렇게 할게요?',
    // 답일 수 있지만 결과를 가져올 글과 낱말로 가를 수 없다. 모름이면 사람이 본다.
    '참고하겠습니다.', '참고할게요.', '적어 둘게요.', '기억해 둘게요.', '짧게 답하겠습니다.', '네, 앞으로 짧게 답하겠습니다.', '앞으로는 짧게 답할게요.', '확인했습니다. 말씀하신 번호를 기억하겠습니다.',
    '조사를 마쳤습니다.', '점검했어요.', '분석이 모두 끝났어요.', '조사해 봤는데 재시작은 5분쯤 걸렸어요.', '점검해 보니 문제는 없어요.',
    '원인을 찾는 대로 짧게 답하겠습니다.', '지금 로그를 읽고 짧게 답할게요.', '원인을 찾자마자 여기에 적어 둘게요.', '결과를 받는 즉시 여기에 적어 둘게요.', '로그를 읽어서 참고할게요.',
    '점검이 끝났는지 확인해 달라고 부탁했어요.', '점검했어요. 결과를 가져오겠습니다.', '조사해 봤는데 결과는 5분 뒤에 알려드릴 예정입니다.',
    '점검해 보니 아직 결과가 안 나와서 담당자에게 끝나는 즉시 알려 달라고 부탁했어요.',
  ];
  // 반응도 시작 글로 보는 꼴이다. 다짐이 함께 있어도 답이 아니다.
  const starts = ['진단을 맡길게요.', '그렇게 하겠습니다. 조사를 시작할게요.'];
  assert.deepEqual([...answers, ...unsure, ...starts].map(text => [text, wordKind(text)]),
    [...answers.map(text => [text, 'answer']), ...unsure.map(text => [text, 'unsure']), ...starts.map(text => [text, 'start'])]);
});

const NOTICE = '조사를 시작했어요. 길면 5분쯤 걸려요.';
// "본 곳:" 줄이 있는 진단의 답. 모두 진행 낱말이 들어 있어, 앞에 목적 start의 글이 없으면 모름이다.
const RESULTS = [
  '조사해 보니 메모리 상한이 낮아 파드가 밀려났어요.\n재시작은 세 번이었어요.\n본 곳: 파드 상태와 로그, 최근 1시간\n지금 하실 일은 없어요.',
  '파드가 새로 뜨기 시작했어요. 지금은 이미지를 받는 중이에요.\n본 곳: 파드 상태, 최근 1시간',
  '진단했지만 원인을 확인하지 못했어요. 로그 조회가 거절됐어요.\n  본 곳: 파드 상태, 메모리 지표, 조회한 때의 상태',
];
// 답에 필요한 "본 곳: 대상, 시간 범위" 줄이 없는 글.
const UNPROVEN = [
  NOTICE, 'PR 읽기를 맡겼어요. 길면 5분쯤 걸려요.', '아직 조사하고 있어요. 조금만 더 기다려 주세요.', '조사 부탁은 받아 두었지만 지금 일할 수 있는 작업자가 없어요.',
  '진단 결과까지 보통 3분, 길어도 13분 정도예요.', '조사가 끝났어요. 결과를 정리 중이에요.', '진단 결과를 받았어요. 정리 중이에요.', '진단 결과 대기 중이에요.',
  // 진짜 결과일 수 있지만 위의 알림과 낱말로 가를 수 없다.
  '조사해 보니 메모리 상한이 낮아 파드가 밀려났어요. 지금 하실 일은 없어요.', '점검했어요. 문제는 없어요.', '조사를 시작했을 때 이미 메모리가 가득 차 있었어요. 원인은 메모리 부족이었어요.',
  // 줄이 비었거나, 대상이나 시간 범위가 없거나, 본 곳을 적은 줄이 아니다.
  '조사하고 있어요.\n본 곳:', '조사하고 있어요.\n본 곳: 아직 없음', '조사하고 있어요.\n본 곳:\n파드 상태, 최근 1시간', '조사하고 있어요.\n본 곳: , 최근 1시간', '조사하고 있어요.\n본 곳: 파드 상태,\n최근 1시간',
  '조사를 이어서 해요.\n볼 곳: 파드 상태, 최근 1시간', '조사하고 있어요. 본 곳: 파드 상태, 최근 1시간', '본 곳은 아직 없어요. 조사를 이어서 해요.',
];

test('목적 start의 글 뒤에 온 글은 "본 곳:" 줄이 있으면 진행 낱말이 있어도 답이다. 목적 칸이 없으면 같은 글도 모름이다', async () => {
  const h = await setup();
  const at = MIDNIGHT - HOUR;
  const texts = new Map<string, string>();
  // 뒤의 글은 줄이 없으면 시작 글로 읽히는 꼴이다.
  const results = [...RESULTS, '조사를 시작했을 때 이미 메모리가 가득 차 있었어요.\n본 곳: 메모리 지표, 최근 1시간'];
  for (const text of results) {
    const word = await h.word(at);
    texts.set(word, text);
    await h.said(word, at, NOTICE, 'start');
    await h.said(word, at + 1, text);
  }
  const bot = h.bot();
  const seen = await bot.count();
  assert.deepEqual(bot.logs.map(([, detail]) => texts.get((detail as { job: string }).job)), []);
  assert.deepEqual(seen, { ...ZERO, answered: results.length });

  // 시작 알림까지 answer로 오는 감독과, 시작 글이 없는 말.
  const old = await setup();
  for (const text of RESULTS) {
    const word = await old.word(at);
    await old.said(word, at, NOTICE);
    await old.said(word, at + 1, text);
    await old.said(await old.word(at), at, text);
  }
  assert.deepEqual(await old.bot().count(), { ...ZERO, unknown: 2 * RESULTS.length });
});

test('목적 start의 글 뒤에 온 짧은 글에 진행 낱말이 있고 "본 곳: 대상, 시간 범위" 줄이 없으면 모름이다', async () => {
  const h = await setup();
  const at = MIDNIGHT - HOUR;
  const texts = new Map<string, string>();
  for (const text of UNPROVEN) {
    const word = await h.word(at);
    texts.set(word, text);
    await h.said(word, at, NOTICE, 'start');
    await h.said(word, at + 1, text);
  }
  const bot = h.bot();
  await bot.count();
  assert.deepEqual(bot.logs.map(([event, detail]) => [event, texts.get((detail as { job: string }).job)]).sort(), [...texts.values()].map(text => ['front_word_unknown', text]).sort());
});

// 지어낸 변경의 digest와 그 글. 모두 진행 낱말이 있어 단서가 없으면 모름이다.
const CHANGE = '0123456789ab'.padEnd(64, 'c');
const DONE = '진단 결과대로 고친 변경이 시험을 통과했어요. 바뀐 파일은 2개, 변경의 digest는 0123456789ab예요.';
const ANEW = 'PR은 부탁하지 않았고 저장소는 그대로예요. PR이 필요하면 고쳐서 PR로 올려 달라고 처음부터 다시 말해 주세요.';
const ASKED = `${DONE} 초안 PR을 부탁했어요. 확인 카드가 먼저 뜨면 거기에 답하셔야 올라가요.`;

test('목적 start의 글 뒤에 온 "고쳐 줘"의 결과는 끝난 변경의 글이거나 먼저 받은 게시 후보와 digest가 같으면 답이다', async () => {
  const h = await setup();
  const at = MIDNIGHT - HOUR;
  const word = async (text: string, candidateAt?: number, digest = CHANGE) => {
    const id = await h.word(at);
    await h.said(id, at, NOTICE, 'start');
    if (candidateAt !== undefined) await h.candidate(id, candidateAt, digest);
    await h.said(id, at + 2, text);
  };
  await word(`${DONE} ${ANEW}`);
  await word(ASKED, at + 1);
  assert.deepEqual(await h.bot().count(), { ...ZERO, answered: 2 });
  // 후보가 없거나, 글보다 뒤에 왔거나, 다른 변경의 것이다.
  await word(ASKED);
  await word(ASKED, at + 2);
  await word(ASKED, at + 1, 'd'.repeat(64));
  assert.deepEqual(await h.bot().count(), { ...ZERO, answered: 2, unknown: 3 });
});

test('"고쳐 줘"의 결과라는 단서가 시작 글에만 있거나, 글에 남은 일이 있거나, 단서가 없으면 모름이다', async () => {
  const h = await setup();
  const at = MIDNIGHT - HOUR;
  const early = await h.word(at);
  await h.said(early, at, `${DONE} ${ANEW}`, 'start');
  await h.said(early, at + 1, '조사를 부탁했어요.');
  for (const text of [
    `${DONE} 자체 리뷰를 맡겼어요. 통과하면 PR을 부탁할게요.`,
    `${DONE} ${ANEW} 이어서 다음 고치기를 맡겼어요.`,
    '진단 결과대로 고치지 못했어요. 시험 단계에서 멈췄어요.',
  ]) {
    const word = await h.word(at);
    await h.said(word, at, NOTICE, 'start');
    await h.said(word, at + 1, text);
  }
  assert.deepEqual(await h.bot().count(), { ...ZERO, unknown: 4 });
});

test('모르는 까닭은 글마다 가르고, 여럿이면 갈래가 안 적힌 것을 먼저 말한다', async () => {
  const h = await setup();
  const at = MIDNIGHT - HOUR;
  const expected: [string, string][] = [];
  const word = async (why: string, fill: (id: string) => Promise<unknown>) => { const id = await h.word(at); await fill(id); expected.push([id, why]); };
  await word('progress_word', id => h.said(id, at, '조사를 부탁했어요.'));
  await word('looked_no_start', id => h.said(id, at, RESULTS[0]!));
  await word('after_start', async id => { await h.said(id, at, NOTICE, 'start'); await h.said(id, at + 1, '조사를 부탁했어요.'); });
  await word('after_start', async id => { await h.said(id, at, NOTICE, 'start'); await h.said(id, at + 1, RESULTS[0]!); await h.said(id, at + 2, NOTICE, 'start'); });
  await word('looked_no_start', async id => { await h.said(id, at, RESULTS[0]!); await h.said(id, at + 1, NOTICE, 'start'); });
  await word('no_kind', async id => { await h.said(id, at, NOTICE, 'start'); await h.posted(id, at + 1, null); });
  await word('no_kind', async id => { await h.said(id, at, '조사를 부탁했어요.'); await h.posted(id, at + 1, null); });
  await word('cancel_order', async id => { await h.foundLate(id, at, 2); await insertCancel(h.db, { inputJobId: id, messageId: '9001' }, at + 1); });
  const bot = h.bot();
  await bot.count();
  assert.deepEqual(bot.logs.map(([, detail]) => { const { job, why } = detail as { job: string; why: string }; return [job, why]; }).sort(), expected.sort());
});

test('시작 글만 있거나 결과가 마지막 시작 글보다 먼저 온 말은 답한 말이 아니고, 확실한 답과 거둔 말의 차례는 그대로다', async () => {
  const h = await setup();
  const at = MIDNIGHT - HOUR;
  const result = RESULTS[0]!;
  await h.said(await h.word(at), at, NOTICE, 'start');
  assert.deepEqual(await h.bot().count(), { ...ZERO, unanswered: 1 });
  // 같은 때에 온 글은 뒤에 온 것인지 모른다.
  for (const start of [at, at + 1]) {
    const word = await h.word(at);
    await h.said(word, at, result);
    await h.said(word, start, NOTICE, 'start');
  }
  const twoJobs = await h.word(at);
  await h.said(twoJobs, at, NOTICE, 'start');
  await h.said(twoJobs, at + 1, result);
  await h.said(twoJobs, at + 2, NOTICE, 'start');
  assert.deepEqual(await h.bot().count(), { ...ZERO, unanswered: 1, unknown: 3 });
  await h.said(twoJobs, at + 3, result);
  for (const [text, when] of [[result, at + 5], [result, at + 1], ['네, 지금은 모두 정상이에요.', at + 5], ['지금은 답하지 못했어요. 모델을 쓰는 중에 오류가 났어요.', at + 5], [' ', at + 5]] as const) {
    const word = await h.word(at);
    await h.said(word, at, NOTICE, 'start');
    await h.said(word, at + 3, text);
    if (text !== ' ') await insertCancel(h.db, { inputJobId: word, messageId: String(when) + text.length }, when);
  }
  // 답이 나간 뒤에 거둔 둘은 답함, 먼저 거뒀거나 실패 안내만 나간 둘은 취소, 공백은 답 없음이다.
  assert.deepEqual(await h.bot().count(), { ...ZERO, answered: 3, cancelled: 2, unanswered: 2, unknown: 2 });
});

test('지표의 갈래: 숫자 하나를 기억하겠다는 글은 글 전체가 그 한 문장일 때만 답이다', () => {
  const answers = ['숫자 1234를 기억하겠습니다', '숫자 1234, 기억할게요', '숫자 1234를 기억하겠습니다.', '네, 숫자 1234를 기억할게요!', '알겠습니다. 숫자 1234, 기억하겠습니다.', '네, 알겠습니다. 번호 7은 기억할게요.', '숫자 1234로 기억하겠습니다.', '숫자 1234 기억할게요.'];
  const unsure = ['로그 3개를 읽고 기억하겠습니다', '10분 뒤에 기억할게요', '숫자 3개를 읽고 기억하겠습니다.', '숫자 3개를 찾아 기억할게요.', '숫자 1234를 확인하고 기억하겠습니다.', '숫자 1234, 확인하고 기억할게요.',
    '숫자 10분 뒤에 기억할게요.', '숫자 1234를 찾는 대로 기억하겠습니다.', '숫자 1234를 받는 즉시 기억할게요.', '로그의 숫자 1234, 기억할게요.', '로그를 읽고 숫자 1234, 기억할게요.', '숫자 1234, 5678, 기억할게요.', '숫자 1234와 5678 기억할게요.',
    '숫자 1234, 기억할게요. 결과를 가져오겠습니다.', '조사하겠습니다. 숫자 1234, 기억할게요.', '조사하겠습니다.숫자 1234, 기억할게요.', '숫자 1234, 기억할게요, 먼저 로그를 읽어요.', '숫자 1234, 기억하겠습니다만 먼저 로그를 읽어요.', '숫자 1234, 기억할게요?', '숫자 3.5, 기억할게요.',
    '파드 3, 기억할게요.', '1234, 기억할게요.'];
  assert.deepEqual([...answers, ...unsure].map(text => [text, wordKind(text)]), [...answers.map(text => [text, 'answer']), ...unsure.map(text => [text, 'unsure'])]);
});

test('확실한 답이 없고 시작 글일 수 있는 글만 나간 말은 모름이고, 공백만 나간 말은 답 없음이다', async () => {
  const h = await setup();
  const at = MIDNIGHT - HOUR;
  await h.posted(await h.word(at), at, 'unsure');
  await h.posted(await h.word(at), at, 'blank');
  const followed = await h.word(at);
  await h.posted(followed, at, 'unsure');
  await h.posted(followed, at + 1, 'answer');
  assert.deepEqual(await h.bot().count(), { ...ZERO, answered: 1, unanswered: 1, unknown: 1 });
});

test('거절로 닫힌 뒤 쪽을 모두 찾은 답은 나간 답이다. 일부만 찾았으면 아니고, 취소와 겹치면 어느 쪽이 먼저인지 모른다', async () => {
  const h = await setup();
  const at = MIDNIGHT - HOUR;
  await h.foundLate(await h.word(at), at, 2);
  assert.deepEqual(await h.bot().count(), { ...ZERO, answered: 1 });
  await h.foundLate(await h.word(at), at, 1);
  await h.foundLate(await h.word(at), at, 2, 'start');
  for (const when of [at - 1, at + 1]) {
    const word = await h.word(at - 2);
    await h.foundLate(word, at, 2);
    await insertCancel(h.db, { inputJobId: word, messageId: String(when) }, when);
  }
  assert.deepEqual(await h.bot().count(), { ...ZERO, answered: 1, unanswered: 2, unknown: 2 });
});

test('글 ID를 받았지만 확정하지 못한 안내도 안내다. 막혔거나 나갔는지 모르는 안내는 아니다', async () => {
  const h = await setup();
  const at = MIDNIGHT - HOUR;
  await h.notice(await h.word(at), 'unknown', '9001');
  await h.notice(await h.word(at), 'unknown', null);
  await h.notice(await h.word(at), 'blocked', null);
  assert.deepEqual(await h.bot().count(), { ...ZERO, notice: 1, unanswered: 2 });
});

test('세기가 실패해도 지난 갈래를 지우고, 지우기만 실패하면 센 값을 낸다', async () => {
  const h = await setup();
  await h.posted(await h.word(MIDNIGHT - HOUR), MIDNIGHT - HOUR, 'answer');
  await h.posted(await h.word(MIDNIGHT - 2 * DAY), MIDNIGHT - 2 * DAY, 'answer');
  const kinds = async () => (await h.db.query("SELECT 1 FROM controls WHERE key LIKE 'front-reply-kind:%'")).rows.length;
  const failing = (head: string) => h.bot({ query: (sql, params) => sql.trimStart().startsWith(head) ? Promise.reject(new Error('fixture_broken')) : h.db.query(sql, params) });
  const cleanup = failing('DELETE');
  assert.deepEqual([await cleanup.count(), await kinds()], [{ ...ZERO, answered: 1 }, 2]);
  assert.deepEqual(cleanup.logs, [['front_word_kinds_cleanup_failed', { error: 'Error', reason: 'fixture_broken' }]]);
  const read = failing('SELECT');
  await read.words.step();
  assert.deepEqual([read.words.metrics(), await kinds()], ['', 1]);
  assert.deepEqual(read.logs, [['front_words_failed', { error: 'Error', reason: 'fixture_broken' }]]);
});

test('갈래는 한 번에 하나씩만 쓰고, 밀리면 버리며, 실패한 뒤에도 다음 것을 쓴다', async () => {
  const pending: { params: unknown[]; end: (error?: Error) => void }[] = [];
  const logs: [string, unknown][] = [];
  const notes = new WordKindNotes({ now: () => 1, log: (event, detail) => { logs.push([event, detail]); },
    db: { query: (_sql, params) => new Promise((resolve, reject) => { pending.push({ params: params!, end: error => error ? reject(error) : resolve({ rows: [] }) }); }) } });
  const turn = () => new Promise(resolve => setImmediate(resolve));
  for (let i = 0; i < WORD_NOTES_MAX + 2; i++) notes.note(`job-${i}`, '네, 정상이에요.');
  await turn();
  assert.equal(pending.length, 1);
  assert.deepEqual(logs, [8, 9].map(i => ['front_reply_kind_dropped', { job: `job-${i}`, reason: 'backlog' }]));
  pending[0]!.end(new Error('fixture_broken'));
  await turn();
  assert.deepEqual([pending.length, logs.length, logs[2]], [2, 3, ['front_reply_kind_dropped', { job: 'job-0', error: 'Error', reason: 'fixture_broken' }]]);
  for (let i = 1; i < WORD_NOTES_MAX; i++) { pending[i]!.end(); await turn(); }
  notes.note('job-last', ' ');
  await turn();
  assert.deepEqual([pending.length, pending.at(-1)!.params], [WORD_NOTES_MAX + 1, ['front-reply-kind:job-last', '{"kind":"blank","at":1}']]);
});
