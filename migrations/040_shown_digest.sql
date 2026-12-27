BEGIN;
-- 봇이 올린 글을 꼬리의 ref 줄 없이 찾을 때 견주는 값. 표식을 넣기 전 글의 앞뒤 공백을 다듬은 SHA-256이고(src/sent-lookup.ts의 shownDigest), 글자는 두지 않는다.
-- 비어 있으면 이 칸을 적지 않는 봇이 보냈거나 아직 보내지 않은 행이다. 그런 행은 이 값으로 찾지 않는다.
-- 앞 트랜잭션은 읽기까지 막는 잠금을 잡고, CHECK 때문에 두 표를 한 번씩 훑는다. 더 오래 걸리는 인덱스는 뒤 트랜잭션에 둔다.
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS shown_digest text CHECK (shown_digest ~ '^[0-9a-f]{64}$');
ALTER TABLE front_reply_pages ADD COLUMN IF NOT EXISTS shown_digest text CHECK (shown_digest ~ '^[0-9a-f]{64}$');
COMMIT;

BEGIN;
-- 찾은 글이 이미 다른 행의 것인지(메시지 ID로), 보내기 시작했는데 메시지 ID가 없는 다른 행이 있는지(비어 있는 ID로) 묻는 데 쓴다.
-- 만드는 동안 두 표의 쓰기는 기다리고 읽기는 기다리지 않는다.
CREATE INDEX IF NOT EXISTS outbox_external_id ON outbox (external_id);
CREATE INDEX IF NOT EXISTS front_reply_pages_external_id ON front_reply_pages (external_id);

INSERT INTO schema_migrations VALUES (40) ON CONFLICT DO NOTHING;
COMMIT;
