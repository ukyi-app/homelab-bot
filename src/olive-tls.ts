// 현관 ↔ 감독 상호 TLS의 신원 판정. 입출력·시계를 쓰지 않는 순수 함수이고 node:tls를 가져오지 않는다(연결은 olive-link.ts 하나).
// 감독 쪽 판정(올리브 저장소 transport/tls-policy.ts)과 같은 규칙을 이 저장소에서 따로 짰다. 두 구현이 같은 오해를 나누지 않게
// 감독 코드를 가져오지 않는다.
// TLS 라이브러리가 핸드셰이크에서 스스로 막는 것: 다른 발급 기관, 만료, 상대 인증서 없음.
// 스스로 막지 않는 것(이 파일이 막는다): 확장 용도가 정확히 하나가 아님, URI SAN의 수와 꼴, 감독 URI·DNS 이름의 정확한 값.
import { X509Certificate, createPrivateKey, createPublicKey } from 'node:crypto';

export const EKU_SERVER_AUTH = '1.3.6.1.5.5.7.3.1';
export const EKU_CLIENT_AUTH = '1.3.6.1.5.5.7.3.2';

// 차트가 내는 신원 꼴:
//   spiffe://olive.internal/ns/<네임스페이스>/supervisor
//   spiffe://olive.internal/ns/<네임스페이스>/front-door (현관. 클라이언트 인증 용도, DNS 이름 없음)
//   spiffe://olive.internal/ns/<네임스페이스>/executor/<대상 id>
// 함정: executor/front-door는 대상 id가 front-door인 실행기 신원이다. 현관 신원은 네임스페이스 바로 아래의 front-door 하나뿐이다.
export const LABEL = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const LABEL_SOURCE = '[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?';
const IDENTITY_URI = new RegExp(`^spiffe://olive\\.internal/ns/(${LABEL_SOURCE})/(?:(supervisor)|(front-door)|executor/(${LABEL_SOURCE}))$`);

export type OliveIdentity =
  | { readonly kind: 'supervisor'; readonly namespace: string; readonly uri: string }
  | { readonly kind: 'front_door'; readonly namespace: string; readonly uri: string }
  | { readonly kind: 'executor'; readonly namespace: string; readonly target: string; readonly uri: string };

export const supervisorUri = (namespace: string) => `spiffe://olive.internal/ns/${namespace}/supervisor`;
export const frontDoorUri = (namespace: string) => `spiffe://olive.internal/ns/${namespace}/front-door`;

export function parseIdentityUri(uri: string): OliveIdentity | undefined {
  const match = IDENTITY_URI.exec(uri);
  if (!match) return undefined;
  const [, namespace, supervisor, frontDoor, target] = match;
  if (supervisor) return { kind: 'supervisor', namespace: namespace!, uri };
  if (frontDoor) return { kind: 'front_door', namespace: namespace!, uri };
  return { kind: 'executor', namespace: namespace!, target: target!, uri };
}

// ---- DER에서 읽는 사실 ----
// SAN을 X509Certificate.subjectAltName 글에서 쪼개지 않는다: 그 글은 이스케이프 규칙에 기대는 표시용이다. 칸의 종류와 수를 그대로 센다.
export interface CertificateFacts {
  readonly notBefore: number;
  readonly notAfter: number;
  // 확장 용도 칸이 없으면 null.
  readonly extKeyUsages: readonly string[] | null;
  readonly isCa: boolean;
  readonly dnsNames: readonly string[];
  readonly uris: readonly string[];
  // DNS·URI가 아닌 SAN 칸(IP, 이메일 등)의 수.
  readonly otherSans: number;
}

interface Tlv { readonly tag: number; readonly body: number; readonly end: number }

function readTlv(b: Uint8Array, at: number, limit: number): Tlv | undefined {
  if (at + 2 > limit) return undefined;
  const tag = b[at]!;
  if ((tag & 0x1f) === 0x1f) return undefined;
  let len = b[at + 1]!;
  let body = at + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 3 || body + n > limit) return undefined;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + b[body + i]!;
    body += n;
  }
  const end = body + len;
  return end <= limit ? { tag, body, end } : undefined;
}

function children(b: Uint8Array, parent: Tlv): Tlv[] | undefined {
  const out: Tlv[] = [];
  for (let at = parent.body; at < parent.end;) {
    const t = readTlv(b, at, parent.end);
    if (!t) return undefined;
    out.push(t);
    at = t.end;
  }
  return out;
}

function ascii(b: Uint8Array, t: Tlv): string | undefined {
  let s = '';
  for (let i = t.body; i < t.end; i++) {
    const c = b[i]!;
    if (c < 0x20 || c > 0x7e) return undefined;
    s += String.fromCharCode(c);
  }
  return s;
}

