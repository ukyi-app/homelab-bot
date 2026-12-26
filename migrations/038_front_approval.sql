BEGIN;
-- 보호 경로를 건드리는 변경의 확인 카드와, 그 카드에 대한 말로 처리한 관리자 메시지.
-- 승인은 이 표의 행으로만 생긴다. 판정은 src/front-approval.ts의 judgeCardWord이고 여기의 CHECK와 트리거는 코드가 틀려도 시한과 한 번만 쓰기를 지키는 받침이다.
-- 글, 파일 이름, 변경 제목은 두지 않는다. 카드 글은 발송함(outbox)에만 있고 다른 글과 같은 기한에 지워진다.
-- 카드의 Discord 메시지 ID도 따로 두지 않는다: idempotency_key가 'approval-card:' || card_job_id인 발송함 행의 external_id다.
-- 스위치(FRONT_APPROVAL)가 꺼진 봇은 기동 때 남은 열린 카드를 닫기만 한다. 켠 적이 없으면 빈 표 그대로다.
CREATE TABLE IF NOT EXISTS front_approval_cards (
  -- 감독의 approval_card_request job_id. 같은 부탁이 다시 와도 카드는 하나다.
  card_job_id text PRIMARY KEY CHECK (card_job_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  -- 이 변경을 부탁한 입력. 그 부탁이 취소되면 카드도 무효다.
  input_job_id text NOT NULL REFERENCES front_input_jobs (job_id),
  channel_id text NOT NULL CHECK (channel_id ~ '^[0-9A-Za-z_-]{1,64}$'),
  actor_id text NOT NULL CHECK (actor_id ~ '^[0-9A-Za-z_-]{1,64}$'),
  repository text NOT NULL CHECK (repository ~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$'),
  file_count integer NOT NULL CHECK (file_count >= 1),
  -- 카드가 보여 준 후보의 지문과, 같은 일의 지금 후보의 지문. 다르면 무효이고 다시 같아지지 않는다(트리거).
  subject text NOT NULL CHECK (subject ~ '^[0-9a-f]{64}$'),
  subject_now text NOT NULL CHECK (subject_now ~ '^[0-9a-f]{64}$'),
  stop_generation bigint NOT NULL CHECK (stop_generation >= 0 AND stop_generation <= 9007199254740991),
  created_at bigint NOT NULL CHECK (created_at >= 0),
  -- 24시간과 아래의 10분은 src/front-approval.ts의 APPROVAL과 같은 값이고 시험이 대조한다.
  expires_at bigint NOT NULL CHECK (expires_at = created_at + 86400000),
  state text NOT NULL CHECK (state IN ('waiting','approved','spent','declined','closed')),
  closed_reason text CHECK (closed_reason ~ '^[a-z_]{1,32}$'),
  -- 승인한 메시지. 메시지 하나는 카드 하나만 승인한다.
  approved_message_id text UNIQUE CHECK (approved_message_id ~ '^[0-9]{1,20}$'),
  approved_at bigint CHECK (approved_at >= created_at AND approved_at < expires_at),
  settled_at bigint CHECK (settled_at >= 0),
  CHECK ((approved_at IS NULL) = (approved_message_id IS NULL)),
  CHECK (state <> 'waiting' OR approved_at IS NULL),
  CHECK (state NOT IN ('approved','spent') OR approved_at IS NOT NULL),
  CHECK ((state IN ('waiting','approved')) = (settled_at IS NULL)),
  CHECK (state <> 'spent' OR (settled_at < approved_at + 600000 AND settled_at >= approved_at AND subject_now = subject)),
  CHECK ((state = 'closed') = (closed_reason IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS front_approval_cards_open ON front_approval_cards (channel_id) WHERE state IN ('waiting','approved');
-- 같은 일(부탁과 저장소)의 열린 카드는 하나다. 새 카드는 앞 카드를 닫은 뒤에만 들어간다.
CREATE UNIQUE INDEX IF NOT EXISTS front_approval_cards_open_work ON front_approval_cards (input_job_id, repository) WHERE state IN ('waiting','approved');
CREATE INDEX IF NOT EXISTS front_approval_cards_work ON front_approval_cards (input_job_id, repository, created_at);

CREATE OR REPLACE FUNCTION front_approval_cards_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state NOT IN ('waiting','approved') THEN
    RAISE EXCEPTION 'front_approval_cards_settled' USING ERRCODE = 'AC001';
  END IF;
  IF (NEW.card_job_id, NEW.input_job_id, NEW.channel_id, NEW.actor_id, NEW.repository, NEW.file_count, NEW.subject, NEW.stop_generation, NEW.created_at, NEW.expires_at)
    IS DISTINCT FROM (OLD.card_job_id, OLD.input_job_id, OLD.channel_id, OLD.actor_id, OLD.repository, OLD.file_count, OLD.subject, OLD.stop_generation, OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'front_approval_cards_identity' USING ERRCODE = 'AC001';
  END IF;
  IF OLD.approved_at IS NOT NULL AND (NEW.approved_at, NEW.approved_message_id) IS DISTINCT FROM (OLD.approved_at, OLD.approved_message_id) THEN
    RAISE EXCEPTION 'front_approval_cards_approved_once' USING ERRCODE = 'AC001';
  END IF;
  IF OLD.subject_now <> OLD.subject AND NEW.subject_now <> OLD.subject_now THEN
    RAISE EXCEPTION 'front_approval_cards_changed' USING ERRCODE = 'AC001';
  END IF;
  IF (NEW.state = 'waiting' AND OLD.state <> 'waiting') OR (NEW.state = 'spent' AND OLD.state <> 'approved') THEN
    RAISE EXCEPTION 'front_approval_cards_transition' USING ERRCODE = 'AC001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS front_approval_cards_guard ON front_approval_cards;
CREATE TRIGGER front_approval_cards_guard BEFORE UPDATE ON front_approval_cards FOR EACH ROW EXECUTE FUNCTION front_approval_cards_guard();

-- 열린 카드가 있을 때 온 카드의 낱말 하나가 한 행이다. Discord가 같은 메시지를 다시 주면 그사이 카드나 시계가 바뀌었어도 다시 판정하지 않는다.
-- result가 plain이면 카드에 대한 말이 아니라고 보고 보통 말로 넘긴 것이다(부르지 않은 글이라 무시한 것 포함).
CREATE TABLE IF NOT EXISTS front_approval_words (
  message_id text PRIMARY KEY CHECK (message_id ~ '^[0-9]{1,20}$'),
  card_job_id text REFERENCES front_approval_cards (card_job_id),
  result text NOT NULL CHECK (result ~ '^[a-z_]{1,32}$'),
  created_at bigint NOT NULL CHECK (created_at >= 0)
);

INSERT INTO schema_migrations VALUES (38) ON CONFLICT DO NOTHING;
COMMIT;
