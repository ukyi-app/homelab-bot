// 링크 시험용 X.509 인증서를 시험 안에서 짓는다. openssl이나 npm 패키지 없이 node:crypto의 EC 키와 서명으로 DER을 직접 쓴다.
// 감독 쪽 시험 도우미와 같은 방식(차트의 leaf 꼴: ECDSA P-256, digitalSignature, 용도 하나, URI SAN 하나, 감독만 DNS SAN)을
// 이 저장소에서 따로 짰다. 개인 키는 메모리와 시험이 지우는 임시 폴더에만 둔다.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

export const SERVER_AUTH = '1.3.6.1.5.5.7.3.1';
export const CLIENT_AUTH = '1.3.6.1.5.5.7.3.2';
export const SUPERVISOR_NS = 'olive-control';
export const FRONT_DOOR_NS = 'homelab-bot';
export const SUPERVISOR_DNS = `supervisor.${SUPERVISOR_NS}.svc`;
export const SUPERVISOR_URI = `spiffe://olive.internal/ns/${SUPERVISOR_NS}/supervisor`;
export const FRONT_DOOR_URI = `spiffe://olive.internal/ns/${FRONT_DOOR_NS}/front-door`;

const bytes = (...parts: (Uint8Array | number[])[]) => Buffer.concat(parts.map(p => Buffer.from(p)));
function der(tag: number, body: Uint8Array): Buffer {
  const n = body.length;
  const len = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : n < 0x10000 ? [0x82, n >> 8, n & 0xff] : [0x83, n >> 16, (n >> 8) & 0xff, n & 0xff];
  return bytes([tag, ...len], body);
}
const seq = (...items: Uint8Array[]) => der(0x30, bytes(...items));
const oid = (dotted: string) => {
  const [a, b, ...rest] = dotted.split('.').map(Number);
  const out = [a! * 40 + b!];
  for (const value of rest) {
    const chunk: number[] = [];
    let v = value;
    do { chunk.unshift((v & 0x7f) | (chunk.length ? 0x80 : 0)); v = Math.floor(v / 128); } while (v > 0);
    out.push(...chunk);
  }
  return der(0x06, Uint8Array.from(out));
};
const utf8 = (text: string) => der(0x0c, Buffer.from(text, 'utf8'));
const name = (cn: string) => seq(der(0x31, seq(oid('2.5.4.3'), utf8(cn))));
const octet = (body: Uint8Array) => der(0x04, body);
const bitString = (body: Uint8Array, unused = 0) => der(0x03, bytes([unused], body));
const ext = (id: string, value: Uint8Array, critical = false) => critical ? seq(oid(id), der(0x01, Uint8Array.of(0xff)), octet(value)) : seq(oid(id), octet(value));
function int(raw: Uint8Array): Buffer {
  let body = Buffer.from(raw);
  while (body.length > 1 && body[0] === 0 && (body[1]! & 0x80) === 0) body = body.subarray(1);
  return der(0x02, (body[0]! & 0x80) ? bytes([0], body) : body);
}
// 2050년 전은 UTCTime, 그 뒤는 GeneralizedTime(RFC 5280 4.1.2.5).
function time(at: number): Buffer {
  const iso = new Date(at).toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const year = new Date(at).getUTCFullYear();
  return year < 2050 ? der(0x17, Buffer.from(`${iso.slice(2)}Z`)) : der(0x18, Buffer.from(`${iso}Z`));
}
const pemOf = (label: string, body: Uint8Array) =>
  `-----BEGIN ${label}-----\n${Buffer.from(body).toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END ${label}-----\n`;

