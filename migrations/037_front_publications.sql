BEGIN;
-- 게시 후보(publication_candidate)를 열어 두고 초안 PR로 확정할 수 있게 034의 제약을 넓힌다. 034가 받던 행은 모두 그대로 맞는다.
-- 게시가 꺼진 배치는 새 칸을 모두 비운 채 not_posted로 바로 확정한 행만 쓴다.
-- 되돌리기: 034까지만 아는 이미지도 이 이관이 적용된 DB에서 뜬다(기동은 빠진 이관만 본다). 열린 게시 행은 pending으로 읽고 다루지 않지만, posted로
-- 확정한 게시 행을 물으면 읽지 못한 것으로 보고 답하지 않는다. 그래서 게시를 켠 뒤에 되돌릴 이미지는 pr_number를 읽는 것(front-replies.ts)이어야 한다.
-- 함정: 아래에서 지우는 이름은 034가 이름 없이 만든 제약에 PostgreSQL이 차례로 붙인 것이다. 시험이 게시 행의 꼴마다 받는지와 거절하는지를 본다.
-- 앞 트랜잭션은 읽기까지 막는 잠금을 잡으므로 행을 훑는 일을 넣지 않는다: 칸에 CHECK나 기본값을 달지 않고, 새 제약은 NOT VALID로 더한다.
-- NOT VALID여도 새로 쓰는 행은 바로 검사한다. 이미 있는 행의 검증은 읽기와 쓰기를 막지 않는 뒤 트랜잭션이 한다.
ALTER TABLE front_output_jobs
  -- 이 행이 PR을 만들 차례를 얻은 저장소의 숫자 ID. 첫 GitHub 쓰기 전에 적는다. PR 요청을 시작하지 못한 행을 다시 고르면 비운다.
  ADD COLUMN IF NOT EXISTS publish_repo bigint,
  ADD COLUMN IF NOT EXISTS pr_number integer,
  -- 후보를 만든 실행의 ID. 공개되는 글에 섞였는지 대조할 때만 쓴다. 후보가 싣지 않으면 비어 있다.
  ADD COLUMN IF NOT EXISTS run_id text,
  -- 한 시도의 선점. 고를 때마다 attempts가 1 오르고, 그 번호가 뒤의 쓰기와 확정이 자기 것인지 가른다. 이 시각까지는 다른 시도가 고르지 못한다.
  ADD COLUMN IF NOT EXISTS lease_until bigint,
  -- PR 요청을 시작한 때와 그 요청이 실을 커밋. 보내기 직전에 함께 적는다. 있으면 PR이 있을 수 있어 새로 만들지 않고 찾기만 한다.
  ADD COLUMN IF NOT EXISTS pull_started_at bigint,
  ADD COLUMN IF NOT EXISTS head_sha text,
  DROP CONSTRAINT IF EXISTS front_output_jobs_check2,
  DROP CONSTRAINT IF EXISTS front_output_jobs_check3,
  DROP CONSTRAINT IF EXISTS front_output_jobs_check4,
  DROP CONSTRAINT IF EXISTS front_output_jobs_check5,
  DROP CONSTRAINT IF EXISTS front_output_jobs_check7,
  DROP CONSTRAINT IF EXISTS front_output_jobs_check8,
  DROP CONSTRAINT IF EXISTS front_output_jobs_outcomes,
  DROP CONSTRAINT IF EXISTS front_output_jobs_openable,
  DROP CONSTRAINT IF EXISTS front_output_jobs_addressed,
  DROP CONSTRAINT IF EXISTS front_output_jobs_publication,
  ADD CONSTRAINT front_output_jobs_outcomes CHECK (outcome IS NULL
    OR (action = 'reply_candidate' AND outcome IN ('posted','refused'))
    OR (action IN ('approval_card_request','progress_update') AND outcome = 'refused')
    OR (action = 'publication_candidate' AND outcome IN ('posted','not_posted'))) NOT VALID,
  ADD CONSTRAINT front_output_jobs_openable CHECK (action IN ('reply_candidate','publication_candidate') OR state = 'confirmed') NOT VALID,
  -- 게시 행은 네 칸을 모두 갖거나(열어 둔 적 있음) 모두 비운다(받자마자 확정).
  ADD CONSTRAINT front_output_jobs_addressed CHECK (CASE action
    WHEN 'reply_candidate' THEN input_job_id IS NOT NULL AND candidate_digest IS NOT NULL AND next_attempt_at IS NOT NULL
    WHEN 'publication_candidate' THEN page_count IS NULL AND num_nulls(input_job_id, candidate_digest, next_attempt_at, deadline_at) IN (0, 4)
      AND (state = 'confirmed' OR input_job_id IS NOT NULL)
    ELSE num_nonnulls(input_job_id, candidate_digest, next_attempt_at, deadline_at, page_count) = 0 END) NOT VALID,
  ADD CONSTRAINT front_output_jobs_publication CHECK (
    ((action = 'publication_candidate' AND input_job_id IS NOT NULL) OR num_nonnulls(publish_repo, pr_number, run_id, lease_until, pull_started_at, head_sha) = 0)
    AND (pr_number IS NOT NULL) = (action = 'publication_candidate' AND outcome IS NOT DISTINCT FROM 'posted')
    AND (publish_repo IS NOT NULL OR num_nonnulls(pr_number, pull_started_at) = 0)
    AND num_nulls(pull_started_at, head_sha) IN (0, 2)
    AND (state = 'open' OR lease_until IS NULL)
    AND publish_repo > 0 AND pr_number > 0 AND lease_until >= 0 AND pull_started_at >= 0 AND head_sha ~ '^[0-9a-f]{40}$'
    AND run_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') NOT VALID;
COMMIT;

BEGIN;
ALTER TABLE front_output_jobs
  VALIDATE CONSTRAINT front_output_jobs_outcomes,
  VALIDATE CONSTRAINT front_output_jobs_openable,
  VALIDATE CONSTRAINT front_output_jobs_addressed,
  VALIDATE CONSTRAINT front_output_jobs_publication;

INSERT INTO schema_migrations VALUES (37) ON CONFLICT DO NOTHING;
COMMIT;
