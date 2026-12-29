import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { BriefingScheduler } from '../src/briefing.js';
import type { Observation } from '../src/briefing.js';
import { BACKUP_STALE_MS, CERT_QUERIES, DISK_QUERIES, RESTORE_ANNOTATIONS, backupSource, briefingSources, certificateSource, diskForecast, diskSource,
  restoreCheck, scheduledJobSource } from '../src/briefing-observations.js';
import { grafanaSeries, kubernetesTransport } from '../src/read-transports.js';
import type { Series, SeriesReader } from '../src/read-transports.js';
import { fixture, localDatabase } from './helpers.js';

// 브리핑 관측 어댑터(B5). 가짜 Kubernetes API 응답만 쓴다. 실제 클러스터에는 연결하지 않는다.
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2027, 0, 15, 23, 50);
const now = () => NOW;
const iso = (ts: number) => new Date(ts).toISOString();
const CLUSTER_PATH = '/apis/postgresql.cnpg.io/v1/namespaces/database/clusters/pg';
const BACKUPS_PATH = '/apis/postgresql.cnpg.io/v1/namespaces/database/backups?labelSelector=cnpg.io%2Fcluster%3Dpg';
const CRONJOBS_PATH = '/apis/batch/v1/cronjobs';

const cluster = (conditions: { type: string; status: string }[] = [
  { type: 'ContinuousArchiving', status: 'True' }, { type: 'LastBackupSucceeded', status: 'True' }]) =>
  ({ metadata: { name: 'pg', namespace: 'database' }, status: { conditions } });
const backup = (name: string, phase: string, startedAt: number, stoppedAt?: number, extra: Record<string, unknown> = {}) => ({
  metadata: { name, namespace: 'database', creationTimestamp: iso(startedAt) }, spec: { cluster: { name: 'pg' } },
  status: { phase, startedAt: iso(startedAt), ...(stoppedAt === undefined ? {} : { stoppedAt: iso(stoppedAt) }), ...extra } });
const cronjob = (name: string, status: Record<string, unknown>, suspend = false) =>
  ({ metadata: { name, namespace: 'app-a', uid: `uid-${name}` }, spec: { schedule: '0 3 * * *', suspend }, status });
const JOBS_PATH = '/apis/batch/v1/namespaces/app-a/jobs';
// CronJob 컨트롤러가 만드는 Job 모양: 이름 <CronJob>-<예약 시각(분)>, 예약 시각 annotation, CronJob ownerReference.
const job = (cron: string, scheduledAt: number, status: Record<string, unknown>,
  options: { annotation?: boolean; owner?: string; ownerUid?: string; name?: string } = {}) => {
  const name = options.name ?? `${cron}-${Math.floor(scheduledAt / 60_000)}`;
  return { metadata: { name, namespace: 'app-a', uid: `uid-job-${name}`,
    ...(options.annotation === false ? {} : { annotations: { 'batch.kubernetes.io/cronjob-scheduled-timestamp': iso(scheduledAt) } }),
    ownerReferences: [{ apiVersion: 'batch/v1', kind: 'CronJob', name: options.owner ?? cron, uid: options.ownerUid ?? `uid-${options.owner ?? cron}`, controller: true }] },
  status };
};
const complete = (start: number, end: number) => ({ startTime: iso(start), completionTime: iso(end), conditions: [{ type: 'Complete', status: 'True' }] });
const failedRun = (start: number) => ({ startTime: iso(start), conditions: [{ type: 'Failed', status: 'True' }] });
const runningRun = (start: number) => ({ startTime: iso(start), active: 1 });
const ref = (value: ReturnType<typeof job>) => ({ kind: 'Job', name: value.metadata.name, namespace: 'app-a', uid: value.metadata.uid });

type Reply = unknown | Error;
function mock(replies: Record<string, Reply>) {
  const seen: string[] = [];
  return { seen, get: async (path: string, signal: AbortSignal) => {
    assert.ok(signal instanceof AbortSignal);
    seen.push(path);
    const reply = Object.hasOwn(replies, path) ? replies[path] : new Error('read_http_404');
    if (reply instanceof Error) throw reply;
    return structuredClone(reply);
  } };
}
const healthyBackups = () => ({ items: [backup('pg-daily-1', 'completed', NOW - 19 * HOUR - 3000, NOW - 19 * HOUR)] });
const readBackup = (replies: Record<string, Reply>) => backupSource(mock(replies), now, { namespace: 'database', cluster: 'pg' }).read();

test('[T20 B5] 백업 정상: 고정 경로 둘만 읽고 관측 시각은 읽은 시각, 복원 기록이 없으면 덧붙이는 말로만 알림', async () => {
  const k8s = mock({ [CLUSTER_PATH]: cluster(), [BACKUPS_PATH]: healthyBackups() });
  const source = backupSource(k8s, now, { namespace: 'database', cluster: 'pg' });
  assert.equal(source.kind, 'backup');
  const value = await source.read();
  assert.deepEqual(value, { observedAt: NOW, status: 'ok', summary: '', note: '백업을 되살려 본 기록은 아직 없어요.' });
  assert.deepEqual(k8s.seen.sort(), [BACKUPS_PATH, CLUSTER_PATH].sort());
});

test('[T20 B5] 백업 오래됨·빈 결과·최근 실패·WAL 아카이브 실패는 정상이 아님', async () => {
  const stale = await readBackup({ [CLUSTER_PATH]: cluster(),
    [BACKUPS_PATH]: { items: [backup('old', 'completed', NOW - BACKUP_STALE_MS - HOUR, NOW - BACKUP_STALE_MS - HOUR + 1000)] } });
  assert.equal(stale.status, 'problem');
  assert.equal(stale.summary, '마지막으로 성공한 백업이 26시간 전이에요(기준 26시간).');

  const empty = await readBackup({ [CLUSTER_PATH]: cluster(), [BACKUPS_PATH]: { items: [] } });
  assert.deepEqual([empty.status, empty.summary], ['problem', '완료된 백업이 없어요.']);

  const failed = await readBackup({ [CLUSTER_PATH]: cluster(), [BACKUPS_PATH]: { items: [
    backup('pg-daily-1', 'completed', NOW - 25 * HOUR - 3000, NOW - 25 * HOUR),
    // 오류 원문에는 저장소 주소가 섞일 수 있다. 요약에 나오면 안 된다.
    backup('pg-daily-2', 'failed', NOW - HOUR, undefined, { error: 'upload to s3://fixture-bucket/path failed' })] } });
  assert.equal(failed.status, 'problem');
  assert.equal(failed.summary, '가장 최근 백업이 실패했어요.');
  assert.doesNotMatch(failed.summary, /s3:|fixture-bucket|path/);

  const running = await readBackup({ [CLUSTER_PATH]: cluster(), [BACKUPS_PATH]: { items: [...healthyBackups().items,
    backup('pg-daily-2', 'running', NOW - 60_000)] } });
  assert.equal(running.status, 'ok', '진행 중 백업은 문제로 보지 않음');

  for (const [conditions, status, summary] of [
    [[{ type: 'ContinuousArchiving', status: 'False' }], 'problem', '백업 뒤에 바뀐 내용을 보관하지 못하고 있어요.'],
    [[], 'unsure', '백업 뒤에 바뀐 내용을 보관하고 있는지 확인하지 못했어요.'],
    [[{ type: 'ContinuousArchiving', status: 'True' }, { type: 'LastBackupSucceeded', status: 'False' }], 'problem', '가장 최근 백업이 실패했어요.'],
  ] as const) {
    const value = await readBackup({ [CLUSTER_PATH]: cluster([...conditions]), [BACKUPS_PATH]: healthyBackups() });
    assert.deepEqual([value.status, value.summary], [status, summary]);
  }

  // 라벨 선택이 무시된 응답이어도 다른 클러스터의 성공 백업으로 정상이 되지 않는다.
  const other = backup('other', 'completed', NOW - HOUR, NOW - HOUR + 1000);
  other.spec.cluster.name = 'other-pg';
  const foreign = await readBackup({ [CLUSTER_PATH]: cluster(), [BACKUPS_PATH]: { items: [other] } });
  assert.deepEqual([foreign.status, foreign.summary], ['problem', '완료된 백업이 없어요.']);
});

test('[T20 B5] 백업 읽기 실패·권한 없음·모양이 틀린 응답은 관측을 내지 않음(throw)', async () => {
  await assert.rejects(readBackup({ [CLUSTER_PATH]: new Error('read_http_403'), [BACKUPS_PATH]: healthyBackups() }), /read_http_403/);
  await assert.rejects(readBackup({ [CLUSTER_PATH]: cluster(), [BACKUPS_PATH]: new Error('read_http_403') }), /read_http_403/);
  await assert.rejects(readBackup({ [CLUSTER_PATH]: cluster(), [BACKUPS_PATH]: { kind: 'Status' } }));
  await assert.rejects(readBackup({ [CLUSTER_PATH]: { ...cluster(), metadata: { name: 'other', namespace: 'database' } },
    [BACKUPS_PATH]: healthyBackups() }), /unexpected_object/);
  const badTime = healthyBackups();
  (badTime.items[0]!.status as Record<string, unknown>).stoppedAt = 'not-a-time';
  await assert.rejects(readBackup({ [CLUSTER_PATH]: cluster(), [BACKUPS_PATH]: badTime }));
  assert.throws(() => backupSource(mock({}), now, { namespace: '../x', cluster: 'pg' }), /invalid_backup_target/);
});

