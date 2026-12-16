import type { FileHandle } from 'node:fs/promises';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { authSecrets } from './codex-events.js';
import { openDir, readAt } from './codex-workspace.js';
import { ACCOUNT_BUNDLE_LIMIT, AccountBundleSchema, SelectionRefused, fingerprintMatches } from './execution-auth.js';
import type { AccountBundle, ExecutionSelection, SelectionRefusal } from './execution-auth.js';
import { WorkerStartError, readSecretFile, seedAuth } from './worker-state.js';

// 모델 자격 방식. 실행기 이름과 따로 둔다(같은 실행기도 방식이 다를 수 있다, 예: Claude 구독 토큰과 API 키).
// - env-static: 정적 값(Claude 구독 장기 토큰 또는 API 키). Secret 볼륨 파일을 실행 준비 때마다 다시 읽어 그 실행의 자식 env
//   한 변수에만 넣는다. 영속 공간에 복사·되쓰기하지 않는다. ESO가 값을 바꾸면 다음 실행부터 새 값이다(파드 재시작 불필요).
// - file-mutable: CLI가 스스로 갱신하는 파일(Codex 구독 auth.json). 영속 공간에 없을 때만 시드하고 갱신본을 덮지 않는다
//   (D-14 조건 4). 시드 설치 규칙은 worker-state.seedAuth 그대로다.
// 어느 방식도 자격 값을 로그·오류·결과에 싣지 않는다. 실패는 사유 코드(WorkerStartError.code)뿐이다.
export type CredentialKind = 'env-static' | 'file-mutable';

// Claude 인증 방식(COLLEAGUE_SPEC §4.8 "API 크레딧 방식"). 값 글자는 방식 표시 파일 내용이자 봇 DB model_accounts.method,
// 지표 homelab_bot_model_account의 method 라벨과 같다.
export const CREDENTIAL_METHODS = ['subscription', 'api'] as const;
export type CredentialMethod = (typeof CREDENTIAL_METHODS)[number];
// Secret 볼륨 파일 이름(= Infisical 키 이름, DECISIONS "C23 API 크레딧 방식" 표). 구독 토큰 파일 이름은 WORKER_CREDENTIAL_KEY다.
export const METHOD_FILE = 'CLAUDE_AUTH_METHOD';
export const API_KEY_FILE = 'ANTHROPIC_API_KEY';
export const SUBSCRIPTION_TOKEN_FILE = 'CLAUDE_CODE_OAUTH_TOKEN';
// 안 쓰는 방식의 키에 두는 값. ExternalSecret은 키가 Infisical에 있어야 Ready라 키를 지우지 않고 이 값으로 비운다.
export const CREDENTIAL_PLACEHOLDER = 'unset';

export interface RunCredential {
  // env-static: 어댑터가 자식 env에 넣을 값. 넣을 변수 이름은 어댑터(credentialEnv)가 정한다.
  value?: string;
  // 이 실행의 인증 방식. 방식을 고르는 자격(MethodEnvCredential)만 싣는다. 어댑터가 이 값으로 자격 변수 이름을 고른다.
  method?: CredentialMethod;
  // 반사 검사·유출 검사에 쓰는 비밀 문자열(실행 전에 읽은 값).
  secrets: readonly string[];
  // 모델 API 중계 주소(http://<IPv4>:<포트>). 중계 자격(RelayMethodCredential)만 싣는다. 공통부가 이 값으로만 자식 env의
  // ANTHROPIC_BASE_URL을 넣어, 가짜 자격과 중계 주소가 늘 함께 간다.
  modelRelay?: string;
}
export interface WorkerCredential {
  readonly kind: CredentialKind;
  // 기동 때 한 번. 값 없는 상태 이름만 돌려준다(seeded·kept: 파일 자격, present: 정적 자격).
  open(): Promise<'seeded' | 'kept' | 'present'>;
  // readiness. 모델을 부르지 않고 자격이 쓸 수 있는 모양으로 있는지만 본다.
  ready(): Promise<boolean>;
  // 실행 준비 때. 읽지 못하면 throw다(실행하지 않는다). selection이 있으면(새 판 요청) 방식 표시 대신 그 선택을 계정 묶음과
  // 대조해 그 방식의 자격을 준다. 대조에 실패하면 SelectionRefused다(모델을 부르지 않는다).
  forRun(selection?: ExecutionSelection): Promise<RunCredential>;
  // 실행 뒤 다시 읽은 비밀(회전 파일이면 갱신본). 반사 검사에 실행 전 값과 함께 쓴다.
  // 읽지 못하거나 비어 있으면 throw다. 빈 목록으로 반사 검사를 건너뛰지 않는다.
  secrets(): Promise<string[]>;
}

