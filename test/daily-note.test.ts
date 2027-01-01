import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { ALERT_THREAD_NAMES } from '../src/alert-threads.js';
import { accountQuery, accountSource } from '../src/briefing-accounts.js';
import { ALERT_LABELS, alertSource, alertsQuery } from '../src/briefing-alerts.js';
import { PULL_REPOSITORIES, pullSources } from '../src/briefing-pulls.js';
import { BRIEFING, BriefingScheduler, NOTHING_TO_TELL } from '../src/briefing.js';
import type { BriefingConfig, BriefingSources, Observation } from '../src/briefing.js';
import { accountPart, alertPart, checkedPart, dailyNote, deliveryPart, learnedPart, pullPart, rememberedPart } from '../src/daily-note.js';
import type { AccountNote, NightAlerts, OpenPull, RememberedPull } from '../src/daily-note.js';
import type { LearnPullProblem, LearnedReading } from '../src/front-learn-types.js';
import { DiscordRejected } from '../src/contracts.js';
import { DiscordPublisher } from '../src/discord.js';
import { PAGE_SIZE } from '../src/format.js';
import { assembledRisk, freeTextRisk } from '../src/public-check.js';
import { grafanaSeries } from '../src/read-transports.js';
import type { Series } from '../src/read-transports.js';
import { KNOWLEDGE_REPOSITORY } from '../src/repository-knowledge.js';
import { fixture, localDatabase } from './helpers.js';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const SLOT = Date.UTC(2027, 0, 15, 23, 50); // 2027-01-16 08:50 KST
const ZONE = 'Asia/Seoul';
const kst = (hour: number, minute: number, day = 16) => Date.UTC(2027, 0, day, hour - 9, minute);
const PICKED = '계정은 수동 선택 중이에요. `homelab olive account list --apply` 로 볼 수 있어요.';
const EXPIRING = '만료가 30일 안인 구독 토큰이 있어요. 새 토큰으로 바꿔 주세요.';
const UNKNOWN = '구독 토큰의 만료는 확인하지 못했어요.';
const quietNight: NightAlerts = { named: [], others: { count: 0, ringing: 0 } };

let database: Awaited<ReturnType<typeof localDatabase>>;
let f: Awaited<ReturnType<typeof fixture>>;
before(async () => { database = await localDatabase(); });
beforeEach(async () => {
  await database.pg.exec('TRUNCATE outbox,schedules,audit,briefing_runs,briefing_copies,briefing_observations RESTART IDENTITY CASCADE');
  f = await fixture(database.db);
});
after(async () => { await database.pg.close(); });

// 원본이 모두 정상인 하루. 시험마다 바꿀 것만 덮어쓴다.
type World = { pulls: Record<string, OpenPull[] | Error>; night: NightAlerts | Error; accounts: AccountNote | Error; observed: Record<string, Omit<Observation, 'observedAt'> | Error>; reads: number;
  // 없으면 스위치가 꺼진 봇이다.
  remembered?: RememberedPull[] | Error; learned?: LearnedReading | null | Error };
const fine = (): World => ({ pulls: { homelab: [], 'homelab-bot': [] }, night: quietNight, accounts: { picked: false, expiring: false, unknown: false },
  observed: { backup: { status: 'ok', summary: '' }, certificate: { status: 'ok', summary: '' },
    disk: { status: 'ok', summary: '' }, scheduled_job: { status: 'ok', summary: '' } }, reads: 0 });
function sourcesOf(world: World): BriefingSources {
  const give = <T>(value: T | Error): T => { world.reads++; if (value instanceof Error) throw value; return value; };
  const observed = (kind: 'backup' | 'certificate' | 'disk' | 'scheduled_job', label: string) =>
    ({ id: kind, kind, label, read: async () => ({ observedAt: f.now(), ...give(world.observed[kind]!) }) });
  return { pulls: Object.keys(world.pulls).map(repository => ({ repository, read: async () => give(world.pulls[repository]!) })),
    alerts: { read: async () => give(world.night) },
    accounts: { read: async () => give(world.accounts) },
    ...(world.remembered ? { remembered: { read: async () => ({ pulls: give(world.remembered!), more: false }) } } : {}),
    ...(world.learned === undefined ? {} : { learned: async () => give(world.learned!) }),
    observations: [observed('backup', '백업'), observed('certificate', '인증서'), observed('disk', '디스크'), observed('scheduled_job', '예약 작업')] };
}
const at = (ts: number) => { f.advance(ts - f.now()); f.policy.confirmedAt = f.now(); };
const runs = async () => (await database.db.query<{ slot_date: string; state: string; reason: string | null }>(
  'SELECT slot_date,state,reason FROM briefing_runs ORDER BY slot_at')).rows;
const notes = async () => (await database.db.query<{ payload: { content: string } }>(
  "SELECT payload FROM outbox WHERE message_key LIKE 'briefing:%' ORDER BY created_at,page_index")).rows.map(row => row.payload.content);
async function start(world: World, config: BriefingConfig = { time: '08:50', timezone: ZONE }) {
  const scheduler = new BriefingScheduler(f.store, f.gate, sourcesOf(world), config);
  await scheduler.ensure();
  return scheduler;
}

test('하루 글: 할 일이 있는 날은 첫 줄에 수를 세고 PR, 밤사이, 살펴본 것 순서로 한 통을 보냄', async () => {
  const world = fine();
  world.pulls['homelab-bot'] = [{ number: 208, title: '이미지 버전을 올림', openedAt: SLOT - 5 * HOUR }];
  world.pulls.homelab = [{ number: 412, title: 'Update *vmsingle* to v1.2 [link](https://example.com)', openedAt: SLOT - 3 * DAY }];
  world.night = { named: [{ label: '앱 재시작 반복', since: kst(2, 10), until: null }, { label: 'AdGuard 멈춤', since: kst(23, 40, 15), until: kst(23, 45, 15) }],
    others: { count: 1, ringing: 0 } };
  world.observed.scheduled_job = { status: 'problem', summary: '예약 작업 report의 마지막 실행이 실패했어요.' };
  const scheduler = await start(world);
  at(SLOT); assert.equal(await scheduler.tick(), 'enqueued');
  assert.deepEqual(await notes(), [[
    '**봐 주실 PR이 2개, 확인해 주실 것이 2개 있어요.**',
    ['→ 기다리는 PR: 2개가 열려 있어요.',
      '- homelab #412(Update \\*vmsingle\\* to v1.2 \\[link\\](https:// example.com)), 3일 전부터 열려 있어요.',
      '- homelab-bot #208(이미지 버전을 올림), 오늘부터 열려 있어요.'].join('\n'),
    ['→ 밤사이: 경보가 2개 있었어요.', '- 02:10에 앱 재시작 반복 경보가 울렸고 아직 풀리지 않았어요.', '- 23:40에 AdGuard 멈춤 경보가 울렸고 23:45에 풀렸어요.',
      '이 글이 설명하지 못하는 경보가 1개 있었고 모두 풀렸어요.'].join('\n'),
    '→ 살펴본 것: 예약 작업 report의 마지막 실행이 실패했어요. 백업, 인증서, 디스크는 정상이에요.',
  ].join('\n\n')]);
  assert.equal(await scheduler.tick(), 'idle');
});

