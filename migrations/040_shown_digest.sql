-- 봇이 올린 글을 꼬리의 ref 줄 없이 찾을 때 견주는 값. 표식을 넣기 전 글의 앞뒤 공백을 다듬은 SHA-256이고(src/sent-lookup.ts의 shownDigest), 글자는 두지 않는다.
-- 비어 있으면 이 칸을 적지 않는 봇이 보냈거나 아직 보내지 않은 행이다. 그런 행은 이 값으로 찾지 않는다.
-- 이관이 도는 동안에도 앞 봇이 두 표에 쓰고, 그 쓰기는 잠금을 잠깐만 기다리고 실패한다(src/database.ts의 lock_timeout). 그래서 한 트랜잭션은 한 표의 일 하나만 한다.
-- 버전은 맨 끝에 적는다. 중간에 멈추면 처음부터 다시 돌고, 이미 있는 칸과 인덱스는 건너뛴다.
BEGIN;
-- 읽기까지 막는 잠금이라 행을 훑지 않게 CHECK는 NOT VALID로 더한다. 새로 쓰는 행은 바로 검사한다. ADD CONSTRAINT에는 IF NOT EXISTS가 없어 먼저 지운다.
ALTER TABLE outbox
  ADD COLUMN IF NOT EXISTS shown_digest text,
  DROP CONSTRAINT IF EXISTS outbox_shown_digest_check,
  ADD CONSTRAINT outbox_shown_digest_check CHECK (shown_digest ~ '^[0-9a-f]{64}$') NOT VALID;
COMMIT;

BEGIN;
-- 행을 훑지만 읽기와 쓰기를 막지 않는다.
ALTER TABLE outbox VALIDATE CONSTRAINT outbox_shown_digest_check;
COMMIT;

BEGIN;
-- 찾은 글이 이미 다른 행의 것인지(메시지 ID로), 보내기 시작했는데 메시지 ID가 없는 다른 행이 있는지(비어 있는 ID로) 묻는 데 쓴다.
-- 만드는 동안 이 표의 쓰기는 기다리고 읽기는 기다리지 않는다.
CREATE INDEX IF NOT EXISTS outbox_external_id ON outbox (external_id);
COMMIT;

BEGIN;
ALTER TABLE front_reply_pages
  ADD COLUMN IF NOT EXISTS shown_digest text,
  DROP CONSTRAINT IF EXISTS front_reply_pages_shown_digest_check,
  ADD CONSTRAINT front_reply_pages_shown_digest_check CHECK (shown_digest ~ '^[0-9a-f]{64}$') NOT VALID;
COMMIT;

BEGIN;
ALTER TABLE front_reply_pages VALIDATE CONSTRAINT front_reply_pages_shown_digest_check;
COMMIT;

BEGIN;
CREATE INDEX IF NOT EXISTS front_reply_pages_external_id ON front_reply_pages (external_id);
COMMIT;

BEGIN;
INSERT INTO schema_migrations VALUES (40) ON CONFLICT DO NOTHING;
COMMIT;
