// 올리브가 대화에서 배운 문장을 봇이 다룰 때 함께 쓰는 형과 이름. 묻기와 배움 표시(front-learn.ts), 하루 PR(front-learn-pull.ts), 취소의 글(front-reactions.ts)이 쓴다.
// 받은 문장은 메모리에서만 쓴다. controls의 행과 기록과 지표에는 번호와 결과의 이름만 둔다.

// 감독이 주는 묶음. ledger는 감독 장부의 표식이다: 달라졌으면 앞의 번호를 이 묶음과 견줄 수 없다. erase는 더는 쓰지 않을 번호다.
export interface LearnedNote {
  note_id: string; input_job_ids: string[]; said_at: number; expires_at: number;
  kind: 'fact' | 'rule' | 'preference' | 'cause'; grade: 'said' | 'arranged'; replaces: string | null; sentence: string;
}
export interface LearnedBundle { v: 1; ledger: string; notes: LearnedNote[]; erase: string[] }

// held는 감독이 지금은 줄 수 없다고 답한 것이고, unknown은 답을 받지 못했거나 읽지 못한 것이다. 둘 다 "문장이 없음"이 아니다.
export type LearnedRead = { kind: 'bundle'; bundle: LearnedBundle } | { kind: 'held' } | { kind: 'unknown' };
// 던지지 않는다. rejected는 관리자가 병합하지 않고 닫은 PR의 번호다.
// ask는 지워야 하는지 알고 싶은 번호다. 답의 erase는 이 가운데서만 나온다.
export interface LearnedPort { fetch(asked: { rejected: readonly string[]; ask: readonly string[] }): Promise<LearnedRead> }

// controls의 키. 배움 표시의 머리 뒤에는 표시를 단 말의 메시지 ID가 온다.
// 함정: 머리를 `front-reaction:`이나 `reaction:`으로 시작하면 다른 루프가 자기 행으로 읽는다.
export const LEARN_MARK_KEY = 'front-learn-mark:';
export const LEARN_PULL_KEY = 'front-learn-pull';
export interface LearnMarkRow { channel: string; notes: string[]; since: number; next: number; attempt: number; step: 'add' | 'on' | 'remove'; maybe?: true }

// 하루 PR이 멈추거나 못 한 까닭. 하루 글이 이 이름으로 말한다.
export type LearnPullProblem = 'ledger_changed' | 'edited_by_hand' | 'file_missing' | 'file_full' | 'failed';
// 하루 글이 실을 것. hidden은 오늘 새로 올린 것 가운데 공개 검사에 걸려 글에 싣지 않는 수다.
// inputs는 그 문장의 근거가 된 말의 작업 ID다. 글이 나가기 전에 거둔 말이면 그 글을 막는 데 쓴다.
export interface LearnedReading { sentences: { text: string; arranged: boolean; inputs: string[] }[]; hidden: number; pull: number | null; withheld: number; problem: LearnPullProblem | null }
