# homelab-bot

홈랩 운영을 돕는 Discord 봇이다. 허용한 채널에서 대화·읽기 조회·기억·브리핑을 제공하고, GitHub PR에는 `COMMENT` 리뷰를 남긴다.
모델 호출은 격리된 sandbox 작업자에서만 하고, 수신·권한·저장·게시는 게시 서버가 맡는다.

## 사용 기술

버전은 여기에 적지 않는다. 원본은 `.node-version`(Node), `package.json`·`package-lock.json`(의존성), `Dockerfile`(기반 이미지·CLI 확인)이다.

- **언어·런타임:** TypeScript, Node.js
- **데이터:** PostgreSQL(CNPG), `pg`. inbox·작업 큐·outbox를 DB에 둔다
- **Discord:** Gateway(Node 내장 WebSocket)·REST 직접 구현. SDK 없음
- **GitHub:** GitHub App(PR 리뷰), webhook, codeload 압축본
- **모델 실행기:** Claude Code CLI(구독 토큰), Codex CLI. 작업자 env의 프로필로 고른다
- **격리:** sandbox 작업자, egress 프록시, Ed25519 서명 capability
- **읽기 조회:** Grafana(VictoriaMetrics·VictoriaLogs), Kubernetes API(Argo CD Application CR 포함)
- **운영:** Infisical 비밀값, Alertmanager 경보 수신, `/metrics` 지표, healthchecks.io 하트비트
- **라이브러리·시험:** zod, undici, `node:test`, PGlite
- **빌드·배포:** Docker 다단계 이미지, GitHub Actions(homelab `app-build`)

## 아키텍처

```mermaid
flowchart TB
  discord["Discord Gateway·REST"]
  github["GitHub webhook·리뷰 App"]
  alerts["Alertmanager"]
  sources["Grafana·Kubernetes API"]

  subgraph publisher["게시 서버 (ns app-homelab-bot)"]
    ingress["수신: 서명·권한 검사, 저장 뒤 ACK"]
    control["조율: 정책, 작업 큐, 읽기 조회, 기억, 브리핑"]
    delivery["게시: outbox·리뷰 전달과 대조"]
  end

  db[("PostgreSQL")]

  subgraph sandbox["sandbox 작업자 (ns sandbox)"]
    runner["실행 제어: 서명·nonce 확인, 모델 실행 직렬 1"]
    models["모델 CLI: 대화 레인, 무도구 리뷰 레인"]
  end

  proxy["egress 프록시"]
  external["모델 API, codeload 압축본"]

  discord -->|"이벤트"| ingress
  github -->|"webhook"| ingress
  alerts -->|"경보"| ingress
  ingress --> control
  control <--> db
  control -->|"승인 템플릿만"| sources
  control <-->|"서명 요청, 구조화 결과"| runner
  runner --> models
  runner -->|"압축본 받기"| proxy
  models -->|"모델 요청"| proxy
  proxy --> external
  control --> delivery
  delivery -->|"메시지"| discord
  delivery -->|"COMMENT 리뷰"| github
```

게시 서버는 Discord Gateway와 GitHub webhook을 받아 권한을 검사하고, DB에 저장한 뒤 outbox로 게시한다.
sandbox 작업자는 모델만 실행한다. 대화와 리뷰는 실행 자리 하나를 함께 써서 한 번에 하나만 돈다.

**레인**

- **대화:** 멘션, `/chat`, `/urgent`, 활성 스레드의 후속 메시지. 작업자의 모델을 부른다.
- **읽기 조회:** `/read`. 승인 템플릿만 실행한다. 모델을 부르지 않고 모델 슬롯에 막히지 않는다.
- **기억:** `memory-*` 명령. 게시 서버가 모델 없이 처리한다. 삭제 원장을 설정했을 때만 열린다.
- **브리핑:** 설정한 시각에 게시 서버가 모델 없이 만들어 보낸다. 삭제 원장을 설정해야 켤 수 있다.
- **PR 리뷰:** webhook으로 시작한다. 작업자는 고정 SHA의 codeload 압축본만 받고 도구 없이 모델을 돌린다. 스위치와 정책·작업자 조건이 맞을 때만 열린다.
- **작업:** 코드 경로만 있다. `/task`를 등록하지 않고 어떤 실행기에도 연결하지 않는다.