export interface Issued {
  readonly pem: string;
  readonly keyPem: string;
  readonly der: Buffer;
  readonly key: KeyObject;
  readonly publicKey: KeyObject;
  readonly subject: string;
  readonly keyId: Buffer;
}
export interface Spec {
  subject: string;
  issuer?: Issued;
  notBefore: number;
  notAfter: number;
  ca?: boolean;
  ekus?: readonly string[];
  uris?: readonly string[];
  dns?: readonly string[];
  ips?: readonly number[][];
  // 이 키 쌍의 공개 키를 넣는다(키와 인증서가 짝이 아닌 경우를 만든다).
  pair?: { publicKey: KeyObject; privateKey: KeyObject };
}

export function issue(spec: Spec): Issued {
  const pair = spec.pair ?? generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = pair.publicKey.export({ type: 'spki', format: 'der' });
  const jwk = pair.publicKey.export({ format: 'jwk' });
  // 주체 키 식별자: 공개 키 점(0x04 || x || y)의 SHA-1(RFC 5280 4.2.1.2 (1)). EC가 아닌 키(문맥 실패 시험의 작은 RSA leaf)는 SPKI의 SHA-1.
  const keyId = jwk.x && jwk.y ? createHash('sha1').update(bytes([4], Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url'))).digest()
    : createHash('sha1').update(spki).digest();
  const serial = randomBytes(16);
  serial[0] = serial[0]! & 0x7f;
  const algorithm = seq(oid('1.2.840.10045.4.3.2'));
  const exts = [ext('2.5.29.19', spec.ca ? seq(der(0x01, Uint8Array.of(0xff))) : seq(), true)];
  if (spec.ca) exts.push(ext('2.5.29.14', octet(keyId)));
  if (spec.issuer) exts.push(ext('2.5.29.35', seq(der(0x80, spec.issuer.keyId))));
  exts.push(ext('2.5.29.15', spec.ca ? bitString(Uint8Array.of(0x06), 1) : bitString(Uint8Array.of(0x80), 7), true));
  if (spec.ekus) exts.push(ext('2.5.29.37', seq(...spec.ekus.map(oid))));
  const sans = [...(spec.dns ?? []).map(d => der(0x82, Buffer.from(d))), ...(spec.uris ?? []).map(u => der(0x86, Buffer.from(u))),
    ...(spec.ips ?? []).map(ip => der(0x87, Uint8Array.from(ip)))];
  if (sans.length) exts.push(ext('2.5.29.17', seq(...sans)));
  const tbs = seq(der(0xa0, int(Uint8Array.of(2))), int(serial), algorithm, name(spec.issuer?.subject ?? spec.subject),
    seq(time(spec.notBefore), time(spec.notAfter)), name(spec.subject), spki, der(0xa3, seq(...exts)));
  const signature = sign('sha256', tbs, spec.issuer?.key ?? pair.privateKey);
  const body = seq(tbs, algorithm, bitString(signature));
  return { pem: pemOf('CERTIFICATE', body), keyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), der: body,
    key: pair.privateKey, publicKey: pair.publicKey, subject: spec.subject, keyId };
}

const HOUR = 3_600_000;
export interface Pki {
  ca: Issued;
  supervisor(over?: Partial<Spec>): Issued;
  frontDoor(over?: Partial<Spec>): Issued;
}
// 발급 기관 하나와 그 아래 감독·현관 leaf. from은 기간의 시작을 더 과거로 당길 때 쓴다(공유 표본의 시각에도 기간 안이게).
export function makePki(subject = 'olive-test-ca', from = Date.now() - HOUR): Pki {
  const window = { notBefore: from, notAfter: Date.now() + 12 * HOUR };
  const ca = issue({ subject, ca: true, notBefore: from - HOUR, notAfter: Date.now() + 24 * HOUR });
  return {
    ca,
    supervisor: (over = {}) => issue({ subject: 'supervisor', issuer: ca, ...window, ekus: [SERVER_AUTH], uris: [SUPERVISOR_URI], dns: [SUPERVISOR_DNS], ...over }),
    frontDoor: (over = {}) => issue({ subject: 'front-door', issuer: ca, ...window, ekus: [CLIENT_AUTH], uris: [FRONT_DOOR_URI], ...over }),
  };
}
