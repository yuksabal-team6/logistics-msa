-- 측정 데이터 초기화 + 재고 시드 (#287)
-- 재고·재고 로그를 모두 지우고, 집중 상품 1개와 다른 상품 N개의 재고를 새로 만든다.
-- 시나리오마다 재고 수만 다르므로 변수로 받는다 (실행 예는 README).
--
--   hot_stock     집중 상품(품귀·한 행 집중) 재고. A·D: 충분히 크게, C: 0, S: 몰림 구간 예상 주문 수의 10%
--   spread_count  다른 상품 수. B: 1000, S: 1000(배경 부하), 그 외 0
--   spread_stock  다른 상품 하나의 재고. 품절이 섞이지 않도록 충분히 크게
--
-- 상품 ID 규칙 (k6 스크립트와 같은 값을 씀)
--   집중 상품    aaaaaaaa-0000-0000-0000-000000000001
--   다른 상품 i  bbbbbbbb-0000-0000-0000-{i를 16진수 12자리로}  (i = 1 .. spread_count)
-- 허브는 data.sql의 고정 허브 하나를 쓴다. 업체 ID는 재고 행 필수값이라 고정값을 넣는다 (차감 경로는 업체를 보지 않음).
--
-- 시드 직후의 재고를 perf.initial_stock에 저장해, verify.sql이 "초기 − 차감 + 복원 = 최종"을 확인한다.
-- perf 스키마는 측정 전용이라 hub_service 스키마(Hibernate 관리)와 섞이지 않는다.

\set ON_ERROR_STOP on
\if :{?hot_stock}
\else
  \set hot_stock 0
\endif
\if :{?spread_count}
\else
  \set spread_count 0
\endif
\if :{?spread_stock}
\else
  \set spread_stock 0
\endif
\set hub_id 00000000-0000-0000-0000-000000000011
\set company_id cccccccc-0000-0000-0000-000000000001
\set hot_product_id aaaaaaaa-0000-0000-0000-000000000001

-- 두 번째 실행부터 나오는 "이미 있음" 안내를 숨긴다
SET client_min_messages = warning;

BEGIN;

-- 로그가 재고를 외래 키로 참조하므로 두 테이블을 함께 비운다
TRUNCATE hub_service.p_inventory_logs, hub_service.p_inventories;

CREATE SCHEMA IF NOT EXISTS perf;
CREATE TABLE IF NOT EXISTS perf.initial_stock (
    inventory_id uuid PRIMARY KEY,
    product_id   uuid NOT NULL,
    quantity     integer NOT NULL
);
TRUNCATE perf.initial_stock;

INSERT INTO hub_service.p_inventories (inventory_id, created_at, company_id, hub_id, product_id, quantity)
SELECT gen_random_uuid(), now(), :'company_id'::uuid, :'hub_id'::uuid, :'hot_product_id'::uuid, :hot_stock
UNION ALL
SELECT gen_random_uuid(), now(), :'company_id'::uuid, :'hub_id'::uuid,
       ('bbbbbbbb-0000-0000-0000-' || lpad(to_hex(g), 12, '0'))::uuid, :spread_stock
FROM generate_series(1, :spread_count) AS g;

INSERT INTO perf.initial_stock (inventory_id, product_id, quantity)
SELECT inventory_id, product_id, quantity FROM hub_service.p_inventories;

COMMIT;

-- 통계를 새로 모아 실행 계획이 이전 회차 데이터에 끌려가지 않게 한다 (트랜잭션 밖에서 실행해야 함)
ANALYZE hub_service.p_inventories;
ANALYZE hub_service.p_inventory_logs;

SELECT count(*)                                              AS inventories,
       coalesce(max(quantity) FILTER (WHERE product_id = :'hot_product_id'), 0) AS hot_stock,
       count(*) FILTER (WHERE product_id <> :'hot_product_id')                 AS spread_count,
       coalesce(max(quantity) FILTER (WHERE product_id <> :'hot_product_id'), 0) AS spread_stock
FROM hub_service.p_inventories;