test('[T20 B5] 예약 작업: 빈 목록·정상·실패·중지·실행 기록 없음·멈춘 실행·읽기 실패', async () => {
  const read = (reply: Reply, jobs: unknown[] = []) => scheduledJobSource(mock({ [CRONJOBS_PATH]: reply, [JOBS_PATH]: { items: jobs } }), now).read();
  assert.deepEqual(await read({ items: [] }), { observedAt: NOW, status: 'ok', summary: '' });
  const backupDone = job('a-valkey-backup', NOW - 2 * HOUR, complete(NOW - 2 * HOUR + 1000, NOW - 2 * HOUR + 30_000));
  const reportRun = job('a-report', NOW - 60_000, runningRun(NOW - 59_000));
  const fine = await read({ items: [
    cronjob('a-valkey-backup', { lastScheduleTime: iso(NOW - 2 * HOUR), lastSuccessfulTime: iso(NOW - 2 * HOUR + 30_000) }),
    cronjob('a-report', { lastScheduleTime: iso(NOW - 60_000), lastSuccessfulTime: iso(NOW - DAY), active: [ref(reportRun)] }),
  ] }, [backupDone, reportRun]);
  assert.deepEqual([fine.status, fine.summary], ['ok', '']);
  const done = await read({ items: [cronjob('a-valkey-backup', { lastScheduleTime: iso(NOW - 2 * HOUR) })] }, [backupDone]);
  assert.deepEqual([done.status, done.summary], ['ok', '']);
  const stuckRun = job('stuck', NOW - DAY - HOUR, runningRun(NOW - DAY - HOUR + 1000));
  const bad = await read({ items: [
    cronjob('failed', { lastScheduleTime: iso(NOW - HOUR), lastSuccessfulTime: iso(NOW - DAY) }),
    cronjob('never-succeeded', { lastScheduleTime: iso(NOW - HOUR) }),
    cronjob('paused', { lastScheduleTime: iso(NOW - HOUR), lastSuccessfulTime: iso(NOW - HOUR + 1000) }, true),
    cronjob('never-ran', {}),
    cronjob('stuck', { lastScheduleTime: iso(NOW - DAY - HOUR), active: [ref(stuckRun)] }),
    cronjob('ok', { lastScheduleTime: iso(NOW - HOUR), lastSuccessfulTime: iso(NOW - HOUR + 1000) }),
  ] }, [job('failed', NOW - HOUR, failedRun(NOW - HOUR + 1000)), job('never-succeeded', NOW - HOUR, failedRun(NOW - HOUR + 1000)),
    stuckRun, job('ok', NOW - HOUR, complete(NOW - HOUR + 1000, NOW - HOUR + 2000))]);
  assert.equal(bad.status, 'problem');
  assert.equal(bad.summary, '예약 작업 2개의 마지막 실행이 실패했어요. 예약 작업 1개의 실행이 24시간 넘게 끝나지 않았어요. '
    + '예약 작업 1개의 마지막 결과는 확인하지 못했어요.');
  assert.equal(bad.note, '멈춰 둔 예약 작업이 1개 있어요.');
  // 멈춰 둔 것만 있으면 할 일도, 확인하지 못한 것도 아니다.
  const paused = await read({ items: [cronjob('paused', {}, true)] });
  assert.deepEqual([paused.status, paused.summary, paused.note], ['ok', '', '멈춰 둔 예약 작업이 1개 있어요.']);
  const many = await read({ items: Array.from({ length: 7 }, (_, i) => cronjob(`job-${i}`, {})) });
  assert.deepEqual([many.status, many.summary], ['unsure', '예약 작업 7개의 마지막 결과는 확인하지 못했어요.']);
  await assert.rejects(read(new Error('read_http_403')), /read_http_403/);
  await assert.rejects(read({ items: [{ metadata: { name: 'x' } }] }));
});

test('온전히 읽었다고 볼 수 없으면 정상이 아님: 다음 쪽이 남은 목록, 미래 시각, 결과를 모르는 백업, 멈춰 둔 채 도는 Job', async () => {
  const paged = { items: [], metadata: { continue: 'next' } };
  await assert.rejects(readBackup({ [CLUSTER_PATH]: cluster(), [BACKUPS_PATH]: { ...healthyBackups(), ...{ metadata: paged.metadata } } }), /next_page/);
  const jobs = (cron: unknown, list: unknown = { items: [] }) => scheduledJobSource(mock({ [CRONJOBS_PATH]: cron, [JOBS_PATH]: list }), now).read();
  await assert.rejects(jobs(paged), /next_page/);
  await assert.rejects(jobs({ items: [cronjob('a', { lastScheduleTime: iso(NOW - HOUR) })] }, paged), /next_page/);

  const future = await readBackup({ [CLUSTER_PATH]: cluster(), [BACKUPS_PATH]: { items: [backup('b', 'completed', NOW - HOUR, NOW + DAY)] } });
  assert.deepEqual([future.status, future.summary], ['unsure', '백업을 마친 시각이 잘못된 기록이 있어 마지막으로 성공한 때를 확인하지 못했어요.']);
  const unknown = await readBackup({ [BACKUPS_PATH]: healthyBackups(),
    [CLUSTER_PATH]: cluster([{ type: 'ContinuousArchiving', status: 'True' }, { type: 'LastBackupSucceeded', status: 'Unknown' }]) });
  assert.deepEqual([unknown.status, unknown.summary], ['unsure', '가장 최근 백업의 결과는 확인하지 못했어요.']);

  for (const [started, status, summary] of [[NOW - 25 * HOUR, 'problem', '예약 작업 1개의 실행이 24시간 넘게 끝나지 않았어요.'],
    [NOW + HOUR, 'unsure', '예약 작업 1개의 마지막 결과는 확인하지 못했어요.'], [NOW - HOUR, 'ok', '']] as const) {
    const run = job('paused', NOW - 25 * HOUR, runningRun(started));
    const value = await jobs({ items: [cronjob('paused', { lastScheduleTime: iso(NOW - 25 * HOUR), active: [ref(run)] }, true)] }, { items: [run] });
    assert.deepEqual([value.status, value.summary], [status, summary]);
  }
});

test('멈춘 예약 작업: 마지막 회차의 Job이 실패했으면 실패로 세고, 성공했거나 실행이 없으면 멈춰 둔 것으로만 셈', async () => {
  const at = NOW - HOUR, failed = job('paused', at, failedRun(at + 1000)), older = job('paused', at - DAY, failedRun(at - DAY + 1000));
  const done = job('paused', at, complete(at + 1000, at + 2000));
  const read = (jobs: unknown[], active: unknown[] = [], lastScheduleTime: number | null = at) => scheduledJobSource(mock({ [JOBS_PATH]: { items: jobs },
    [CRONJOBS_PATH]: { items: [cronjob('paused', { ...(lastScheduleTime === null ? {} : { lastScheduleTime: iso(lastScheduleTime) }), active }, true)] } }), now).read();
  // 목록을 읽는 사이에 끝나 active에 남은 실패와, 이미 active에서 빠진 실패가 같다.
  for (const active of [[ref(failed)], []]) {
    const value = await read([failed], active);
    assert.deepEqual([value.status, value.summary, value.note], ['problem', '예약 작업 1개의 마지막 실행이 실패했어요.', undefined]);
  }
  for (const [jobs, last] of [[[done, older], at], [[older], at], [[], at], [[], null]] as const) {
    const value = await read([...jobs], [], last);
    assert.deepEqual([value.status, value.summary, value.note], ['ok', '', '멈춰 둔 예약 작업이 1개 있어요.']);
  }
});

test('멈춘 예약 작업: 마지막 회차일 수 있는 Job이 남았는데 연결할 수 없으면 멈춰 둔 것이 아니라 확인하지 못한 것', async () => {
  const at = NOW - HOUR, UNSURE = ['unsure', '예약 작업 1개의 마지막 결과는 확인하지 못했어요.', undefined], RESTING = ['ok', '', '멈춰 둔 예약 작업이 1개 있어요.'];
  const read = async (run: ReturnType<typeof job>, scheduled: boolean, inActive = false) => {
    const value = await scheduledJobSource(mock({ [JOBS_PATH]: { items: [run] }, [CRONJOBS_PATH]: { items: [cronjob('paused',
      { ...(scheduled ? { lastScheduleTime: iso(at) } : {}), ...(inActive ? { active: [ref(run)] } : {}) }, true)] } }), now).read();
    return [value.status, value.summary, value.note];
  };
  const failed = (scheduledAt = at, options: Parameters<typeof job>[3] = {}, metadata: Record<string, unknown> = {}) => {
    const run = job('paused', scheduledAt, failedRun(scheduledAt + 1000), options);
    return { ...run, metadata: { ...run.metadata, ...metadata } };
  };
  const annotation = (value: string) => ({ annotations: { 'batch.kubernetes.io/cronjob-scheduled-timestamp': value } });
  // 예약 시각을 읽지 못함(active에 남은 것과 빠진 것), 이름과 예약 시각이 어긋남, 마지막보다 뒤의 회차, 소유자가 빠짐.
  assert.deepEqual(await read(failed(at, {}, annotation('bad-time')), true, true), UNSURE);
  assert.deepEqual(await read(failed(at, {}, annotation('bad-time')), true), UNSURE);
  assert.deepEqual(await read(failed(at, {}, annotation(iso(at - DAY))), true), UNSURE);
  assert.deepEqual(await read(failed(at + 30 * 60_000), true), UNSURE);
  assert.deepEqual(await read(failed(at, {}, { ownerReferences: undefined }), true), UNSURE);
  assert.deepEqual(await read(failed(at, {}, { ownerReferences: [{ kind: 'CronJob', name: 'paused' }] }), true), UNSURE);
  assert.deepEqual(await read(failed(at, { annotation: false, name: 'renamed' }), true, true), UNSURE);
  // 마지막 예약 시각이 빠졌는데 회차의 Job이 남아 있음.
  assert.deepEqual(await read(failed(), false), UNSURE);
  // 앞선 회차, 손으로 만든 실행, 다른 CronJob의 Job은 마지막 회차가 아니다.
  for (const other of [failed(at - DAY), failed(at - DAY, { annotation: false }), failed(at, { annotation: false, name: 'paused-by-hand' }),
    failed(at, { ownerUid: 'uid-old' }), failed(at, { owner: 'other', name: 'other-1' })]) assert.deepEqual(await read(other, true), RESTING, other.metadata.name);
  assert.deepEqual(await read(failed(at, { annotation: false, name: 'paused-by-hand' }), false), RESTING);
});

