package com.yuksabal.company.global.activework;

import com.yuksabal.common.auth.UserRole;
import com.yuksabal.common.exception.BusinessException;
import com.yuksabal.company.company.entity.Company;
import com.yuksabal.company.company.repository.CompanyRepository;
import com.yuksabal.company.global.client.OrderClient;
import com.yuksabal.company.global.client.UserClient;
import com.yuksabal.company.product.entity.Product;
import com.yuksabal.company.product.repository.ProductRepository;
import com.yuksabal.company.product.service.ProductService;
import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

import java.io.IOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.util.UUID;

import static com.yuksabal.common.exception.CommonErrorCode.DEPENDENCY_FAILURE;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowableOfType;

// hub가 죽었을 때 상품 삭제가 얼마 만에, 어떤 결과로 끝나는지 (후보 B). HubClient는 가짜로 바꾸지 않고 실제 Feign·LoadBalancer를 거친다
// 가짜 hub: 로컬 포트 하나를 hub-service 주소로 등록하고
// - 연결 거부: 그 포트를 닫아 둔다 (연결 즉시 거절)
// - 응답 없음: 포트를 열어 두되 accept도 응답도 하지 않는다 (연결은 되지만 응답이 오지 않음 → read timeout)
// 게이트웨이 응답 상한이 5초라, company가 그보다 먼저 502를 내야 호출한 쪽이 "삭제 안 됨"을 알 수 있다
@SpringBootTest
@ActiveProfiles("test")
class ActiveWorkFastFailTest {

    private static final UUID MASTER_ID = UUID.fromString("10000000-0000-4000-8000-000000000001");
    private static final int HUB_PORT = freePort();
    private static ServerSocket silentHub;

    @Autowired
    private ProductService productService;
    @Autowired
    private ActiveWorkGuard activeWorkGuard;
    @Autowired
    private CompanyRepository companyRepository;
    @Autowired
    private ProductRepository productRepository;
    @Autowired
    private JdbcTemplate jdbcTemplate;

    @MockBean
    private UserClient userClient;
    @MockBean
    private OrderClient orderClient;

    @DynamicPropertySource
    static void fakeHub(DynamicPropertyRegistry registry) {
        registry.add("spring.cloud.discovery.client.simple.instances.hub-service[0].uri", () -> "http://127.0.0.1:" + HUB_PORT);
    }

    @BeforeEach
    void closeBreaker() {
        activeWorkGuard.breaker("inventory").reset();
    }

    @AfterEach
    void cleanUp() throws IOException {
        stopSilentHub();
        jdbcTemplate.update("DELETE FROM company_service.p_products");
        jdbcTemplate.update("DELETE FROM company_service.p_companies");
    }

    @AfterAll
    static void tearDown() throws IOException {
        stopSilentHub();
    }

    @Test
    @DisplayName("hub가 연결을 거부하면 재시도까지 1.5초 안에 502이고 상품은 삭제되지 않는다")
    void refusedConnectionFailsFast() {
        UUID productId = inactiveProduct();

        long begin = System.nanoTime();
        BusinessException e = deleteExpectingFailure(productId);
        double millis = (System.nanoTime() - begin) / 1e6;

        assertThat(e.getErrorCode()).isEqualTo(DEPENDENCY_FAILURE);
        assertThat(millis).isLessThan(1_500.0);   // 거절은 바로 오고, 재시도 대기 0.3초 + 0.45초
        assertThat(isDeleted(productId)).isFalse();
    }

    @Test
    @DisplayName("hub가 응답하지 않으면 read timeout 3초 한 번(재시도 없음)에 502이고, 게이트웨이 상한 5초보다 짧다")
    void silentHubFailsWithinGatewayTimeout() throws IOException {
        UUID productId = inactiveProduct();
        startSilentHub();

        long begin = System.nanoTime();
        BusinessException e = deleteExpectingFailure(productId);
        double millis = (System.nanoTime() - begin) / 1e6;

        assertThat(e.getErrorCode()).isEqualTo(DEPENDENCY_FAILURE);
        assertThat(millis).isBetween(2_500.0, 4_500.0);
        assertThat(isDeleted(productId)).isFalse();
    }

    @Test
    @DisplayName("확인 실패가 이어져 서킷이 열리면 hub를 부르지 않고 바로 502, 삭제는 여전히 막힌다")
    void openBreakerStillBlocksDeletion() throws IOException {
        UUID productId = inactiveProduct();
        for (int i = 0; i < 3; i++) {
            deleteExpectingFailure(productId);   // 연결 거부 3번 → 최근 3번 모두 장애
        }
        assertThat(activeWorkGuard.breaker("inventory").getState()).isEqualTo(CircuitBreaker.State.OPEN);

        // 이제 hub가 연결은 받지만 응답하지 않는 상태로 바꾼다. 서킷이 hub를 부르면 3초를 기다리게 된다
        startSilentHub();
        long begin = System.nanoTime();
        BusinessException e = deleteExpectingFailure(productId);
        double millis = (System.nanoTime() - begin) / 1e6;

        assertThat(e.getErrorCode()).isEqualTo(DEPENDENCY_FAILURE);   // 열려 있어도 확인하지 못한 것이라 502
        assertThat(millis).isLessThan(500.0);                          // hub를 부르지 않았다
        assertThat(isDeleted(productId)).isFalse();                    // fail-closed: 삭제되지 않는다
    }

    // ---- 도우미 ----

    private UUID inactiveProduct() {
        Company company = companyRepository.save(Company.builder()
                .hubId(UUID.randomUUID())
                .ownerId(UUID.randomUUID())
                .companyName("[FF] 빠른 실패 " + UUID.randomUUID())
                .address("서울특별시 테스트로 1")
                .build());
        Product product = productRepository.save(Product.builder()
                .company(company)
                .productName("[FF] 상품")
                .unitPrice(1000L)
                .build());
        jdbcTemplate.update("UPDATE company_service.p_products SET is_active = false WHERE product_id = ?", product.getId());
        return product.getId();
    }

    private BusinessException deleteExpectingFailure(UUID productId) {
        BusinessException e = catchThrowableOfType(
                () -> productService.deleteProduct(productId, MASTER_ID, UserRole.MASTER), BusinessException.class);
        assertThat(e).as("삭제가 막혀야 한다").isNotNull();
        return e;
    }

    private boolean isDeleted(UUID productId) {
        Integer count = jdbcTemplate.queryForObject(
                "SELECT count(*) FROM company_service.p_products WHERE product_id = ? AND deleted_at IS NOT NULL",
                Integer.class, productId);
        return count != null && count > 0;
    }

    private static void startSilentHub() throws IOException {
        silentHub = new ServerSocket(HUB_PORT, 50, InetAddress.getLoopbackAddress());
    }

    private static void stopSilentHub() throws IOException {
        if (silentHub != null) {
            silentHub.close();
            silentHub = null;
        }
    }

    private static int freePort() {
        try (ServerSocket socket = new ServerSocket(0)) {
            return socket.getLocalPort();
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }
}
