package com.alibaba.qwen.code.runtimebroker.spi;

import java.util.List;

/**
 * Atomically fences and marks owner-confirmed external-workspace bindings as
 * {@code LOST} with durable {@code RuntimeRecoveryEvidence}.
 */
public interface ExternalOwnerLossDeclarer {
    record BindingTarget(String bindingId, long generation) {
    }

    record ClearedBinding(String bindingId, long generation, String evidenceId) {
    }

    boolean hasRecoverableExternalBinding(String tenantId, String sessionId,
            String workspaceId, String storageId);

    /**
     * Whether the close of this Session waits for a Worker that its owner can declare lost. It stays {@code false}
     * while a stop makes progress.
     */
    boolean hasStalledExternalBinding(String tenantId, String sessionId,
            String workspaceId, String storageId);

    List<BindingTarget> findTargets(String tenantId, String sessionId,
            String workspaceId, String storageId);

    List<ClearedBinding> declareOwnerConfirmedLoss(String tenantId, String sessionId,
            String workspaceId, String storageId, String operationId,
            List<BindingTarget> targets);

    default List<ClearedBinding> declareOwnerConfirmedLoss(String tenantId, String sessionId,
            String workspaceId, String storageId, String operationId) {
        return declareOwnerConfirmedLoss(tenantId, sessionId, workspaceId, storageId,
                operationId, findTargets(tenantId, sessionId, workspaceId, storageId));
    }
}
