import { z } from 'zod';
import type { Observation, ObservationSource } from './briefing.js';
import type { Clock } from './contracts.js';
import type { KubernetesClient, Series, SeriesReader } from './read-transports.js';
import { pastTime, wholeList, wholeResponse } from './whole-reading.js';

// 일일 브리핑의 실제 관측 원본. 봇 SA(ClusterRole homelab-readonly)와 /read의 Grafana 자격으로 읽히는 것만 연결한다.
// - 백업: CNPG Cluster 조건과 Backup CR(postgresql.cnpg.io clusters·backups get/list).
// - 예약 작업: CronJob 목록과 그 Job(batch cronjobs list, jobs list).
// - 인증서: cert-manager 지표(수집 job cert-manager)를 /read와 같은 Grafana 자격으로 집계 질의한다.
//   클러스터 안 Certificate CR만 본다. 공개 TLS(Cloudflare 종단)·ts.net 인증서는 cert-manager 밖이라 범위 밖이다.
// - 디스크: node-exporter 지표를 같은 Grafana 자격으로 읽어, 지금 추세로 디스크 경보의 기준에 닿는 날을 코드가 셈한다.
// - 복원 검증: `homelab db restore-check`가 Cluster pg에 남기는 annotation 두 개를 백업 원본이 이미 읽는
//   Cluster 응답에서 읽는다. 백업이 성공했다는 것과 되살아난다는 것은 다른 사실이라 문장을 따로 쓴다.
// 관측 시각은 요청 직전 시각이다. Kubernetes API는 현재 상태를 돌려주므로 "오래된 값"은 원본 안의 시각(백업 완료,
// Job 시작)으로 판단한다. 읽기 실패·권한 없음(403)·모양이 틀린 응답은 throw해 글이 확인하지 못했다고 적게 한다.
// 문장에는 나이, 개수, 비율만 넣는다. 지표의 instance·device 라벨에는 장비 이름이 있고, 예약 작업의 이름과 Backup의 status.error 같은 원문에는 내부 주소·경로가 섞일 수 있어 넣지 않는다.

// 브리핑의 원본 시간 제한(BRIEFING.sourceTimeoutMs 10초)보다 짧게 끊어 늦은 요청이 뒤에 남지 않게 한다.
export const OBSERVATION_TIMEOUT_MS = 8000;
// homelab vmalert PGBackupStale과 같은 기준(마지막 성공 백업 26시간). 매일 백업에 2시간 여유다.
export const BACKUP_STALE_MS = 26 * 3_600_000;
// CronJob 한 회차가 이보다 오래 실행 중이면 멈춘 것으로 본다. 일정(cron 식)은 해석하지 않는다(아래 한계).
export const JOB_RUNNING_LIMIT_MS = 24 * 3_600_000;
// 운영 공유 CNPG 클러스터(homelab platform/cnpg/cluster). 바뀌면 여기와 봇 RBAC 범위를 함께 본다.
export const BACKUP_CLUSTERS: readonly { namespace: string; cluster: string }[] = Object.freeze([{ namespace: 'database', cluster: 'pg' }]);
// 아직 끝나지 않은 백업의 단계(CNPG BackupPhase). 결과는 Cluster의 LastBackupSucceeded가 말한다. 이 밖의 단계와 빈 단계는 결과를 모르는 것이다.
const UNFINISHED_BACKUP: readonly (string | undefined)[] = ['pending', 'started', 'running', 'finalizing', 'walArchivingFailing'];
const DAY = 86_400_000;
// homelab vmalert 인증서 경보의 warning 기준(만료 7일 미만)과 같다. 갱신은 만료 15일 전이라 7일이면 갱신이 8일 넘게 실패한 것이다.
export const CERT_EXPIRY_WARN_MS = 7 * DAY;
// 지표 신선도 상한(초). 수집이 멈추면 마지막 값이 이만큼 지난 뒤 오래됨으로 본다.
export const CERT_METRICS_STALE_SECONDS = 600;
// 집계 질의만 쓴다. 코드와 글에 인증서 이름을 넣지 않는다.
export const CERT_QUERIES = Object.freeze({
  count: 'count(certmanager_certificate_expiration_timestamp_seconds)',
  // 발급 전 인증서는 만료 값이 0이라 1970년이 가장 이른 만료로 잡힌다. 0을 빼고, 그런 인증서는 Ready 수 불일치로 잡힌다.
  earliest: 'min(certmanager_certificate_expiration_timestamp_seconds > 0)',
  ready: 'count(certmanager_certificate_ready_status{condition="True"} == 1)',
  // 준비 상태를 알려 준 인증서의 수(값과 상관없음). 만료 값만 빠진 인증서는 count에도 ready에도 없어 이 수로만 드러난다.
  tracked: 'count(certmanager_certificate_ready_status{condition="True"})',
  age: 'max(time() - timestamp(certmanager_certificate_expiration_timestamp_seconds))',
});
// restore-check 기록. last: 마지막으로 끝난 시도, pass: 마지막 통과(실패는 이 키를 건드리지 않음).
export const RESTORE_ANNOTATIONS = Object.freeze({
  last: 'homelab.ukyi.app/restore-check-last', pass: 'homelab.ukyi.app/restore-check-pass' });
export const RESTORE_STALE_MS = 100 * DAY;