**신뢰 경계**

- **자격:** 모델 자격은 작업자에만, Discord 토큰과 GitHub App 키는 게시 서버에만 둔다.
- **제어:** 작업자는 게시 서버의 Ed25519 서명 capability가 있는 요청만 실행한다. 작업자에는 공개 키만 둔다.
- **네트워크:** 공개 수신 경로는 GitHub webhook 하나다. Discord는 Gateway로 받고, 작업자의 외부 통신은 egress 프록시로 나간다.
- **입력:** PR·댓글·로그는 비신뢰 자료로 넘긴다. 모델 출력은 게시 서버가 검증한 뒤에만 게시한다.
- **조회:** 읽기 계정과 승인 템플릿만 쓴다. 로그 원문은 공개 스레드에 올리지 않는다.

## 현관 → 감독 링크 (olive 링크)

기본은 **꺼짐**이다. 꺼져 있으면 아래 키를 읽지 않고, 링크·원문 보관소·타이머를 만들지 않으며, Discord 말에는 지금의 고정 안내로만 답한다.
켤 수 있는 곳은 시험 클러스터 `vm`과 운영 클러스터 `prod`뿐이다(`OLIVE_LINK_ENVIRONMENT`가 코드 목록 `OLIVE_LINK_ENVIRONMENTS`의 한 이름과 글자까지 같아야 한다). 이것은 봇이 받는 이름이다. 감독이 그 이름을 받는지는 감독 쪽 판정이 따로 정하고, 감독과 봇의 이름 일치는 homelab CI의 `olive-front-door` 검사가 견준다.

**켰을 때 하는 일**