test('예약 작업: 마지막 회차의 성공이나 실행 중을 읽었어도 마지막 회차일 수 있는 Job이 더 있으면 정상이 아님', async () => {
  const at = NOW - HOUR, later = at + 30 * 60_000, STAMP = 'batch.kubernetes.io/cronjob-scheduled-timestamp';
  const done = job('a', at, complete(at + 1000, at + 2000)), running = job('a', at, runningRun(at + 1000)), broken = job('a', at, failedRun(at + 1000));
  const failed = (scheduledAt: number, options: Parameters<typeof job>[3] = {}, metadata: Record<string, unknown> = {}) => {
    const run = job('a', scheduledAt, failedRun(scheduledAt + 1000), options);
    return { ...run, metadata: { ...run.metadata, ...metadata } };
  };
  const stamped = (value: string) => ({ annotations: { [STAMP]: value } });
  const maybe: [string, ReturnType<typeof failed>, boolean?][] = [
    ['뒤 회차의 이름, 읽지 못하는 예약 시각', failed(later, {}, stamped('bad-time'))],
    ['뒤 회차의 이름, 앞선 예약 시각', failed(later, {}, stamped(iso(at - DAY)))],
    ['앞선 회차의 이름, 뒤 예약 시각', failed(at - DAY, {}, stamped(iso(later)))],
    ['예약 시각이 없는 뒤 회차', failed(later, { annotation: false })],
    ['분명한 뒤 회차', failed(later)],
    ['소유자가 빠진 뒤 회차', failed(later, {}, { ownerReferences: undefined })],
    ['실행 중 목록에만 이어진 Job', failed(later, { annotation: false, name: 'renamed' }, { ownerReferences: undefined }), true],
  ];
  const not: [string, ReturnType<typeof failed>][] = [
    ['앞선 회차', failed(at - DAY)],
    ['예약 시각이 없는 앞선 회차', failed(at - DAY, { annotation: false })],
    ['손으로 만든 실행', failed(later, { annotation: false, name: 'a-by-hand' })],
    ['초로 이름을 지은 손 실행', failed(later, { name: `a-${NOW / 1000}` }, { annotations: { 'cronjob.kubernetes.io/instantiate': 'manual' } })],
    ['지웠다 다시 만들기 전 작업의 Job', failed(later, { ownerUid: 'uid-old' })],
    ['다른 예약 작업의 Job', failed(later, { owner: 'other' })],
  ];
  for (const suspend of [true, false]) {
    const read = async (last: ReturnType<typeof job>, other: ReturnType<typeof failed>, listed = false) => {
      const active = [...(last === running ? [ref(last)] : []), ...(listed ? [ref(other)] : [])];
      const seen = [];
      for (const items of [[other, last], [last, other]]) {
        const value = await scheduledJobSource(mock({ [JOBS_PATH]: { items },
          [CRONJOBS_PATH]: { items: [cronjob('a', { lastScheduleTime: iso(at), active }, suspend)] } }), now).read();
        seen.push([value.status, value.summary, value.note]);
      }
      assert.deepEqual(seen[0], seen[1], 'Job의 차례와 상관없음');
      return seen[0];
    };
    for (const last of [done, running]) {
      for (const [name, other, listed] of maybe) {
        assert.deepEqual(await read(last, other, listed), ['unsure', '예약 작업 1개의 마지막 결과는 확인하지 못했어요.', undefined], `${name} suspend=${suspend}`);
      }
      for (const [name, other] of not) {
        assert.deepEqual(await read(last, other), ['ok', '', suspend ? '멈춰 둔 예약 작업이 1개 있어요.' : undefined], `${name} suspend=${suspend}`);
      }
    }
    // 같은 회차의 Job이 둘이면 먼저 찾은 것에 따라 실패나 미확인이다. 정상만은 아니다.
    for (const items of [[done, failed(at, { name: 'a-again' })], [failed(at, { name: 'a-again' }), done]]) {
      const value = await scheduledJobSource(mock({ [JOBS_PATH]: { items }, [CRONJOBS_PATH]: { items: [cronjob('a', { lastScheduleTime: iso(at) }, suspend)] } }), now).read();
      assert.notEqual(value.status, 'ok');
    }
    // 읽은 마지막 회차가 분명히 실패했으면 다른 Job과 상관없이 실패다.
    assert.deepEqual(await read(broken, maybe[0]![1]), ['problem', '예약 작업 1개의 마지막 실행이 실패했어요.', undefined]);
  }
});

test('예약 작업: 실행 중 목록에 없는 마지막 Job에 끝났다는 조건이 없으면 정상이 아님', async () => {
  for (const suspend of [false, true]) {
    const value = await scheduledJobSource(mock({ [JOBS_PATH]: { items: [job('a', NOW - HOUR, runningRun(NOW - HOUR + 1000))] },
      [CRONJOBS_PATH]: { items: [cronjob('a', { lastScheduleTime: iso(NOW - HOUR) }, suspend)] } }), now).read();
    assert.deepEqual([value.status, value.summary], ['unsure', '예약 작업 1개의 마지막 결과는 확인하지 못했어요.']);
  }
});

test('백업: 가장 최근 백업의 시작 시각이나 단계를 읽지 못하면 앞선 성공으로 정상이라고 하지 않음', async () => {
  const archiving = { type: 'ContinuousArchiving', status: 'True' };
  const read = async (latest: Record<string, unknown>, conditions?: { type: string; status: string }[]) => {
    const value = await readBackup({ [CLUSTER_PATH]: cluster(conditions), [BACKUPS_PATH]: { items: [...healthyBackups().items, latest] } });
    return [value.status, value.summary];
  };
  const spec = { cluster: { name: 'pg' } }, metadata = { name: 'b2', namespace: 'database', creationTimestamp: iso(NOW - HOUR) };
  const UNSURE = ['unsure', '가장 최근 백업의 결과는 확인하지 못했어요.'];
  assert.deepEqual(await read({ metadata: { name: 'b2', namespace: 'database' }, spec, status: { phase: 'failed' } }), UNSURE);
  assert.deepEqual(await read({ metadata, spec }), UNSURE);
  assert.deepEqual(await read({ metadata, spec, status: { phase: 'unheard-of' } }), UNSURE);
  assert.deepEqual(await read(backup('b2', 'running', NOW - HOUR), [archiving]), UNSURE);
  // 결과가 백업 기록에 있으면 Cluster 조건이 없어도 안다.
  assert.deepEqual(await read(backup('b2', 'completed', NOW - HOUR, NOW - HOUR + 1000), [archiving]), ['ok', '']);
});

test('Kubernetes 읽기: 206이나 다음 쪽이 있는 응답은 하루 글에서만 읽지 못한 것이고, 같은 연결의 다른 조회는 그대로 읽음', async () => {
  const deployment = { metadata: { name: 'fixture', namespace: 'app-a', generation: 1 }, spec: { replicas: 1 },
    status: { observedGeneration: 1, readyReplicas: 1, availableReplicas: 1, updatedReplicas: 1 } };
  const run = job('a', NOW - HOUR, complete(NOW - HOUR + 1000, NOW - HOUR + 2000));
  const bodies: Record<string, unknown> = { [CLUSTER_PATH]: cluster(), [BACKUPS_PATH]: healthyBackups(), [JOBS_PATH]: { items: [run] },
    [CRONJOBS_PATH]: { items: [cronjob('a', { lastScheduleTime: iso(NOW - HOUR) })] }, '/apis/apps/v1/namespaces/app-a/deployments/fixture': deployment };
  let partial: string | undefined, init: ResponseInit = {};
  const kubernetes = kubernetesTransport({ base: 'http://kubernetes.fixture', tokenFile: 'token', caFile: null, applications: [], readText: async () => 'fixture-sa-token',
    send: async url => { const path = String(url).slice('http://kubernetes.fixture'.length); return Response.json(bodies[path], path === partial ? init : {}); } });
  const [backups, crons] = briefingSources({ kubernetes }, now);
  assert.deepEqual([(await backups!.read()).status, (await crons!.read()).status], ['ok', 'ok']);
  for (init of [{ status: 206 }, { headers: { link: '<https://kubernetes.fixture/page2>; rel="next"' } }]) {
    for (const [source, path] of [[backups, CLUSTER_PATH], [backups, BACKUPS_PATH], [crons, CRONJOBS_PATH], [crons, JOBS_PATH]] as const) {
      partial = path; await assert.rejects(source!.read(), /read_incomplete/, path);
    }
    partial = '/apis/apps/v1/namespaces/app-a/deployments/fixture';
    const bytes = await kubernetes.query({ datasource: 'kubernetes', namespace: 'app-a', query: 'deployment/fixture', from: NOW - HOUR, to: NOW, limit: 10, maxBytes: 4096,
      timeoutMs: 5000, signal: AbortSignal.timeout(5000) });
    assert.deepEqual(JSON.parse(new TextDecoder().decode(bytes)), { observedAt: NOW, rows: [{ status: 'healthy', value: 1 }] });
    assert.deepEqual(await kubernetes.get(partial, AbortSignal.timeout(5000)), deployment);
  }
});

// concurrencyPolicy Allow면 새 회차마다 lastScheduleTime이 갱신된다. 예약 시각이 아니라
// active가 가리키는 개별 Job의 시작 시각으로 장기 실행을 본다.
test('[T20 B5 fix] Allow 동시 실행: 새 회차가 예약돼도 오래 실행 중인 옛 Job을 장기 실행으로 잡음', async () => {
  const oldAt = NOW - 30 * HOUR, newAt = NOW - HOUR;
  const read = (jobs: unknown[], active: unknown[]) => scheduledJobSource(mock({
    [CRONJOBS_PATH]: { items: [cronjob('allow', { lastScheduleTime: iso(newAt), lastSuccessfulTime: iso(NOW - 2 * HOUR), active })] },
    [JOBS_PATH]: { items: jobs } }), now).read();
  const oldJob = job('allow', oldAt, runningRun(oldAt + 1000)), newJob = job('allow', newAt, runningRun(newAt + 1000));
  const stuck = await read([oldJob, newJob], [ref(oldJob), ref(newJob)]);
  assert.deepEqual([stuck.status, stuck.summary], ['problem', '예약 작업 1개의 실행이 24시간 넘게 끝나지 않았어요.']);

  // 시작 시각을 읽을 수 없으면 장기 실행 여부를 정상으로 두지 않는다.
  const noStart = job('allow', oldAt, {});
  const unknown = await read([noStart, newJob], [ref(noStart), ref(newJob)]);
  assert.deepEqual([unknown.status, unknown.summary], ['unsure', '예약 작업 1개의 마지막 결과는 확인하지 못했어요.']);
  const missing = await read([newJob], [ref(oldJob), ref(newJob)]);
  assert.deepEqual([missing.status, missing.summary], ['unsure', '예약 작업 1개의 마지막 결과는 확인하지 못했어요.']);
  // uid가 다른 같은 이름 Job(지워졌다 다시 만든 Job)은 active 항목과 연결하지 않는다.
  const recreated = { ...oldJob, metadata: { ...oldJob.metadata, uid: 'uid-other' } };
  assert.equal((await read([recreated, newJob], [ref(oldJob), ref(newJob)])).status, 'unsure');

  const fresh = await read([newJob], [ref(newJob)]);
  assert.deepEqual([fresh.status, fresh.summary], ['ok', '']);
  await assert.rejects(scheduledJobSource(mock({ [CRONJOBS_PATH]: { items: [cronjob('allow', { lastScheduleTime: iso(newAt) })] },
    [JOBS_PATH]: new Error('read_http_403') }), now).read(), /read_http_403/);
});