const Time = z.string().transform((value, ctx) => {
  const at = Date.parse(value);
  if (!Number.isFinite(at)) { ctx.addIssue({ code: 'custom', message: 'bad_time' }); return z.NEVER; }
  return at;
});
const Meta = z.object({ name: z.string(), namespace: z.string(), uid: z.string().optional(), creationTimestamp: Time.optional() });
const Condition = z.object({ type: z.string(), status: z.string() });
// annotations는 모양을 여기서 강제하지 않는다. 복원 기록이 틀려도 Cluster 파싱(백업 판정)이 실패하지 않게 restoreCheck가 따로 본다.
const Cluster = z.object({ metadata: Meta.extend({ annotations: z.unknown().optional() }), status: z.object({ conditions: z.array(Condition).optional() }).optional() });
const Backup = z.object({ metadata: Meta, spec: z.object({ cluster: z.object({ name: z.string() }) }),
  status: z.object({ phase: z.string().optional(), startedAt: Time.optional(), stoppedAt: Time.optional() }).optional() });
const CronJob = z.object({ metadata: Meta, spec: z.object({ suspend: z.boolean().optional() }).optional(),
  status: z.object({ lastScheduleTime: Time.optional(),
    active: z.array(z.object({ name: z.string(), uid: z.string().optional() })).optional() }).optional() });
const Job = z.object({
  metadata: Meta.extend({ annotations: z.record(z.string(), z.string()).optional(),
    ownerReferences: z.array(z.object({ kind: z.string(), name: z.string(), uid: z.string().optional() })).optional() }),
  status: z.object({ startTime: Time.optional(), conditions: z.array(Condition).optional() }).optional() });
type CronJob = z.infer<typeof CronJob>;
type Job = z.infer<typeof Job>;
// CronJob 컨트롤러가 Job에 다는 예약 시각(RFC3339). 없으면 컨트롤러의 이름 규칙 <CronJob>-<예약 시각 분>으로 연결한다.
const SCHEDULED_AT = 'batch.kubernetes.io/cronjob-scheduled-timestamp';
// kubectl create job --from이 손으로 만든 실행에 다는 표시(값 manual). 이름을 사람이 정해 숫자로 끝나면 예약 회차의 이름처럼 보인다.
const INSTANTIATED = 'cronjob.kubernetes.io/instantiate';

type Kubernetes = Pick<KubernetesClient, 'get'>;
// 이 파일의 Kubernetes 읽기는 모두 이 함수를 지난다. 같은 연결을 쓰는 다른 조회는 부분 응답을 가르지 않는다.
const readWhole = (kubernetes: Kubernetes, path: string, signal: AbortSignal) => kubernetes.get(path, signal, wholeResponse);

// 문제와 확인하지 못한 것이 함께 있으면 둘 다 세게 alsoUnsure를 남긴다.
const verdict = (observedAt: number, problems: readonly string[], unsure: readonly string[], note?: string): Observation => ({ observedAt,
  status: problems.length ? 'problem' : unsure.length ? 'unsure' : 'ok', summary: [...problems, ...unsure].join(' '),
  ...(problems.length && unsure.length ? { alsoUnsure: true as const } : {}), ...(note ? { note } : {}) });

const hours = (ms: number) => `${Math.max(0, Math.floor(ms / 3_600_000))}시간 전`;
const k8sName = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

// `homelab db restore-check`가 Cluster annotation에 남긴 기록(CLI 기록)의 판정. 시각은 정수 ms다.
// passAt: 유효한 마지막 통과. failedAt: 통과보다 새로운 유효한 실패.
// staleDays: 통과가 100일을 넘었을 때의 경과 일수. issue: 무효로 버린 기록이 있으면 그 사유. 둘 다 무효면 cluster보다 읽지 못한 쪽이다.
export interface RestoreCheck {
  status: 'verified' | 'problem' | 'unknown'; passAt: number | null; failedAt: number | null;
  staleDays: number | null; issue: 'format' | 'cluster' | 'future' | null;
}
// 기록 값 스키마 v1. 시각은 RFC3339 UTC(Z)만 받는다. 통과는 확인한 DB가 1개 이상이고(0개는 실패 no_db) reason이 없다.
const UtcTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/).pipe(Time);
const RestoreRecord = z.strictObject({ v: z.literal(1), run: z.string().min(1).max(128), result: z.enum(['pass', 'fail']),
  at: UtcTime, target: UtcTime, server: z.string().min(1).max(253), dbs: z.number().int().nonnegative(), cluster: z.string().min(1).max(128),
  reason: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/).optional() })
  .refine(r => r.result === 'fail' ? r.reason !== undefined : r.reason === undefined && r.dbs >= 1);
