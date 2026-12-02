BEGIN;
-- 현관 링크가 감독에 낸 정지 묶음 효과(stop_prepare·stop_commit·release_prepare·release_commit) 하나가 한 행이다.
-- 효과를 싣기 전에 행(고정 job_id)을 먼저 적어, 재연결·재시작 뒤에도 같은 job_id로 job_lookup을 묻는다(v2 "작업 ID와 조회").
-- 쓰는 곳은 둘이다: 풀기 시도의 release_prepare 행은 관리 진입점(created_by cli)이, 나머지는 링크(olive_link)가 쓴다.
-- 링크는 감독의 release_commit 결과가 released로 확정된 뒤에만 정지 원장에 released를 적는다(원장 쓰기는 stop-ledger.ts).
-- 원장(front_stop_ledger)과 외래 키를 두지 않는다: 원장은 세대 하나에 행이 여럿이라 가리킬 행이 없고, 외래 키는 원장에 잠금을 더한다.
-- 스위치가 꺼진 배치에서는 이 표에 아무도 쓰지 않는다(빈 표).
CREATE TABLE IF NOT EXISTS front_link_jobs (
  job_id text PRIMARY KEY CHECK (job_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  action text NOT NULL CHECK (action IN ('stop_prepare','stop_commit','release_prepare','release_commit')),
  stop_generation bigint NOT NULL CHECK (stop_generation >= 1 AND stop_generation <= 9007199254740991),
  -- 같은 세대 쌍의 별개 풀기 시도 번호. 정지 둘은 늘 1이다.
  attempt integer NOT NULL CHECK (attempt >= 1),
  execution_generation bigint CHECK (execution_generation >= 2 AND execution_generation <= 9007199254740991),
  -- 효과 본문의 digest. job_lookup과 job_status 대조 칸이라 재전달도 같은 값이다.
  request_digest text NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('open','confirmed')),
  outcome text,
  prepared_execution_generation bigint CHECK (prepared_execution_generation >= 2 AND prepared_execution_generation <= 9007199254740991),
  -- 마지막으로 실은 봉투의 expires_at. 같은 세대 쌍의 새 풀기 시도는 앞 시도의 이 시각이 지난 뒤에만 연다.
  last_expires_at bigint CHECK (last_expires_at >= 0),
  created_by text NOT NULL CHECK (created_by IN ('cli','olive_link')),
  created_at bigint NOT NULL CHECK (created_at >= 0),
  settled_at bigint CHECK (settled_at >= 0),
  -- 두 쓰는 쪽이 같은 단계를 두 번 만들지 못하게 한다.
  UNIQUE (stop_generation, action, attempt),
  CHECK ((action = 'release_commit') = (execution_generation IS NOT NULL)),
  CHECK (action IN ('release_prepare','release_commit') OR attempt = 1),
  CHECK ((state = 'confirmed') = (outcome IS NOT NULL)),
  CHECK ((state = 'confirmed') = (settled_at IS NOT NULL)),
  CHECK (outcome IS NULL OR (action = 'stop_prepare' AND outcome = 'prepared') OR (action = 'stop_commit' AND outcome = 'stopped')
    OR (action = 'release_prepare' AND outcome IN ('prepared','refused')) OR (action = 'release_commit' AND outcome IN ('released','refused'))),
  CHECK ((action = 'release_prepare' AND outcome IS NOT DISTINCT FROM 'prepared') = (prepared_execution_generation IS NOT NULL))
);

-- 행은 지우지 않고, 식별 칸은 바꾸지 않으며, 확정된 행은 어느 칸도 바뀌지 않는다. 허용되는 바뀜은 open 행의 last_expires_at 올림과
-- open → confirmed 한 번뿐이다(감독 장부의 같은 뜻 표와 같은 규칙).
-- 함정: 표 소유자가 트리거를 끄거나(ALTER TABLE ... DISABLE TRIGGER) 표를 지우는 것은 막지 못한다.
CREATE OR REPLACE FUNCTION front_link_jobs_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'front_link_jobs_append_only' USING ERRCODE = 'LJ001';
  END IF;
  IF OLD.state = 'confirmed' THEN
    RAISE EXCEPTION 'front_link_jobs_settled' USING ERRCODE = 'LJ001';
  END IF;
  IF NEW.job_id IS DISTINCT FROM OLD.job_id OR NEW.action IS DISTINCT FROM OLD.action OR NEW.stop_generation IS DISTINCT FROM OLD.stop_generation
    OR NEW.attempt IS DISTINCT FROM OLD.attempt OR NEW.execution_generation IS DISTINCT FROM OLD.execution_generation
    OR NEW.request_digest IS DISTINCT FROM OLD.request_digest OR NEW.created_by IS DISTINCT FROM OLD.created_by
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'front_link_jobs_fixed' USING ERRCODE = 'LJ001';
  END IF;
  IF NEW.last_expires_at IS DISTINCT FROM OLD.last_expires_at
    AND (NEW.last_expires_at IS NULL OR (OLD.last_expires_at IS NOT NULL AND NEW.last_expires_at < OLD.last_expires_at)) THEN
    RAISE EXCEPTION 'front_link_jobs_expiry' USING ERRCODE = 'LJ001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS front_link_jobs_guard ON front_link_jobs;
CREATE TRIGGER front_link_jobs_guard BEFORE UPDATE OR DELETE ON front_link_jobs FOR EACH ROW EXECUTE FUNCTION front_link_jobs_guard();
-- 행 트리거는 TRUNCATE에 걸리지 않는다. 비운 표는 링크가 같은 단계를 새 job_id로 다시 내게 하므로 문장 단위로 거절한다.
CREATE OR REPLACE FUNCTION front_link_jobs_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'front_link_jobs_append_only' USING ERRCODE = 'LJ001';
END $$;
DROP TRIGGER IF EXISTS front_link_jobs_no_truncate ON front_link_jobs;
CREATE TRIGGER front_link_jobs_no_truncate BEFORE TRUNCATE ON front_link_jobs FOR EACH STATEMENT EXECUTE FUNCTION front_link_jobs_no_truncate();

INSERT INTO schema_migrations VALUES (32) ON CONFLICT DO NOTHING;
COMMIT;
