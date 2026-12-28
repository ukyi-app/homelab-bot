# 올리브 고정 안내 표본

- 원본 저장소: `ukyi-app/olive`
- 원본 커밋: `d70c6fbf8f717b6e745048c233b569651045cc45`
- 원본 경로: `src/session/input.ts` 의 `WAITING_NOTICES`, `src/supervisor/frontdoor/blocked-notice.ts` 의 `noticeText` 와 `interruptedText`, 지문은
  `src/supervisor/frontdoor/reply-candidates.ts` 의 `replyContent` 바이트의 SHA-256
- 올리브에는 이 표본 파일이 없다. 위 커밋의 함수를 그대로 실행해 나온 글과 지문을 적었다. 손으로 고치지 않는다.
- 봇은 이 지문으로 안내를 알아보고 일반 답의 상한에서 뺀다(`src/front-replies.ts` 의 `NOTICE_DIGESTS`). 이름이 `opensAt` 으로 끝나는 둘은 풀리는 시각이 들어 있어
  뺄 수 없는 안내의 본보기다.
- **올리브에서 이 글을 고치면 봇도 함께 고친다.** 표본을 다시 만들고 `src/front-replies.ts` 의 글, 위 커밋, 아래 SHA-256을 고친다.
- `test/front-replies.test.ts` 가 표본의 SHA-256을 아래 목록과 대조하고, 봇의 지문이 표본과 같은지 본다.
- 이 대조가 잡지 못하는 것: 올리브의 글만 바뀌고 여기로 옮기지 않은 것. 그러면 그 안내는 일반 답의 자리를 쓴다.

```text
6a0e44bb55989e218fde1e7b14def5e46a70a2a9f6f7d045237f59ba7b248268  samples.json
```
