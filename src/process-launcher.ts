import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdir, readFile, stat as pathStat } from 'node:fs/promises';
import { VANISHED } from './task-containment.js';

// 작업자의 공통 실행 제어: 모델 CLI를 작업마다 새 프로세스 그룹으로 띄우고, 그룹과 작업 표식으로 남은 프로세스를
// 찾아 끝내고 센다. 실행기(Claude·Codex)와 무관하다. 실행기 어댑터는 argv·env·stdin만 넘기고 직접 spawn하지 않는다.
// 한계: 환경을 지우고 새 세션으로 빠져나간 자식은 찾지 못한다. cgroup의 cgroup.procs 확인은 하지 않는다.
// 비신뢰 코드가 도는 작업 레인은 이 한계를 받지 않는다. 그 파드만 options.cleanup으로 파드 PID 공간 정리를 넘긴다.

// 작업이 띄운 프로세스를 찾는 표식(env 이름). 새 세션으로 빠져나간 자식도 환경을 지우지 않았다면 찾는다.
export const TASK_MARKER = 'HOMELAB_WORKER_TASK';

// 프로세스가 생기기 전에 실패했다(실행 파일 없음 등). 남은 프로세스가 없으니 unknown이 아니다.
export class LaunchFailed extends Error { constructor() { super('launch_failed'); } }

export interface LaunchSpec {
  job: string; args: string[]; cwd: string; env: Record<string, string>; stdin: string;
  // stdout 바이트 상한. 넘으면 launcher가 작업 그룹을 끝내고 overflow로 알린다.
  limits: { lineBytes: number; outputBytes: number };
}
export interface LaunchResult { exit: { code: number | null; signal: string | null } | null; overflow?: boolean }
export interface ProcessLauncher {
  // 줄은 모아 두지 않고 onLine으로 바로 넘긴다. 중단 신호는 spawn 전에도 확인한다.
  run(spec: LaunchSpec, signal: AbortSignal, onLine: (line: string) => void): Promise<LaunchResult>;
  // 종료 사유와 무관하게 작업 그룹 전체를 끝낸다. 남은 수를 모르면 null.
  terminate(job: string): Promise<void>;
  survivors(job: string): Promise<number | null>;
}
// 정리·소멸 확인을 프로세스 그룹 대신 맡는 방식. 작업 레인 전용 파드만 넘긴다(task-containment). 대화·리뷰 조립은 넘기지 않는다.
export interface ProcessCleanup {
  terminate(job: string): Promise<void>;
  survivors(job: string): Promise<number | null>;
  // 정리가 도는 중이면 true. 그동안에는 새 프로세스를 띄우지 않는다.
  busy(): boolean;
}

