package com.yuksabal.company.global.activework;

import com.yuksabal.common.exception.BusinessException;
import com.yuksabal.common.feign.FeignServerException;
import com.yuksabal.common.response.ApiErrorDetail;
import feign.RetryableException;
import io.github.resilience4j.circuitbreaker.CallNotPermittedException;
import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import io.github.resilience4j.circuitbreaker.CircuitBreakerConfig;
import io.github.resilience4j.circuitbreaker.CircuitBreakerRegistry;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

import static com.yuksabal.common.exception.CommonErrorCode.DEPENDENCY_FAILURE;
import static com.yuksabal.company.global.exception.CompanyErrorCode.HAS_ACTIVE_WORK;

// 남은 업무(허브 재고·진행 중 주문) 확인. 등록된 ActiveWorkChecker 구현체를 모두 돌려 남은 업무를 모은다
// - 상품·업체 삭제 전 (#137), 업체 관리 허브 변경 전 (#161)
// - 남은 업무가 있으면 409 HAS_ACTIVE_WORK (details에 종류별 이유)
// - 하나라도 확인하지 못하면 502 (확인하지 못한 채로 진행하지 않는다)
// Feign 호출이라 삭제는 DB 트랜잭션 밖에서 부른다 (응답을 기다리는 동안 커넥션을 잡지 않도록)
// 관리 허브 변경은 수정 트랜잭션 안에서 부른다 (MASTER만 하는 드문 작업이라 커넥션 점유는 감수, CompanyService.updateCompany)
// 상대 서비스가 계속 죽어 있으면 매 요청이 연결 시간 초과·재시도를 다 기다린다 → 확인 종류(inventory, order)마다 서킷 브레이커를 둔다
// - 최근 5번 중 3번 이상 확인했고 그 절반 이상이 장애(시간 초과·연결 실패·재시도 뒤 5xx)면 열림 → 10초 동안 호출하지 않고 바로 502
// - 10초 뒤 첫 요청 1건으로 다시 확인(반열림). 성공하면 닫힘, 실패하면 다시 10초 열림
// - 열려 있어도 결과는 같은 502다(확인하지 못한 채로 삭제하지 않는다, fail-closed). 바뀌는 것은 기다리는 시간뿐
// - 409(남은 업무 있음)·4xx는 상대가 응답한 것이라 장애로 세지 않는다
@Slf4j
@Component
public class ActiveWorkGuard {

    static final CircuitBreakerConfig BREAKER_CONFIG = CircuitBreakerConfig.custom()
            .slidingWindowType(CircuitBreakerConfig.SlidingWindowType.COUNT_BASED)
            .slidingWindowSize(5)
            .minimumNumberOfCalls(3)
            .failureRateThreshold(50)
            .waitDurationInOpenState(Duration.ofSeconds(10))
            .permittedNumberOfCallsInHalfOpenState(1)
            .recordExceptions(RetryableException.class, FeignServerException.class)
            .build();

    // Spring이 ActiveWorkChecker 구현체(@Component)를 모두 찾아 목록으로 넣어 준다
    private final List<ActiveWorkChecker> checkers;
    private final CircuitBreakerRegistry breakers = CircuitBreakerRegistry.of(BREAKER_CONFIG);

    public ActiveWorkGuard(List<ActiveWorkChecker> checkers) {
        this.checkers = checkers;
        breakers.getEventPublisher().onEntryAdded(added -> added.getAddedEntry().getEventPublisher()
                .onStateTransition(event -> log.warn("남은 업무 확인 서킷 브레이커 상태 변경. type={}, {}",
                        event.getCircuitBreakerName(), event.getStateTransition())));
    }

    public void validateDeletable(ActiveWorkTarget target, UUID id) {
        validateNoActiveWork(target, id, target.getObjectName() + " 삭제할");
    }

    // 관리 허브를 바꾸면 이전 허브의 재고는 주문으로 빠질 수 없고, 진행 중 주문이 취소되면 복원 재고도 이전 허브로 돌아간다
    // → 업체 삭제와 같은 기준(업체 상품의 재고, 공급·요청 업체로 걸린 진행 중 주문)으로 확인한다
    public void validateHubChangeable(UUID companyId) {
        validateNoActiveWork(ActiveWorkTarget.COMPANY, companyId, "업체의 관리 허브를 바꿀");
    }

    // action: 메시지의 "~ 수 없습니다" 앞부분 (예: "상품을 삭제할", "업체의 관리 허브를 바꿀")
    private void validateNoActiveWork(ActiveWorkTarget target, UUID id, String action) {
        List<ApiErrorDetail> blockers = new ArrayList<>();
        for (ActiveWorkChecker checker : checkers) {
            for (String reason : findBlockers(checker, target, id, action)) {
                blockers.add(new ApiErrorDetail(checker.type(), reason));
            }
        }
        if (!blockers.isEmpty()) {
            throw new BusinessException(HAS_ACTIVE_WORK,
                    "재고나 진행 중인 주문이 있어 " + action + " 수 없습니다.", blockers);
        }
    }

    // 구현체가 직접 판단한 예외(BusinessException)는 그대로 두고, 그 외(Feign 오류·타임아웃 등)는 502로 바꾼다
    private List<String> findBlockers(ActiveWorkChecker checker, ActiveWorkTarget target, UUID id, String action) {
        try {
            return breaker(checker.type()).executeSupplier(() -> checker.findBlockers(target, id));
        } catch (BusinessException e) {
            throw e;
        } catch (CallNotPermittedException e) {
            // 열림: 상대 서비스를 부르지 않고 바로 막는다
            log.warn("남은 업무 확인 생략(서킷 열림). type={}, {}={}", checker.type(), target.getIdName(), id);
            throw new BusinessException(DEPENDENCY_FAILURE,
                    "남은 업무를 확인하지 못해 " + action + " 수 없습니다.");
        } catch (RuntimeException e) {
            // 상대 서비스 오류·타임아웃·4xx(계약 불일치 포함) 모두 "확인하지 못함"으로 보고 막는다
            log.error("남은 업무 확인 실패. type={}, {}={}", checker.type(), target.getIdName(), id, e);
            throw new BusinessException(DEPENDENCY_FAILURE,
                    "남은 업무를 확인하지 못해 " + action + " 수 없습니다.");
        }
    }

    // 확인 종류(inventory, order)마다 하나. 테스트에서 상태를 볼 수 있게 패키지 범위로 둔다
    CircuitBreaker breaker(String type) {
        return breakers.circuitBreaker(type);
    }
}
