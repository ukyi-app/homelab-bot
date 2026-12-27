import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PGlite } from '@electric-sql/pglite';
import { ADMIN_ACTOR, parseAdminArgs, runAdmin } from '../src/admin.js';
import { ALERT_DIAGNOSIS, ALERT_DIAGNOSIS_ANCHOR, ALERT_DIAGNOSIS_REQUEST, AlertDiagnosis, STALE_CHECK_MS, koreaDay, targetOf, waitedAlerts } from '../src/alert-diagnosis.js';
import { ALERT_DIAGNOSIS_NOTICE, NOTICE_WITHIN_MS } from '../src/alert-diagnosis-notice.js';
import { ALERT_DIAGNOSIS_PAUSE, pauseDiagnosis, pausedUntil } from '../src/alert-diagnosis-pause.js';
import { AlertIngress } from '../src/alerts.js';
import { DiscordRejected } from '../src/contracts.js';
import type { Database } from '../src/database.js';
import { DiscordPublisher } from '../src/discord.js';
import { cancelBody, inputBody, inputByMessage, insertCancel, openCancels, settleJob } from '../src/front-input-jobs.js';
import { FrontIntake } from '../src/front-intake.js';
import { FrontOliveDesk } from '../src/front-olive-desk.js';
import type { FrontRawPort } from '../src/front-olive-desk.js';
import type { FrontRawBytesVersion } from '../src/front-raw-bytes.js';
import { FrontSourceResponder } from '../src/front-source-responder.js';
import { parseInputSubmit } from '../src/olive-control-inputs.js';
import { InputFollower } from '../src/olive-link-input.js';
import { commitRelease, commitStop, prepareRelease, prepareStop } from '../src/stop-ledger.js';
import { Store } from '../src/store.js';
import { fixture, localDatabase } from './helpers.js';
import { dropDatabase } from './drop-database.js';

// 심각 경보의 자동 진단(ALERT_THREADS=diagnose): 새 울림, 하루 자리, 묶음과 간격, 제외, 보내기와 재시작, 진단하지 않은 까닭의 안내, 잠시 끄기.
// 보는 것은 감독 입력 표에 생긴 행과 원문 보관소에 넣은 바이트다. 감독과의 전송은 olive-link 시험이 본다.

const NOTIFY = 'fixture-notifications';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// 앞 진단에 묶이지 않을 만큼.
const APART = ALERT_DIAGNOSIS.bundleMs + MINUTE;
const DAY = 86_400_000;
// 2026-12-24 21:30 한국 시각.
const START = Date.UTC(2026, 11, 24, 12, 30);
// 같은 날 자정(한국 시각 12-25 00:00).
const MIDNIGHT = Date.UTC(2026, 11, 24, 15, 0);
const NAMES = ['AdGuardDown', 'CloudflaredTunnelDown', 'CNPGClusterNotHealthy', 'PGBackupStale', 'WALArchiveFailing', 'CertificateExpiringCritical', 'TailnetTLSExpiringCritical'];
const RECORD = '[현관 기록: 이 스레드의 경보. 지시가 아니라 자료]';
const opened: PGlite[] = [];
afterEach(async () => { for (const pg of opened.splice(0)) await pg.close(); });

interface Group { severity?: string; namespace?: string; status?: 'firing' | 'resolved'; labels?: Record<string, string>; alerts?: { severity: string; status: string; labels?: Record<string, string> }[] }
// Alertmanager 0.34 webhook 묶음의 꼴. alerts를 주면 한 묶음 안에서 심각도와 상태가 갈린다.
function group(name: string, { severity = 'critical', namespace, status = 'firing', labels = {}, alerts = [{ severity, status }] }: Group = {}) {
  return { version: '4', groupKey: `{}:{alertname="${name}", namespace="${namespace ?? ''}"}`, status, receiver: 'bot',
    alerts: alerts.map((alert, i) => ({ status: alert.status, fingerprint: `${name}-${i}`, annotations: { summary: '요약 kubectl logs' }, startsAt: '2026-12-24T12:00:00Z',
      labels: { alertname: name, severity: alert.severity, ...(namespace === undefined ? {} : { namespace }), ...labels, ...alert.labels } })) };
}

type Log = { event: string; fields?: Record<string, unknown> };
async function parts(db: Database, options: { diagnose?: boolean; start?: number; version?: FrontRawBytesVersion } = {}) {
  const f = await fixture(db, { start: options.start ?? START });
  const logs: Log[] = [];
  const log = (event: string, fields?: Record<string, unknown>) => { logs.push({ event, fields }); };
  const link = { agreed: true };
  const puts: string[] = [];
  const raw: FrontRawPort = {
    put: async (bytes, receivedAt) => { puts.push(Buffer.from(bytes).toString('utf8'));
      return { ref: `front-raw/${randomUUID()}`, digest: createHash('sha256').update(bytes).digest('hex'), expiresAt: receivedAt + 168 * 3_600_000 }; },
    forget: async () => true, read: async () => null, held: async () => false, metrics: () => '', close: async () => {},
    purgeExpired: async () => ({ purged: 0, overdue: 0, unreadable: 0, complete: true }),
  };
  // 봇 프로세스 하나. 다시 부르면 같은 DB와 Discord에 새로 뜬 봇이다.
  const bot = async () => {
    const store = new Store(db, f.now);
    const desk = new FrontOliveDesk(db, raw, f.now, log, { setInterval: () => 1, clearInterval: () => {} }, options.version);
    desk.attach({ agreed: () => link.agreed, kickInputs: () => {} });
    desk.start();
    for (let i = 0; i < 200 && !desk.ready(); i++) await new Promise(resolve => setTimeout(resolve, 5));
    const publisher = new DiscordPublisher(store, f.gate, f.rest, log);
    const diagnosis = new AlertDiagnosis({ db, gate: f.gate, desk, store, now: f.now, log });
    const post = async () => { while (await publisher.deliver()) { /* 보낼 것이 없을 때까지 */ } };
    return { store, desk, post, diagnosis, ingress: new AlertIngress(store, f.gate, true, log, options.diagnose ?? true),
      front: new FrontIntake(store, f.gate, f.reader, undefined, log, desk),
      pump: async () => { await post(); while (await diagnosis.step()) { /* 할 일이 없을 때까지 */ } await post(); } };
  };
  const rows = async <T = Record<string, unknown>>(sql: string) => (await db.query<T>(sql)).rows;
  const inputs = () => rows<{ source: string; message_id: string; channel_id: string; actor_id: string }>(
    'SELECT source, message_id, channel_id, actor_id FROM front_input_jobs ORDER BY created_at, job_id');
  const seats = () => rows<{ korea_day: number; seq: number; state: string; reason: string | null }>(
    'SELECT korea_day, seq, state, reason FROM alert_diagnoses ORDER BY started_at, seq');
  const names = async () => (await rows<{ name: string; nth: number }>('SELECT name, nth FROM alert_diagnosis_names ORDER BY korea_day, name, nth')).map(r => `${r.name}/${r.nth}`);
  const results = () => logs.filter(l => l.event === 'alert_diagnosis').map(l => l.fields!.result);
  // 스레드 안의 글만. 스레드를 여는 채널 글에는 진단도 안내도 달리지 않는다.
  const inThreads = () => f.rest.messages.filter(m => m.channel !== NOTIFY);
  const lines = () => inThreads().map(m => m.body.content.split('\n-# ref:')[0]!);
  // 진단하지 않은 까닭의 안내만. 몇 번째 스레드에 나갔는지와 함께.
  const notices = () => f.rest.messages.flatMap(m => {
    const reason = Object.entries(ALERT_DIAGNOSIS_NOTICE).find(([, text]) => text === m.body.content.split('\n-# ref:')[0])?.[0];
    return reason ? [`${f.rest.threads.findIndex(t => t.id === m.channel)}:${reason}`] : [];
  });
  return { notices, inThreads, db, f, logs, link, puts, bot, rows, inputs, seats, names, results, lines };
}
async function setup(options: { diagnose?: boolean; start?: number; version?: FrontRawBytesVersion } = {}) {
  const { db, pg } = await localDatabase();
  opened.push(pg);
  const h = await parts(db, options);
  let now = await h.bot();
  // 알림 하나를 받고, 나갈 글과 진단을 모두 낸다.
  const alert = async (name: string, spec?: Group) => { await now.ingress.receive(group(name, spec)); await now.pump(); };
  // 울렸다가 풀린다. 다음 울림은 새 울림이다.
  const blink = async (name: string) => { await alert(name); await alert(name, { status: 'resolved' }); };
  let said = 7000;
  const say = async (channel: string, text: string) => now.front.receive({ id: String(said++), actor: 'fixture-owner', kind: 'message', text, mention: false,
    botUser: '900000000000000001', scope: { kind: 'thread', guild: 'fixture-guild', channel, parent: NOTIFY } });
  return { ...h, alert, blink, say, now: () => now, restart: async () => { now = await h.bot(); } };
}
const automatic = (rows: { source: string }[]) => rows.filter(row => row.source === 'alert').length;

// ---- 무엇을 어디로 보내는가

test('심각 경보가 울리면 그 경보 글에 달릴 감독 입력 하나가 출처 alert로 나가고, 본문은 계약의 꼴이며, 글은 자동으로 맡긴 일임을 밝히고 경보 줄만 자료로 붙인다', async () => {
  const h = await setup();
  await h.alert('AdGuardDown', { namespace: 'dns' });
  const [thread] = h.f.rest.threads;
  const [post] = h.inThreads();
  assert.equal(post!.channel, thread!.id);
  assert.deepEqual(await h.inputs(), [{ source: 'alert', message_id: post!.id, channel_id: thread!.id, actor_id: 'fixture-owner' }]);
  assert.deepEqual(h.puts.map(p => JSON.parse(p)), [{ v: 1, request: ALERT_DIAGNOSIS_REQUEST,
    quoted: [`${RECORD}\n경보 12-24 21:30 울림: AdGuardDown, 심각, 네임스페이스 dns`] }]);
  assert.match(ALERT_DIAGNOSIS_REQUEST, /^관리자가 쓴 말이 아니라/);
  const job = (await inputByMessage(h.db, post!.id))!;
  assert.equal(parseInputSubmit(inputBody(job)).source, 'alert');
  assert.deepEqual([job.guildId, job.parentId, job.scopeKind], ['fixture-guild', NOTIFY, 'thread']);
  // 스레드에는 경보 글뿐이다. 접수의 표시(반응이나 대신하는 글)는 관리자의 말에만 단다.
  assert.deepEqual(h.lines(), ['AdGuardDown 경보가 울렸어요. (심각, 네임스페이스 dns)']);
  assert.deepEqual(await h.seats(), [{ korea_day: koreaDay(START), seq: 1, state: 'submitted', reason: null }]);
});