test('하루 글: 모두 정상인 날은 보내지 않고, 재시작해도 다시 보지 않으며, 다음 글이 못 보낸 날로 적지 않음', async () => {
  const world = fine();
  world.observed.scheduled_job = { status: 'ok', summary: '', note: '멈춰 둔 예약 작업이 1개 있어요.' };
  const scheduler = await start(world);
  at(SLOT); assert.equal(await scheduler.tick(), 'quiet');
  assert.deepEqual(await notes(), []);
  assert.deepEqual(await runs(), [{ slot_date: '2027-01-16', state: 'missed', reason: NOTHING_TO_TELL }]);
  // 같은 날 다시 떠도 그날은 끝난 날이다. 뒤늦게 생긴 PR은 다음 날 글에 실린다.
  world.pulls.homelab = [{ number: 5, title: '새 PR', openedAt: SLOT + MINUTE }];
  const read = world.reads;
  assert.equal(await (await start(world)).tick(), 'idle');
  assert.equal(world.reads, read);
  at(SLOT + DAY); assert.equal(await scheduler.tick(), 'enqueued');
  assert.deepEqual(await notes(), ['**봐 주실 PR이 1개 있어요.**\n\n→ 기다리는 PR: homelab #5(새 PR), 어제부터 열려 있어요.\n\n'
    + '→ 살펴본 것: 백업, 인증서, 디스크, 예약 작업은 정상이에요. 멈춰 둔 예약 작업이 1개 있어요.']);
});

test('하루 글: 읽지 못한 것은 정상으로도 없음으로도 세지 않고 그날은 보냄(원본마다)', async () => {
  const broken = new Error('read_http_403');
  const cases: [(world: World) => void, string][] = [
    [world => { world.pulls.homelab = broken; }, '→ 기다리는 PR: homelab 저장소의 PR은 확인하지 못했어요.'],
    [world => { world.night = broken; }, '→ 밤사이: 밤사이 경보는 확인하지 못했어요.'],
    [world => { world.observed.certificate = broken; }, '→ 살펴본 것: 인증서는 확인하지 못했어요. 마지막으로 읽은 때는 1월 17일 08:50이에요. 백업, 디스크, 예약 작업은 정상이에요.'],
  ];
  for (const [index, [breakOne, line]] of cases.entries()) {
    const world = fine(); breakOne(world);
    const scheduler = await start(world);
    at(SLOT + index * DAY); assert.equal(await scheduler.tick(), 'enqueued');
    const content = (await notes()).at(-1)!;
    assert.ok(content.startsWith('**확인된 할 일은 없지만, 확인하지 못한 것이 1개 있어요.**\n\n'), content);
    assert.ok(content.split('\n\n').includes(line), content);
    // 보내 두지 않으면 다음 날 글에 "보내지 못했어요"가 붙는다.
    while (await f.publisher.deliver());
  }
});

test('하루 글: 한 저장소만 읽지 못하면 읽은 저장소의 PR은 그대로 세고, 못 읽은 저장소를 함께 말함', async () => {
  const world = fine();
  world.pulls = { homelab: new Error('read_http_403'), 'homelab-bot': [{ number: 7, title: '고침', openedAt: SLOT - DAY }] };
  const scheduler = await start(world);
  at(SLOT); await scheduler.tick();
  assert.equal((await notes())[0], '**봐 주실 PR이 1개 있어요. 확인하지 못한 것도 1개 있어요.**\n\n'
    + '→ 기다리는 PR: homelab-bot #7(고침), 어제부터 열려 있어요. homelab 저장소의 PR은 확인하지 못했어요.\n\n→ 살펴본 것: 백업, 인증서, 디스크, 예약 작업은 정상이에요.');
});

test('하루 글: 시각 설정이 없으면 원본을 하나도 읽지 않고 발송함·회차·관측에 아무것도 쓰지 않음', async () => {
  const world = fine();
  world.pulls.homelab = [{ number: 1, title: '열린 PR', openedAt: SLOT }];
  const scheduler = new BriefingScheduler(f.store, f.gate, sourcesOf(world), { time: null, timezone: null });
  assert.equal(await scheduler.ensure(), 'unconfigured');
  for (const day of [0, 1, 2]) { at(SLOT + day * DAY); assert.equal(await scheduler.tick(), 'idle'); }
  assert.equal(world.reads, 0);
  for (const table of ['outbox', 'schedules', 'briefing_runs', 'briefing_copies', 'briefing_observations']) {
    assert.equal((await database.db.query(`SELECT 1 FROM ${table}`)).rows.length, 0, table);
  }
});

test('하루 글: 줄마다 다섯 개까지 적고 나머지는 수로, 글 배달 줄은 못 보낸 날이 있을 때만 글을 보내게 함', () => {
  const pulls = Array.from({ length: 7 }, (_, i) => ({ number: i + 1, title: `변경 ${i + 1}`, openedAt: SLOT - (7 - i) * DAY }));
  const part = pullPart([{ repository: 'homelab', pulls }], f.policy, SLOT, ZONE);
  assert.equal(part.review, 7);
  assert.equal(part.text!.split('\n').length, 7);
  assert.ok(part.text!.includes('homelab #1(') && part.text!.endsWith('- 그 밖에 2개'), part.text!);
  assert.equal(dailyNote(() => [deliveryPart([], '늦었어요.')]), null);
  assert.equal(dailyNote(() => [deliveryPart(['1월 15일 글은 보내지 못했어요.'], null)]), '**오늘은 하실 일이 없어요.**\n\n→ 글 배달: 1월 15일 글은 보내지 못했어요.');
  assert.equal(checkedPart([], ZONE).text, null);
  assert.equal(alertPart(quietNight, ZONE).text, null);
  const long = alertPart({ named: [{ label: '서버 디스크 부족', since: null, until: null }], others: { count: 0, ringing: 0 } }, ZONE);
  assert.deepEqual([long.check, long.text], [1, '→ 밤사이: 서버 디스크 부족 경보가 밤새 울리고 있어요.']);
});

test('하루 글: 시각이 없거나 틀린 봇은 같은 DB의 다른 봇이 켜 둔 회차를 읽지도 닫지도 않음', async () => {
  const off = fine(), on = fine();
  on.pulls.homelab = [{ number: 1, title: '열린 PR', openedAt: SLOT }];
  const bad: BriefingConfig[] = [{ time: null, timezone: null }, { time: '25:00', timezone: ZONE }, { time: '08:50', timezone: 'Mars/Base' }];
  const idle = [];
  for (const config of bad) idle.push(await start(off, config));
  const enabled = await start(on);
  at(SLOT);
  for (const scheduler of idle) assert.equal(await scheduler.tick(), 'idle');
  assert.deepEqual([off.reads, await runs()], [0, []]);
  assert.equal(await enabled.tick(), 'enqueued');
});

test('하루 글: 시각이 없는 봇의 게시자는 켜진 예약의 글을 집지 않고 다른 글만 보내며, 기한은 켠 게시자가 봄', async () => {
  const off = new DiscordPublisher(f.store, f.gate, f.rest, undefined, false);
  const outbox = async () => (await database.db.query("SELECT * FROM outbox WHERE message_key LIKE 'briefing:%' ORDER BY created_at")).rows as { state: string }[];
  const world = fine();
  world.pulls.homelab = [{ number: 1, title: '열린 PR', openedAt: SLOT }];
  const scheduler = await start(world);
  at(SLOT); assert.equal(await scheduler.tick(), 'enqueued');
  const waiting = await outbox();
  const scope = { guild: f.policy.guild, channel: f.policy.notificationChannel, parent: null, kind: 'channel' as const };
  await f.store.enqueue({ key: 'fixture-other', actor: f.policy.owner, scope, revision: f.policy.revision,
    payload: { kind: 'message', channel: scope.channel, content: '다른 글', classification: 'safe_summary' } });
  assert.equal(await off.deliver(), true);
  assert.equal(f.rest.messages.length, 1);
  for (const ts of [SLOT + MINUTE, SLOT + BRIEFING.skipAfterMs + 1]) {
    at(ts); assert.equal(await off.deliver(), false);
    assert.deepEqual(await outbox(), waiting);
  }
  while (await f.publisher.deliver());
  assert.deepEqual([(await outbox()).map(row => row.state), f.rest.messages.length], [['blocked'], 1]);
  // 예약이 꺼진 뒤 대기로 돌아온 사본은 켠 봇이 없으므로 이 게시자가 막아 끝낸다.
  at(SLOT + DAY); assert.equal(await scheduler.tick(), 'enqueued');
  await database.db.query('UPDATE schedules SET enabled=false');
  while (await off.deliver());
  assert.deepEqual([(await outbox()).map(row => row.state), f.rest.messages.length], [['blocked', 'blocked'], 1]);
});

