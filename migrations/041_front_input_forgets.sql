BEGIN;
-- 관리자가 "잊어 줘"라고 한 말과 그 말의 사본이 든 말. 감독에 낼 source_forgotten의 작업 행이다. 말 하나가 한 행이다.
-- 행이 있으면 그 말은 감독의 답이나 파일 지우기를 기다리지 않고 바로 어디로도 나가지 않는다(src/front-input-jobs.ts의 withdrawnSql).
-- 글은 없고 ID만 있다. 원문은 원문 보관소에 있고, 이 표에 적는 것만으로는 지워지지 않는다.
-- 시각의 상한은 봇이 틀리지 않게 읽는 가장 큰 정수(2^53-1)다. 더 큰 값은 적히더라도 읽지 못한다.
CREATE TABLE IF NOT EXISTS front_input_forgets (
  job_id text PRIMARY KEY CHECK (job_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  -- 외래 키의 확인이 입력 행을 KEY SHARE로 잠근다. 그 말에서 나온 것을 내보내는 자리는 같은 행을 FOR UPDATE로 잠가(src/front-input-jobs.ts의 lockInput)
  -- 이 기록의 앞이나 뒤 한쪽에만 선다.
  input_job_id text NOT NULL UNIQUE REFERENCES front_input_jobs (job_id),
  -- "잊어 줘"라고 한 글. 글 하나가 사본의 행까지 여럿을 만들어 UNIQUE가 아니다.
  request_message_id text NOT NULL CHECK (request_message_id ~ '^[0-9A-Za-z_-]{1,64}$'),
  -- asked는 관리자가 고른 말, copy는 그 말이나 그 답의 사본이 들어 함께 잊는 말이다(035). 사본으로 적힌 말을 관리자가 고르면 asked로 올린다.
  cause text NOT NULL CHECK (cause IN ('asked','copy')),
  request_digest text NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('open','confirmed')),
  -- recorded는 감독이 확정한 결과다. not_queued는 현관이 적는 끝이다: 입력이 감독 큐에 든 적이 없어 싣지 않았다.
  outcome text CHECK (outcome IN ('recorded','not_queued')),
  -- 마지막으로 실은 봉투의 expires_at. 한 번도 싣지 않았으면 NULL이다.
  last_expires_at bigint CHECK (last_expires_at BETWEEN 0 AND 9007199254740991),
  -- 원문을 두 폴더에서 지운 때와 삭제 원장에 적은 때. 감독의 답과 어느 쪽이 먼저 끝날지 몰라 state와 따로 둔다.
  raw_removed_at bigint CHECK (raw_removed_at BETWEEN 0 AND 9007199254740991),
  ledger_recorded_at bigint CHECK (ledger_recorded_at BETWEEN 0 AND 9007199254740991),
  created_at bigint NOT NULL CHECK (created_at BETWEEN 0 AND 9007199254740991),
  settled_at bigint CHECK (settled_at BETWEEN 0 AND 9007199254740991),
  CHECK ((state = 'confirmed') = (outcome IS NOT NULL)),
  CHECK ((state = 'confirmed') = (settled_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS front_input_forgets_open ON front_input_forgets (created_at) WHERE state = 'open';

-- 033의 작업 표와 같은 규칙이다: 지우지 않고, 식별 칸은 바꾸지 않으며, 확정은 한 번뿐이다. 다른 점은 확정된 뒤에도 지운 때와 원장에 적은 때를
-- 빈 칸에서 한 번 채울 수 있고, cause를 copy에서 asked로 올릴 수 있다는 것이다. 반대로는 내리지 못한다.
-- 함정: 표 소유자가 트리거를 끄거나(ALTER TABLE ... DISABLE TRIGGER) 표를 지우는 것은 막지 못한다.
CREATE OR REPLACE FUNCTION front_input_forgets_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'front_input_forgets_append_only' USING ERRCODE = 'IJ001';
  END IF;
  IF NEW.job_id IS DISTINCT FROM OLD.job_id OR NEW.input_job_id IS DISTINCT FROM OLD.input_job_id
    OR NEW.request_message_id IS DISTINCT FROM OLD.request_message_id OR (NEW.cause IS DISTINCT FROM OLD.cause AND NOT (OLD.cause = 'copy' AND NEW.cause = 'asked'))
    OR NEW.request_digest IS DISTINCT FROM OLD.request_digest OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'front_input_forgets_fixed' USING ERRCODE = 'IJ001';
  END IF;
  IF OLD.state = 'confirmed' AND (NEW.state IS DISTINCT FROM OLD.state OR NEW.outcome IS DISTINCT FROM OLD.outcome
    OR NEW.last_expires_at IS DISTINCT FROM OLD.last_expires_at OR NEW.settled_at IS DISTINCT FROM OLD.settled_at) THEN
    RAISE EXCEPTION 'front_input_forgets_settled' USING ERRCODE = 'IJ001';
  END IF;
  IF (OLD.raw_removed_at IS NOT NULL AND NEW.raw_removed_at IS DISTINCT FROM OLD.raw_removed_at)
    OR (OLD.ledger_recorded_at IS NOT NULL AND NEW.ledger_recorded_at IS DISTINCT FROM OLD.ledger_recorded_at) THEN
    RAISE EXCEPTION 'front_input_forgets_done' USING ERRCODE = 'IJ001';
  END IF;
  IF NEW.last_expires_at IS DISTINCT FROM OLD.last_expires_at
    AND (NEW.last_expires_at IS NULL OR (OLD.last_expires_at IS NOT NULL AND NEW.last_expires_at < OLD.last_expires_at)) THEN
    RAISE EXCEPTION 'front_input_forgets_expiry' USING ERRCODE = 'IJ001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS front_input_forgets_guard ON front_input_forgets;
CREATE TRIGGER front_input_forgets_guard BEFORE UPDATE OR DELETE ON front_input_forgets FOR EACH ROW EXECUTE FUNCTION front_input_forgets_guard();

-- 행 트리거는 TRUNCATE에 걸리지 않는다. 비우면 잊은 말이 다시 나가므로 문장 단위로 거절한다.
CREATE OR REPLACE FUNCTION front_input_forgets_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'front_input_forgets_append_only' USING ERRCODE = 'IJ001';
END $$;
DROP TRIGGER IF EXISTS front_input_forgets_no_truncate ON front_input_forgets;
CREATE TRIGGER front_input_forgets_no_truncate BEFORE TRUNCATE ON front_input_forgets FOR EACH STATEMENT EXECUTE FUNCTION front_input_forgets_no_truncate();

INSERT INTO schema_migrations VALUES (41) ON CONFLICT DO NOTHING;
COMMIT;