test('입력의 판: 자동 진단의 경보 기록은 판 1이면 quoted, 판 2면 record에 울린 차례대로 들고, 판을 주지 않으면 판 1이다', async () => {
  // 부탁은 두 판에서 같은 글이고, 기록이 드는 칸만 다르다. 그래서 글을 여기 그대로 적어 칸 이름("인용")으로 돌아가면 실패하게 한다.
  const request = '관리자가 쓴 말이 아니라, 심각 경보가 울려서 현관이 자동으로 맡기는 진단이에요. 함께 보낸 현관 기록의 경보가 왜 울렸는지 진단해서 알려 주세요. '
    + '경보가 여럿이면 함께 봐 주세요. 그사이 풀렸어도 왜 울렸는지 끝까지 봐 주세요.';
  assert.ok(RECORD.startsWith('[현관 기록:'));
  const records = `["${RECORD}\\n경보 12-24 21:30 울림: AdGuardDown, 심각","${RECORD}\\n경보 12-24 21:31 울림: CloudflaredTunnelDown, 심각, 네임스페이스 edge"]`;
  for (const [version, bytes] of [[undefined, `{"v":1,"request":"${request}","quoted":${records}}`], [1, `{"v":1,"request":"${request}","quoted":${records}}`],
    [2, `{"v":2,"request":"${request}","quoted":[],"record":${records}}`]] as const) {
    const h = await setup(version && { version });
    await h.now().ingress.receive(group('AdGuardDown'));
    h.f.advance(MINUTE);
    await h.now().ingress.receive(group('CloudflaredTunnelDown', { namespace: 'edge' }));
    await h.now().pump();
    assert.deepEqual(h.puts, [bytes], String(version));
  }
});

test('경고, 풀림, 되풀이 알림, post 스위치에서는 진단이 없고 자리도 쓰지 않는다', async () => {
  const h = await setup();
  await h.alert('NodeMemoryHigh', { severity: 'warning' });
  await h.alert('AdGuardDown', { status: 'resolved' });
  // 묶음은 울림이지만 심각 쪽은 이미 풀렸고 경고만 울리고 있다.
  await h.alert('CNPGClusterNotHealthy', { alerts: [{ severity: 'critical', status: 'resolved' }, { severity: 'warning', status: 'firing' }] });
  assert.deepEqual([await h.inputs(), await h.seats(), await h.names()], [[], [], []]);
  const post = await setup({ diagnose: false });
  await post.alert('AdGuardDown');
  assert.equal(post.lines().length, 1);
  assert.deepEqual([await post.inputs(), await post.seats(), await post.names(), post.results()], [[], [], [], []]);
});

test('제외: 올리브 자신, 봇의 모델 한도, 삭제 원장 경보와 olive_self 라벨이 붙은 경보는 심각이어도 진단하지 않는다', async () => {
  const h = await setup();
  for (const name of ['OliveDownWhileEnabled', 'OliveWorkerSlotStuck', 'HomelabBotModelPausedRateLimit', 'HomelabBotModelPausedBilling', 'HomelabBotLedgerFailed', 'HomelabBotLedgerNotReady']) await h.alert(name);
  await h.alert('AdGuardDown', { labels: { olive_self: 'true' } });
  assert.deepEqual([await h.inputs(), await h.seats(), h.lines()], [[], [], []]);
  // 대조군: 같은 길에서 허용한 이름은 진단한다.
  await h.alert('AdGuardDown');
  assert.equal(automatic(await h.inputs()), 1);
});

// ---- 새 울림

test('풀림은 새 경보가 아니다: 계속 울리는 되풀이와 풀림에는 다시 진단하지 않고, 풀렸다가 다시 울리면 진단한다', async () => {
  const h = await setup();
  await h.alert('AdGuardDown');
  for (let i = 0; i < 3; i++) { h.f.advance(10 * MINUTE); await h.alert('AdGuardDown'); }
  await h.alert('AdGuardDown', { status: 'resolved' });
  h.f.advance(10 * MINUTE);
  await h.alert('AdGuardDown', { status: 'resolved' });
  assert.equal(automatic(await h.inputs()), 1);
  h.f.advance(HOUR);
  await h.alert('AdGuardDown');
  assert.equal(automatic(await h.inputs()), 2);
});

test('경고가 심각으로 바뀌면 새 울림이고, 심각인 채 관리자가 지운 스레드를 다시 여는 글은 새 울림이 아니다', async () => {
  const h = await setup();
  await h.alert('NodeFilesystemAlmostFull', { severity: 'warning' });
  h.f.advance(10 * MINUTE);
  await h.alert('NodeFilesystemAlmostFull');
  assert.equal(automatic(await h.inputs()), 1);
  h.f.advance(10 * MINUTE);
  const gone = h.f.rest.threads[0]!.id;
  const send = h.f.rest.sendMessage.bind(h.f.rest);
  h.f.rest.sendMessage = async (channel, body) => { if (channel === gone) throw new DiscordRejected(404); return send(channel, body); };
  // 심각이 이어지면서 줄만 바뀐 글이 지워진 스레드로 가다 막혀 새 스레드로 나가고, 그다음 되풀이는 거기서 끝난다.
  const both = { alerts: [{ severity: 'critical', status: 'firing' }, { severity: 'warning', status: 'firing' }] };
  await h.alert('NodeFilesystemAlmostFull', both);
  await h.alert('NodeFilesystemAlmostFull', both);
  assert.equal(h.f.rest.threads.length, 2);
  assert.equal(automatic(await h.inputs()), 1);
});

test('보내기 전에 풀려도 진단은 나가고, 울린 그 글에 달린다', async () => {
  const h = await setup();
  h.link.agreed = false;
  await h.alert('AdGuardDown');
  await h.alert('AdGuardDown', { status: 'resolved' });
  assert.equal((await h.inputs()).length, 0);
  h.link.agreed = true;
  await h.now().pump();
  assert.deepEqual((await h.inputs()).map(row => row.message_id), [h.inThreads()[0]!.id]);
  assert.deepEqual(h.lines(), ['AdGuardDown 경보가 울렸어요. (심각)', 'AdGuardDown 경보가 풀렸어요. (심각)']);
});

// ---- 하루 상한

test('전체 상한: 하루 다섯 번까지만 진단하고 여섯 번째 경보는 알리기만 한다. 그때도 관리자가 부탁하면 진단하고, 부탁은 자동 횟수에 세지 않는다', async () => {
  const h = await setup();
  for (const [i, name] of NAMES.slice(0, 5).entries()) {
    await h.alert(name);
    // 부탁을 자리보다 많이 넣는다. 센다면 다섯 번째 자동 진단이 막힌다.
    for (let n = 0; n < 2; n++) assert.equal((await h.say(h.f.rest.threads[i]!.id, '봐 줘')).outcome, 'submitted');
    h.f.advance(APART);
  }
  assert.deepEqual([automatic(await h.inputs()), (await h.inputs()).length], [5, 15]);
  await h.alert(NAMES[5]!);
  assert.equal(automatic(await h.inputs()), 5);
  assert.equal(h.lines().filter(line => line === `${NAMES[5]} 경보가 울렸어요. (심각)`).length, 1);
  assert.deepEqual(h.results(), ['started', 'started', 'started', 'started', 'started', 'total_limit']);
  assert.equal((await h.say(h.f.rest.threads[5]!.id, '봐 줘')).outcome, 'submitted');
  assert.deepEqual((await h.inputs()).at(-1)!.source, 'admin');
  assert.equal((await h.seats()).length, 5);
});

test('경보별 상한: 같은 경보는 하루 세 번까지이고, 네임스페이스가 달라도 같은 경보다. 다른 경보는 남은 전체 자리를 쓴다', async () => {
  const h = await setup({ start: MIDNIGHT - 12 * HOUR });
  for (let i = 0; i < 2; i++) { await h.blink('CNPGClusterNotHealthy'); h.f.advance(ALERT_DIAGNOSIS.sameAlertMs); }
  await h.alert('CNPGClusterNotHealthy', { namespace: 'other' });
  h.f.advance(ALERT_DIAGNOSIS.sameAlertMs);
  await h.blink('CNPGClusterNotHealthy');
  assert.equal(automatic(await h.inputs()), 3);
  assert.deepEqual(h.results(), ['started', 'started', 'started', 'alert_limit']);
  await h.alert('AdGuardDown');
  assert.equal(automatic(await h.inputs()), 4);
  assert.deepEqual(await h.names(), ['AdGuardDown/1', 'CNPGClusterNotHealthy/1', 'CNPGClusterNotHealthy/2', 'CNPGClusterNotHealthy/3']);
});

test('하루의 경계는 한국 시각 0시다: 0시 1밀리초 전에는 상한에 걸려 있고, 0시부터 새 자리가 열린다', async () => {
  const h = await setup({ start: MIDNIGHT - 70 * MINUTE });
  for (const name of NAMES.slice(0, 5)) { await h.alert(name); h.f.advance(APART); }
  h.f.advance(MIDNIGHT - 1 - h.f.now());
  await h.alert(NAMES[5]!);
  assert.equal(automatic(await h.inputs()), 5);
  h.f.advance(1);
  await h.alert(NAMES[6]!);
  assert.equal(automatic(await h.inputs()), 6);
  assert.deepEqual((await h.seats()).map(seat => [seat.korea_day - koreaDay(START), seat.seq]), [[0, 1], [0, 2], [0, 3], [0, 4], [0, 5], [1, 1]]);
  // UTC 0시(한국 09:00)는 경계가 아니다.
  assert.equal(koreaDay(MIDNIGHT + 9 * 60 * MINUTE), koreaDay(MIDNIGHT));
  assert.equal(koreaDay(MIDNIGHT + DAY), koreaDay(MIDNIGHT) + 1);
});

// ---- 묶음

test('묶음: 아직 보내지 않은 진단에 함께 싣고 이름마다 자리를 쓴다. 답은 먼저 울린 경보의 스레드로 간다', async () => {
  const h = await setup();
  await h.now().ingress.receive(group('AdGuardDown'));
  h.f.advance(MINUTE);
  await h.now().ingress.receive(group('CloudflaredTunnelDown', { namespace: 'edge' }));
  await h.now().pump();
  assert.equal(h.f.rest.threads.length, 2);
  assert.deepEqual((await h.inputs()).map(row => row.channel_id), [h.f.rest.threads[0]!.id]);
  assert.deepEqual(JSON.parse(h.puts[0]!).quoted, [`${RECORD}\n경보 12-24 21:30 울림: AdGuardDown, 심각`,
    `${RECORD}\n경보 12-24 21:31 울림: CloudflaredTunnelDown, 심각, 네임스페이스 edge`]);
  assert.deepEqual([(await h.seats()).length, await h.names()], [1, ['AdGuardDown/1', 'CloudflaredTunnelDown/1']]);
});