test('하루 글: 두 시간 전 정상, 숫자 요약, 소수 시각은 정상이 아니라 확인하지 못한 것', async () => {
  for (const [index, bad] of [{ observedAt: -2 * HOUR }, { summary: 42 }, { observedAt: -0.5 }].entries()) {
    const sources = sourcesOf(fine());
    const observations = sources.observations.map(source => source.kind !== 'certificate' ? source : { ...source, read: async () =>
      ({ status: 'ok', summary: '', ...bad, observedAt: f.now() + (bad.observedAt ?? 0) }) as Observation });
    const scheduler = new BriefingScheduler(f.store, f.gate, { ...sources, observations }, { time: '08:50', timezone: ZONE });
    await scheduler.ensure();
    at(SLOT + index * DAY); assert.equal(await scheduler.tick(), 'enqueued');
    const content = (await notes()).at(-1)!;
    assert.ok(content.includes('인증서는 확인하지 못했어요.') && content.includes('백업, 디스크, 예약 작업은 정상이에요.'), content);
    while (await f.publisher.deliver());
  }
});

test('하루 글: 길어도 한 통이고, 이모지를 반으로 자르지 않으며, 확인하지 못한 것과 배달 안내가 남음', async () => {
  const world = fine();
  world.pulls.homelab = Array.from({ length: 6 }, (_, i) => ({ number: 10_000 + i, title: '_'.repeat(80), openedAt: SLOT - 40 * DAY }));
  world.pulls['homelab-bot'] = [{ number: 1, title: `${'a'.repeat(59)}😀${'z'.repeat(25)}`, openedAt: SLOT - 41 * DAY }];
  world.night = { named: Array.from({ length: 6 }, () => ({ label: ALERT_LABELS.AdGuardTailnetQueriesMissing!, since: kst(2, 0), until: kst(3, 0) })), others: { count: 1, ringing: 1 } };
  world.observed.backup = { status: 'problem', summary: '가'.repeat(300), alsoUnsure: true };
  world.accounts = { picked: true, expiring: true, unknown: true };
  world.observed.disk = { status: 'problem', summary: Array(3).fill('두 번째 디스크가 89% 찼고, 이 속도면 하루쯤 뒤에 여유가 10% 아래로 내려가요.').join(' ') };
  const scheduler = await start(world);
  at(SLOT + DAY); assert.equal(await scheduler.tick(), 'enqueued');
  const [content, ...rest] = await notes();
  assert.equal(rest.length, 0);
  assert.ok(content!.length <= PAGE_SIZE && !/\p{Cs}/u.test(content!), String(content!.length));
  assert.ok(content!.startsWith('**봐 주실 PR이 7개, 확인해 주실 것이 4개 있어요. 확인하지 못한 것도 2개 있어요.**'), content);
  assert.ok(content!.includes(`\n\n→ 계정: ${PICKED} ${EXPIRING} ${UNKNOWN}\n\n`), content);
  assert.ok(content!.endsWith('→ 글 배달: 1월 16일 글은 보내지 못했어요.'), content);
});

test('하루 글: 누락을 알리던 글도 전해지지 않으면 전해질 때까지 두 날을 모두 알림', async () => {
  const scheduler = await start(fine());
  at(SLOT + DAY); assert.equal(await scheduler.tick(), 'enqueued');
  f.rest.rateLimit = new DiscordRejected(403);
  await f.publisher.deliver();
  at(SLOT + 2 * DAY); assert.equal(await scheduler.tick(), 'enqueued');
  assert.ok((await notes()).at(-1)!.endsWith('→ 글 배달: 1월 16일 글은 보내지 못했어요. 1월 17일 글은 전해 드리지 못했어요.'));
  while (await f.publisher.deliver());
  at(SLOT + 3 * DAY); assert.equal(await scheduler.tick(), 'quiet');
});

test('하루 글: 읽거나 발송을 기다리는 동안 12시간이 지나면 보내지 않음', async () => {
  const world = fine();
  world.pulls.homelab = [{ number: 1, title: '열린 PR', openedAt: SLOT }];
  const sources = sourcesOf(world);
  const slow = { ...sources, pulls: sources.pulls.map(source => ({ ...source, read: () => { f.advance(1000); return source.read(); } })) };
  const scheduler = new BriefingScheduler(f.store, f.gate, slow, { time: '08:50', timezone: ZONE });
  await scheduler.ensure();
  at(SLOT + BRIEFING.skipAfterMs - 1000); assert.equal(await scheduler.tick(), 'idle');
  assert.deepEqual([await notes(), await runs()], [[], [{ slot_date: '2027-01-16', state: 'missed', reason: 'too_late' }]]);
  at(SLOT + DAY); assert.equal(await scheduler.tick(), 'enqueued');
  at(SLOT + DAY + BRIEFING.skipAfterMs + 1);
  while (await f.publisher.deliver());
  assert.equal(f.rest.messages.length, 0);
});

// --- 배운 것("기억해 둬"의 병합을 기다리는 PR) ---
const FINE_LINE = '→ 살펴본 것: 백업, 인증서, 디스크, 예약 작업은 정상이에요.';
// 30일은 봇이 닫는 나이다. 원본(briefing-remembered.ts)이 셈하는 것은 front-remember-expiry.test.ts가 본다.
const waiting = (number: number, openedAt: number): RememberedPull => ({ number, openedAt, closesAt: openedAt + 30 * DAY });

test('배운 것: 다른 전할 것이 있는 날은 새것이 없어도 맨 앞 줄에 싣고, 첫 줄의 PR 수에 함께 센다', async () => {
  const world = fine();
  world.remembered = [waiting(13, SLOT - 5 * DAY), waiting(12, SLOT - 9 * DAY)];
  world.pulls.homelab = [{ number: 412, title: '이미지 버전을 올림', openedAt: SLOT - 3 * DAY }];
  world.night = { named: [{ label: '앱 재시작 반복', since: kst(2, 10), until: null }], others: { count: 0, ringing: 0 } };
  const scheduler = await start(world);
  at(SLOT); assert.equal(await scheduler.tick(), 'enqueued');
  assert.deepEqual(await notes(), [['**봐 주실 PR이 3개, 확인해 주실 것이 1개 있어요.**', '→ 배운 것: 병합을 기다리는 PR 2개(#12, #13). 병합하시면 기억해요.',
    '→ 기다리는 PR: homelab #412(이미지 버전을 올림), 3일 전부터 열려 있어요.', '→ 밤사이: 02:10에 앱 재시작 반복 경보가 울렸고 아직 풀리지 않았어요.', FINE_LINE].join('\n\n')]);
  // 지식 저장소가 기다리는 PR의 목록에도 들면 같은 PR을 두 번 센다.
  assert.ok(!PULL_REPOSITORIES.includes(KNOWLEDGE_REPOSITORY));
});

