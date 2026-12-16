import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { PORTS } from './http.js';
import { MODEL_RELAY_UPSTREAM, relayConfig, relayCredential, startModelRelay } from './model-relay.js';
import type { RelayConfig, RunningRelay } from './model-relay.js';
import { WorkerStartError, humanHomes } from './worker-state.js';

// 모델 API 중계 진입점(O27). 작업자와 같은 이미지이고 sandbox Deployment가 command를 이 파일로 바꾼다.
// 업스트림은 MODEL_RELAY_UPSTREAM 고정이다. env로 바꾸는 길을 두지 않는다(시험은 startModelRelay에 직접 넘긴다).
// 설정 오류는 값 없이 사유 코드만 남기고 종료 코드 1로 끝난다. 자격이 아직 없거나 모양이 틀리면 기동은 하고 /healthz가 503이다
// (ESO가 볼륨을 채우면 재시작 없이 돌아온다).

const log = (fields: Record<string, unknown>) => { process.stdout.write(`${JSON.stringify({ component: 'model-relay', ...fields })}\n`); };

export async function main(env: Record<string, string | undefined> = process.env): Promise<void> {
  let config: RelayConfig;
  let relay: RunningRelay;
  const homes = humanHomes();
  try {
    config = relayConfig(env);
    relay = await startModelRelay(config, { upstream: MODEL_RELAY_UPSTREAM, homes, log, port: PORTS.modelRelay });
  } catch (error) {
    const reason = error instanceof WorkerStartError ? error.code
      : `unexpected:${(error as { code?: unknown }).code ?? (error as Error)?.name ?? 'unknown'}`;
    log({ level: 'error', event: 'relay_start_failed', reason });
    process.exitCode = 1;
    return;
  }
  const ready = await relayCredential(config.credentialDir, homes).ready();
  // 모델 ID는 비밀이 아니고 허용 목록을 운영자가 대조할 수 있게 남긴다. 자격 상태는 있음·없음만이다.
  log({ level: ready ? 'info' : 'warn', event: 'relay_started', lane: config.lane, port: PORTS.modelRelay, models: config.models,
    credential: ready ? 'present' : 'unavailable' });
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log({ level: 'info', event: 'relay_stopping', signal });
    const force = setTimeout(() => process.exit(1), 20_000);
    force.unref();
    relay.close().then(() => process.exit(0), () => process.exit(1));
  };
  // 컨테이너에서 node가 PID 1이면 기본 SIGTERM 동작이 없다. 직접 받아 끝낸다.
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) void main();