// lastSuccessfulTime >= lastScheduleTime은 마지막 회차의 성공이 아니다
// (10:00 회차가 11:10 성공, 11:00 회차가 11:05 실패). 마지막 예약 회차의 Job 조건을 본다.
test('[T20 B5 fix] 마지막 회차: 이전 회차의 늦은 성공이 마지막 회차의 실패·미확인을 덮지 않음', async () => {
  const t10 = NOW - 13 * HOUR, t11 = t10 + HOUR;
  const status = { lastScheduleTime: iso(t11), lastSuccessfulTime: iso(t10 + 70 * 60_000) };
  const read = (jobs: unknown[]) => scheduledJobSource(mock({ [CRONJOBS_PATH]: { items: [cronjob('report', status)] },
    [JOBS_PATH]: { items: jobs } }), now).read();
  const UNKNOWN_RESULT = ['unsure', '예약 작업 1개의 마지막 결과는 확인하지 못했어요.'];
  const job10 = job('report', t10, complete(t10 + 1000, t10 + 70 * 60_000));
  const failed = await read([job10, job('report', t11, failedRun(t11 + 1000))]);
  assert.deepEqual([failed.status, failed.summary], ['problem', '예약 작업 1개의 마지막 실행이 실패했어요.']);

  // 마지막 회차 Job이 이력 정리로 없으면 성공을 확정하지 않는다.
  const gone = await read([job10]);
  assert.deepEqual([gone.status, gone.summary], UNKNOWN_RESULT);
  // 같은 예약 시각이어도 다른 CronJob이나 이전 CronJob(uid 다름)의 Job은 연결하지 않는다.
  const foreign = await read([job10, job('other', t11, complete(t11, t11 + 1000)),
    job('report', t11, complete(t11, t11 + 1000), { name: 'report-old', ownerUid: 'uid-old' })]);
  assert.deepEqual([foreign.status, foreign.summary], UNKNOWN_RESULT);
  // 끝나지도, 실행 중이지도 않은 Job(조건 없음, 시작 시각 없음)은 결과 미확인이다.
  const pending = await read([job10, job('report', t11, {})]);
  assert.deepEqual([pending.status, pending.summary], UNKNOWN_RESULT);

  // 마지막 회차가 Complete=True일 때만 성공. annotation이 없으면 컨트롤러 이름 규칙으로 연결한다.
  const ok = await read([job10, job('report', t11, complete(t11 + 1000, t11 + 60_000))]);
  assert.deepEqual([ok.status, ok.summary], ['ok', '']);
  const byName = await read([job10, job('report', t11, complete(t11 + 1000, t11 + 60_000), { annotation: false })]);
  assert.deepEqual([byName.status, byName.summary], ['ok', '']);
  // annotation이 다른 회차를 가리키면 이름이 맞아도 연결하지 않는다.
  const wrong = job('report', t11, complete(t11 + 1000, t11 + 60_000), { annotation: false });
  Object.assign(wrong.metadata, { annotations: { 'batch.kubernetes.io/cronjob-scheduled-timestamp': iso(t10) } });
  assert.equal((await read([wrong])).status, 'unsure');
});

