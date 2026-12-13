-- 측정 후 재고 정합성 검증 (#287)
-- seed.sql이 저장한 초기 재고(perf.initial_stock)와 재고 로그로, 측정 중 재고가 새거나 더 팔리지 않았는지 확인한다.
-- 결과의 마지막 줄 overall이 FAIL이면 그 회차는 무효로 본다 (run.sh가 이 줄을 읽는다).
--
-- 확인 항목
--   negative_stock      음수 재고 행 수                                     → 0이어야 함
--   stock_mismatch      초기 − 차감 합 + 복원 합 ≠ 최종 재고인 행 수         → 0이어야 함
--                       (시드한 재고 행이 없어졌거나 삭제 표시된 것도 불일치로 센다)
--   duplicate_logs      같은 주문·같은 변경 종류 로그가 2건 이상인 수        → 0이어야 함 (유니크 인덱스가 막지만 확인)
--   restore_mismatch    복원 수량이 그 주문의 차감 수량과 다른 주문 수      → 0이어야 함 (차감 없는 복원은 0이어야 함)
--   hot_sold_mismatch   집중 상품: 차감만 남은 주문 수 + 최종 재고 ≠ 초기 재고 → 0이어야 함 (주문 수량 1 기준, 행이 없어져도 불일치)
-- 참고 항목 (판정 없음)
--   orders_decreased_only        차감만 남은 주문 (재고를 가져간 주문)
--   orders_decreased_restored    차감 후 복원된 주문 (시간 초과 등으로 실패 처리된 주문)
--   orders_restore_only          차감 기록 없이 복원 기록(수량 0)만 있는 주문 (늦은 차감을 막은 주문)

\set ON_ERROR_STOP on
\set hot_product_id aaaaaaaa-0000-0000-0000-000000000001
\pset footer off

WITH moves AS (
    SELECT inventory_id,
           sum(quantity) FILTER (WHERE change_type = 'DECREASE') AS decreased,
           sum(quantity) FILTER (WHERE change_type = 'RESTORE')  AS restored,
           sum(quantity) FILTER (WHERE change_type IN ('INBOUND', 'ADJUST_INCREASE')) AS increased_other,
           sum(quantity) FILTER (WHERE change_type = 'ADJUST_DECREASE') AS decreased_other
    FROM hub_service.p_inventory_logs
    GROUP BY inventory_id
),
orders AS (
    SELECT order_id,
           max(inventory_id::text)                                 AS inventory_id,
           max(quantity) FILTER (WHERE change_type = 'DECREASE')   AS decreased,
           max(quantity) FILTER (WHERE change_type = 'RESTORE')    AS restored
    FROM hub_service.p_inventory_logs
    WHERE order_id IS NOT NULL
    GROUP BY order_id
),
hot AS (
    -- 행이 없어지거나 삭제 표시되면 current가 NULL
    SELECT s.quantity AS initial, i.quantity AS current, s.inventory_id
    FROM perf.initial_stock s
    LEFT JOIN hub_service.p_inventories i ON i.inventory_id = s.inventory_id AND i.deleted_at IS NULL
    WHERE s.product_id = :'hot_product_id'
),
checks AS (
    SELECT 'negative_stock' AS check_name,
           (SELECT count(*) FROM hub_service.p_inventories WHERE quantity < 0) AS value, true AS judged
    UNION ALL
    SELECT 'stock_mismatch',
           (SELECT count(*)
            FROM perf.initial_stock s
            LEFT JOIN hub_service.p_inventories i ON i.inventory_id = s.inventory_id AND i.deleted_at IS NULL
            LEFT JOIN moves m ON m.inventory_id = s.inventory_id
            WHERE i.inventory_id IS NULL
               OR s.quantity
                  - coalesce(m.decreased, 0) + coalesce(m.restored, 0)
                  + coalesce(m.increased_other, 0) - coalesce(m.decreased_other, 0)
                  <> i.quantity), true
    UNION ALL
    SELECT 'duplicate_logs',
           (SELECT count(*) FROM (
                SELECT order_id, change_type FROM hub_service.p_inventory_logs
                WHERE order_id IS NOT NULL
                GROUP BY order_id, change_type HAVING count(*) > 1) d), true
    UNION ALL
    SELECT 'restore_mismatch',
           (SELECT count(*) FROM orders
            WHERE restored IS NOT NULL AND restored <> coalesce(decreased, 0)), true
    UNION ALL
    SELECT 'hot_sold_mismatch',
           (SELECT count(*) FROM hot
            WHERE hot.current IS NULL
               OR (SELECT count(*) FROM orders o
                   WHERE o.inventory_id = hot.inventory_id::text
                     AND o.decreased IS NOT NULL AND o.restored IS NULL)
                  + hot.current <> hot.initial), true
    UNION ALL
    SELECT 'orders_decreased_only',
           (SELECT count(*) FROM orders WHERE decreased IS NOT NULL AND restored IS NULL), false
    UNION ALL
    SELECT 'orders_decreased_restored',
           (SELECT count(*) FROM orders WHERE decreased IS NOT NULL AND restored IS NOT NULL), false
    UNION ALL
    SELECT 'orders_restore_only',
           (SELECT count(*) FROM orders WHERE decreased IS NULL AND restored IS NOT NULL), false
)
SELECT check_name,
       value,
       CASE WHEN NOT judged THEN '-' WHEN value = 0 THEN 'OK' ELSE 'FAIL' END AS result
FROM checks
UNION ALL
SELECT 'overall',
       (SELECT count(*) FROM checks WHERE judged AND value <> 0),
       CASE WHEN (SELECT count(*) FROM checks WHERE judged AND value <> 0) = 0 THEN 'PASS' ELSE 'FAIL' END;
