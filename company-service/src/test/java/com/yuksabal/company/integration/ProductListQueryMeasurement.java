package com.yuksabal.company.integration;

import com.yuksabal.company.global.client.HubClient;
import com.yuksabal.company.global.client.OrderClient;
import com.yuksabal.company.global.client.UserClient;
import com.yuksabal.company.product.dto.request.ProductSearchRequest;
import com.yuksabal.company.product.service.ProductService;
import com.yuksabal.company.support.SqlCapture;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Sort;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

import javax.sql.DataSource;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ThreadLocalRandom;
import java.util.function.Supplier;

// 측정 전용 (평소 테스트에서는 돌지 않는다): 상품 목록(업체별·허브별) 조회의 인덱스 전후 비교
// MEASURE=1 MEASURE_PG_URL=jdbc:postgresql://localhost:5432/yuksabal_measure ./gradlew :company-service:test --tests '*ProductListQueryMeasurement'
// Docker 없이 미리 띄운 PostgreSQL에 붙는다. 같은 데이터·같은 JVM에서 인덱스만 바꿔 가며 번갈아 잰다
// 결과는 build/measure.log에 [측정] 줄로 덧붙인다. 판정(assert)은 하지 않는다
@SpringBootTest
@EnabledIfEnvironmentVariable(named = "MEASURE", matches = "1")
class ProductListQueryMeasurement {

    // 데이터 규모는 가정값: 허브 17곳(실제 시드와 같은 수), 업체 1,000곳, 상품 100만 행(5% 삭제)
    private static final int HUBS = 17;
    private static final int COMPANIES = 1_000;
    private static final int PRODUCTS = 1_000_000;

    private static final int ROUNDS = Integer.parseInt(System.getenv().getOrDefault("MEASURE_ROUNDS", "5"));
    private static final int FIRST_ROUND = Integer.parseInt(System.getenv().getOrDefault("MEASURE_FIRST_ROUND", "1"));
    private static final int THREADS = 16;
    private static final int CALLS = 2_000;
    private static final int WARM_UP = 300;
    private static final int INSERTS = 1_000;

    private static final PageRequest NEWEST_FIRST = PageRequest.of(0, 20, Sort.by(Sort.Direction.DESC, "createdAt"));

    // 비교안: 이름 → 만들 인덱스
    private static final List<Variant> VARIANTS = List.of(
            new Variant("V0 인덱스 없음", List.of()),
            new Variant("V1 company_id 단일", List.of(
                    "CREATE INDEX idx_products_company ON company_service.p_products (company_id) WHERE deleted_at IS NULL")),
            new Variant("V2 경로별 복합", List.of(
                    "CREATE INDEX idx_products_company_created ON company_service.p_products (company_id, created_at DESC, product_id) WHERE deleted_at IS NULL",
                    "CREATE INDEX idx_products_created ON company_service.p_products (created_at DESC, product_id) WHERE deleted_at IS NULL")));

    private static final List<String> ALL_INDEXES = List.of("idx_products_company", "idx_products_company_created", "idx_products_created");

    @Autowired
    private ProductService productService;
    @Autowired
    private JdbcTemplate jdbcTemplate;
    @Autowired
    private DataSource dataSource;

    @MockBean
    private HubClient hubClient;
    @MockBean
    private UserClient userClient;
    @MockBean
    private OrderClient orderClient;

    @DynamicPropertySource
    static void datasource(DynamicPropertyRegistry registry) {
        registry.add("spring.datasource.url", () -> System.getenv().getOrDefault(
                "MEASURE_PG_URL", "jdbc:postgresql://localhost:5432/yuksabal_measure"));
        registry.add("spring.datasource.username", () -> System.getenv().getOrDefault("MEASURE_PG_USER", "postgres"));
        registry.add("spring.datasource.password", () -> System.getenv().getOrDefault("MEASURE_PG_PASSWORD", "postgres"));
        registry.add("spring.jpa.hibernate.ddl-auto", () -> "update");
        registry.add("spring.sql.init.mode", () -> "always");
        registry.add("eureka.client.enabled", () -> "false");
        registry.add("spring.jpa.properties.hibernate.session_factory.statement_inspector", SqlCapture.class::getName);
    }

