package com.yuksabal.company.integration;

import com.yuksabal.common.auth.UserRole;
import com.yuksabal.company.company.dto.request.CompanyStatusRequest;
import com.yuksabal.company.company.entity.Company;
import com.yuksabal.company.company.service.CompanyService;
import com.yuksabal.company.product.dto.request.ProductCreateRequest;
import com.yuksabal.company.product.service.ProductService;
import com.yuksabal.company.support.PostgresConcurrencyTestSupport;
import jakarta.persistence.EntityManagerFactory;
import org.hibernate.SessionFactory;
import org.hibernate.stat.Statistics;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

import java.util.List;
import java.util.UUID;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

// 후보 A 1단계 기준선 측정 (운영 코드는 바꾸지 않는다). 평소 테스트에서는 돌지 않는다:
//   MEASURE=1 ./gradlew :company-service:test --tests '*BulkDeactivateMeasurement'
// 결과는 build/measure.log에 [A1] 줄로 덧붙인다. 판정(assert)은 하지 않고 원값만 남긴다
//
// 데이터: 회차마다 표를 비우고 "다른 업체 50곳 × 상품 1,000개(합계 5만 개)" + "대상 업체 상품 N개"를 SQL로 넣은 뒤 ANALYZE한다
// → 대상 업체 상품만으로 표가 차 있으면 company_id 인덱스 유무(전체 훑기 여부)가 드러나지 않기 때문
// SQL 수: Hibernate Statistics의 prepared statement 수 (JDBC 배치 설정이 없어 UPDATE 한 건 = 문장 하나)
@EnabledIfEnvironmentVariable(named = "MEASURE", matches = "1")
class CompanyBulkDeactivateMeasurement extends PostgresConcurrencyTestSupport {

    private static final int OTHER_COMPANIES = 50;
    private static final int PRODUCTS_PER_OTHER_COMPANY = 1_000;
    private static final int[] SIZES = {1_000, 10_000};
    private static final int ROUNDS = 4;   // 1회차는 JIT 예열이 섞일 수 있어 원값을 모두 남긴다

    @Autowired
    private CompanyService companyService;
    @Autowired
    private ProductService productService;
    @Autowired
    private EntityManagerFactory entityManagerFactory;

    @DynamicPropertySource
    static void statistics(DynamicPropertyRegistry registry) {
        registry.add("spring.jpa.properties.hibernate.generate_statistics", () -> "true");
    }

    // 2. 인덱스 목록 (ddl-auto가 만든 표 + schema.sql)
    @Test
    void indexes() throws Exception {
        List<String> rows = jdbcTemplate.queryForList(
                "SELECT indexname || ' : ' || indexdef FROM pg_indexes WHERE schemaname = 'company_service' AND tablename = 'p_products' ORDER BY indexname",
                String.class);
        record("[A1] p_products 인덱스 %d개", rows.size());
        for (String row : rows) {
            record("[A1]   %s", row);
        }
    }

    // 3-1. 업체 비활성화(changeCompanyStatus active=false): 소요 시간과 SQL 수
    @Test
    void deactivate() throws Exception {
        for (int size : SIZES) {
            for (int round = 1; round <= ROUNDS; round++) {
                UUID companyId = prepare(size);
                Statistics stats = statistics();
                stats.clear();
                long begin = System.nanoTime();
                companyService.changeCompanyStatus(companyId, new CompanyStatusRequest(false), UserRole.MASTER);
                double millis = (System.nanoTime() - begin) / 1e6;
                record("[A1] 비활성화 N=%d %d회차: %.1fms, 문장 %d, 엔티티 로드 %d, 엔티티 UPDATE %d, 비활성 상품 %d",
                        size, round, millis, stats.getPrepareStatementCount(), stats.getEntityLoadCount(),
                        stats.getEntityUpdateCount(), inactiveProducts(companyId));
            }
        }
    }

    // 3-2. 비활성화가 업체 행을 잡은 것을 확인한 직후 같은 업체 상품 등록 1건: 등록이 끝날 때까지 걸린 시간과 결과
    @Test
    void createDuringDeactivate() throws Exception {
        for (int size : SIZES) {
            for (int round = 1; round <= ROUNDS; round++) {
                UUID companyId = prepare(size);
                long deactivateBegin = System.nanoTime();
                Future<Long> deactivate = start(() -> {
                    companyService.changeCompanyStatus(companyId, new CompanyStatusRequest(false), UserRole.MASTER);
                    return System.nanoTime();
                });
                // changeCompanyStatus는 업체 행 잠금(findByIdForUpdate) 다음에 상품 SELECT를 보낸다
                // → 그 세션의 마지막 쿼리가 p_products를 가리키면 잠금을 쥔 상태다
                awaitDeactivateHoldingLock();
                long lockSeenAt = System.nanoTime();

                long createBegin = System.nanoTime();
                Future<Long> create = start(() -> {
                    productService.createProduct(companyId, new ProductCreateRequest("늦은 등록", null, 1000L),
                            MASTER_ID, UserRole.MASTER);
                    return System.nanoTime();
                });
                awaitLockWaitersOrDone(1, create);
                boolean waited = !create.isDone();

                String result;
                long createEnd;
                try {
                    createEnd = create.get(120, TimeUnit.SECONDS);
                    result = "성공(201)";
                } catch (java.util.concurrent.ExecutionException e) {
                    createEnd = System.nanoTime();
                    result = e.getCause().getClass().getSimpleName() + ": " + e.getCause().getMessage();
                }
                long deactivateEnd = deactivate.get(120, TimeUnit.SECONDS);
                record("[A1] 비활성화 중 등록 N=%d %d회차: 등록 %.1fms(잠금 대기 들어감 %s), 결과 %s / 비활성화 전체 %.1fms, 잠금 확인 뒤 비활성화 끝까지 %.1fms, 등록 끝 - 비활성화 끝 %.1fms",
                        size, round, (createEnd - createBegin) / 1e6, waited, result,
                        (deactivateEnd - deactivateBegin) / 1e6, (deactivateEnd - lockSeenAt) / 1e6,
                        (createEnd - deactivateEnd) / 1e6);
            }
        }
    }

