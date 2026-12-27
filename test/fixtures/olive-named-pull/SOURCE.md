# 올리브 PR 읽기 사본과 표본

- 원본 저장소: `ukyi-app/olive`
- 원본 커밋: `7a2f87acff95941e7674c24750c5bdf3323e626a`
- 원본 경로: `src/supervisor/frontdoor/named-pull.ts` 는 `src/olive-named-pull.ts` 로, `test/fixtures/named-pull.json` 은 이 폴더의 `samples.json` 으로 가져왔다.
- 파일은 바꾸지 않고 바이트 그대로 복사했다. 이름만 이 저장소에 맞췄다.
- 봇은 관리자의 말을 스스로 다시 읽어 감독의 후보와 견준다(`src/front-review.ts`). 규칙은 두 번 구현하지 않는다: 한쪽이 더 좁게 읽으면 끝난 리뷰를 버린다.
- **올리브에서 이 파일을 고치면 봇도 함께 고친다.** 두 파일을 다시 가져오고 위 커밋과 아래 SHA-256을 고친다. 봇에서만 고치지 않는다.
- `test/olive-named-pull.test.ts` 가 두 파일의 SHA-256을 아래 목록과 대조하고, 표본 전부를 봇의 읽기로 돌린다.
- 이 대조가 잡지 못하는 것: 올리브의 파일만 바뀌고 여기로 옮기지 않은 것.

```text
70dd5c62b32668746edac58bb18e6f5b7f57042a15aa5225c4b6264f7c1dd561  src/olive-named-pull.ts
102bcfb74d89116d6f862c5919d67257f408d5498dc7b778d82e73db9f2184ca  test/fixtures/olive-named-pull/samples.json
```