type RestoreIssue = NonNullable<RestoreCheck['issue']>;
// 기록 하나를 읽는다. 없으면 undefined, 쓸 수 없으면 사유. 다른 Cluster(지웠다 다시 만든 pg 포함)의 기록과 미래 시각은 믿지 않는다.
function restoreRecord(raw: unknown, expect: 'pass' | undefined, uid: string | undefined, observedAt: number):
  { result: 'pass' | 'fail'; at: number } | { issue: RestoreIssue } | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.length > 1024) return { issue: 'format' };
  let json: unknown;
  try { json = JSON.parse(raw); } catch { return { issue: 'format' }; }
  const parsed = RestoreRecord.safeParse(json);
  if (!parsed.success || (expect !== undefined && parsed.data.result !== expect)) return { issue: 'format' };
  // 지금 Cluster의 uid를 모르면 다른 데이터베이스의 기록인지도 모른다. 기록이 없다고 말하지 않는다.
  if (uid === undefined) return { issue: 'format' };
  if (parsed.data.cluster !== uid) return { issue: 'cluster' };
  if (parsed.data.at > observedAt) return { issue: 'future' };
  return { result: parsed.data.result, at: parsed.data.at };
}
// 복원 검증 판정. 예상 못 한 값도 throw하지 않고 unknown으로 둔다(백업 판정까지 읽지 못한 것이 되지 않게).
export function restoreCheck(annotations: unknown, uid: string | undefined, observedAt: number): RestoreCheck {
  try {
    const values = annotations === undefined ? {} : annotations;
    if (typeof values !== 'object' || values === null || Array.isArray(values)) throw new Error('bad_annotations');
    const read = (key: string) => Object.hasOwn(values, key) ? (values as Record<string, unknown>)[key] : undefined;
    const pass = restoreRecord(read(RESTORE_ANNOTATIONS.pass), 'pass', uid, observedAt);
    const last = restoreRecord(read(RESTORE_ANNOTATIONS.last), undefined, uid, observedAt);
    const passAt = pass && 'at' in pass ? pass.at : null;
    const failedAt = last && 'at' in last && last.result === 'fail' && (passAt === null || last.at > passAt) ? last.at : null;
    const age = passAt === null ? 0 : observedAt - passAt;
    const staleDays = passAt !== null && age > RESTORE_STALE_MS ? Math.floor(age / DAY) : null;
    // 통과하면 두 키를 함께 쓴다. 마지막 시도가 통과인데 통과 기록이 없으면 기록이 빠진 것이다.
    const passLost = passAt === null && last !== undefined && 'at' in last && last.result === 'pass';
    const issues: RestoreIssue[] = [...[pass, last].flatMap(record => record && 'issue' in record ? [record.issue] : []), ...(passLost ? ['format' as const] : [])];
    const issue = issues.find(found => found !== 'cluster') ?? issues[0] ?? null;
    const status = failedAt !== null || staleDays !== null ? 'problem' : passAt !== null ? 'verified' : 'unknown';
    return { status, passAt, failedAt, staleDays, issue };
  } catch {
    return { status: 'unknown', passAt: null, failedAt: null, staleDays: null, issue: 'format' };
  }
}

const ago = (ms: number) => ms < DAY ? hours(ms) : `${Math.floor(ms / DAY)}일 전`;
function restoreSentences(check: RestoreCheck, observedAt: number): { problems: string[]; unsure: string[]; note?: string } {
  const problems = [
    ...(check.failedAt !== null ? [`백업을 되살려 보는 시험이 ${ago(observedAt - check.failedAt)}에 실패했어요.`] : []),
    ...(check.staleDays !== null ? [`백업을 되살려 본 지 ${check.staleDays}일이 지났어요(기준 ${RESTORE_STALE_MS / DAY}일).`] : []),
  ];
  // cluster는 지웠다 다시 만들기 전 데이터베이스의 기록이다. 읽지 못한 것이 아니라 지금 데이터베이스의 기록이 없는 것이다.
  const unsure = check.issue === 'format' || check.issue === 'future' ? ['백업을 되살려 본 기록이 잘못돼 있어 확인하지 못했어요.'] : [];
  return problems.length || unsure.length || check.passAt !== null ? { problems, unsure } : { problems, unsure, note: '백업을 되살려 본 기록은 아직 없어요.' };
}

