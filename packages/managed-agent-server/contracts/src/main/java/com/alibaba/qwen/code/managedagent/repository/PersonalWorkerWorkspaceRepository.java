package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.runtimebroker.spi.PersonalWorkerRelayPort.PersonalWorkerStorage;

/** Persistence contract for Personal NAT Worker Workspace storage registrations. */
public interface PersonalWorkerWorkspaceRepository {
    RegisteredPersonalWorkspace registerWorkspace(
            String tenantId,
            String actorId,
            String nodeId,
            String canonicalRoot,
            String displayName,
            String platform,
            String markerId,
            String idempotencyKey);

    PersonalWorkerStorage findStorage(String tenantId, String workspaceId, String storageId);

    PersonalWorkerStorage findStorageByWorkspace(String tenantId, String workspaceId);

    PersonalWorkerStorage findStorageByStorageId(String tenantId, String storageId);

    default String findSessionActorId(String tenantId, String sessionId) {
        return null;
    }

    record RegisteredPersonalWorkspace(
            String workspaceId,
            String storageId,
            String nodeId,
            String canonicalRoot,
            String displayName,
            boolean created) {}
}