// 진입점이 넘길 객체(kubernetesTransport 반환값)로 실제 HTTP 경로·SA 토큰·권한 없음 응답을 본다.
let server: Server;
let base: string;
let handler: (req: IncomingMessage, res: ServerResponse) => void;
let seen: { url: string; auth: string | undefined; method: string }[];
let database: Awaited<ReturnType<typeof localDatabase>>;
before(async () => {
  database = await localDatabase();
  server = createServer((req, res) => { seen.push({ url: req.url ?? '', auth: req.headers.authorization, method: req.method ?? '' }); handler(req, res); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { server.closeAllConnections(); server.close(); await database.pg.close(); });
beforeEach(() => { seen = []; handler = (_req, res) => res.writeHead(404).end(); });
const json = (res: ServerResponse, value: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
const transport = () => kubernetesTransport({ base, tokenFile: '/fixture/token', caFile: null, applications: [], readText: async () => 'fixture-sa-token\n' });
function serve(routes: Record<string, unknown>) {
  handler = (req, res) => {
    const route = routes[req.url ?? ''];
    if (route === undefined) return res.writeHead(404).end();
    if (typeof route === 'number') return json(res, { kind: 'Status', code: route }, route);
    json(res, route);
  };
}

test('[T20 B5] briefingSources: 읽기 transport의 연결로 고정 경로를 GET하고 403은 읽기 실패', async () => {
  const kubernetes = transport();
  serve({ [CLUSTER_PATH]: cluster(), [BACKUPS_PATH]: healthyBackups(), [CRONJOBS_PATH]: { items: [] } });
  const sources = briefingSources({ kubernetes }, now);
  assert.deepEqual(sources.map(s => [s.id, s.kind]), [['backup:database/pg', 'backup'], ['scheduled_job:cronjobs', 'scheduled_job']]);
  const values = await Promise.all(sources.map(s => s.read()));
  assert.deepEqual(values.map(v => v.status), ['ok', 'ok']);
  assert.deepEqual(seen.map(s => s.url).sort(), [BACKUPS_PATH, CLUSTER_PATH, CRONJOBS_PATH].sort());
  assert.ok(seen.every(s => s.method === 'GET' && s.auth === 'Bearer fixture-sa-token'));
  // CronJob이 있으면 그 namespace의 Job 목록만 고정 모양 경로로 더 읽는다.
  seen = [];
  serve({ [CRONJOBS_PATH]: { items: [cronjob('a-report', { lastScheduleTime: iso(NOW - HOUR) })] },
    [JOBS_PATH]: { items: [job('a-report', NOW - HOUR, complete(NOW - HOUR + 1000, NOW - HOUR + 2000))] } });
  assert.equal((await sources[1]!.read()).status, 'ok');
  assert.deepEqual(seen.map(s => [s.method, s.url]), [['GET', CRONJOBS_PATH], ['GET', JOBS_PATH]]);
  serve({ [CLUSTER_PATH]: cluster(), [BACKUPS_PATH]: 403, [CRONJOBS_PATH]: 403 });
  for (const source of sources) await assert.rejects(source.read(), /read_http_403/);
  await kubernetes.close();
});

const SLOT = Date.UTC(2027, 0, 15, 23, 50);
// 실제 원본으로 하루치 글을 만든다. 글이 없으면(보내지 않은 날) null이다.
async function daily(sources: (now: () => number) => ReturnType<typeof briefingSources>) {
  const f = await fixture(database.db);
  await database.pg.exec('TRUNCATE outbox,schedules,briefing_runs,briefing_copies,briefing_observations RESTART IDENTITY CASCADE');
  const scheduler = new BriefingScheduler(f.store, f.gate, { observations: sources(f.now), pulls: [], alerts: { read: async () => ({ named: [], others: { count: 0, ringing: 0 } }) },
    accounts: { read: async () => ({ picked: false, expiring: false, unknown: false }) } }, { time: '08:50', timezone: 'Asia/Seoul' });
  await scheduler.ensure();
  return { f, async day(n: number): Promise<string | null> {
    f.advance(SLOT + n * DAY - f.now()); f.policy.confirmedAt = f.now();
    const outcome = await scheduler.tick();
    if (outcome === 'quiet') return null;
    assert.equal(outcome, 'enqueued');
    const { content } = (await database.db.query<{ payload: { content: string } }>(
      "SELECT payload FROM outbox WHERE message_key LIKE 'briefing:%' ORDER BY created_at DESC,page_index LIMIT 1")).rows[0]!.payload;
    // 보내 두지 않으면 다음 날 글에 "보내지 못했어요"가 붙는다.
    while (await f.publisher.deliver());
    return content;
  } };
}

test('[T20 B5] 글: 읽지 못한 것·문제·연결하지 않은 종류가 정상으로 바뀌지 않음', async () => {
  const kubernetes = transport();
  const { day } = await daily(now => briefingSources({ kubernetes }, now));
  const backups = { items: [backup('b1', 'completed', SLOT - 10 * HOUR - 3000, SLOT - 10 * HOUR)] };

  // 1일째: 백업과 예약 작업은 정상이고 인증서와 디스크는 연결하지 않았다.
  serve({ [CLUSTER_PATH]: cluster(), [CRONJOBS_PATH]: { items: [] }, [BACKUPS_PATH]: backups });
  assert.equal(await day(0), '**확인된 할 일은 없지만, 확인하지 못한 것이 2개 있어요.**\n\n'
    + '→ 살펴본 것: 인증서는 확인하지 못했어요. 디스크는 확인하지 못했어요. 백업과 예약 작업은 정상이에요. 백업을 되살려 본 기록은 아직 없어요.');

  // 2일째: 권한 없음(403). 마지막으로 읽은 때를 함께 적고 정상이라고 하지 않는다.
  serve({ [CLUSTER_PATH]: 403, [BACKUPS_PATH]: 403, [CRONJOBS_PATH]: 403 });
  assert.equal(await day(1), '**확인된 할 일은 없지만, 확인하지 못한 것이 4개 있어요.**\n\n'
    + '→ 살펴본 것: 백업은 확인하지 못했어요. 마지막으로 읽은 때는 1월 16일 08:50이에요. '
    + '예약 작업은 확인하지 못했어요. 마지막으로 읽은 때는 1월 16일 08:50이에요. 인증서는 확인하지 못했어요. 디스크는 확인하지 못했어요.');

  // 3일째: 백업이 밀리고 예약 작업이 실패했다.
  serve({ [CLUSTER_PATH]: cluster(), [BACKUPS_PATH]: backups,
    [CRONJOBS_PATH]: { items: [cronjob('a-valkey-backup', { lastScheduleTime: iso(SLOT + 2 * DAY - HOUR) })] },
    [JOBS_PATH]: { items: [job('a-valkey-backup', SLOT + 2 * DAY - HOUR, failedRun(SLOT + 2 * DAY - HOUR + 1000))] } });
  assert.equal(await day(2), '**확인해 주실 것이 2개 있어요. 확인하지 못한 것도 2개 있어요.**\n\n'
    + '→ 살펴본 것: 마지막으로 성공한 백업이 58시간 전이에요(기준 26시간). 예약 작업 1개의 마지막 실행이 실패했어요. '
    + '인증서는 확인하지 못했어요. 디스크는 확인하지 못했어요. 백업을 되살려 본 기록은 아직 없어요.');
  await kubernetes.close();
});

test('[T20 B5 fix2] 시계가 작성 시작과 원본 읽기 사이에 지나가도 방금 읽은 관측을 읽기 불가로 버리지 않음', async () => {
  // 실제 Date.now처럼 원본이 읽는 사이에 1ms가 지난다. 원본은 읽은 시각을 관측 시각으로 낸다.
  let advance = () => {};
  const { f, day } = await daily(now => [{ id: 'jobs', label: '예약 작업', kind: 'scheduled_job',
    read: async () => { advance(); return { observedAt: now(), status: 'ok', summary: '' }; } }]);
  advance = () => f.advance(1);
  const content = await day(0);
  assert.ok(content?.includes('예약 작업은 정상이에요.'), String(content));
});

// T24 인증서 원본. 가짜 Grafana가 집계 질의마다 값(없으면 빈 결과)을 돌려준다.
type Metric = number | number[] | undefined | Error;
type CertValues = Partial<Record<keyof typeof CERT_QUERIES, Metric>>;
function grafanaFake(values: CertValues) {
  const seen: Parameters<SeriesReader>[0][] = [];
  const series: SeriesReader = async request => {
    seen.push(request);
    const key = (Object.keys(CERT_QUERIES) as (keyof typeof CERT_QUERIES)[]).find(k => CERT_QUERIES[k] === request.query);
    assert.ok(key, `모르는 질의 ${request.query}`);
    const value = values[key];
    if (value instanceof Error) throw value;
    return value === undefined ? [] : (Array.isArray(value) ? value : [value]).map(v => ({ labels: {}, value: v, at: request.to }));
  };
  return { seen, series };
}
const seconds = (ts: number) => ts / 1000;
const healthyCerts = (extra: CertValues = {}): CertValues =>
  ({ count: 2, earliest: seconds(NOW + 79 * DAY + HOUR), ready: 2, tracked: 2, age: 30, ...extra });
const readCert = (values: CertValues) =>
  certificateSource({ series: grafanaFake(values).series, datasource: 'victoriametrics' }, now).read();

test('[T24] 인증서 정상: 집계 질의 5개만 메트릭 datasource로 보내고 관측 시각은 읽은 시각', async () => {
  const fake = grafanaFake(healthyCerts());
  const source = certificateSource({ series: fake.series, datasource: 'victoriametrics' }, now);
  assert.deepEqual([source.id, source.label, source.kind], ['certificate:cert-manager', '인증서', 'certificate']);
  assert.deepEqual(await source.read(), { observedAt: NOW, status: 'ok', summary: '' });
  assert.deepEqual(fake.seen.map(r => r.query).sort(), Object.values(CERT_QUERIES).sort());
  // 계약 1의 질의 문자열 그대로. 가장 이른 만료는 발급 전 인증서(만료 값 0)를 뺀다.
  assert.deepEqual({ ...CERT_QUERIES }, {
    count: 'count(certmanager_certificate_expiration_timestamp_seconds)',
    earliest: 'min(certmanager_certificate_expiration_timestamp_seconds > 0)',
    ready: 'count(certmanager_certificate_ready_status{condition="True"} == 1)',
    tracked: 'count(certmanager_certificate_ready_status{condition="True"})',
    age: 'max(time() - timestamp(certmanager_certificate_expiration_timestamp_seconds))' });
  assert.ok(fake.seen.every(r => r.datasource === 'victoriametrics' && r.to === NOW && r.signal instanceof AbortSignal));
  // 경계: 만료까지 정확히 7일, 신선도 정확히 600초는 정상이다.
  assert.equal((await readCert(healthyCerts({ earliest: seconds(NOW + 7 * DAY), age: 600 }))).status, 'ok');
});

test('[T24] 인증서: 만료 임박·만료됨·준비 안 됨은 문제, 값이 없거나 오래되거나 맞지 않으면 확인하지 못한 것', async () => {
  const none = '인증서 상태를 알려 주는 값이 하나도 없어 확인하지 못했어요.';
  const cases: [CertValues, Observation['status'], string, true?][] = [
    [healthyCerts({ earliest: seconds(NOW + 6 * DAY + HOUR) }), 'problem', '6일 뒤에 만료되는 인증서가 있어요.'],
    [healthyCerts({ earliest: seconds(NOW + HOUR) }), 'problem', '하루 안에 만료되는 인증서가 있어요.'],
    [healthyCerts({ earliest: seconds(NOW - HOUR) }), 'problem', '만료된 인증서가 있어요.'],
    [healthyCerts({ ready: 1 }), 'problem', '인증서 2개 가운데 1개가 준비되지 않았어요.'],
    // Ready 0개는 빈 결과로 온다(== 1 필터). 0개로 본다.
    [healthyCerts({ ready: undefined }), 'problem', '인증서 2개 가운데 2개가 준비되지 않았어요.'],
    [healthyCerts({ ready: 3 }), 'unsure', '인증서의 수가 서로 맞지 않아 모두 준비됐는지 확인하지 못했어요.'],
    [healthyCerts({ age: 601 }), 'unsure', '인증서 상태가 10분 전 값이라 지금은 어떤지 확인하지 못했어요.'],
    [healthyCerts({ ready: 1, age: 3600, earliest: seconds(NOW + DAY) }), 'problem',
      '1일 뒤에 만료되는 인증서가 있어요. 인증서 2개 가운데 1개가 준비되지 않았어요. 인증서 상태가 60분 전 값이라 지금은 어떤지 확인하지 못했어요.', true],
    // 수집 대상이 사라져 시계열이 없을 때도 0개다. 정상으로 두지 않는다.
    [{}, 'unsure', none],
    [{ count: 0 }, 'unsure', none],
    // 모두 발급 전이면 min(> 0) 결과가 빈다. throw하지 않고 만료 시각이 없다고 말한다.
    [healthyCerts({ count: 1, ready: undefined, tracked: 1, earliest: undefined }), 'problem',
      '만료 시각이 정해진 인증서가 하나도 없어요. 인증서 1개 가운데 1개가 준비되지 않았어요.'],
  ];
  for (const [values, status, summary, alsoUnsure] of cases) {
    assert.deepEqual(await readCert(values), { observedAt: NOW, status, summary, ...(alsoUnsure ? { alsoUnsure } : {}) });
  }
});

test('인증서: 준비 상태를 알려 준 인증서와 만료를 알려 준 인증서의 수가 다르면 정상이 아님', async () => {
  const mismatch = '인증서의 수가 서로 맞지 않아 모두 준비됐는지 확인하지 못했어요.';
  const cases: [CertValues, Observation['status'], string, true?][] = [
    // 준비되지 않은 인증서의 만료 값만 빠졌다. 전체 수와 준비된 수에서 함께 빠져 둘은 같다.
    [healthyCerts({ count: 1, ready: 1, earliest: seconds(NOW + 30 * DAY) }), 'unsure', mismatch],
    // 준비 상태가 빠진 쪽, 준비 상태가 하나도 없는 쪽(빈 결과).
    [healthyCerts({ tracked: 1, ready: 1 }), 'problem', `인증서 2개 가운데 1개가 준비되지 않았어요. ${mismatch}`, true],
    [healthyCerts({ tracked: undefined }), 'unsure', mismatch],
    [healthyCerts({ tracked: undefined, ready: undefined }), 'problem', `인증서 2개 가운데 2개가 준비되지 않았어요. ${mismatch}`, true],
    [healthyCerts({ count: undefined, ready: undefined, earliest: undefined, age: undefined }), 'unsure', '인증서 상태를 알려 주는 값이 하나도 없어 확인하지 못했어요.'],
  ];
  for (const [values, status, summary, alsoUnsure] of cases) {
    assert.deepEqual(await readCert(values), { observedAt: NOW, status, summary, ...(alsoUnsure ? { alsoUnsure } : {}) });
  }
  await assert.rejects(readCert(healthyCerts({ tracked: 1.5 })), /unexpected_metric/);
  await assert.rejects(readCert(healthyCerts({ tracked: new Error('grafana_query_failed') })), /grafana_query_failed/);
});

test('[T24] 인증서 질의 실패·응답 모양 오류는 관측을 내지 않음(throw)', async () => {
  await assert.rejects(readCert(healthyCerts({ ready: new Error('grafana_query_failed') })), /grafana_query_failed/);
  await assert.rejects(readCert(healthyCerts({ earliest: new Error('read_http_403') })), /read_http_403/);
  // 집계가 아닌 결과(시계열 둘)·개수는 있는데 만료·신선도가 없음·정수가 아닌 개수.
  await assert.rejects(readCert(healthyCerts({ count: [1, 1] })));
  await assert.rejects(readCert(healthyCerts({ age: undefined })), /unexpected_metric/);
  await assert.rejects(readCert(healthyCerts({ count: 1.5 })), /unexpected_metric/);
  await assert.rejects(readCert(healthyCerts({ ready: -1 })), /unexpected_metric/);
});

test('[T24] 인증서: /read와 같은 Grafana에 POST /api/ds/query, 같은 토큰·datasource uid, HTTP 오류는 throw', async () => {
  const values: Record<string, number | undefined> = { [CERT_QUERIES.count]: 1, [CERT_QUERIES.earliest]: seconds(NOW + 30 * DAY),
    [CERT_QUERIES.ready]: 1, [CERT_QUERIES.tracked]: 1, [CERT_QUERIES.age]: 12 };
  const bodies: { from: string; to: string; queries: { datasource: { uid: string }; expr: string; instant: boolean }[] }[] = [];
  let status = 200;
  handler = (req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw) as (typeof bodies)[number];
      bodies.push(body);
      if (status !== 200) return json(res, { message: 'fixture' }, status);
      const value = values[body.queries[0]!.expr];
      json(res, { results: { A: { status: 200, frames: value === undefined ? [] : [{
        schema: { fields: [{ name: 'Time', type: 'time' }, { name: 'Value', type: 'number' }] }, data: { values: [[frameAt], [value]] } }] } } });
    });
  };
  let frameAt = NOW;
  const source = certificateSource({ series: grafanaSeries({ base, token: 'fixture-grafana-token' }), datasource: 'victoriametrics' }, now);
  assert.deepEqual(await source.read(), { observedAt: NOW, status: 'ok', summary: '' });
  assert.equal(seen.length, 5);
  assert.ok(seen.every(s => s.method === 'POST' && s.url === '/api/ds/query' && s.auth === 'Bearer fixture-grafana-token'));
  assert.deepEqual(bodies.map(b => b.queries[0]!.expr).sort(), Object.values(CERT_QUERIES).sort());
  assert.ok(bodies.every(b => b.queries[0]!.datasource.uid === 'victoriametrics' && b.queries[0]!.instant === true && b.to === String(NOW)));
  // 시계열 없음(빈 frames)은 0개다.
  values[CERT_QUERIES.count] = undefined;
  assert.equal((await source.read()).status, 'unsure');
  // 두 시간 전에 만든 응답이면 그 시각이 관측 시각이고 지금의 정상이 아니다.
  values[CERT_QUERIES.count] = 1; frameAt = NOW - 2 * HOUR;
  const old = await source.read();
  assert.deepEqual([old.observedAt, old.status], [frameAt, 'unsure']);
  status = 500;
  await assert.rejects(source.read(), /read_http_500/);
});

test('[T24] briefingSources: Grafana 설정이 없으면 인증서와 디스크 원본을 만들지 않고, 있으면 백업 다음에 둠', () => {
  const kubernetes = mock({});
  assert.deepEqual(briefingSources({ kubernetes }, now).map(s => s.kind), ['backup', 'scheduled_job']);
  assert.deepEqual(briefingSources({ kubernetes, metrics: undefined }, now).map(s => s.kind), ['backup', 'scheduled_job']);
  const metrics = { series: grafanaFake({}).series, datasource: 'victoriametrics' };
  assert.deepEqual(briefingSources({ kubernetes, metrics }, now).map(s => s.id),
    ['backup:database/pg', 'certificate:cert-manager', 'disk:node-filesystems', 'scheduled_job:cronjobs']);
});

// 디스크 예측. history[n]은 n일 전 여유의 비율이다.
const steady = (free: number, perDay: number) => Array.from({ length: 8 }, (_, day) => free + day * perDay);
const without = (history: number[], ...days: number[]) => history.map((value, day) => days.includes(day) ? undefined : value);
const swap = (history: number[], day: number, value: number) => history.map((old, index) => index === day ? value : old);

test('디스크 예측: 14일 정각까지만 말하고, 줄지 않거나 멀면 말하지 않으며, 자료가 모자라거나 이상하면 모른다고 함', () => {
  const trend = steady(0.2, 0.01);
  const cases: [string, number, (number | undefined)[], string, number?][] = [
    ['14일 정각', 0.24, steady(0.24, 0.01), 'soon', 14],
    ['13.9일', 0.239, steady(0.239, 0.01), 'soon', 13.9],
    ['14.1일', 0.241, steady(0.241, 0.01), 'far'],
    ['평평함', 0.2, steady(0.2, 0), 'far'],
    ['여유가 늘어남', 0.2, steady(0.2, -0.01), 'far'],
    ['꼭 10%는 아직 경보 전', 0.1, steady(0.1, 0.01), 'soon', 0],
    ['이미 10% 아래', 0.0999, steady(0.0999, 0.01), 'full'],
    ['이미 10% 아래면 지난 자료가 없어도 앎', 0, [], 'full'],
    ['지난 자료 없음', 0.2, [], 'unknown'],
    ['자료가 창보다 짧음', 0.2, trend.slice(0, 7), 'unknown'],
    ['오늘 자료가 끊김', 0.2, without(trend, 0), 'unknown'],
    ['가운데 하루 끊김', 0.2, without(trend, 3), 'soon', 10],
    ['이틀 끊김', 0.2, without(trend, 3, 5), 'unknown'],
    ['이어서 이틀 끊김', 0.2, without(trend, 3, 4), 'unknown'],
    // 하루가 끊겨 한 번의 쓰기가 이틀로 나뉘면 이은 두 날 말고는 증가의 근거가 없다. 나머지 날의 작은 출렁임은 근거가 아니다.
    ['끊긴 날에 한 번의 쓰기', 0.2, [0.2, undefined, 0.4, 0.4, 0.4, 0.4, 0.4, 0.4], 'unknown'],
    ['끊긴 날에 한 번의 쓰기, 나머지는 작게 출렁임', 0.2, [0.2, undefined, 0.4, 0.401, 0.401, 0.402, 0.402, 0.403], 'unknown'],
    ['하루만 0', 0.2, swap(trend, 4, 0), 'soon', 10],
    ['음수', 0.2, swap(trend, 4, -0.1), 'unknown'],
    ['NaN', 0.2, swap(trend, 4, NaN), 'unknown'],
    ['1보다 큼', 0.2, swap(trend, 4, 1.2), 'unknown'],
    ['지금 값이 NaN', NaN, trend, 'unknown'],
    ['지금 값이 음수', -0.1, trend, 'unknown'],
  ];
  for (const [name, free, history, state, days] of cases) {
    const found = diskForecast(free, history);
    assert.equal(found.state, state, name);
    if (found.state === 'soon') assert.ok(Math.abs(found.days - days!) < 0.02, `${name}: ${found.days}`);
  }
});

// 시간마다의 사용량(GiB)에서 질의가 돌려줄 값을 만든다. 점은 앞선 6시간 가운데 여유가 가장 컸던 값이다. t는 지금부터의 날이고 지난날은 음수다.
const SIZE = 913;
const forecastOf = (free: (t: number) => number) => diskForecast(free(0) / SIZE,
  Array.from({ length: 8 }, (_, day) => Math.max(...Array.from({ length: 25 }, (_, i) => free(-day - i / 96))) / SIZE));

test('디스크 예측: 열흘 동안 하루 15GiB는 알리고, 그 뒤 이틀에 1GiB로 멈추면 거둠', () => {
  // 여유가 left일 때까지 하루 15GiB씩 열흘을 줄어 온 모양과, 그 뒤 이틀 동안 1GiB만 더 준 모양.
  const growing = (left: number) => (t: number) => left - 15 * Math.max(t, -10);
  const stopped = (left: number) => (t: number) => t < -2 ? growing(left)(t + 2) : left - (t + 2) / 2;
  // 2026-11-14의 실제 값(여유 327GiB). 경보까지 15.7일이라 아직 싣지 않고, 이틀 더 이어지면 싣는다.
  assert.equal(forecastOf(growing(327)).state, 'far');
  const later = forecastOf(growing(297));
  assert.ok(later.state === 'soon' && Math.abs(later.days - 13.7) < 0.1, JSON.stringify(later));
  assert.equal(forecastOf(stopped(327)).state, 'far');
  // 여유가 더 적어 한창 알리던 때에 멈춰도 이틀 뒤에는 거둔다.
  assert.equal(forecastOf(growing(191)).state, 'soon');
  assert.equal(forecastOf(stopped(191)).state, 'far');
});

test('디스크 예측: 하루 안의 출렁임과 한 번의 큰 쓰기는 알리지 않고, 날마다 고르지 않아도 이어진 증가는 알림', () => {
  const hourOf = (t: number) => ((t % 1) + 1) % 1;
  const cases: [string, (t: number) => number, string][] = [
    ['날마다 낮에 80GiB를 쓰고 저녁에 치움', t => 200 - (hourOf(t) > 0.2 && hourOf(t) < 0.6 ? 80 : 0), 'far'],
    ['지금 막 80GiB를 쓰는 중', t => 200 - (t > -0.1 ? 80 : 0), 'far'],
    ['어제 100GiB를 쓰고 남겨 둠', t => 250 - (t > -1.5 ? 100 : 0), 'far'],
    ['이틀에 한 번 30GiB', t => 200 - 30 * Math.floor((t + 0.5) / 2), 'soon'],
    ['나흘 전에 200GiB를 치운 뒤에도 하루 15GiB', t => 200 - 15 * t - (t < -4.5 ? 200 : 0), 'soon'],
  ];
  for (const [name, free, state] of cases) assert.equal(forecastOf(free).state, state, name);
});

// 크게 비운 다음 날의 여덟 점과 지금 여유. 그제까지 빠르게 줄다가 어제와 오늘 사이에 여유가 늘었다.
const CLEARED = [0.2666, 0.2260, 0.3388, 0.4038, 0.4241, 0.4559, 0.4595, 0.4616], CLEARED_FREE = 0.2642;

test('디스크 예측: 크게 비운 뒤 다시 천천히 줄면 말하지 않고, 다시 빠르게 줄면 곧 찬다고 함', () => {
  // 비운 다음 날부터 하루 perDay씩 days일 더 줄어든 뒤의 셈.
  const later = (perDay: number, days: number) => diskForecast(CLEARED_FREE - perDay * days,
    [...Array.from({ length: days }, (_, day) => CLEARED[0]! - perDay * (days - day)), ...CLEARED].slice(0, 8));
  for (let days = 1; days <= 8; days++) assert.equal(later(0.003, days).state, 'far', `${days}일 뒤`);
  assert.equal(later(0.1, 1).state, 'soon');
});

// 가짜 Grafana의 디스크 답. 장비와 기기 이름은 글에 나오면 안 되는 표식이다.
// free가 없으면 쓸 수 있는데 여유를 못 읽은 디스크다. resized는 창 동안의 가장 큰 크기를 가장 작은 크기로 나눈 값이다.
type Disk = { mountpoint: string; free: number | undefined; history: (number | undefined)[]; device?: string; fstype?: string; resized?: number };
const LEAK = 'fixture-host';
const diskSeries = (disks: Disk[], at: number) => {
  const labelsOf = ({ mountpoint, device = 'lv', fstype = 'ext4' }: Disk) => ({ instance: LEAK, device: `/dev/mapper/${LEAK}-${device}`, fstype, mountpoint });
  return {
    free: disks.map((disk): Series => ({ labels: labelsOf(disk), value: disk.free ?? -1, at })),
    history: disks.flatMap(disk => disk.history.flatMap((value, day): Series[] =>
      value === undefined ? [] : [{ labels: { ...labelsOf(disk), day: String(day) }, value, at }])),
    resized: disks.map((disk): Series => ({ labels: labelsOf(disk), value: disk.resized ?? 1, at })),
  };
};
// 저장소처럼 질의의 by에 적힌 라벨로 묶어 가장 큰 값을 낸다. -1은 질의가 빠진 여유를 채울 때만 온다.
const answerDisks = (answer: ReturnType<typeof diskSeries>, query: string): Series[] => {
  if (query === DISK_QUERIES.free) return answer.free.filter(series => series.value >= 0 || query.includes(' or node_filesystem_readonly'));
  const raw = query === DISK_QUERIES.history ? answer.history : query === DISK_QUERIES.resized ? answer.resized : assert.fail(query);
  const by = [.../by \(([^)]*)\)/.exec(query)![1]!.split(','), 'day'], groups = new Map<string, Series>();
  for (const { labels, value, at } of raw) {
    const kept = Object.fromEntries(Object.entries(labels).filter(([label]) => by.includes(label)).sort()), key = JSON.stringify(kept);
    groups.set(key, { labels: kept, value: Math.max(value, groups.get(key)?.value ?? -Infinity), at });
  }
  return [...groups.values()];
};
const readDisks = (answer: ReturnType<typeof diskSeries>) =>
  diskSource({ datasource: 'victoriametrics', series: async ({ query }) => answerDisks(answer, query) }, now).read();