// 정적 토큰 상한과 모양. 토큰 형식은 공식 문서에 없어 [미확인] 접두어는 보지 않는다. 한 줄의 인쇄 가능한 ASCII만 받는다.
// Secret 저장소가 붙이는 앞뒤 공백·줄바꿈은 떼고 쓴다.
const STATIC_LIMIT = 16 * 1024;
const STATIC_SHAPE = /^[\x21-\x7e]{16,8192}$/;
export class StaticEnvCredential implements WorkerCredential {
  readonly kind = 'env-static';
  constructor(private readonly file: string, private readonly homes: readonly string[]) {}
  async open(): Promise<'present'> { await this.read(); return 'present'; }
  async ready(): Promise<boolean> { return this.read().then(() => true, () => false); }
  async forRun(selection?: ExecutionSelection): Promise<RunCredential> {
    if (selection) throw new SelectionRefused('selection_unsupported');
    const value = await this.read();
    return { value, secrets: [value] };
  }
  async secrets(): Promise<string[]> { return [await this.read()]; }
  private read(): Promise<string> { return readStatic(this.file, this.homes); }
}
async function readStatic(file: string, homes: readonly string[]): Promise<string> {
  const raw = await readSecretFile(file, homes, { prefix: 'credential', limit: STATIC_LIMIT });
  const value = raw.toString('utf8').replace(/^\s+|\s+$/g, '');
  if (value === CREDENTIAL_PLACEHOLDER) throw new WorkerStartError('credential_missing');
  if (!STATIC_SHAPE.test(value)) throw new WorkerStartError('credential_invalid');
  return value;
}

