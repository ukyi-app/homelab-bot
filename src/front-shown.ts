// 발송함에 넣은 글이 관리자에게 보였는지를 읽는 SQL 조각. 안내와 지우기 확인 글은 답 글의 표(034)에 없어 발송함의 행으로만 끝을 안다.
// 함정: 다른 모듈을 가져오지 않는다. store.ts가 front-input-jobs.ts를 가져오고 둘 다 이 파일을 쓰므로, 여기서 어느 쪽을 가져와도 가져오기가 순환한다.

// 지우기 확인 글의 키 머리. 뒤에 card_job_id가 붙는다. 스위치를 끈 봇이 보내면 눌러도 아무 일이 없는 글이 뜬다.
export const ERASE_ASK_KEY = 'front-erase-ask:';
// 지우기 확인 글을 띄우지 못했다는 안내(discord.ts)의 키 머리. 뒤에 그 확인 글의 발송함 행 ID가 붙는다.
export const ERASE_UNASKED_KEY = 'front-erase-unasked:';

// 나간 글인가. 글 ID를 받은 unknown은 나갔고 확정만 남았다. 인자는 발송함의 별칭이다.
export const shownNoticeSql = (n: string): string => `(${n}.state = 'sent' OR ${n}.state = 'unknown' AND ${n}.external_id IS NOT NULL)`;
const unfinishedSql = (n: string): string => `${n}.state IN ('pending','sending','unknown')`;

// 부탁의 지우기 확인 글이 어디까지 갔는가. asking과 asked는 확인 글을 보내는 중과 나감, noticing과 noticed는 확인 글이 막혀 대신 내는 안내를 보내는 중과 나감,
// failed는 둘 다 나가지 못하고 끝남이다. 확인을 부탁하지 않은 말은 null이다.
// 함정: 확인 행(front_erase_asks)은 글을 발송함에 넣을 때 생긴다. 행이 있다는 것만으로는 관리자가 무엇을 봤는지 모른다.
export type EraseAskState = 'asking' | 'asked' | 'noticing' | 'noticed' | 'failed';
const ERASE_ASK = `front_erase_asks e LEFT JOIN outbox a ON a.idempotency_key = '${ERASE_ASK_KEY}' || e.card_job_id LEFT JOIN outbox u ON u.idempotency_key = '${ERASE_UNASKED_KEY}' || a.id`;
// input은 입력 job_id의 SQL 식이다. e, a, u는 안에서 쓰는 별칭이라 그 식에 쓰지 않는다.
export const eraseAskSql = (input: string): string => `(SELECT CASE WHEN ${shownNoticeSql('a')} THEN 'asked' WHEN ${unfinishedSql('a')} THEN 'asking'`
  + ` WHEN ${shownNoticeSql('u')} THEN 'noticed' WHEN ${unfinishedSql('u')} THEN 'noticing' ELSE 'failed' END FROM ${ERASE_ASK} WHERE e.input_job_id = ${input})`;
// 확인 글 대신 낸 안내의 발송함 키. 없으면 null이다.
export const eraseNoticeKeySql = (input: string): string => `(SELECT u.idempotency_key FROM ${ERASE_ASK} WHERE e.input_job_id = ${input})`;
