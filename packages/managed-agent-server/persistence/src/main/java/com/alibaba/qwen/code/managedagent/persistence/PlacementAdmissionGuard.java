package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspacePoolStore;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.util.List;
import java.util.Map;

/** Re-validates the selected pool member's node capacity under the admission transaction's row locks. */
final class PlacementAdmissionGuard {
    private final JdbcTemplate jdbc;
    private final ObjectMapper json;

    PlacementAdmissionGuard(JdbcTemplate jdbc, ObjectMapper json) {
        this.jdbc = jdbc;
        this.json = json;
    }

    void reserve(String tenantId, SessionWorktreeStore.Plan worktree, String memberWorkspaceId,
            String memberNodeId) {
        if (!worktree.placementNodeId().equals(memberNodeId)) {
            throw new ManagedAgentException(409, "workspace_node_mismatch",
                    "Member workspace is not hosted on compute node " + worktree.placementNodeId() + ".");
        }
        reserve(tenantId, worktree.poolWorkspaceId(), worktree.placementNodeId(), memberWorkspaceId,
                worktree.placementMaxSessions(), worktree.placementMaxTurns());
    }

    void reserve(
            String tenantId,
            String poolWorkspaceId,
            String nodeId,
            String memberWorkspaceId,
            int fallbackMaxSessions,
            int fallbackMaxTurns) {
        List<Map<String, String>> members = jdbc.query(
                "SELECT pool_workspace_id, member_workspace_id FROM ma_workspace_pool_member"
                        + " WHERE tenant_id = ? AND node_id = ? FOR UPDATE",
                (row, index) -> Map.of(
                        "pool", row.getString(1),
                        "member", row.getString(2)),
                tenantId, nodeId);
        boolean matched = members.stream().anyMatch(member ->
                poolWorkspaceId.equals(member.get("pool"))
                        && memberWorkspaceId.equals(member.get("member")));
        if (!matched) {
            throw new ManagedAgentException(409, "workspace_node_mismatch",
                    "Pool member changed during session admission.");
        }
        int maxSessions = fallbackMaxSessions;
        int maxTurns = fallbackMaxTurns;
        if (!WorkspacePoolStore.LOCAL_NODE_ID.equals(nodeId)) {
            List<int[]> limits = jdbc.query(
                    "SELECT max_sessions, max_concurrent_turns FROM ma_runtime_node"
                            + " WHERE tenant_id = ? AND node_id = ? AND status = ? FOR UPDATE",
                    (row, index) -> new int[] {row.getInt(1), row.getInt(2)},
                    tenantId, nodeId, "ONLINE");
            if (limits.isEmpty()) {
                throw capacityExhausted(nodeId + "=offline");
            }
            maxSessions = limits.getFirst()[0];
            maxTurns = limits.getFirst()[1];
        }
        int[] load = activeLoad(tenantId, nodeId);
        if (maxSessions <= 0 || maxTurns <= 0 || load[0] >= maxSessions || load[1] >= maxTurns) {
            throw capacityExhausted(nodeId + "=full");
        }
    }

    private static ManagedAgentException capacityExhausted(String detail) {
        return new ManagedAgentException(503, "compute_node_capacity_exhausted",
                "No compute node in workspace pool has available capacity (" + detail + ").");
    }

    private int[] activeLoad(String tenantId, String nodeId) {
        int[] counts = new int[2];
        jdbc.query("SELECT st.storage_kind, st.registration_json FROM ma_session s"
                        + " JOIN ma_storage st ON st.tenant_id = s.tenant_id AND st.storage_id = s.workspace_storage_id"
                        + " WHERE s.tenant_id = ? AND s.status = 'ACTIVE' AND s.deleted_at IS NULL FOR UPDATE",
                row -> {
                    if (nodeId.equals(resolveNodeId(row.getString(1), row.getString(2)))) {
                        counts[0]++;
                    }
                }, tenantId);
        jdbc.query("SELECT st.storage_kind, st.registration_json FROM ma_turn t"
                        + " JOIN ma_session s ON s.tenant_id = t.tenant_id AND s.session_id = t.session_id"
                        + " JOIN ma_storage st ON st.tenant_id = s.tenant_id AND st.storage_id = s.workspace_storage_id"
                        + " WHERE t.tenant_id = ? AND t.status IN ('ACCEPTED', 'RUNNING', 'CANCELLING') FOR UPDATE",
                row -> {
                    if (nodeId.equals(resolveNodeId(row.getString(1), row.getString(2)))) {
                        counts[1]++;
                    }
                }, tenantId);
        return counts;
    }

    private String resolveNodeId(String storageKind, String registrationJson) {
        if ("SSH_LOCAL".equals(storageKind) && registrationJson != null && !registrationJson.isBlank()) {
            try {
                String nodeId = json.readTree(registrationJson).path("nodeId").asText("");
                if (!nodeId.isBlank()) {
                    return nodeId;
                }
            } catch (IOException ignored) {
                return WorkspacePoolStore.LOCAL_NODE_ID;
            }
        }
        return WorkspacePoolStore.LOCAL_NODE_ID;
    }
}