// CNPG 백업. 성공은 phase completed의 stoppedAt만 센다. Cluster 조건으로 WAL 아카이브와 마지막 백업 결과를 함께 본다.
export function backupSource(kubernetes: Kubernetes, now: Clock,
  target: { namespace: string; cluster: string }): ObservationSource {
  const { namespace, cluster } = target;
  if (!k8sName.test(namespace) || !k8sName.test(cluster)) throw new Error('invalid_backup_target');
  return { id: `backup:${namespace}/${cluster}`, label: '백업', kind: 'backup', async read(): Promise<Observation> {
    const observedAt = now();
    const signal = AbortSignal.timeout(OBSERVATION_TIMEOUT_MS);
    const [rawCluster, rawBackups] = await Promise.all([
      readWhole(kubernetes, `/apis/postgresql.cnpg.io/v1/namespaces/${namespace}/clusters/${cluster}`, signal),
      readWhole(kubernetes, `/apis/postgresql.cnpg.io/v1/namespaces/${namespace}/backups?labelSelector=${encodeURIComponent(`cnpg.io/cluster=${cluster}`)}`, signal),
    ]);
    // 읽는 동안 끝난 백업의 시각은 observedAt보다 늦다. 미래인지는 읽은 뒤의 시각으로 본다.
    const readAt = now();
    const state = Cluster.parse(rawCluster);
    if (state.metadata.name !== cluster || state.metadata.namespace !== namespace) throw new Error('unexpected_object');
    // 라벨 선택이 무시돼도 다른 클러스터의 백업을 세지 않게 spec으로 한 번 더 거른다.
    const backups = wholeList(Backup).parse(rawBackups).items.filter(b => b.metadata.namespace === namespace && b.spec.cluster.name === cluster);
    const condition = (type: string) => state.status?.conditions?.find(c => c.type === type)?.status;
    const problems: string[] = [], unsure: string[] = [];
    const archiving = condition('ContinuousArchiving');
    if (archiving !== 'True' && archiving !== 'False') unsure.push('백업 뒤에 바뀐 내용을 보관하고 있는지 확인하지 못했어요.');
    const completed = backups.filter(b => b.status?.phase === 'completed').map(b => b.status?.stoppedAt);
    const done = completed.filter((at): at is number => pastTime(at, readAt));
    const age = done.length ? observedAt - Math.max(...done) : undefined;
    if (done.length < completed.length) unsure.push('백업을 마친 시각이 잘못된 기록이 있어 마지막으로 성공한 때를 확인하지 못했어요.');
    else if (age === undefined) problems.push('완료된 백업이 없어요.');
    else if (age > BACKUP_STALE_MS) problems.push(`마지막으로 성공한 백업이 ${hours(age)}이에요(기준 ${BACKUP_STALE_MS / 3_600_000}시간).`);
    // 가장 최근에 시작한 백업이 실패했으면 그 뒤 성공이 없다는 뜻이다. 진행 중은 문제로 보지 않는다(다음 글에서 다시 본다).
    const started = (b: z.infer<typeof Backup>) => b.status?.startedAt ?? b.metadata.creationTimestamp;
    const latest = backups.reduce<z.infer<typeof Backup> | undefined>((a, b) => !a || (started(b) ?? 0) > (started(a) ?? 0) ? b : a, undefined);
    const phase = latest?.status?.phase;
    const succeeded = condition('LastBackupSucceeded');
    if (succeeded === 'False' || phase === 'failed') problems.push('가장 최근 백업이 실패했어요.');
    else {
      // 시작한 때를 모르는 기록이 하나라도 있으면 그것이 가장 최근일 수 있다.
      const known = backups.every(b => pastTime(started(b), readAt)) && (phase === 'completed' || (UNFINISHED_BACKUP.includes(phase) && succeeded === 'True'));
      if ((latest && !known) || (succeeded !== undefined && succeeded !== 'True')) unsure.push('가장 최근 백업의 결과는 확인하지 못했어요.');
    }
    if (archiving === 'False' || phase === 'walArchivingFailing') problems.push('백업 뒤에 바뀐 내용을 보관하지 못하고 있어요.');
    const restore = restoreSentences(restoreCheck(state.metadata.annotations, state.metadata.uid, observedAt), observedAt);
    // 되살리기만 문제면 백업 자체는 정상이라는 말을 남긴다. 빼면 백업이 실패한 것처럼 읽힌다.
    const fine = !problems.length && !unsure.length && restore.problems.length + restore.unsure.length > 0 ? ['백업은 정상이에요.'] : [];
    const said = verdict(observedAt, [...problems, ...restore.problems], [...unsure, ...restore.unsure], restore.note);
    return { ...said, summary: [...fine, said.summary].join(' ') };
  } };
}

// CronJob 하나의 판정. fine은 마지막 회차가 성공했거나 아직 실행 중, unsure는 결과를 알 수 없음이다.
// suspended는 저장소의 선언으로 멈춰 둔 것이라 할 일로 세지 않는다. 손으로 멈춘 것은 저장소와 달라져 homelab 경보가 알린다.
// 멈춤은 다음 회차만 막는다. 이미 시작한 회차는 멈추지 않은 작업과 똑같이 보고, 문제가 없을 때만 suspended다.
type CronVerdict = 'fine' | 'failed' | 'stuck' | 'unsure' | 'suspended';
// CronJob status만으로는 판정하지 않는다. concurrencyPolicy Allow면 lastScheduleTime이 새 회차마다 갱신돼 옛 Job의
// 장기 실행을 가리고, lastSuccessfulTime은 어느 회차의 성공인지 모른다(이전 회차가 마지막 회차 실패 뒤에 성공할 수 있다).
// 그래서 active가 가리키는 Job의 시작 시각과, 마지막 예약 회차에 해당하는 Job의 조건을 본다.
// 연결하지 못하거나 시각·조건을 못 읽으면 정상으로 두지 않고 unsure로 낸다(원본 전체를 throw하면 다른 CronJob의 관측까지 읽지 못한 것이 된다).
function judgeCronJob(cron: CronJob, jobs: Job[], readAt: number): CronVerdict {
  const active = cron.status?.active ?? [];
  // active 항목은 이름과 uid로 찾는다. 같은 이름으로 다시 만든 Job(uid 다름)은 다른 Job이다.
  const find = (ref: { name: string; uid?: string | undefined }) =>
    jobs.find(j => j.metadata.name === ref.name && (ref.uid === undefined || j.metadata.uid === ref.uid));
  const starts = active.map(ref => find(ref)?.status?.startTime);
  if (starts.some(start => start !== undefined && readAt - start > JOB_RUNNING_LIMIT_MS)) return 'stuck';
  if (starts.some(start => !pastTime(start, readAt))) return 'unsure';
  const suspended = cron.spec?.suspend === true;
  const at = cron.status?.lastScheduleTime;
  // 마지막 회차일 수 있는 Job인가. 다른 작업의 Job, 손으로 만든 실행, 마지막보다 앞선 회차임이 분명한 Job만 뺀다.
  const mayBeLast = (j: Job): boolean => {
    const refs = j.metadata.ownerReferences ?? [];
    const listed = active.some(ref => find(ref) === j);
    const suffix = j.metadata.name.startsWith(`${cron.metadata.name}-`) ? j.metadata.name.slice(cron.metadata.name.length + 1) : '';
    const named = /^\d+$/.test(suffix) ? Number(suffix) : undefined;
    if (!listed && (refs.length ? !refs.some(o => o.kind === 'CronJob' && o.name === cron.metadata.name
      && (cron.metadata.uid === undefined || o.uid === undefined || o.uid === cron.metadata.uid)) : named === undefined)) return false;
    const value = j.metadata.annotations?.[SCHEDULED_AT];
    // 손으로 만든 실행에는 예약 시각이 없고 active에도 들지 않는다. 예약 회차가 아니다.
    if (!listed && value === undefined && (named === undefined || j.metadata.annotations?.[INSTANTIATED] === 'manual')) return false;
    if (at === undefined) return true;
    // 이름과 예약 시각이 어긋나면 어느 쪽이 맞는지 모른다. 있는 것이 모두 앞선 회차를 가리켜야 앞선 회차다.
    const minutes = [...(named === undefined ? [] : [named]), ...(value === undefined ? [] : [Math.floor(Date.parse(value) / 60_000)])];
    return !minutes.length || minutes.some(minute => !(minute < Math.floor(at / 60_000)));
  };
  // 멈춰 둔 작업은 새 회차가 없어 마지막 회차의 기록이 지워지는 것이 정상이다. 그래서 연결된 Job이 없는 것만으로는 unsure가 아니다.
  const resting = (): CronVerdict => jobs.some(mayBeLast) ? 'unsure' : 'suspended';
  if (suspended && at === undefined) return resting();
  if (!pastTime(at, readAt)) return 'unsure';

  const owned = (j: Job) => j.metadata.ownerReferences?.some(o => o.kind === 'CronJob' && o.name === cron.metadata.name
    && (cron.metadata.uid === undefined || o.uid === cron.metadata.uid)) ?? false;
  const scheduled = (j: Job) => {
    const value = j.metadata.annotations?.[SCHEDULED_AT];
    // annotation 값이 틀리면 NaN이라 어느 회차와도 연결되지 않는다(성공을 확정하지 않는 쪽).
    return value !== undefined ? Date.parse(value) === at : j.metadata.name === `${cron.metadata.name}-${Math.floor(at / 60_000)}`;
  };
  const last = jobs.find(j => owned(j) && scheduled(j));
  // 이력 정리(successfulJobsHistoryLimit·ttlSecondsAfterFinished)로 지워졌을 수 있다. 성공이었는지 알 수 없다.
  if (!last) return suspended ? resting() : 'unsure';
  // 이 회차의 성공이나 실행 중은 다른 Job이 마지막 회차가 아닐 때만 작업의 상태다. lastScheduleTime은 Job을 만든 뒤에 갱신돼 뒤처질 수 있다.
  const fine = jobs.some(j => j !== last && mayBeLast(j)) ? 'unsure' : suspended ? 'suspended' : 'fine';
  const condition = (type: string) => last.status?.conditions?.some(c => c.type === type && c.status === 'True') ?? false;
  if (condition('Failed')) return 'failed';
  if (condition('Complete')) return fine;
  // 아직 끝나지 않은 마지막 회차. active에 있으면 위에서 시작 시각을 봤다.
  if (active.some(ref => find(ref) === last)) return fine;
  // 컨트롤러는 끝난 Job만 active에서 뺀다. active에 없는데 끝났다는 조건도 없으면 실행 중이 아니라 결과를 읽지 못한 것이다.
  const start = last.status?.startTime;
  return pastTime(start, readAt) && readAt - start > JOB_RUNNING_LIMIT_MS ? 'stuck' : 'unsure';
}

