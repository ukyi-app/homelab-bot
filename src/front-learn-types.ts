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
export interface LearnedPort { fetch(rejected: readonly string[]): Promise<LearnedRead> }

// controls의 키. 배움 표시의 머리 뒤에는 표시를 단 말의 메시지 ID가 온다.
// 함정: 머리를 `front-reaction:`이나 `reaction:`으로 시작하면 다른 루프가 자기 행으로 읽는다.
export const LEARN_MARK_KEY = 'front-learn-mark:';
export const LEARN_PULL_KEY = 'front-learn-pull';
export interface LearnMarkRow { channel: string; notes: string[]; since: number; next: number; attempt: number; step: 'add' | 'on' | 'remove'; maybe?: true }
export interface LearnPullState {
  v: 1;
  // 마지막으로 끝낸 아침 차례의 한국 날짜와, 오늘 해 본 수.
  date: string | null; attempts: number;
  // 지금 PR을 만든 장부의 표식, 열려 있다고 아는 PR, 그 브랜치, 봇이 마지막으로 올린 커밋, 그때 main에 있던 글의 blob.
  ledger: string | null; pull: number | null; branch: string | null; head: string | null; base: string | null;
  // 그 PR에 든 번호, 오늘 새로 올린 번호, 올리브에 아직 알리는 중인 번호.
  notes: string[]; added: string[]; rejected: string[];
  problem: 'ledger_changed' | 'edited_by_hand' | 'file_missing' | 'file_full' | 'failed' | null;
  // 공개 검사에 걸려 올리지 않은 수.
  withheld: number;
}

// 하루 글이 실을 것. hidden은 오늘 새로 올린 것 가운데 공개 검사에 걸려 글에 싣지 않는 수다.
export interface LearnedReading { sentences: { text: string; arranged: boolean }[]; hidden: number; pull: number | null; withheld: number; problem: LearnPullState['problem'] }
