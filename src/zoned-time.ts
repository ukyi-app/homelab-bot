// 시간대가 있는 벽시계 계산. 서버 TZ와 무관하다.
type Parts = { year: number; month: number; day: number; hour: number; minute: number; second: number };
export function parts(ts: number, timeZone: string): Parts {
  const values = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ts));
  return Object.fromEntries(values.filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)])) as Parts;
}
// 벽시계 시각을 UTC로 바꾼다. Asia/Seoul은 DST가 없고 DST 시간대의 없는·겹친 시각은 다루지 않는다.
export function zonedTime(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let guess = wall;
  for (let i = 0; i < 2; i++) {
    const p = parts(guess, timeZone);
    guess = wall - (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - guess);
  }
  return guess;
}
const two = (value: number) => String(value).padStart(2, '0');
export function localDate(ts: number, timeZone: string): string {
  const p = parts(ts, timeZone);
  return `${p.year}-${two(p.month)}-${two(p.day)}`;
}
export function hourMinute(ts: number, timeZone: string): string {
  const p = parts(ts, timeZone);
  return `${two(p.hour)}:${two(p.minute)}`;
}
export function monthDay(ts: number, timeZone: string): string {
  const p = parts(ts, timeZone);
  return `${p.month}월 ${p.day}일`;
}
// 두 시각의 날짜 차이(그 시간대의 달력 날짜). 같은 날이면 0이다.
export function daysBetween(from: number, to: number, timeZone: string): number {
  const day = (ts: number) => { const p = parts(ts, timeZone); return Date.UTC(p.year, p.month - 1, p.day) / 86_400_000; };
  return day(to) - day(from);
}
