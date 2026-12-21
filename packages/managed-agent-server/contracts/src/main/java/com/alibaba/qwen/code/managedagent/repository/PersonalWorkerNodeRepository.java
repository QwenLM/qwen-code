package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerNode;

import java.util.List;

/** Persistence contract for enrolled Personal NAT Worker devices. */
public interface PersonalWorkerNodeRepository {
    void insert(WorkerNode node);

    WorkerNode findById(String tenantId, String nodeId);

    WorkerNode findActiveByTokenHash(String tokenHash);

    List<WorkerNode> listByOwner(String tenantId, String actorId, boolean includeRevoked);

    int countActiveByOwner(String tenantId, String actorId);

    int countActiveByTenant(String tenantId);

    boolean rename(String tenantId, String actorId, String nodeId, String displayName, long now);

    boolean revoke(String tenantId, String actorId, String nodeId, long now);

    boolean rotateToken(
            String tenantId,
            String nodeId,
            long expectedGeneration,
            String newTokenHash,
            long now);

    boolean recordHeartbeat(
            String tenantId,
            String nodeId,
            long expectedTokenGeneration,
            String connectionId,
            String agentBootId,
            String hostBootId,
            int protocolVersion,
            String clientVersion,
            String platform,
            List<String> capabilities,
            List<String> allowedRoots,
            long now);

    boolean isTokenGenerationActive(String tenantId, String nodeId, long tokenGeneration);

    int markStaleNodesOffline(long staleBeforeMillis, long now);
}
