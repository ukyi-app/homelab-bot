BEGIN;
-- 어느 입력(033)의 원문에 어느 앞 입력의 말을 자료로 붙였는지. 글은 없고 ID만 있다.
-- 앞말을 붙인 원문에는 그 말의 사본이 들어 있다. 말 하나를 잊을 때 사본이 든 입력을 찾는 길은 이 표뿐이다
-- (from_input_job_id로 찾아 그 입력들의 source_ref를 잊는다).
-- 입력 행과 한 문장으로 넣는다(src/front-input-jobs.ts insertInput): 사본이 든 입력 행이 있는데 이 표에 없는 때가 없다.
-- 앞말 붙이기 스위치가 꺼진 배치에서는 아무도 쓰지 않는다(빈 표).
CREATE TABLE IF NOT EXISTS front_input_context (
  input_job_id text NOT NULL REFERENCES front_input_jobs (job_id),
  from_input_job_id text NOT NULL REFERENCES front_input_jobs (job_id),
  -- 그 말에 대한 올리브의 답 글도 붙였는가. 어느 답인지는 front_output_jobs.input_job_id로 찾는다.
  with_reply boolean NOT NULL,
  PRIMARY KEY (input_job_id, from_input_job_id),
  CHECK (input_job_id <> from_input_job_id)
);
CREATE INDEX IF NOT EXISTS front_input_context_from ON front_input_context (from_input_job_id);
-- 취소와 앞말 고르기는 같은 대화·같은 사람의 입력을 실제로 받은 차례(created_at)로 본다. received_at은 붙인 앞말에 맞춰 과거로 당겨질 수 있다.
CREATE INDEX IF NOT EXISTS front_input_jobs_created ON front_input_jobs (channel_id, actor_id, created_at);

-- 행은 더하기만 한다(032~034와 같은 꼴). 지우거나 고치면 사본을 찾지 못한다.
CREATE OR REPLACE FUNCTION front_input_context_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'front_input_context_append_only' USING ERRCODE = 'IJ001';
END $$;
DROP TRIGGER IF EXISTS front_input_context_guard ON front_input_context;
CREATE TRIGGER front_input_context_guard BEFORE UPDATE OR DELETE ON front_input_context FOR EACH ROW EXECUTE FUNCTION front_input_context_append_only();
DROP TRIGGER IF EXISTS front_input_context_no_truncate ON front_input_context;
CREATE TRIGGER front_input_context_no_truncate BEFORE TRUNCATE ON front_input_context FOR EACH STATEMENT EXECUTE FUNCTION front_input_context_append_only();

INSERT INTO schema_migrations VALUES (35) ON CONFLICT DO NOTHING;
COMMIT;