function oidText(b: Uint8Array, t: Tlv): string | undefined {
  if (t.tag !== 0x06 || t.end === t.body) return undefined;
  if ((b[t.end - 1]! & 0x80) !== 0) return undefined;
  const parts: number[] = [];
  let v = 0;
  for (let i = t.body; i < t.end; i++) {
    v = v * 128 + (b[i]! & 0x7f);
    if ((b[i]! & 0x80) === 0) { parts.push(v); v = 0; }
  }
  const first = parts[0]!;
  const head = first < 40 ? [0, first] : first < 80 ? [1, first - 40] : [2, first - 80];
  return [...head, ...parts.slice(1)].join('.');
}

function timeOf(b: Uint8Array, t: Tlv): number | undefined {
  const s = ascii(b, t);
  if (s === undefined) return undefined;
  let m: RegExpExecArray | null;
  let year: number;
  if (t.tag === 0x17 && (m = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s))) {
    const yy = Number(m[1]);
    year = yy >= 50 ? 1900 + yy : 2000 + yy;
  } else if (t.tag === 0x18 && (m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s))) {
    year = Number(m[1]);
  } else return undefined;
  const [mo, d, h, mi, se] = [m[2], m[3], m[4], m[5], m[6]].map(Number) as [number, number, number, number, number];
  const at = Date.UTC(year, mo - 1, d, h, mi, se);
  const back = new Date(at);
  return back.getUTCMonth() === mo - 1 && back.getUTCDate() === d ? at : undefined;
}

const OID_BASIC_CONSTRAINTS = '2.5.29.19';
const OID_EXT_KEY_USAGE = '2.5.29.37';
const OID_SUBJECT_ALT_NAME = '2.5.29.17';

export function readCertificateFacts(der: Uint8Array): CertificateFacts | undefined {
  const cert = readTlv(der, 0, der.length);
  if (!cert || cert.tag !== 0x30 || cert.end !== der.length) return undefined;
  const tbs = children(der, cert)?.[0];
  if (!tbs || tbs.tag !== 0x30) return undefined;
  const fields = children(der, tbs);
  if (!fields) return undefined;
  const offset = fields[0]?.tag === 0xa0 ? 1 : 0;
  const validity = fields[offset + 3];
  if (!validity || validity.tag !== 0x30) return undefined;
  const times = children(der, validity);
  if (!times || times.length !== 2) return undefined;
  const notBefore = timeOf(der, times[0]!);
  const notAfter = timeOf(der, times[1]!);
  if (notBefore === undefined || notAfter === undefined) return undefined;
  let extKeyUsages: string[] | null = null;
  let isCa = false;
  const dnsNames: string[] = [];
  const uris: string[] = [];
  let otherSans = 0;
  const seen = new Set<string>();
  const wrapper = fields.slice(offset + 6).find(f => f.tag === 0xa3);
  const list = wrapper ? children(der, wrapper) : [];
  if (!list || (wrapper && list.length !== 1)) return undefined;
  for (const ext of list[0] ? children(der, list[0]) ?? [undefined] : []) {
    if (!ext) return undefined;
    const parts = children(der, ext);
    if (!parts || parts.length < 2) return undefined;
    const id = oidText(der, parts[0]!);
    const value = parts[parts.length - 1]!;
    if (!id || value.tag !== 0x04) return undefined;
    // 같은 확장은 한 번만 온다(RFC 5280 4.2). 둘이면 어느 쪽을 믿을지 정할 수 없다.
    if (seen.has(id)) return undefined;
    seen.add(id);
    const inner = readTlv(der, value.body, value.end);
    if (!inner || inner.end !== value.end) return undefined;
    if (id === OID_EXT_KEY_USAGE) {
      const items = inner.tag === 0x30 ? children(der, inner) : undefined;
      if (!items) return undefined;
      extKeyUsages = [];
      for (const item of items) {
        const text = oidText(der, item);
        if (!text) return undefined;
        extKeyUsages.push(text);
      }
    } else if (id === OID_BASIC_CONSTRAINTS) {
      const items = inner.tag === 0x30 ? children(der, inner) : undefined;
      if (!items) return undefined;
      const first = items[0];
      isCa = first?.tag === 0x01 && first.end - first.body === 1 && der[first.body] !== 0;
    } else if (id === OID_SUBJECT_ALT_NAME) {
      const names = inner.tag === 0x30 ? children(der, inner) : undefined;
      if (!names) return undefined;
      for (const name of names) {
        if (name.tag === 0x82 || name.tag === 0x86) {
          const text = ascii(der, name);
          if (text === undefined) return undefined;
          (name.tag === 0x82 ? dnsNames : uris).push(text);
        } else otherSans++;
      }
    }
  }
  return { notBefore, notAfter, extKeyUsages, isCa, dnsNames, uris, otherSans };
}