    @Test
    void productListBeforeAfter() throws Exception {
        seedIfEmpty();
        record("[측정] ===== 상품 목록 인덱스 전후 %s, 라운드 %d, 스레드 %d, 호출 %d =====",
                java.time.LocalDateTime.now(), ROUNDS, THREADS, CALLS);

        for (int round = FIRST_ROUND; round < FIRST_ROUND + ROUNDS; round++) {
            for (Variant variant : VARIANTS) {
                apply(variant);
                record("[측정] R%d %s 인덱스 크기 %s", round, variant.name(), indexSizes());

                measureLoad(round, variant, "업체별", () -> new ProductSearchRequest(null, randomCompany(), null, null));
                measureLoad(round, variant, "허브별", () -> new ProductSearchRequest(null, null, randomHub(), null));
                measureInsert(round, variant);
                if (round == FIRST_ROUND) {
                    explain(variant, "업체별", new ProductSearchRequest(null, companyId(1), null, null), companyId(1));
                    explain(variant, "허브별", new ProductSearchRequest(null, null, hubId(3), null), hubId(3));
                }
            }
        }
        apply(VARIANTS.get(VARIANTS.size() - 1));
    }

    // ---- 데이터 ----

    private void seedIfEmpty() {
        Long count = jdbcTemplate.queryForObject("SELECT count(*) FROM company_service.p_products", Long.class);
        if (count != null && count >= PRODUCTS) {
            return;
        }
        jdbcTemplate.update("DELETE FROM company_service.p_products");
        jdbcTemplate.update("DELETE FROM company_service.p_companies");
        jdbcTemplate.update("""
                INSERT INTO company_service.p_companies
                    (company_id, hub_id, owner_id, company_name, address, is_active, version, created_at)
                SELECT md5('c' || g)::uuid, md5('h' || (g % ?))::uuid, md5('o' || g)::uuid,
                       '업체 ' || g, '서울특별시 측정로 ' || g, true, 0, now() - interval '400 days'
                FROM generate_series(1, ?) g
                """, HUBS, COMPANIES);
        // 생성 시각은 약 1년에 고르게 퍼지게, 업체는 고르게 섞이게(곱셈 해시) 배정한다
        jdbcTemplate.update("""
                INSERT INTO company_service.p_products
                    (product_id, company_id, product_name, description, unit_price, is_active, version, created_at, deleted_at)
                SELECT gen_random_uuid(), md5('c' || (1 + (g::bigint * 7919) % ?))::uuid,
                       '상품 ' || g, '측정용 상품 설명 ' || g, 1000 + g % 50000, true, 0,
                       now() - ((? - g) * interval '31 seconds'),
                       CASE WHEN g % 20 = 7 THEN now() END
                FROM generate_series(1, ?) g
                """, COMPANIES, PRODUCTS, PRODUCTS);
        jdbcTemplate.execute("VACUUM ANALYZE company_service.p_products");
        jdbcTemplate.execute("VACUUM ANALYZE company_service.p_companies");
    }

    private static UUID companyId(int n) {
        return md5Uuid("c" + n);
    }

    private static UUID hubId(int n) {
        return md5Uuid("h" + n);
    }

    private static UUID randomCompany() {
        return companyId(1 + ThreadLocalRandom.current().nextInt(COMPANIES));
    }

    private static UUID randomHub() {
        return hubId(ThreadLocalRandom.current().nextInt(HUBS));
    }

