-- 부분 유니크 인덱스 (결정 #15): 삭제되지 않은 행끼리만 중복을 막는다.
-- 엔티티의 unique = true나 @Index로는 WHERE 조건을 줄 수 없어 SQL로 만든다.
-- sql.init.mode: always라 시작할 때마다 실행되므로 IF NOT EXISTS 필수
-- SQL 초기화는 Hibernate의 default_schema를 모르므로 스키마 이름을 직접 쓴다.

-- 사업자 등록번호: NULL(미입력)끼리는 중복으로 보지 않는다
CREATE UNIQUE INDEX IF NOT EXISTS uk_companies_business_number
    ON company_service.p_companies (business_number)
    WHERE deleted_at IS NULL;

-- 업체 관리자: 한 회원은 삭제되지 않은 업체 하나만 관리한다 (동시 요청 대비, 서비스의 중복 검사와 함께)
CREATE UNIQUE INDEX IF NOT EXISTS uk_companies_owner_id
    ON company_service.p_companies (owner_id)
    WHERE deleted_at IS NULL;

-- @Version 추가 전 행은 version이 null → 0으로 채운다 (null이면 낙관적 락이 동작하지 않음)
-- defer-datasource-initialization이라 Hibernate가 컬럼을 추가한 뒤 실행된다. 재시작해도 결과가 같다.
UPDATE company_service.p_companies SET version = 0 WHERE version IS NULL;
UPDATE company_service.p_products SET version = 0 WHERE version IS NULL;

-- 상품 목록 조회 (업체별·허브별, 최신순). 상품 FK(company_id)에는 PostgreSQL이 인덱스를 자동으로 만들지 않아
-- 업체 하나의 상품 목록·count도 상품 전체를 훑었다. 정렬 키 뒤에 product_id를 붙인 이유: toStablePageable이
-- 정렬 끝에 id를 덧붙이므로 인덱스 순서와 같아야 정렬 단계 없이 앞 20건만 읽고 멈춘다
-- 100만 행 측정(study/product-list-index): 동시 16요청에서 업체별 p95 약 1.1초 → 10ms, 허브별 약 1.6초 → 42ms
CREATE INDEX IF NOT EXISTS idx_products_company_created
    ON company_service.p_products (company_id, created_at DESC, product_id)
    WHERE deleted_at IS NULL;

-- 허브별 목록: 허브는 업체 테이블에만 있어 상품 최신순 인덱스를 따라 읽으며 업체 허브를 확인한다
-- (상품에 hub_id를 복제하면 더 빠르지만 업체의 허브 변경마다 소속 상품을 모두 고쳐야 해서 택하지 않음)
CREATE INDEX IF NOT EXISTS idx_products_created
    ON company_service.p_products (created_at DESC, product_id)
    WHERE deleted_at IS NULL;

-- 업체 비활성화·삭제의 상품 벌크 UPDATE(#307)도 위 idx_products_company_created의 첫 열(company_id)로 찾는다
-- #307에서 잠시 두었던 단일 열 인덱스는 이 인덱스가 대신하므로, 먼저 만들어진 DB가 있으면 지운다 (재시작해도 결과가 같다)
DROP INDEX IF EXISTS company_service.idx_products_company_id;