// ---- 신뢰 기준 ----
const PEM_CERT = /-----BEGIN CERTIFICATE-----\r?\n([A-Za-z0-9+/=\r\n]+)-----END CERTIFICATE-----/g;

// PEM 글을 인증서 블록으로 나눈다. 블록 밖에 공백이 아닌 글자가 있으면 손상으로 본다(잘린 파일, 섞인 키).
function pemCertificates(text: string): string[] | undefined {
  const blocks: string[] = [];
  let rest = text;
  for (const match of text.matchAll(PEM_CERT)) {
    blocks.push(match[0]);
    rest = rest.replace(match[0], '');
  }
  return rest.trim() === '' ? blocks : undefined;
}

// cert 원문은 판정한 블록이 아니라 원문 그대로 TLS 문맥에 간다(olive-link.ts). OpenSSL은 줄 처음의 시작 표지만 블록으로 보고 다른 줄은
// 건너뛰며, Node는 leaf 뒤에서 시작 표지를 더 찾지 못하면 체인이 끝난 것으로 보고 예외 없이 문맥을 만든다. 그래서 시작 표지를 들여쓴
// 후속 블록은 pemCertificates가 블록으로 읽어도 문맥에서는 빠진다. 끝 표지와 같은 줄에 이어 붙은 블록은 OpenSSL이 bad end line으로
// 거절하지만 같은 규칙으로 판정에서 먼저 거절한다. 표지마다 홀로 한 줄을 차지해야 받는다.
// 신뢰 묶음은 판정한 인증서를 다시 PEM으로 넘기고, 키는 판정(createPrivateKey)과 문맥이 같은 OpenSSL 읽기를 쓰므로 이 검사가 필요 없다.
function markersOnOwnLines(text: string): boolean {
  return text.split('\n').map(line => line.endsWith('\r') ? line.slice(0, -1) : line).every(line =>
    line === '-----BEGIN CERTIFICATE-----' || line === '-----END CERTIFICATE-----' || (!line.includes('-----BEGIN') && !line.includes('-----END')));
}

// leaf가 신뢰 묶음의 발급 기관 하나에게 직접 서명받았는가. 차트의 발급 기관은 leaf에 바로 서명한다(중간 기관 없음).
export function issuedByTrust(leafDer: Uint8Array, trust: readonly X509Certificate[]): boolean {
  let leaf: X509Certificate;
  try { leaf = new X509Certificate(leafDer); } catch { return false; }
  return trust.some(ca => {
    try { return leaf.checkIssued(ca) && leaf.verify(ca.publicKey); } catch { return false; }
  });
}

// ---- 감독 인증서 판정 ----
export const PEER_REJECT_REASONS = ['chain_unverified', 'certificate_unreadable', 'not_yet_valid', 'expired', 'certificate_is_ca',
  'usage_mismatch', 'uri_san_count', 'uri_san_malformed', 'identity_mismatch', 'dns_san_mismatch', 'unexpected_san'] as const;
export type PeerRejectReason = (typeof PEER_REJECT_REASONS)[number];

export interface SupervisorExpectation {
  // 감독 인증서의 정확한 URI SAN(감독 네임스페이스에서 만든다).
  readonly uri: string;
  // 감독 인증서의 DNS SAN. 정확히 이 이름 하나여야 한다. 연결 주소가 IP여도 이 이름으로 본다.
  readonly dnsName: string;
}
export type PeerCheck = { readonly ok: true; readonly notAfter: number } | { readonly ok: false; readonly reason: PeerRejectReason };

// libraryAuthorized: TLS 라이브러리의 체인 판정(socket.authorized). 그것만 믿지 않고 직접 서명도 다시 본다.
export function checkSupervisor(libraryAuthorized: boolean, leafDer: Uint8Array | undefined, trust: readonly X509Certificate[],
  expect: SupervisorExpectation, now: number): PeerCheck {
  const reject = (reason: PeerRejectReason): PeerCheck => ({ ok: false, reason });
  if (!leafDer || leafDer.length === 0 || !libraryAuthorized || !issuedByTrust(leafDer, trust)) return reject('chain_unverified');
  const facts = readCertificateFacts(leafDer);
  if (!facts) return reject('certificate_unreadable');
  const shape = checkShape(facts, 'supervisor', now);
  if (!shape.ok) return reject(shape.reason);
  if (shape.identity.uri !== expect.uri) return reject('identity_mismatch');
  if (facts.dnsNames.length !== 1 || facts.dnsNames[0] !== expect.dnsName) return reject('dns_san_mismatch');
  return { ok: true, notAfter: facts.notAfter };
}