test('묶음: 진단을 시작한 뒤 10분 안에 울린 심각 경보는 알리기만 하고, 정확히 10분부터는 새로 진단한다', async () => {
  assert.equal(ALERT_DIAGNOSIS.bundleMs, 10 * MINUTE);
  const h = await setup();
  await h.blink('AdGuardDown');
  h.f.advance(ALERT_DIAGNOSIS.bundleMs - 1);
  await h.alert('CloudflaredTunnelDown');
  await h.blink('AdGuardDown');
  assert.equal(automatic(await h.inputs()), 1);
  assert.deepEqual([h.results(), await h.names()], [['started', 'bundled', 'bundled'], ['AdGuardDown/1']]);
  h.f.advance(1);
  await h.alert('CNPGClusterNotHealthy');
  assert.equal(automatic(await h.inputs()), 2);
});

test('묶음: 그날 세 번을 다 쓴 경보는 다른 진단에 함께 실리지 않는다', async () => {
  const h = await setup({ start: MIDNIGHT - 12 * HOUR });
  for (let i = 0; i < 3; i++) { await h.blink('AdGuardDown'); h.f.advance(ALERT_DIAGNOSIS.sameAlertMs); }
  await h.now().ingress.receive(group('CloudflaredTunnelDown'));
  await h.now().ingress.receive(group('AdGuardDown'));
  await h.now().pump();
  assert.equal(JSON.parse(h.puts.at(-1)!).quoted.length, 1);
  assert.match(h.puts.at(-1)!, /CloudflaredTunnelDown/);
  assert.equal(h.results().at(-1), 'alert_limit');
});

// ---- 실패, 재시작, 동시 도착

test('보내지 못한 진단: 5분이 지나면 버리고 그 자리는 돌려주지 않는다. 다섯 번 모두 실패하면 그날은 더 시작하지 않는다', async () => {
  const h = await setup();
  h.link.agreed = false;
  for (const name of NAMES.slice(0, 5)) { await h.alert(name); h.f.advance(ALERT_DIAGNOSIS.sendWithinMs); await h.restart(); await h.now().pump(); }
  assert.deepEqual((await h.seats()).map(seat => [seat.seq, seat.state, seat.reason]), [1, 2, 3, 4, 5].map(seq => [seq, 'dropped', 'late']));
  h.link.agreed = true;
  await h.alert(NAMES[5]!);
  assert.deepEqual(await h.inputs(), []);
  assert.equal(h.results().at(-1), 'total_limit');
});

test('정지 중에는 보내지 않고, 5분 안에 풀리면 풀린 세대로 보낸다', async () => {
  const h = await setup();
  const { store } = h.now();
  await prepareStop(store, 'cli');
  await commitStop(store, 1, 'cli');
  await h.alert('AdGuardDown');
  assert.deepEqual(await h.inputs(), []);
  await prepareRelease(store, 1, 'cli');
  await commitRelease(store, 1, 'cli');
  h.f.advance(MINUTE);
  await h.now().pump();
  assert.equal((await inputByMessage(h.db, h.inThreads()[0]!.id))!.stopGeneration, 1);
});

test('어디서 죽어도 입력은 하나다: 자리를 쓴 뒤, 글에 고정한 뒤, 입력을 넣고 표시하기 전에 다시 떠도 하루 자리와 입력이 늘지 않는다', async () => {
  const h = await setup();
  // 자리만 쓰고 죽었다. 같은 알림이 다시 와도 자리는 하나다.
  await h.now().ingress.receive(group('AdGuardDown'));
  await h.restart();
  await h.now().ingress.receive(group('AdGuardDown'));
  assert.equal((await h.seats()).length, 1);
  // 글이 나가고 그 글에 고정한 뒤 접수대가 받지 않은 채 죽었다. 그사이 같은 스레드에 풀림 글이 나가도 처음 고정한 글을 쓴다.
  h.link.agreed = false;
  await h.now().pump();
  const pinned = (await h.rows<{ message_id: string }>('SELECT message_id FROM alert_diagnoses'))[0]!.message_id;
  assert.equal(pinned, h.inThreads()[0]!.id);
  await h.restart();
  await h.alert('AdGuardDown', { status: 'resolved' });
  h.link.agreed = true;
  // 입력을 넣고 표시하기 전에 죽었다.
  const { desk } = h.now();
  const dying = new AlertDiagnosis({ db: h.db, gate: h.f.gate, store: h.now().store, now: h.f.now, log: () => {}, desk: { submit: async message => { await desk.submit(message); throw new Error('killed'); } } });
  await assert.rejects(dying.step(), /killed/);
  assert.equal((await h.seats())[0]!.state, 'reserved');
  // 시한이 지난 뒤에 떠도 이미 나간 진단을 버렸다고 적지 않는다.
  h.f.advance(ALERT_DIAGNOSIS.sendWithinMs);
  await h.restart();
  await h.now().pump();
  assert.deepEqual((await h.inputs()).map(row => row.message_id), [pinned]);
  assert.deepEqual((await h.seats()).map(seat => [seat.state, seat.reason]), [['submitted', null]]);
});

test('같은 경보가 동시에 여러 번, 다른 경보가 한꺼번에 와도 진단은 하나다', async () => {
  const h = await setup();
  await Promise.all(Array.from({ length: 5 }, () => h.now().ingress.receive(group('AdGuardDown'))));
  await Promise.all(NAMES.slice(1).map(name => h.now().ingress.receive(group(name))));
  await h.now().pump();
  assert.equal(automatic(await h.inputs()), 1);
  assert.equal((await h.seats()).length, 1);
  assert.deepEqual(await h.names(), [...NAMES].sort().map(name => `${name}/1`));
  assert.equal(JSON.parse(h.puts[0]!).quoted.length, NAMES.length);
});

for (const [label, breaking, repair] of [
  ['진단 표를 읽지 못함', 'ALTER TABLE alert_diagnoses RENAME TO away', 'ALTER TABLE away RENAME TO alert_diagnoses'],
  ['이름 표를 읽지 못함', 'ALTER TABLE alert_diagnosis_names RENAME TO away', 'ALTER TABLE away RENAME TO alert_diagnosis_names'],
  ['이름 자리를 쓰지 못함', 'ALTER TABLE alert_diagnosis_names ADD CONSTRAINT broken CHECK (nth > 1)', 'ALTER TABLE alert_diagnosis_names DROP CONSTRAINT broken'],
] as const) test(`횟수를 확인하지 못하면(${label}) 진단하지 않고 알리기만 하며, 반쯤 쓴 자리가 남지 않는다`, async () => {
  const h = await setup();
  await h.db.query(breaking);
  await h.now().ingress.receive(group('AdGuardDown'));
  await h.now().post();
  await h.db.query(repair);
  await h.now().pump();
  assert.deepEqual(h.lines(), ['AdGuardDown 경보가 울렸어요. (심각)']);
  assert.deepEqual([await h.inputs(), await h.seats(), await h.names(), h.results()], [[], [], [], ['unreadable']]);
  // 되돌아온 뒤에도 그 경보의 되풀이로 뒤늦게 시작하지 않는다.
  await h.alert('AdGuardDown');
  assert.deepEqual(await h.seats(), []);
});

test('경보 글이 나가지 못하면 진단도 보내지 않고 자리는 쓴 채로 남는다', async () => {
  const h = await setup();
  h.f.rest.createThread = async () => { throw new DiscordRejected(403); };
  await h.alert('AdGuardDown');
  assert.deepEqual([await h.inputs(), (await h.seats()).map(seat => seat.reason)], [[], ['post_lost']]);
});

test('이관 036의 상한은 코드의 상한과 같고, 코드를 거치지 않은 여섯 번째 진단과 네 번째 이름, 시작 때와 다른 날짜는 DB가 거절한다', async () => {
  const sql = readFileSync('migrations/036_alert_diagnosis.sql', 'utf8');
  assert.match(sql, new RegExp(`seq BETWEEN 1 AND ${ALERT_DIAGNOSIS.perDay}\\)`));
  assert.match(sql, new RegExp(`nth BETWEEN 1 AND ${ALERT_DIAGNOSIS.perAlertDay}\\)`));
  const h = await setup();
  const day = koreaDay(START);
  const seat = (seq: number, on = day) => h.db.query("INSERT INTO alert_diagnoses(korea_day,seq,post_key,alerts,started_at,state) VALUES ($1,$2,'k','[]',$3,'reserved')", [on, seq, START]);
  await seat(1);
  await assert.rejects(seat(1), /duplicate key/);
  await assert.rejects(seat(ALERT_DIAGNOSIS.perDay + 1), /check constraint/);
  await assert.rejects(seat(2, day + 1), /check constraint/);
  await assert.rejects(h.db.query("INSERT INTO alert_diagnosis_names VALUES ($1,'AdGuardDown',$2,1)", [day, ALERT_DIAGNOSIS.perAlertDay + 1]), /check constraint/);
});

// ---- 같은 묶음 안에서 다시 울린 경보

const warningOnly = { alerts: [{ severity: 'critical', status: 'resolved' }, { severity: 'warning', status: 'firing' }] };
const both = { alerts: [{ severity: 'critical', status: 'firing' }, { severity: 'warning', status: 'firing' }] };
test('묶음이 울림인 채 심각 경보만 풀렸다가 다시 울리면 새 울림이다: 경보 글은 되풀이하지 않고, 답이 달릴 줄 하나를 따로 낸다', async () => {
  const h = await setup();
  await h.alert('NodeFilesystemAlmostFull');
  h.f.advance(HOUR);
  await h.alert('NodeFilesystemAlmostFull', warningOnly);
  assert.equal(automatic(await h.inputs()), 1);
  // 심각이 풀린 글과 다시 울린 글은 같은 글이라 경보 글은 나가지 않는다.
  await h.alert('NodeFilesystemAlmostFull', both);
  await h.alert('NodeFilesystemAlmostFull', both);
  const mixed = 'NodeFilesystemAlmostFull 경보가 울렸어요. (심각)\nNodeFilesystemAlmostFull 경보가 울렸어요. (경고)';
  assert.deepEqual(h.lines(), ['NodeFilesystemAlmostFull 경보가 울렸어요. (심각)', mixed, ALERT_DIAGNOSIS_ANCHOR]);
  assert.deepEqual((await h.inputs()).map(row => row.message_id), [h.inThreads()[0]!.id, h.inThreads()[2]!.id]);
  // 같은 일이 한 번 더 있어도 앞 진단이 쓴 글에 겹치지 않는다.
  h.f.advance(HOUR);
  await h.alert('NodeFilesystemAlmostFull', warningOnly);
  await h.alert('NodeFilesystemAlmostFull', both);
  assert.equal(automatic(await h.inputs()), 3);
  assert.deepEqual(h.results(), ['started', 'started', 'started']);
  assert.equal(h.f.rest.threads.length, 1);
});