// Claude 구독 토큰과 API 키 중 방식 표시가 고른 하나(env-static). 같은 Secret 볼륨의 세 파일을 실행 준비 때마다 다시 읽는다.
// owner가 계정을 바꾸면(ESO가 볼륨을 갱신하면) 파드 재시작 없이 다음 실행부터 바뀐다.
// - 방식 표시 파일이 없으면 구독이다. 방식 표시 키가 없는 지금의 Secret과 새 작업자 조합이 지금처럼 돌아야 해서다.
//   표시는 있는데 모르는 값이면 실행하지 않는다(credential_method_invalid).
// - 표시한 방식의 자격만 실행 env에 넣는다. 그 자격이 없거나 자리 표시값인데 다른 방식의 자격이 있으면 실행하지 않는다
//   (credential_method_mismatch). 다른 방식으로 몰래 돌지 않는다.
// - 반사·유출 검사에는 읽을 수 있는 두 방식의 자격을 모두 쓴다. 실행 env에 없는 자격이 출력에 실려도 막는다.
// 방식 표시와 자격 파일은 따로 읽어 kubelet의 볼륨 교체와 엇갈릴 수 있다. 그때도 표시와 자격이 맞지 않으면 실행하지 않을 뿐
// 다른 방식으로 돌지 않는다(다음 실행에서 맞는다).
//
// 새 판 요청(selection)은 방식 표시를 보지 않고 계정 묶음(bundleFile)과 대조한다(DECISIONS "C39"):
// - 묶음·두 자격의 세 파일을 실제 경로로 풀어 같은 디렉터리여야 읽는다. kubelet Secret 볼륨은 이름 → ..data → 세대 디렉터리
//   심링크이고 세대 디렉터리는 바뀌지 않으므로, 세 실제 경로가 한 디렉터리면 한 볼륨 세대의 일관된 스냅샷이다.
// - 요청의 계정·revision이 묶음과 같아야 하고, 두 자격 모두 있어야 하며(unset이면 없음), 두 값의 지문이 묶음의 지문과 같아야 한다.
//   ESO가 Infisical 여러 쓰기 도중 읽은 중간 조합(새 계정 토큰 + 옛 계정 API 키)은 지문에서 걸린다.
// - 그 선택의 자격 하나만 실행 env에 넣고, 반사 검사에는 두 값을 모두 쓴다.
const METHOD_LIMIT = 64;
export class MethodEnvCredential implements WorkerCredential {
  readonly kind = 'env-static';
  constructor(private readonly files: Readonly<Record<CredentialMethod, string>>, private readonly methodFile: string,
    private readonly homes: readonly string[], private readonly bundleFile?: string) {}
  async open(): Promise<'present'> { await this.forRun(); return 'present'; }
  async ready(): Promise<boolean> { return this.forRun().then(() => true, () => false); }
  async forRun(selection?: ExecutionSelection): Promise<RunCredential> {
    if (selection) return this.selected(selection);
    const method = await this.method();
    const other = method === 'subscription' ? 'api' : 'subscription';
    const extra = await readStatic(this.files[other], this.homes).catch(() => null);
    let value: string;
    try { value = await readStatic(this.files[method], this.homes); } catch (error) {
      if (extra !== null) throw new WorkerStartError('credential_method_mismatch');
      throw error;
    }
    return { value, method, secrets: extra === null ? [value] : [value, extra] };
  }
  async secrets(): Promise<string[]> {
    const found = (await Promise.all(CREDENTIAL_METHODS.map(m => readStatic(this.files[m], this.homes).catch(() => null))))
      .filter((value): value is string => value !== null);
    if (!found.length) throw new WorkerStartError('credential_unreadable');
    return found;
  }
  private method(): Promise<CredentialMethod> { return readMethod(this.methodFile, this.homes); }
  private async selected(selection: ExecutionSelection): Promise<RunCredential> {
    if (!this.bundleFile) throw new SelectionRefused('selection_unsupported');
    const bundlePath = await resolved(this.bundleFile, 'bundle_missing');
    const paths = { subscription: await resolved(this.files.subscription, 'credential_missing'),
      api: await resolved(this.files.api, 'credential_missing') };
    if (new Set([bundlePath, paths.subscription, paths.api].map(path => dirname(path))).size !== 1) throw new SelectionRefused('credential_mixed');
    const bundle = await this.bundle(bundlePath);
    if (bundle.account !== selection.account || bundle.revision !== selection.credentialRevision) throw new SelectionRefused('bundle_mismatch');
    const values = { subscription: await this.value(paths.subscription), api: await this.value(paths.api) };
    for (const method of CREDENTIAL_METHODS) {
      if (!fingerprintMatches(values[method], bundle.fingerprints[method])) throw new SelectionRefused('credential_mixed');
    }
    const other = selection.method === 'subscription' ? 'api' : 'subscription';
    return { value: values[selection.method], method: selection.method, secrets: [values[selection.method], values[other]] };
  }
  private async bundle(path: string): Promise<AccountBundle> {
    let raw: Buffer;
    try { raw = await readSecretFile(path, this.homes, { prefix: 'bundle', limit: ACCOUNT_BUNDLE_LIMIT }); } catch (error) {
      throw new SelectionRefused(error instanceof WorkerStartError && error.code === 'bundle_missing' ? 'bundle_missing' : 'bundle_invalid');
    }
    try { return AccountBundleSchema.parse(JSON.parse(raw.toString('utf8'))); } catch { throw new SelectionRefused('bundle_invalid'); }
  }
  private value(path: string): Promise<string> {
    return readStatic(path, this.homes).catch(() => { throw new SelectionRefused('credential_missing'); });
  }
}
async function readMethod(methodFile: string, homes: readonly string[]): Promise<CredentialMethod> {
  let raw: Buffer;
  try { raw = await readSecretFile(methodFile, homes, { prefix: 'credential_method', limit: METHOD_LIMIT }); } catch (error) {
    if (error instanceof WorkerStartError && error.code === 'credential_method_missing') return 'subscription';
    throw error;
  }
  const value = raw.toString('utf8').replace(/^\s+|\s+$/g, '');
  if (!(CREDENTIAL_METHODS as readonly string[]).includes(value)) throw new WorkerStartError('credential_method_invalid');
  return value as CredentialMethod;
}