// 기간·용도·SAN 꼴. 감독 인증서와 자기(현관) 인증서가 같은 규칙을 쓴다.
// 용도는 정확히 하나다: 감독은 서버 인증, 현관은 클라이언트 인증. 둘을 함께 가진 인증서는 어느 쪽으로도 받지 않는다.
function checkShape(facts: CertificateFacts, role: 'supervisor' | 'front_door', now: number):
  { ok: true; identity: OliveIdentity } | { ok: false; reason: PeerRejectReason } {
  const reject = (reason: PeerRejectReason) => ({ ok: false as const, reason });
  if (now < facts.notBefore) return reject('not_yet_valid');
  if (now >= facts.notAfter) return reject('expired');
  if (facts.isCa) return reject('certificate_is_ca');
  const usage = role === 'supervisor' ? EKU_SERVER_AUTH : EKU_CLIENT_AUTH;
  if (!facts.extKeyUsages || facts.extKeyUsages.length !== 1 || facts.extKeyUsages[0] !== usage) return reject('usage_mismatch');
  if (facts.otherSans !== 0) return reject('unexpected_san');
  if (facts.uris.length !== 1) return reject('uri_san_count');
  const identity = parseIdentityUri(facts.uris[0]!);
  if (!identity) return reject('uri_san_malformed');
  if (identity.kind !== role) return reject('identity_mismatch');
  return { ok: true, identity };
}

// ---- 자기 재료(현관 leaf·키·신뢰 묶음) ----
export interface RawTlsMaterial {
  readonly certificatePem: string;
  readonly privateKeyPem: string;
  readonly trustBundlePem: string;
}
export interface TlsMaterial extends RawTlsMaterial {
  readonly trust: readonly X509Certificate[];
  readonly notAfter: number;
}
export const MATERIAL_REJECT_REASONS = ['trust_empty', 'trust_unreadable', 'trust_not_ca', 'certificate_unreadable', 'key_unreadable',
  'key_mismatch', 'certificate_not_from_trust', 'certificate_not_valid_now', 'certificate_shape'] as const;
export type MaterialRejectReason = (typeof MATERIAL_REJECT_REASONS)[number];

// 이 재료로 시작해도 되는가. 감독이 반드시 거절할 재료(다른 네임스페이스, 서버 용도, DNS SAN 있음)로 뜨지 않는다.
// 빈 신뢰 묶음을 거절하는 이유: node:tls에 빈 ca를 주면 시스템 기본 신뢰로 검증하는 길이 열린다.
export function prepareFrontDoorMaterial(raw: RawTlsMaterial, frontDoorNamespace: string, now: number):
  { ok: true; material: TlsMaterial } | { ok: false; reason: MaterialRejectReason } {
  const fail = (reason: MaterialRejectReason) => ({ ok: false as const, reason });
  const trustBlocks = pemCertificates(raw.trustBundlePem);
  if (!trustBlocks) return fail('trust_unreadable');
  if (trustBlocks.length === 0) return fail('trust_empty');
  const trust: X509Certificate[] = [];
  for (const block of trustBlocks) {
    try {
      const ca = new X509Certificate(block);
      if (!ca.ca) return fail('trust_not_ca');
      trust.push(ca);
    } catch { return fail('trust_unreadable'); }
  }
  // 인증서 파일에 leaf 뒤로 발급 기관이 이어 붙어 올 수 있다. 판정은 첫 블록(leaf)으로 한다.
  const certBlocks = pemCertificates(raw.certificatePem);
  if (!certBlocks || certBlocks.length === 0 || !markersOnOwnLines(raw.certificatePem)) return fail('certificate_unreadable');
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(certBlocks[0]!);
    for (const extra of certBlocks.slice(1)) new X509Certificate(extra);
  } catch { return fail('certificate_unreadable'); }
  const leafDer = new Uint8Array(leaf.raw);
  const facts = readCertificateFacts(leafDer);
  if (!facts) return fail('certificate_unreadable');
  let keySpki: Buffer;
  try {
    keySpki = createPublicKey(createPrivateKey(raw.privateKeyPem)).export({ type: 'spki', format: 'der' });
  } catch { return fail('key_unreadable'); }
  if (!keySpki.equals(leaf.publicKey.export({ type: 'spki', format: 'der' }))) return fail('key_mismatch');
  if (!issuedByTrust(leafDer, trust)) return fail('certificate_not_from_trust');
  const shape = checkShape(facts, 'front_door', now);
  if (!shape.ok) return fail(shape.reason === 'not_yet_valid' || shape.reason === 'expired' ? 'certificate_not_valid_now' : 'certificate_shape');
  if (facts.dnsNames.length !== 0 || shape.identity.namespace !== frontDoorNamespace) return fail('certificate_shape');
  return { ok: true, material: { ...raw, trust, notAfter: facts.notAfter } };
}
