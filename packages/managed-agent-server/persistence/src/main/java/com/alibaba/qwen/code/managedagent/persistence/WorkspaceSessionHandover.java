package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.CommandRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.List;
import java.util.Map;
import java.util.Optional;

final class WorkspaceSessionHandover {
    private final JdbcTemplate jdbc;
    private final AgentStoreRows storeRows;
    private final AgentSessionCommands sessionCommands;
    private final AgentSessionPolicies sessionPolicies;
    private final JdbcManagedWorkspaceRegistry workspaces;

    WorkspaceSessionHandover(JdbcTemplate jdbc, AgentStoreRows storeRows,
            AgentSessionCommands sessionCommands, AgentSessionPolicies sessionPolicies,
            JdbcManagedWorkspaceRegistry workspaces) {
        this.jdbc = jdbc;
        this.storeRows = storeRows;
        this.sessionCommands = sessionCommands;
        this.sessionPolicies = sessionPolicies;
        this.workspaces = workspaces;
    }

    void handoverWorkspaceSession(String tenantId, String sessionId, String actorId,
            String recipientActorId, String scopedKey, String requestDigest) {
        WorkspaceMigrationAdmission.lockTenant(jdbc, tenantId);
        SessionRecord session = storeRows.requireSessionForUpdate(tenantId, sessionId);
        ManagedWorkspaceRegistry.requireSessionVisibility(session, actorId, workspaces);
        if (session.deletedAt() != null || "DELETED".equals(session.status())
                || session.workspace() != null
                && !workspaces.canRead(tenantId, actorId, session.workspace().getWorkspaceId())) {
            throw new ManagedAgentException(404, "session_not_found", "The Session was not found.");
        }
        String operation = "HANDOVER_SESSION";
        Optional<CommandRecord> receipt = sessionCommands.findCommand(tenantId, operation, scopedKey);
        if (receipt.isPresent()) {
            CommandRecord original = receipt.get();
            if (!original.admitsReplayBy(actorId) || !sessionId.equals(original.sessionId())
                    || !requestDigest.equals(original.requestDigest())) {
                throw new ManagedAgentException(409, "idempotency_conflict",
                        "The idempotency key was reused with different content.");
            }
            return;
        }
        String owner = workspaces.effectiveSessionOwner(tenantId, sessionId);
        if (owner == null || owner.isBlank()) {
            throw new ManagedAgentException(403, "owner_unattributable",
                    "The Session has no recorded owner or creator.");
        }
        if (session.workspace() == null) {
            throw handoverUnsupported();
        }
        if (!owner.equals(actorId)) {
            throw new ManagedAgentException(403, "session_operation_forbidden",
                    "Only the Session owner may hand it over.");
        }
        AgentSessionPolicies.requireSessionStatus(session.status(), "ACTIVE");
        requireHandoverScope(session);

        String workspaceId = session.workspace().getWorkspaceId();
        var grants = jdbc.query("SELECT actor_id, role FROM ma_workspace_access WHERE tenant_id = ?"
                + " AND workspace_id = ? AND actor_id = ? FOR UPDATE",
                (row, index) -> recipientActorId.equals(row.getString("actor_id"))
                        && List.of("OPERATOR", "OWNER").contains(row.getString("role")),
                tenantId, workspaceId, recipientActorId);
        if (grants.isEmpty() || !grants.getFirst()) {
            throw new ManagedAgentException(403, "handover_recipient_forbidden",
                    "The recipient must have Workspace operator access.");
        }
        WorkspaceMigrationAdmission.requireOpenForAdmission(jdbc, tenantId, session.workspace().getStorageId());
        SessionWorkAdmission.requireIdle(jdbc, storeRows, session);
        requireHandoverQueueIdle(tenantId, sessionId);
        if (sessionPolicies.hasRetainedRuntimeSession(tenantId, sessionId)) {
            throw new ManagedAgentException(409, "session_context_busy",
                    "Release the existing Session runtime before handover.");
        }

        var worktreeStates = jdbc.queryForList("SELECT state FROM ma_session_worktree WHERE tenant_id = ?"
                + " AND session_id = ? AND state <> 'REMOVED' FOR UPDATE", String.class, tenantId, sessionId);
        if (!worktreeStates.isEmpty() && !"READY".equals(worktreeStates.getFirst())) {
            throw new ManagedAgentException(409, "session_context_busy",
                    "The Session worktree must be ready before handover.");
        }
        if (!owner.equals(recipientActorId) && !jdbc.queryForList("SELECT 1 FROM ma_resource"
                + " WHERE tenant_id = ? AND session_id = ? AND kind = ?"
                + " AND resource_id NOT LIKE ? LIMIT 1 FOR UPDATE",
                tenantId, sessionId, InstructionTexts.USER_KIND, JournalResourceWrites.DEFAULT_USER_PREFIX + "%").isEmpty()) {
            throw new ManagedAgentException(409, "handover_unsupported",
                    "Sessions with pinned user instructions do not support ownership handover.");
        }

        long now = storeRows.lifecycleDatabaseTime();
        sessionCommands.insertCommand(tenantId, operation, scopedKey, requestDigest, sessionId,
                null, "COMPLETED", session.status(), AgentSessionCommands.commandActorKey(tenantId, actorId), now);
        if (!owner.equals(recipientActorId)) {
            jdbc.update("UPDATE ma_session SET owner_actor_key = ?, execution_actor_key = ?,"
                    + " gmt_modified = ?, version = version + 1 WHERE tenant_id = ? AND session_id = ?",
                    recipientActorId, recipientActorId, now, tenantId, sessionId);
            if (!worktreeStates.isEmpty()) {
                jdbc.update("UPDATE ma_session_worktree SET owner_actor_key = ?, revision = revision + 1,"
                        + " gmt_modified = ? WHERE tenant_id = ? AND session_id = ?",
                        recipientActorId, now, tenantId, sessionId);
            }
            // Store the audit event on the internal receipt, outside the public event stream.
            jdbc.update("UPDATE ma_request_receipt SET result_json = ? WHERE receipt_key = ?",
                    storeRows.writeJson(Map.of("type", "session.ownership.changed",
                            "previousOwnerActorId", owner, "recipientActorId", recipientActorId)),
                    ManagedReceipts.commandKey(tenantId, operation, scopedKey));
        }
    }

