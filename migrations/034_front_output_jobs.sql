BEGIN;
-- 감독이 현관에 낸 출력 효과(답 글·확인 카드·게시·진행) 하나가 front_output_jobs 한 행이고, 답 글의 Discord 쪽 하나가 front_reply_pages 한 행이다.
-- 감독의 job_lookup 답은 이 표에서만 나온다. 같은 job_id·같은 본문의 재전달에는 적힌 상태를 그대로 주고, 다른 본문은 적용하지 않는다
-- (v2 "같은 요청의 재전달과 충돌": 한 작업에는 결과가 하나다).
-- 글은 두지 않는다(D-236): 답 글·조각·입력 원문의 칸이 없고 digest·ID·상태만 있다. 답 글은 보낼 때마다 감독에서 다시 받아 메모리에서만 쓴다.
-- 033(front_input_jobs)과 외래 키를 두지 않는다: 이 현관이 모르는 입력을 가리키는 후보도 refused로 적어야 같은 job_lookup에 같은 답을 준다.
-- 대신 받을 때와 보낼 때 033을 읽어 대조한다(033은 읽기만 한다).
-- 행은 지우지 않는다(032·033과 같음). 평문이 없어 7일 정리 대상이 아니다. 스위치가 꺼진 배치에서는 아무도 쓰지 않는다(빈 표).
-- 쪽 행의 발송 시작·보낸 바이트 digest·메시지 ID는 한 번 적으면 그대로다. 예외는 발송 중 429로 미룬 쪽 하나뿐이다: 발송 시작을 지우고
-- pending으로 돌아가 같은 바이트를 다시 보낸다. 429는 Discord가 메시지를 만들지 않았다는 확정 답이라 중복이 아니다(기존 outbox와 같은 길).
CREATE TABLE IF NOT EXISTS front_output_jobs (
  -- 감독이 정한 소문자 UUID. 032·033과 달리 판(v4)을 가리지 않는다: 계약은 소문자 UUID만 요구하고 이 ID는 감독이 만든다.
  job_id text PRIMARY KEY CHECK (job_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  action text NOT NULL CHECK (action IN ('reply_candidate','approval_card_request','publication_candidate','progress_update')),
  -- 효과 본문의 digest. job_lookup·job_status의 대조 칸이다.
  request_digest text NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  -- 답 글만 채운다: 보낼 곳을 고를 입력(033의 job_id), 감독 쪽 후보 내용의 digest, 목적(start·answer). 다른 셋은 결과만 적어 비워 둔다.
  input_job_id text CHECK (input_job_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  candidate_digest text CHECK (candidate_digest ~ '^[0-9a-f]{64}$'),
  purpose text CHECK (purpose IN ('start','answer')),
  -- 본문에 실린 두 세대(받을 때 현관의 지금 값과 같았다). 감독 장부의 실행 세대는 1에서 시작한다.
  stop_generation bigint NOT NULL CHECK (stop_generation >= 0 AND stop_generation <= 9007199254740991),
  execution_generation bigint NOT NULL CHECK (execution_generation >= 1 AND execution_generation <= 9007199254740991),
  received_at bigint NOT NULL CHECK (received_at >= 0),
  -- 답 글의 발송 기한: 입력 원문의 절대 만료(033 expires_at). 늘리지 않는다. 033에 없는 입력을 가리켜 거절한 답 글은 모른다(NULL).
  deadline_at bigint CHECK (deadline_at >= 0),
  -- 답 글을 나눈 Discord 쪽 수. 처음 나눌 때 한 번 적는다. 넘는 글은 이 칸을 쓰기 전에 refused로 확정한다(CHECK는 그 관문의 받침이다).
  page_count integer CHECK (page_count BETWEEN 1 AND 32),
  -- 답 글의 다음 시도 시각·시도 수·물러남 사유와 같은 사유 연속 횟수. 쪽 행은 첫 조립 뒤에야 생기므로 조립 전 실패도 여기에 적는다.
  -- open 동안 next_attempt_at은 커지기만, attempts는 1씩만 오른다(트리거).
  next_attempt_at bigint CHECK (next_attempt_at >= 0),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  retry_reason text CHECK (retry_reason ~ '^[a-z_]{1,32}$'),
  retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count BETWEEN 0 AND 7),
  state text NOT NULL CHECK (state IN ('open','confirmed')),
  outcome text,
  -- 거절의 감사용 고정 낱말. 선로에는 싣지 않는다(확정 결과에는 이유 칸이 없다).
  refusal text CHECK (refusal ~ '^[a-z_]{1,32}$'),
  settled_at bigint CHECK (settled_at >= 0),
  CHECK ((state = 'confirmed') = (outcome IS NOT NULL)),
  CHECK ((state = 'confirmed') = (settled_at IS NOT NULL)),
  -- 동작마다 확정 결과의 꼴(v2 출력 묶음 표). 축소 범위에서 카드·진행은 refused, 게시는 not_posted로만 확정한다.
  CHECK (outcome IS NULL
    OR (action = 'reply_candidate' AND outcome IN ('posted','refused'))
    OR (action IN ('approval_card_request','progress_update') AND outcome = 'refused')
    OR (action = 'publication_candidate' AND outcome = 'not_posted')),
  -- 답 글이 아닌 셋은 받자마자 확정해 열린 채로 남지 않는다.
  CHECK (action = 'reply_candidate' OR state = 'confirmed'),
  CHECK ((action = 'reply_candidate') = (input_job_id IS NOT NULL)),
  CHECK ((action = 'reply_candidate') = (candidate_digest IS NOT NULL)),
  CHECK ((action = 'reply_candidate') = (purpose IS NOT NULL)),
  CHECK ((action = 'reply_candidate') = (next_attempt_at IS NOT NULL)),
  CHECK (action = 'reply_candidate' OR (deadline_at IS NULL AND page_count IS NULL)),
  -- 열린 답 글은 기한을 안다(033에서 읽은 입력의 만료).
  CHECK (state = 'confirmed' OR deadline_at IS NOT NULL),
  -- 거절 낱말은 refused·not_posted로 확정한 행에만 있다. 열린 행은 outcome이 NULL이라 outcome 조건만으로는 CHECK가 NULL로 통과시킨다.
  CHECK (refusal IS NULL OR (state = 'confirmed' AND outcome IN ('refused','not_posted')))
);
CREATE INDEX IF NOT EXISTS front_output_jobs_open ON front_output_jobs (next_attempt_at) WHERE state = 'open';

-- 답 글의 Discord 쪽 하나가 한 행이다. delivery_key가 발송 키다(Discord nonce·본문 꼬리 표식의 원천, 지금 outbox와 같은 식).
-- 같은 쪽을 두 번 보내지 않는 근거: lease 하나, 발송 시작(dispatch_started)·보낸 바이트 digest(sent_digest) 한 번, 결과 모름은 다시 보내지 않고
-- 표식 검색으로만 확정한다(트리거가 받친다). 429로 미룬 쪽만 발송 시작을 지우고 다시 보낸다. 쪽 글자는 두지 않는다(쪽 지문 page_digest만).
CREATE TABLE IF NOT EXISTS front_reply_pages (
  job_id text NOT NULL REFERENCES front_output_jobs (job_id),
  page_index integer NOT NULL CHECK (page_index >= 0 AND page_index < 32),
  delivery_key text NOT NULL UNIQUE,
  page_digest text NOT NULL CHECK (page_digest ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('pending','sending','sent','unknown','blocked')),
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  lease_token text CHECK (lease_token ~ '^[0-9A-Za-z_-]{1,64}$'),
  lease_until bigint CHECK (lease_until >= 0),
  dispatch_started boolean NOT NULL DEFAULT false,
  sent_digest text CHECK (sent_digest ~ '^[0-9a-f]{64}$'),
  external_id text CHECK (external_id ~ '^[0-9]{1,20}$'),
  available_at bigint NOT NULL CHECK (available_at >= 0),
  reconcile_after bigint CHECK (reconcile_after >= 0),
  pause_reason text CHECK (pause_reason ~ '^[a-z_]{1,32}$'),
  pause_count integer NOT NULL DEFAULT 0 CHECK (pause_count >= 0),
  created_at bigint NOT NULL CHECK (created_at >= 0),
  PRIMARY KEY (job_id, page_index),
  CHECK (delivery_key = 'olive-reply:' || job_id || ':' || page_index::text),
  CHECK ((lease_token IS NULL) = (lease_until IS NULL)),
  CHECK (state <> 'sent' OR external_id IS NOT NULL)
);

-- 두 표의 규칙(032·033과 같은 꼴): 행은 지우지 않고, 식별 칸은 바꾸지 않으며, 확정·끝난 행은 어느 칸도 바뀌지 않는다.
-- 작업 행이 open 동안 바뀔 수 있는 것: page_count(NULL → 값 한 번), attempts(1씩), next_attempt_at(커지기만), retry_reason·retry_count,
-- 그리고 open → confirmed 한 번(그때 outcome·refusal·settled_at).
-- 함정: 표 소유자가 트리거를 끄거나(ALTER TABLE ... DISABLE TRIGGER) 표를 지우는 것은 막지 못한다.
CREATE OR REPLACE FUNCTION front_output_jobs_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'front_output_jobs_append_only' USING ERRCODE = 'OJ001';
  END IF;
  IF OLD.state = 'confirmed' THEN
    RAISE EXCEPTION 'front_output_jobs_settled' USING ERRCODE = 'OJ001';
  END IF;
  IF NEW.job_id IS DISTINCT FROM OLD.job_id OR NEW.action IS DISTINCT FROM OLD.action OR NEW.request_digest IS DISTINCT FROM OLD.request_digest
    OR NEW.input_job_id IS DISTINCT FROM OLD.input_job_id OR NEW.candidate_digest IS DISTINCT FROM OLD.candidate_digest
    OR NEW.purpose IS DISTINCT FROM OLD.purpose OR NEW.stop_generation IS DISTINCT FROM OLD.stop_generation
    OR NEW.execution_generation IS DISTINCT FROM OLD.execution_generation OR NEW.received_at IS DISTINCT FROM OLD.received_at
    OR NEW.deadline_at IS DISTINCT FROM OLD.deadline_at THEN
    RAISE EXCEPTION 'front_output_jobs_fixed' USING ERRCODE = 'OJ001';
  END IF;
  IF OLD.page_count IS NOT NULL AND NEW.page_count IS DISTINCT FROM OLD.page_count THEN
    RAISE EXCEPTION 'front_output_jobs_pages' USING ERRCODE = 'OJ001';
  END IF;
  IF NEW.attempts <> OLD.attempts AND NEW.attempts <> OLD.attempts + 1 THEN
    RAISE EXCEPTION 'front_output_jobs_attempts' USING ERRCODE = 'OJ001';
  END IF;
  IF NEW.next_attempt_at < OLD.next_attempt_at THEN
    RAISE EXCEPTION 'front_output_jobs_retry' USING ERRCODE = 'OJ001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS front_output_jobs_guard ON front_output_jobs;
CREATE TRIGGER front_output_jobs_guard BEFORE UPDATE OR DELETE ON front_output_jobs FOR EACH ROW EXECUTE FUNCTION front_output_jobs_guard();

-- 쪽 행은 쪽 수를 적은 열린 답 글에만, 그 쪽 수 안의 번호로만, 아직 보낸 적 없는 첫 상태(pending, 발송 기록·lease 없음)로만 생긴다.
-- 바뀔 수 있는 것은 발송 상태 칸이다. sent·blocked는 끝 상태이고, 발송 시작·보낸 바이트 digest·Discord 메시지 ID는 한 번 적으면 그대로다.
-- 결과 모름(unknown)은 표식 대조로 sent, 못 찾으면 blocked로만 끝나고, 발송을 시작한 쪽은 pending(다시 보냄)으로 돌아가지 않는다.
-- 예외는 하나다: 발송 중(sending)에 429를 받은 쪽은 발송 시작을 지우고 pending으로 돌아간다. 429는 Discord가 메시지를 만들지 않았다는
-- 확정 답이라 다시 보내도 중복이 아니다. sent_digest는 그대로 남아 다시 보낼 때도 같은 바이트여야 한다.
-- 트리거는 429였는지 볼 수 없다. 그래서 같은 UPDATE가 기존 outbox pauseDelivery 꼴의 표시를 남겨야 한다: pause_reason
-- 'discord_rate_limit', pause_count 1 증가, available_at을 뒤로. 표시 없는 되돌림(lease 만료를 pending으로 잘못 돌리는 정리 박자 등),
-- 결과 모름, 메시지 ID가 있는 쪽의 되돌림은 그대로 거절된다.
CREATE OR REPLACE FUNCTION front_reply_pages_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent record;
  rate_limited boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- FOR SHARE: 외래 키 검사의 잠금은 부모의 키 아닌 칸 UPDATE를 막지 않는다. 이 잠금이 없으면 부모 확정과 엇갈려
    -- 확정된 답 글 아래에 쪽이 생길 수 있다. 확정이 먼저면 이 읽기가 커밋을 기다린 뒤 확정된 부모를 본다.
    SELECT action, state, page_count INTO parent FROM front_output_jobs WHERE job_id = NEW.job_id FOR SHARE;
    IF parent.action IS DISTINCT FROM 'reply_candidate' OR parent.state IS DISTINCT FROM 'open' OR parent.page_count IS NULL
      OR NEW.page_index >= parent.page_count THEN
      RAISE EXCEPTION 'front_reply_pages_parent' USING ERRCODE = 'OJ001';
    END IF;
    IF NEW.state IS DISTINCT FROM 'pending' OR NEW.dispatch_started OR NEW.sent_digest IS NOT NULL OR NEW.external_id IS NOT NULL
      OR NEW.lease_token IS NOT NULL OR NEW.lease_until IS NOT NULL THEN
      RAISE EXCEPTION 'front_reply_pages_initial' USING ERRCODE = 'OJ001';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'front_reply_pages_append_only' USING ERRCODE = 'OJ001';
  END IF;
  IF OLD.state IN ('sent','blocked') THEN
    RAISE EXCEPTION 'front_reply_pages_settled' USING ERRCODE = 'OJ001';
  END IF;
  IF NEW.job_id IS DISTINCT FROM OLD.job_id OR NEW.page_index IS DISTINCT FROM OLD.page_index OR NEW.delivery_key IS DISTINCT FROM OLD.delivery_key
    OR NEW.page_digest IS DISTINCT FROM OLD.page_digest OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'front_reply_pages_fixed' USING ERRCODE = 'OJ001';
  END IF;
  -- 429로 미룬 꼴. pause_count는 앞 사유와 상관없이 1 오른다: 표시 없는 UPDATE와 가르는 칸이라 같은 사유일 때만 세면 가를 수 없다.
  -- COALESCE: pause_reason이 NULL이면 식이 NULL이 되고, 아래 NOT rate_limited도 NULL이라 거절이 빠진다.
  rate_limited := COALESCE(OLD.state = 'sending' AND OLD.dispatch_started AND OLD.external_id IS NULL
    AND NEW.state = 'pending' AND NOT NEW.dispatch_started AND NEW.external_id IS NULL
    AND NEW.pause_reason = 'discord_rate_limit' AND NEW.pause_count = OLD.pause_count + 1 AND NEW.available_at > OLD.available_at, false);
  IF (OLD.dispatch_started AND NOT NEW.dispatch_started AND NOT rate_limited)
    OR (OLD.sent_digest IS NOT NULL AND NEW.sent_digest IS DISTINCT FROM OLD.sent_digest)
    OR (OLD.external_id IS NOT NULL AND NEW.external_id IS DISTINCT FROM OLD.external_id) THEN
    RAISE EXCEPTION 'front_reply_pages_dispatch' USING ERRCODE = 'OJ001';
  END IF;
  -- unknown에 머물며 대조 칸(reconcile_after·pause_*·external_id)을 고치는 것은 된다.
  IF OLD.state = 'unknown' AND NEW.state NOT IN ('unknown','sent','blocked') THEN
    RAISE EXCEPTION 'front_reply_pages_unknown' USING ERRCODE = 'OJ001';
  END IF;
  -- 발송을 시작한 쪽은 Discord에 닿았을 수 있다. lease가 지나면 pending이 아니라 unknown이다. 429로 미룬 꼴만 예외다.
  IF OLD.dispatch_started AND NEW.state = 'pending' AND NOT rate_limited THEN
    RAISE EXCEPTION 'front_reply_pages_redispatch' USING ERRCODE = 'OJ001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS front_reply_pages_guard ON front_reply_pages;
CREATE TRIGGER front_reply_pages_guard BEFORE INSERT OR UPDATE OR DELETE ON front_reply_pages FOR EACH ROW EXECUTE FUNCTION front_reply_pages_guard();

-- 행 트리거는 TRUNCATE에 걸리지 않는다. 비운 표는 같은 job_id의 다른 본문을 새 작업으로 받거나 보낸 쪽을 다시 보내게 하므로 문장 단위로 거절한다.
CREATE OR REPLACE FUNCTION front_output_jobs_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'front_output_jobs_append_only' USING ERRCODE = 'OJ001';
END $$;
DROP TRIGGER IF EXISTS front_output_jobs_no_truncate ON front_output_jobs;
CREATE TRIGGER front_output_jobs_no_truncate BEFORE TRUNCATE ON front_output_jobs FOR EACH STATEMENT EXECUTE FUNCTION front_output_jobs_no_truncate();
DROP TRIGGER IF EXISTS front_reply_pages_no_truncate ON front_reply_pages;
CREATE TRIGGER front_reply_pages_no_truncate BEFORE TRUNCATE ON front_reply_pages FOR EACH STATEMENT EXECUTE FUNCTION front_output_jobs_no_truncate();

INSERT INTO schema_migrations VALUES (34) ON CONFLICT DO NOTHING;
COMMIT;