test('배운 것: 이 줄뿐인 날은 어제의 글 시각부터 새로 생긴 PR이 있을 때만 보내고, 없으면 글이 없다', async () => {
  const world = fine();
  world.remembered = [waiting(12, SLOT - DAY - 1000)];
  const scheduler = await start(world);
  at(SLOT); assert.equal(await scheduler.tick(), 'quiet');
  assert.deepEqual([await notes(), await runs()], [[], [{ slot_date: '2027-01-16', state: 'missed', reason: NOTHING_TO_TELL }]]);
  // 다음 날의 "어제의 글 시각"은 SLOT이다. 그 초에 생긴 것도 새것이다.
  world.remembered.push(waiting(13, SLOT));
  at(SLOT + DAY); assert.equal(await scheduler.tick(), 'enqueued');
  assert.deepEqual(await notes(), ['**봐 주실 PR이 2개 있어요.**\n\n→ 배운 것: 병합을 기다리는 PR 2개(#12, #13). 병합하시면 기억해요.\n\n' + FINE_LINE]);
  while (await f.publisher.deliver());
  at(SLOT + 2 * DAY); assert.equal(await scheduler.tick(), 'quiet');
});

test('배운 것: 닫힐 날이 서울 날짜로 이레 안이면 이 줄뿐이어도 보내고 며칠 뒤인지 적는다', async () => {
  // 1월 16일 글에서 이레 뒤는 1월 23일이다. 서울의 자정 앞뒤는 UTC로는 같은 날이다.
  const closingAt = (number: number, closesAt: number) => waiting(number, closesAt - 30 * DAY);
  const world = fine();
  world.remembered = [closingAt(12, kst(24, 0, 23))];
  const scheduler = await start(world);
  at(SLOT); assert.equal(await scheduler.tick(), 'quiet');
  const line = (...pulls: RememberedPull[]) => { const { text, told } = rememberedPart({ pulls, more: false }, SLOT - DAY, SLOT, ZONE); assert.equal(told, true); return text!.split('병합하시면 기억해요. ')[1]; };
  assert.equal(line(closingAt(12, kst(23, 59, 23))), '#12는 7일 뒤 닫혀요.');
  assert.equal(line(closingAt(13, kst(8, 0, 21)), waiting(99, SLOT - 2 * DAY)), '#13은 5일 뒤 닫혀요.');
  assert.equal(line(closingAt(20, kst(8, 0, 22)), closingAt(12, kst(8, 0, 21)), closingAt(31, kst(8, 0, 23))), '#12는 5일 뒤, 그 밖의 2개도 7일 안에 닫혀요.');
  // 오늘 닫히거나 30일이 이미 지난 것.
  for (const closesAt of [kst(23, 0), kst(8, 0, 14)]) assert.equal(line(closingAt(10, closesAt)), '#10은 곧 닫혀요.');
  world.remembered = [closingAt(12, kst(23, 59, 24))];
  at(SLOT + DAY); assert.equal(await scheduler.tick(), 'enqueued');
  assert.deepEqual(await notes(), ['**봐 주실 PR이 1개 있어요.**\n\n→ 배운 것: 병합을 기다리는 PR 1개(#12). 병합하시면 기억해요. #12는 7일 뒤 닫혀요.\n\n' + FINE_LINE]);
});

test('배운 것: 읽지 못한 것만으로는 보내지 않고, 다른 전할 것이 있으면 확인하지 못했다고 적는다. 빈 목록은 줄이 없다', async () => {
  const world = fine();
  world.remembered = new Error('read_http_500');
  const scheduler = await start(world);
  at(SLOT); assert.equal(await scheduler.tick(), 'quiet');
  world.pulls.homelab = [{ number: 7, title: '고침', openedAt: SLOT }];
  const rest = '→ 기다리는 PR: homelab #7(고침), 어제부터 열려 있어요.\n\n' + FINE_LINE;
  at(SLOT + DAY); assert.equal(await scheduler.tick(), 'enqueued');
  while (await f.publisher.deliver());
  world.remembered = [];
  world.pulls.homelab = [{ number: 7, title: '고침', openedAt: SLOT + DAY }];
  at(SLOT + 2 * DAY); assert.equal(await scheduler.tick(), 'enqueued');
  assert.deepEqual(await notes(), ['**봐 주실 PR이 1개 있어요. 확인하지 못한 것도 1개 있어요.**\n\n→ 배운 것: 병합을 기다리는 PR은 확인하지 못했어요.\n\n' + rest, '**봐 주실 PR이 1개 있어요.**\n\n' + rest]);
});

test('배운 것: 다섯 개까지 번호를 적고 나머지는 수로 적으며, 글이 한 통을 넘으면 번호부터 줄이고 수와 닫힐 날은 남긴다', () => {
  const many = Array.from({ length: 8 }, (_, i) => waiting(101 + i, SLOT - (28 - i) * DAY));
  const part = (shown?: number, more = false) => rememberedPart({ pulls: many, more }, SLOT - DAY, SLOT, ZONE, shown);
  const tail = '병합하시면 기억해요. #101은 2일 뒤, 그 밖의 5개도 7일 안에 닫혀요.';
  assert.deepEqual([part().review, part().text], [8, `→ 배운 것: 병합을 기다리는 PR 8개(#101, #102, #103, #104, #105, 그 밖에 3개). ${tail}`]);
  assert.equal(assembledRisk(part().text!, f.policy), null);
  // 목록이 가득 차 더 있을 수 있으면 첫 줄까지 어느 수도 정확한 수로 적지 않는다.
  assert.equal(dailyNote(shown => [part(shown, true)]), '**봐 주실 PR이 8개 이상 있어요.**\n\n→ 배운 것: 병합을 기다리는 PR 8개 이상(#101, #102, #103, #104, #105, 그 밖에 3개 이상). 병합하시면 기억해요. #101은 2일 뒤, 그 밖의 5개 이상도 7일 안에 닫혀요.');
  const pulls = Array.from({ length: 7 }, (_, i) => ({ number: i + 1, title: '가'.repeat(80), openedAt: SLOT - DAY }));
  const fixed = (size: number) => ({ review: 0, check: 0, unread: 0, told: false, text: 'x'.repeat(size) });
  const note = (size: number) => dailyNote(shown => [part(shown), pullPart([{ repository: 'homelab', pulls }], f.policy, SLOT, ZONE, shown), fixed(size)])!;
  assert.ok(note(0).includes('#105, 그 밖에 3개)'));
  assert.ok(note(1400).length <= PAGE_SIZE && note(1400).includes(`PR 8개(#101, #102, 그 밖에 6개). ${tail}`), note(1400));
  assert.ok(note(1600).length <= PAGE_SIZE && note(1600).includes(`PR 8개. ${tail}`), note(1600));
});

// --- 대화에서 배운 것 ---
// 문장과 작업 ID는 지어낸 것이다.
const inputId = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const learnt = (extra: Partial<LearnedReading> = {}): LearnedReading => ({ sentences: [], hidden: 0, pull: null, withheld: 0, problem: null, ...extra });
const CRON = { text: '크론잡은 5분 늦게 시작해도 정상이다.', arranged: false, inputs: [inputId(1)] };
const NIGHTLY = { text: '백업은 주말에도 새벽 3시에 돈다.', arranged: true, inputs: [inputId(2), inputId(3)] };
const PULL = 'https://github.com/' + KNOWLEDGE_REPOSITORY + '/pull/12';
const copies = async () => (await database.db.query<{ message_key: string; memory_ids: string[] }>('SELECT message_key,memory_ids FROM briefing_copies ORDER BY created_at,message_key')).rows.map(row => [row.message_key, row.memory_ids]);