    // PostgreSQL md5(text)::uuid 와 같은 값
    private static UUID md5Uuid(String text) {
        try {
            byte[] d = java.security.MessageDigest.getInstance("MD5").digest(text.getBytes(StandardCharsets.UTF_8));
            long hi = 0;
            long lo = 0;
            for (int i = 0; i < 8; i++) {
                hi = (hi << 8) | (d[i] & 0xff);
                lo = (lo << 8) | (d[i + 8] & 0xff);
            }
            return new UUID(hi, lo);
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    // ---- 비교안 적용 ----

    private void apply(Variant variant) {
        for (String index : ALL_INDEXES) {
            jdbcTemplate.execute("DROP INDEX IF EXISTS company_service." + index);
        }
        variant.ddl().forEach(jdbcTemplate::execute);
        jdbcTemplate.execute("VACUUM ANALYZE company_service.p_products");
    }

    private String indexSizes() {
        return jdbcTemplate.queryForList("""
                SELECT c.relname || '=' || pg_size_pretty(pg_relation_size(c.oid)) AS s
                FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'company_service' AND c.relkind = 'i' AND c.relname LIKE 'idx_products%'
                ORDER BY c.relname
                """, String.class).toString();
    }

    // ---- 부하 ----

    private void measureLoad(int round, Variant variant, String path, Supplier<ProductSearchRequest> request) throws Exception {
        ExecutorService pool = Executors.newFixedThreadPool(THREADS);
        try {
            runCalls(pool, WARM_UP, request);
            long started = System.nanoTime();
            List<Long> latencies = runCalls(pool, CALLS, request);
            double seconds = (System.nanoTime() - started) / 1e9;
            Collections.sort(latencies);
            record("[측정] R%d %s %s 호출 %d: p50 %.2fms, p95 %.2fms, p99 %.2fms, 처리량 %.0f건/s",
                    round, variant.name(), path, CALLS,
                    percentile(latencies, 50), percentile(latencies, 95), percentile(latencies, 99), CALLS / seconds);
        } finally {
            pool.shutdownNow();
        }
    }

    private List<Long> runCalls(ExecutorService pool, int calls, Supplier<ProductSearchRequest> request) throws Exception {
        List<Future<Long>> futures = new ArrayList<>(calls);
        for (int i = 0; i < calls; i++) {
            futures.add(pool.submit(() -> {
                ProductSearchRequest r = request.get();
                long t = System.nanoTime();
                productService.getProducts(r, NEWEST_FIRST);
                return System.nanoTime() - t;
            }));
        }
        List<Long> latencies = new ArrayList<>(calls);
        for (Future<Long> f : futures) {
            latencies.add(f.get());
        }
        return latencies;
    }

    private static double percentile(List<Long> sorted, int p) {
        int i = (int) Math.ceil(p / 100.0 * sorted.size()) - 1;
        return sorted.get(Math.max(0, i)) / 1e6;
    }

    // 쓰기 비용: 한 업체에 상품 1,000개 INSERT (한 트랜잭션, 행마다 한 문장). 잰 뒤 지운다
    private void measureInsert(int round, Variant variant) throws java.io.IOException {
        UUID company = companyId(2);
        long t = System.nanoTime();
        jdbcTemplate.execute((Connection c) -> {
            c.setAutoCommit(false);
            try (PreparedStatement ps = c.prepareStatement("""
                    INSERT INTO company_service.p_products
                        (product_id, company_id, product_name, unit_price, is_active, version, created_at)
                    VALUES (gen_random_uuid(), ?, ?, 1000, true, 0, now())
                    """)) {
                for (int i = 0; i < INSERTS; i++) {
                    ps.setObject(1, company);
                    ps.setString(2, "[INS] 상품 " + i);
                    ps.executeUpdate();
                }
            }
            c.commit();
            c.setAutoCommit(true);
            return null;
        });
        double ms = (System.nanoTime() - t) / 1e6;
        jdbcTemplate.update("DELETE FROM company_service.p_products WHERE product_name LIKE '[INS]%'");
        record("[측정] R%d %s INSERT %d행 %.1fms", round, variant.name(), INSERTS, ms);
    }

    // ---- 실제 SQL과 실행 계획 ----

    private void explain(Variant variant, String path, ProductSearchRequest request, UUID key) throws Exception {
        SqlCapture.start();
        productService.getProducts(request, NEWEST_FIRST);
        List<String> sqls = SqlCapture.stop();
        record("[측정] %s %s 요청 1회 SQL %d개", variant.name(), path, sqls.size());
        for (String sql : sqls) {
            String flat = sql.replaceAll("\\s+", " ").trim();
            record("[SQL] %s", flat);
            try (Connection c = dataSource.getConnection();
                 PreparedStatement ps = c.prepareStatement("EXPLAIN (ANALYZE, BUFFERS) " + flat)) {
                bind(ps, flat, key);
                try (ResultSet rs = ps.executeQuery()) {
                    while (rs.next()) {
                        record("[PLAN] %s", rs.getString(1));
                    }
                }
            }
        }
    }

    // 첫 번째 ?는 업체·허브 ID, 나머지는 페이지 값(offset이 있으면 0, 그다음 20)
    private static void bind(PreparedStatement ps, String sql, UUID key) throws java.sql.SQLException {
        int params = (int) sql.chars().filter(ch -> ch == '?').count();
        ps.setObject(1, key);
        if (params == 3) {
            ps.setInt(2, 0);
            ps.setInt(3, 20);
        } else if (params == 2) {
            ps.setInt(2, 20);
        }
    }

    private static void record(String format, Object... args) throws java.io.IOException {
        String line = String.format(format, args) + System.lineSeparator();
        Files.writeString(Path.of("build", "measure.log"), line, StandardCharsets.UTF_8,
                StandardOpenOption.CREATE, StandardOpenOption.APPEND);
    }

    private record Variant(String name, List<String> ddl) {
    }
}
