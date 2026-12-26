import type { AlertSource } from './briefing.js';
import type { NightAlert } from './daily-note.js';
import type { SeriesReader } from './read-transports.js';
import { pastTime } from './whole-reading.js';

// 하루 글의 "밤사이" 원본. vmalert가 vmsingle에 되써 두는 ALERTS 지표를 /read와 같은 Grafana 자격으로 읽는다.
// 봇의 경보 수신 기록(incidents)은 쓰지 않는다: 경보 스레드 스위치가 꺼져 있으면 이름이 남지 않아 경보가 없던 밤과 가를 수 없다.

// 글에 쓰는 경보의 쉬운 이름. 이름의 집합은 경보 스레드의 허용 표(ALERT_THREAD_NAMES)와 같고 시험이 대조한다.
export const ALERT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  AdGuardDown: 'AdGuard 멈춤', AdGuardTailnetQueriesMissing: 'AdGuard에 외부 기기 질의 없음', AdGuardQuerylogReaderDown: 'AdGuard 질의 기록 수집 멈춤',
  CloudflaredTunnelDown: '공개 주소 연결 끊김', CNPGClusterNotHealthy: '데이터베이스 멈춤',
  PGBackupStale: '데이터베이스 백업 밀림', WALArchiveFailing: '데이터베이스 변경 기록 보관 실패', PGBackupMetricsMissing: '데이터베이스 백업 상태 안 보임',
  ValkeyBackupStale: 'Valkey 백업 밀림', CertificateExpiringSoon: '인증서 만료 7일 전', CertificateExpiringCritical: '인증서 만료 하루 전',
  CertificateNotReady: '인증서 준비 안 됨', TailnetTLSExpiringSoon: '내부 주소 인증서 만료 20일 전', TailnetTLSExpiringCritical: '내부 주소 인증서 만료 7일 전',
  TailnetTLSProbeFailing: '내부 주소 인증서 검증 실패', TailnetTLSMissing: '내부 주소 인증서 확인 결과 없음', TailnetTLSCollectorFailing: '내부 주소 인증서 수집 멈춤',
  NodeFilesystemAlmostFull: '서버 디스크 부족', NodeMemoryHigh: '서버 메모리 부족', NodeSystemdUnitFailed: '서버 프로그램 실패',
  NodeSystemdCollectorFailed: '서버 프로그램 상태 수집 실패', TargetDown: '상태 수집 대상 응답 없음', TargetMissing: '상태 수집 대상 사라짐',
  KubePodCrashLooping: '앱 재시작 반복', KubePodNotReady: '앱 준비 안 됨', OOMKilled: '메모리 부족으로 앱 재시작', KubeJobFailed: '일회성 작업 실패',
  ArgoCDAppDegraded: '배포한 앱 상태 나쁨', ArgoCDAppOutOfSync: '배포가 저장소와 다름', ExternalSecretNotReady: '비밀 값 동기화 실패',
});
const ALERTS_TIMEOUT_MS = 8000;
// 늘 울리는 경보(homelab vmalert core.yaml). 이것이 보여야 다른 경보가 없다는 말이 성립한다.
const HEARTBEAT = 'Watchdog';
// 평가 주기 30초에 저장과 질의의 지연을 더한 여유. 창의 앞뒤에서 HEARTBEAT가 이보다 오래 없으면 그동안의 경보는 모른다.
// 경보가 풀렸다는 말도 그 뒤로 이보다 오래 HEARTBEAT가 보였을 때만 한다. 둘이 함께 끊긴 것은 풀린 것이 아니다.
// 한계: 창 가운데에서 수집이 끊긴 것은 가르지 못한다. 그 사이에 울리고 풀린 경보는 글에 없다.
const SLACK_MS = 180_000;
// 창의 첫 표본이 이보다 가까우면 창보다 먼저 울리기 시작한 것이다.
const EDGE_MS = 120_000;
// 창의 시작보다 이만큼 이른 표본까지는 이번 질의의 답이다. VictoriaMetrics는 지금에 가까운 instant 질의의 창을
// -search.latencyOffset(기본 30초)만큼 앞으로 옮겨 읽는다. 여유가 없으면 늘 울리는 HEARTBEAT의 첫 표본부터 창 밖이 된다.
const LEAD_MS = 60_000;
// 할 일이 아닌 심각도. 심각도가 아예 없는 표본은 응답이 모자란 것으로 본다.
const NOT_ALERTING: readonly string[] = ['none', 'info'];

