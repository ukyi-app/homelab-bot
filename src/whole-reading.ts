import { z } from 'zod';

// 하루 글은 온전히 읽은 것만 "정상"이나 "없음"이라고 말한다. 온전함의 조건은 이 파일이 정한다.
// 모자라면 원본이 던지거나 unsure를 내고, 글에는 "확인하지 못했어요"로 실린다. 원본을 더할 때도 이 검사를 지난 값만 쓴다.

// 206 같은 부분 응답과 다음 쪽이 남은 응답은 성공이어도 전부가 아니다.
export const wholeResponse = (response: Response): boolean =>
  response.status === 200 && !/;\s*rel\s*=\s*"?[^",;]*\bnext\b/i.test(response.headers.get('link') ?? '');

// Kubernetes 목록. 서버가 나눠 주면 metadata.continue에 다음 쪽의 표가 남는다.
export const wholeList = <T extends z.ZodTypeAny>(item: T) => z.object({
  metadata: z.object({ continue: z.string().optional() }).optional(), items: z.array(item) })
  .refine(list => !list.metadata?.continue, 'next_page');

// 미래 시각은 나이가 음수라 "오래됨" 검사를 그냥 지나간다. 소수와 없는 값도 시각이 아니다.
export const pastTime = (at: unknown, now: number): at is number => Number.isSafeInteger(at) && (at as number) <= now;