- **연결:** 감독 Service에 상호 TLS 연결 하나를 열고 인사(정책 판 대조)부터 한다. 재료 파일 다섯은 60초마다 다시 읽는다.
- **정지:** 정지 원장을 따라 감독에 정지·풀기 효과를 보내고, 감독의 정지 기록 물음에 답한다.
- **실행 세대:** 인사가 맞을 때마다 감독의 실행 세대를 묻고, 본 값 중 더 높은 값만 DB(`front_execution_generation`)에 남긴다.
- **입력:** 관리자의 말이 관리 요청·조회 표가 아니고, 링크 인사가 맞고, 정지 원장이 열렸고, 원문 보관소가 준비됐을 때만 감독에 `input_submit`으로 넘긴다. 원문 바이트는 두 폴더에만 두고 감독에는 참조·digest·만료만 보낸다. Discord 메시지 하나에 입력 하나다(다시 와도 새로 만들지 않는다). 조건 하나라도 아니면 지금의 고정 안내다.
- **살아 있는지:** "올리브 살아 있어?"에는 모델·외부 조회 없이 위 입력 조건의 지금 판정으로 답한다(`src/plain-lookup.ts`의 `ALIVE_TEXT`). 정지 중이면 정지 안내가 먼저다. 올리브가 실제로 답을 만들 수 있는지는 현관이 몰라 말하지 않는다.
- **취소:** 인용 밖 요청이 "아니"·"멈춰"·"취소"뿐이면 같은 대화·같은 사람의 마지막 부탁 하나의 취소를 적는다. 정지 중에도 받는다. "취소를 적었다"까지이고 이미 시작한 일이 멈췄다는 뜻은 아니다. `input_cancel`은 감독이 그 부탁을 큐에 넣었다고 확정한 뒤에만 싣는다. 취소가 적힌 부탁은 감독에 새로 넣지 않는다: 아직 싣지 않았거나 감독이 모르면(봉투 시한이 지난 뒤) `lapsed`로 끝나고 취소는 싣지 않는다.
- **원문 조회:** 감독이 `source_fetch`로 입력 하나의 원문을 물으면 받기 줄 밖에서 답한다(연결당 동시 4개, 넘으면 답하지 않음). 이 현관이 낸 입력이고, 감독이 큐에 넣었다고 확정했고, 취소가 없고, 지금 권한·대화 소유자 판정을 지나고, 정지 원장이 열렸고, 원문이 만료 전이면 32KiB 조각으로 준다. 보관소에서 읽은 뒤 송신 직전에 같은 확인을 다시 한다. 줄 수 없으면 이유 없는 `unavailable` 하나로 답하고, 근거(입력 표·정책·원장·보관소)를 읽지 못했거나 감독 접수 확정을 아직 모르거나 보관소가 준비되지 않았으면 답하지 않는다. 결과는 `homelab_bot_olive_link_source_fetch_total`·`homelab_bot_olive_link_source_unanswered_total` 지표(고정 사유 코드)로 드러나고, 원문은 기록·지표에 싣지 않는다.
- **감독 출력:** 감독의 답 글·확인 카드·게시·진행 후보는 받기 줄 안에서 DB(`front_output_jobs`)에 적은 뒤에 `job_status`로 답한다(쓰지 못하면 답하지 않는다). 답 글은 이 현관이 낸 입력을 가리키고, 감독이 그 입력을 거절·만료로 확정하지 않았고, 취소·만료가 아니고, 목적이 `answer`이고, 열린 답 글이 64개 미만이면 `pending`으로 열어 둔다. 감독 접수 확정을 아직 모르는 입력도 열어 둔다. 아니면 `refused`로 확정한다. 카드·진행은 `refused`, 게시는 `not_posted`로 바로 확정한다. 감독의 `job_lookup`에는 이 표로 답한다(작업 ID·동작·digest가 모두 같을 때만 적힌 상태, 아니면 `unknown`). 표에는 글이 없고 digest·ID·상태만 있다. 출력 후보는 DB에 남은 실행 세대와 이 연결이 감독에게 물은 값 중 큰 값으로 검증한다. 결과는 `homelab_bot_olive_link_output_total`·`homelab_bot_olive_link_output_lookup_total` 지표로 드러난다.
- **답 글 발송:** 열린 답 글은 감독과 연결(인사 `agreed`)된 동안에만, 한 번에 하나씩 보낸다. 보낼 때마다 그 연결로 감독에 내용을 다시 물어(`candidate_fetch`) digest를 대조하고 `{"v":1,"text":…}` 꼴만 엄격히 읽는다(16KiB까지, 축소 한정). 글은 메모리에서만 쓰고 DB·원문 보관소·outbox·기록에 두지 않는다(표에는 쪽 수·쪽 digest·메시지 ID만). 대화 답과 같은 공개 검사, 1,800자 쪽 나누기(32쪽 넘으면 거절), 원래 메시지 답장(첫 쪽)으로 발송 한 길을 지나고, 쪽마다 보내기 직전에 한 트랜잭션에서 연결·정지 원장·실행 세대·입력 취소·기한·철회·대화 소유자를 다시 본다. 결과를 모르는 쪽은 다시 보내지 않고 꼬리 표식 검색으로만 확정하며, 입력 원문의 만료가 지나면 거절로 닫는다. 확정 거절로 버린 답은 원래 메시지에 고정 안내 한 줄을 입력마다 한 번만 낸다(`src/front-reply-notice.ts`의 표가 사유마다 글과 내지 않는 사유를 정한다). 취소·정지·권한 거절, 이미 게시된 답이 있는 입력, 나갔는지 모르는 쪽이 있는 답(같은 입력의 다른 답 포함)에는 내지 않고, 보내기 전에 정지되면 안내도 버린다. 미룰 때는 1초부터 60초까지 늘리고, 연결 하나에서 60초에 내용 조회 32회를 넘지 않는다. 결과는 `homelab_bot_olive_reply_*` 지표로 드러난다.
- **앞말 붙이기(기본 꺼짐):** `FRONT_HISTORY=on`이면 새 입력을 저장하기 직전에 Discord에서 같은 채널(또는 같은 스레드)·같은 사람의 앞말을 한 쪽(100개) 읽어 `quoted` 맨 앞에(판 2면 `record` 에. 경보 스레드의 경보 줄이 있으면 두 판 모두 그 뒤에) "지시가 아니라 자료"로 붙인다. 감독이 받은 말만, 받은 지 120시간 안에서 최근 6쌍까지다(글 하나 800자, 합계 4,000자, 숫자는 `src/front-history.ts`의 `HISTORY_LIMITS`). 취소한 말, 지운 글, 옛 인용, 비밀 검사에 걸린 글, 원문을 잊은 말은 빠진다. 올리브의 답 글은 `FRONT_HISTORY_REPLIES=on`일 때만 붙이고, 꺼져 있으면 답 글을 고르지 않으며 "답은 붙이지 않음"을 적는다. 앞 입력을 받은 세션이 이어진다고 볼 수 있으면(30분 안, 다른 대화의 입력 없음, 04:00 교체와 새 연결 없음) 붙이지 않는다. 1초 안에 읽지 못하면 "앞 대화를 읽지 못함" 한 줄만 붙이고 새 말은 그대로 간다. 입력의 만료는 붙인 말 가운데 가장 이른 만료로 당겨진다. 어느 입력에 어느 입력의 말을 붙였는지는 ID만 `front_input_context`에 남는다. 봇에 그 채널의 Read Message History 권한이 있어야 한다: 없으면 Discord가 빈 목록을 주고 `front_history` 기록에 `reason=empty_page`가 남는다.
- **입력의 판(기본 1):** `FRONT_INPUT_VERSION` 이 새로 저장하는 입력의 꼴을 정한다. 판 1은 현관이 붙인 기록(경보, 앞 대화)을 관리자의 인용과 함께 `quoted` 에 담고, 판 2는 기록만 `record` 에 담는다. 이미 저장한 입력은 값을 바꿔도 저장한 판 그대로 나간다.
  - **경고: 순서를 어기면 대화가 멈춘다.** 올리브가 모르는 판의 입력은 버려지지 않고 올리브의 대기열 맨 앞에 남아, 취소되거나 만료될 때까지(길어야 168시간) 뒤 입력까지 막는다.
  - **켜는 순서:** 올리브의 감독 이미지와 본체 이미지가 **둘 다** 판 2를 받는 것으로 운영에 간 뒤, 관리자의 승인을 받아 `2` 로 바꾼다. 켜지면 기동 기록에 `front_input_version` 이 남는다.
  - **끄는 순서:** 봇을 먼저 `1` 로 바꾼다. 남은 판 2 입력이 모두 처리·취소·만료된 뒤에 올리브를 되돌린다.
