// 봇 밖 원문 정리 작업. 시험 클러스터 CronJob이 command ["node", "dist/src/front-raw-purge-main.js"]로 부른다.
// 보관소를 열어 정리 한 번 → 닫기 → 결과 기록 한 줄. 만료 판정·하한·폴더 잠금은 모두 보관소(front-raw-store.ts)가 한다:
// 셸이나 여기서 판정을 다시 짜면 봇과 판정이 갈라진다.
// env는 FRONT_RAW_DIR·FRONT_RAW_COPY_DIR 둘만 읽는다. DB·Discord·원장·자격·리스너·타이머를 두지 않는다.
// 두 폴더의 짝은 봇만 정한다(pairing: 'require'). 짝 기록이 없으면 낯선 사본인지 알 수 없어 지우지 않고 1로 끝난다.
// 종료 코드: 0 완료 또는 건너뜀, 1 미완료·보관소 오류·닫기 실패, 2 설정 오류.
// 건너뜀은 다른 프로세스(떠 있는 봇)가 폴더 잠금을 쥐어 아무것도 열지 않은 경우다. 그때는 봇이 자기 주기로 정리하므로 평상시이고,
// 실패로 두면 봇이 떠 있는 동안 매 실행 경보가 운다.
import type { BigIntStats } from 'node:fs';
import type { Clock } from './contracts.js';
import { frontRawPurgeConfig } from './front-raw-config.js';
import { FrontRawError, FrontRawStore } from './front-raw-store.js';
import type { FrontRawPurge, FrontRawUptime } from './front-raw-store.js';
import { jsonLog } from './log.js';
import type { Log } from './log.js';

export const FRONT_RAW_PURGE_EVENT = 'front_raw_purge_job';
export const FRONT_RAW_PURGE_EXIT = Object.freeze({ done: 0, failed: 1, config: 2 } as const);
type Env = Readonly<Record<string, string | undefined>>;
// 시험만 바꾼다(임시 폴더는 한 장치라 장치 판정을 주입해야 완료까지 간다).
export interface FrontRawPurgeDeps {
  log?: Log;
  now?: Clock;
  sameDevice?: (primary: BigIntStats, copy: BigIntStats) => boolean;
  uptime?: () => FrontRawUptime | null;
}

// 기록에는 결과 이름·건수·오류 사유만 싣는다. 경로·원문·참조·digest는 싣지 않는다(보관소 기록과 같은 규칙).
export async function runFrontRawPurge(env: Env, deps: FrontRawPurgeDeps = {}): Promise<number> {
  const log = deps.log ?? jsonLog;
  const problems: string[] = [];
  const settings = frontRawPurgeConfig(env, problems);
  if (!settings) {
    log(FRONT_RAW_PURGE_EVENT, { outcome: 'config_invalid', problems });
    return FRONT_RAW_PURGE_EXIT.config;
  }
  let store: FrontRawStore;
  try {
    store = new FrontRawStore({ dir: settings.dir, copyDir: settings.copyDir, log, now: deps.now, sameDevice: deps.sameDevice,
      uptime: deps.uptime, pairing: 'require' });
  } catch (error) {
    log(FRONT_RAW_PURGE_EVENT, { outcome: 'incomplete', ...failureOf(error) });
    return FRONT_RAW_PURGE_EXIT.failed;
  }
  let detail: Record<string, unknown>;
  let code: number;
  try {
    const result: FrontRawPurge = await store.purgeExpired();
    detail = { outcome: result.complete ? 'completed' : 'incomplete', ...result };
    code = result.complete ? FRONT_RAW_PURGE_EXIT.done : FRONT_RAW_PURGE_EXIT.failed;
  } catch (error) {
    if (error instanceof FrontRawError && error.reason === 'in_use') {
      detail = { outcome: 'skipped', reason: 'in_use', dir: error.dir ?? null };
      code = FRONT_RAW_PURGE_EXIT.done;
    } else {
      detail = { outcome: 'incomplete', ...failureOf(error) };
      code = FRONT_RAW_PURGE_EXIT.failed;
    }
  }
  try { await store.close(); } catch (error) {
    // 정리 결과는 남기되 닫기 실패가 결과를 덮는다: 본 시각을 어느 하한에도 남기지 못했다.
    const { outcome, ...rest } = detail;
    log(FRONT_RAW_PURGE_EVENT, { ...rest, outcome: 'close_failed', purge: outcome, ...failureOf(error) });
    return FRONT_RAW_PURGE_EXIT.failed;
  }
  log(FRONT_RAW_PURGE_EVENT, detail);
  return code;
}

function failureOf(error: unknown): Record<string, unknown> {
  if (error instanceof FrontRawError) return { reason: error.reason, stage: error.stage, dir: error.dir ?? null, code: error.code ?? null };
  return { reason: 'unexpected' };
}
