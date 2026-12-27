import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { ALERT_THREAD_NAMES } from '../src/alert-threads.js';
import { ALERT_LABELS, alertSource, alertsQuery } from '../src/briefing-alerts.js';
import { PULL_REPOSITORIES, pullSources } from '../src/briefing-pulls.js';
import { BRIEFING, BriefingScheduler, NOTHING_TO_TELL } from '../src/briefing.js';
import type { BriefingConfig, BriefingSources, Observation } from '../src/briefing.js';
import { alertPart, checkedPart, dailyNote, deliveryPart, pullPart } from '../src/daily-note.js';
import type { NightAlerts, OpenPull } from '../src/daily-note.js';
import { DiscordRejected } from '../src/contracts.js';
import { DiscordPublisher } from '../src/discord.js';
import { PAGE_SIZE } from '../src/format.js';
import { assembledRisk } from '../src/public-check.js';
import { grafanaSeries } from '../src/read-transports.js';
import type { Series } from '../src/read-transports.js';
import { fixture, localDatabase } from './helpers.js';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const SLOT = Date.UTC(2027, 0, 15, 23, 50); // 2027-01-16 08:50 KST
const ZONE = 'Asia/Seoul';
const kst = (hour: number, minute: number, day = 16) => Date.UTC(2027, 0, day, hour - 9, minute);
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
type World = { pulls: Record<string, OpenPull[] | Error>; night: NightAlerts | Error; observed: Record<string, Omit<Observation, 'observedAt'> | Error>; reads: number };
const fine = (): World => ({ pulls: { homelab: [], 'homelab-bot': [] }, night: quietNight,
  observed: { backup: { status: 'ok', summary: '' }, certificate: { status: 'ok', summary: '' },
    disk: { status: 'ok', summary: '' }, scheduled_job: { status: 'ok', summary: '' } }, reads: 0 });
function sourcesOf(world: World): BriefingSources {
  const give = <T>(value: T | Error): T => { world.reads++; if (value instanceof Error) throw value; return value; };
  const observed = (kind: 'backup' | 'certificate' | 'disk' | 'scheduled_job', label: string) =>
    ({ id: kind, kind, label, read: async () => ({ observedAt: f.now(), ...give(world.observed[kind]!) }) });
  return { pulls: Object.keys(world.pulls).map(repository => ({ repository, read: async () => give(world.pulls[repository]!) })),
    alerts: { read: async () => give(world.night) },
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
  world.observed.disk = { status: 'problem', summary: Array(3).fill('두 번째 디스크가 89% 찼고, 이 속도면 하루쯤 뒤에 여유가 10% 아래로 내려가요.').join(' ') };
  const scheduler = await start(world);
  at(SLOT + DAY); assert.equal(await scheduler.tick(), 'enqueued');
  const [content, ...rest] = await notes();
  assert.equal(rest.length, 0);
  assert.ok(content!.length <= PAGE_SIZE && !/\p{Cs}/u.test(content!), String(content!.length));
  assert.ok(content!.startsWith('**봐 주실 PR이 7개, 확인해 주실 것이 3개 있어요. 확인하지 못한 것도 1개 있어요.**'), content);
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
