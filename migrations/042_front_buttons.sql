BEGIN;
-- 의견 버튼과 지우기 확인 버튼의 기록. 글은 두지 않고 ID, 상태, 시각만 둔다. 두 스위치(FRONT_FEEDBACK, FRONT_ERASE_ASK)가 꺼진 봇은 여기서 만드는 표와 칸을 쓰지 않는다.
-- 앞 이미지는 모르는 칸과 표를 읽지 않아 그대로 뜬다.
-- 이관이 도는 동안에도 앞 봇이 두 작업 표를 함께 쓴다. 한 트랜잭션이 둘 다 잠그면 입력을 쥔 봇의 취소와 서로 기다리고, 실패한 취소는 다시 오지 않는다. 그래서 한 트랜잭션은 둘 중 한 표만 잠근다.
-- 외래 키를 다는 것도 가리킨 표의 쓰기를 막는 잠금이다.
-- 버전은 맨 끝에 적는다. 중간에 멈추면 처음부터 다시 돈다.
-- 읽기까지 막는 잠금이라 행을 훑지 않게 CHECK는 NOT VALID로 더한다.
ALTER TABLE front_output_jobs
  DROP CONSTRAINT IF EXISTS front_output_jobs_outcomes,
  ADD CONSTRAINT front_output_jobs_outcomes CHECK (outcome IS NULL
    OR (action = 'reply_candidate' AND outcome IN ('posted','refused'))
    OR (action = 'approval_card_request' AND outcome IN ('shown','refused'))
    OR (action = 'progress_update' AND outcome = 'refused')
    OR (action = 'publication_candidate' AND outcome IN ('posted','not_posted'))) NOT VALID;
COMMIT;
BEGIN;
-- 그 말이 답장한 글의 ID. 답장이 아니면 'none'. NULL은 모름이다: 지우기 확인이 꺼진 봇이 적었거나 Discord가 가리킨 글을 주지 않았다.
ALTER TABLE front_input_jobs ADD COLUMN IF NOT EXISTS reply_to_message_id text;
COMMIT;
BEGIN;
CREATE TABLE IF NOT EXISTS front_feedback (
  job_id text PRIMARY KEY REFERENCES front_output_jobs (job_id),
  verdict text NOT NULL CHECK (verdict IN ('good','bad')),
  pressed_at bigint NOT NULL CHECK (pressed_at BETWEEN 0 AND 9007199254740991)
);
CREATE TABLE IF NOT EXISTS front_erase_asks (
  card_job_id text PRIMARY KEY REFERENCES front_output_jobs (job_id),
  -- 지워 달라고 한 말. 부탁 하나에 확인 글은 하나다. 입력 표를 가리키는 외래 키는 다음 트랜잭션이 단다.
  input_job_id text NOT NULL UNIQUE,
  target_job_id text NOT NULL,
  -- 마지막으로 보여 준 회차에서 함께 지워질 입력의 ID(대상 포함).
  shown_ids text[] NOT NULL CHECK (cardinality(shown_ids) >= 1),
  seq integer NOT NULL DEFAULT 1 CHECK (seq BETWEEN 1 AND 99),
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting','erased','kept','expired','already')),
  created_at bigint NOT NULL CHECK (created_at BETWEEN 0 AND 9007199254740991),
  closed_at bigint CHECK (closed_at BETWEEN 0 AND 9007199254740991),
  CHECK ((state = 'waiting') = (closed_at IS NULL))
);
CREATE INDEX IF NOT EXISTS front_erase_asks_waiting ON front_erase_asks (created_at) WHERE state = 'waiting';
COMMIT;
BEGIN;
ALTER TABLE front_erase_asks
  DROP CONSTRAINT IF EXISTS front_erase_asks_input_job_id_fkey,
  DROP CONSTRAINT IF EXISTS front_erase_asks_target_job_id_fkey,
  ADD CONSTRAINT front_erase_asks_input_job_id_fkey FOREIGN KEY (input_job_id) REFERENCES front_input_jobs (job_id),
  ADD CONSTRAINT front_erase_asks_target_job_id_fkey FOREIGN KEY (target_job_id) REFERENCES front_input_jobs (job_id);
COMMIT;
BEGIN;
ALTER TABLE front_output_jobs VALIDATE CONSTRAINT front_output_jobs_outcomes;
INSERT INTO schema_migrations VALUES (42) ON CONFLICT DO NOTHING;
COMMIT;
