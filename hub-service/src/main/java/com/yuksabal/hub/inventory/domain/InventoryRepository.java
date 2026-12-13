package com.yuksabal.hub.inventory.domain;

import jakarta.persistence.LockModeType;
import jakarta.persistence.QueryHint;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.JpaSpecificationExecutor;
import org.springframework.data.jpa.repository.Lock;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.jpa.repository.QueryHints;
import org.springframework.data.repository.query.Param;

import java.time.LocalDateTime;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

public interface InventoryRepository extends
        JpaRepository<Inventory, UUID>,
        JpaSpecificationExecutor<Inventory> {

    // 상품 재고는 업체 관리 허브 한 곳에만 생겨 보통 0~1건이다.
    // 업체 허브가 바뀌면 2건이 될 수 있어 Optional 대신 List로 받는다 (Optional이면 2건일 때 500)
    List<Inventory> findByProductId(UUID productId);

    // 한 허브에 같은 상품 재고는 하나다
    Optional<Inventory> findByHubIdAndProductId(UUID hubId, UUID productId);

    // 상품·업체 삭제 전 재고 확인 (내부 API). 업체 허브가 바뀌면 같은 상품 재고가 여러 건일 수 있어 exists로 본다
    // 삭제된 재고는 @SQLRestriction으로 제외된다
    boolean existsByProductIdAndQuantityValueGreaterThan(UUID productId, int quantity);

    boolean existsByCompanyIdAndQuantityValueGreaterThan(UUID companyId, int quantity);

    // 주문 차감·복원이 로그를 확인하기 전에 재고 행을 잠근다 (SELECT ... FOR UPDATE, 비관적 락)
    // 같은 재고의 차감·복원은 여기서 줄을 서서, 뒤에 온 요청은 앞 요청이 커밋한 로그를 보고 판단한다
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("SELECT i FROM Inventory i WHERE i.hubId = :hubId AND i.productId = :productId")
    Optional<Inventory> findByHubIdAndProductIdForUpdate(@Param("hubId") UUID hubId,
                                                         @Param("productId") UUID productId);

    // 주문 차감이 먼저 기다리지 않고 잡아 보는 잠금 (#305). SELECT ... FOR NO KEY UPDATE SKIP LOCKED
    // 다른 트랜잭션이 이 행을 잠그고 있으면 기다리지 않고 빈 값. 재고 행이 없을 때도 빈 값이다
    // lock.timeout -2 = Hibernate LockOptions.SKIP_LOCKED
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @QueryHints(@QueryHint(name = "jakarta.persistence.lock.timeout", value = "-2"))
    @Query("SELECT i FROM Inventory i WHERE i.hubId = :hubId AND i.productId = :productId")
    Optional<Inventory> findByHubIdAndProductIdForUpdateSkipLocked(@Param("hubId") UUID hubId,
                                                                   @Param("productId") UUID productId);

    // 주문 차감의 품절 확인용 현재 수량 (잠금 없음, #305). 엔티티가 아니라 수량만 읽는다
    // 같은 트랜잭션에서 엔티티를 잠금 없이 먼저 불러오면, 뒤의 잠금 조회가 영속성 컨텍스트에 있던 그 엔티티(잠그기 전 수량)를
    // 그대로 돌려줘 이전 수량으로 차감하게 된다
    @Query("SELECT i.quantity.value FROM Inventory i WHERE i.hubId = :hubId AND i.productId = :productId")
    Optional<Integer> findQuantityByHubIdAndProductId(@Param("hubId") UUID hubId, @Param("productId") UUID productId);

    // 현재 수량이 expectedQuantity일 때만 바꾼다 (CAS). 수정한 행 수를 반환하고, 0이면 재고가 없거나 수량이 바뀐 것
    // 벌크 UPDATE는 JPA Auditing을 거치지 않아 updatedAt·updatedBy를 직접 넣고, 삭제된 재고 제외 조건도 명시한다
    @Modifying
    @Query("""
            UPDATE Inventory i
            SET i.quantity.value = :quantity, i.updatedAt = :now, i.updatedBy = :userId
            WHERE i.id = :inventoryId
              AND i.quantity.value = :expectedQuantity
              AND i.deletedAt IS NULL
            """)
    int updateQuantityIfMatches(@Param("inventoryId") UUID inventoryId,
                                @Param("expectedQuantity") int expectedQuantity,
                                @Param("quantity") int quantity,
                                @Param("now") LocalDateTime now,
                                @Param("userId") UUID userId);

    // 입고: 수량만큼 늘린다. 현재 수량에 더하는 원자 UPDATE라 잠그지 않아도 동시 입고·주문 차감과 덮어쓰지 않는다
    // 벌크 UPDATE는 JPA Auditing을 거치지 않아 updatedAt·updatedBy를 직접 넣고, 삭제된 재고 제외 조건도 명시한다
    // 먼저 불러온 엔티티에 이전 수량이 남지 않도록 영속성 컨텍스트를 비운다
    @Modifying(clearAutomatically = true)
    @Query("""
            UPDATE Inventory i
            SET i.quantity.value = i.quantity.value + :quantity, i.updatedAt = :now, i.updatedBy = :userId
            WHERE i.id = :inventoryId
              AND i.deletedAt IS NULL
            """)
    int increaseQuantity(@Param("inventoryId") UUID inventoryId,
                         @Param("quantity") int quantity,
                         @Param("now") LocalDateTime now,
                         @Param("userId") UUID userId);
}