const root = (free: number, perDay: number): Disk => ({ mountpoint: '/', free, history: steady(free, perDay) });
const second = (free: number, perDay: number): Disk => ({ mountpoint: '/mnt/bulk', free, history: steady(free, perDay) });

test('디스크: 경보 규칙과 같은 파일 시스템을 읽고, 디스크마다 급한 것부터 사람이 아는 이름으로 말함', async () => {
  // homelab의 NodeFilesystemAlmostFull에서 기준(< 0.10)을 빼고, 쓸 수 있는데 여유가 없는 디스크를 -1로 더한 식이다.
  assert.equal(DISK_QUERIES.free, '(node_filesystem_avail_bytes{fstype=~"ext4|xfs|btrfs"} / node_filesystem_size_bytes{fstype=~"ext4|xfs|btrfs"}'
    + ' or node_filesystem_readonly{fstype=~"ext4|xfs|btrfs"} - 1) and node_filesystem_readonly{fstype=~"ext4|xfs|btrfs"} == 0');
  const points = DISK_QUERIES.history.split(' or ');
  assert.equal(points.length, 8);
  assert.equal(points[0], 'label_set(max(max_over_time(node_filesystem_avail_bytes{fstype=~"ext4|xfs|btrfs"}[6h])) by (instance,mountpoint,device,fstype)'
    + ' / max(node_filesystem_size_bytes{fstype=~"ext4|xfs|btrfs"}) by (instance,mountpoint,device,fstype), "day", "0")');
  assert.ok(points[7]!.includes('[6h] offset 7d)') && points[7]!.endsWith('"day", "7")'), points[7]);
  // 가장 오래된 점이 보는 6시간까지 크기를 본다.
  assert.equal(DISK_QUERIES.resized, 'max(max_over_time(node_filesystem_size_bytes{fstype=~"ext4|xfs|btrfs"}[7d6h])) by (instance,mountpoint,device,fstype)'
    + ' / min(min_over_time(node_filesystem_size_bytes{fstype=~"ext4|xfs|btrfs"}[7d6h])) by (instance,mountpoint,device,fstype)');

  const cases: [Disk[], Observation['status'], string, true?][] = [
    [[root(0.6, 0), second(0.99, 0)], 'ok', ''],
    [[root(0.22, 0.0133), second(0.99, 0)], 'problem', '루트 디스크가 78% 찼고, 이 속도면 9일쯤 뒤에 여유가 10% 아래로 내려가요.'],
    [[root(0.22, 0.0133), second(0.104, 0.0033)], 'problem', '두 번째 디스크가 89% 찼고, 이 속도면 하루쯤 뒤에 여유가 10% 아래로 내려가요. '
      + '루트 디스크가 78% 찼고, 이 속도면 9일쯤 뒤에 여유가 10% 아래로 내려가요.'],
    [[root(0.101, 0.01)], 'problem', '루트 디스크가 89% 찼고, 이 속도면 하루 안에 여유가 10% 아래로 내려가요.'],
    // 이미 경보의 기준 아래면 며칠 뒤를 말하지 않고, 정상이라고도 하지 않는다.
    [[root(0.08, 0.01), second(0.99, 0)], 'problem', '루트 디스크의 여유가 10% 아래예요.'],
    [[root(0.6, 0), { ...second(0.99, 0), history: [0.99, 0.99] }], 'unsure', '두 번째 디스크가 언제 찰지는 자료가 모자라 확인하지 못했어요.'],
    [[root(0.22, 0.0133), { ...second(0.99, 0), history: [] }], 'problem', '루트 디스크가 78% 찼고, 이 속도면 9일쯤 뒤에 여유가 10% 아래로 내려가요. '
      + '두 번째 디스크가 언제 찰지는 자료가 모자라 확인하지 못했어요.', true],
    [[{ ...root(0.2, 0.01), mountpoint: `/srv/${LEAK}` }, { ...root(0.15, 0.01), mountpoint: '/srv/other' }], 'problem',
      '그 밖의 디스크가 85% 찼고, 이 속도면 5일쯤 뒤에 여유가 10% 아래로 내려가요.'],
    [[], 'unsure', '디스크 상태를 알려 주는 값이 하나도 없어 확인하지 못했어요.'],
  ];
  for (const [disks, status, summary, alsoUnsure] of cases) {
    assert.deepEqual(await readDisks(diskSeries(disks, NOW)), { observedAt: NOW, status, summary, ...(alsoUnsure ? { alsoUnsure } : {}) });
  }
});

