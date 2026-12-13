-- 시나리오 D: 집중 상품 재고 행을 N초 동안 잠가 hub 지연을 만든다 (#287)
-- hub 연결이 아닌 별도 세션(perf-stall)이 행 잠금을 쥐고 있는 동안, hub의 차감·복원은 그 행 앞에서 기다린다.
-- hub 전체를 멈추는 것보다 원인이 분명하고, 지연 길이를 정확히 조절할 수 있다.
--   stall_seconds  잠금을 쥐는 시간(초). 필수
--     3: order 타임아웃 5초 미만 (대조군)
--     10: 타임아웃 5초 초과, 재시도 전체 시간(약 15.75초 = 5초 × 3 + 대기 0.3초 + 0.45초) 안에 풀림 → 재시도로 성공
--     20: 재시도 전체 시간 초과 → order는 복원, hub는 포기된 차감을 뒤늦게 처리
--
-- 출력 (CSV): locked,<잠금을 잡은 시각> / released,<커밋한 뒤 시각>
-- summarize가 이 두 시각으로 지연 구간과 정상화 시간을 계산한다.

\set ON_ERROR_STOP on
\if :{?stall_seconds}
\else
  \echo 'stall_seconds 변수가 필요합니다 (예: -v stall_seconds=10)'
  \quit
\endif
\set hub_id 00000000-0000-0000-0000-000000000011
\set hot_product_id aaaaaaaa-0000-0000-0000-000000000001

SET application_name = 'perf-stall';
\pset format unaligned
\pset tuples_only on
\pset footer off

BEGIN;
-- 같은 SELECT의 clock_timestamp()는 행 잠금보다 먼저 계산된다 (잠금을 기다리면 그만큼 이른 시각이 찍힘).
-- 그래서 잠금을 먼저 잡고, 잡은 뒤 별도 SELECT로 시각을 찍는다
SELECT 1
FROM hub_service.p_inventories
WHERE hub_id = :'hub_id' AND product_id = :'hot_product_id' AND deleted_at IS NULL
FOR UPDATE \g /dev/null
SELECT 'locked,' || to_char(clock_timestamp(), 'YYYY-MM-DD"T"HH24:MI:SS.MS');
SELECT pg_sleep(:stall_seconds) \g /dev/null
COMMIT;
SELECT 'released,' || to_char(clock_timestamp(), 'YYYY-MM-DD"T"HH24:MI:SS.MS');
