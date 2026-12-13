package com.yuksabal.company.product.repository;

import com.yuksabal.company.product.entity.Product;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.JpaSpecificationExecutor;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

import java.time.LocalDateTime;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

public interface ProductRepository extends
        JpaRepository<Product, UUID>,
        JpaSpecificationExecutor<Product> {

    // 업체 삭제 시 함께 지울 상품 조회. 이미 삭제된 상품은 @SQLRestriction으로 빠진다
    List<Product> findAllByCompanyId(UUID companyId);

    // 상품의 업체 ID만 조회한다 (상품 엔티티를 영속성 컨텍스트에 올리지 않음, #147)
    // 업체 행을 잠근 뒤에 상품을 읽어야 잠금을 기다리는 동안 바뀐 상품 상태를 놓치지 않는다
    @Query("select p.company.id from Product p where p.id = :productId")
    Optional<UUID> findCompanyIdById(@Param("productId") UUID productId);

    // 업체 비활성화 전용 벌크 UPDATE (상품 N개를 UPDATE 한 번으로). 엔티티를 거치지 않으므로 자동으로 되던 것을 직접 한다
    // → version + 1: 빼면 비활성화 전에 읽은 상품의 늦은 수정이 409가 아니라 성공해 is_active를 되살린다(갱신 손실, 12/3에 막은 것)
    // → updated_at·updated_by: Auditing 대신 직접 채운다. deleted_at IS NULL: @SQLRestriction에 기대지 않고 직접 거른다
    // → is_active = true: 이미 비활성인 상품은 버전을 올리지 않는다(정상 수정을 쓸데없이 409로 만들지 않게)
    // clearAutomatically: 같은 트랜잭션에서 미리 읽은 상품 엔티티가 낡은 값을 들고 있지 않게 영속성 컨텍스트를 비운다
    // flushAutomatically: 그 전에 쌓인 변경(예: 업체 상태)을 먼저 DB에 반영한다. 비우면 사라지기 때문
    @Modifying(clearAutomatically = true, flushAutomatically = true)
    @Query("""
            update Product p
            set p.isActive = false, p.updatedAt = :now, p.updatedBy = :auditor, p.version = p.version + 1
            where p.company.id = :companyId and p.isActive = true and p.deletedAt is null
            """)
    int deactivateAllByCompanyId(@Param("companyId") UUID companyId, @Param("now") LocalDateTime now,
                                 @Param("auditor") UUID auditor);

    // 업체 삭제 전용 벌크 Soft Delete. 위와 같은 이유로 version + 1과 감사 컬럼을 직접 채운다
    // updated_*는 엔티티 방식(Auditing)과 같게 요청자, deleted_by는 삭제를 요청한 회원
    @Modifying(clearAutomatically = true, flushAutomatically = true)
    @Query("""
            update Product p
            set p.deletedAt = :now, p.deletedBy = :deletedBy, p.updatedAt = :now, p.updatedBy = :auditor,
                p.version = p.version + 1
            where p.company.id = :companyId and p.deletedAt is null
            """)
    int softDeleteAllByCompanyId(@Param("companyId") UUID companyId, @Param("now") LocalDateTime now,
                                 @Param("deletedBy") UUID deletedBy, @Param("auditor") UUID auditor);
}
