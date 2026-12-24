package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.model.ApiModels.ExternalReattachResult;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalOwnerLossDeclarer.BindingTarget;

import java.util.List;
import java.util.function.Supplier;

/**
 * Durable audit and idempotency repository for owner-confirmed external
 * binding loss declarations, stored in the existing {@code ma_operation} table
 * (zero DDL).
 */
public interface ExternalOwnerRecoveryRepository {
    record Claim(String operationId, String claimOwner, long claimGeneration,
            List<BindingTarget> targets, ExternalReattachResult replay) {
        public boolean isCompleted() {
            return replay != null;
        }
    }

    boolean isOwnerSelfRecoveryEligible(String tenantId, String actorId, String storageId);

    /**
     * Replays or claims the idempotency slot for {@code idempotencyKey}. Existing
     * completed or in-progress operations are loaded before
     * {@code candidateTargets} is consulted; the supplier is evaluated only when
     * a new operation row is inserted.
     */
    Claim claimOrLoad(String tenantId, String sessionId, String workspaceId,
            String storageId, String actorId, String idempotencyKey, String requestDigest,
            String reason, Supplier<List<BindingTarget>> candidateTargets);

    ExternalReattachResult complete(String tenantId, String sessionId, String workspaceId,
            String storageId, String actorId, String operationId, String idempotencyKey,
            String requestDigest, String claimOwner, long claimGeneration,
            String reason, List<BindingTarget> targets, List<String> clearedBindingIds,
            List<String> evidenceIds, String state);

    void releaseClaim(String tenantId, String sessionId, String storageId,
            String operationId, String claimOwner, long claimGeneration);
}