test('대화에서 배운 것: 오늘 더한 문장을 다섯까지 싣고 나머지는 수로 적으며, 맨 앞 줄에 PR의 주소와 함께 나간다', async () => {
  const world = fine();
  world.learned = learnt({ sentences: [CRON, NIGHTLY], hidden: 3, pull: 12 });
  const scheduler = await start(world);
  at(SLOT); assert.equal(await scheduler.tick(), 'enqueued');
  const text = ['→ 🌱 이런 걸 새로 배웠어요. 병합하면 계속 기억해요.', '- 크론잡은 5분 늦게 시작해도 정상이다.', '- 백업은 주말에도 새벽 3시에 돈다. (제가 정리한 말)', '- 그 밖에 3개', PULL].join('\n');
  assert.deepEqual(await notes(), ['**봐 주실 PR이 1개 있어요.**\n\n' + text + '\n\n→ 살펴본 것: 백업, 인증서, 디스크, 예약 작업은 정상이에요.']);
  // 발송함의 사본에는 실은 문장의 근거가 된 말이 모두 있다.
  assert.deepEqual(await copies(), [['briefing:daily-briefing:2027-01-16', [inputId(1), inputId(2), inputId(3)]]]);
  assert.ok(await f.publisher.deliver());
  assert.equal(f.rest.messages.length, 1);

  const many = Array.from({ length: 7 }, (_, n) => ({ text: '문장 ' + n, arranged: false, inputs: [inputId(10 + n)] }));
  const part = learnedPart(learnt({ sentences: many, pull: 12 }));
  assert.deepEqual([part.text!.split('\n').slice(5), part.inputs], [['- 문장 4', '- 그 밖에 2개', PULL], many.slice(0, 5).map(item => item.inputs[0])]);
  // 꾸밈과 링크로 읽히지 않는다.
  assert.ok(learnedPart(learnt({ sentences: [{ ...CRON, text: '*굵게* https://example.com' }] })).text!.includes('- \\*굵게\\* https:// example.com'));
  const fixed = { review: 0, check: 0, unread: 0, told: false, text: 'x'.repeat(PAGE_SIZE - 150) };
  assert.equal(dailyNote(shown => [learnedPart(learnt({ sentences: many.map(item => ({ ...item, text: '가'.repeat(100) })), pull: 12 }), shown), fixed])!.split('\n\n')[1],
    '→ 🌱 새로 배운 것이 7개 있어요. 병합하면 계속 기억해요.\n' + PULL);
});

test('대화에서 배운 것: 기다리는 PR뿐인 날은 보내지 않고, 문제가 있는 날은 보낸다. 꺼진 봇에는 줄이 없고 읽지 못한 것만으로는 보내지 않는다', async () => {
  assert.deepEqual(learnedPart(undefined), { review: 0, check: 0, unread: 0, told: false, text: null });
  const line = (extra: Partial<LearnedReading>) => { const { review, told, text } = learnedPart(learnt(extra)); return [review, told, text]; };
  assert.deepEqual(line({}), [0, false, null]);
  assert.deepEqual(line({ pull: 12 }), [1, false, '→ 배운 것: 병합을 기다리는 PR이 있어요. ' + PULL]);
  const problems: Record<LearnPullProblem, string> = {
    ledger_changed: '올리브의 기록이 새것으로 바뀌어 열린 PR은 그대로 두었어요. 쓸 문장이 있으면 병합하고, 없으면 닫아 주세요.',
    edited_by_hand: 'PR이나 배운 글을 직접 고치신 것이 있어 새 문장을 더하지 않았어요. 병합하거나 닫아 주시면 새로 시작해요.',
    file_missing: '지식 저장소에 lessons/learned.md 파일이 없어 올리지 못했어요.',
    file_full: '배운 글이 가득 차 다 올리지 못했어요. 글을 나누거나 줄여 주세요.',
    failed: '배운 문장을 PR로 올리지 못했어요. 내일 아침에 다시 해요.' };
  for (const [problem, text] of Object.entries(problems) as [LearnPullProblem, string][]) {
    assert.deepEqual([line({ problem }), line({ problem, pull: 12, withheld: 2 })], [[0, true, '→ 배운 것: ' + text], [1, true, '→ 배운 것: ' + text + ' 개인 정보로 보여 올리지 않은 문장이 2개 있어요. ' + PULL]]);
    assert.equal(assembledRisk(line({ problem, pull: 12 })[2] as string, f.policy), null);
  }
  const world = fine();
  world.learned = learnt({ pull: 12 });
  const scheduler = await start(world);
  at(SLOT); assert.equal(await scheduler.tick(), 'quiet');
  world.learned = new Error('fixture_unreadable');
  at(SLOT + DAY); assert.equal(await scheduler.tick(), 'quiet');
  world.learned = learnt({ problem: 'failed' });
  at(SLOT + 2 * DAY); assert.equal(await scheduler.tick(), 'enqueued');
});

// 그 말을 거둔다. 입력 표는 비울 수 없어 시험마다 다른 번호를 쓴다.
async function withdraw(n: number) {
  await database.db.query("INSERT INTO front_input_jobs(job_id,message_id,guild_id,channel_id,scope_kind,actor_id,source,source_ref,source_digest,received_at,expires_at,stop_generation,request_digest,state,created_at) VALUES ($1,$2,'g','c','channel','a','admin',$3,$4,0,604800000,0,$4,'open',0)",
    [inputId(n), 'm' + n, 'front-raw/' + inputId(n), 'a'.repeat(64)]);
  await database.db.query("INSERT INTO front_input_forgets(job_id,input_job_id,request_message_id,cause,request_digest,state,created_at) VALUES ($1,$2,'f','asked',$3,'open',0)", [inputId(n + 500), inputId(n), 'a'.repeat(64)]);
}
test('대화에서 배운 것: 보내기 전에 거둔 말이면 그 글을 막고 지운 뒤, 문장 없이 다시 지어 한 통만 보낸다', async () => {
  // 게시자가 먼저 막은 것과, 게시자보다 먼저 예약 쪽이 찾은 것.
  for (const [day, first] of [[0, 'publisher'], [1, 'scheduler']] as const) {
    const gone = 101 + day;
    const world = fine();
    world.learned = learnt({ sentences: [{ ...CRON, inputs: [inputId(gone)] }, NIGHTLY], pull: 12 });
    const scheduler = await start(world);
    const sent = f.rest.messages.length, before = (await notes()).length;
    at(SLOT + day * DAY); assert.equal(await scheduler.tick(), 'enqueued');
    await withdraw(gone);
    if (first === 'publisher') { await f.publisher.deliver(); assert.equal(f.rest.messages.length, sent, '거둔 말의 글은 나가지 않는다'); }
    // 올리브가 아직 몰라 같은 문장을 다시 주어도 싣지 않는다.
    assert.equal(await scheduler.tick(), 'enqueued', first);
    const [old, fresh] = (await notes()).slice(before);
    assert.ok(!old!.includes('크론잡') && !old!.includes('새벽 3시'), old);
    assert.equal(fresh!.split('\n\n')[1], '→ 🌱 새로 배운 것이 1개 있어요. 병합하면 계속 기억해요.\n' + PULL);
    assert.deepEqual((await copies()).at(-1), ['briefing:daily-briefing:2027-01-' + (16 + day) + ':r1', []]);
    while (await f.publisher.deliver());
    assert.deepEqual(f.rest.messages.slice(sent).map(item => (item.body as unknown as { content: string }).content.includes('크론잡')), [false]);
    assert.equal(await scheduler.tick(), 'idle');
  }
});
test('대화에서 배운 것: 이미 보낸 글은 그 뒤에 거둬도 다시 보내지 않는다', async () => {
  const world = fine();
  world.learned = learnt({ sentences: [{ ...CRON, inputs: [inputId(110)] }], pull: 12 });
  const scheduler = await start(world);
  at(SLOT); assert.equal(await scheduler.tick(), 'enqueued');
  while (await f.publisher.deliver());
  await withdraw(110);
  assert.equal(await scheduler.tick(), 'idle');
  assert.equal(f.rest.messages.length, 1);
});

