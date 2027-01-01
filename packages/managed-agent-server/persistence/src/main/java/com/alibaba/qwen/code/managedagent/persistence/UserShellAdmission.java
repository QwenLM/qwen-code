package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import org.springframework.jdbc.core.JdbcTemplate;

/**
 * Persistence guard and projection for the WebShell composer's direct
 * {@code !} command: the idle admission check the Broker holds a Terminal hold
 * for, and the {@code user_shell.completed} message projection.
 */
final class UserShellAdmission {
    private UserShellAdmission() {
    }

    // The Broker writes the hold before the command takes the same Session
    // lock as Turn admission. A Turn either sees the hold or is seen here.
    static String requireIdleForUserShell(AgentSessionPolicies policies, String tenantId,
            String sessionId, String executionId) {
        SessionRecord session = policies.storeRows.requireSessionForUpdate(tenantId, sessionId);
        AgentSessionPolicies.requireSessionStatus(session.status(), "ACTIVE");
        if (session.workspace() == null) {
            throw AgentSessionPolicies.workspaceExecutionUnavailable();
        }
        WorkspaceMigrationAdmission.requireOpenForAdmission(policies.jdbc, tenantId, session.workspace().getStorageId());
        JdbcSessionWorktreeStore.requireReady(policies.worktreeFiles, policies.jdbc, tenantId, sessionId);
        if (policies.hasActiveTurn(tenantId, sessionId) || policies.hasDecidableAction(session)
                || policies.hasOpenOperation(tenantId, sessionId)
                || hasUserShellHold(policies.jdbc, tenantId, sessionId, executionId)
                || !policies.jdbc.queryForList("SELECT 1 FROM ma_user_message WHERE tenant_id = ? AND session_id = ?"
                        + " AND state IN ('queued', 'claimed', 'recovery_blocked') LIMIT 1", tenantId, sessionId).isEmpty()
                || !policies.jdbc.queryForList("SELECT 1 FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                        + " AND status = 'RECOVERY_BLOCKED' LIMIT 1", tenantId, sessionId).isEmpty()
                || !policies.jdbc.queryForList("SELECT 1 FROM ma_session_head WHERE tenant_id = ? AND session_id = ?"
                        + " AND head_kind = 'MANAGED_SESSION' AND (state <> 'ACTIVE' OR recovery_status <> 'READY')",
                        tenantId, sessionId).isEmpty()) {
            throw new ManagedAgentException(409, "session_context_busy",
                    "The Session must be idle before running a shell command.");
        }
        return session.workspace().getCwdRelative();
    }

    static boolean hasUserShellHold(JdbcTemplate jdbc, String tenantId, String sessionId,
            String excludingExecutionId) {
        return !jdbc.queryForList("SELECT 1 FROM ma_tool_execution e JOIN ma_runtime_session r"
                + " ON r.runtime_session_id = e.runtime_session_id AND r.binding_id = e.binding_id"
                + " AND r.runtime_generation = e.runtime_generation AND r.harness_session_id = e.harness_session_id"
                + " WHERE r.tenant_id = ? AND e.harness_session_id = ? AND r.turn_kind = 'terminal'"
                + " AND e.tool_call_id LIKE 'cmd-%' AND e.tool_call_id <> ?"
                + " AND e.execution_state NOT IN ('SETTLED', 'ABANDONED') LIMIT 1",
                tenantId, sessionId, excludingExecutionId).isEmpty();
    }

    static void materializeUserShellCompleted(AgentMessageProjection projection, EventRecord event) {
        String itemId = AgentMessageProjection.string(event.data().get("id"));
        if (itemId != null) {
            projection.upsertItem(event, itemId, "user_shell", "user", "completed", event.data());
        }
    }
}
