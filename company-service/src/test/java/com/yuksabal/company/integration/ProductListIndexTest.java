package com.yuksabal.company.integration;

import com.yuksabal.company.global.client.HubClient;
import com.yuksabal.company.global.client.OrderClient;
import com.yuksabal.company.global.client.UserClient;
import com.yuksabal.company.product.dto.request.ProductSearchRequest;
import com.yuksabal.company.product.service.ProductService;
import com.yuksabal.company.support.SqlCapture;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIf;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Sort;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.DockerClientFactory;
import org.testcontainers.containers.PostgreSQLContainer;

import javax.sql.DataSource;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

// 상품 목록(업체별·허브별, 최신순)이 정렬 단계 없이 인덱스 순서로 앞 20건만 읽는지 고정한다
// - 실제 API가 만드는 SQL을 가로채(SqlCapture) 그 SQL 그대로 실행 계획을 본다 → 정렬 조건·조인 모양이 바뀌면 깨진다
// - 데이터가 작으면 플래너가 전체 스캔을 고르므로 enable_seqscan을 끄고 "이 인덱스로 처리할 수 있는가"만 본다
// - PostgreSQL 전용(부분 인덱스). Docker가 있으면 컨테이너, 없으면 TEST_PG_URL의 DB를 쓰고, 둘 다 없으면 건너뛴다
@SpringBootTest
@ActiveProfiles("test")
@EnabledIf("postgresAvailable")
class ProductListIndexTest {

    private static final String EXTERNAL_URL = System.getenv("TEST_PG_URL");
    private static PostgreSQLContainer<?> postgres;

    private static final UUID HUB_ID = UUID.fromString("20000000-0000-4000-8000-000000000001");
    private static final PageRequest NEWEST_FIRST = PageRequest.of(0, 20, Sort.by(Sort.Direction.DESC, "createdAt"));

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

    private UUID companyId;

    static boolean postgresAvailable() {
        return EXTERNAL_URL != null || DockerClientFactory.instance().isDockerAvailable();
    }

    @DynamicPropertySource
    static void datasource(DynamicPropertyRegistry registry) {
        if (EXTERNAL_URL != null) {
            registry.add("spring.datasource.url", () -> EXTERNAL_URL);
            registry.add("spring.datasource.username", () -> System.getenv().getOrDefault("TEST_PG_USER", "postgres"));
            registry.add("spring.datasource.password", () -> System.getenv().getOrDefault("TEST_PG_PASSWORD", "postgres"));
        } else {
            postgres = new PostgreSQLContainer<>("postgres:16");
            postgres.start();
            registry.add("spring.datasource.url", postgres::getJdbcUrl);
            registry.add("spring.datasource.username", postgres::getUsername);
            registry.add("spring.datasource.password", postgres::getPassword);
        }
        registry.add("spring.datasource.driver-class-name", () -> "org.postgresql.Driver");
        registry.add("spring.sql.init.mode", () -> "always");
        registry.add("spring.jpa.properties.hibernate.session_factory.statement_inspector", SqlCapture.class::getName);
    }

    @BeforeEach
    void setUp() {
        companyId = UUID.randomUUID();
        jdbcTemplate.update("""
                INSERT INTO company_service.p_companies
                    (company_id, hub_id, owner_id, company_name, address, is_active, version, created_at)
                VALUES (?, ?, ?, '[IDX] 업체', '서울특별시 테스트로 1', true, 0, now())
                """, companyId, HUB_ID, UUID.randomUUID());
        jdbcTemplate.update("""
                INSERT INTO company_service.p_products
                    (product_id, company_id, product_name, unit_price, is_active, version, created_at)
                SELECT gen_random_uuid(), ?, '[IDX] 상품 ' || g, 1000, true, 0, now() - g * interval '1 minute'
                FROM generate_series(1, 50) g
                """, companyId);
        jdbcTemplate.execute("ANALYZE company_service.p_products");
    }

    @AfterEach
    void cleanUp() {
        jdbcTemplate.update("DELETE FROM company_service.p_products WHERE company_id = ?", companyId);
        jdbcTemplate.update("DELETE FROM company_service.p_companies WHERE company_id = ?", companyId);
    }

    @Test
    void 업체별_목록은_복합_인덱스_순서로_읽어_정렬하지_않는다() throws Exception {
        List<String> sqls = capture(new ProductSearchRequest(null, companyId, null, null));

        assertThat(sqls).hasSize(2); // 목록 + count. 업체 조인·추가 조회 없음
        assertThat(sqls.get(0)).doesNotContain("p_companies");

        String listPlan = plan(sqls.get(0), companyId);
        assertThat(listPlan).contains("idx_products_company_created").doesNotContain("Sort");
        assertThat(plan(sqls.get(1), companyId)).contains("idx_products_company_created");
    }

    @Test
    void 허브별_목록은_최신순_인덱스를_따라_읽어_정렬하지_않는다() throws Exception {
        List<String> sqls = capture(new ProductSearchRequest(null, null, HUB_ID, null));

        assertThat(sqls).hasSize(2);
        String listPlan = plan(sqls.get(0), HUB_ID);
        assertThat(listPlan).contains("idx_products_created").doesNotContain("Sort");
    }

    private List<String> capture(ProductSearchRequest request) {
        SqlCapture.start();
        productService.getProducts(request, NEWEST_FIRST);
        return SqlCapture.stop().stream().map(sql -> sql.replaceAll("\\s+", " ").trim()).toList();
    }

    // 가로챈 SQL 그대로 EXPLAIN. 첫 번째 ?는 업체·허브 ID, 나머지는 페이지 값
    private String plan(String sql, UUID key) throws Exception {
        try (Connection c = dataSource.getConnection()) {
            try (Statement s = c.createStatement()) {
                s.execute("SET enable_seqscan = off");
            }
            try (PreparedStatement ps = c.prepareStatement("EXPLAIN " + sql)) {
                int params = (int) sql.chars().filter(ch -> ch == '?').count();
                ps.setObject(1, key);
                if (params == 3) {
                    ps.setInt(2, 0);
                    ps.setInt(3, 20);
                } else if (params == 2) {
                    ps.setInt(2, 20);
                }
                List<String> lines = new ArrayList<>();
                try (ResultSet rs = ps.executeQuery()) {
                    while (rs.next()) {
                        lines.add(rs.getString(1));
                    }
                }
                return String.join("\n", lines);
            } finally {
                try (Statement s = c.createStatement()) {
                    s.execute("RESET enable_seqscan");
                }
            }
        }
    }
}
