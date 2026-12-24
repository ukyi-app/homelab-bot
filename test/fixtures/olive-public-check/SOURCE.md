# 올리브 공개 검사 표본 사본

- 원본 저장소: `ukyi-app/olive`
- 원본 커밋: `6aa3b76de7d3c02734bf8c13d5ea396f9a39e3aa`
- 원본 경로: `contracts/fixtures/public-check/samples.json`
- 파일은 바꾸지 않고 바이트 그대로 복사했다. 표본 135개(봇이 막는 글 92, 통과시키는 글 43)다.
- 올리브는 봇이 버릴 글을 보내기 전에 알아보려고 봇의 공개 검사(`src/change-publication.ts`의 `scanPublicText`)를 베껴 쓴다
  (olive `src/supervisor/frontdoor/public-check.ts`). 두 저장소가 이 표본으로 각자의 판정을 `bot` 칸과 대조한다.
- 표본의 칸은 `name`, `text`, `bot` 셋이다. `text`가 배열이면 이어서 읽는다. olive의 공개 금지 검사가 가짜 값을 진짜로 보지 않게 나눠 적은 것이다.
- 아래 목록은 `sha256sum` 형식이다. `test/olive-public-check.test.ts`가 파일의 SHA-256을 이 목록과 대조한다.
- 봇의 규칙을 바꿀 때는 olive의 사본과 표본을 함께 고친 뒤, 표본 파일을 다시 가져오고 이 목록과 커밋을 함께 고친다.
- 이 대조가 잡지 못하는 것: 표본에 없는 새 꼴을 한쪽 규칙에만 더하는 변경, olive의 표본만 바꾸고 여기로 옮기지 않은 변경.

## 표본 (1)

```text
7ac178126ce0072a6a7faf2c1885d2b49c08b7dd300c3bc93d3193adc7c23824  samples.json
```
