package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.jdbc.core.JdbcTemplate;

final class SessionWorkAdmission {
    private SessionWorkAdmission() {}

    static void requireIdle(JdbcTemplate jdbc, AgentStoreRows storeRows, SessionRecord session) {
        requireIdle(jdbc, storeRows, session, " FOR UPDATE");
    }

    static void requireIdle(JdbcTemplate jdbc, AgentStoreRows storeRows, SessionRecord session, String lockClause) {
        String tenantId = session.tenantId();
        String sessionId = session.sessionId();
        // These locking reads see work admitted under the Session row lock,
        // even if the transaction has already established a read snapshot.
        if (!jdbc.queryForList("SELECT turn_id FROM ma_turn WHERE tenant_id=? AND session_id=?"
                + " AND status IN ('ACCEPTED', 'RUNNING', 'CANCELLING') LIMIT 1" + lockClause, tenantId, sessionId).isEmpty()) {
            throw new ManagedAgentException(409, "turn_active", "The Session has an active Turn or approval.");
        }
        if (!jdbc.queryForList("SELECT record_id FROM ma_session_record WHERE record_kind='DOMAIN'"
                + " AND tenant_id=? AND session_id=? AND domain='child_run'"
                + " AND settled_at IS NULL LIMIT 1" + lockClause, tenantId, sessionId).isEmpty()) {
            throw new ManagedAgentException(409, "session_context_busy", "The Session has an unsettled child run.");
        }
        long now = storeRows.lifecycleDatabaseTime();
        for (String options : jdbc.queryForList("SELECT options_json FROM ma_session_record WHERE"
                + " record_kind='ACTION' AND state='requested' AND tenant_id=? AND session_id=?" + lockClause,
                String.class, tenantId, sessionId)) {
            Object expiresAt = storeRows.readMap(options).get("expiresAt");
            if (expiresAt instanceof Number expiration && now < expiration.longValue()) {
                throw new ManagedAgentException(409, "turn_active", "The Session has an active Turn or approval.");
            }
        }
        if (!jdbc.queryForList("SELECT operation_id FROM ma_operation WHERE scope_kind='SESSION' AND scope_id=? AND target_id=?"
                + " AND operation_kind IN " + AgentStoreRows.SESSION_OPERATION_KINDS
                + " AND (state IN ('PENDING', 'RUNNING', 'UNKNOWN') OR state='RECOVERY_BLOCKED' AND operation_kind <> 'TASK_CANCEL')"
                + " LIMIT 1" + lockClause,
                ManagedSchemaKeys.identity(sessionId),
                ManagedSchemaKeys.identity(AgentStoreRows.sessionOperationTarget(sessionId))).isEmpty()
                || !jdbc.queryForList("SELECT receipt_key FROM ma_request_receipt WHERE namespace='SESSION_COMMAND'"
                        + " AND tenant_id=? AND session_id=? AND state='PENDING' LIMIT 1" + lockClause,
                        tenantId, sessionId).isEmpty()) {
            throw new ManagedAgentException(409, "session_context_busy", "The Session has an active operation.");
        }
    }
}
