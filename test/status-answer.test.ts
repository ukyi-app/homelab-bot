import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { Denied } from '../src/contracts.js';
import type { EventInput, Scope } from '../src/contracts.js';
import { DiscordProtocol } from '../src/discord-protocol.js';
import { FrontIntake } from '../src/front-intake.js';
import { recordForget } from '../src/front-forgets.js';
import { PASSED_OVER_AFTER_MS, INPUT_RETENTION_MS, insertCancel, insertInput, settleJob } from '../src/front-input-jobs.js';
import { FOLLOW_UP_MS } from '../src/front-reactions.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import type { DeskIntake, FrontRawPort } from '../src/front-olive-desk.js';
import { PLAIN_LOOKUPS, plainLookup } from '../src/plain-lookup.js';
import { Store } from '../src/store.js';
import { fixture, localDatabase, thread } from './helpers.js';

// "지금 뭐 하고 있어?": 모델과 올리브 없이 현관의 입력 기록만으로 하는 답.
const BOT = '900000000000000001';
const OWNER = 'fixture-owner';
const chat: Scope = { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-chat', parent: null };
const other: Scope = { kind: 'channel', guild: 'fixture-guild', channel: 'fixture-notifications', parent: null };
// 2026-12-26 21:30 KST.
const START = Date.UTC(2026, 11, 26, 12, 30);
const HOUR = 3_600_000;
const NONE = '제 기록으로는 지금 답을 기다리는 부탁이 없어요. 이미 답한 부탁을 올리브가 이어서 하고 있는지는 여기서 알 수 없어요.';
const ONE = '제 기록으로는 답을 기다리거나 답을 보내는 중인 부탁이 1개 있어요. 12월 26일 21:30에 들어왔어요.';
const ALERT = '경보가 와서 맡긴 진단 가운데 답을 기다리거나 답을 보내는 중인 것이 1개 있어요.';
let ids = 7000;
const say = (text: string, options: Partial<EventInput> = {}): EventInput =>
  ({ id: String(ids++), actor: OWNER, scope: chat, kind: 'message', text: `<@${BOT}> ${text}`, mention: true, botUser: BOT, ...options });

const opened: PGlite[] = [];
// PGlite 하나가 수백 MB를 잡아 시험마다 닫는다. 입력 표는 비우기를 거절해 시험마다 새 DB를 쓴다.
afterEach(async () => { for (const pg of opened.splice(0)) await pg.close(); });
async function setup() {
  const { db, pg } = await localDatabase();
  opened.push(pg);
  const f = await fixture(db, { start: START });
  const desk = { state: 'open' as DeskIntake, submits: [] as string[] };
  const logs: string[] = [];
  const port = { intake: () => desk.state, cancel: async () => 'none' as const,
    submit: async (message: { request: string }) => { desk.submits.push(message.request); return desk.state === 'open' ? 'accepted' as const : 'unavailable' as const; } };
  const build = (store: Store = f.store, olive: typeof port | undefined = port) => new FrontIntake(store, f.gate, f.reader, undefined, event => { logs.push(event); }, olive);
  const front = build();
  const contentOf = async (id: string) => (await db.query<{ content: string }>("SELECT payload->>'content' AS content FROM outbox WHERE idempotency_key = $1", [`front:${id}`])).rows[0]?.content;
  const ask = async (intake = front, options: Partial<EventInput> = {}, text = '지금 뭐 하고 있어?') => {
    const message = say(text, options);
    assert.deepEqual(await intake.receive(message), { outcome: 'lookup', view: 'status', request: text, quoted: [] });
    return contentOf(message.id);
  };
  // 입력 한 행. outcome을 주면 감독이 그렇게 확정한 것이다.
  const input = async (options: { outcome?: 'queued' | 'refused' | 'lapsed'; actor?: string; scope?: Scope; source?: 'admin' | 'alert'; at?: number; receivedAt?: number; settledAt?: number } = {}) => {
    const jobId = randomUUID();
    const at = options.at ?? f.now();
    assert.equal(await insertInput(db, { messageId: String(ids++), scope: options.scope ?? chat, actorId: options.actor ?? OWNER, sourceRef: `front-raw/${randomUUID()}`,
      sourceDigest: 'a'.repeat(64), receivedAt: options.receivedAt ?? at, stopGeneration: 0, source: options.source }, at, jobId), true);
    if (options.outcome) assert.equal(await settleJob(db, 'front_input_jobs', jobId, options.outcome, options.settledAt ?? at), true);
    return jobId;
  };
  const answer = async (inputJobId: string, outcome: 'open' | 'posted' | 'refused', purpose: 'answer' | 'start' = 'answer', at = f.now()) => {
    const open = outcome === 'open';
    await db.query('INSERT INTO front_output_jobs(job_id,action,request_digest,input_job_id,candidate_digest,purpose,stop_generation,execution_generation,received_at,'
      + "deadline_at,next_attempt_at,state,outcome,settled_at) VALUES ($1,'reply_candidate',$2,$3,$2,$4,0,1,$5,$6,$5,$7,$8,$9)",
    [randomUUID(), 'b'.repeat(64), inputJobId, purpose, at, at + INPUT_RETENTION_MS, open ? 'open' : 'confirmed', open ? null : outcome, open ? null : at]);
  };
  const stop = (phase: string) => db.query('INSERT INTO front_stop_ledger(generation,phase,actor,recorded_at) VALUES (1,$1,$2,$3)', [phase, 'cli', f.now()]);
  return { db, f, desk, logs, front, build, ask, input, answer, stop, contentOf };
}

const ASKS = ['지금 뭐 하고 있어?', '뭐 하고 있어?', '뭐하고있어', '뭐 해?', '뭐해?', '뭐 해요?', '뭐 하니?', '지금 뭐 해?', '올리브 뭐 해?', '올리브야 뭐 해?', '올리브는 지금 뭐 하고 있어?',
  '올리브, 지금 뭐 하고 있어?', '너 뭐 하고 있어?', '너는 지금 뭐 하고 있니?', '넌 뭐 해?', '지금 뭘 하고 있어요?', '뭐 하는 중이야?', '지금 뭐 하는 중?',
  '진행 중인 거 있어?', '진행중인 거 있어?', '지금 진행 중인 일 있어?', '진행 중인 작업 있어요?', '진행 중인 부탁 있나요?', '지금 뭐 하고 있어...'];
const PASSES = ['배포 지금 뭐 하고 있어?', 'adguard 뭐 해?', '봇 배포 뭐 하고 있어?', '지금 뭐 하고 있어? 배포도 봐 줘', '뭐 해? 로그 좀 봐 줘', '배포 봐 줘. 지금 뭐 하고 있어?',
  '지금 뭐 하고 있어?\n그리고 로그 봐 줘', '뭐 해 줘', '뭐 해야 해?', '지금 뭐 하면 돼?', '어제 뭐 했어?', '아까 뭐 하고 있었어?', '왜 뭐 하고 있어?', '진행 중인 작업 알려 줘',
  '진행 중인 배포 있어?', '진행 중인 PR 있어?', '진행 중인 거 멈춰 줘', '진행 중인 거 있으면 알려 줘', '지금 하는 일 있어?', '뭐 하고 있는지 자세히 알려 줘', '그거 지금 뭐 하고 있어?',
  '살아 있어? 뭐 해?', '올리브 살아 있어? 지금 뭐 하고 있어?', '진행 상황 알려 줘', '뭐'];

test('알아듣는 말은 접수가 열려 있어도 올리브에 넘기지 않고 바로 답하고, 알아듣지 않는 말은 글 그대로 올리브에 넘긴다', async () => {
  const h = await setup();
  for (const text of ASKS) assert.equal(await h.ask(h.front, {}, text), NONE, text);
  assert.deepEqual(h.desk.submits, []);
  for (const text of PASSES) assert.equal((await h.front.receive(say(text))).outcome, 'submitted', text);
  assert.deepEqual(h.desk.submits, PASSES);
});

test('한 말은 표의 한 줄에만 맞고, 연결을 묻는 말은 살아 있는지로 간다', () => {
  for (const text of [...ASKS, '살아 있어?', '올리브 지금 살아 있어?', '올리브 배포 상태']) {
    const plain = text.replace(/[?.]+$/, '').toLowerCase();
    assert.equal(PLAIN_LOOKUPS.filter(row => row.pattern.test(plain)).length, 1, text);
  }
  assert.equal(plainLookup('올리브 지금 살아 있어?')?.view, 'alive');
});

// Discord가 보내는 프레임 그대로 넣는다. 답장인지는 프레임에만 있어서 EventInput을 지어 넣으면 가르는 자리를 지나지 않는다.
const frames = () => {
  const text = `<@${BOT}> 지금 뭐 하고 있어?`;
  const base = { type: 0, channel_id: chat.channel, guild_id: chat.guild, author: { id: OWNER }, content: text, mentions: [{ id: BOT }] };
  const reply = { ...base, type: 19, message_reference: { type: 0, message_id: '6001' } };
  const to = (author: string) => ({ ...reply, referenced_message: { id: '6001', author: { id: author } } });
  return {
    plain: { '그냥 말': base },
    pointing: {
      '올리브 글의 답장': to(BOT), '다른 사람 글의 답장': to('fixture-someone'), '자기 글의 답장': to(OWNER),
      '지워진 글의 답장': { ...reply, referenced_message: null }, '참조 글이 빠진 답장': reply,
      '알림만 온 답장': { ...reply, content: '지금 뭐 하고 있어?' },
      '맡은 스레드에서 부르지 않고 단 답장': { ...to('fixture-someone'), channel_id: thread.channel, content: '지금 뭐 하고 있어?', mentions: [] },
      '인용이 붙은 말': { ...base, content: `> 배포 로그\n${text}` },
    },
  };
};
const channels = { request: async (_: string, path: string) => path.endsWith(thread.channel)
  ? { id: thread.channel, type: 11, guild_id: thread.guild, parent_id: thread.parent } : { id: chat.channel, type: 0, guild_id: chat.guild } };

test('다른 글을 가리키는 물음(누구의 글에든 단 답장, 인용이 붙은 글)은 올리브에 넘기고, 그냥 말에만 바로 답한다', async () => {
  const h = await setup();
  await h.f.store.save({ id: '6900', actor: OWNER, scope: thread, kind: 'message', text: '앞선 부탁', mention: true }, h.f.policy.revision, true);
  await h.db.query('UPDATE conversations SET active=true');
  const protocol = new DiscordProtocol(channels, BOT, h.f.now);
  const receive = async (frame: object) => {
    let outcome = '';
    await protocol.gateway('MESSAGE_CREATE', { id: String(ids++), ...frame }, { receive: async input => { outcome = (await h.front.receive(input)).outcome; } });
    return outcome;
  };
  const { plain, pointing } = frames();
  for (const [name, frame] of Object.entries(plain)) assert.equal(await receive(frame), 'lookup', name);
  assert.deepEqual(h.desk.submits, []);
  for (const [name, frame] of Object.entries(pointing)) assert.equal(await receive(frame), 'submitted', name);
  assert.deepEqual(h.desk.submits, Object.keys(pointing).map(() => '지금 뭐 하고 있어?'));
});

test('답장이라는 표시는 이 물음과 취소만 가른다: 취소에는 답장이라는 것만 더 실리고, 관리 요청·다른 조회·보통 말은 답장이어도 결과, 넘긴 것, 답 글이 같다', async () => {
  const seen = [];
  for (const reply of [{}, { reply: true as const }]) {
    const h = await setup();
    const calls: unknown[] = [];
    const port = { intake: () => 'open' as const, cancel: async (message: unknown) => { calls.push(message); return 'recorded' as const; },
      submit: async (message: unknown) => { calls.push(message); return 'accepted' as const; } };
    const front = new FrontIntake(h.f.store, h.f.gate, h.f.reader, undefined, () => {}, port);
    const outcomes = [];
    let id = 100;
    for (const text of ['취소', '아니', '비상 정지 풀어', '살아 있어?', '배포 봐 줘', '배포 봐 줘\n> 옮긴 줄']) outcomes.push(await front.receive(say(text, { id: String(id++), ...reply })));
    const rows = (await h.db.query('SELECT idempotency_key, payload::text AS payload FROM outbox ORDER BY idempotency_key')).rows;
    assert.deepEqual(outcomes.map(o => o.outcome), ['cancel', 'cancel', 'admin_refused', 'lookup', 'submitted', 'submitted']);
    assert.equal(rows.length, 4);
    seen.push({ outcomes, calls, rows });
  }
  const [plain, replied] = seen;
  assert.deepEqual(plain!.calls.map(call => 'reply' in (call as object)), [false, false, false, false]);
  assert.deepEqual(replied, { ...plain, calls: plain!.calls.map((call, at) => at < 2 ? { ...call as object, reply: { to: null } } : call) });
});

test('기록의 상태마다의 글: 확인 전, 맡김, 답 도착, 끝남', async () => {
  const cases: [string, (h: Awaited<ReturnType<typeof setup>>) => Promise<unknown>, string][] = [
    ['없음', async () => {}, NONE],
    ['감독이 받았는지 모름', h => h.input(), `${ONE} 이 부탁은 올리브가 받았는지 아직 확인되지 않았어요.`],
    ['맡김', h => h.input({ outcome: 'queued' }), ONE],
    ['답이 와서 보내는 중', async h => h.answer(await h.input({ outcome: 'queued' }), 'open'), `${ONE} 이 부탁은 답이 도착했고 보내는 일이 아직 끝나지 않았어요.`],
    // 접수 확정을 놓친 채 답이 먼저 오면 올리브가 받은 것은 분명하다.
    ['확정 전에 답이 옴', async h => h.answer(await h.input(), 'open'), `${ONE} 이 부탁은 답이 도착했고 보내는 일이 아직 끝나지 않았어요.`],
    ['시작 글만 거절됨', async h => h.answer(await h.input({ outcome: 'queued' }), 'refused', 'start'), ONE],
    ['시작 글을 보내는 중', async h => h.answer(await h.input({ outcome: 'queued' }), 'open', 'start'), ONE],
    ['시작 글이 나감', async h => h.answer(await h.input({ outcome: 'queued' }), 'posted', 'start'), ONE],
    // 접수 표시(front-reactions.ts)가 👀를 거두는 때와 같다.
    ['시작 글이 나가고 두 시간 직전', async h => { await h.answer(await h.input({ outcome: 'queued' }), 'posted', 'start'); h.f.advance(FOLLOW_UP_MS - 1); }, ONE],
    ['시작 글이 나가고 두 시간', async h => { await h.answer(await h.input({ outcome: 'queued' }), 'posted', 'start'); h.f.advance(FOLLOW_UP_MS); }, NONE],
    ['시작 글 뒤 답이 도착', async h => { const id = await h.input({ outcome: 'queued' }); await h.answer(id, 'posted', 'start'); await h.answer(id, 'open'); }, `${ONE} ${ARRIVED}`],
    ['시작 글 뒤 답이 나감', async h => { const id = await h.input({ outcome: 'queued' }); await h.answer(id, 'posted', 'start'); await h.answer(id, 'posted'); }, NONE],
    ['확정 전에 시작 글이 옴', async h => h.answer(await h.input(), 'open', 'start'), ONE],
    ['경보 진단의 시작 글이 나감', async h => h.answer(await h.input({ outcome: 'queued', source: 'alert' }), 'posted', 'start'), `${NONE} ${ALERT}`],
    ['답이 나감', async h => h.answer(await h.input({ outcome: 'queued' }), 'posted'), NONE],
    ['답을 보내지 못하고 끝남', async h => h.answer(await h.input({ outcome: 'queued' }), 'refused'), NONE],
    ['첫 답 뒤 둘째 답이 도착', async h => { const id = await h.input({ outcome: 'queued' }); await h.answer(id, 'posted'); await h.answer(id, 'open'); },
      `${ONE} 이 부탁은 답이 도착했고 보내는 일이 아직 끝나지 않았어요.`],
    ['감독이 거절', h => h.input({ outcome: 'refused' }), NONE],
    ['보내지 못하고 끝남', h => h.input({ outcome: 'lapsed' }), NONE],
    ['취소를 적음', async h => insertCancel(h.db, { inputJobId: await h.input({ outcome: 'queued' }), messageId: String(ids++) }, h.f.now()), NONE],
    ['잊음', async h => recordForget(h.db, { inputJobId: await h.input({ outcome: 'queued' }), requestMessageId: String(ids++) }, h.f.now()), NONE],
    ['만료 직전', async h => { await h.input({ outcome: 'queued' }); h.f.advance(INPUT_RETENTION_MS - 1); }, ONE],
    ['만료', async h => { await h.input({ outcome: 'queued' }); h.f.advance(INPUT_RETENTION_MS); }, NONE],
    ['경보 진단만', h => h.input({ outcome: 'queued', source: 'alert' }), `${NONE} ${ALERT}`],
    ['경보 진단의 첫 답 뒤 둘째 답이 도착', async h => { const id = await h.input({ outcome: 'queued', source: 'alert' }); await h.answer(id, 'posted'); await h.answer(id, 'open'); }, `${NONE} ${ALERT}`],
  ];
  for (const [name, arrange, text] of cases) {
    const h = await setup();
    await arrange(h);
    assert.equal(await h.ask(), text, name);
    for (const pg of opened.splice(0)) await pg.close();
  }
});

test('여럿이면 수와 가장 오래된 때를 말하고, 그때는 앞말에 맞춰 당겨진 때가 아니라 실제로 받은 때다', async () => {
  const h = await setup();
  await h.input({ outcome: 'queued', at: START - 2 * HOUR, receivedAt: START - 50 * HOUR });
  await h.input({ outcome: 'queued', at: START - HOUR });
  await h.input();
  await h.answer(await h.input({ outcome: 'queued' }), 'open');
  assert.equal(await h.ask(), '제 기록으로는 답을 기다리거나 답을 보내는 중인 부탁이 4개 있어요. 가장 오래된 것은 12월 26일 19:30에 들어왔어요.'
    + ' 그중 1개는 올리브가 받았는지 아직 확인되지 않았어요. 그중 1개는 답이 도착했고 보내는 일이 아직 끝나지 않았어요.');
});

const passedText = (at: string, n = 1) => `답하지 못하고 다음 부탁으로 넘어간 부탁이 ${n}개 있어요. ${at}에 들어왔어요.`;
const AGAIN = '맡긴 일이 따로 돌고 있는지는 여기서 알 수 없어요. 아직 답이 필요하면 다시 물어봐 주세요.';
const PASSED = `제 기록으로는 ${passedText('12월 26일 21:30')} ${AGAIN}`;
const ARRIVED = '이 부탁은 답이 도착했고 보내는 일이 아직 끝나지 않았어요.';

test('뒤의 부탁들에 답이 나간 뒤에도 답이 없는 앞의 부탁은 기다리는 것과 섞지 않고 다음 부탁으로 넘어갔다고 말한다', async () => {
  const h = await setup();
  // 부탁 23개에 답이 온 것이 21개(그 가운데 둘은 보내지 못함)이고, 답이 없는 둘은 첫째와 열다섯째다.
  for (let i = 0; i < 23; i++) {
    const at = START - (23 - i) * HOUR;
    const id = await h.input({ outcome: 'queued', at, settledAt: at + 1000 });
    if (i !== 0 && i !== 14) await h.answer(id, i === 5 || i === 9 ? 'refused' : 'posted', 'answer', at + 60_000);
  }
  const passed = '12월 25일 22:30부터 12월 26일 12:30 사이';
  assert.equal(await h.ask(), `제 기록으로는 ${passedText(passed, 2)} ${AGAIN}`);
  // 지금 진단이 도는 부탁과 답을 보내는 중인 부탁은 기다리는 쪽에 그대로 있고, 가장 오래된 때도 그 가운데서 고른다.
  await h.input({ outcome: 'queued' });
  await h.answer(await h.input({ outcome: 'queued' }), 'open');
  assert.equal(await h.ask(), '제 기록으로는 답을 기다리거나 답을 보내는 중인 부탁이 2개 있어요. 가장 오래된 것은 12월 26일 21:30에 들어왔어요.'
    + ` 그중 1개는 답이 도착했고 보내는 일이 아직 끝나지 않았어요. ${passedText(passed, 2)} ${AGAIN}`);
});

test('뒤의 답이 닿고 10분이 되는 때부터 앞의 부탁을 넘어갔다고 말하고, 그 뒤 앞의 답이 도착하면 그 말을 거둔다', async () => {
  const h = await setup();
  const first = await h.input({ outcome: 'queued', settledAt: START + 1000 });
  const later = await h.input({ outcome: 'queued', at: START + 60_000, settledAt: START + 61_000 });
  await h.answer(later, 'posted', 'answer', START + 120_000);
  h.f.advance(120_000 + 10 * 60_000 - 1);
  assert.equal(await h.ask(), ONE);
  h.f.advance(1);
  assert.equal(await h.ask(), PASSED);
  h.f.advance(1000);
  await h.answer(first, 'open');
  assert.equal(await h.ask(), `${ONE} ${ARRIVED}`);
  await h.db.query("UPDATE front_output_jobs SET state = 'confirmed', outcome = 'posted', settled_at = $2 WHERE input_job_id = $1", [first, h.f.now()]);
  assert.equal(await h.ask(), NONE);
});

test('넘어간 부탁은 받은 지 24시간이 되면 말하지 않고, 기다리는 부탁과 경보 진단의 수는 그대로다', async () => {
  const h = await setup();
  await h.input({ outcome: 'queued', settledAt: START + 1000 });
  await h.input({ outcome: 'queued', at: START + HOUR, settledAt: START + HOUR + 1000 });
  await h.answer(await h.input({ outcome: 'queued', at: START + 2 * HOUR }), 'posted', 'answer', START + 2 * HOUR);
  h.f.advance(24 * HOUR - 1);
  assert.equal(await h.ask(), `제 기록으로는 ${passedText('12월 26일 21:30부터 12월 26일 22:30 사이', 2)} ${AGAIN}`);
  h.f.advance(1);
  assert.equal(await h.ask(), `제 기록으로는 ${passedText('12월 26일 22:30')} ${AGAIN}`);
  h.f.advance(HOUR);
  assert.equal(await h.ask(), NONE);
  // 하루가 지났어도 넘어가지 않은 부탁과 경보 진단은 센다.
  await h.input({ outcome: 'queued', at: START + 3 * HOUR });
  await h.input({ outcome: 'queued', source: 'alert', at: START + HOUR });
  h.f.advance(24 * HOUR);
  assert.equal(await h.ask(), `제 기록으로는 답을 기다리거나 답을 보내는 중인 부탁이 1개 있어요. 12월 27일 00:30에 들어왔어요. ${ALERT}`);
});

test('넘어갔다고 말하는 것은 접수가 확정된 뒤에 온 다른 부탁의 답이 닿고 여유가 지났을 때뿐이다', async () => {
  type H = Awaited<ReturnType<typeof setup>>;
  // 앞의 부탁은 21:30에 받아 1초 뒤 접수가 확정됐고, 뒤의 부탁은 1분 뒤에 받았다.
  const first = (h: H, options: Parameters<H['input']>[0] = {}) => h.input({ outcome: 'queued', settledAt: START + 1000, ...options });
  const later = async (h: H, options: Parameters<H['input']>[0] = {}) => h.input({ outcome: 'queued', at: START + 60_000, ...options });
  const answered = async (h: H, id: string) => { await h.answer(id, 'posted', 'answer', START + 120_000); h.f.advance(120_000 + PASSED_OVER_AFTER_MS); };
  const TWO = '제 기록으로는 답을 기다리거나 답을 보내는 중인 부탁이 2개 있어요. 가장 오래된 것은 12월 26일 21:30에 들어왔어요.';
  const cases: [string, (h: H) => Promise<unknown>, string][] = [
    ['진단이 이틀째 돌고 뒤에 온 부탁이 없음', async h => { await first(h); h.f.advance(48 * HOUR); }, ONE],
    ['뒤의 부탁도 줄에서 기다림', async h => { await first(h); await later(h); h.f.advance(48 * HOUR); }, TWO],
    // 시작 글은 그 부탁의 답은 아니지만, 올리브가 앞의 부탁을 지나 그 부탁을 처리했다는 근거다.
    ['뒤의 부탁에 시작 글만 옴', async h => { await first(h); await h.answer(await later(h), 'refused', 'start', START + 120_000); h.f.advance(23 * HOUR); },
      `제 기록으로는 답을 기다리거나 답을 보내는 중인 부탁이 1개 있어요. 12월 26일 21:31에 들어왔어요. ${passedText('12월 26일 21:30')} ${AGAIN}`],
    ['앞의 부탁에 시작 글이 나가고 뒤의 부탁에 답이 옴', async h => { await h.answer(await first(h), 'posted', 'start', START + 30_000); await answered(h, await later(h)); }, ONE],
    // 접수 답을 놓쳐 다시 실은 부탁은 먼저 받았어도 감독의 줄에서는 뒤일 수 있다.
    ['접수가 뒤의 부탁을 받은 뒤에야 확정됨', async h => { await first(h, { settledAt: START + 90_000 }); await answered(h, await later(h)); }, ONE],
    ['접수가 뒤의 부탁보다 먼저 확정됐지만 뒤의 부탁을 받은 때보다는 늦음', async h => {
      await first(h, { settledAt: START + 60_000 }); await answered(h, await later(h, { settledAt: START + 100_000 })); }, ONE],
    ['접수가 확정되지 않음', async h => { await h.input(); await answered(h, await later(h)); }, `${ONE} 이 부탁은 올리브가 받았는지 아직 확인되지 않았어요.`],
    ['다른 사람의 뒤의 부탁에 답이 옴', async h => { await first(h); await answered(h, await later(h, { actor: 'fixture-other' })); }, PASSED],
    ['뒤에 맡긴 경보 진단에 답이 옴', async h => { await first(h); await answered(h, await later(h, { source: 'alert' })); }, PASSED],
    ['다른 대화에서 맡긴 것', async h => { await first(h, { scope: other }); await answered(h, await later(h)); },
      `제 기록으로는 ${passedText('12월 26일 21:30')} 이 부탁은 다른 대화에서 맡기신 거예요. ${AGAIN}`],
    ['취소를 적음', async h => { await insertCancel(h.db, { inputJobId: await first(h), messageId: String(ids++) }, h.f.now()); await answered(h, await later(h)); }, NONE],
    ['만료', async h => { await first(h); await answered(h, await later(h)); h.f.advance(INPUT_RETENTION_MS); }, NONE],
    ['경보 진단은 가르지 않음', async h => { await first(h, { source: 'alert' }); await answered(h, await later(h)); }, `${NONE} ${ALERT}`],
    ['경보 진단을 기다리는 동안 앞의 부탁이 넘어감', async h => { await first(h); await h.input({ outcome: 'queued', source: 'alert' }); await answered(h, await later(h)); },
      `제 기록으로는 ${ALERT} ${passedText('12월 26일 21:30')} ${AGAIN}`],
  ];
  for (const [name, arrange, text] of cases) {
    const h = await setup();
    await arrange(h);
    assert.equal(await h.ask(), text, name);
    for (const pg of opened.splice(0)) await pg.close();
  }
});

test('다른 사람의 부탁은 세지 않고, 같은 사람이 다른 대화에서 맡긴 것은 수로만 말하며, 채널 이름·ID는 싣지 않는다', async () => {
  const h = await setup();
  await h.input({ outcome: 'queued', actor: 'fixture-other', at: START - 5 * HOUR });
  await h.input({ outcome: 'queued', actor: 'fixture-other', source: 'alert' });
  assert.equal(await h.ask(), NONE);
  await h.input({ outcome: 'queued', scope: other });
  assert.equal(await h.ask(), `${ONE} 이 부탁은 다른 대화에서 맡기신 거예요.`);
  await h.input({ outcome: 'queued' });
  const text = (await h.ask())!;
  assert.equal(text, '제 기록으로는 답을 기다리거나 답을 보내는 중인 부탁이 2개 있어요. 가장 오래된 것은 12월 26일 21:30에 들어왔어요. 그중 1개는 다른 대화에서 맡기신 거예요.');
  assert.doesNotMatch(text, /fixture/);
});

test('진짜 접수대로 맡긴 부탁의 글은 상태 답에 되풀이되지 않고, 물음 자체는 부탁으로 세지 않는다', async () => {
  const h = await setup();
  const raw = { put: async (_: Buffer, at: number) => ({ ref: `front-raw/${randomUUID()}`, digest: 'a'.repeat(64), expiresAt: at + INPUT_RETENTION_MS }), forget: async () => true, read: async () => null,
    purgeExpired: async () => ({ purged: 0, overdue: 0, unreadable: 0, complete: true }), metrics: () => '', close: async () => {} } as unknown as FrontRawPort;
  const desk = new FrontOliveDesk(h.db, raw, h.f.now, () => {}, { setInterval: () => 1, clearInterval: () => {} });
  desk.attach({ agreed: () => true, kickInputs: () => {} });
  desk.start();
  for (let i = 0; i < 200 && !desk.ready(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  const front = new FrontIntake(h.f.store, h.f.gate, h.f.reader, undefined, () => {}, desk);
  assert.equal((await front.receive(say('비밀스러운 부탁 하나'))).outcome, 'submitted');
  await h.ask(front);
  const text = await h.ask(front);
  assert.equal(text, `${ONE} 이 부탁은 올리브가 받았는지 아직 확인되지 않았어요.`);
});

test('부탁을 받을 수 없는 상태에서도 답하고 그 까닭을 앞에 둔다. 다른 말은 정지 중에 지금처럼 고정 안내다', async () => {
  const h = await setup();
  await h.input({ outcome: 'queued' });
  h.desk.state = 'disconnected';
  assert.equal(await h.ask(), `글은 읽고 있지만 올리브와 연결이 준비되지 않아 지금은 부탁을 받을 수 없어요. ${ONE}`);
  h.desk.state = 'unprepared';
  assert.equal(await h.ask(), `올리브와 연결돼 있지만 부탁을 보관할 곳이 준비되지 않아 지금은 부탁을 받을 수 없어요. ${ONE}`);
  assert.equal(await h.ask(new FrontIntake(h.f.store, h.f.gate, h.f.reader, undefined, () => {})), `글은 읽고 있지만 올리브와 연결하는 기능이 꺼져 있어 부탁을 받을 수 없어요. ${ONE}`);
  // 정지는 연결 상태보다 먼저 말한다.
  await h.stop('stop_prepared');
  const stopped = `올리브가 정지 중이라 지금은 부탁을 받을 수 없어요. ${ONE}`;
  assert.equal(await h.ask(), stopped);
  h.desk.state = 'open';
  assert.equal(await h.ask(), stopped);
  for (const message of [say('배포 봐 줘'), say('살아 있어?'), say('지금 뭐 하고 있어?', { reply: true })]) {
    assert.deepEqual([(await h.front.receive(message)).outcome, await h.contentOf(message.id)], ['intake_closed', '올리브가 정지 중이라 지금은 부탁을 받을 수 없어요.']);
  }
  assert.deepEqual(h.desk.submits, []);
});

test('읽지 못함: 정지 원장이면 정지라고 하지 않고, 입력 기록이면 "없다"고 하지 않는다', async () => {
  const h = await setup();
  await h.input({ outcome: 'queued' });
  const failing = (table: string) => h.build(new Store({ query: async (sql: string, params?: unknown[]) => {
    if (sql.includes(table)) throw new Error('statement timeout');
    return h.db.query(sql, params);
  }, transaction: h.db.transaction } as typeof h.db, h.f.now));
  assert.equal(await h.ask(failing('front_stop_ledger')), `지금은 부탁을 받을 수 없어요. ${ONE}`);
  assert.deepEqual(h.logs, ['stop_ledger_unreadable']);
  assert.equal(await h.ask(failing('FROM front_input_jobs')), '지금은 기록을 읽지 못했어요. 잠시 뒤에 다시 물어봐 주세요.');
  assert.deepEqual(h.logs, ['stop_ledger_unreadable', 'front_status_unreadable']);
});

test('권한: 말 입구 검사를 지나지 못한 물음에는 답이 없고, 부르지 않은 글은 무시한다', async () => {
  const h = await setup();
  await assert.rejects(h.front.receive(say('지금 뭐 하고 있어?', { actor: 'fixture-intruder' })), Denied);
  await assert.rejects(h.front.receive(say('지금 뭐 하고 있어?', { scope: { ...chat, channel: 'fixture-elsewhere' } })), Denied);
  assert.deepEqual(await h.front.receive(say('', { text: '지금 뭐 하고 있어?', mention: false })), { outcome: 'ignored' });
  assert.equal((await h.db.query('SELECT 1 FROM outbox')).rows.length, 0);
});

test('답은 공개 검사를 지나 물은 글의 답장으로 실제로 나가고, 같은 물음이 다시 와도 하나다', async () => {
  const h = await setup();
  await h.input({ outcome: 'queued' });
  const message = say('지금 뭐 하고 있어?');
  await h.front.receive(message);
  await h.front.receive(message);
  assert.equal(await h.f.publisher.deliver(), true);
  assert.equal(await h.f.publisher.deliver(), false);
  assert.equal(h.f.rest.messages.length, 1);
  assert.equal(h.f.rest.messages[0]!.body.content.split('\n')[0], ONE);
  assert.deepEqual(h.f.rest.messages[0]!.body.message_reference, { message_id: message.id, fail_if_not_exists: false });
});
