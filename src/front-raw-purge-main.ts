// 봇 밖 원문 정리 작업의 진입점(CronJob command). 할 일과 종료 코드는 front-raw-purge.ts에 있다.
import { runFrontRawPurge } from './front-raw-purge.js';

process.exitCode = await runFrontRawPurge(process.env);
