package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.model.ApiModels.ExternalReattachResult;

import java.util.List;
import java.util.Optional;

/**
 * Durable audit and idempotency repository for owner-confirmed external
 * binding loss declarations, stored in the existing {@code ma_operation} table
 * (zero DDL).
 */
public interface ExternalOwnerRecoveryRepository {
    boolean isOwnerSelfRecoveryEligible(String tenantId, String actorId, String storageId);

    Optional<ExternalReattachResult> findReplay(String tenantId, String sessionId,
            String storageId, String actorId, String idempotencyKey, String requestDigest);

    ExternalReattachResult recordCompleted(String tenantId, String sessionId, String workspaceId,
            String storageId, String actorId, String operationId, String idempotencyKey,
            String requestDigest, String reason, List<String> clearedBindingIds,
            List<String> evidenceIds, String state);
}
