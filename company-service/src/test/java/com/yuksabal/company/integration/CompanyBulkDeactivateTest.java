package com.yuksabal.company.integration;

import com.yuksabal.common.auth.UserRole;
import com.yuksabal.common.exception.BusinessException;
import com.yuksabal.company.company.dto.request.CompanyStatusRequest;
import com.yuksabal.company.company.entity.Company;
import com.yuksabal.company.company.service.CompanyService;
import com.yuksabal.company.global.exception.CompanyExceptionHandler;
import com.yuksabal.company.product.dto.request.ProductCreateRequest;
import com.yuksabal.company.product.entity.Product;
import com.yuksabal.company.product.service.ProductService;
import com.yuksabal.company.support.PostgresConcurrencyTestSupport;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.OptimisticLockingFailureException;
import org.springframework.dao.PessimisticLockingFailureException;
import org.springframework.http.HttpStatus;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;

import java.sql.Connection;
import java.sql.Timestamp;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.catchThrowable;

// 업체 비활성화·삭제의 상품 벌크 UPDATE(후보 A 2단계)가 엔티티 방식이 자동으로 지키던 규칙을 그대로 지키는지 (PostgreSQL 컨테이너)
class CompanyBulkDeactivateTest extends PostgresConcurrencyTestSupport {

    private static final UUID AUDITOR_ID = UUID.fromString("30000000-0000-4000-8000-000000000001");

    @Autowired
    private CompanyService companyService;
    @Autowired
    private ProductService productService;
    @Autowired
    private TransactionTemplate transactionTemplate;

    @AfterEach
    void clearRequest() {
        RequestContextHolder.resetRequestAttributes();
    }

    @Test
    @DisplayName("a. 비활성화 전에 읽은 상품을 늦게 수정하면 @Version 충돌(409)이고, 상품은 비활성 그대로다")
    void staleProductUpdateConflictsAfterBulkDeactivate() {
        Company company = saveCompany("[BT] 늦은 수정");
        Product product = saveProduct(company, "상품");
        Product readBefore = productRepository.findById(product.getId()).orElseThrow();   // 비활성화 전에 읽은 상품(버전 v)

        companyService.changeCompanyStatus(company.getId(), new CompanyStatusRequest(false), UserRole.MASTER);

        // 벌크 UPDATE가 버전을 올렸으므로 v로 쓰려는 수정은 거절돼야 한다 (빼면 is_active = true로 되살아난다)
        readBefore.updateInfo("늦은 이름", null, null);
        assertThatThrownBy(() -> productRepository.save(readBefore))
                .isInstanceOf(OptimisticLockingFailureException.class);   // CompanyExceptionHandler가 409(CONCURRENT_UPDATE)로 바꾼다
        assertThat(isProductActive(product.getId())).isFalse();
    }

    @Test
    @DisplayName("b. 벌크 비활성화는 updated_at·updated_by를, 벌크 삭제는 deleted_at·deleted_by를 채운다")
    void bulkUpdatesFillAuditColumns() {
        requestBy(AUDITOR_ID);
        Company company = saveCompany("[BT] 감사 컬럼");
        Product product = saveProduct(company, "상품");
        Timestamp before = (Timestamp) row(product.getId()).get("updated_at");

        productService.deactivateAllByCompany(company.getId());
        Map<String, Object> deactivated = row(product.getId());
        assertThat((Timestamp) deactivated.get("updated_at")).isAfter(before);
        assertThat(deactivated.get("updated_by")).isEqualTo(AUDITOR_ID);

        productService.deleteAllByCompany(company.getId(), MASTER_ID);
        Map<String, Object> deleted = row(product.getId());
        assertThat(deleted.get("deleted_at")).isNotNull();
        assertThat(deleted.get("deleted_by")).isEqualTo(MASTER_ID);
        assertThat(deleted.get("updated_by")).isEqualTo(AUDITOR_ID);
    }

    @Test
    @DisplayName("c. 이미 비활성인 상품·이미 삭제된 상품은 버전과 감사 컬럼이 바뀌지 않는다")
    void bulkUpdatesSkipInactiveAndDeletedProducts() {
        requestBy(AUDITOR_ID);
        Company company = saveCompany("[BT] 건너뛰기");
        Product active = saveProduct(company, "활성 상품");
        Product inactive = saveProduct(company, "비활성 상품");
        Product deleted = saveProduct(company, "삭제된 상품");
        setProductActive(inactive.getId(), false);
        jdbcTemplate.update("UPDATE company_service.p_products SET deleted_at = now() - interval '1 day', deleted_by = ? WHERE product_id = ?",
                MASTER_ID, deleted.getId());
        Map<String, Object> inactiveBefore = row(inactive.getId());
        Map<String, Object> deletedBefore = row(deleted.getId());
        long activeVersionBefore = version(active.getId());

        int deactivatedCount = productService.deactivateAllByCompany(company.getId());

        assertThat(deactivatedCount).isEqualTo(1);
        assertThat(version(active.getId())).isEqualTo(activeVersionBefore + 1);
        assertThat(row(inactive.getId())).isEqualTo(inactiveBefore);
        assertThat(row(deleted.getId())).isEqualTo(deletedBefore);

        int deletedCount = productService.deleteAllByCompany(company.getId(), MASTER_ID);

        assertThat(deletedCount).isEqualTo(2);   // 활성이던 상품 + 비활성 상품. 이미 삭제된 상품은 빠진다
        assertThat(row(deleted.getId())).isEqualTo(deletedBefore);
    }

