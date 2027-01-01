// 지식 저장소에 쓰는 길이 함께 쓰는 단계: 저장소를 확인해 쓰기 기관을 여는 것과 커밋을 짓는 것. 브랜치와 PR은 부르는 쪽이 한다.
// 저장소는 이 파일 밖에서 고르지 못한다. 이름은 상수이고, 부르는 쪽이 주는 것은 설정의 번호뿐이다.
import { gitBlobSha } from './change-contracts.js';
import type { ChangeTarget, ChangeWriterPort, WriterOutcome } from './change-contracts.js';
import { gitTreeSha } from './change-policy.js';
import { PublicReceipts } from './change-publication.js';
import type { Clock } from './contracts.js';
import { GitHubApi, GitHubAppAuth } from './github-app.js';
import type { GitHubAppCredentials } from './github-app.js';
import { createGitHubWriter } from './github-writer.js';
import type { GitHubWriterPort } from './github-writer.js';
import { IDENTITY } from './public-check.js';
import { knowledgeRepository } from './repository-knowledge.js';

export const KNOWLEDGE_BASE = 'main';
export const KNOWLEDGE_FILE_MODE = '100644';

// 번호와 비공개를 확인한 뒤의 쓰기 기관. 토큰과 영수증을 다른 일과 나눠 쓰지 않게 일마다 새로 연다.
export async function openKnowledge(ports: { source: { app: GitHubAppCredentials; repositoryId: number }; send: typeof fetch; now: Clock; authorizeWrite: () => Promise<void> }) {
  const { source, send, now } = ports;
  const api = new GitHubApi(send, now);
  const auth = new GitHubAppAuth(source.app, api, now);
  const { bind, confirm, read } = knowledgeRepository(source, api, auth, now);
  const bound = await bind();
  await confirm(bound);
  const receipts = new PublicReceipts();
  const { writer, expiry } = createGitHubWriter({ app: source.app, receipts, send, now, repositories: async () => ({ ...bound, baseBranches: [KNOWLEDGE_BASE] }), authorizeWrite: ports.authorizeWrite });
  return { bound, api, auth, read, receipts, writer, expiry };
}

export type TreeLeaf = NonNullable<Awaited<ReturnType<ChangeWriterPort['readTreeLeaves']>>>['leaves'][number];
export interface CommitAsk {
  target: ChangeTarget; parent: string; baseTree: string;
  // baseTree의 잎 전부. 새 트리를 직접 계산해 견준다.
  leaves: readonly TreeLeaf[];
  files: readonly { path: string; content: Buffer }[]; message: string; at: number;
}
export type CommitResult = { ok: true; commitSha: string } | { ok: false; code: string };
// 쓰기 하나를 보내는 자리를 부르는 쪽이 감싼다.
export type PutStep = <T>(call: () => Promise<WriterOutcome<T>>) => Promise<WriterOutcome<T>>;

// 커밋의 지은이. 부르는 쪽이 공개 검사에 넣는 값과 같아야 쓰기가 나간다.
export const authorAt = (at: number) => ({ ...IDENTITY, date: new Date(Math.floor(at / 1000) * 1000).toISOString().replace('.000Z', 'Z') });
export const stepCode = (step: string, outcome: WriterOutcome<unknown>): string => 'code' in outcome ? `${step}_${outcome.code}` : `${step}_mismatch`;
const failed = (code: string): CommitResult => ({ ok: false, code });

// blob, tree, commit까지. 부르기 전에 공개 검사의 영수증을 쓰기 기관의 책에 적어 둬야 쓰기가 나간다.
export async function writeCommit(writer: GitHubWriterPort, ask: CommitAsk, put: PutStep): Promise<CommitResult> {
  const { target, parent, baseTree, message } = ask;
  const files = ask.files.map(file => ({ ...file, blobSha: gitBlobSha(file.content) }));
  const entries = files.map(({ path, blobSha }) => ({ path, mode: KNOWLEDGE_FILE_MODE, blobSha }) as const);
  const blob = await put(() => writer.createBlobs({ target, files }));
  if (blob.kind !== 'confirmed') return failed(stepCode('blob', blob));
  const wrote = await put(() => writer.createTree({ target, baseTree, entries }));
  if (wrote.kind !== 'confirmed') return failed(stepCode('tree', wrote));
  // 앞 목록에서 이 파일들만 달라진 트리인지 직접 계산해 본다. 이미 있던 경로의 잎은 바꿔 끼운다: 같은 경로가 둘이면 계산하지 못한다.
  const { treeSha } = wrote.value;
  if (treeSha !== gitTreeSha([...ask.leaves.filter(leaf => !entries.some(entry => entry.path === leaf.path)), ...entries])) return failed('tree_mismatch');
  const person = authorAt(ask.at);
  const commit = await put(() => writer.createCommit({ target, treeSha, parent, metadata: { message, author: person, committer: person } }));
  if (commit.kind !== 'confirmed') return failed(stepCode('commit', commit));
  const made = commit.value;
  return made.treeSha === treeSha && made.parents.length === 1 && made.parents[0] === parent ? { ok: true, commitSha: made.commitSha } : failed('commit_mismatch');
}