test('디스크: 어제보다 여유가 1%p 이상 늘었으면 며칠 뒤 대신 내일 다시 셈한다고 하고, 이틀 안이거나 이미 10% 아래면 그대로 경고함', async () => {
  const at = (free: number, history: (number | undefined)[], mountpoint = '/'): Disk => ({ mountpoint, free, history });
  // 어제까지 하루 8%p씩 줄다가 오늘 rise만큼 늘었다. 이틀 속도는 (8%p - rise) / 2다.
  const risen = (yesterday: number, rise: number) => [yesterday + rise, ...Array.from({ length: 7 }, (_, day) => yesterday + day * 0.08)];
  const soon = (used: number, when: string) => `루트 디스크가 ${used}% 찼고, 이 속도면 ${when} 여유가 10% 아래로 내려가요.`;
  const cleared = (used: number, name = '루트 디스크') => `${name}가 ${used}% 찼어요. 어제보다 여유가 늘어, 언제 찰지는 내일 다시 셈해요.`;
  const cases: [string, Disk[], string][] = [
    ['크게 비운 다음 날', [at(CLEARED_FREE, CLEARED)], cleared(73)],
    ['비운 뒤 다시 크게 써서 지금 여유가 어제보다 적음', [at(0.2, CLEARED)], soon(80, '4일쯤 뒤에')],
    ['크게 비우기 전날', [at(0.2004, [...CLEARED.slice(1), 0.4639])], soon(79, '4일쯤 뒤에')],
    // 0.21 - 0.2는 부동소수점으로 0.01보다 작다.
    ['꼭 1%p 늚', [at(0.21, [0.21, ...risen(0.2, 0).slice(1)])], cleared(79)],
    ['1%p에 조금 못 미치게 늚', [at(0.2099, risen(0.2, 0.0099))], soon(79, '3일쯤 뒤에')],
    ['1%p 넘게 줆', [at(0.2, steady(0.2, 0.011))], soon(80, '9일쯤 뒤에')],
    ['늘었지만 꼭 이틀 뒤', [at(0.17, risen(0.16, 0.01))], soon(83, '2일쯤 뒤에')],
    ['늘었고 이틀을 조금 넘김', [at(0.174, risen(0.16, 0.01))], cleared(82)],
    ['늘었지만 하루 안', [at(0.13, risen(0.12, 0.01))], soon(87, '하루 안에')],
    ['늘었지만 이미 10% 아래', [at(0.0999, risen(0.08, 0.02))], '루트 디스크의 여유가 10% 아래예요.'],
    // 이은 값은 잰 값이 아니라 어제보다 늘었다는 근거가 되지 못한다.
    ['어제가 빈 날', [at(CLEARED_FREE, without(CLEARED, 1))], soon(73, '6일쯤 뒤에')],
    ['줄지 않던 디스크를 비움', [at(0.3, [0.3, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2])], ''],
    // 늘어난 디스크의 자리도 셈한 날수로 정한다.
    ['더 먼 디스크보다 앞', [second(0.26, 0.02), at(CLEARED_FREE, CLEARED)],
      `${cleared(73)} 두 번째 디스크가 74% 찼고, 이 속도면 8일쯤 뒤에 여유가 10% 아래로 내려가요.`],
    ['더 가까운 디스크보다 뒤', [at(CLEARED_FREE, CLEARED), second(0.2, 0.02)],
      `두 번째 디스크가 80% 찼고, 이 속도면 5일쯤 뒤에 여유가 10% 아래로 내려가요. ${cleared(73)}`],
    ['같은 이름이면 가장 급한 것만', [at(0.26, steady(0.26, 0.02), '/srv/one'), at(CLEARED_FREE, CLEARED, '/srv/two')], cleared(73, '그 밖의 디스크')],
  ];
  for (const [name, disks, summary] of cases) {
    assert.deepEqual(await readDisks(diskSeries(disks, NOW)), { observedAt: NOW, status: summary ? 'problem' : 'ok', summary }, name);
  }
});

test('디스크: 다른 기기의 이력, 바뀐 크기, 빠진 여유로는 정상도 며칠 뒤도 말하지 않음', async () => {
  const filling = [0.2, 0.21, 0.22, 0.23, 0.24, 0.25, 0.26, 0.27];
  const at = (mountpoint: string, free: number | undefined, history: (number | undefined)[], extra: Partial<Disk> = {}): Disk => ({ mountpoint, free, history, ...extra });
  const tenDays = '루트 디스크가 80% 찼고, 이 속도면 10일쯤 뒤에 여유가 10% 아래로 내려가요.';
  const unsure = (name: string) => `${name}가 언제 찰지는 자료가 모자라 확인하지 못했어요.`;
  const grown = [0.2, 0.11, 0.12, 0.13, 0.14, 0.15, 0.16, 0.17];
  const cases: [string, Disk[], Observation['status'], string, true?][] = [
    ['같은 자리의 다른 기기는 따로 셈', [at('/', 0.2, filling), at('/', 0.6, steady(0.6, 0), { device: 'other' })], 'problem', tenDays],
    ['같은 기기라도 파일 시스템이 다르면 따로 셈', [at('/', 0.2, filling), at('/', 0.6, steady(0.6, 0), { fstype: 'xfs' })], 'problem', tenDays],
    ['오늘 단 기기에 앞 기기의 이력을 잇지 않음', [at('/', 0.2, [0.2])], 'unsure', unsure('루트 디스크')],
    ['같은 디스크로 온 값이 여럿', [at('/', 0.6, steady(0.6, 0)), at('/', 0.5, [])], 'unsure', unsure('루트 디스크')],
    ['증설', [at('/', 0.2, grown, { resized: 100 / 90 })], 'unsure', unsure('루트 디스크')],
    ['증설했어도 이미 10% 아래', [at('/', 0.08, grown, { resized: 100 / 90 })], 'problem', '루트 디스크의 여유가 10% 아래예요.'],
    ['크기의 작은 흔들림', [at('/', 0.2, filling, { resized: 1.004 })], 'problem', tenDays],
    ['작은 증설', [at('/', 0.2, filling, { resized: 1.01 })], 'unsure', unsure('루트 디스크')],
    ['부팅 디스크의 지금 여유만 빠짐', [at('/', 0.6, steady(0.6, 0)), at('/boot', undefined, filling)], 'unsure', unsure('부팅 디스크')],
    // 운영에서 읽은 값의 모양: 루트는 오늘 크게 썼고 나머지는 그대로다.
    ['운영의 값', [at('/', 0.293, [0.335, 0.404, 0.424, 0.456, 0.46, 0.462, 0.464, 0.466]), at('/boot', 0.845, steady(0.845, 0)),
      at('/mnt/bulk', 1, steady(1, 0)), at('/srv/other', 0.991, steady(0.991, 0))], 'ok', ''],
  ];
  for (const [name, disks, status, summary, alsoUnsure] of cases) {
    assert.deepEqual(await readDisks(diskSeries(disks, NOW)), { observedAt: NOW, status, summary, ...(alsoUnsure ? { alsoUnsure } : {}) }, name);
  }
  // 크기의 기록이 없으면 바뀌지 않았다고 보지 않는다.
  assert.equal((await readDisks({ ...diskSeries([at('/', 0.2, filling)], NOW), resized: [] })).status, 'unsure');
});

test('디스크: 라벨이 빠지거나 겹친 응답과 오류는 읽지 못한 것이고, 옛 응답은 그때의 관측임', async () => {
  const good = diskSeries([root(0.6, 0)], NOW);
  const whole = good.free[0]!.labels;
  const bare = (labels: Record<string, string>): Series => ({ labels, value: 0.6, at: NOW });
  // 묶음을 거치지 않고 그대로 온 응답이다.
  const direct = (answer: typeof good) => diskSource({ datasource: 'victoriametrics', series: async ({ query }) =>
    query === DISK_QUERIES.free ? answer.free : query === DISK_QUERIES.history ? answer.history : answer.resized }, now).read();
  assert.equal((await direct(good)).status, 'ok');
  for (const label of ['instance', 'mountpoint', 'device', 'fstype']) {
    await assert.rejects(direct({ ...good, free: [bare({ ...whole, [label]: '' })] }), /unexpected_metric/, label);
  }
  for (const answer of [{ ...good, history: [...good.history, good.history[0]!] }, { ...good, history: [bare(whole)] },
    { ...good, history: [bare({ ...whole, day: '8' })] }]) {
    await assert.rejects(direct(answer), /unexpected_metric/);
  }
  await assert.rejects(diskSource({ datasource: 'victoriametrics', series: async () => { throw new Error('grafana_query_failed'); } }, now).read(), /grafana_query_failed/);
  assert.equal((await readDisks({ ...good, free: diskSeries([root(0.6, 0)], NOW - 2 * HOUR).free })).observedAt, NOW - 2 * HOUR);
});

