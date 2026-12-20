package com.alibaba.qwen.code.managedagent.repository;

/** Persistence contract for audited user-confirmed Personal NAT Worker restart recovery. */
public interface PersonalWorkerRecoveryRepository {
    ReattachResult confirmPersonalWorkerReattach(
            String tenantId,
            String actorId,
            String sessionId,
            String workspaceId,
            String nodeId,
            String agentBootId,
            String hostBootId,
            long confirmedAtMillis);

    record ReattachResult(
            String sessionId,
            String workspaceId,
            String nodeId,
            boolean recovered,
            String state,
            int releasedBindings) {}
}
