# 올리브 변경 묶음 표본 사본

- 원본 저장소: `ukyi-app/olive`
- 원본 커밋: `870837985c9814803ac372cff36f67f3ad58445d`
- 원본 경로: `test/author/fixtures/bundles.json`
- 파일은 바꾸지 않고 바이트 그대로 복사했다. 묶음 16개와 기준 트리의 잎이 있다. 값은 올리브의 제품 코드가 아니라 다른 구현과 진짜 git이 냈다(olive `src/author/bundle.md`).
- 봇은 묶음을 스스로 다시 읽는다(`src/front-publication-bundle.ts`). `test/front-publication.test.ts`가 이 표본으로 받는 묶음과 거절하는 묶음이 올리브와 같은지 본다.
- 묶음의 모양을 바꿀 때는 두 저장소를 함께 고친 뒤 표본을 다시 가져오고 커밋과 아래 SHA-256을 고친다.
- 이 대조가 잡지 못하는 것: 표본에 없는 꼴을 한쪽에서만 다르게 판정하는 것, 올리브의 표본만 바뀌고 여기로 옮기지 않은 것.

```text
dfa39c4bc6cd3a44188b798140f61bf517ed0d0ffc7e5e7cc378bf614467305e  bundles.json
```