// --- 계정 안내 ---
test('계정 안내: 나머지가 모두 정상인 날에도 세 값의 조합마다 정한 글과 셈으로 나가고, 셋 다 0이면 줄도 글도 없음', async () => {
  const FINE = '→ 살펴본 것: 백업, 인증서, 디스크, 예약 작업은 정상이에요.';
  const NONE = '**오늘은 하실 일이 없어요.**', TODO = '**확인해 주실 것이 1개 있어요.**';
  const UNREAD = '**확인된 할 일은 없지만, 확인하지 못한 것이 1개 있어요.**', BOTH = '**확인해 주실 것이 1개 있어요. 확인하지 못한 것도 1개 있어요.**';
  const cases: [picked: boolean, expiring: boolean, unknown: boolean, head: string | null, line: string][] = [
    [false, false, false, null, ''],
    [true, false, false, NONE, PICKED],
    [false, true, false, TODO, EXPIRING],
    [false, false, true, UNREAD, UNKNOWN],
    [true, true, false, TODO, `${PICKED} ${EXPIRING}`],
    [true, false, true, UNREAD, `${PICKED} ${UNKNOWN}`],
    [false, true, true, BOTH, `${EXPIRING} ${UNKNOWN}`],
    [true, true, true, BOTH, `${PICKED} ${EXPIRING} ${UNKNOWN}`],
  ];
  const world = fine();
  const scheduler = await start(world);
  for (const [index, [picked, expiring, unknown, head, line]] of cases.entries()) {
    world.accounts = { picked, expiring, unknown };
    at(SLOT + index * DAY);
    const sent = (await notes()).length;
    assert.equal(await scheduler.tick(), head === null ? 'quiet' : 'enqueued');
    assert.deepEqual((await notes()).slice(sent), head === null ? [] : [`${head}\n\n${FINE}\n\n→ 계정: ${line}`]);
    while (await f.publisher.deliver());
  }
});

test('계정 안내: 읽기가 실패하거나 원본이 없으면 계정만 확인하지 못했다고 적고 나머지 글은 그대로 나감', async () => {
  const world = fine();
  world.pulls.homelab = [{ number: 7, title: '고침', openedAt: SLOT - DAY }];
  world.accounts = new Error('read_http_403');
  const expected = '**봐 주실 PR이 1개 있어요. 확인하지 못한 것도 1개 있어요.**\n\n→ 기다리는 PR: homelab #7(고침), 어제부터 열려 있어요.\n\n'
    + '→ 살펴본 것: 백업, 인증서, 디스크, 예약 작업은 정상이에요.\n\n→ 계정: 계정 상태는 확인하지 못했어요.';
  const scheduler = await start(world);
  at(SLOT); assert.equal(await scheduler.tick(), 'enqueued');
  assert.deepEqual(await notes(), [expected]);
  await database.pg.exec('TRUNCATE outbox,schedules,briefing_runs,briefing_copies RESTART IDENTITY CASCADE');
  at(SLOT - MINUTE);
  const unconnected = new BriefingScheduler(f.store, f.gate, { ...sourcesOf(world), accounts: undefined }, { time: '08:50', timezone: ZONE });
  await unconnected.ensure();
  at(SLOT); assert.equal(await unconnected.tick(), 'enqueued');
  assert.deepEqual(await notes(), [expected]);
});

test('계정 안내: 답이 오지 않는 원본은 다른 원본과 같은 10초에서 끊고 나머지 글은 나감', async t => {
  const world = fine();
  const hung = { ...sourcesOf(world), accounts: { read: () => new Promise<never>(() => {}) } };
  const scheduler = new BriefingScheduler(f.store, f.gate, hung, { time: '08:50', timezone: ZONE });
  await scheduler.ensure();
  at(SLOT);
  const realSetTimeout = setTimeout, waits: number[] = [];
  t.mock.method(globalThis, 'setTimeout', (fn: () => void, ms?: number) => { waits.push(ms ?? 0); return realSetTimeout(fn, ms === BRIEFING.sourceTimeoutMs ? 50 : ms); });
  assert.equal(await scheduler.tick(), 'enqueued');
  // PR 저장소 둘, 경보, 살펴본 것 넷, 계정.
  assert.equal(waits.filter(ms => ms === BRIEFING.sourceTimeoutMs).length, 8);
  assert.ok((await notes())[0]!.endsWith('→ 살펴본 것: 백업, 인증서, 디스크, 예약 작업은 정상이에요.\n\n→ 계정: 계정 상태는 확인하지 못했어요.'));
});

test('계정 안내: 기한이 10초 이하로 남으면 계정을 조회하지 않고 나머지 글은 나가며, 더 남았으면 조회함', async () => {
  const UNREAD = '계정 상태는 확인하지 못했어요.';
  const world = fine();
  world.accounts = { picked: true, expiring: false, unknown: false };
  const sources = sourcesOf(world);
  let calls = 0;
  // 한도를 다 쓰고 답하는 원본. 기한이 그만큼 남지 않았는데 부르면 글이 기한을 넘긴다.
  const slow = { ...sources, accounts: { read: (now: number) => { calls++; f.advance(10_000); return sources.accounts!.read(now); } } };
  const scheduler = new BriefingScheduler(f.store, f.gate, slow, { time: '08:50', timezone: ZONE });
  await scheduler.ensure();
  const cases: [left: number, calls: number, line: string | null][] = [
    [12 * HOUR, 1, PICKED], [11_000, 1, PICKED], [10_000, 0, UNREAD], [9000, 0, UNREAD], [0, 0, UNREAD], [-1, 0, null],
  ];
  for (const [index, [left, expected, line]] of cases.entries()) {
    calls = 0;
    const sent = (await notes()).length;
    at(SLOT + index * DAY + 12 * HOUR - left);
    assert.equal(await scheduler.tick(), line === null ? 'idle' : 'enqueued', `${left}ms`);
    assert.equal(calls, expected, `${left}ms`);
    const added = (await notes()).slice(sent);
    assert.equal(added.length, line === null ? 0 : 1, `${left}ms`);
    if (line !== null) assert.ok(added[0]!.includes(`→ 살펴본 것: 백업, 인증서, 디스크, 예약 작업은 정상이에요.\n\n→ 계정: ${line}`), added[0]);
    while (await f.publisher.deliver());
    assert.equal(f.rest.messages.length, sent + added.length, `${left}ms`);
  }
  assert.deepEqual((await runs()).at(-1), { slot_date: '2027-01-21', state: 'missed', reason: 'too_late' });
});

