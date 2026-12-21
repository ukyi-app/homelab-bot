// 현관 → 감독 v2 연결(olive 링크)의 설정. 켜졌는지는 olive-switch.ts의 oliveLinkSwitch 하나가 정한다.
// 꺼져 있으면 OLIVE_LINK 밖의 값은 읽지 않고(없어도 된다), 키·인증서 파일도 열지 않는다.
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { readlinkSync } from 'node:fs';
import { posix } from 'node:path';
import { ConfigError } from './config.js';
import { REVISION } from './olive-control-schema.js';
import { LABEL, prepareFrontDoorMaterial } from './olive-tls.js';
import type { TlsMaterial } from './olive-tls.js';
import { oliveLinkSwitch } from './olive-switch.js';

export { OLIVE_LINK_ENVIRONMENTS, OLIVE_LINK_SWITCH_KEYS, oliveLinkSwitch } from './olive-switch.js';
// 켰을 때만 읽는 값. 파일 경로는 절대 경로만 받는다.
export const OLIVE_LINK_VALUE_KEYS = Object.freeze(['OLIVE_LINK_SUPERVISOR_HOST', 'OLIVE_LINK_SUPERVISOR_PORT',
  'OLIVE_LINK_SUPERVISOR_NAMESPACE', 'OLIVE_LINK_SUPERVISOR_DNS_NAME', 'OLIVE_LINK_FRONT_DOOR_NAMESPACE',
  'OLIVE_LINK_POLICY_REVISION'] as const);
export const OLIVE_LINK_FILE_KEYS = Object.freeze(['OLIVE_LINK_TLS_TRUST_FILE', 'OLIVE_LINK_TLS_CERT_FILE', 'OLIVE_LINK_TLS_KEY_FILE',
  'OLIVE_LINK_SIGNING_KEY_FILE', 'OLIVE_LINK_SUPERVISOR_KEY_FILE'] as const);
export type OliveLinkFileKey = (typeof OLIVE_LINK_FILE_KEYS)[number];
type FileKey = OliveLinkFileKey;

export interface OliveLinkSettings {
  // 연결할 주소(이름이나 IP). 감독 인증서는 이 값이 아니라 supervisorDnsName으로 본다.
  supervisorHost: string;
  supervisorPort: number;
  supervisorNamespace: string;
  supervisorDnsName: string;
  frontDoorNamespace: string;
  // 인사에 싣는 정책 판(D-108). 감독의 값과 글자까지 같아야 agreed다.
  policyRevision: string;
  files: Record<FileKey, string>;
}

type Env = Readonly<Record<string, string | undefined>>;

// DNS 이름: 소문자 라벨을 점으로 이은 것(253자 이하). 감독 Service 이름(supervisor.<ns>.svc 꼴)을 받는다.
const DNS_NAME = /^(?=.{1,253}$)[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?)*$/;
const PORT = /^[1-9][0-9]{0,4}$/;

// 켜졌을 때만 값을 읽는다. 문제는 problems에 키 이름과 사유로만 남긴다(값은 남기지 않는다).
export function oliveLinkConfig(env: Env, problems: string[]): OliveLinkSettings | null {
  const decided = oliveLinkSwitch(env);
  problems.push(...decided.problems);
  if (!decided.on) return null;
  const before = problems.length;
  const read = (key: string, valid: (value: string) => boolean): string => {
    const value = env[key];
    if (value === undefined || value === '') { problems.push(`${key}(missing)`); return ''; }
    if (!valid(value)) { problems.push(`${key}(invalid)`); return ''; }
    return value;
  };
  const supervisorHost = read('OLIVE_LINK_SUPERVISOR_HOST', value => DNS_NAME.test(value) || /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/.test(value));
  const port = read('OLIVE_LINK_SUPERVISOR_PORT', value => PORT.test(value) && Number(value) <= 65_535);
  const supervisorNamespace = read('OLIVE_LINK_SUPERVISOR_NAMESPACE', value => LABEL.test(value));
  const supervisorDnsName = read('OLIVE_LINK_SUPERVISOR_DNS_NAME', value => DNS_NAME.test(value));
  const frontDoorNamespace = read('OLIVE_LINK_FRONT_DOOR_NAMESPACE', value => LABEL.test(value));
  const policyRevision = read('OLIVE_LINK_POLICY_REVISION', value => REVISION.test(value));
  const files = Object.fromEntries(OLIVE_LINK_FILE_KEYS.map(key =>
    [key, read(key, value => posix.isAbsolute(value) && posix.normalize(value) === value)])) as Record<FileKey, string>;
  if (problems.length > before) return null;
  return { supervisorHost, supervisorPort: Number(port), supervisorNamespace, supervisorDnsName, frontDoorNamespace, policyRevision, files };
}