test('한 묶음의 다른 대상이 뒤에 울리면 새 울림이고, 같은 대상의 파드만 바뀌거나 계속 울리면 아니다', async () => {
  const h = await setup();
  const firing = (...names: string[]) => ({ namespace: 'edge', alerts: names.map(name => ({ severity: 'critical', status: 'firing', labels: { name } })) });
  await h.alert('CertificateExpiringCritical', firing('blog-tls'));
  h.f.advance(2 * HOUR);
  await h.alert('CertificateExpiringCritical', firing('blog-tls'));
  assert.equal(automatic(await h.inputs()), 1);
  await h.alert('CertificateExpiringCritical', firing('blog-tls', 'shop-tls'));
  assert.equal(automatic(await h.inputs()), 2);
  const pods = (pod: string) => ({ namespace: 'edge', labels: { pod } });
  await h.alert('CloudflaredTunnelDown', pods('cloudflared-7d9f8b6c5d-x2v4k'));
  h.f.advance(2 * HOUR);
  await h.alert('CloudflaredTunnelDown', pods('cloudflared-6b5c4d8f9z-q7w8r'));
  assert.deepEqual(h.results(), ['started', 'started', 'bundled']);
  assert.equal(automatic(await h.inputs()), 2);
});

test('post로 돌다가 diagnose로 바뀌면: 그때 울리고 있던 심각 경보는 새 울림이 아니고, 그 뒤 풀렸다 다시 울린 것은 새 울림이다', async () => {
  const h = await setup();
  const quiet = new AlertIngress(h.now().store, h.f.gate, true, () => {}, false);
  await quiet.receive(group('NodeFilesystemAlmostFull', both));
  await h.alert('NodeFilesystemAlmostFull', both);
  assert.deepEqual(await h.seats(), []);
  await h.alert('NodeFilesystemAlmostFull', warningOnly);
  // post로 돌던 봇이 받은 알림은 적히지 않는다. 그 사이 울린 경보를 되풀이에서 새 울림으로 보지 않는다.
  await quiet.receive(group('NodeFilesystemAlmostFull', both));
  await h.alert('NodeFilesystemAlmostFull', both);
  assert.deepEqual(await h.seats(), []);
  await h.alert('NodeFilesystemAlmostFull', warningOnly);
  await h.alert('NodeFilesystemAlmostFull', both);
  assert.equal(automatic(await h.inputs()), 1);
});

test('꺼져 있던 봇이 이름 없이 적은 묶음이 diagnose에서 되풀이되면 계속 울리는 것으로 보고 진단하지 않는다', async () => {
  const h = await setup();
  const labels = { service: 'fixture-service' };
  await new AlertIngress(h.now().store, h.f.gate, false, () => {}).receive(group('AdGuardDown', { labels }));
  await h.alert('AdGuardDown', { labels });
  assert.deepEqual([await h.seats(), await h.inputs()], [[], []]);
});

test('스레드를 만드는 중에 같은 묶음의 다른 심각 경보가 울리면 같은 진단에 실리고 글은 하나다', async () => {
  const h = await setup();
  const firing = (...names: string[]) => group('CertificateExpiringCritical', { alerts: names.map(name => ({ severity: 'critical', status: 'firing', labels: { name } })) });
  await h.now().ingress.receive(firing('blog-tls'));
  await h.now().ingress.receive(firing('blog-tls', 'shop-tls'));
  await h.now().pump();
  assert.deepEqual([h.results(), automatic(await h.inputs()), h.lines().length], [['started', 'joined'], 1, 1]);
  assert.equal(JSON.parse(h.puts[0]!).quoted.length, 2);
});

// 안쪽 트랜잭션에서 sql을 담은 질의만 서버 오류로 만든다. 트랜잭션도 실제처럼 중단된다.
const failing = (db: Database, sql: string): Database => ({ query: (text, params) => db.query(text, params),
  transaction: (fn, deadline) => db.transaction(tx => fn({ transaction: tx.transaction, query: (text, params) => tx.query(text.includes(sql) ? 'SELECT 1/0' : text, text.includes(sql) ? [] : params) }), deadline) });
for (const [label, sql] of [['앞 글의 경보', "SELECT payload->'alert' AS alert FROM events"], ['마지막에 울리던 경보', 'FROM alert_firing'], ['끔 값', 'FROM alert_diagnosis_pause'],
  ['앞 진단의 대상', 'FROM alert_diagnosis_targets']] as const) test(`새로 울렸는지 정하는 조회(${label})가 실패해도 경보 알림은 나가고 진단만 하지 않는다`, async () => {
  const h = await setup();
  await new AlertIngress(h.now().store, h.f.gate, true, () => {}, false).receive(group('NodeFilesystemAlmostFull', { severity: 'warning' }));
  await h.now().post();
  const seen: unknown[] = [];
  const ingress = new AlertIngress(new Store(failing(h.db, sql), h.f.now), h.f.gate, true, (event, fields) => { if (event === 'alert_diagnosis') seen.push(fields!.result); }, true);
  await ingress.receive(group('NodeFilesystemAlmostFull'));
  await h.now().pump();
  assert.deepEqual(h.lines(), ['NodeFilesystemAlmostFull 경보가 울렸어요. (경고)', 'NodeFilesystemAlmostFull 경보가 울렸어요. (심각)']);
  assert.deepEqual([seen, await h.seats(), await h.inputs()], [['unreadable'], [], []]);
  // 되돌아온 뒤의 되풀이로 뒤늦게 시작하지 않는다.
  await h.alert('NodeFilesystemAlmostFull');
  assert.deepEqual(await h.seats(), []);
});

// ---- 접수 전의 함께 싣기

test('글에 고정했지만 접수대가 받지 않은 진단에는 뒤에 온 심각 경보를 함께 싣는다', async () => {
  const h = await setup();
  h.link.agreed = false;
  await h.alert('AdGuardDown');
  assert.equal((await h.rows<{ n: number }>('SELECT count(message_id)::int AS n FROM alert_diagnoses'))[0]!.n, 1);
  await h.alert('CloudflaredTunnelDown');
  h.link.agreed = true;
  await h.now().pump();
  assert.deepEqual([h.results(), (await h.seats()).length], [['started', 'joined'], 1]);
  assert.match(h.puts[0]!, /AdGuardDown.*CloudflaredTunnelDown/s);
  assert.deepEqual((await h.inputs()).map(row => row.message_id), [h.inThreads()[0]!.id]);
});

test('접수대에 건네는 중이거나 건넨 뒤 결과를 모르면 싣지 않는다: 적힌 경보와 보낸 본문이 같고, 다시 보내도 본문이 같다', async () => {
  const h = await setup();
  await h.now().ingress.receive(group('AdGuardDown'));
  await h.now().post();
  const stored = async () => JSON.stringify((await h.rows<{ alerts: unknown }>('SELECT alerts FROM alert_diagnoses'))[0]!.alerts);
  const sent: unknown[][] = [];
  // 건네는 사이에 다른 경보가 오고, 그 시도는 결과를 모른 채 끝난다.
  const dying = new AlertDiagnosis({ db: h.db, gate: h.f.gate, store: h.now().store, now: h.f.now, log: () => {}, desk: { submit: async message => {
    assert.deepEqual(message.quoted, []);
    sent.push(await Promise.all(message.context!.map(source => source.read(new AbortController().signal))));
    await h.now().ingress.receive(group('CloudflaredTunnelDown'));
    throw new Error('connection_lost');
  } } });
  await assert.rejects(dying.step(), /connection_lost/);
  assert.doesNotMatch(await stored(), /CloudflaredTunnelDown/);
  // 다음 시도에서 접수대가 받지 않았다고 해도, 앞 시도가 들어갔는지는 여전히 모른다.
  await h.restart();
  h.link.agreed = false;
  await h.now().pump();
  await h.alert('PGBackupStale');
  assert.doesNotMatch(await stored(), /PGBackupStale/);
  h.link.agreed = true;
  await h.now().pump();
  assert.deepEqual(h.results(), ['started', 'bundled', 'bundled']);
  assert.deepEqual(JSON.parse(h.puts[0]!).quoted, sent[0]);
});

test('시한이 지났지만 아직 버리지 않은 진단에는 싣지 않고 새로 시작한다', async () => {
  const h = await setup();
  await h.now().ingress.receive(group('AdGuardDown'));
  h.f.advance(ALERT_DIAGNOSIS.sendWithinMs);
  await h.alert('CloudflaredTunnelDown');
  assert.deepEqual((await h.seats()).map(seat => [seat.state, seat.reason]), [['dropped', 'late'], ['submitted', null]]);
  assert.doesNotMatch(h.puts[0]!, /AdGuardDown/);
});

test('시계가 뒤로 가 앞 진단이 미래에 있어도 거기에 묶어 새로 시작하지 않는다', async () => {
  const h = await setup();
  await h.blink('AdGuardDown');
  h.f.advance(2 * HOUR);
  // 봇의 시계만 뒤로 간다. 정책의 유효 시각은 그대로 둔다.
  const back = (ms: number) => new AlertIngress(new Store(h.db, () => START - ms), h.f.gate, true, (event, fields) => { h.logs.push({ event, fields }); }, true);
  await back(3 * HOUR).receive(group('CloudflaredTunnelDown'));
  assert.deepEqual([h.results(), (await h.seats()).length], [['started', 'bundled'], 1]);
});

test('보내기 직전에 권한이 거둬졌으면 감독에 보내지 않고 자리는 쓴 채로 남는다', async () => {
  const h = await setup();
  await h.now().ingress.receive(group('AdGuardDown'));
  await h.now().post();
  await h.f.gate.withDatabase(h.db).deny('fixture-owner');
  while (await h.now().diagnosis.step()) { /* 할 일이 없을 때까지 */ }
  assert.deepEqual([await h.inputs(), h.puts, (await h.seats()).map(seat => seat.reason)], [[], [], ['denied']]);
});

// ---- 같은 경보의 간격

test('같은 이름과 대상은 앞 진단의 시작에서 1시간 안에 다시 진단하지 않고, 정확히 1시간부터는 진단한다. 파드 이름의 뒤쪽이 바뀌어도 같은 대상이다', async () => {
  assert.equal(ALERT_DIAGNOSIS.sameAlertMs, HOUR);
  const h = await setup();
  const pod = (name: string, status: 'firing' | 'resolved' = 'firing') => h.alert('CloudflaredTunnelDown', { namespace: 'edge', status, labels: { pod: name } });
  await pod('cloudflared-7d9f8b6c5d-x2v4k');
  await pod('cloudflared-7d9f8b6c5d-x2v4k', 'resolved');
  h.f.advance(HOUR - 1);
  await pod('cloudflared-6b5c4d8f9z-q7w8r');
  await pod('cloudflared-6b5c4d8f9z-q7w8r', 'resolved');
  assert.deepEqual([h.results(), automatic(await h.inputs())], [['started', 'recent'], 1]);
  h.f.advance(1);
  await pod('cloudflared-6b5c4d8f9z-q7w8r');
  assert.equal(automatic(await h.inputs()), 2);
});