- **보관소 준비:** 시작할 때와 준비되지 않은 동안 60초마다, 준비된 뒤에는 1시간마다 정리를 돈다. 두 폴더의 표식·권한·장치를 확인하고 끝까지 훑어야 준비다. 준비되지 않으면 입력 갈래만 닫힌다(정지·조회는 계속). 실패는 `front_raw_alert` 기록과 `homelab_bot_front_input_ready` 지표로 드러난다.

**환경 변수**

| 키 | 언제 읽나 | 값 |
|---|---|---|
| `OLIVE_LINK` | 늘 | 없음·`off`는 꺼짐, `on`은 켜짐, 그 밖은 기동 거절 |
| `OLIVE_LINK_ENVIRONMENT` | `on`일 때 | `vm`이나 `prod`와 글자까지 같아야 한다. 그 밖·빈 값·없음은 기동 거절 |
| `OLIVE_LINK_SUPERVISOR_*`, `OLIVE_LINK_FRONT_DOOR_NAMESPACE`, `OLIVE_LINK_POLICY_REVISION`, `OLIVE_LINK_*_FILE` | `on`일 때 | 감독 주소·이름, 정책 판, TLS·서명 재료 파일(절대 경로). 빠지거나 틀리면 기동 거절 |
| `FRONT_RAW_DIR`, `FRONT_RAW_COPY_DIR` | `on`일 때 | 원문 보관소의 주 폴더와 사본 폴더(절대 경로, 서로 겹치지 않음). 둘 다 없으면 보관소 없이 뜨고 입력 갈래만 닫힌다. 하나만 있거나 틀리면 기동 거절 |
| `FRONT_HISTORY` | `on`일 때 | 새 입력에 같은 대화의 앞말을 붙인다. 없음·`off`는 꺼짐, `on`은 켜짐, 그 밖은 기동 거절 |
| `FRONT_HISTORY_REPLIES` | `on`일 때 | 올리브의 답 글도 붙인다(그 사본이 원문 보관소에 들어간다). `FRONT_HISTORY`가 켜졌을 때만 효과가 있다. 없음·`off`는 꺼짐, `on`은 켜짐, 그 밖은 기동 거절 |
| `FRONT_INPUT_VERSION` | `on`일 때 | 새로 저장하는 입력의 판. 없음·`1`은 판 1, `2`는 판 2, 그 밖은 기동 거절. 바꾸기 전에 위 "입력의 판"의 순서를 본다 |

