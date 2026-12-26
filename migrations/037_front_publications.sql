BEGIN;
-- 게시 후보(publication_candidate)를 열어 두고 초안 PR로 확정할 수 있게 034의 제약을 넓힌다. 034가 받던 행은 모두 그대로 맞는다.
-- 게시가 꺼진 배치는 지금처럼 새 칸을 비운 채 not_posted로 바로 확정한 행만 쓴다.
-- 되돌리기: 앞 이미지는 이 이관이 적용된 DB에서도 뜬다(기동은 빠진 이관만 본다). 열린 게시 행은 pending으로 읽고 다루지 않으며, posted로 확정한
-- 게시 행을 물으면 읽지 못한 것으로 보고 답하지 않는다. not_posted라고 틀리게 답하지는 않는다.
-- 함정: 아래 이름은 034가 이름 없이 만든 제약에 PostgreSQL이 차례로 붙인 것이다. 시험이 게시 행의 꼴마다 받는지와 거절하는지를 본다.
ALTER TABLE front_output_jobs
  -- 쓰기를 시작한 저장소의 숫자 ID. 첫 GitHub 쓰기 전에 한 번 적는다. 있으면 브랜치나 PR이 이미 있을 수 있다.
  ADD COLUMN IF NOT EXISTS publish_repo bigint CHECK (publish_repo > 0),
  ADD COLUMN IF NOT EXISTS pr_number integer CHECK (pr_number > 0),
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
    OR (action = 'publication_candidate' AND outcome IN ('posted','not_posted'))),
  ADD CONSTRAINT front_output_jobs_openable CHECK (action IN ('reply_candidate','publication_candidate') OR state = 'confirmed'),
  -- 게시 행은 네 칸을 모두 갖거나(열어 둔 적 있음) 모두 비운다(받자마자 확정).
  ADD CONSTRAINT front_output_jobs_addressed CHECK (CASE action
    WHEN 'reply_candidate' THEN input_job_id IS NOT NULL AND candidate_digest IS NOT NULL AND next_attempt_at IS NOT NULL
    WHEN 'publication_candidate' THEN page_count IS NULL AND num_nulls(input_job_id, candidate_digest, next_attempt_at, deadline_at) IN (0, 4)
      AND (state = 'confirmed' OR input_job_id IS NOT NULL)
    ELSE num_nonnulls(input_job_id, candidate_digest, next_attempt_at, deadline_at, page_count) = 0 END),
  ADD CONSTRAINT front_output_jobs_publication CHECK (
    (publish_repo IS NULL OR (action = 'publication_candidate' AND input_job_id IS NOT NULL))
    AND (pr_number IS NOT NULL) = (action = 'publication_candidate' AND outcome IS NOT DISTINCT FROM 'posted')
    AND (pr_number IS NULL OR publish_repo IS NOT NULL));

INSERT INTO schema_migrations VALUES (37) ON CONFLICT DO NOTHING;
COMMIT;