// 모델 API 중계 모드의 작업자 자격(O27). 진짜 자격은 중계 파드만 쥐고, 작업자 볼륨에는 방식 표시 하나만 있다.
// - 방식 표시는 MethodEnvCredential과 같은 규칙으로 실행마다 다시 읽는다. 방식에 맞는 자격 변수에 아래 고정 가짜 값을 넣어
//   CLI가 그 방식의 헤더(authorization 또는 x-api-key)를 보내게 한다. 중계는 받은 헤더 종류만 방식과 대조하고 값은 버린다.
// - 가짜 값은 비밀이 아니다. 그래도 반사 검사에 싣는 것은 검사 계약(비밀 목록이 비면 실행하지 않음)을 그대로 두려는 것이다.
// - 볼륨에 진짜 자격(자리 표시값 unset이 아닌 토큰·API 키)이 보이면 실행하지 않는다. 중계 모드의 목적이 작업자에서 자격을
//   빼는 것이라, 남은 자격은 설정 실수다. 그 자격으로 몰래 돌지도 않는다.
// - 새 판 요청(selection)은 받지 않는다. 계정 묶음 대조에는 두 자격 값이 필요한데 작업자에 없다.
export const RELAY_PLACEHOLDERS: Readonly<Record<CredentialMethod, string>> = Object.freeze({
  subscription: 'model-relay-placeholder-subscription-token', api: 'model-relay-placeholder-api-key' });
export class RelayMethodCredential implements WorkerCredential {
  readonly kind = 'env-static';
  constructor(private readonly files: Readonly<Record<CredentialMethod, string>>, private readonly methodFile: string,
    private readonly homes: readonly string[], private readonly relay: string) {}
  async open(): Promise<'present'> { await this.forRun(); return 'present'; }
  async ready(): Promise<boolean> { return this.forRun().then(() => true, () => false); }
  async forRun(selection?: ExecutionSelection): Promise<RunCredential> {
    if (selection) throw new SelectionRefused('selection_unsupported');
    const method = await readMethod(this.methodFile, this.homes);
    for (const file of CREDENTIAL_METHODS.map(m => this.files[m])) {
      if (await readStatic(file, this.homes).then(() => true, () => false)) throw new WorkerStartError('credential_present_in_relay_mode');
    }
    const value = RELAY_PLACEHOLDERS[method];
    return { value, method, secrets: [value], modelRelay: this.relay };
  }
  async secrets(): Promise<string[]> { return Object.values(RELAY_PLACEHOLDERS); }
}

// 심링크를 끝까지 푼 실제 경로. 없거나 못 풀면 그 사유로 거부한다.
async function resolved(path: string, missing: SelectionRefusal): Promise<string> {
  try { return await realpath(path); } catch { throw new SelectionRefused(missing); }
}

// Codex 구독 auth.json. home은 작업자 영속 공간의 CODEX_HOME이다(PVC, 갱신본이 남는 곳).
const AUTH_LIMIT = 1024 * 1024;
export class FileMutableCredential implements WorkerCredential {
  readonly kind = 'file-mutable';
  constructor(readonly home: string, private readonly seedFile: string, private readonly homes: readonly string[]) {}
  open(): Promise<'seeded' | 'kept'> { return seedAuth(this.home, this.seedFile, { homes: this.homes }); }
  // 영속 공간에 일반 파일 auth.json이 있어야 모델을 부를 수 있다.
  async ready(): Promise<boolean> {
    try { return (await lstat(join(this.home, 'auth.json'))).isFile(); } catch { return false; }
  }
  async forRun(selection?: ExecutionSelection): Promise<RunCredential> {
    if (selection) throw new SelectionRefused('selection_unsupported');
    return { secrets: await this.secrets() };
  }
  // 고정한 디렉터리 핸들 아래에서 읽는다. auth.json 자리에 심링크가 있으면 따라가지 않는다. home은 공장 함수가
  // 해석한 실제 경로여야 한다(openDir이 O_NOFOLLOW라 별칭 경로면 열리지 않는다).
  async secrets(): Promise<string[]> {
    let dir: FileHandle | undefined;
    let found: string[] = [];
    try {
      dir = await openDir(this.home);
      const result = await readAt(dir, 'auth.json', AUTH_LIMIT);
      if (result.status === 'ok') found = authSecrets(result.text);
    } catch { /* 아래에서 실패로 처리한다 */ } finally { await dir?.close().catch(() => {}); }
    if (!found.length) throw new WorkerStartError('credential_unreadable');
    return found;
  }
}
