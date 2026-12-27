BEGIN;
-- 올리브가 낸 PR 리뷰 후보(front_output_jobs의 게시 행 가운데 kind가 pull_request_review인 것)의 진행. 행이 있으면 그 게시 행은 리뷰다.
-- 선점과 미룸을 여기에 따로 둔다: front_output_jobs의 lease_until로 고르는 변경 게시기(front-publication.ts)는 후보의 종류를 모르므로, 리뷰 행의 그
-- 칸은 끝날 때까지 지나지 않는 값으로 채워 두고(front-replies.ts의 REVIEW_HELD_UNTIL) 리뷰 게시기(front-review.ts)는 이 표로만 고른다.
-- 이 표를 모르는 앞 이미지도 이 DB에서 뜬다. 열린 리뷰 행은 고르지 않고 pending으로 답한다.
-- 지적의 글과 파일 이름은 두지 않는다. 다시 떠도 필요한 저장소, 번호, 커밋, 판정, 수만 있다.
CREATE TABLE IF NOT EXISTS front_reviews (
  -- front_output_jobs.job_id. 두 행은 한 트랜잭션에서 넣는다. 외래 키를 걸면 이관이 그 표의 쓰기를 막으므로 걸지 않는다.
  job_id text PRIMARY KEY CHECK (job_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  -- 고를 때마다 1 오른다. 뒤의 쓰기와 확정이 자기 시도의 것인지 이 번호로 가른다.
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_until bigint CHECK (lease_until >= 0),
  next_attempt_at bigint NOT NULL CHECK (next_attempt_at >= 0),
  retry_reason text CHECK (retry_reason ~ '^[a-z_]{1,32}$'),
  retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  -- 거짓이면 GitHub이 줄 댓글을 받지 않아 모든 지적을 본문에 싣는다.
  inline boolean NOT NULL DEFAULT true,
  repository text CHECK (repository ~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$'),
  repo_id bigint CHECK (repo_id > 0),
  pr_number integer CHECK (pr_number > 0),
  -- 리뷰를 단 커밋. 답을 잃은 뒤 PR의 머리가 바뀌어도 이 커밋의 리뷰를 찾는다.
  head_commit text CHECK (head_commit ~ '^[0-9a-f]{40}$'),
  verdict text CHECK (verdict IN ('pass','changes_requested','cannot_review')),
  p0 integer CHECK (p0 >= 0),
  p1 integer CHECK (p1 >= 0),
  p2 integer CHECK (p2 >= 0),
  p3 integer CHECK (p3 >= 0),
  -- 리뷰 요청을 시작한 때. 보내기 직전에 적는다. 있으면 리뷰가 달렸을 수 있어 다시 보내지 않고 찾기만 한다.
  started_at bigint CHECK (started_at >= 0),
  CHECK (num_nulls(repository, repo_id, pr_number, head_commit, verdict, p0, p1, p2, p3) IN (0, 9)),
  CHECK (started_at IS NULL OR repository IS NOT NULL)
);

INSERT INTO schema_migrations VALUES (39) ON CONFLICT DO NOTHING;
COMMIT;
