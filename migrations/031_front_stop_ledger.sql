BEGIN;
-- 현관 정지 원장(D-76: 정지 기록의 유일한 권위). 감독이 stop_record_lookup으로 묻는 값과 현관의 접수 닫힘이 이 표에서 나온다.
-- 행은 덧붙이기만 한다: 정지 세대 G의 단계가 바뀔 때마다 한 행이고, 마지막 행(seq 최대)이 지금 상태다.
-- 단계: stop_prepared(정지 G를 내기로 함, 접수 닫힘) → stopped(G 정지 확정) → release_prepared(G 풀기 준비, 아직 정지)
-- → released(G 풀림, 접수 열림). 새 정지는 지금보다 큰 세대의 stop_prepared로만 시작한다. 풀기는 세대를 올리지 않는다(v2 release_* 규칙).
-- 행은 관리 진입점(homelab CLI)만 쓴다. Discord에서 거는 길은 없다(D-21).
-- 함정: DB를 옛 백업으로 되돌리면 이 표도 낮은 세대로 돌아간다. 이 표 혼자서는 그것을 알아채지 못한다(둘째 사본은 두지 않는다, D-76).
CREATE TABLE IF NOT EXISTS front_stop_ledger (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- 정지 세대. 0은 "기록 없음"을 받은 감독의 첫 설치 값이라 원장의 첫 정지는 1이다. JS 안전 정수 안에 둔다.
  generation bigint NOT NULL CHECK (generation >= 1 AND generation <= 9007199254740991),
  phase text NOT NULL CHECK (phase IN ('stop_prepared','stopped','release_prepared','released')),
  -- 행위자는 고정 낱말이다(관리 진입점은 cli). 자유 글 사유를 두지 않는다: 이 값은 감사·관리 출력으로 옮겨진다.
  actor text NOT NULL CHECK (actor ~ '^[a-z_]{1,32}$'),
  recorded_at bigint NOT NULL CHECK (recorded_at >= 0),
  UNIQUE (generation, phase)
);

-- 같은 세대 다시 쓰기·세대 내리기·단계 건너뛰기를 DB에서 거절한다(코드의 검사와 별개로, 다른 쓰기 경로가 생겨도 지킨다).
CREATE OR REPLACE FUNCTION front_stop_ledger_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE last_generation bigint; last_phase text;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'front_stop_ledger_append_only' USING ERRCODE = 'SL001';
  END IF;
  SELECT generation, phase INTO last_generation, last_phase FROM front_stop_ledger ORDER BY seq DESC LIMIT 1;
  IF NEW.phase = 'stop_prepared' THEN
    IF last_phase = 'stop_prepared' OR NEW.generation <= COALESCE(last_generation, 0) THEN
      RAISE EXCEPTION 'front_stop_ledger_generation' USING ERRCODE = 'SL001';
    END IF;
  ELSIF last_generation IS DISTINCT FROM NEW.generation
    OR last_phase IS DISTINCT FROM (CASE NEW.phase WHEN 'stopped' THEN 'stop_prepared' WHEN 'release_prepared' THEN 'stopped' ELSE 'release_prepared' END) THEN
    RAISE EXCEPTION 'front_stop_ledger_transition' USING ERRCODE = 'SL001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS front_stop_ledger_guard ON front_stop_ledger;
CREATE TRIGGER front_stop_ledger_guard BEFORE INSERT OR UPDATE OR DELETE ON front_stop_ledger FOR EACH ROW EXECUTE FUNCTION front_stop_ledger_guard();

INSERT INTO schema_migrations VALUES (31) ON CONFLICT DO NOTHING;
COMMIT;