    @Test
    @DisplayName("d. 같은 트랜잭션에서 미리 읽은 상품 엔티티도 벌크 비활성화 뒤에는 비활성으로 보인다")
    void entityReadBeforeBulkIsNotStale() {
        Company company = saveCompany("[BT] 영속성 컨텍스트");
        Product product = saveProduct(company, "상품");

        Boolean activeAfterBulk = transactionTemplate.execute(status -> {
            productRepository.findById(product.getId()).orElseThrow();   // 영속성 컨텍스트에 활성 상태로 올라간다
            productService.deactivateAllByCompany(company.getId());
            return productRepository.findById(product.getId()).orElseThrow().isActive();
        });

        assertThat(activeAfterBulk).isFalse();
    }

    @Test
    @DisplayName("e. 다른 연결이 업체 행을 쥐고 있으면 상품 등록·업체 상태 변경은 약 3초 뒤 잠금 실패, 응답은 409(COMPANY_BUSY)")
    void lockWaitIsCappedAtThreeSeconds() throws Exception {
        Company company = saveCompany("[BT] 잠금 상한");
        Connection lockHolder = lockRow("p_companies", "company_id", company.getId());
        try {
            long begin = System.nanoTime();
            Throwable createFailure = catchThrowable(() -> productService.createProduct(
                    company.getId(), new ProductCreateRequest("새 상품", null, 1000L), MASTER_ID, UserRole.MASTER));
            double createMillis = (System.nanoTime() - begin) / 1e6;

            begin = System.nanoTime();
            Throwable statusFailure = catchThrowable(() -> companyService.changeCompanyStatus(
                    company.getId(), new CompanyStatusRequest(false), UserRole.MASTER));
            double statusMillis = (System.nanoTime() - begin) / 1e6;

            // 변환 전 원래 예외: 같은 트랜잭션에서 SET LOCAL lock_timeout 뒤 잠금 조회만 한다
            Throwable rawFailure = catchThrowable(() -> transactionTemplate.execute(status -> {
                jdbcTemplate.execute("SET LOCAL lock_timeout = '3s'");
                return companyRepository.findByIdForUpdate(company.getId());
            }));

            record("[A2-e] 업체 행을 쥔 상태: 상품 등록 %.1fms → %s, 업체 상태 변경 %.1fms → %s, 원래 예외 %s",
                    createMillis, describe(createFailure), statusMillis, describe(statusFailure), describe(rawFailure));
            assertThat(rawFailure).isInstanceOf(PessimisticLockingFailureException.class);
            // 서비스는 잠금 실패를 그대로 던지고, CompanyExceptionHandler가 409(COMPANY_BUSY)로 바꾼다
            for (Throwable failure : new Throwable[]{createFailure, statusFailure}) {
                assertThat(failure).isInstanceOf(PessimisticLockingFailureException.class);
                assertThat(new CompanyExceptionHandler().handlePessimisticLock((PessimisticLockingFailureException) failure)
                        .getStatusCode()).isEqualTo(HttpStatus.CONFLICT);
            }
            assertThat(createMillis).isBetween(2_500.0, 4_500.0);
            assertThat(statusMillis).isBetween(2_500.0, 4_500.0);
        } finally {
            release(lockHolder);
        }
        assertThat(isCompanyActive(company.getId())).isTrue();   // 상한에 걸린 상태 변경은 롤백된다
    }

    // ---- 도우미 ----

    // 게이트웨이가 넘기는 요청자 헤더(X-User-Id)를 흉내 낸다. Auditing과 벌크 UPDATE가 같은 값을 쓰는지 보려고
    private static void requestBy(UUID userId) {
        MockHttpServletRequest request = new MockHttpServletRequest();
        request.addHeader("X-User-Id", userId.toString());
        RequestContextHolder.setRequestAttributes(new ServletRequestAttributes(request));
    }

    private Map<String, Object> row(UUID productId) {
        return jdbcTemplate.queryForMap(
                "SELECT is_active, version, updated_at, updated_by, deleted_at, deleted_by FROM company_service.p_products WHERE product_id = ?",
                productId);
    }

    private long version(UUID productId) {
        return ((Number) row(productId).get("version")).longValue();
    }

    private static String describe(Throwable failure) {
        if (failure == null) {
            return "성공";
        }
        String text = failure.getClass().getSimpleName();
        if (failure instanceof BusinessException e) {
            text += "(" + e.getErrorCode() + ", " + e.getErrorCode().getStatus().value() + ")";
        }
        Throwable cause = failure.getCause();
        while (cause != null) {
            text += " ← " + cause.getClass().getSimpleName();
            if (cause instanceof java.sql.SQLException sql) {
                text += "[SQLState " + sql.getSQLState() + "]";
            }
            cause = cause.getCause();
        }
        return text;
    }

    private static void record(String format, Object... args) throws java.io.IOException {
        String line = String.format(format, args) + System.lineSeparator();
        java.nio.file.Files.writeString(java.nio.file.Path.of("build", "measure.log"), line, java.nio.charset.StandardCharsets.UTF_8,
                java.nio.file.StandardOpenOption.CREATE, java.nio.file.StandardOpenOption.APPEND);
    }
}