// T24 복원 검증 기록(Cluster pg annotation). 값 스키마 v1, 키 순서 고정·공백 없음(계약 2).
const UID = 'uid-cluster-pg';
const record = (result: 'pass' | 'fail', at: number, extra: Record<string, unknown> = {}) => JSON.stringify({ v: 1, run: `rc-${at}`,
  result, at: iso(at), target: iso(at - HOUR), server: 'pg-restore-check', dbs: 3, cluster: UID,
  ...(result === 'fail' ? { reason: 'missing_db' } : {}), ...extra });
const annotated = (annotations: Record<string, unknown> | unknown, uid: string | undefined = UID, conditions?: { type: string; status: string }[]) => {
  const value = cluster(conditions);
  return { ...value, metadata: { ...value.metadata, ...(uid === undefined ? {} : { uid }), annotations } };
};
const records = (pass?: string, last?: string) => ({
  ...(pass === undefined ? {} : { [RESTORE_ANNOTATIONS.pass]: pass }), ...(last === undefined ? {} : { [RESTORE_ANNOTATIONS.last]: last }) });

test('[T24] 복원 검증 기록: 없음·통과·100일 초과·통과보다 새 실패', () => {
  const check = (annotations: unknown, uid: string | undefined = UID) => restoreCheck(annotations, uid, NOW);
  const none = { status: 'unknown', passAt: null, failedAt: null, staleDays: null, issue: null };
  assert.deepEqual(check(undefined), none);
  assert.deepEqual(check({ other: 'x' }), none);
  const passAt = NOW - 3 * DAY;
  assert.deepEqual(check(records(record('pass', passAt), record('pass', passAt))),
    { status: 'verified', passAt, failedAt: null, staleDays: null, issue: null });
  // 정확히 100일은 아직 오래되지 않았다. 넘으면 확인 필요.
  assert.equal(check(records(record('pass', NOW - 100 * DAY))).status, 'verified');
  assert.deepEqual(check(records(record('pass', NOW - 101 * DAY - HOUR))),
    { status: 'problem', passAt: NOW - 101 * DAY - HOUR, failedAt: null, staleDays: 101, issue: null });
  // 실패는 pass를 건드리지 않는다. last 실패가 pass보다 새것이면 확인 필요, 옛것이면 통과 그대로.
  assert.deepEqual(check(records(record('pass', passAt), record('fail', NOW - DAY))),
    { status: 'problem', passAt, failedAt: NOW - DAY, staleDays: null, issue: null });
  assert.equal(check(records(record('pass', passAt), record('fail', passAt - DAY))).status, 'verified');
  assert.deepEqual(check(records(undefined, record('fail', NOW - DAY, { reason: 'no_db', dbs: 0 }))),
    { status: 'problem', passAt: null, failedAt: NOW - DAY, staleDays: null, issue: null });
  assert.deepEqual(check(records(record('pass', NOW - 120 * DAY), record('fail', NOW - DAY, { reason: 'aborted' }))),
    { status: 'problem', passAt: NOW - 120 * DAY, failedAt: NOW - DAY, staleDays: 120, issue: null });
});

test('[T24] 복원 검증 기록 오류(JSON·스키마·uid 불일치·미래 시각)는 그 기록만 미확인', () => {
  const issue = (annotations: unknown, uid: string | undefined = UID) => {
    const value = restoreCheck(annotations, uid, NOW);
    return [value.status, value.passAt, value.issue];
  };
  const pass = record('pass', NOW - DAY);
  for (const bad of ['{not json', '"pass"', 'null', record('pass', NOW - DAY, { v: 2 }), record('pass', NOW - DAY, { extra: 1 }),
    record('pass', NOW - DAY, { dbs: 0 }), record('pass', NOW - DAY, { reason: 'x' }), record('pass', NOW - DAY, { dbs: 1.5 }),
    record('pass', NOW - DAY, { at: '2027-01-14T23:50:00+09:00' }), record('pass', NOW - DAY, { at: '2027-01-14T25:50:00Z' }),
    record('pass', NOW - DAY, { run: '' }), JSON.stringify({ v: 1, result: 'pass' }),
    // pass 키에 실패 기록이 있으면 계약 위반이다.
    record('fail', NOW - DAY), 'x'.repeat(2000)]) {
    assert.deepEqual(issue(records(bad)), ['unknown', null, 'format'], bad.slice(0, 80));
  }
  assert.deepEqual(issue(records(undefined, record('fail', NOW - DAY, { reason: undefined }))), ['unknown', null, 'format']);
  assert.deepEqual(issue(records(undefined, record('fail', NOW - DAY, { reason: 'Bad Reason' }))), ['unknown', null, 'format']);
  assert.deepEqual(issue({ [RESTORE_ANNOTATIONS.pass]: 42 }), ['unknown', null, 'format']);
  assert.deepEqual(issue('annotations-not-object'), ['unknown', null, 'format']);
  // 지웠다 다시 만든 Cluster(uid 다름)나 uid를 모르는 Cluster의 기록은 믿지 않는다.
  assert.deepEqual(issue(records(pass), 'uid-other'), ['unknown', null, 'cluster']);
  const unknownUid = restoreCheck(records(pass), undefined, NOW);
  assert.deepEqual([unknownUid.status, unknownUid.passAt, unknownUid.issue], ['unknown', null, 'format']);
  // 마지막 시도가 통과인데 통과 기록이 빠졌으면 기록이 없는 것이 아니다.
  assert.deepEqual(issue(records(undefined, pass)), ['unknown', null, 'format']);
  assert.deepEqual(issue(records(record('pass', NOW + 60_000))), ['unknown', null, 'future']);
  // 통과가 유효하고 last만 틀리면 통과는 그대로 두고 사유를 남긴다. 틀린 last를 실패로 치지 않는다.
  assert.deepEqual(issue(records(pass, '{bad')), ['verified', NOW - DAY, 'format']);
  // 앞 데이터베이스의 통과 기록이 깨진 마지막 시도를 가리지 않는다.
  assert.deepEqual(issue(records(pass, '{bad'), 'uid-other'), ['unknown', null, 'format']);
  // pass가 틀려도 유효한 새 실패는 확인 필요로 남는다.
  assert.deepEqual(issue(records('{bad', record('fail', NOW - HOUR))), ['problem', null, 'format']);
});

test('[T24] 백업 원본: 되살리기 실패·오래됨은 할 일, 기록 오류는 확인하지 못한 것, 기록 없음은 덧붙이는 말', async () => {
  const read = (annotations: unknown, uid?: string, conditions?: { type: string; status: string }[]) =>
    readBackup({ [CLUSTER_PATH]: annotated(annotations, uid, conditions), [BACKUPS_PATH]: healthyBackups() });
  const passAt = NOW - 2 * DAY, passed = record('pass', passAt);
  const none = '백업을 되살려 본 기록은 아직 없어요.';
  const broken = '백업은 정상이에요. 백업을 되살려 본 기록이 잘못돼 있어 확인하지 못했어요.';
  const cases: [unknown, Observation['status'], string, string?][] = [
    [records(passed, passed), 'ok', ''],
    [{}, 'ok', '', none],
    [records(passed, record('fail', NOW - 3 * HOUR)), 'problem', '백업은 정상이에요. 백업을 되살려 보는 시험이 3시간 전에 실패했어요.'],
    [records(record('pass', NOW - 200 * DAY)), 'problem', '백업은 정상이에요. 백업을 되살려 본 지 200일이 지났어요(기준 100일).'],
    [records('{bad'), 'unsure', broken],
    [records(record('pass', NOW + DAY)), 'unsure', broken],
    ['not-an-object', 'unsure', broken],
  ];
  for (const [annotations, status, summary, note] of cases) {
    assert.deepEqual(await read(annotations), { observedAt: NOW, status, summary, ...(note ? { note } : {}) }, JSON.stringify(annotations));
  }
  // 지웠다 다시 만들기 전 데이터베이스의 기록은 지금 데이터베이스의 기록이 아니다.
  assert.deepEqual(await read(records(passed), 'uid-other'), { observedAt: NOW, status: 'ok', summary: '', note: none });
  // 백업이 문제면 되살리기에 통과했어도 문제다.
  const failing = await read(records(passed), UID, [{ type: 'ContinuousArchiving', status: 'False' }]);
  assert.deepEqual([failing.status, failing.summary], ['problem', '백업 뒤에 바뀐 내용을 보관하지 못하고 있어요.']);
});

test('[T24] 글: 원본이 모두 정상인 날은 보내지 않고, 되살리기 실패와 인증서 만료 임박은 보냄', async () => {
  let annotations: unknown = {};
  let certs = healthyCerts();
  let disks = [root(0.6, 0.001), second(0.99, 0)];
  const { day } = await daily(now => briefingSources({ metrics: { datasource: 'victoriametrics', series: async request => {
    return Object.values(DISK_QUERIES).includes(request.query) ? answerDisks(diskSeries(disks, request.to), request.query) : grafanaFake(certs).series(request);
  } }, kubernetes: { get: async (path: string) => {
    if (path === CLUSTER_PATH) return annotated(annotations);
    if (path === BACKUPS_PATH) return { items: [backup('b1', 'completed', now() - 10 * HOUR - 3000, now() - 10 * HOUR)] };
    if (path === CRONJOBS_PATH) return { items: [] };
    throw new Error('read_http_404');
  } } }, now));
  // 되살려 본 기록이 없다는 말만으로는 보내지 않는다.
  assert.equal(await day(0), null);
  annotations = records(record('pass', SLOT - 2 * DAY), record('fail', SLOT + DAY - 3 * HOUR));
  certs = healthyCerts({ earliest: seconds(SLOT + DAY + 6 * DAY + HOUR) });
  assert.equal(await day(1), '**확인해 주실 것이 2개 있어요.**\n\n→ 살펴본 것: 백업은 정상이에요. 백업을 되살려 보는 시험이 3시간 전에 실패했어요. '
    + '6일 뒤에 만료되는 인증서가 있어요. 디스크와 예약 작업은 정상이에요.');
  // 디스크 예측만으로도 글을 보내고 할 일로 센다.
  annotations = {}; certs = healthyCerts({ earliest: seconds(SLOT + 90 * DAY) });
  disks = [root(0.22, 0.0133), second(0.99, 0)];
  assert.equal(await day(2), '**확인해 주실 것이 1개 있어요.**\n\n→ 살펴본 것: 루트 디스크가 78% 찼고, 이 속도면 9일쯤 뒤에 여유가 10% 아래로 내려가요. '
    + '백업, 인증서, 예약 작업은 정상이에요. 백업을 되살려 본 기록은 아직 없어요.');
  // 크게 비운 다음 날의 글도 할 일로 센다.
  disks = [{ mountpoint: '/', free: CLEARED_FREE, history: CLEARED }, second(0.99, 0)];
  assert.equal(await day(3), '**확인해 주실 것이 1개 있어요.**\n\n→ 살펴본 것: 루트 디스크가 73% 찼어요. 어제보다 여유가 늘어, 언제 찰지는 내일 다시 셈해요. '
    + '백업, 인증서, 예약 작업은 정상이에요. 백업을 되살려 본 기록은 아직 없어요.');
});