test('배운 것: 기한이 10초 이하로 남으면 조회하지 않고 다른 줄이 든 글은 나가며, 더 남았으면 조회함', async () => {
  const world = fine();
  world.pulls.homelab = [{ number: 7, title: '고침', openedAt: SLOT - DAY }];
  world.remembered = [waiting(12, SLOT - 9 * DAY)];
  const sources = sourcesOf(world);
  let calls = 0;
  // 한도를 다 쓰고 답하는 원본. 기한이 그만큼 남지 않았는데 부르면 글이 기한을 넘긴다.
  const slow = { ...sources, remembered: { read: () => { calls++; f.advance(10_000); return sources.remembered!.read(); } } };
  const scheduler = new BriefingScheduler(f.store, f.gate, slow, { time: '08:50', timezone: ZONE });
  await scheduler.ensure();
  const READ = '→ 배운 것: 병합을 기다리는 PR 1개(#12).', UNREAD = '→ 배운 것: 병합을 기다리는 PR은 확인하지 못했어요.';
  for (const [index, [left, expected, line]] of ([[11_000, 1, READ], [10_000, 0, UNREAD], [5000, 0, UNREAD]] as const).entries()) {
    calls = 0;
    const sent = (await notes()).length;
    at(SLOT + index * DAY + 12 * HOUR - left);
    assert.equal(await scheduler.tick(), 'enqueued', `${left}ms`);
    const added = (await notes()).slice(sent);
    assert.deepEqual([calls, added.length], [expected, 1], `${left}ms`);
    assert.ok(added[0]!.includes(line) && added[0]!.includes('homelab #7(고침)'), added[0]);
    while (await f.publisher.deliver());
  }
});

test('계정 안내: 글은 공개 검사를 지나고, 장부의 별칭·날짜·수가 들어갈 자리가 없음', () => {
  for (const note of [null, { picked: true, expiring: true, unknown: true }]) {
    const { text } = accountPart(note);
    assert.equal(assembledRisk(text!, f.policy), null);
    assert.equal(freeTextRisk(text!, f.policy), null);
    // 30일은 알리기 시작하는 기준이라 계정마다 달라지지 않는다.
    assert.doesNotMatch(text!.replace('30일 안', ''), /\d/);
  }
});

const FLAGS = ['picked', 'expiring', 'unknown'] as const;
type Field = { name: string; type: string; labels?: Record<string, string> };
const answer = (value: unknown, labels?: Record<string, string>, ts: unknown = SLOT) => ({ schema: { fields: [{ name: 'Time', type: 'time' },
  { name: 'Value', type: 'number', ...(labels ? { labels } : {}) }] as Field[] }, data: { values: [[ts], [value]] } });
// 실제 Grafana 읽기(grafanaSeries)를 지나게 한다. 답은 질의마다 results.A에 들어갈 값이다.
function accountsAt(answers: Partial<Record<(typeof FLAGS)[number], unknown>>, status = 200) {
  const requests: { url: string; auth: string | null; body: { from: string; to: string; queries: { expr: string; instant: boolean; datasource: { uid: string } }[] } }[] = [];
  const send: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push({ url: String(url), auth: new Headers(init?.headers).get('authorization'), body });
    const flag = FLAGS.find(name => body.queries[0].expr.includes(`account_note_${name}[`))!;
    return new Response(JSON.stringify({ results: { A: answers[flag] ?? { status: 200, frames: [answer(0)] } } }), { status });
  };
  return { requests, source: accountSource({ datasource: 'victoriametrics', series: grafanaSeries({ base: 'http://grafana.fixture', token: 'fixture-token', send }) }) };
}
const frames = (...list: unknown[]) => ({ status: 200, frames: list });

test('계정 원본: 지표마다 질의 하나를 /read와 같은 자격으로 보내고, 0과 1을 제 이름의 값으로 읽음', async () => {
  const { source, requests } = accountsAt({});
  assert.deepEqual(await source.read(SLOT), { picked: false, expiring: false, unknown: false });
  assert.deepEqual(requests.map(({ body }) => body.queries.map(q => [q.expr, q.instant, q.datasource.uid])), FLAGS.map(flag =>
    [[`max(last_over_time(olive_supervisor_account_note_${flag}[5m]))`, true, 'victoriametrics']]));
  assert.ok(requests.every(({ url, auth, body }) => url === 'http://grafana.fixture/api/ds/query' && auth === 'Bearer fixture-token'
    && body.to === String(SLOT) && body.from === String(SLOT - 5 * MINUTE)));
  for (const flag of FLAGS) {
    assert.deepEqual(await accountsAt({ [flag]: frames(answer(1)) }).source.read(SLOT), { picked: false, expiring: false, unknown: false, [flag]: true });
  }
  assert.equal(accountQuery('picked'), 'max(last_over_time(olive_supervisor_account_note_picked[5m]))');
});

test('계정 원본: 셋 가운데 하나라도 비거나 0·1이 아니거나 계열이 여럿이거나 옛 응답이면 읽지 못함', async () => {
  const bad: [name: string, answer: unknown][] = [
    ['프레임 없음', frames()], ['칸 없는 프레임', frames({ schema: { fields: [] }, data: { values: [] } })],
    ['빈 값', frames({ ...answer(0), data: { values: [[], []] } })], ['null(NaN은 JSON에서 null)', frames(answer(null))],
    ['문자열 수', frames(answer('1'))], ['문자열 NaN', frames(answer('NaN'))], ['2', frames(answer(2))], ['0.5', frames(answer(0.5))], ['-1', frames(answer(-1))],
    ['라벨이 붙은 두 계열', frames(answer(0, { pod: 'a' }), answer(0, { pod: 'b' }))],
    ['창보다 앞선 시각', frames(answer(0, undefined, SLOT - 5 * MINUTE - 1))], ['미래 시각', frames(answer(0, undefined, SLOT + 1))],
    ['질의 오류', { status: 400, error: 'bad query' }], ['부분 응답', { ...frames(answer(0)), status: 206 }],
  ];
  for (const flag of FLAGS) for (const [name, value] of bad) {
    await assert.rejects(accountsAt({ [flag]: value }).source.read(SLOT), /unexpected_metric|grafana_query_failed/, `${flag} ${name}`);
  }
  await assert.rejects(accountsAt({}, 403).source.read(SLOT), /read_http_403/);
  await assert.rejects(accountsAt({}, 206).source.read(SLOT), /read_incomplete/);
});

// --- 밤사이 경보 원본 ---
const FROM = SLOT - BRIEFING.nightMs;
const sample = (alertname: string, severity: string, edge: 'first' | 'last', ts: number): Series => ({ labels: { alertname, severity, edge }, value: ts / 1000, at: SLOT });
const span = (alertname: string, severity: string, first: number, last: number) => [sample(alertname, severity, 'first', first), sample(alertname, severity, 'last', last)];
const heartbeat = span('Watchdog', 'none', FROM + 20_000, SLOT - 20_000);
const readNight = (series: Series[]) => alertSource({ datasource: 'victoriametrics', series: async () => series }).read(FROM, SLOT);

test('밤사이 경보: 울린 때와 풀린 때, 아직 울림, 창보다 먼저 시작함을 가르고 표에 없는 이름은 수로만 셈', async () => {
  assert.deepEqual(await readNight(heartbeat), quietNight);
  assert.deepEqual(await readNight([...heartbeat,
    ...span('AdGuardDown', 'critical', kst(23, 40, 15), kst(23, 45, 15)),
    ...span('KubePodCrashLooping', 'warning', kst(2, 10), SLOT - 30_000),
    ...span('NodeFilesystemAlmostFull', 'critical', FROM + 10_000, SLOT - 30_000),
    ...span('fixture-internal-alert', 'warning', kst(3, 0), SLOT - 30_000),
    ...span('Quiet', 'none', kst(3, 0), SLOT)]), {
    named: [{ label: 'AdGuard 멈춤', since: kst(23, 40, 15), until: kst(23, 45, 15) }, { label: '앱 재시작 반복', since: kst(2, 10), until: null },
      { label: '서버 디스크 부족', since: null, until: null }], others: { count: 1, ringing: 1 } });
});

