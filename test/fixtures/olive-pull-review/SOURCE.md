# 올리브 PR 리뷰 내용 표본 사본

- 원본 저장소: `ukyi-app/olive`
- 원본 경로: `contracts/fixtures/pull-review/samples.json`
- 파일은 바꾸지 않고 바이트 그대로 복사했다. 꼴은 올리브의 `src/contract/v2.md` "PR 리뷰 내용 v1"이 정한다.
- 봇은 내용을 스스로 다시 읽는다(`src/front-review-content.ts`). `test/front-review.test.ts`가 이 표본으로 받는 것과 거절하는 것이 올리브와 같은지 본다.
- 꼴을 바꿀 때는 두 저장소를 함께 고친 뒤 표본을 다시 가져오고 아래 SHA-256을 고친다.
- 이 대조가 잡지 못하는 것: 표본에 없는 꼴을 한쪽에서만 다르게 판정하는 것, 올리브의 표본만 바뀌고 여기로 옮기지 않은 것.

```text
c23295abfb0bf3509f4ac46570470ee3ba6201812af9771b492402f8d9ecad7a  samples.json
```
