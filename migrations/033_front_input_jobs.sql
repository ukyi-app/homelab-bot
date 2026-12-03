BEGIN;
-- 현관 링크가 감독에 낸 입력 묶음 효과(input_submit·input_cancel)의 작업 행과, 현관이 감독에게서 본 실행 세대 하나.
-- 효과를 싣기 전에 행(고정 job_id)을 먼저 적어, 재연결·재시작 뒤에도 같은 본문을 다시 싣거나 같은 job_id로 job_lookup을 묻는다(v2 "작업 ID와 조회").
-- 원문은 이 표에 없다. 원문 바이트는 원문 보관소(두 폴더)에만 있고 여기에는 보관소가 발행한 참조·digest·만료만 둔다(D-201).
-- 스위치가 꺼진 배치에서는 아무도 쓰지 않는다(빈 표).

-- 입력 하나 = Discord 메시지 하나 = 한 행(message_id UNIQUE). 같은 메시지가 다시 오면(Gateway 재전달, 재시작 뒤 대조) 새 행·새 원문을 만들지 않고
-- 이 행의 job_id·참조·digest·만료를 그대로 쓴다. 본문(job_id, stop_generation, source, source_ref)은 첫 배정 때 굳는다:
-- 재전달은 같은 본문이고, 정지 세대가 바뀐 뒤에는 옛 본문이 계약에서 거절되므로 같은 job_id·request_digest의 job_lookup으로만 묻는다.
-- outcome: queued·refused는 감독이 확정한 결과, lapsed는 현관이 적는 끝이다(세대가 바뀌었거나 원문이 전송 여유 안으로 들어왔거나 취소가 적혀
-- 다시 보내지 않고, 감독도 그 작업을 모른다고 답했으며 실은 봉투가 모두 시한을 지났다. 한 번도 싣지 않았으면 물을 것 없이 lapsed다).
CREATE TABLE IF NOT EXISTS front_input_jobs (
  job_id text PRIMARY KEY CHECK (job_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  message_id text NOT NULL UNIQUE CHECK (message_id ~ '^[0-9A-Za-z_-]{1,64}$'),
  -- 받은 대화 범위(src/contracts.ts Scope의 네 칸과 같다)와 보낸 사람. 원문 조회 응답이 다른 표나 Discord 없이 이 행만으로 Scope를 다시 만들어
  -- 지금 입구와 같은 권한 검사(src/policy.ts authorize)를 하게 둔다. 취소는 channel_id·actor_id로 같은 대화·같은 사람의 입력을 고른다.
  guild_id text CHECK (guild_id ~ '^[0-9A-Za-z_-]{1,64}$'),
  channel_id text NOT NULL CHECK (channel_id ~ '^[0-9A-Za-z_-]{1,64}$'),
  parent_id text CHECK (parent_id ~ '^[0-9A-Za-z_-]{1,64}$'),
  scope_kind text NOT NULL CHECK (scope_kind IN ('thread','channel','dm')),
  actor_id text NOT NULL CHECK (actor_id ~ '^[0-9A-Za-z_-]{1,64}$'),
  -- 지금은 관리자 요청만 낸다. 경보 출처 입력은 이 조각 밖이라 넓힐 때 CHECK를 바꾸는 이관을 둔다.
  source text NOT NULL CHECK (source IN ('admin')),
  source_ref text NOT NULL UNIQUE CHECK (source_ref ~ '^front-raw/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  source_digest text NOT NULL CHECK (source_digest ~ '^[0-9a-f]{64}$'),
  received_at bigint NOT NULL CHECK (received_at >= 0 AND received_at <= 9007199254740991 - 604800000),
  -- 원문 보관소의 만료와 같은 값(받은 때 + 정확히 168시간, D-22). 봉투의 source_ref.expires_at이 이 값이다.
  expires_at bigint NOT NULL CHECK (expires_at = received_at + 604800000),
  -- 본문에 실은 정지 세대(첫 배정 때 원장의 지금 세대). 0은 원장 기록 없음(첫 설치)이다.
  stop_generation bigint NOT NULL CHECK (stop_generation >= 0 AND stop_generation <= 9007199254740991),
  request_digest text NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('open','confirmed')),
  outcome text CHECK (outcome IN ('queued','refused','lapsed')),
  -- 마지막으로 실은 봉투의 expires_at. 한 번도 싣지 않았으면 NULL이다.
  last_expires_at bigint CHECK (last_expires_at >= 0),
  created_at bigint NOT NULL CHECK (created_at >= 0),
  settled_at bigint CHECK (settled_at >= 0),
  CHECK ((state = 'confirmed') = (outcome IS NOT NULL)),
  CHECK ((state = 'confirmed') = (settled_at IS NOT NULL)),
  -- 종류와 빈 칸의 짝은 권한 검사가 받아들이는 꼴과 같다: DM만 서버가 없고, 스레드만 부모 채널이 있다. 입력은 그 검사를 지난 말에서만 배정된다.
  CHECK ((scope_kind = 'dm') = (guild_id IS NULL)),
  CHECK ((scope_kind = 'thread') = (parent_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS front_input_jobs_open ON front_input_jobs (created_at) WHERE state = 'open';
CREATE INDEX IF NOT EXISTS front_input_jobs_conversation ON front_input_jobs (channel_id, actor_id, received_at);

-- 취소 하나 = 한 행. 입력 행에 끼우지 않는다: 입력 행은 확정되면 어느 칸도 바뀌지 않는데, 취소는 입력이 확정된 뒤에도 온다.
-- 입력 하나에 취소는 하나다(input_job_id UNIQUE). 같은 메시지의 재전달도 새 행을 만들지 않는다(message_id UNIQUE).
-- 취소는 입력이 queued로 확정된 뒤에만 싣고, outcome은 그때 감독이 확정한 결과다. cancelled는 "감독 장부가 그 입력에 취소를 적었다"이고
-- 이미 도는 실행이 멈췄다는 뜻이 아니다. 입력이 refused·lapsed로 끝났으면 싣지 않고 현관이 not_found를 적는다: 감독 큐에 그 입력이 없어
-- 취소할 것이 없다는 같은 뜻이고, 감독이 답한 not_found와는 입력 행의 끝 값(refused·lapsed)으로 가른다.
CREATE TABLE IF NOT EXISTS front_input_cancels (
  job_id text PRIMARY KEY CHECK (job_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  input_job_id text NOT NULL UNIQUE REFERENCES front_input_jobs (job_id),
  message_id text NOT NULL UNIQUE CHECK (message_id ~ '^[0-9A-Za-z_-]{1,64}$'),
  request_digest text NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('open','confirmed')),
  outcome text CHECK (outcome IN ('cancelled','not_found')),
  last_expires_at bigint CHECK (last_expires_at >= 0),
  created_at bigint NOT NULL CHECK (created_at >= 0),
  settled_at bigint CHECK (settled_at >= 0),
  CHECK ((state = 'confirmed') = (outcome IS NOT NULL)),
  CHECK ((state = 'confirmed') = (settled_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS front_input_cancels_open ON front_input_cancels (created_at) WHERE state = 'open';

-- 두 작업 표의 규칙(032와 같은 꼴): 행은 지우지 않고, 식별·본문 칸은 바꾸지 않으며, 확정된 행은 어느 칸도 바뀌지 않는다.
-- 허용되는 바뀜은 open 행의 last_expires_at 올림과 open → confirmed 한 번뿐이다.
-- 함정: 표 소유자가 트리거를 끄거나(ALTER TABLE ... DISABLE TRIGGER) 표를 지우는 것은 막지 못한다.
CREATE OR REPLACE FUNCTION front_input_jobs_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'front_input_jobs_append_only' USING ERRCODE = 'IJ001';
  END IF;
  IF OLD.state = 'confirmed' THEN
    RAISE EXCEPTION 'front_input_jobs_settled' USING ERRCODE = 'IJ001';
  END IF;
  IF NEW.job_id IS DISTINCT FROM OLD.job_id OR NEW.message_id IS DISTINCT FROM OLD.message_id OR NEW.channel_id IS DISTINCT FROM OLD.channel_id
    OR NEW.guild_id IS DISTINCT FROM OLD.guild_id OR NEW.parent_id IS DISTINCT FROM OLD.parent_id OR NEW.scope_kind IS DISTINCT FROM OLD.scope_kind
    OR NEW.actor_id IS DISTINCT FROM OLD.actor_id OR NEW.source IS DISTINCT FROM OLD.source OR NEW.source_ref IS DISTINCT FROM OLD.source_ref
    OR NEW.source_digest IS DISTINCT FROM OLD.source_digest OR NEW.received_at IS DISTINCT FROM OLD.received_at
    OR NEW.expires_at IS DISTINCT FROM OLD.expires_at OR NEW.stop_generation IS DISTINCT FROM OLD.stop_generation
    OR NEW.request_digest IS DISTINCT FROM OLD.request_digest OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'front_input_jobs_fixed' USING ERRCODE = 'IJ001';
  END IF;
  IF NEW.last_expires_at IS DISTINCT FROM OLD.last_expires_at
    AND (NEW.last_expires_at IS NULL OR (OLD.last_expires_at IS NOT NULL AND NEW.last_expires_at < OLD.last_expires_at)) THEN
    RAISE EXCEPTION 'front_input_jobs_expiry' USING ERRCODE = 'IJ001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS front_input_jobs_guard ON front_input_jobs;
CREATE TRIGGER front_input_jobs_guard BEFORE UPDATE OR DELETE ON front_input_jobs FOR EACH ROW EXECUTE FUNCTION front_input_jobs_guard();

CREATE OR REPLACE FUNCTION front_input_cancels_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'front_input_cancels_append_only' USING ERRCODE = 'IJ001';
  END IF;
  IF OLD.state = 'confirmed' THEN
    RAISE EXCEPTION 'front_input_cancels_settled' USING ERRCODE = 'IJ001';
  END IF;
  IF NEW.job_id IS DISTINCT FROM OLD.job_id OR NEW.input_job_id IS DISTINCT FROM OLD.input_job_id OR NEW.message_id IS DISTINCT FROM OLD.message_id
    OR NEW.request_digest IS DISTINCT FROM OLD.request_digest OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'front_input_cancels_fixed' USING ERRCODE = 'IJ001';
  END IF;
  IF NEW.last_expires_at IS DISTINCT FROM OLD.last_expires_at
    AND (NEW.last_expires_at IS NULL OR (OLD.last_expires_at IS NOT NULL AND NEW.last_expires_at < OLD.last_expires_at)) THEN
    RAISE EXCEPTION 'front_input_cancels_expiry' USING ERRCODE = 'IJ001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS front_input_cancels_guard ON front_input_cancels;
CREATE TRIGGER front_input_cancels_guard BEFORE UPDATE OR DELETE ON front_input_cancels FOR EACH ROW EXECUTE FUNCTION front_input_cancels_guard();

-- 현관이 감독에게서 본 가장 높은 실행 세대(행 하나). 실행 세대 조회(execution_generation_lookup)의 답이나 정지 따라잡기의 재대조가 본 값을 적는다.
-- 032의 released 확정 행(release_commit의 execution_generation)도 같은 권위 값의 근거다. 현관의 실행 세대 = 이 행과 그 행들의 최댓값이고,
-- 둘 중 하나만으로는 잃는다: 032 행은 풀기를 거친 값만 담고(첫 설치·감독 장부 복원 뒤 조회로만 본 값이 없다), 이 행은 풀기 확정의 값을 따로 적지 않는다.
-- 값은 오르기만 한다(v2 "아는 값보다 작으면 낮추지 않는다"). 작은 답은 늦게 온 옛 답이거나 감독 장부의 되돌림이라 적지 않고 기록만 남긴다.
CREATE TABLE IF NOT EXISTS front_execution_generation (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  generation bigint NOT NULL CHECK (generation >= 1 AND generation <= 9007199254740991),
  observed_at bigint NOT NULL CHECK (observed_at >= 0)
);
CREATE OR REPLACE FUNCTION front_execution_generation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'front_execution_generation_append_only' USING ERRCODE = 'IJ001';
  END IF;
  IF NEW.generation <= OLD.generation THEN
    RAISE EXCEPTION 'front_execution_generation_raise_only' USING ERRCODE = 'IJ001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS front_execution_generation_guard ON front_execution_generation;
CREATE TRIGGER front_execution_generation_guard BEFORE UPDATE OR DELETE ON front_execution_generation FOR EACH ROW EXECUTE FUNCTION front_execution_generation_guard();

-- 행 트리거는 TRUNCATE에 걸리지 않는다. 비운 작업 표는 같은 메시지에 새 job_id·새 원문을 배정하게 하고, 비운 세대 행은 낮은 값을 다시 받게 하므로
-- 문장 단위로 거절한다.
CREATE OR REPLACE FUNCTION front_input_jobs_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'front_input_jobs_append_only' USING ERRCODE = 'IJ001';
END $$;
DROP TRIGGER IF EXISTS front_input_jobs_no_truncate ON front_input_jobs;
CREATE TRIGGER front_input_jobs_no_truncate BEFORE TRUNCATE ON front_input_jobs FOR EACH STATEMENT EXECUTE FUNCTION front_input_jobs_no_truncate();
DROP TRIGGER IF EXISTS front_input_cancels_no_truncate ON front_input_cancels;
CREATE TRIGGER front_input_cancels_no_truncate BEFORE TRUNCATE ON front_input_cancels FOR EACH STATEMENT EXECUTE FUNCTION front_input_jobs_no_truncate();
DROP TRIGGER IF EXISTS front_execution_generation_no_truncate ON front_execution_generation;
CREATE TRIGGER front_execution_generation_no_truncate BEFORE TRUNCATE ON front_execution_generation FOR EACH STATEMENT EXECUTE FUNCTION front_input_jobs_no_truncate();

INSERT INTO schema_migrations VALUES (33) ON CONFLICT DO NOTHING;
COMMIT;
