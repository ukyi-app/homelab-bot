import { LEARNED_PATH } from '../src/learned-file.js';
import { FakeGitHub, REPO } from './change-github-fake.js';

// 배운 문장의 PR이 쓰는 지식 저장소. 쓰기 App의 확인, 열린 PR의 목록, 닫기를 FakeGitHub에 더한다.
export const NAME = 'ukyi-app/olive-knowledge';
export const R = '/repos/' + NAME;
export const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const BOT = { id: 777, login: 'fixture-writer[bot]', type: 'Bot' };

export class Knowledge extends FakeGitHub {
  override repoFullName = NAME;
  before: (route: string) => Promise<Response | void> | Response | void = () => {};
  after: (route: string) => Promise<void> | void = () => {};
  readonly fetch: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const path = url.pathname + url.search;
    const method = init.method ?? 'GET';
    init.signal?.throwIfAborted();
    const early = await this.before(method + ' ' + path.replace(R, ''));
    const own = early ?? this.own(method, path, init);
    if (own) this.sent.push({ method, path, authorization: '', body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined, init });
    const answer = own ?? await this.send(input, init);
    // 열린 PR의 머리는 브랜치를 따라간다.
    for (const pull of this.pulls) if (pull.state === 'open') pull.head.sha = this.refs.get('heads/' + pull.head.ref) ?? pull.head.sha;
    await this.after(method + ' ' + path.replace(R, ''));
    return answer;
  };
  private own(method: string, path: string, init: RequestInit): Response | undefined {
    if (method === 'GET' && path === R + '/installation') return json({ id: REPO.installationId, app_slug: 'fixture-writer' });
    if (method === 'GET' && path === R) return json({ id: REPO.id, full_name: NAME, private: true, visibility: 'private' });
    if (path.startsWith(R + '/pulls?state=open&sort=created')) return json(this.pulls.filter(pull => pull.state === 'open'));
    const pull = /\/pulls\/(\d+)$/.exec(path);
    if (method === 'PATCH' && pull) {
      const row = this.pulls.find(item => item.number === Number(pull[1]))!;
      if (!row.merged_at) row.state = (JSON.parse(String(init.body)) as { state: 'closed' }).state;
      return json(row);
    }
    return undefined;
  }
  // 만든 이는 쓰기 App의 봇이다.
  override addPull(values: Parameters<FakeGitHub['addPull']>[0]) { return super.addPull({ user: BOT, created_at: new Date(this.clock).toISOString(), ...values } as typeof values); }
  get writes() { return this.mutations().map(item => item.method + ' ' + item.path.slice(R.length)); }
  files(ref: string): Record<string, string> { return Object.fromEntries(this.leaves(this.commits.get(this.refs.get('heads/' + ref)!)!.tree).map(leaf => [leaf.path, this.blobs.get(leaf.blobSha)!.toString()])); }
  put(ref: string, change: Record<string, string>, drop: string[] = []) {
    const head = this.refs.get('heads/' + ref)!;
    const files = { ...this.files(ref), ...change };
    for (const path of drop) delete files[path];
    this.refs.set('heads/' + ref, this.commitFiles(files, [head]).sha);
    for (const pull of this.pulls) if (pull.state === 'open' && pull.head.ref === ref) pull.head.sha = this.refs.get('heads/' + ref)!;
  }
  get open() { return this.pulls.filter(pull => pull.state === 'open'); }
  merge(number: number) {
    const pull = this.pulls.find(item => item.number === number)!;
    this.put('main', { [LEARNED_PATH]: this.files(pull.head.ref)[LEARNED_PATH]! });
    Object.assign(pull, { state: 'closed', merged_at: '2027-01-11T00:00:00Z' });
  }
  close(number: number) { this.pulls.find(item => item.number === number)!.state = 'closed'; }
}