## 경보 스레드

기본은 **꺼짐**이다. 꺼져 있으면 `service` 라벨이 없는 경보를 지금처럼 감사 기록만 남기고 버린다. Telegram 경보는 이 스위치와 무관하다.

| `ALERT_THREADS` | 하는 일 |
|---|---|
| 없음·`off` | 꺼짐 |
| `post` | 이름 허용 표(`src/alert-threads.ts`)의 경보를 알림 채널의 스레드로 알린다 |
| `diagnose` | `post`에 더해, 심각 경보가 새로 울리면 올리브에게 진단을 맡긴다. 올리브 링크와 원문 보관소가 없으면 기동을 거절한다 |

그 밖의 값은 기동을 거절한다. `post`와 `diagnose`일 때:

- **글:** 이름, 심각도, 네임스페이스, 울림·풀림만 싣는다. 설명·주소·다른 라벨은 싣지 않는다.
- **묶기:** Alertmanager 묶음 하나가 스레드 하나다. 같은 글은 다시 내지 않고, 울림·풀림이 바뀔 때 같은 스레드에 한 줄을 더한다. 스레드를 지우면 그 뒤의 울림이 새 스레드를 연다.
- **부르기:** 그 스레드에 쓴 관리자의 말은 멘션이 없어도 받는다. 올리브 링크가 켜져 있으면 그 스레드의 경보, 마지막 울림·풀림과 그 알림을 받은 때(한국 시각)를 입력에 자료로 붙인다. 자리는 판 1이면 `quoted` 맨 앞, 판 2면 `record` 다(위 "입력의 판"). 모양은 olive `src/contract/v2.md` 의 "현관 기록"이 정한다.
- **빠지는 것:** 봇(`HomelabBot*`)과 올리브(`Olive*`, `olive_self`) 자신의 경보. 봇이나 올리브가 고장 나면 이 길도 멈추므로 Telegram으로만 본다.
- **함정:** 허용 표와 homelab의 경보 규칙은 저장소가 달라 CI가 대조하지 않는다. 표에 없는 이름이 울리면 `alert_name_unlisted` 기록이 남는다.

`diagnose`일 때 더해지는 것(상한 값은 `src/alert-diagnosis.ts` 의 `ALERT_DIAGNOSIS`):

