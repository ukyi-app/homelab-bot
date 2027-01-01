// 배운 문장의 PR을 올리는 길(front-learn-pull.ts)이 controls에 남기는 상태. 번호와 커밋과 결과 이름만 있고 문장의 글은 없다.
// 같은 저장소의 다른 PR을 다루는 쪽(30일 정리, 하루 글)도 이 길이 맡은 PR을 가르려고 읽는다.
import { z } from 'zod';
import type { Database } from './database.js';
import { LEARN_PULL_KEY } from './front-learn-types.js';

const Ids = z.array(z.string());
// 모르는 칸은 그대로 둔다: 저장이 행을 통째로 바꾸므로, 떼면 칸을 더한 판이 적은 것이 사라진다.
const State = z.looseObject({
  v: z.literal(1),
  // date는 마지막으로 끝낸 아침 차례의 날짜이고, day는 attempts와 added와 problem이 가리키는 날이다.
  date: z.string().nullable(), day: z.string().nullable(), attempts: z.number().int(),
  // 지금 PR을 만든 장부의 표식.
  ledger: z.string().nullable(),
  // 열려 있다고 아는 PR. head는 봇이 마지막으로 올린 커밋이고 base는 그때 main의 배운 문장 파일이다.
  pull: z.number().int().positive().nullable(), branch: z.string().nullable(), head: z.string().nullable(), base: z.string().nullable(), notes: Ids,
  // 그 PR이 열린 동안 장부가 바뀐 것을 보았다. 그 번호가 새 장부의 것인지 알 수 없으므로 PR이 끝날 때까지 고치지 않고, 닫혀도 거절로 알리지 않는다.
  ledgerChanged: z.boolean().default(false),
  // 그날 새로 올린 번호. 하루 글이 읽는다.
  added: Ids,
  // 관리자가 병합하지 않고 닫은 문장 가운데 올리브가 닫았다고 확인되지 않은 번호. 유효한 묶음에서 빠진 것을 본 뒤에만 비운다.
  rejected: Ids,
  // 하려는 쓰기. GitHub에 보내기 전에 적고 끝난 뒤에 비운다. 다시 뜬 봇은 이것부터 대조한다.
  next: z.object({ branch: z.string(), head: z.string(), base: z.string(), notes: Ids, round: z.number().int() }).nullable(),
  // 봇이 닫으려는 PR과 그 PR에 봇이 마지막으로 올린 커밋. 닫힌 것을 관리자의 거절로 읽지 않게 한다.
  closing: z.number().int().positive().nullable(), closingHead: z.string().nullable(),
  problem: z.enum(['ledger_changed', 'edited_by_hand', 'file_missing', 'file_full', 'failed']).nullable(),
  // 공개 검사에 걸려 올리지 않은 수.
  withheld: z.number().int(),
});
export type LearnPullState = z.infer<typeof State>;
// 그 길이 올리는 모든 PR의 제목. 상태가 잊은 PR(닫은 뒤 관리자가 다시 연 것)도 이것으로 안다. "기억해 둬"의 제목에는 늘 괄호가 붙어 겹치지 않는다.
export const LEARN_PULL_TITLE = '대화에서 배운 것';
export const NO_PULL = { pull: null, branch: null, head: null, base: null, notes: [] as string[], ledgerChanged: false };
export const EMPTY_STATE: LearnPullState = { v: 1, date: null, day: null, attempts: 0, ledger: null, ...NO_PULL, added: [], rejected: [], next: null, closing: null, closingHead: null, problem: null, withheld: 0 };

// undefined는 돈 적이 없는 것이다. 읽을 수 없는 행이면 던진다: 빈 상태로 보면 열린 PR을 잊고 하나를 더 만든다.
export async function readLearnPull(db: Pick<Database, 'query'>): Promise<LearnPullState | undefined> {
  const row = (await db.query<{ value: unknown }>('SELECT value FROM controls WHERE key = $1', [LEARN_PULL_KEY])).rows[0];
  return row && State.parse(row.value);
}
// 이 봇이 만든 PR 가운데 이 길의 것인가. 스위치를 끈 뒤에도 남의 정리가 닫지 않게 스위치는 보지 않는다. 관리자가 제목을 고친 PR은 번호로 안다.
export async function learnPullOwner(db: Pick<Database, 'query'>): Promise<(pull: { number: number; title: string }) => boolean> {
  const state = await readLearnPull(db);
  return pull => pull.title === LEARN_PULL_TITLE || (state !== undefined && (pull.number === state.pull || pull.number === state.closing));
}
