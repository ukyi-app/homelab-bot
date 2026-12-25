BEGIN;
-- 심각 경보의 자동 진단(ALERT_THREADS=diagnose)이 하루에 쓰는 자리와, 그 판단에 드는 값.
-- 자리는 경보 알림을 저장하는 트랜잭션에서 먼저 쓰고, 감독에 보내는 것은 그 커밋 뒤다. 보내지 못해도 자리를 돌려주지 않는다:
-- 돌려주면 실패가 되풀이될 때 하루 상한이 사라진다. 그래서 행을 지우거나 비우면 그날의 상한이 다시 열린다.
-- 상한 5와 3은 src/alert-diagnosis.ts의 ALERT_DIAGNOSIS와 같은 값이고 시험이 대조한다. 코드가 틀려도 여기의 키와 CHECK가 넘는 자리를 거절한다.
-- 스위치가 diagnose가 아닌 배치에서는 아무도 쓰지 않는다(빈 표).

-- 진단 하나가 한 행이다. korea_day는 1970-01-01부터 센 한국 날짜 번호(한국은 서머타임이 없어 늘 UTC+9)이고, 시작 때와 어긋난 날짜에 세지 못하게
-- CHECK가 둘을 묶는다.
CREATE TABLE IF NOT EXISTS alert_diagnoses (
  korea_day integer NOT NULL,
  seq integer NOT NULL CHECK (seq BETWEEN 1 AND 5),
  -- 이 진단을 연 경보 글의 outbox idempotency_key. 스레드를 새로 여는 중이면 스레드 행의 키다.
  post_key text NOT NULL,
  -- 함께 진단할 경보(src/alert-threads.ts의 AlertRecord 배열). 이름, 심각도, 네임스페이스, 받은 때뿐이고 설명과 주소는 없다.
  alerts jsonb NOT NULL CHECK (jsonb_typeof(alerts) = 'array'),
  started_at bigint NOT NULL CHECK (started_at >= 0),
  state text NOT NULL CHECK (state IN ('reserved','submitted','dropped')),
  -- 보내지 않고 끝낸 까닭.
  reason text CHECK (reason ~ '^[a-z_]{1,32}$'),
  -- 감독 입력이 달릴 Discord 글과 그 대화. 보내기 전에 고정해, 보내다 죽어도 다시 뜬 봇이 같은 글로 이어 가게 한다(입력 표의 message_id가
  -- UNIQUE라 입력은 하나다).
  message_id text UNIQUE CHECK (message_id ~ '^[0-9A-Za-z_-]{1,64}$'),
  conversation_id text,
  -- 접수대에 건네는 중이거나, 건넨 뒤 받았는지 모른다. 참인 동안 alerts를 바꾸지 않는다: 보낸 본문과 이 행이 갈라진다.
  sending boolean NOT NULL DEFAULT false,
  settled_at bigint CHECK (settled_at >= 0),
  PRIMARY KEY (korea_day, seq),
  CHECK (korea_day = (started_at + 32400000) / 86400000),
  CHECK ((state = 'reserved') = (settled_at IS NULL)),
  CHECK ((state = 'dropped') = (reason IS NOT NULL)),
  CHECK ((message_id IS NULL) = (conversation_id IS NULL)),
  CHECK (NOT sending OR message_id IS NOT NULL),
  CHECK (state <> 'submitted' OR message_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS alert_diagnoses_started ON alert_diagnoses (started_at);

-- 경보 이름 하나가 그날 쓴 자리. 한 진단에 이름이 여럿이면 이름마다 한 행이다.
CREATE TABLE IF NOT EXISTS alert_diagnosis_names (
  korea_day integer NOT NULL,
  name text NOT NULL CHECK (name ~ '^[A-Za-z][A-Za-z0-9_]{0,99}$'),
  nth integer NOT NULL CHECK (nth BETWEEN 1 AND 3),
  seq integer NOT NULL,
  PRIMARY KEY (korea_day, name, nth),
  UNIQUE (korea_day, seq, name),
  FOREIGN KEY (korea_day, seq) REFERENCES alert_diagnoses (korea_day, seq)
);

-- 진단에 실은 경보의 대상. 같은 이름과 대상을 1시간 안에 다시 진단하지 않으려고 본다. 대상은 경보 라벨에서 좁은 꼴만 받아
-- src/alert-diagnosis.ts의 targetOf가 만든 열쇠이고, 대상 라벨이 없으면 빈 글이다. 올리브나 Discord로 나가지 않는다.
-- post_key는 그 경보의 글이다(alert_diagnoses.post_key와 같은 꼴). 함께 실은 경보는 스레드가 서로 달라, 보내지 못한 것을 저마다의 스레드에 알리는 데 쓴다.
CREATE TABLE IF NOT EXISTS alert_diagnosis_targets (
  korea_day integer NOT NULL,
  seq integer NOT NULL,
  name text NOT NULL CHECK (name ~ '^[A-Za-z][A-Za-z0-9_]{0,99}$'),
  target text NOT NULL CHECK (char_length(target) <= 2000),
  post_key text NOT NULL,
  PRIMARY KEY (korea_day, seq, name, target),
  FOREIGN KEY (korea_day, seq) REFERENCES alert_diagnoses (korea_day, seq)
);

-- Alertmanager 묶음마다 마지막 알림에서 울리고 있던 심각 경보. 묶음이 울림인 채 그 안의 경보 하나가 풀렸다 다시 울린 것을 알아본다.
-- notified는 그 알림을 받은 뒤의 incidents.count다. 지금 값과 다르면 그 사이 적지 못한 알림이 있으므로 이 행을 믿지 않는다.
CREATE TABLE IF NOT EXISTS alert_firing (
  group_key text PRIMARY KEY,
  notified bigint NOT NULL,
  firing jsonb NOT NULL CHECK (jsonb_typeof(firing) = 'array')
);

-- 진단하지 않은 까닭을 그 경보의 스레드에 알릴 일. 경보 글이 나가야 스레드를 알 수 있어 여기 적어 두고, 발송함에 넣는 트랜잭션에서 지운다.
-- 스레드마다 한 번, 하루 한 번은 발송함의 idempotency_key가 지킨다(src/alert-diagnosis-notice.ts).
CREATE TABLE IF NOT EXISTS alert_diagnosis_notices (
  post_key text NOT NULL,
  reason text NOT NULL CHECK (reason ~ '^[a-z_]{1,32}$'),
  created_at bigint NOT NULL CHECK (created_at >= 0),
  PRIMARY KEY (post_key, reason)
);

-- 자동 진단을 언제까지 꺼 두는가. 행이 없거나 until_at이 지났으면 켜져 있다. 끝나는 시각이 없는 끔은 적을 수 없다.
-- 상한 24시간은 src/alert-diagnosis-pause.ts의 ALERT_DIAGNOSIS_PAUSE와 같은 값이고 시험이 대조한다.
CREATE TABLE IF NOT EXISTS alert_diagnosis_pause (
  id integer PRIMARY KEY CHECK (id = 1),
  until_at bigint NOT NULL,
  set_at bigint NOT NULL CHECK (set_at >= 0),
  actor text NOT NULL,
  CHECK (until_at > set_at AND until_at <= set_at + 86400000)
);

-- 자동 진단은 관리자의 말이 아니므로 감독 입력의 출처를 alert로 적는다(olive-control/v2 input_submit의 source).
ALTER TABLE front_input_jobs DROP CONSTRAINT IF EXISTS front_input_jobs_source_check;
ALTER TABLE front_input_jobs ADD CONSTRAINT front_input_jobs_source_check CHECK (source IN ('admin','alert'));

INSERT INTO schema_migrations VALUES (36) ON CONFLICT DO NOTHING;
COMMIT;