test('1시간 안이라도 같은 이름의 다른 대상은 막지 않고, 대상을 모르는 경보는 이름만으로 막는다', async () => {
  const h = await setup();
  await h.blink('CNPGClusterNotHealthy');
  h.f.advance(APART);
  await h.alert('CNPGClusterNotHealthy', { namespace: 'data' });
  assert.deepEqual(h.results(), ['started', 'recent']);
  const other = await setup();
  for (const namespace of ['data', 'shop']) { await other.alert('CNPGClusterNotHealthy', { namespace, labels: { cluster: 'pg' } }); other.f.advance(APART); }
  assert.deepEqual(other.results(), ['started', 'started']);
  await other.alert('CNPGClusterNotHealthy');
  assert.deepEqual(other.results(), ['started', 'started', 'recent']);
});

test('간격과 하루 상한에 걸린 경보도 관리자가 부탁하면 진단하고, 그 부탁은 다음 자동 진단을 막지 않는다', async () => {
  const h = await setup();
  await h.blink('AdGuardDown');
  h.f.advance(APART);
  await h.alert('AdGuardDown');
  assert.deepEqual(h.results(), ['started', 'recent']);
  assert.equal((await h.say(h.f.rest.threads[0]!.id, '봐 줘')).outcome, 'submitted');
  assert.equal((await h.inputs()).at(-1)!.source, 'admin');
  await h.alert('AdGuardDown', { status: 'resolved' });
  h.f.advance(HOUR - APART);
  await h.alert('AdGuardDown');
  assert.deepEqual(h.results(), ['started', 'recent', 'started']);
});

test('버린 진단은 간격의 기준이 아니다', async () => {
  const h = await setup();
  h.link.agreed = false;
  await h.blink('AdGuardDown');
  h.f.advance(ALERT_DIAGNOSIS.sendWithinMs);
  await h.now().pump();
  h.link.agreed = true;
  await h.alert('AdGuardDown');
  assert.deepEqual((await h.seats()).map(seat => seat.state), ['dropped', 'submitted']);
});

test('대상의 열쇠: 파드 이름에서 Deployment·DaemonSet·Job·StatefulSet이 붙인 뒤쪽만 빼고, 꼴이 틀린 라벨은 없는 것으로 본다', () => {
  for (const [pod, workload] of [['web-7d9f8b6c5d-x2v4k', 'web'], ['my-nginx-5c689d88bb-q7w8r', 'my-nginx'], ['node-exporter-x2v4k', 'node-exporter'], ['backup-29448120-x2v4k', 'backup'],
    ['indexed-3-x2v4k', 'indexed'], ['pg-1', 'pg'], ['web', 'web'], ['app-redis', 'app-redis'], ['shop-backend-cache', 'shop-backend-cache']] as const) assert.equal(targetOf({ pod }), `pod=${workload}`, pod);
  assert.equal(targetOf({ job_name: 'backup-29448120' }), 'job_name=backup');
  assert.equal(targetOf({ namespace: 'dns', deployment: 'adguard', alertname: 'AdGuardDown', instance: '10.0.0.1:9100', severity: 'critical' }), 'namespace=dns,deployment=adguard');
  assert.equal(targetOf({ mountpoint: '/mnt/bulk' }), 'mountpoint=/mnt/bulk');
  for (const bad of ['', 'Has Space', '<@1>', 'a,b=c', '../etc', 'a'.repeat(101), 7, null, ['x'], { x: 1 }]) assert.equal(targetOf({ pod: bad, service: bad, mountpoint: bad }), '', String(bad));
});

test('대상 라벨은 저장하는 열쇠에만 남고, 감독에 보내는 글과 Discord 글에는 나가지 않는다', async () => {
  const h = await setup();
  await h.alert('CloudflaredTunnelDown', { labels: { pod: 'secretive-7d9f8b6c5d-x2v4k', service: 'secretive' } });
  h.f.advance(MINUTE);
  await h.alert('AdGuardDown', { labels: { pod: 'secretive-7d9f8b6c5d-x2v4k' } });
  assert.deepEqual(await h.rows('SELECT name, target FROM alert_diagnosis_targets'), [{ name: 'CloudflaredTunnelDown', target: 'pod=secretive,service=secretive' }]);
  assert.doesNotMatch(JSON.stringify([h.puts, h.f.rest.wires, h.logs]), /secretive/);
});

// ---- 진단하지 않은 까닭의 안내

test('안내: 묶인 경보와 1시간 안에 진단한 경보의 스레드에 까닭 한 줄이 나가고, 같은 까닭은 스레드마다 한 번이다. 재시작해도 그렇다', async () => {
  const h = await setup();
  await h.blink('AdGuardDown');
  await h.blink('CloudflaredTunnelDown');
  await h.restart();
  h.f.advance(MINUTE);
  await h.blink('CloudflaredTunnelDown');
  assert.deepEqual(h.notices(), ['1:bundled']);
  // 경보 글 뒤에 나간다.
  assert.deepEqual(h.lines().slice(2, 4), ['CloudflaredTunnelDown 경보가 울렸어요. (심각)', ALERT_DIAGNOSIS_NOTICE.bundled]);
  h.f.advance(APART);
  for (let i = 0; i < 3; i++) { await h.blink('AdGuardDown'); h.f.advance(MINUTE); }
  assert.deepEqual(h.notices(), ['1:bundled', '0:recent']);
  assert.deepEqual(await h.rows('SELECT * FROM alert_diagnosis_notices'), []);
});

test('안내: 하루 상한은 경보별이든 전체든 하루 한 번이고, 다음 날에는 다시 알린다', async () => {
  const h = await setup({ start: MIDNIGHT - 12 * HOUR });
  for (const name of NAMES.slice(0, 5)) { await h.alert(name); h.f.advance(APART); }
  await Promise.all([h.now().ingress.receive(group(NAMES[5]!)), h.now().ingress.receive(group(NAMES[6]!))]);
  await h.now().pump();
  assert.equal(h.notices().length, 1);
  assert.match(h.notices()[0]!, /:total_limit$/);
  await h.restart();
  await h.blink(NAMES[5]!);
  await h.blink(NAMES[5]!);
  assert.equal(h.notices().length, 1);
  h.f.advance(DAY);
  for (const name of NAMES.slice(0, 5)) { await h.alert(name, { status: 'resolved' }); await h.alert(name); h.f.advance(APART); }
  await h.blink(NAMES[5]!);
  assert.equal(h.notices().length, 2);
});

test('안내: 한 경보가 하루 세 번을 다 쓰면 그 경보의 말로 알린다', async () => {
  const h = await setup({ start: MIDNIGHT - 12 * HOUR });
  for (let i = 0; i < 4; i++) { await h.blink('AdGuardDown'); h.f.advance(HOUR); }
  assert.deepEqual(h.notices(), ['0:alert_limit']);
  // 같은 날 전체 상한에 걸려도 상한 안내를 또 내지 않는다.
  for (const name of NAMES.slice(1, 4)) { await h.alert(name); h.f.advance(APART); }
  assert.deepEqual([h.results().at(-1), h.notices()], ['total_limit', ['0:alert_limit']]);
});

test('안내: 5분 안에 맡기지 못한 진단은 스레드에 알리고, 접수된 뒤 링크가 시한을 넘겨 닫은 입력도 그렇다. 관리자가 취소한 것은 알리지 않는다', async () => {
  const h = await setup();
  h.link.agreed = false;
  await h.alert('AdGuardDown');
  // 함께 실은 경보의 스레드에도 알린다.
  await h.alert('PGBackupStale');
  h.f.advance(ALERT_DIAGNOSIS.sendWithinMs);
  await h.now().pump();
  assert.deepEqual(h.notices().sort(), ['0:late', '1:late']);
  h.link.agreed = true;
  const lapse = (message: string) => h.db.query("UPDATE front_input_jobs SET state='confirmed', outcome='lapsed', settled_at=$2 WHERE message_id=$1", [message, h.f.now()]);
  await h.alert('CloudflaredTunnelDown');
  await lapse((await h.inputs())[0]!.message_id);
  await h.now().pump();
  assert.deepEqual([h.notices().sort(), (await h.seats()).map(seat => seat.reason)], [['0:late', '1:late', '2:late'], ['late', 'late']]);
  // 돈 적이 없으므로 묶음과 간격의 기준이 아니다.
  h.f.advance(MINUTE);
  await h.alert('CloudflaredTunnelDown', { status: 'resolved' });
  await h.alert('CloudflaredTunnelDown');
  assert.equal(automatic(await h.inputs()), 2);
  const last = (await h.inputs())[1]!;
  await h.now().front.receive({ id: '9100', actor: 'fixture-owner', kind: 'message', text: '취소', mention: false, botUser: '900000000000000001',
    scope: { kind: 'thread', guild: 'fixture-guild', channel: last.channel_id, parent: NOTIFY } });
  await lapse(last.message_id);
  await h.now().pump();
  assert.deepEqual([h.notices().sort(), (await h.seats()).map(seat => seat.state)], [['0:late', '1:late', '2:late'], ['dropped', 'dropped', 'submitted']]);
});

test('안내를 적지 못해도 경보 알림은 나가고, 늦어서 틀린 말이 될 안내는 내지 않는다', async () => {
  const h = await setup();
  await h.alert('AdGuardDown');
  await h.db.query('ALTER TABLE alert_diagnosis_notices ADD CONSTRAINT broken CHECK (created_at < 0)');
  await h.now().ingress.receive(group('CloudflaredTunnelDown'));
  await h.now().post();
  await h.db.query('ALTER TABLE alert_diagnosis_notices DROP CONSTRAINT broken');
  assert.equal(h.lines().at(-1), 'CloudflaredTunnelDown 경보가 울렸어요. (심각)');
  assert.deepEqual([h.results(), h.logs.filter(l => l.event === 'alert_diagnosis').at(-1)!.fields!.noticeError !== undefined], [['started', 'bundled'], true]);
  await h.now().pump();
  await h.now().ingress.receive(group('PGBackupStale'));
  h.f.advance(NOTICE_WITHIN_MS);
  await h.now().pump();
  assert.deepEqual([h.notices(), await h.rows('SELECT * FROM alert_diagnosis_notices')], [[], []]);
});

// ---- 잠시 끄기

