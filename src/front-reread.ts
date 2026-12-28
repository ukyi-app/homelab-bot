// "이 대화 다시 봐 줘"의 말: 시작하는 말의 판정과, 읽은 결과마다 관리자에게 낼 고정 글. 모델을 거치지 않는다.
// 읽는 것은 front-history.ts의 reread가 한다.
import type { Reread } from './front-history.js';

// "대화"가 있어야 한다: "이거 다시 봐 줘"는 다시 진단해 달라는 보통 부탁일 수 있다. 읽기는 되돌릴 일이 없어 뒤에 물음을 이어 써도 된다.
const REREAD = /^(?:이|그|지난|예전|이전)\s*대화(?:를|을|도|좀)?\s*(?:좀\s*)?다시\s*(?:봐|읽어)\s*(?:줘(?:요)?|주세요)(?=$|[.,!?~…\n])/u;
// 지난 대화를 다시 읽어 달라는 말인가. 멘션을 떼고 인용을 나눈 글(front-intake.ts의 splitQuotes)을 받는다. 어느 글에 답장했는지는 부른 쪽이 본다.
// 인용이 섞였으면 아니다. 하나라도 있으면 거절하므로, 멘션 뒤의 `>>>` 가 줄 머리로 와서 인용이 되어도 "잊어 줘"처럼 두 차례로 볼 까닭이 없다.
export const rereadRequest = (said: { request: string; quoted: readonly string[] }): boolean => !said.quoted.length && REREAD.test(said.request.trim());

const OMITTED = '지우셨거나 취소했거나 잊은 말, 비밀로 보이거나 처리하지 못한 말은';
export const REREAD_TEXT = Object.freeze({
  // 답장이 아니다. 어느 대화인지 짐작하지 않는다.
  unpicked: '어느 대화를 다시 볼지 몰라서 읽지 않았어요. 다시 볼 대화의 마지막 말에 답장으로, 저를 멘션하고 `이 대화 다시 봐 줘`라고 써 주세요.',
  empty: '다시 읽을 수 있는 말이 없어요. 이 대화에서 제가 받은 말만 읽을 수 있고, 지우셨거나 취소했거나 잊은 말, 비밀로 보이거나 처리하지 못한 말은 읽지 않아요.',
  forbidden: '이 채널의 지난 글을 읽지 못했어요. Discord에서 제게 "메시지 기록 보기" 권한이 있는지 봐 주세요.',
  unavailable: '지금은 지난 글을 읽지 못했어요. 잠시 뒤 다시 말해 주세요.',
  missing: `${OMITTED} 빼고 읽었어요.`,
  // 접수는 됐는데 읽은 글이 그 입력에 들지 못했다.
  lost: '읽은 지난 글을 올리브에 넘기지 못해서, 이 부탁은 지난 글 없이 처리돼요. 잠시 뒤 다시 말해 주세요.',
});
// 관리자에게 낼 글 하나. 다 읽었으면 없다. read가 아니면 이 글로 끝내고, read면 읽은 것을 넘기기 전에 따로 낸다. 그래서 "읽었다"까지만 말한다.
export function rereadNotice(result: Reread): string | undefined {
  if (result.kind === 'none') return REREAD_TEXT.empty;
  if (result.kind !== 'read') return REREAD_TEXT[result.kind];
  if (!result.cut) return result.missing ? REREAD_TEXT.missing : undefined;
  return `길어서 ${result.count}개만 읽었어요.${result.missing ? ` ${OMITTED} 뺐어요.` : ''} 더 앞의 말은 그 말에 답장으로 다시 부탁해 주세요.`;
}