// 파일마다 읽은 글의 SHA-256(hex). 다시 읽을 때 바뀌었는지만 본다(값은 기록하지 않는다).
export type MaterialStamp = Readonly<Record<FileKey, string>>;

export interface OliveLinkMaterial {
  tls: TlsMaterial;
  // 현관이 v2 봉투에 서명하는 키(D-200, Ed25519).
  signingKey: KeyObject;
  // 현관이 믿는 감독의 v2 서명 공개 키(Ed25519). 이 키 하나만 믿는다.
  supervisorKey: KeyObject;
  // 이 재료를 만든 다섯 파일의 지문.
  stamp: MaterialStamp;
}

// unchanged: 다섯 파일이 current와 바이트까지 같아 판정하지 않았다. changed: 지문이 다른 파일 키(정의 차례).
export type MaterialVerdict =
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'ok'; readonly material: OliveLinkMaterial; readonly changed: readonly FileKey[] }
  | { readonly kind: 'rejected'; readonly problems: readonly string[] };

// 감독 공개 키 파일은 공개 키 PEM 한 블록만 받는다(감독 frontdoor/keys.ts와 같은 규칙). 함정: createPublicKey는 개인 키 PEM에서도
// 공개 키를 꺼내고 여러 블록이면 첫 블록만 읽으므로, 꼴을 따로 보지 않으면 공개 자리에 둔 개인 키가 조용히 통과한다.
// 꼴은 앞뒤 공백을 뗀 글에 건다(Helm 블록 끝의 빈 줄은 받는다).
const PUBLIC_KEY_PEM = /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----$/;

// 마운트 폴더의 ..data 링크가 가리키는 세대 폴더 이름. kubelet은 Secret·ConfigMap을 갱신할 때 새 세대 폴더를 만들고 이 링크를 원자 교체한다.
// 링크가 없으면(ENOENT: 일반 폴더·시험, EINVAL: ..data가 링크가 아님) null이다. 그 밖의 조회 실패(EIO·EPERM 등)는 던진다:
// null로 삼키면 앞뒤 조회가 같은 null이 되어, 읽는 사이 세대가 바뀐 파일들을 한 벌로 받는다.
export type DataLink = (dir: string) => string | null;
export const dataLinkOf = (readlink: (path: string) => string): DataLink => dir => {
  try { return readlink(posix.join(dir, '..data')); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'EINVAL') return null;
    throw error;
  }
};
export const readDataLink: DataLink = dataLinkOf(path => readlinkSync(path));
const GENERATION_CHANGED = '(generation_changed)';
const GENERATION_UNREADABLE = '(generation_unreadable)';
const LOOKUP_FAILED = Symbol('lookup_failed');

// 켜졌을 때 기동 전에 한 번 읽는다. 읽지 못하거나 꼴이 틀리면 ConfigError로 기동을 거절한다(빈 키로 뜨지 않는다).
// 읽는 사이 마운트의 세대가 바뀌었을 뿐이면 다시 읽는다(세 번까지): 갱신 한 번은 다음 읽기에서 한 세대로 맞는다.
export function loadOliveLinkMaterial(settings: OliveLinkSettings, readFile: (path: string) => string, now: number,
  dataLink: DataLink = readDataLink): OliveLinkMaterial {
  let verdict = readOliveLinkMaterial(settings, readFile, () => now, undefined, dataLink);
  for (let retry = 0; retry < 2 && verdict.kind === 'rejected' && verdict.problems.every(p => p.endsWith(GENERATION_CHANGED)); retry++) {
    verdict = readOliveLinkMaterial(settings, readFile, () => now, undefined, dataLink);
  }
  if (verdict.kind === 'rejected') throw new ConfigError([...verdict.problems]);
  if (verdict.kind !== 'ok') throw new ConfigError(['OLIVE_LINK(unknown)']);
  return verdict.material;
}