// 질의의 길이(초). 표본 검사도 이 값을 쓴다.
const rangeSeconds = (from: number, to: number) => Math.ceil((to - from) / 1000);
// tfirst_over_time·tlast_over_time은 MetricsQL이다. 창 안의 첫 표본과 마지막 표본의 시각(초)을 준다.
export function alertsQuery(from: number, to: number): string {
  const edge = (name: string, pick: string, rollup: string) =>
    `label_set(${pick}(${rollup}(ALERTS{alertstate="firing"}[${rangeSeconds(from, to)}s])) by (alertname,severity), "edge", "${name}")`;
  return `${edge('first', 'min', 'tfirst_over_time')} or ${edge('last', 'max', 'tlast_over_time')}`;
}

export function alertSource(metrics: { series: SeriesReader; datasource: string }): AlertSource {
  return { async read(from, to) {
    // 질의가 이름과 심각도로 묶으므로 그 단위로 시작과 끝이 하나씩 있어야 한다. 이름만으로 합치면 다른 경보의 끝이 빈자리를 메운다.
    const spans = new Map<string, { name: string; first?: number; last?: number }>();
    // 창 밖의 시각은 이 질의에서 나올 수 없는 값이라, 그것으로 풀렸다고 말하지 않는다.
    const inWindow = (at: number) => pastTime(at, to) && at >= from - LEAD_MS;
    let earliest = Infinity, latest = -Infinity;
    for (const { labels, value, at: answeredAt } of await metrics.series({ datasource: metrics.datasource, query: alertsQuery(from, to), from, to,
      signal: AbortSignal.timeout(ALERTS_TIMEOUT_MS) })) {
      const { alertname: name, severity, edge } = labels;
      const at = Math.round(value * 1000);
      if (!name || !severity || (edge !== 'first' && edge !== 'last') || !inWindow(at) || !inWindow(answeredAt)) throw new Error('unexpected_metric');
      earliest = Math.min(earliest, at); latest = Math.max(latest, at);
      if (name !== HEARTBEAT && NOT_ALERTING.includes(severity)) continue;
      const key = JSON.stringify([name, severity]), span = spans.get(key) ?? { name };
      if (span[edge] !== undefined) throw new Error('unexpected_metric');
      span[edge] = at;
      spans.set(key, span);
    }
    // 저장소가 창을 옮겨 읽어도 길이는 그대로다. 표본이 그보다 멀리 떨어져 있으면 한 번의 질의에서 나온 답이 아니다.
    if (latest - earliest > rangeSeconds(from, to) * 1000) throw new Error('unexpected_metric');
    const alerts = new Map<string, { first: number; last: number }>();
    for (const { name, first, last } of spans.values()) {
      if (first === undefined || last === undefined || first > last) throw new Error('unexpected_metric');
      const seen = alerts.get(name) ?? { first, last };
      alerts.set(name, { first: Math.min(seen.first, first), last: Math.max(seen.last, last) });
    }
    const heartbeat = alerts.get(HEARTBEAT);
    if (!heartbeat || heartbeat.first - from > SLACK_MS || to - heartbeat.last > SLACK_MS) throw new Error('alerts_unobserved');
    alerts.delete(HEARTBEAT);
    const named: NightAlert[] = [];
    const others = { count: 0, ringing: 0 };
    for (const [name, { first, last }] of alerts) {
      const ringing = heartbeat.last - last <= SLACK_MS;
      if (Object.hasOwn(ALERT_LABELS, name)) named.push({ label: ALERT_LABELS[name]!, since: first - from <= EDGE_MS ? null : first, until: ringing ? null : last });
      else { others.count++; if (ringing) others.ringing++; }
    }
    return { named, others };
  } };
}