// CronJob 전체(클러스터 범위 list)와, 판정에 필요한 namespace의 Job 목록. 마지막 회차의 결과와 실행 중 Job의 시작 시각을 본다.
// 한계: cron 식을 해석하지 않아 컨트롤러가 회차를 건너뛴 것은 여기서 못 잡는다(homelab 경보 몫).
export function scheduledJobSource(kubernetes: Kubernetes, now: Clock): ObservationSource {
  return { id: 'scheduled_job:cronjobs', label: '예약 작업', kind: 'scheduled_job', async read(): Promise<Observation> {
    const observedAt = now();
    const signal = AbortSignal.timeout(OBSERVATION_TIMEOUT_MS);
    const crons = wholeList(CronJob).parse(await readWhole(kubernetes, '/apis/batch/v1/cronjobs', signal)).items;
    // 목록이 비어도 질의가 성공했으면 "없다"는 관측이다. 백업 예약(CNPG ScheduledBackup)은 CronJob이 아니라 백업 항목에서 본다.
    // Job은 판정에 쓰는 namespace만 읽는다(클러스터 전체 Job 목록은 응답 상한에 걸리기 쉽다). 경로에 넣기 전에 이름 모양을 검사한다.
    const namespaces = [...new Set(crons.filter(c => c.spec?.suspend || c.status?.active?.length || c.status?.lastScheduleTime !== undefined)
      .map(c => c.metadata.namespace))];
    if (namespaces.some(ns => !k8sName.test(ns))) throw new Error('unexpected_object');
    const jobs = new Map(await Promise.all(namespaces.map(async ns => [ns,
      wholeList(Job).parse(await readWhole(kubernetes, `/apis/batch/v1/namespaces/${ns}/jobs`, signal)).items
        .filter(j => j.metadata.namespace === ns)] as const)));
    const readAt = now();
    const by = new Map<CronVerdict, number>();
    for (const cron of crons) {
      const found = judgeCronJob(cron, jobs.get(cron.metadata.namespace) ?? [], readAt);
      by.set(found, (by.get(found) ?? 0) + 1);
    }
    const sentence = (found: CronVerdict, result: string) => by.has(found) ? [`예약 작업 ${by.get(found)}개의 ${result}`] : [];
    return verdict(observedAt, [
      ...sentence('failed', '마지막 실행이 실패했어요.'),
      ...sentence('stuck', '실행이 24시간 넘게 끝나지 않았어요.'),
    ], sentence('unsure', '마지막 결과는 확인하지 못했어요.'),
    by.has('suspended') ? `멈춰 둔 예약 작업이 ${by.get('suspended')}개 있어요.` : undefined);
  } };
}

