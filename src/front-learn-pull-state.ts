// 배운 문장의 PR을 올리는 길(front-learn-pull.ts)이 controls에 남기는 상태. 번호와 커밋과 결과 이름만 있고 문장의 글은 없다.
// 같은 저장소의 다른 PR을 다루는 쪽(30일 정리, 하루 글)도 이 길이 맡은 PR을 가르려고 읽는다.
import { z } from 'zod';
import type { Database } from './database.js';
import { LEARN_PULL_KEY } from './front-learn-types.js';

const Ids = z.array(z.string());
// 모르는 칸은 그대로 둔다: 저장이 앞 값과 통째로 견주므로, 떼면 칸을 더한 판에서 되돌아온 뒤 저장하지 못한다.
const State = z.looseObject({
  v: z.literal(1),
  // date는 마지막으로 끝낸 아침 차례의 날짜이고, day는 attempts와 added와 problem이 가리키는 날이다.
  date: z.string().nullable(), day: z.string().nullable(), attempts: z.number().int(),
  // 지금 PR을 만든 장부의 표식.
  ledger: z.string().nullable(),
  // 열려 있다고 아는 PR. head는 봇이 마지막으로 올린 커밋이고 base는 그때 main의 배운 문장 파일이다.
  pull: z.number().int().positive().nullable(), branch: z.string().nullable(), head: z.string().nullable(), base: z.string().nullable(), notes: Ids,
  // 그날 새로 올린 번호. 하루 글이 읽는다.
  added: Ids,
  // 관리자가 병합하지 않고 닫은 문장 가운데 올리브가 닫았다고 확인되지 않은 번호.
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
export const NO_PULL = { pull: null, branch: null, head: null, base: null, notes: [] as string[] };
export const EMPTY_STATE: LearnPullState = { v: 1, date: null, day: null, attempts: 0, ledger: null, ...NO_PULL, added: [], rejected: [], next: null, closing: null, closingHead: null, problem: null, withheld: 0 };

// undefined는 돈 적이 없는 것이다. 읽을 수 없는 행이면 던진다: 빈 상태로 보면 열린 PR을 잊고 하나를 더 만든다.
export async function readLearnPull(db: Pick<Database, 'query'>): Promise<LearnPullState | undefined> {
  const row = (await db.query<{ value: unknown }>('SELECT value FROM controls WHERE key = $1', [LEARN_PULL_KEY])).rows[0];
  return row && State.parse(row.value);
}
// 이 길이 맡은 PR인가. 스위치를 끈 뒤에도 남의 정리가 닫지 않게 상태만 본다. 만든 뒤 번호를 아직 적지 못한 PR은 브랜치로 안다.
export async function learnPullOwner(db: Pick<Database, 'query'>): Promise<(pull: { number: number; head: { ref: string } }) => boolean> {
  const state = await readLearnPull(db);
  return pull => state !== undefined && (pull.number === state.pull || pull.number === state.closing || pull.head.ref === state.next?.branch);
}
