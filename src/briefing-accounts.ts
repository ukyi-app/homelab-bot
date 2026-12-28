import type { AccountSource } from './briefing.js';
import type { SeriesReader } from './read-transports.js';

// 하루 글의 "계정" 원본. 올리브 감독이 1분마다 남기는 안내 줄(account_note)이 바뀐 지표 셋을 /read와 같은 Grafana 자격으로 읽는다.
// 지표에는 라벨이 없다. 계정 이름, 날짜, 수는 여기까지 오지 않는다.

const ACCOUNTS_TIMEOUT_MS = 8000;
// Vector가 값을 60초마다 지우므로 지금 값만 물으면 감독이 살아 있어도 비어 있을 수 있다.
const WINDOW_MINUTES = 5;
export const accountQuery = (flag: 'picked' | 'expiring' | 'unknown') =>
  `max(last_over_time(olive_supervisor_account_note_${flag}[${WINDOW_MINUTES}m]))`;

export function accountSource(metrics: { series: SeriesReader; datasource: string }): AccountSource {
  return { async read(at) {
    const from = at - WINDOW_MINUTES * 60_000, signal = AbortSignal.timeout(ACCOUNTS_TIMEOUT_MS);
    const read = async (flag: Parameters<typeof accountQuery>[0]): Promise<boolean> => {
      const [series, ...rest] = await metrics.series({ datasource: metrics.datasource, query: accountQuery(flag), from, to: at, signal });
      // 빈 결과는 0이 아니다: 감독이나 수집이 멈춘 것이다. 창보다 앞선 시각은 저장해 둔 옛 응답이다.
      if (!series || rest.length || (series.value !== 0 && series.value !== 1) || series.at < from) throw new Error('unexpected_metric');
      return series.value === 1;
    };
    const [picked, expiring, unknown] = await Promise.all([read('picked'), read('expiring'), read('unknown')]);
    return { picked, expiring, unknown };
  } };
}