export interface ObservationMetrics { series: SeriesReader; datasource: string }
// cert-manager 인증서. 질의 실패·응답 모양 오류는 throw한다(글이 확인하지 못했다고 적음).
export function certificateSource(metrics: ObservationMetrics, now: Clock): ObservationSource {
  return { id: 'certificate:cert-manager', label: '인증서', kind: 'certificate', async read(): Promise<Observation> {
    const observedAt = now();
    const signal = AbortSignal.timeout(OBSERVATION_TIMEOUT_MS);
    const scalar = async (query: string) => {
      const series = await metrics.series({ datasource: metrics.datasource, query, from: observedAt - 300_000, to: observedAt, signal });
      // 집계 질의라 빈 결과가 아니면 시계열은 하나다.
      if (series.length > 1) throw new Error('unexpected_metric');
      return series[0];
    };
    const found = await Promise.all([CERT_QUERIES.count, CERT_QUERIES.earliest, CERT_QUERIES.ready, CERT_QUERIES.age, CERT_QUERIES.tracked].map(scalar));
    const [count, earliest, ready, metricAge, tracked] = found.map(series => series?.value);
    // 저장해 둔 옛 응답은 그때의 값이다. 가장 오래된 값의 시각을 관측 시각으로 내고 지표의 나이에도 더한다.
    const valueAt = Math.min(observedAt, ...found.flatMap(series => series ? [series.at] : []));
    const age = metricAge === undefined ? undefined : metricAge + (observedAt - valueAt) / 1000;
    // count()는 시계열이 없으면 빈 결과다. 인증서 0개(또는 수집 대상 없음)와 Ready 0개는 0으로 본다.
    const total = count ?? 0, readyCount = ready ?? 0, trackedCount = tracked ?? 0;
    if ([total, readyCount, trackedCount].some(n => !Number.isSafeInteger(n) || n < 0)) throw new Error('unexpected_metric');
    if (total === 0) return verdict(valueAt, [], ['인증서 상태를 알려 주는 값이 하나도 없어 확인하지 못했어요.']);
    // 개수가 있는데 신선도 값이 없으면 같은 시계열에 대한 답이 서로 맞지 않는다.
    if (metricAge === undefined || age === undefined || metricAge < 0) throw new Error('unexpected_metric');
    // 만료 값이 모두 0(전부 발급 전)이면 min 결과가 빈다. 모양 오류가 아니라 관측된 문제다.
    const left = earliest === undefined ? undefined : earliest * 1000 - observedAt;
    const problems: string[] = [], unsure: string[] = [];
    if (left === undefined) problems.push('만료 시각이 정해진 인증서가 하나도 없어요.');
    else if (left < 0) problems.push('만료된 인증서가 있어요.');
    else if (left < CERT_EXPIRY_WARN_MS) problems.push(left < DAY ? '하루 안에 만료되는 인증서가 있어요.' : `${Math.floor(left / DAY)}일 뒤에 만료되는 인증서가 있어요.`);
    if (readyCount < total) problems.push(`인증서 ${total}개 가운데 ${total - readyCount}개가 준비되지 않았어요.`);
    if (readyCount > total || trackedCount !== total) unsure.push('인증서의 수가 서로 맞지 않아 모두 준비됐는지 확인하지 못했어요.');
    if (age > CERT_METRICS_STALE_SECONDS) unsure.push(`인증서 상태가 ${Math.floor(age / 60)}분 전 값이라 지금은 어떤지 확인하지 못했어요.`);
    return verdict(valueAt, problems, unsure);
  } };
}

// homelab vmalert NodeFilesystemAlmostFull(core.yaml)이 보는 파일 시스템과 기준. 그 규칙이 바뀌면 여기도 바꾼다.
const DISK_FILTER = '{fstype=~"ext4|xfs|btrfs"}';
export const DISK_ALERT_FREE = 0.1;
export const DISK_SOON_DAYS = 14;
// 추세의 창. 하루 간격 여덟 점으로 일곱 날의 증가를 본다. 한 주를 다 담아야 요일마다 다른 사용이 어느 날 읽어도 같은 비율로 든다.
const DISK_TREND_DAYS = 7;
// 증가가 멈춘 것을 알아보는 창. 일곱 날의 평균만 보면 멈춘 뒤에도 며칠 동안 옛 속도로 말한다.
const DISK_RECENT_DAYS = 2;
// 어제보다 여유가 이만큼 늘었으면 치운 날로 본다. 그날 최근 이틀의 속도는 치우기 전의 감소와 치운 양의 평균이라 언제 찰지 말해 주지 못한다.
// 치우지 않은 날에도 여유는 조금씩 늘지만 이보다 작다.
const DISK_CLEARED = 0.01;
// 셈이 이 안이면 치운 날에도 경고를 거두지 않는다. 내일 다시 셈하면 늦을 수 있다.
const DISK_URGENT_DAYS = 2;
// 한 디스크를 가리키는 라벨. 같은 자리에 다른 기기를 달면 앞 기기의 이력과 섞지 않는다. 수집기가 다시 뜨면 바뀌는 라벨은 넣지 않는다.
const DISK_KEY = ['instance', 'mountpoint', 'device', 'fstype'] as const;
const BY_DISK = `by (${DISK_KEY.join(',')})`;
// 추세의 창 동안 가장 컸던 크기를 가장 작았던 크기로 나눈 값의 상한. 넘으면 증설이나 축소로 보고 여유의 비율을 견주지 않는다.
// 예약 블록은 크기가 아니라 여유에서 빠져 여기에 걸리지 않는다. 0.5%까지의 변화는 최근 이틀의 속도를 하루 0.25%p 안에서만 바꾼다.
const DISK_RESIZED = 1.005;
// 점 하나는 6시간 동안 가장 컸던 여유다. 그 안에 치워지는 임시 파일은 증가로 세지 않는다. 점은 모두 하루의 같은 시각이라
// 날마다 되풀이되는 출렁임도 서로 지워진다. label_set은 MetricsQL이다. 지난 여유도 지금의 크기로 나눈다.
const diskPoint = (day: number) => `label_set(max(max_over_time(node_filesystem_avail_bytes${DISK_FILTER}[6h]${day ? ` offset ${day}d` : ''})) ${BY_DISK}`
  + ` / max(node_filesystem_size_bytes${DISK_FILTER}) ${BY_DISK}, "day", "${day}")`;
