// 자동 진단(alert-diagnosis.ts)과 그 안내 글(alert-diagnosis-notice.ts)이 함께 쓰는 값.
import { KOREA_OFFSET_MS } from './alert-threads.js';
import { ALERT_INPUT_SEND_MS } from './front-input-jobs.js';

// perDay·perAlertDay는 migrations/036_alert_diagnosis.sql의 CHECK와 같은 값이고 시험이 대조한다.
export const ALERT_DIAGNOSIS = Object.freeze({
  perDay: 5,
  perAlertDay: 3,
  // 앞 진단의 시작에서 이 시간 안에 울린 심각 경보는 새 진단을 열지 않는다. 봇은 진단이 끝난 때를 모르므로, 올리브가 진단 하나를
  // 끊는 실행 기한(올리브 차트의 assignDeadlineMs, 7분)보다 길게 잡아 앞 진단이 도는 동안을 덮는다.
  bundleMs: 10 * 60_000,
  // 같은 이름과 대상의 앞 진단이 시작된 뒤 이 시간 안에는 다시 진단하지 않는다. 껐다 켜지기를 되풀이하는 경보가 하루 자리를 다 쓰지 않게 한다.
  sameAlertMs: 60 * 60_000,
  // 자리를 쓴 뒤 이 시간 안에 접수대가 받지 않으면 버린다. 정지나 연결 끊김이 풀린 뒤 지난 경보의 진단이 도는 것을 막는다.
  // 접수대가 받은 입력에는 링크가 같은 시한을 다시 센다(olive-link-input.ts).
  sendWithinMs: ALERT_INPUT_SEND_MS,
  // 감독이 받은 진단이 대기열에서 기다려도 되는 시간. 경보가 처음 울린 때(alert_diagnoses.started_at)부터 센다.
  waitWithinMs: 6 * 60 * 60_000,
});

// 한국 날짜 번호. 자리는 한국 시각 0시에 새로 열린다.
export const koreaDay = (at: number): number => Math.floor((at + KOREA_OFFSET_MS) / 86_400_000);