const admin = (h: Awaited<ReturnType<typeof setup>>, ...argv: string[]) => runAdmin(h.now().store, parseAdminArgs(['auto-diagnosis', ...argv]), { alertThreads: 'diagnose' });
test('잠시 끄기: 꺼진 동안의 심각 경보는 알리기만 하고 로그에만 남으며, 시각이 지나면 저절로 켜진다. 꺼진 동안 울린 경보를 뒤늦게 진단하지 않는다', async () => {
  const h = await setup();
  const off = await admin(h, 'off', '30m');
  assert.deepEqual([off.code, off.report.result, off.report.diagnosis], [0, 'diagnosis_paused', { mode: 'diagnose', paused: true, until: '2026-12-24T13:00:00Z' }]);
  await h.alert('AdGuardDown');
  h.f.advance(30 * MINUTE - 1);
  await h.alert('CloudflaredTunnelDown');
  assert.deepEqual([h.results(), await h.seats(), h.notices(), h.lines().length], [['paused', 'paused'], [], [], 2]);
  // 관리자의 부탁은 꺼진 동안에도 받는다.
  assert.equal((await h.say(h.f.rest.threads[0]!.id, '봐 줘')).outcome, 'submitted');
  h.f.advance(1);
  await h.alert('AdGuardDown');
  assert.deepEqual(await h.seats(), []);
  await h.alert('PGBackupStale');
  assert.equal(automatic(await h.inputs()), 1);
});

test('잠시 끄기: 이미 접수된 진단은 거두지 않고, 자리만 쓰고 아직 보내지 않은 진단은 보내지 않는다', async () => {
  const h = await setup();
  await h.alert('AdGuardDown');
  h.f.advance(APART);
  await h.now().ingress.receive(group('CloudflaredTunnelDown'));
  await admin(h, 'off');
  await h.now().pump();
  assert.deepEqual((await h.seats()).map(seat => [seat.state, seat.reason]), [['submitted', null], ['dropped', 'paused']]);
  assert.deepEqual([automatic(await h.inputs()), h.notices(), (await h.rows("SELECT state FROM front_input_jobs")).length], [1, [], 1]);
  assert.equal((await admin(h, 'on')).report.result, 'diagnosis_resumed');
  await h.alert('PGBackupStale');
  assert.equal(automatic(await h.inputs()), 2);
});

test('이관 036의 끔 상한은 코드와 같고, 끝나는 시각이 없거나 24시간을 넘는 끔은 DB가 거절한다', async () => {
  assert.deepEqual([ALERT_DIAGNOSIS_PAUSE.defaultMs, ALERT_DIAGNOSIS_PAUSE.maxMs], [4 * HOUR, DAY]);
  assert.match(readFileSync('migrations/036_alert_diagnosis.sql', 'utf8'), new RegExp(`until_at <= set_at \\+ ${ALERT_DIAGNOSIS_PAUSE.maxMs}\\)`));
  const h = await setup();
  await assert.rejects(pauseDiagnosis(h.db, DAY + 1000, START, ADMIN_ACTOR), /check constraint/);
  await assert.rejects(h.db.query("INSERT INTO alert_diagnosis_pause VALUES (1,NULL,1,'cli')"), /not-null/);
  await pauseDiagnosis(h.db, DAY, START, ADMIN_ACTOR);
  assert.deepEqual([await pausedUntil(h.db, START + DAY - 1), await pausedUntil(h.db, START + DAY)], [START + DAY, null]);
});

// ---- 기다리던 진단: 감독이 원문을 묻는 순간에 아직 진단할 때인지 본다

// 감독 쪽. 원문을 물은 답이 조각이면 chunk, 줄 수 없음이면 unavailable, 답이 없으면 null이다. off면 자동 진단을 끈 봇의 조립이다.
// db는 그 봇이 쓰는 DB, kick은 링크를 깨우는 자리를 바꾼다.
function supervisor(h: Awaited<ReturnType<typeof parts>>, options: { db?: Database; off?: boolean; kick?: () => void } = {}) {
  const db = options.db ?? h.db;
  const kicks: true[] = [];
  const store = new Store(db, h.f.now);
  const log = (event: string, fields?: Record<string, unknown>) => { h.logs.push({ event, fields }); };
  const alerts = waitedAlerts({ db, now: h.f.now, log, kick: () => { kicks.push(true); options.kick?.(); } });
  const responder = new FrontSourceResponder({ db, gate: h.f.gate, conversation: scope => store.conversation(scope), now: h.f.now, log,
    raw: () => ({ read: async ref => {
      const { source_digest: digest, expires_at: expiresAt } = (await h.db.query<{ source_digest: string; expires_at: string }>(
        'SELECT source_digest, expires_at::text AS expires_at FROM front_input_jobs WHERE source_ref = $1', [ref])).rows[0]!;
      const bytes = h.puts.map(put => Buffer.from(put, 'utf8')).find(put => createHash('sha256').update(put).digest('hex') === digest)!;
      return { bytes, digest, expiresAt: Number(expiresAt) };
    } }),
    alerts: options.off ? undefined : alerts });
  const ask = async (messageId: string, open: () => boolean = () => true): Promise<string | null> => {
    const job = (await inputByMessage(h.db, messageId))!;
    if (job.state === 'open') await settleJob(h.db, 'front_input_jobs', job.jobId, 'queued', h.f.now());
    const pieces: string[] = [];
    await responder.respond({ input_job_id: job.jobId, source_ref: job.sourceRef, source_digest: job.sourceDigest, offset: 0 }, randomUUID(),
      { closed: () => !open(), agreed: open, reply: body => { if (!open()) return false; pieces.push((body.piece as { state: string }).state); return true; } });
    assert.ok(pieces.length <= 1);
    return pieces[0] ?? null;
  };
  // 원문을 내주지 않고 판정만 한다. 버렸으면 true다.
  const judge = async (messageId: string) => await alerts.dropStale((await inputByMessage(h.db, messageId))!) === 'dropped';
  return { ask, judge, kicks };
}
// 시험이 놓을 때까지 기다리는 자리.
function gate() { let release!: () => void; const until = new Promise<void>(resolve => { release = resolve; }); return { until, release }; }
type Bot = Awaited<ReturnType<typeof parts>>;
const cancels = (h: Bot) => h.rows<{ input_job_id: string; message_id: string }>('SELECT input_job_id, message_id FROM front_input_cancels');
const verdicts = async (h: Bot) => (await h.seats()).map(seat => [seat.state, seat.reason]);
const drops = (h: Bot) => h.logs.filter(l => l.event === 'alert_diagnosis_sent' && l.fields!.result === 'dropped').map(l => l.fields);
const failures = (h: Bot) => h.logs.filter(l => l.event === 'alert_diagnosis_check_failed').map(l => l.fields);
const automaticId = async (h: Bot, at = 0) => (await h.inputs()).filter(row => row.source === 'alert').at(at)!.message_id;

test('기다린 진단: 물을 때 경보가 풀려 있으면 원문을 주지 않고, 취소와 버린 진단을 함께 적고, 로그는 한 줄이며 스레드에는 글이 없다. 다시 묻거나 다시 떠도 늘지 않는다', async () => {
  const h = await setup();
  await h.alert('AdGuardDown');
  await h.alert('AdGuardDown', { status: 'resolved' });
  const lines = h.lines();
  h.f.advance(20 * MINUTE);
  const first = supervisor(h);
  const id = await automaticId(h);
  assert.equal(await first.ask(id), 'unavailable');
  const { jobId } = (await inputByMessage(h.db, id))!;
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await cancels(h), [{ input_job_id: jobId, message_id: `alert-stale-${jobId}` }]);
    assert.deepEqual(await verdicts(h), [['dropped', 'resolved']]);
    assert.deepEqual(drops(h), [{ result: 'dropped', reason: 'resolved', waitedMs: 20 * MINUTE }]);
    await h.restart();
    await h.now().pump();
    assert.equal(await supervisor(h).ask(id), 'unavailable');
  }
  assert.deepEqual([first.kicks, h.lines(), await h.names(), failures(h)], [[true], lines, ['AdGuardDown/1'], []]);
});

test('기다린 진단: 울리는 채로는 처음 울린 때부터 6시간 1밀리초 전까지 진단하고, 정확히 6시간이면 버린다', async () => {
  const h = await setup();
  await h.alert('AdGuardDown');
  const { ask, judge } = supervisor(h);
  const id = await automaticId(h);
  h.f.advance(6 * HOUR - 1);
  assert.deepEqual([await judge(id), await verdicts(h), await cancels(h)], [false, [['submitted', null]], []]);
  h.f.advance(1);
  assert.deepEqual([await ask(id), await verdicts(h)], ['unavailable', [['dropped', 'too_old']]]);
  assert.deepEqual(drops(h), [{ result: 'dropped', reason: 'too_old', waitedMs: 6 * HOUR }]);
});

test('기다린 진단: 함께 실은 경보가 하나라도 울리면 진단하고, 묶음이 울림이어도 실은 심각 경보가 모두 풀렸으면 버린다', async () => {
  const h = await setup();
  await h.now().ingress.receive(group('AdGuardDown'));
  await h.now().ingress.receive(group('CloudflaredTunnelDown'));
  await h.now().pump();
  const { ask, judge } = supervisor(h);
  const id = await automaticId(h);
  await h.alert('AdGuardDown', { status: 'resolved' });
  assert.equal(await judge(id), false);
  await h.alert('CloudflaredTunnelDown', { alerts: [{ severity: 'critical', status: 'resolved' }, { severity: 'warning', status: 'firing' }] });
  assert.deepEqual([await ask(id), await verdicts(h)], ['unavailable', [['dropped', 'resolved']]]);
});

test('기다린 진단: 풀렸다가 다시 울리고 있거나 그 묶음의 마지막 알림을 적지 못했으면 진단한다. 풀림을 놓친 다른 묶음은 판정을 흐리지 않는다', async () => {
  const h = await setup();
  await h.blink('AdGuardDown');
  h.f.advance(20 * MINUTE);
  await h.alert('AdGuardDown');
  const { ask, judge } = supervisor(h);
  const id = await automaticId(h);
  assert.equal(await judge(id), false);
  const both = { alerts: [{ severity: 'critical', status: 'resolved' }, { severity: 'warning', status: 'firing' }] };
  await h.alert('AdGuardDown', both);
  await h.db.query('UPDATE alert_firing SET notified = notified - 1');
  assert.deepEqual([await judge(id), await cancels(h)], [false, []]);
  await h.alert('AdGuardDown', both);
  // post일 때 울린 뒤 풀림 알림이 오지 않은 묶음.
  await new AlertIngress(h.now().store, h.f.gate, true, () => {}, false).receive(group('PGBackupStale'));
  assert.deepEqual([await ask(id), await verdicts(h)], ['unavailable', [['dropped', 'resolved']]]);
});