const diskSize = (edge: 'max' | 'min') => `${edge}(${edge}_over_time(node_filesystem_size_bytes${DISK_FILTER}[${DISK_TREND_DAYS}d6h])) ${BY_DISK}`;
export const DISK_QUERIES = Object.freeze({
  // 쓸 수 있는데 여유나 크기가 없는 디스크는 -1로 온다. node-exporter는 statfs에 실패한 마운트의 readonly만 내보낸다.
  free: `(node_filesystem_avail_bytes${DISK_FILTER} / node_filesystem_size_bytes${DISK_FILTER} or node_filesystem_readonly${DISK_FILTER} - 1)`
    + ` and node_filesystem_readonly${DISK_FILTER} == 0`,
  history: Array.from({ length: DISK_TREND_DAYS + 1 }, (_, day) => diskPoint(day)).join(' or '),
  resized: `${diskSize('max')} / ${diskSize('min')}`,
});
// 마운트 자리를 사람이 아는 말로 바꾼다. 모르는 자리는 경로를 싣지 않고 묶어서 부른다.
const DISK_NAMES: Readonly<Record<string, string>> = Object.freeze({ '/': '루트 디스크', '/boot': '부팅 디스크', '/mnt/bulk': '두 번째 디스크' });
const diskName = (mountpoint: string) => Object.hasOwn(DISK_NAMES, mountpoint) ? DISK_NAMES[mountpoint]! : '그 밖의 디스크';

// full은 이미 경보의 기준 아래, soon은 DISK_SOON_DAYS 안에 닿음, far는 줄지 않거나 그보다 멂, unknown은 셈할 자료가 모자람이다.
// cleared는 셈으로는 soon이지만 막 치워서 그 날수를 말할 수 없음이다. 그 days는 급한 차례를 정하는 데만 쓴다.
export type DiskForecast = { state: 'full' | 'far' | 'unknown' } | { state: 'soon' | 'cleared'; days: number };
const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
// free는 지금 여유의 비율, history[n]은 n일 전 여유의 비율이다. 없는 날은 undefined다.
export function diskForecast(free: number, history: readonly (number | undefined)[]): DiskForecast {
  const ratio = (value: number | undefined): value is number => value !== undefined && value >= 0 && value <= 1;
  if (!ratio(free)) return { state: 'unknown' };
  if (free < DISK_ALERT_FREE) return { state: 'full' };
  const points = Array.from({ length: DISK_TREND_DAYS + 1 }, (_, day) => history[day]);
  // 수집이 하루 끊긴 것은 앞뒤 날의 가운데 값으로 잇는다. 끝의 날이 없거나 둘 이상 비면 추세를 말하지 않는다.
  const gap = points.indexOf(undefined);
  const before = points[gap + 1], after = points[gap - 1];
  if (gap >= 0 && before !== undefined && after !== undefined) points[gap] = (before + after) / 2;
  if (!points.every(ratio)) return { state: 'unknown' };
  // 날마다 줄어든 여유. 앞이 최근이다. 가장 큰 날과 가장 작은 날을 빼 한 번의 큰 쓰기나 청소가 추세를 정하지 않게 한다.
  const daily = points.slice(1).map((value, day) => value - points[day]!);
  const week = mean(daily.toSorted((a, b) => a - b).slice(1, -1));
  const daysAt = (pace: number) => pace > 0 ? (free - DISK_ALERT_FREE) / pace : Infinity;
  // 비율의 뺄셈에서 생기는 부동소수점 오차로 꼭 14일이 밀려나지 않게 한다.
  const soon = (days: number) => days <= DISK_SOON_DAYS + 1e-9;
  const days = daysAt(Math.min(week, mean(daily.slice(0, DISK_RECENT_DAYS))));
  if (!soon(days)) return { state: 'far' };
  // 이은 날은 한 번의 큰 쓰기를 이틀의 증가로 나눠 놓는다. 이은 두 구간을 뺀 날들만으로도 닿을 때만 며칠 뒤인지 말한다.
  if (gap >= 0 && !soon(daysAt(mean(daily.filter((_, day) => day !== gap && day !== gap - 1))))) return { state: 'unknown' };
  // 오늘의 점은 앞선 여섯 시간의 최댓값이라, 치운 뒤 다시 크게 쓴 날에도 늘어난 것으로 보인다. 그래서 지금 여유로 견준다.
  // 이은 값은 잰 값이 아니라 견주지 않는다. 1e-9는 꼭 1%p와 꼭 이틀이 부동소수점 오차로 넘어가지 않게 한다.
  const yesterday = history[1];
  const cleared = yesterday !== undefined && free - yesterday >= DISK_CLEARED - 1e-9;
  return { state: cleared && days > DISK_URGENT_DAYS + 1e-9 ? 'cleared' : 'soon', days };
}
function diskSentence(name: string, free: number, { state, days }: Extract<DiskForecast, { days: number }>): string {
  // 90%로 올려 적으면 아직 닿지 않은 기준에 닿은 것처럼 읽힌다.
  const used = Math.floor((1 - free) * 100 + 1e-9), rounded = Math.round(days);
  if (state === 'cleared') return `${name}가 ${used}% 찼어요. 어제보다 여유가 늘어, 언제 찰지는 내일 다시 셈해요.`;
  const when = days < 1 ? '하루 안에' : rounded === 1 ? '하루쯤 뒤에' : `${rounded}일쯤 뒤에`;
  return `${name}가 ${used}% 찼고, 이 속도면 ${when} 여유가 ${DISK_ALERT_FREE * 100}% 아래로 내려가요.`;
}

