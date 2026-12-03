// 현관 원문 보관소의 두 폴더 설정. 기동 설정(config.ts)이 링크를 켰을 때만 부르고, 조립·정리 타이머는 접수대(front-olive-desk.ts)가 한다.
// 규칙: olive 링크 스위치(oliveLinkSwitch)가 켜졌을 때만 읽는다. 꺼져 있으면 아래 키를 읽지도 않는다.
// 켜졌는데 둘 다 없으면 보관소를 만들지 않는다(폴더를 붙이기 전의 시험 환경). 하나만 있거나 틀리면 기동을 거절한다.
import { posix } from 'node:path';
import { oliveLinkSwitch } from './olive-switch.js';

export const FRONT_RAW_KEYS = Object.freeze(['FRONT_RAW_DIR', 'FRONT_RAW_COPY_DIR'] as const);
export interface FrontRawSettings { dir: string; copyDir: string }
type Env = Readonly<Record<string, string | undefined>>;

const absolute = (value: string) => posix.isAbsolute(value) && posix.normalize(value) === value && value !== '/' && !value.endsWith('/');

// 두 경로의 문제. 사본이 주 폴더와 같은 곳이거나 한쪽이 다른 쪽 안이면 사본의 뜻이 없고 정리가 서로의 파일을 본다.
// 보관소 생성자도 같은 판정을 쓴다.
export function frontRawPathProblem(dir: string, copyDir: string): 'invalid_dir' | 'invalid_copy_dir' | 'same' | 'overlaps' | null {
  if (!absolute(dir)) return 'invalid_dir';
  if (!absolute(copyDir)) return 'invalid_copy_dir';
  if (dir === copyDir) return 'same';
  if (dir.startsWith(`${copyDir}/`) || copyDir.startsWith(`${dir}/`)) return 'overlaps';
  return null;
}

// 문제는 키 이름과 사유로만 남긴다(값은 남기지 않는다). 스위치 자체의 문제는 oliveLinkConfig가 남긴다.
export function frontRawConfig(env: Env, problems: string[]): FrontRawSettings | null {
  if (!oliveLinkSwitch(env).on) return null;
  const dir = env.FRONT_RAW_DIR;
  const copyDir = env.FRONT_RAW_COPY_DIR;
  if (dir === undefined && copyDir === undefined) return null;
  if (!dir) { problems.push('FRONT_RAW_DIR(missing)'); return null; }
  if (!copyDir) { problems.push('FRONT_RAW_COPY_DIR(missing)'); return null; }
  return checkedPaths(dir, copyDir, problems);
}

// 봇 밖 정리 작업(front-raw-purge.ts)의 설정. 링크 스위치를 보지 않는다: 정리 작업은 봇이 보관소를 만들지 않을 때(링크 꺼짐 포함)도
// 남은 원문을 지워야 한다. 두 키 모두 필수이고 경로 판정은 봇과 같다. 스위치를 보려고 olive-link-config.ts를 가져오지 않는다
// (그 모듈은 게시 서버 설정 전체를 끌어온다).
export function frontRawPurgeConfig(env: Env, problems: string[]): FrontRawSettings | null {
  const dir = env.FRONT_RAW_DIR;
  const copyDir = env.FRONT_RAW_COPY_DIR;
  if (!dir) problems.push('FRONT_RAW_DIR(missing)');
  if (!copyDir) problems.push('FRONT_RAW_COPY_DIR(missing)');
  if (!dir || !copyDir) return null;
  return checkedPaths(dir, copyDir, problems);
}

function checkedPaths(dir: string, copyDir: string, problems: string[]): FrontRawSettings | null {
  const problem = frontRawPathProblem(dir, copyDir);
  if (problem === 'invalid_dir') problems.push('FRONT_RAW_DIR(invalid)');
  else if (problem === 'invalid_copy_dir') problems.push('FRONT_RAW_COPY_DIR(invalid)');
  else if (problem === 'same') problems.push('FRONT_RAW_COPY_DIR(same_as_FRONT_RAW_DIR)');
  else if (problem === 'overlaps') problems.push('FRONT_RAW_COPY_DIR(overlaps_FRONT_RAW_DIR)');
  return problem ? null : { dir, copyDir };
}