test('기다린 진단: 새 스레드의 첫 글을 다시 쓴 진단도 원래 묶음에서 풀림을 본다', async () => {
  const h = await setup();
  const certs = (...names: string[]) => ({ namespace: 'edge', alerts: names.map(name => ({ severity: 'critical', status: 'firing', labels: { name } })) });
  await h.alert('CertificateExpiringCritical', certs('blog-tls'));
  h.f.advance(2 * HOUR);
  // 글이 앞 글과 같아 경보의 글은 첫 글(스레드가 확정될 때 바뀐 키) 그대로다.
  await h.alert('CertificateExpiringCritical', certs('blog-tls', 'shop-tls'));
  const { ask, judge } = supervisor(h);
  const id = await automaticId(h, 1);
  assert.equal(await judge(id), false);
  await h.alert('CertificateExpiringCritical', certs('blog-tls'));
  assert.deepEqual([await ask(id), await verdicts(h)], ['unavailable', [['submitted', null], ['dropped', 'resolved']]]);
});

test('기다린 진단: 원문을 한 번 내준 진단은 영수증이 늦어 다시 물어도, 그사이 풀리거나 6시간이 지나거나 봇이 다시 떠도 버리지 않는다', async () => {
  const h = await setup();
  await h.alert('AdGuardDown');
  const id = await automaticId(h);
  const first = supervisor(h);
  assert.equal(await first.ask(id), 'chunk');
  await h.alert('AdGuardDown', { status: 'resolved' });
  assert.equal(await first.ask(id), 'chunk');
  h.f.advance(7 * HOUR);
  await h.restart();
  await h.now().pump();
  assert.equal(await supervisor(h).ask(id), 'chunk');
  assert.deepEqual([await cancels(h), await verdicts(h), drops(h)], [[], [['submitted', null]], []]);
});

test('기다린 진단: 닫힌 연결의 늦은 조회는 새 연결이 원문을 받아 간 진단을 6시간이 지난 뒤에도 버리지 않는다', async () => {
  const h = await setup();
  await h.alert('AdGuardDown');
  const id = await automaticId(h);
  await settleJob(h.db, 'front_input_jobs', (await inputByMessage(h.db, id))!.jobId, 'queued', h.f.now());
  h.f.advance(6 * HOUR - 8_000);
  const [asked, resume] = [gate(), gate()];
  let first = true;
  // 옛 연결의 첫 조회가 답을 기다린다.
  const slow: Database = { transaction: (fn, deadline) => h.db.transaction(fn, deadline), query: async (sql, params) => {
    if (first) { first = false; asked.release(); await resume.until; }
    return h.db.query(sql, params);
  } };
  let open = true;
  const old = supervisor(h, { db: slow }).ask(id, () => open);
  await asked.until;
  open = false;
  h.f.advance(2_000);
  assert.equal(await supervisor(h).ask(id), 'chunk');
  h.f.advance(6_000);
  resume.release();
  assert.equal(await old, null);
  assert.deepEqual([await cancels(h), await verdicts(h), drops(h)], [[], [['submitted', null]], []]);
});

test('기다린 진단: 관리자의 말은 6시간이 지나도 나가고, 관리자가 먼저 거둔 진단의 행은 바뀌지 않는다', async () => {
  const h = await setup();
  await h.alert('AdGuardDown');
  await h.say(h.f.rest.threads[0]!.id, '봐 줘');
  await h.alert('AdGuardDown', { status: 'resolved' });
  h.f.advance(7 * HOUR);
  const { ask, judge, kicks } = supervisor(h);
  const said = (await h.inputs()).find(row => row.source === 'admin')!.message_id;
  assert.equal(await ask(said), 'chunk');
  // 응답기의 첫 확인과 판정 사이에 관리자가 거둔 때다.
  const job = (await inputByMessage(h.db, await automaticId(h)))!;
  await insertCancel(h.db, { inputJobId: job.jobId, messageId: '9200' }, h.f.now());
  assert.deepEqual([await judge(job.messageId), await verdicts(h), drops(h), kicks], [true, [['submitted', null]], [], []]);
  assert.deepEqual(await cancels(h), [{ input_job_id: job.jobId, message_id: '9200' }]);
});

test('기다린 진단: 버린 뒤 같은 경보가 다시 울리면 1시간 안이라도 새로 진단하고, 하루 자리는 하나 더 쓴다', async () => {
  const h = await setup();
  await h.blink('AdGuardDown');
  const { ask } = supervisor(h);
  assert.equal(await ask(await automaticId(h)), 'unavailable');
  h.f.advance(MINUTE);
  await h.alert('AdGuardDown');
  assert.deepEqual([await verdicts(h), await h.names()], [[['dropped', 'resolved'], ['submitted', null]], ['AdGuardDown/1', 'AdGuardDown/2']]);
  assert.equal(await ask(await automaticId(h, 1)), 'chunk');
});

test('기다린 진단: 판정의 질의가 던지거나 시한을 넘기면 원문을 주고, 포기한 판정은 뒤늦게라도 취소를 커밋하지 않는다', async () => {
  const h = await setup();
  await h.blink('AdGuardDown');
  const id = await automaticId(h);
  await h.db.query('ALTER TABLE alert_firing RENAME TO away');
  assert.equal(await supervisor(h).judge(id), false);
  await h.db.query('ALTER TABLE away RENAME TO alert_firing');
  const held = gate();
  let ended: Promise<unknown> | undefined;
  // 풀의 연결을 기다리는 동안이다. 트랜잭션의 기한은 연결을 빌린 뒤에야 걸린다. 기한을 준 트랜잭션은 판정뿐이고, 답을 보내는 트랜잭션은 붙잡지 않는다.
  const slow: Database = { query: (sql, params) => h.db.query(sql, params), transaction: (fn, deadline) => {
    if (deadline === undefined) return h.db.transaction(fn);
    const run = held.until.then(() => h.db.transaction(fn, deadline && { ...deadline, now: () => deadline.expiresAt - 1 }));
    ended = run;
    return run;
  } };
  const { ask, kicks } = supervisor(h, { db: slow });
  assert.equal(await ask(id), 'chunk');
  held.release();
  assert.equal(await ended, 'alreadyGiven');
  assert.deepEqual([await cancels(h), await verdicts(h), kicks, drops(h)], [[], [['submitted', null]], [], []]);
  assert.equal(failures(h).length, 2);
  assert.equal(failures(h)[1]!.error, 'timeout');
});

test('기다린 진단: 원문을 내준다는 표시를 적지 못하면 답하지 않고, 다음 물음에서 처음부터 다시 본다', async () => {
  const h = await setup();
  await h.alert('AdGuardDown');
  const id = await automaticId(h);
  const failing: Database = { transaction: (fn, deadline) => h.db.transaction(fn, deadline),
    query: async (sql, params) => { if (sql.startsWith('UPDATE alert_diagnoses')) throw new Error('statement timeout'); return h.db.query(sql, params); } };
  assert.equal(await supervisor(h, { db: failing }).ask(id), null);
  await h.alert('AdGuardDown', { status: 'resolved' });
  assert.deepEqual([await supervisor(h).ask(id), await verdicts(h)], ['unavailable', [['dropped', 'resolved']]]);
});

test('기다린 진단: 이미 내준 진단을 다시 물으면 표시를 다시 쓰지 않아 그 질의가 실패할 때도 원문을 주고, 판정이 실패해 표시를 확인하지 못했으면 쓴다', async () => {
  const h = await setup();
  await h.alert('AdGuardDown');
  const id = await automaticId(h);
  assert.equal(await supervisor(h).ask(id), 'chunk');
  let marks = 0;
  const failing: Database = { transaction: (fn, deadline) => h.db.transaction(fn, deadline),
    query: async (sql, params) => { if (sql.startsWith('UPDATE alert_diagnoses')) { marks++; throw new Error('statement timeout'); } return h.db.query(sql, params); } };
  assert.deepEqual([await supervisor(h, { db: failing }).ask(id), marks], ['chunk', 0]);
  const unjudged: Database = { ...failing, transaction: async () => { throw new Error('Connection terminated'); } };
  assert.deepEqual([await supervisor(h, { db: unjudged }).ask(id), marks], [null, 1]);
});

test('기다린 진단: 판정의 커밋 결과를 잃어도 취소가 적혔으면 원문을 주지 않고 링크를 깨우며, 취소를 쓰지 않은 판정이면 원문을 준다', async () => {
  for (const [answer, status, kicked] of [['unavailable', 'resolved', [true]], ['chunk', 'firing', []]] as const) {
    const h = await setup();
    await h.alert('AdGuardDown');
    if (status === 'resolved') await h.alert('AdGuardDown', { status });
    // 기한을 준 트랜잭션은 판정뿐이다. 답을 보내는 트랜잭션은 새 연결이라 끊기지 않는다.
    const lost: Database = { query: (sql, params) => h.db.query(sql, params),
      transaction: async (fn, deadline) => { const done = await h.db.transaction(fn, deadline); if (deadline) throw new Error('Connection terminated'); return done; } };
    const { ask, kicks } = supervisor(h, { db: lost });
    assert.deepEqual([await ask(await automaticId(h)), kicks, (await cancels(h)).length], [answer, kicked, kicked.length], status);
    assert.deepEqual(failures(h), [{ error: 'Error' }]);
  }
});

test('기다린 진단: 취소가 링크의 두 번의 조회보다 늦게 커밋돼도, 다음 물음이 링크를 깨워 input_cancel이 실린다', async () => {
  const h = await setup();
  await h.blink('AdGuardDown');
  const id = await automaticId(h);
  const sent: { action: string; body: unknown }[] = [];
  const follower = new InputFollower({ db: h.db, store: h.now().store, log: () => {}, now: h.f.now, resendMinMs: 0, resendMaxMs: 0 },
    { closed: () => false, agreed: () => true, request: (action, body) => { sent.push({ action, body }); return Promise.resolve(null); } });
  // 커밋을 보낸 뒤 연결이 끊겨 봇은 결과를 모르고, 서버의 커밋은 뒤에야 보인다. 그동안 그 행의 잠금을 기다리는 표시도 시한에 걸린다.
  let commit!: () => Promise<unknown>;
  const late: Database = {
    query: async (sql, params) => { if (sql.startsWith('UPDATE alert_diagnoses')) throw new Error('statement timeout'); return h.db.query(sql, params); },
    transaction: async fn => { commit = () => h.db.transaction(fn); throw new Error('Connection terminated'); } };
  assert.equal(await supervisor(h, { db: late }).ask(id), null);
  for (let i = 0; i < 2; i++) { follower.kick(); await follower.settled(); }
  await commit();
  const [cancel] = (await openCancels(h.db))!;
  assert.deepEqual([sent, cancel!.inputJobId], [[], (await inputByMessage(h.db, id))!.jobId]);
  assert.equal(await supervisor(h, { kick: () => { follower.kick(); } }).ask(id), 'unavailable');
  await follower.settled();
  assert.deepEqual(sent, [{ action: 'input_cancel', body: cancelBody(cancel!) }]);
});

