import { z } from 'zod';
import type { Observation, ObservationSource } from './briefing.js';
import type { Clock } from './contracts.js';
import type { KubernetesClient, SeriesReader } from './read-transports.js';
import { pastTime, wholeList, wholeResponse } from './whole-reading.js';

// 일일 브리핑의 실제 관측 원본. 봇 SA(ClusterRole homelab-readonly)와 /read의 Grafana 자격으로 읽히는 것만 연결한다.
// - 백업: CNPG Cluster 조건과 Backup CR(postgresql.cnpg.io clusters·backups get/list).
// - 예약 작업: CronJob 목록과 그 Job(batch cronjobs list, jobs list).
// - 인증서: cert-manager 지표(수집 job cert-manager)를 /read와 같은 Grafana 자격으로 집계 질의한다.
//   클러스터 안 Certificate CR만 본다. 공개 TLS(Cloudflare 종단)·ts.net 인증서는 cert-manager 밖이라 범위 밖이다.
// - 복원 검증: `homelab db restore-check`가 Cluster pg에 남기는 annotation 두 개를 백업 원본이 이미 읽는
//   Cluster 응답에서 읽는다. 백업이 성공했다는 것과 되살아난다는 것은 다른 사실이라 문장을 따로 쓴다.
// 관측 시각은 요청 직전 시각이다. Kubernetes API는 현재 상태를 돌려주므로 "오래된 값"은 원본 안의 시각(백업 완료,
// Job 시작)으로 판단한다. 읽기 실패·권한 없음(403)·모양이 틀린 응답은 throw해 글이 확인하지 못했다고 적게 한다.
// 문장에는 나이와 개수만 넣는다. 예약 작업의 이름과 Backup의 status.error 같은 원문에는 내부 주소·경로가 섞일 수 있어 넣지 않는다.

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

export interface CertificateMetrics { series: SeriesReader; datasource: string }
// cert-manager 인증서. 질의 실패·응답 모양 오류는 throw한다(글이 확인하지 못했다고 적음).
export function certificateSource(metrics: CertificateMetrics, now: Clock): ObservationSource {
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

// 진입점이 BriefingScheduler에 넣는 관측 원본. kubernetes는 읽기 transport와 같은 연결(kubernetesTransport 반환값)을 쓴다.
// certificates는 /read와 같은 Grafana 자격의 엄격한 읽기(grafanaSeries)와 메트릭 datasource uid다. 없으면 인증서 원본을 만들지 않는다
// (글이 인증서를 확인하지 못했다고 적음).
export function briefingSources(transports: { kubernetes: Kubernetes; certificates?: CertificateMetrics | undefined },
  now: Clock): ObservationSource[] {
  return [...BACKUP_CLUSTERS.map(target => backupSource(transports.kubernetes, now, target)),
    ...(transports.certificates ? [certificateSource(transports.certificates, now)] : []),
    scheduledJobSource(transports.kubernetes, now)];
}