// 소멸 확인이 "모름"일 때 다시 훑는 횟수와 간격. 끝나는 중인 프로세스가 사라질 만큼만 짧게 둔다.
const RESCAN = Object.freeze({ times: 4, waitMs: 25 });
// 시작 시각을 아직 읽지 못한 그룹. 막 띄운 자식이라 재사용 번호 확인을 건너뛴다.
const PENDING = -1;
// /proc에서 답을 얻지 못한 까닭. 'gone'만 프로세스가 없다는 근거다. 'refused'는 권한으로 막힌 것, 'unreadable'은 그 밖(EMFILE 등)이다.
type Unread = 'gone' | 'refused' | 'unreadable';
const unread = (error: unknown): Unread => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return VANISHED.has(code) ? 'gone' : code === 'EPERM' || code === 'EACCES' ? 'refused' : 'unreadable';
};
export class ProcessGroupLauncher implements ProcessLauncher {
  private readonly groups = new Map<string, { pgid: number; since: number }>();
  constructor(private readonly command: readonly [string, ...string[]],
    private readonly options: { graceMs?: number; proc?: string; cleanup?: ProcessCleanup } = {}) {}
  async run(spec: LaunchSpec, signal: AbortSignal, onLine: (line: string) => void): Promise<LaunchResult> {
    // 이미 중단된 실행은 띄우지 않는다. 기록을 남겨 소멸 확인이 "이 실행으로 생긴 프로세스 없음"을 안다.
    if (signal.aborted || this.options.cleanup?.busy()) { this.groups.set(spec.job, { pgid: 0, since: Number.POSITIVE_INFINITY }); throw new LaunchFailed(); }
    // env는 호출자가 만든 허용 목록 그대로다. 작업자 프로세스 환경을 섞지 않는다.
    const child = spawn(this.command[0], [...this.command.slice(1), ...spec.args],
      { cwd: spec.cwd, env: spec.env, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const exited = new Promise<LaunchResult['exit']>(resolve => {
      child.once('exit', (code, sig) => resolve({ code, signal: sig }));
      child.once('error', () => resolve(null));
    });
    // pid가 없으면 프로세스가 생기지 않았다. 실행 전 실패라 unknown이 아니다. pgid 0은 쓰지 않는다(kill(0)은 자기 그룹이다).
    if (!child.pid) { await exited; this.groups.set(spec.job, { pgid: 0, since: Number.POSITIVE_INFINITY }); throw new LaunchFailed(); }
    // 그룹 기록과 중단 처리는 첫 await 전에 건다. 시작 시각을 읽는 동안 온 중단도 이 그룹을 끝낸다.
    const record = { pgid: child.pid, since: PENDING };
    this.groups.set(spec.job, record);
    const abort = () => { void this.terminate(spec.job); };
    signal.addEventListener('abort', abort, { once: true });
    // 줄을 모아 두지 않는다. 한 줄·전체 바이트 상한을 넘으면 더 읽지 않고 그룹을 끝낸다.
    let overflow = false;
    let total = 0;
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    const exceed = () => { overflow = true; pending = []; void this.terminate(spec.job); };
    child.stdout.on('data', (chunk: Buffer) => {
      if (overflow) return;
      if ((total += chunk.length) > spec.limits.outputBytes) { exceed(); return; }
      let start = 0;
      for (let end = chunk.indexOf(10); end !== -1 && !overflow; end = chunk.indexOf(10, start)) {
        const part = chunk.subarray(start, end);
        start = end + 1;
        if (pendingBytes + part.length > spec.limits.lineBytes) { exceed(); return; }
        const line = Buffer.concat([...pending, part]).toString('utf8');
        pending = []; pendingBytes = 0;
        onLine(line);
      }
      const rest = chunk.subarray(start);
      if (pendingBytes + rest.length > spec.limits.lineBytes) { exceed(); return; }
      if (rest.length) { pending.push(rest); pendingBytes += rest.length; }
    });
    const closed = once(child.stdout, 'end').catch(() => {});
    child.stdin.on('error', () => {});
    child.stdin.end(spec.stdin);
    if (signal.aborted) abort();
    const stat = await this.stat(child.pid);
    // 살아 있는데 못 읽은 것이면 PENDING으로 둔다. 지금 시각을 적으면 나중에 읽힌 리더의 시작 시각과 어긋나 자기 그룹을 재사용된 번호로 본다.
    if (typeof stat === 'object') record.since = stat.start;
    else if (stat === 'gone') record.since = await this.uptimeTicks();
    try {
      const exit = await exited;
      // 배경 자식이 stdout을 물고 있으면 end가 오지 않는다. 종료 뒤에는 잠깐만 기다린다.
      await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 200))]);
      if (!overflow && pending.length) onLine(Buffer.concat(pending).toString('utf8'));
      return { exit, overflow };
    } finally {
      signal.removeEventListener('abort', abort);
      child.stdout.destroy();
    }
  }
  async terminate(job: string): Promise<void> {
    if (this.options.cleanup) return this.options.cleanup.terminate(job);
    const grace = this.options.graceMs ?? 2000;
    for (const sig of ['SIGTERM', 'SIGKILL'] as const) {
      const group = await this.group(job);
      if (group) { try { process.kill(-group, sig); } catch { /* 이미 없는 그룹 */ } }
      for (const pid of (await this.members(job)).found) { try { process.kill(pid, sig); } catch { /* 이미 끝남 */ } }
      const until = Date.now() + grace;
      while (Date.now() < until) {
        const scan = await this.members(job);
        if (scan.found.length === 0 && scan.complete) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
  }
  async survivors(job: string): Promise<number | null> {
    if (this.options.cleanup) return this.options.cleanup.survivors(job);
    let scan = await this.members(job);
    // 끝나는 중이라 메모리를 이미 놓은 프로세스도 environ 열기가 EACCES다. 같은 UID의 무관한 프로세스가 그 순간에 걸린 것만으로
    // 확인 불가로 닫지 않게 다시 훑는다. 계속 못 읽는 프로세스는 그대로 확인 불가다.
    for (let i = 0; i < RESCAN.times && !scan.found.length && !scan.complete; i++) {
      await new Promise(resolve => setTimeout(resolve, RESCAN.waitMs));
      scan = await this.members(job);
    }
    // 남은 것이 보이면 그 수, 못 읽는 후보가 있으면 확인 불가다(fail-closed).
    return scan.found.length ? scan.found.length : scan.complete ? 0 : null;
  }
  private async stat(pid: number | string): Promise<{ state: string; pgrp: number; start: number } | Unread> {
    try {
      const raw = await readFile(`${this.options.proc ?? '/proc'}/${pid}/stat`, 'utf8');
      // comm에 공백·괄호가 올 수 있어 마지막 ')' 뒤를 나눈다: state(3) ppid pgrp ... starttime(22)
      const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
      const [pgrp, start] = [Number(fields[2]), Number(fields[19])];
      return Number.isSafeInteger(pgrp) && Number.isSafeInteger(start) ? { state: fields[0]!, pgrp, start } : 'unreadable';
    } catch (error) { return unread(error); }
  }
  // 기록한 그룹이 아직 이 작업 것일 때만 pgid를 돌려준다. 리더 pid가 다른 시작 시각으로 살아 있으면 재사용된 번호다.
  // 리더가 끝났으면 그룹이 남아 있는 동안 그 번호는 재사용되지 않는다(Linux pid 할당 규칙).
  private async group(job: string): Promise<number | null> {
    const record = this.groups.get(job);
    if (!record || record.pgid <= 0) return null;
    const leader = await this.stat(record.pgid);
    return typeof leader === 'object' && record.since !== PENDING && leader.start !== record.since ? null : record.pgid;
  }
  private async members(job: string): Promise<{ found: number[]; complete: boolean }> {
    const proc = this.options.proc ?? '/proc';
    const record = this.groups.get(job);
    const pgid = await this.group(job);
    const uid = process.getuid?.();
    let entries: string[];
    try { entries = await readdir(proc); } catch { return { found: [], complete: false }; }
    // UID를 확인하지 못한 프로세스는 내 것일 수 있다.
    const suspect = (owner: number | Unread) => owner !== 'gone' && (typeof owner === 'string' || owner === uid);
    const found: number[] = [];
    let complete = true;
    for (const entry of entries) {
      if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
      const stat = await this.stat(entry);
      if (stat === 'gone') continue;
      if (typeof stat === 'string') {
        // hidepid=1로 올린 /proc는 남의 stat을 늘 거절한다. 그때도 읽히는 디렉터리 소유자로 남의 것만 뺀다.
        if (stat === 'unreadable' || suspect(await this.dirOwner(entry))) complete = false;
        continue;
      }
      if (stat.state === 'Z' || stat.state === 'X') continue;
      if (pgid && stat.pgrp === pgid) { found.push(Number(entry)); continue; }
      try {
        if ((await readFile(`${proc}/${entry}/environ`, 'utf8')).split('\0').includes(`${TASK_MARKER}=${job}`)) found.push(Number(entry));
      } catch {
        // 같은 UID인데 environ을 못 읽는 프로세스(non-dumpable 등)가 작업 시작 뒤에 생겼다면 이 작업 것일 수 있다.
        // 작업 전부터 있던 프로세스(sshd·systemd 등)는 셈에서 뺀다. 기록이 없으면(재시작 뒤) 모두 의심한다.
        const since = record && record.since !== PENDING ? record.since : 0;
        if (stat.start >= since && suspect(await this.owner(entry))) complete = false;
      }
    }
    return { found, complete };
  }
  // 자식이 stat을 읽기 전에 끝났을 때의 기준 시각. CLK_TCK=100 [가정]이고, 조금 이르게 잡혀도 더 많이 의심하는 쪽이다.
  private async uptimeTicks(): Promise<number> {
    try { return Math.floor(Number((await readFile(`${this.options.proc ?? '/proc'}/uptime`, 'utf8')).split(' ')[0]) * 100) - 1; }
    catch { return 0; }
  }
  private async owner(pid: string): Promise<number | Unread> {
    try {
      const status = await readFile(`${this.options.proc ?? '/proc'}/${pid}/status`, 'utf8');
      const uid = /^Uid:\s+(\d+)/m.exec(status)?.[1];
      return uid === undefined ? 'unreadable' : Number(uid);
    } catch (error) { return unread(error); }
  }
  private async dirOwner(pid: string): Promise<number | Unread> {
    try { return (await pathStat(`${this.options.proc ?? '/proc'}/${pid}`)).uid; } catch (error) { return unread(error); }
  }
}