test('기다린 진단: 자동 진단을 끈 봇은 남은 경보 입력에도 질의를 더하지 않고, 켠 봇도 관리자의 입력에는 더하지 않는다', async () => {
  const h = await setup();
  await h.alert('AdGuardDown');
  await h.say(h.f.rest.threads[0]!.id, '봐 줘');
  await h.alert('AdGuardDown', { status: 'resolved' });
  h.f.advance(7 * HOUR);
  const seen: string[] = [];
  const spy: Database = { query: (sql, params) => { seen.push(sql); return h.db.query(sql, params); },
    transaction: (fn, deadline) => { seen.push('transaction'); return h.db.transaction(fn, deadline); } };
  const alertId = await automaticId(h);
  const said = (await h.inputs()).find(row => row.source === 'admin')!.message_id;
  const queries = async (options: { off?: boolean }, id: string, answer: string) => {
    seen.length = 0;
    assert.equal(await supervisor(h, { db: spy, ...options }).ask(id), answer);
    return [...seen];
  };
  const plain = await queries({ off: true }, said, 'chunk');
  assert.deepEqual(await queries({ off: true }, alertId, 'chunk'), plain);
  assert.deepEqual(await queries({}, said, 'chunk'), plain);
  assert.equal((await queries({}, alertId, 'unavailable')).filter(sql => sql === 'transaction').length, 1);
});

// ---- 실제 PostgreSQL(HOMELAB_TEST_PG_SOCKET, 유닉스 소켓). 없으면 건너뛴다. PGlite는 연결이 하나라 진짜 경합을 만들지 못한다.
const PG_SOCKET = process.env.HOMELAB_TEST_PG_SOCKET;
test('실제 PostgreSQL: 봇 둘이 같은 경보와 다른 경보를 동시에 받아도 진단은 하나이고, 묶인 경보의 안내는 스레드마다 하나이며, 표를 읽지 못해도 알림은 저장된다', { skip: PG_SOCKET ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)' }, async () => {
  const pg = (await import('pg')).default;
  const { Postgres, migrate } = await import('../src/database.js');
  const admin = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: 'postgres', max: 1 });
  const name = `diag_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const pools: InstanceType<typeof pg.Pool>[] = [];
  const pool = () => { const p = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: name, max: 4 }); p.on('error', () => {}); pools.push(p); return new Postgres(p); };
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    const a = await parts(pool());
    assert.equal((await migrate(a.db)).at(-1), 41);
    const one = await a.bot();
    const other = new AlertIngress(new Store(pool(), a.f.now), a.f.gate, true, () => {}, true);
    for (let round = 0; round < 12; round++) {
      a.f.advance(DAY);
      const before = (await a.seats()).length;
      // 같은 경보가 두 봇에, 다른 경보 넷이 함께 온다.
      await Promise.all([one.ingress.receive(group('AdGuardDown')), other.receive(group('AdGuardDown')),
        ...NAMES.slice(1, 5).map((alert, i) => (i % 2 ? one.ingress : other).receive(group(alert)))]);
      assert.equal((await a.seats()).length, before + 1, String(round));
      const [{ n }] = await a.rows<{ n: number }>(`SELECT count(*)::int AS n FROM alert_diagnosis_names WHERE korea_day = ${koreaDay(a.f.now())}`) as [{ n: number }];
      assert.equal(n, 5, String(round));
      for (const alert of NAMES.slice(0, 5)) await one.ingress.receive(group(alert, { status: 'resolved' }));
      await one.pump();
      assert.equal((await a.inputs()).length, round + 1);
    }
    // 묶인 경보를 두 봇이 동시에 받고, 두 봇의 박자가 함께 돈다.
    const two = await a.bot();
    a.f.advance(DAY);
    await one.ingress.receive(group('AdGuardDown'));
    await one.pump();
    await one.ingress.receive(group('AdGuardDown', { status: 'resolved' }));
    const puts = a.puts.length;
    for (let round = 0; round < 3; round++) {
      await Promise.all([one.ingress, other].map(bot => bot.receive(group('PGBackupStale'))));
      await one.post();
      await Promise.all([one.diagnosis.step(), two.diagnosis.step()]);
      await one.post();
      await one.ingress.receive(group('PGBackupStale', { status: 'resolved' }));
    }
    assert.deepEqual(a.notices().map(notice => notice.replace(/^\d+:/, '')), ['bundled']);
    // 자리 하나를 두 봇이 함께 보내려 해도 원문은 한 번만 만든다.
    a.f.advance(DAY);
    await one.ingress.receive(group('CNPGClusterNotHealthy', { namespace: 'data' }));
    await one.post();
    await Promise.all([one.diagnosis.step(), two.diagnosis.step()]);
    await one.pump();
    assert.equal(a.puts.length, puts + 1);
    await a.db.query('ALTER TABLE alert_diagnoses RENAME TO away');
    a.f.advance(DAY);
    await one.ingress.receive(group('AdGuardDown'));
    await a.db.query('ALTER TABLE away RENAME TO alert_diagnoses');
    assert.equal(a.results().at(-1), 'unreadable');
    await one.post();
    assert.equal(a.lines().at(-1), 'AdGuardDown 경보가 울렸어요. (심각)');
  } finally {
    await Promise.all(pools.map(p => p.end().catch(() => {})));
    await dropDatabase(admin, name);
    await admin.end();
  }
});

test('실제 PostgreSQL: 판정과 경보 수신은 서로를 기다리되 수신을 실패시키지 않고, 표시는 적히는 중인 취소를 기다려 원문과 취소가 함께 나가지 않는다', { skip: PG_SOCKET ? false : 'HOMELAB_TEST_PG_SOCKET 없음(로컬 PostgreSQL 필요)', timeout: 60_000 }, async () => {
  const pg = (await import('pg')).default;
  const { Postgres, migrate } = await import('../src/database.js');
  const admin = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: 'postgres', max: 1 });
  const name = `stale_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const pools: InstanceType<typeof pg.Pool>[] = [];
  const pool = () => { const p = new pg.Pool({ host: PG_SOCKET, user: 'postgres', database: name, max: 4 }); p.on('error', () => {}); pools.push(p); return new Postgres(p); };
  // 단언이 실패하거나 신호가 오지 않아도 세워 둔 트랜잭션을 놓아야 풀이 닫혀 파일 프로세스가 끝난다.
  const releases: (() => void)[] = [];
  const within = async <T>(signal: Promise<T>, what: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([signal, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: 신호가 오지 않았다`)), 10_000); })]); }
    finally { clearTimeout(timer); }
  };
  // 트랜잭션이 할 일을 마치고 커밋하기 직전에 세워 두는 DB.
  const paused = () => {
    const base = pool();
    const [at, go] = [gate(), gate()];
    releases.push(go.release);
    const db: Database = { query: (sql, params) => base.query(sql, params), transaction: (fn, deadline) => base.transaction(async tx => {
      const value = await fn(tx);
      at.release();
      await go.until;
      return value;
    }, deadline) };
    return { db, reached: within(at.until, '커밋 직전'), go: go.release };
  };
  // 다른 연결의 잠금을 기다리는 연결이 생길 때까지 본다.
  const blocked = async () => {
    for (const until = Date.now() + 10_000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 5))) {
      if ((await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", [name])).rows.length) return;
    }
    throw new Error('잠금을 기다리는 연결이 없다');
  };
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    const h = await parts(pool());
    await migrate(h.db);
    const bot = await h.bot();
    const receive = (db: Database, alert: string, spec: Group = {}) => new AlertIngress(new Store(db, h.f.now), h.f.gate, true, () => {}, true).receive(group(alert, spec));
    await receive(h.db, 'AdGuardDown');
    await bot.pump();
    await receive(h.db, 'AdGuardDown', { status: 'resolved' });
    const id = await automaticId(h);
    h.f.advance(MINUTE);
    const { judge } = supervisor(h, { db: pool() });

    // 다시 울린 알림이 커밋되는 사이의 판정은 그 커밋을 기다려 진단한다.
    const refiring = paused();
    const refired = receive(refiring.db, 'AdGuardDown');
    await refiring.reached;
    const judged = judge(id);
    await blocked();
    refiring.go();
    await refired;
    assert.deepEqual([await judged, await cancels(h), failures(h)], [false, [], []]);

    // 수신이 잠금을 오래 쥐면 판정을 포기한다.
    const resolving = paused();
    const resolved = receive(resolving.db, 'AdGuardDown', { status: 'resolved' });
    await resolving.reached;
    const gaveUp = judge(id);
    await blocked();
    assert.deepEqual([await gaveUp, await cancels(h), failures(h).length], [false, [], 1]);
    resolving.go();
    await resolved;

    // 거꾸로 판정이 잠금을 쥔 채 느려도 다른 경보의 수신은 실패하지 않는다. 시한을 넘긴 판정은 취소를 남기지 않는다.
    const slow = paused();
    const slowJudge = supervisor(h, { db: slow.db }).judge(id);
    await slow.reached;
    const other = receive(h.db, 'PGBackupStale');
    await blocked();
    await other;
    assert.deepEqual([await slowJudge, await cancels(h)], [false, []]);
    slow.go();

    // 판정이 취소를 적는 중이면, 자기 판정에 실패한 다른 물음의 표시는 그 커밋을 기다리고 원문을 주지 않는다.
    const dropping = paused();
    const dropped = supervisor(h, { db: dropping.db }).judge(id);
    await dropping.reached;
    const mine = pool();
    const second = supervisor(h, { db: { query: (sql, params) => mine.query(sql, params), transaction: async (fn, deadline) => { if (deadline) throw new Error('Connection terminated'); return mine.transaction(fn); } } });
    const asked = second.ask(id);
    await blocked();
    dropping.go();
    assert.deepEqual([await dropped, await asked, second.kicks], [true, 'unavailable', [true]]);
    assert.deepEqual([(await cancels(h)).length, await verdicts(h), drops(h).length], [1, [['dropped', 'resolved']], 1]);

    // 둘이 함께 물어도 한 번만 버린다.
    h.f.advance(DAY);
    await receive(h.db, 'CNPGClusterNotHealthy');
    await bot.pump();
    await receive(h.db, 'CNPGClusterNotHealthy', { status: 'resolved' });
    const next = await automaticId(h, -1);
    assert.deepEqual(await Promise.all([pool(), pool()].map(db => supervisor(h, { db }).ask(next))), ['unavailable', 'unavailable']);
    assert.deepEqual([(await cancels(h)).length, drops(h).length], [2, 2]);
  } finally {
    for (const release of releases) release();
    await Promise.all(pools.map(p => p.end().catch(() => {})));
    await dropDatabase(admin, name);
    await admin.end();
  }
});
