package com.alibaba.qwen.code.managedagent.repository;

import java.util.List;
import java.util.Map;
import java.util.Optional;

/** Durable mapping of logical pool Workspaces to per-node Git mirror Workspaces and live load queries. */
public interface WorkspacePoolStore {
    public String LOCAL_NODE_ID = "local";
    public String MIRROR_PREPARING = "PREPARING";
    public String MIRROR_READY = "READY";
    public String MIRROR_SYNC_FAILED = "SYNC_FAILED";
    public String MIRROR_DRAINING = "DRAINING";

    public record Member(
            String tenantId,
            String poolWorkspaceId,
            String memberId,
            String nodeId,
            String memberWorkspaceId,
            String repoUrl,
            String mirrorState,
            int priorityWeight,
            Long lastFetchAt,
            String lastErrorCode) { }

    public record NodeLoad(String nodeId, int activeSessions, int activeTurns) { }

    public List<Member> list(String tenantId, String poolWorkspaceId);

    public Optional<Member> find(String tenantId, String poolWorkspaceId, String nodeId);

    public Member bind(Member member);

    public void unbind(String tenantId, String poolWorkspaceId, String nodeId);

    public void recordFetch(
            String tenantId,
            String poolWorkspaceId,
            String nodeId,
            String mirrorState,
            Long fetchedAt,
            String errorCode);

    public Map<String, NodeLoad> activeLoadByNode(String tenantId);
}
