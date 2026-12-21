package com.alibaba.qwen.code.runtimebroker.spi;

import java.util.List;

/**
 * Atomically fences and marks owner-confirmed external-workspace bindings as
 * {@code LOST} with durable {@code RuntimeRecoveryEvidence}.
 */
public interface ExternalOwnerLossDeclarer {
    record ClearedBinding(String bindingId, long generation, String evidenceId) {
    }

    boolean hasRecoverableExternalBinding(String tenantId, String sessionId,
            String workspaceId, String storageId);

    List<ClearedBinding> declareOwnerConfirmedLoss(String tenantId, String sessionId,
            String workspaceId, String storageId, String operationId);
}
