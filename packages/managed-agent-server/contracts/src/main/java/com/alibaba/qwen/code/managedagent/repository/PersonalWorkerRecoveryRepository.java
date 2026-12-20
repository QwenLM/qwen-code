package com.alibaba.qwen.code.managedagent.repository;

import java.util.List;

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
            List<ReattachTarget> verifiedBindings,
            long confirmedAtMillis);

    BlockedPersonalWorker findBlockedPersonalWorker(
            String tenantId, String workspaceId, String sessionId);

    List<BlockedPersonalWorker> findBlockedPersonalWorkers(
            String tenantId, String workspaceId, String sessionId);

    List<TransitionedBinding> findLostBindingsForSession(
            String tenantId, String workspaceId, String sessionId);

    record ReattachResult(
            String sessionId,
            String workspaceId,
            String nodeId,
            boolean recovered,
            String state,
            int releasedBindings) {}

    record TransitionedBinding(String bindingId, long generation) {}

    record ReattachTarget(String bindingId, long generation, String runtimeInstanceId) {}

    record BlockedPersonalWorker(
            String bindingId,
            long generation,
            String nodeId,
            String deviceName,
            String ownerActorId,
            String runtimeInstanceId,
            String runtimeIncarnation,
            String interruptedToolSummary) {}
}