    private void requireHandoverScope(SessionRecord session) {
        String tenantId = session.tenantId();
        String sessionId = session.sessionId();
        if (session.ownerOnly() || session.memoryStoreId() != null
                || !WorkspaceToolProfiles.FILES.equals(session.toolProfile())
                || !"qwen-code".equals(session.agentId()) || sessionPolicies.hasMcpServers(session)
                || jdbc.queryForList("SELECT 1 FROM ma_workspace w JOIN ma_storage t ON t.tenant_id = w.tenant_id"
                        + " AND t.storage_id = w.storage_id WHERE w.tenant_id = ? AND w.workspace_id = ?"
                        + " AND w.storage_id = ? AND w.workspace_generation = ? AND w.state = 'ACTIVE'"
                        + " AND w.workspace_kind = 'ROOT' AND t.storage_kind = 'LOCAL' FOR UPDATE",
                        tenantId, session.workspace().getWorkspaceId(), session.workspace().getStorageId(),
                        session.workspace().getWorkspaceGeneration()).isEmpty()
                || !jdbc.queryForList("SELECT 1 FROM ma_session WHERE tenant_id = ? AND"
                        + " (parent_session_id = ? OR (session_id = ? AND parent_session_id IS NOT NULL)) LIMIT 1 FOR UPDATE",
                        tenantId, sessionId, sessionId).isEmpty()
                || !jdbc.queryForList("SELECT 1 FROM ma_schedule s WHERE s.tenant_id = ? AND s.session_id = ?"
                        + " AND (s.state <> 'retired' OR EXISTS (SELECT 1 FROM ma_schedule_occurrence o"
                        + " WHERE o.tenant_id = s.tenant_id AND o.schedule_id = s.schedule_id"
                        + " AND o.outcome = 'firing' FOR UPDATE)) LIMIT 1 FOR UPDATE",
                        tenantId, sessionId).isEmpty()) {
            throw handoverUnsupported();
        }
        if (!jdbc.queryForList("SELECT 1 FROM ma_request_receipt WHERE tenant_id = ? AND session_id = ?"
                + " AND namespace = 'AUTOMATION' AND state = 'PENDING' AND gmt_modified >= ? LIMIT 1 FOR UPDATE",
                tenantId, sessionId, storeRows.lifecycleDatabaseTime() - HarnessClaimWait.CLAIM_WAIT_MILLIS).isEmpty()) {
            throw new ManagedAgentException(409, "session_context_busy", "An automation change is still pending.");
        }
    }

    private void requireHandoverQueueIdle(String tenantId, String sessionId) {
        if (!jdbc.queryForList("SELECT 1 FROM ma_user_message WHERE tenant_id = ? AND session_id = ?"
                + " AND state IN ('queued', 'claimed', 'recovery_blocked') LIMIT 1 FOR UPDATE", tenantId, sessionId).isEmpty()
                || !jdbc.queryForList("SELECT 1 FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                        + " AND status = 'RECOVERY_BLOCKED' LIMIT 1 FOR UPDATE", tenantId, sessionId).isEmpty()
                || !jdbc.queryForList("SELECT 1 FROM ma_side_query WHERE tenant_id = ? AND session_id = ?"
                        + " AND state IN ('preparing', 'running') LIMIT 1 FOR UPDATE", tenantId, sessionId).isEmpty()
                || !jdbc.queryForList("SELECT 1 FROM ma_session_head WHERE tenant_id = ? AND session_id = ?"
                        + " AND head_kind = 'MANAGED_SESSION'"
                        + " AND (COALESCE(state, '') <> 'SEALED' OR COALESCE(recovery_status, '') <> 'READY') FOR UPDATE",
                        tenantId, sessionId).isEmpty()) {
            throw new ManagedAgentException(409, "session_context_busy", "The Session must be idle before handover.");
        }
    }

    private static ManagedAgentException handoverUnsupported() {
        return new ManagedAgentException(409, "handover_unsupported",
                "This Session does not support ownership handover.");
    }
}
