package com.yuksabal.company.global.lock;

import lombok.RequiredArgsConstructor;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

// 업체 행 잠금(#147)의 대기 상한. 업체 상태 변경·상품 등록·상품 활성화가 잠금 조회 직전에 부른다
// 상한 3초: Feign read timeout 5초보다 짧아야, 호출한 쪽이 시간 초과가 아니라 이유 있는 응답(409)을 받는다
// @QueryHints(jakarta.persistence.lock.timeout)는 Hibernate 6.5 + PostgreSQL에서 SQL에 반영되지 않아(12/6 확인)
// 같은 트랜잭션에서 SET LOCAL lock_timeout을 직접 보낸다. SET LOCAL은 트랜잭션이 끝나면 풀린다
// 주의: 상한은 이 트랜잭션의 이후 모든 잠금 대기(상품 행 UPDATE 포함)에도 걸린다
// 상한을 넘기면 PostgreSQL 55P03 → PessimisticLockingFailureException → CompanyExceptionHandler가 409(COMPANY_BUSY)
@Component
@RequiredArgsConstructor
public class LockTimeout {

    private static final String SET_LOCK_TIMEOUT = "SET LOCAL lock_timeout = '3s'";

    private final JdbcTemplate jdbcTemplate;

    private volatile Boolean postgres;

    // 반드시 트랜잭션 안에서 부른다 (JdbcTemplate이 JPA 트랜잭션의 연결을 같이 쓴다)
    public void applyToCurrentTransaction() {
        if (isPostgres()) {
            jdbcTemplate.execute(SET_LOCK_TIMEOUT);
        }
    }

    // 테스트 프로필의 H2는 SET LOCAL lock_timeout 문법이 없어 PostgreSQL일 때만 보낸다
    private boolean isPostgres() {
        Boolean cached = postgres;
        if (cached == null) {
            cached = Boolean.TRUE.equals(jdbcTemplate.execute((ConnectionCallback<Boolean>) connection ->
                    "PostgreSQL".equals(connection.getMetaData().getDatabaseProductName())));
            postgres = cached;
        }
        return cached;
    }
}