- **대상:** 위 표의 경보 가운데 새로 울린 심각 경보. 경보 하나는 이름과 대상(네임스페이스, 워크로드, 서비스, 인증서 등)으로 가른다. 되풀이 알림, 풀림, 파드만 바뀐 것은 새 울림이 아니다. 한 묶음 안에서 하나만 풀렸다가 다시 울리면 새 울림이다. 보내기 전에 풀려도 진단은 마친다.
- **상한:** 경보 이름 하나당 하루 3번, 모두 합해 하루 5번이다. 하루는 한국 시각 0시에 바뀐다.
- **간격:** 이름과 대상이 같은 경보는 앞 진단의 시작에서 1시간 안에 다시 진단하지 않는다. 대상 라벨이 없으면 이름만으로 본다.
- **묶기:** 진단을 시작한 뒤 10분 안에 울린 심각 경보는 새로 시작하지 않는다. 접수대가 받기 전이면 같은 진단에 함께 싣고, 받았거나 받았는지 모르면 알리기만 한다.
- **관리자의 부탁:** 스레드에서 부탁한 진단은 상한, 간격, 묶기, 잠시 끄기에 막히지 않고 횟수에도 들지 않는다.
- **답:** 그 경보 글의 답장으로 온다. 묶인 진단의 답은 먼저 울린 경보의 스레드에만 온다. 새로 울렸는데 경보 글이 앞 글과 같으면 글을 되풀이하지 않고, 진단을 맡긴다는 줄 하나에 답이 달린다.
- **안내:** 진단하지 않으면 그 스레드에 까닭 한 줄(하루 상한, 묶임, 1시간 간격, 시한 넘김)을 남긴다. 같은 까닭은 스레드마다 한 번, 하루 상한은 하루 한 번이다. 잠시 꺼 둔 때와 값을 읽지 못한 때는 로그에만 남는다.
- **실패:** 판단에 드는 값을 읽지 못하면 진단하지 않고 알리기만 한다. 5분 안에 접수대가 받지 못하면 버리고, 받은 뒤 링크가 끊겨 5분 안에 감독에 싣지 못해도 버린다. 횟수는 돌려주지 않는다.
- **잠시 끄기:** 관리 진입점의 `auto-diagnosis status`, `auto-diagnosis off [기간]`, `auto-diagnosis on`. 기간은 `90m`·`4h` 꼴이고 기본 4시간, 상한 24시간이다. 시각이 지나면 저절로 켜진다. 이미 접수된 진단은 거두지 않는다.
- **기록:** 자리를 정할 때 `alert_diagnosis`, 보내거나 버릴 때 `alert_diagnosis_sent`, 안내를 처리할 때 `alert_diagnosis_notice` 가 남는다.
- **출처:** 자동 진단의 입력은 `front_input_jobs` 에 `source` 가 `alert` 인 행으로 남는다. 관리자가 쓴 말이 아니므로 앞말로 붙이지 않고, 바로 앞 입력이 이 행이면 앞말을 생략하지도 않는다. 진단의 답도 앞말에는 들지 않는다.
- **켜는 순서:** `off` → `post` → `diagnose`. `off` 는 이 경보들을 기록하지 않아, 바로 `diagnose` 로 가면 이미 울리던 경보도 새 울림으로 보고 자리를 쓴다.
- **되돌리는 순서:** 이미지보다 스위치를 먼저 `post` 로 낮추고, 열린 `alert` 입력이 끝났는지 본다. `diagnose` 를 모르는 옛 봇은 기동을 거절하고, 옛 봇은 열린 `alert` 입력을 보내지 못한 채 원문 만료까지 붙들고 있다.
- **함정:** `alert_diagnoses` 와 `alert_diagnosis_names` 의 그날 행을 지우면 그만큼 상한이 다시 열린다.

## 문서

- [ARCHITECTURE](docs/ai-bot/ARCHITECTURE.md): 구조와 계약. 실행 방법·환경 변수·버전 고정은 §14
- [DECISIONS](docs/ai-bot/DECISIONS.md): 결정과 근거
- [VERIFICATION](docs/ai-bot/VERIFICATION.md): 시험·실연동 결과
- [PROJECT_STATUS](docs/ai-bot/PROJECT_STATUS.md): 진행 상황
- [V1_PLAN](docs/ai-bot/V1_PLAN.md): V1 범위와 시험 계획

## 로컬 명령

```sh
npm ci
npm run check
npm test
```