// 노드의 디스크. 질의 실패와 라벨이 빠진 응답은 throw한다(글이 확인하지 못했다고 적음).
// 한계: 마운트가 풀렸거나 읽기 전용이 된 디스크는 시계열이 없거나 규칙처럼 걸러져 여기서 드러나지 않는다(homelab 경보 몫).
export function diskSource(metrics: ObservationMetrics, now: Clock): ObservationSource {
  return { id: 'disk:node-filesystems', label: '디스크', kind: 'disk', async read(): Promise<Observation> {
    const observedAt = now();
    const signal = AbortSignal.timeout(OBSERVATION_TIMEOUT_MS);
    const read = (query: string) => metrics.series({ datasource: metrics.datasource, query, from: observedAt - 300_000, to: observedAt, signal });
    const [current, past, sizes] = await Promise.all([read(DISK_QUERIES.free), read(DISK_QUERIES.history), read(DISK_QUERIES.resized)]);
    // 저장해 둔 옛 응답은 그때의 값이다. 가장 오래된 값의 시각을 관측 시각으로 낸다.
    const valueAt = Math.min(observedAt, ...[...current, ...past, ...sizes].map(series => series.at));
    const keyOf = ({ labels }: Series) => {
      if (!DISK_KEY.every(label => labels[label])) throw new Error('unexpected_metric');
      return JSON.stringify(DISK_KEY.map(label => labels[label]));
    };
    const history = new Map<string, (number | undefined)[]>();
    for (const series of past) {
      const key = keyOf(series), days = history.get(key) ?? [], day = Number(series.labels.day);
      if (!series.labels.day || !Number.isInteger(day) || day < 0 || day > DISK_TREND_DAYS || days[day] !== undefined) throw new Error('unexpected_metric');
      days[day] = series.value;
      history.set(key, days);
    }
    if (!current.length) return verdict(valueAt, [], ['디스크 상태를 알려 주는 값이 하나도 없어 확인하지 못했어요.']);
    const problems = new Map<string, { days: number; text: string }>(), unknown = new Set<string>();
    const sameSize = new Set(sizes.filter(series => series.value <= DISK_RESIZED).map(keyOf)), keys = current.map(keyOf);
    for (const [index, series] of current.entries()) {
      // 크기가 바뀌었거나 같은 디스크로 온 값이 여럿이면 견줄 이력이 없는 것으로 본다. 이미 기준 아래인 것은 그래도 말한다.
      const key = keys[index]!, comparable = sameSize.has(key) && keys.indexOf(key) === keys.lastIndexOf(key);
      const forecast = diskForecast(series.value, comparable ? history.get(key) ?? [] : []), name = diskName(series.labels.mountpoint!);
      if (forecast.state === 'unknown') unknown.add(name);
      if (forecast.state === 'far' || forecast.state === 'unknown') continue;
      const found = 'days' in forecast ? { days: forecast.days, text: diskSentence(name, series.value, forecast) }
        : { days: -1, text: `${name}의 여유가 ${DISK_ALERT_FREE * 100}% 아래예요.` };
      // 같은 이름으로 부르는 디스크가 여럿이면 가장 급한 것만 말한다.
      if (found.days < (problems.get(name)?.days ?? Infinity)) problems.set(name, found);
    }
    return verdict(valueAt, [...problems.values()].sort((a, b) => a.days - b.days).map(({ text }) => text),
      unknown.size ? [`${[...unknown].join(', ')}가 언제 찰지는 자료가 모자라 확인하지 못했어요.`] : []);
  } };
}

// 진입점이 BriefingScheduler에 넣는 관측 원본. kubernetes는 읽기 transport와 같은 연결(kubernetesTransport 반환값)을 쓴다.
// metrics는 /read와 같은 Grafana 자격의 엄격한 읽기(grafanaSeries)와 메트릭 datasource uid다. 없으면 인증서와 디스크 원본을 만들지 않는다
// (글이 둘을 확인하지 못했다고 적음).
export function briefingSources(transports: { kubernetes: Kubernetes; metrics?: ObservationMetrics | undefined },
  now: Clock): ObservationSource[] {
  return [...BACKUP_CLUSTERS.map(target => backupSource(transports.kubernetes, now, target)),
    ...(transports.metrics ? [certificateSource(transports.metrics, now), diskSource(transports.metrics, now)] : []),
    scheduledJobSource(transports.kubernetes, now)];
}