test('밤사이 경보: 늘 울리는 경보가 안 보이거나 늦게 나타나거나 끊겼으면 경보 없음이 아니라 읽지 못함', async () => {
  for (const series of [[], span('Watchdog', 'none', FROM + 11 * MINUTE, SLOT), span('Watchdog', 'none', FROM, SLOT - 11 * MINUTE),
    span('AdGuardDown', 'critical', kst(2, 0), kst(3, 0))]) await assert.rejects(readNight(series), /alerts_unobserved/);
  // 경보와 함께 5분 전에 끊긴 수집은 "풀렸어요"의 근거가 아니다.
  await assert.rejects(readNight([...span('Watchdog', 'none', FROM + 20_000, SLOT - 5 * MINUTE), ...span('AdGuardDown', 'critical', kst(6, 50), SLOT - 5 * MINUTE)]), /alerts_unobserved/);
  const first = sample('AdGuardDown', 'critical', 'first', kst(2, 0));
  for (const partial of [[first], [first, sample('AdGuardDown', 'warning', 'last', kst(3, 0))],
    span('AdGuardDown', '', kst(2, 0), kst(3, 0)), span('AdGuardDown', 'critical', kst(2, 0), SLOT + MINUTE)]) {
    await assert.rejects(readNight([...heartbeat, ...partial]), /unexpected_metric/);
  }
});

test('밤사이 경보: 조회한 창 밖의 시각이 하나라도 오면 풀렸다고 하지 않고 읽지 못함', async () => {
  for (const [first, last] of [[FROM - 11 * HOUR, FROM - 10 * HOUR], [FROM - 2 * MINUTE, SLOT - 30_000], [kst(2, 0), SLOT + 1000]] as const) {
    await assert.rejects(readNight([...heartbeat, ...span('fixture-internal-alert', 'warning', first, last)]), /unexpected_metric/);
  }
  const stale = span('fixture-internal-alert', 'warning', kst(2, 0), kst(3, 0)).map(series => ({ ...series, at: FROM - HOUR }));
  await assert.rejects(readNight([...heartbeat, ...stale]), /unexpected_metric/);
  // 창 앞의 여유 안이어도, 한 질의의 길이보다 멀리 떨어진 표본들은 같은 질의의 답이 아니다.
  await assert.rejects(readNight([...span('Watchdog', 'none', FROM + 20_000, SLOT - 20_000),
    ...span('HomelabBotOutboxUnknown', 'warning', FROM - 50_000, FROM - 50_000)]), /unexpected_metric/);
  await assert.rejects(readNight(span('Watchdog', 'none', FROM - 30_001, SLOT - 30_000)), /unexpected_metric/);
  assert.deepEqual(await readNight(span('Watchdog', 'none', FROM - 30_000, SLOT - 30_000)), quietNight);
  // 저장소가 창을 30초 앞으로 옮겨 읽어도 늘 울리는 경보의 첫 표본은 이번 질의의 답이다.
  assert.deepEqual(await readNight(span('Watchdog', 'none', FROM - 30_000, SLOT - 45_000)), quietNight);
});

test('밤사이 경보: 쉬운 이름의 표는 경보 스레드의 허용 표와 같은 이름을 갖고 공개 검사를 지남', () => {
  assert.deepEqual(Object.keys(ALERT_LABELS).sort(), [...ALERT_THREAD_NAMES].sort());
  for (const label of Object.values(ALERT_LABELS)) assert.equal(assembledRisk(label, f.policy), null, label);
});

test('밤사이 경보: Grafana에 instant 질의 하나를 보내고 라벨이 든 프레임을 읽음, 오류 응답은 던짐', async () => {
  const requests: { url: string; auth: string | null; body: { queries: { expr: string; instant: boolean; datasource: { uid: string } }[] } }[] = [];
  const frame = (labels: Record<string, string>, value: number) => ({ schema: { fields: [{ name: 'Time', type: 'time' }, { name: 'Value', type: 'number', labels }] },
    data: { values: [[SLOT], [value]] } });
  let result: unknown = { status: 200, frames: heartbeat.map(({ labels, value }) => frame(labels, value)) };
  const send: typeof fetch = async (url, init) => {
    requests.push({ url: String(url), auth: new Headers(init?.headers).get('authorization'), body: JSON.parse(String(init?.body)) });
    return Response.json({ results: { A: result } });
  };
  const source = alertSource({ datasource: 'victoriametrics', series: grafanaSeries({ base: 'http://grafana.fixture', token: 'fixture-token', send }) });
  assert.deepEqual(await source.read(FROM, SLOT), quietNight);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.url, 'http://grafana.fixture/api/ds/query');
  assert.equal(requests[0]!.auth, 'Bearer fixture-token');
  assert.deepEqual(requests[0]!.body.queries.map(q => [q.expr, q.instant, q.datasource.uid]), [[alertsQuery(FROM, SLOT), true, 'victoriametrics']]);
  assert.ok(alertsQuery(FROM, SLOT).includes('ALERTS{alertstate="firing"}[43200s]'));
  result = { status: 400, error: 'bad query' };
  await assert.rejects(source.read(FROM, SLOT), /grafana_query_failed/);
  result = { status: 206, frames: heartbeat.map(({ labels, value }) => frame(labels, value)) };
  await assert.rejects(source.read(FROM, SLOT), /grafana_query_failed/);
  const partial = frame({ alertname: 'AdGuardDown', severity: 'critical', edge: 'first' }, 0);
  partial.data.values[1] = [];
  result = { status: 200, frames: [...heartbeat.map(({ labels, value }) => frame(labels, value)), partial] };
  await assert.rejects(source.read(FROM, SLOT), /unexpected_metric/);
  result = { status: 200, frames: [] };
  await assert.rejects(source.read(FROM, SLOT), /alerts_unobserved/);
});

// --- 기다리는 PR 원본 ---
test('기다리는 PR: 자격 없이 공개 저장소의 열린 PR만 읽고 초안은 빼며, 가득 찬 쪽·다른 저장소·오류는 읽지 못함', async () => {
  const item = (number: number, extra: Record<string, unknown> = {}) => ({ number, title: `변경 ${number}`, draft: false, created_at: '2027-01-14T00:00:00Z',
    base: { repo: { full_name: PULL_REPOSITORIES[0] } }, ...extra });
  const seen: { url: URL; headers: Headers }[] = [];
  let reply: () => Response = () => Response.json([item(1), item(2, { draft: true })]);
  const [source] = pullSources(async (url, init) => { seen.push({ url: new URL(String(url)), headers: new Headers(init?.headers) }); return reply(); });
  assert.equal(source!.repository, 'homelab');
  assert.deepEqual(await source!.read(), [{ number: 1, title: '변경 1', openedAt: Date.UTC(2027, 0, 14) }]);
  assert.deepEqual([seen[0]!.url.origin, seen[0]!.url.pathname, seen[0]!.url.searchParams.get('state')], ['https://api.github.com', '/repos/ukyi-app/homelab/pulls', 'open']);
  assert.equal(seen[0]!.headers.get('authorization'), null);
  reply = () => Response.json([]);
  assert.deepEqual(await source!.read(), []);
  for (const [bad, reason] of [
    [() => new Response('{}', { status: 403 }), /read_http_403/],
    [() => Response.json(Array.from({ length: 100 }, (_, i) => item(i + 1))), /too_many_pulls/],
    [() => Response.json([item(1, { base: { repo: { full_name: 'other/repo' } } })]), /unexpected_repository/],
    [() => Response.json([], { status: 206 }), /read_incomplete/],
    [() => Response.json([item(1)], { headers: { link: '<https://api.github.com/page2>; rel="next"' } }), /read_incomplete/],
    [() => Response.json({ message: 'x' }), /./],
  ] as const) { reply = bad; await assert.rejects(source!.read(), reason); }
});
