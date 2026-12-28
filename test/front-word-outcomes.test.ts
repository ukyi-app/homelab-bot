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
    async posted(inputJobId: string, at: number, kind: string | null): Promise<string> {
      const jobId = randomUUID();
      await db.query('INSERT INTO front_output_jobs(job_id,action,request_digest,input_job_id,candidate_digest,purpose,stop_generation,execution_generation,received_at,'
        + "deadline_at,next_attempt_at,state,outcome,settled_at) VALUES ($1,'reply_candidate',$2,$3,$2,'answer',0,1,$4,$5,$4,'confirmed','posted',$4)", [jobId, 'b'.repeat(64), inputJobId, at, at + 168 * HOUR]);
      if (kind) await db.query('INSERT INTO controls(key, value) VALUES ($1, $2::jsonb)', [`front-reply-kind:${jobId}`, JSON.stringify({ kind, at })]);
      return jobId;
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

test('답도 안내도 없는 말과 모르는 말은 프로세스마다 한 번, 작업 ID만 기록한다', async () => {
  const h = await setup();
  const lost = await h.word(MIDNIGHT - HOUR);
  const unclear = await h.word(MIDNIGHT - HOUR + 1);
  await h.posted(unclear, MIDNIGHT - HOUR + 1, 'unsure');
  await h.posted(await h.word(MIDNIGHT - HOUR), MIDNIGHT - HOUR, 'answer');
  const bot = h.bot();
  for (let i = 0; i < 3; i++) { await bot.count(); h.clock.at += 300_000; }
  const sorted = (logs: [string, unknown][]) => logs.toSorted(([a], [b]) => a < b ? -1 : 1);
  assert.deepEqual(sorted(bot.logs), [['front_word_unanswered', { job: lost }], ['front_word_unknown', { job: unclear }]]);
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

test('지표의 갈래: 그 자리에서 끝나는 다짐과 끝낸 일은 답이고, 결과를 가져올 일이 함께 있으면 모름이다', () => {
  const answers = [
    '알겠습니다. 오늘의 번호는 5317로 기억하겠습니다.',
    '알겠습니다.', '기억하겠습니다.', '그렇게 하겠습니다.', '참고하겠습니다.', '앞으로 짧게 답하겠습니다.', '적어 두겠습니다.',
    '기억할게요.', '그렇게 할게요.', '참고할게요.', '앞으로는 짧게 답할게요.', '적어 둘게요.', '기억해 둘게요.',
    '조사를 마쳤습니다.', '점검했어요.', '분석이 모두 끝났어요.', '조사해 봤는데 재시작은 5분쯤 걸렸어요.', '진단해 보니 메모리 부족이었어요.',
    // 띄어쓰기
    '기억 하겠습니다', '그렇게하겠습니다', '적어둘게요', '앞으로 짧게 답 하겠습니다', '조사를마쳤습니다', '점검 했어요',
    // 여러 문장
    '확인했습니다. 말씀하신 번호를 기억하겠습니다.', '점검했어요. 파드 셋이 모두 떠 있어요. 다음에도 그렇게 할게요.', '네.\n알려 주신 대로 오후 3시로 기억할게요.\n참고하겠습니다.',
    '확인했습니다. 찾아보니 메모리 부족이었어요.', '점검했어요. 원인은 아직 모르겠어요.',
    '네, 앞으로 짧게 답하겠습니다.', '알겠습니다. 앞으로는 짧게 답할게요!', '짧게 답하겠습니다.', '조사해 봤습니다.\n진단해 보니 지금은 정상이에요.',
    '네, 그렇게 하겠습니다.', '앞으로는 그렇게 하겠습니다.', '점검해 보니 문제는 없어요.',
    // 긴 글은 시작 알림이 아니다.
    `조사하겠습니다. ${'가'.repeat(400)}`,
  ];
  const unsure = [
    '조사하겠습니다.', '확인해 보겠습니다.', '확인하겠습니다.', '살펴볼게요.', '알아보고 말씀드리겠습니다.', '끝나면 알려 드리겠습니다.', '잠시만 기다려 주세요.',
    // 무엇을 하는지 목록에 없는 앞일도 모름이다.
    '로그를 볼게요.', '설정을 고치겠습니다. 바로 처리하겠습니다.', '원인을 보고하겠습니다.', '조사를 부탁했어요.',
    '확인해보겠습니다', '살펴 볼게요', '알아 보고 말씀 드리겠습니다', '조사 하겠습니다',
    // 다짐이나 끝낸 일과 섞인 글
    '기억하겠습니다. 이제 조사하겠습니다.', '알겠습니다. 확인해 보겠습니다. 참고하겠습니다.', '점검했어요. 결과는 정리해서 알려 드릴게요.', '확인했습니다. 원인을 조사할게요.',
    '그렇게 할게요. 잠시만 기다려 주세요.',
    '기억하겠습니다. 결과를 가져오겠습니다.', '점검했어요. 결과를 가져오겠습니다.', '점검했어요. 이어서 로그를 봅니다.', '그렇게 할게요. 지금 로그를 찾고있어요.',
    // 다짐의 말끝이지만 먼저 할 일이 있다.
    '확인하고 그렇게 하겠습니다.', '로그를 보고 짧게 답하겠습니다.', '배포한 뒤 그렇게 할게요.', '준비되면 짧게 답할게요.', '확인하고 적어 두겠습니다.',
    '원인을 찾는 대로 답하겠습니다.', '앞으로 10분 안에 답하겠습니다.', '앞으로 조사하고 짧게 답하겠습니다.',
    '원인을 찾는 대로 짧게 답하겠습니다.', '지금 로그를 읽고 짧게 답할게요.', '네, 로그를 읽고 짧게 답하겠습니다.', '짧게 로그를 읽고 답할게요.', '내일 앞으로의 계획을 짧게 답하겠습니다.',
    '로그를 읽고 그렇게 하겠습니다.', '원인을 찾는 대로 기억하겠습니다.', '결과가 나오면 적어 두겠습니다.', '로그를 읽은 다음 그렇게 할게요.', '로그를 읽어서 참고할게요.', '로그를 보고 짧게 답할게.',
    '결과를 받는 즉시 그렇게 할게요.', '10분 안에 그렇게 하겠습니다.', '결과가나오면기억하겠습니다.',
    // 다짐이 말의 끝이 아니다.
    '그렇게 하겠습니다만 먼저 로그를 읽어요.', '그렇게 하겠다는 답을 받아 달라고 부탁했어요.', '기억할게요, 먼저 로그를 읽어요.',
    // 끝났는지 묻거나 끝난 때를 말할 뿐, 끝냈다는 말이 아니다.
    '점검이 끝났는지 확인해 달라고 부탁했어요.', '누가 조사했는지 물어봤어요.', '분석을 마쳤는지 물어봤어요.', '점검이 끝났으면 알려 달라고 했어요.', '점검했다면 결과를 달라고 부탁했어요.',
    '진단이 끝났을 때 알려 달라고 했어요.', '점검이 끝났다고 하면 결과를 옮겨요.', '점검이 끝났어요?', '조사했던 방식으로 다시 돌립니다.', '"점검했어요."라고 알려 달라고 부탁했어요.',
    '조사해 봤는데 시간이 더 필요해요.', '조사해 봤는데 로그를 더 읽어요.', '진단해 보니 로그를 더 읽어야 해요.', '확인했는데 결과를 가져오겠습니다.',
  ];
  // 반응도 시작 글로 보는 꼴이다. 다짐이나 끝낸 일이 함께 있어도 답이 아니다.
  const starts = ['진단을 맡길게요.', '조사를 마쳤습니다. 이어서 진단을 맡길게요.', '그렇게 하겠습니다. 조사를 시작할게요.'];
  assert.deepEqual([...answers, ...unsure, ...starts].map(text => [text, wordKind(text)]),
    [...answers.map(text => [text, 'answer']), ...unsure.map(text => [text, 'unsure']), ...starts.map(text => [text, 'start'])]);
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