    // 3-3. 업체 삭제의 상품 처리 경로(deleteAllByCompany): 소요 시간과 SQL 수
    // deleteCompany 전체는 남은 업무 확인(Feign)이 끼므로, 상품을 한 줄씩 Soft Delete하는 부분만 잰다
    @Test
    void deleteAllByCompany() throws Exception {
        for (int size : SIZES) {
            for (int round = 1; round <= ROUNDS; round++) {
                UUID companyId = prepare(size);
                Statistics stats = statistics();
                stats.clear();
                long begin = System.nanoTime();
                productService.deleteAllByCompany(companyId, MASTER_ID);
                double millis = (System.nanoTime() - begin) / 1e6;
                record("[A1] 삭제(deleteAllByCompany) N=%d %d회차: %.1fms, 문장 %d, 엔티티 로드 %d, 엔티티 UPDATE %d, 삭제된 상품 %d",
                        size, round, millis, stats.getPrepareStatementCount(), stats.getEntityLoadCount(),
                        stats.getEntityUpdateCount(), deletedProducts(companyId));
            }
        }
    }

    // 3-4. 찾는 쿼리의 실행 계획 원문 (findAllByCompanyId와 같은 조건)
    @Test
    void explain() throws Exception {
        for (int size : SIZES) {
            UUID companyId = prepare(size);
            List<String> plan = jdbcTemplate.queryForList(
                    "EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM company_service.p_products WHERE company_id = '" + companyId + "' AND deleted_at IS NULL",
                    String.class);
            record("[A1] EXPLAIN N=%d (표 전체 %d행)", size, totalProducts());
            for (String line : plan) {
                record("[A1]   %s", line);
            }
        }
    }

    // ---- 준비 ----

    private UUID prepare(int size) {
        jdbcTemplate.update("DELETE FROM company_service.p_products");
        jdbcTemplate.update("DELETE FROM company_service.p_companies");
        for (int i = 0; i < OTHER_COMPANIES; i++) {
            insertProducts(saveCompany("[A1] 다른 업체 " + i).getId(), PRODUCTS_PER_OTHER_COMPANY);
        }
        Company target = saveCompany("[A1] 대상 업체");
        insertProducts(target.getId(), size);
        jdbcTemplate.execute("ANALYZE company_service.p_products");
        jdbcTemplate.execute("ANALYZE company_service.p_companies");
        return target.getId();
    }

    private void insertProducts(UUID companyId, int count) {
        jdbcTemplate.update("""
                INSERT INTO company_service.p_products
                    (product_id, company_id, product_name, unit_price, is_active, version, created_at)
                SELECT gen_random_uuid(), ?, '상품 ' || g, 1000, true, 0, now()
                FROM generate_series(1, ?) g
                """, companyId, count);
    }

    private Statistics statistics() {
        return entityManagerFactory.unwrap(SessionFactory.class).getStatistics();
    }

    private void awaitDeactivateHoldingLock() throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(30);
        while (System.nanoTime() < deadline) {
            Integer sessions = jdbcTemplate.queryForObject("""
                    SELECT count(*) FROM pg_stat_activity
                    WHERE datname = current_database() AND pid <> pg_backend_pid()
                      AND xact_start IS NOT NULL AND query ILIKE '%p_products%'
                    """, Integer.class);
            if (sessions != null && sessions > 0) {
                return;
            }
            Thread.sleep(2);
        }
        throw new AssertionError("비활성화가 상품 쿼리를 보내는 것을 30초 안에 확인하지 못했습니다.");
    }

    private int inactiveProducts(UUID companyId) {
        return count("SELECT count(*) FROM company_service.p_products WHERE company_id = ? AND NOT is_active", companyId);
    }

    private int deletedProducts(UUID companyId) {
        return count("SELECT count(*) FROM company_service.p_products WHERE company_id = ? AND deleted_at IS NOT NULL", companyId);
    }

    private int totalProducts() {
        Integer total = jdbcTemplate.queryForObject("SELECT count(*) FROM company_service.p_products", Integer.class);
        return total == null ? 0 : total;
    }

    private int count(String sql, UUID companyId) {
        Integer value = jdbcTemplate.queryForObject(sql, Integer.class, companyId);
        return value == null ? 0 : value;
    }

    private static void record(String format, Object... args) throws java.io.IOException {
        String line = String.format(format, args) + System.lineSeparator();
        java.nio.file.Files.writeString(java.nio.file.Path.of("build", "measure.log"), line, java.nio.charset.StandardCharsets.UTF_8,
                java.nio.file.StandardOpenOption.CREATE, java.nio.file.StandardOpenOption.APPEND);
    }
}