// 기동과 링크의 다시 읽기가 함께 쓰는 판정. 던지지 않는다. 다섯 파일을 모두 읽은 뒤 판정하므로 결과는 다섯이 한 벌로 맞을 때만 ok다.
// 차례(감독 다시 읽기와 같음): 읽기 → 바이트 비교(current가 있을 때) → 세대 대조 → 시계 → 판정. 같은 바이트면 시계도 읽지 않는다.
// 함정: 거절된 지문을 기억해 건너뛰지 않는다. 시계가 흐르면 같은 바이트의 판정이 바뀐다(certificate_not_valid_now → 유효).
export function readOliveLinkMaterial(settings: OliveLinkSettings, readFile: (path: string) => string, clock: () => number,
  current?: MaterialStamp, dataLink: DataLink = readDataLink): MaterialVerdict {
  const problems: string[] = [];
  const texts = {} as Record<FileKey, string>;
  // 한 마운트(같은 Secret이나 ConfigMap)의 파일은 한 ..data 세대에서 읽은 것만 받는다. 읽는 사이 kubelet이 세대를 바꾸면 옛 신뢰 묶음과
  // 새 감독 키처럼 발행된 적 없는 조합이 판정을 통과할 수 있다. 세대 폴더 이름은 갱신마다 새로 생겨 되돌아오지 않으므로 앞뒤 대조로 충분하다.
  const dirOf = (key: FileKey) => posix.dirname(settings.files[key]);
  const dirs = [...new Set(OLIVE_LINK_FILE_KEYS.map(dirOf))];
  const lookup = (dir: string) => { try { return dataLink(dir); } catch { return LOOKUP_FAILED; } };
  const before = dirs.map(lookup);
  for (const key of OLIVE_LINK_FILE_KEYS) {
    try { texts[key] = readFile(settings.files[key]); } catch { problems.push(`${key}(unreadable)`); texts[key] = ''; }
  }
  const after = dirs.map(lookup);
  // 앞뒤 어느 한쪽이라도 세대를 확인하지 못한 폴더는 바뀌었는지 모르므로 받지 않는다(바뀐 것과 따로 사유를 남긴다).
  const unknown = new Set(dirs.filter((dir, i) => before[i] === LOOKUP_FAILED || after[i] === LOOKUP_FAILED));
  const moved = new Set(dirs.filter((dir, i) => !unknown.has(dir) && after[i] !== before[i]));
  if (problems.length) return { kind: 'rejected', problems };
  const stamp = Object.fromEntries(OLIVE_LINK_FILE_KEYS.map(key => [key, createHash('sha256').update(texts[key], 'utf8').digest('hex')])) as MaterialStamp;
  const changed = OLIVE_LINK_FILE_KEYS.filter(key => current?.[key] !== stamp[key]);
  if (current && changed.length === 0) return { kind: 'unchanged' };
  // 세대가 바뀌었거나 확인하지 못한 마운트가 있으면 후보를 버린다. 바뀐 것은 다음 주기에 한 세대로 읽힌다.
  if (moved.size || unknown.size) {
    return { kind: 'rejected', problems: OLIVE_LINK_FILE_KEYS.filter(key => moved.has(dirOf(key)) || unknown.has(dirOf(key)))
      .map(key => key + (unknown.has(dirOf(key)) ? GENERATION_UNREADABLE : GENERATION_CHANGED)) };
  }
  const now = clock();
  if (!Number.isFinite(now)) return { kind: 'rejected', problems: ['OLIVE_LINK(clock_failed)'] };
  const trustBundlePem = texts.OLIVE_LINK_TLS_TRUST_FILE;
  const certificatePem = texts.OLIVE_LINK_TLS_CERT_FILE;
  const privateKeyPem = texts.OLIVE_LINK_TLS_KEY_FILE;
  const signingPem = texts.OLIVE_LINK_SIGNING_KEY_FILE;
  const supervisorPem = texts.OLIVE_LINK_SUPERVISOR_KEY_FILE;
  let signingKey: KeyObject | undefined;
  try {
    const key = createPrivateKey(signingPem);
    if (key.asymmetricKeyType === 'ed25519') signingKey = key;
  } catch { /* 아래에서 문제로 남긴다 */ }
  if (!signingKey) problems.push('OLIVE_LINK_SIGNING_KEY_FILE(invalid)');
  let supervisorKey: KeyObject | undefined;
  const publicPem = PUBLIC_KEY_PEM.test(supervisorPem.trim());
  if (publicPem) {
    try {
      const key = createPublicKey(supervisorPem);
      if (key.type === 'public' && key.asymmetricKeyType === 'ed25519') supervisorKey = key;
    } catch { /* 아래에서 문제로 남긴다 */ }
  }
  if (!publicPem) problems.push('OLIVE_LINK_SUPERVISOR_KEY_FILE(not_public)');
  else if (!supervisorKey) problems.push('OLIVE_LINK_SUPERVISOR_KEY_FILE(invalid)');
  // 감독 키 자리에 자기 키를 넣으면 되돌아온 자기 봉투를 믿게 된다.
  if (signingKey && supervisorKey && createPublicKey(signingKey).export({ type: 'spki', format: 'der' })
    .equals(supervisorKey.export({ type: 'spki', format: 'der' }))) problems.push('OLIVE_LINK_SUPERVISOR_KEY_FILE(own_key)');
  const prepared = prepareFrontDoorMaterial({ trustBundlePem, certificatePem, privateKeyPem }, settings.frontDoorNamespace, now);
  if (!prepared.ok) problems.push(`OLIVE_LINK_TLS(${prepared.reason})`);
  if (problems.length || !prepared.ok || !signingKey || !supervisorKey) return { kind: 'rejected', problems: problems.length ? problems : ['OLIVE_LINK(unknown)'] };
  return { kind: 'ok', material: { tls: prepared.material, signingKey, supervisorKey, stamp }, changed };
}
