// 현관 → 감독 v2 연결(olive 링크)의 설정. 켜졌는지는 olive-switch.ts의 oliveLinkSwitch 하나가 정한다.
// 꺼져 있으면 OLIVE_LINK 밖의 값은 읽지 않고(없어도 된다), 키·인증서 파일도 열지 않는다.
import { createPrivateKey, createPublicKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { posix } from 'node:path';
import { ConfigError } from './config.js';
import { REVISION } from './olive-control-schema.js';
import { LABEL, prepareFrontDoorMaterial } from './olive-tls.js';
import type { TlsMaterial } from './olive-tls.js';
import { oliveLinkSwitch } from './olive-switch.js';

export { OLIVE_LINK_ENVIRONMENT, OLIVE_LINK_SWITCH_KEYS, oliveLinkSwitch } from './olive-switch.js';
// 켰을 때만 읽는 값. 파일 경로는 절대 경로만 받는다.
export const OLIVE_LINK_VALUE_KEYS = Object.freeze(['OLIVE_LINK_SUPERVISOR_HOST', 'OLIVE_LINK_SUPERVISOR_PORT',
  'OLIVE_LINK_SUPERVISOR_NAMESPACE', 'OLIVE_LINK_SUPERVISOR_DNS_NAME', 'OLIVE_LINK_FRONT_DOOR_NAMESPACE',
  'OLIVE_LINK_POLICY_REVISION'] as const);
export const OLIVE_LINK_FILE_KEYS = Object.freeze(['OLIVE_LINK_TLS_TRUST_FILE', 'OLIVE_LINK_TLS_CERT_FILE', 'OLIVE_LINK_TLS_KEY_FILE',
  'OLIVE_LINK_SIGNING_KEY_FILE', 'OLIVE_LINK_SUPERVISOR_KEY_FILE'] as const);
type FileKey = (typeof OLIVE_LINK_FILE_KEYS)[number];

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

export interface OliveLinkMaterial {
  tls: TlsMaterial;
  // 현관이 v2 봉투에 서명하는 키(D-200, Ed25519).
  signingKey: KeyObject;
  // 현관이 믿는 감독의 v2 서명 공개 키(Ed25519). 이 키 하나만 믿는다.
  supervisorKey: KeyObject;
}

// 켜졌을 때 기동 전에 한 번 읽는다. 읽지 못하거나 꼴이 틀리면 ConfigError로 기동을 거절한다(빈 키로 뜨지 않는다).
export function loadOliveLinkMaterial(settings: OliveLinkSettings, readFile: (path: string) => string, now: number): OliveLinkMaterial {
  const problems: string[] = [];
  const text = (key: FileKey): string => {
    try { return readFile(settings.files[key]); } catch { problems.push(`${key}(unreadable)`); return ''; }
  };
  const trustBundlePem = text('OLIVE_LINK_TLS_TRUST_FILE');
  const certificatePem = text('OLIVE_LINK_TLS_CERT_FILE');
  const privateKeyPem = text('OLIVE_LINK_TLS_KEY_FILE');
  const signingPem = text('OLIVE_LINK_SIGNING_KEY_FILE');
  const supervisorPem = text('OLIVE_LINK_SUPERVISOR_KEY_FILE');
  if (problems.length) throw new ConfigError(problems);
  let signingKey: KeyObject | undefined;
  try {
    const key = createPrivateKey(signingPem);
    if (key.asymmetricKeyType === 'ed25519') signingKey = key;
  } catch { /* 아래에서 문제로 남긴다 */ }
  if (!signingKey) problems.push('OLIVE_LINK_SIGNING_KEY_FILE(invalid)');
  let supervisorKey: KeyObject | undefined;
  try {
    const key = createPublicKey(supervisorPem);
    if (key.type === 'public' && key.asymmetricKeyType === 'ed25519') supervisorKey = key;
  } catch { /* 아래에서 문제로 남긴다 */ }
  if (!supervisorKey) problems.push('OLIVE_LINK_SUPERVISOR_KEY_FILE(invalid)');
  // 감독 키 자리에 자기 키를 넣으면 되돌아온 자기 봉투를 믿게 된다.
  if (signingKey && supervisorKey && createPublicKey(signingKey).export({ type: 'spki', format: 'der' })
    .equals(supervisorKey.export({ type: 'spki', format: 'der' }))) problems.push('OLIVE_LINK_SUPERVISOR_KEY_FILE(own_key)');
  const prepared = prepareFrontDoorMaterial({ trustBundlePem, certificatePem, privateKeyPem }, settings.frontDoorNamespace, now);
  if (!prepared.ok) problems.push(`OLIVE_LINK_TLS(${prepared.reason})`);
  if (problems.length || !prepared.ok || !signingKey || !supervisorKey) throw new ConfigError(problems.length ? problems : ['OLIVE_LINK(unknown)']);
  return { tls: prepared.material, signingKey, supervisorKey };
}
