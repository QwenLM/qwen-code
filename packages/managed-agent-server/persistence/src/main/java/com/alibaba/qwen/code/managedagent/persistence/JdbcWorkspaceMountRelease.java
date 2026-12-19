package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.List;

import static com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeMountOperations.requireFence;

final class JdbcWorkspaceMountRelease {
    private JdbcWorkspaceMountRelease() { }

    static void requireMountFence(JdbcTemplate jdbc, RuntimeSessionRecord session) {
        if (session.getSession().getMountOperationId() != null) {
            jdbc.execute((ConnectionCallback<Void>) connection -> {
                requireFence(connection, session);
                return null;
            });
        }
    }

    static void release(JdbcTemplate jdbc, ContextBinding binding, RuntimeSessionRecord session, boolean stopped) {
        WorkspaceStorageKindGuard.requireExecutionAlias(jdbc, binding.getTenantId(), binding.getStorageId());
        String key = JdbcWorkspaceExecutionStore.storageKey(jdbc, binding);
        List<Boolean> live = jdbc.query("SELECT binding_id, runtime_generation, binding_state"
                + " FROM ma_runtime_binding WHERE binding_id = ?" + JdbcLockClauses.share(jdbc),
                (row, index) -> session.getBindingId().equals(row.getString("binding_id"))
                        && session.getRuntimeGeneration() == row.getLong("runtime_generation")
                        && ("READY".equals(row.getString("binding_state"))
                                || "DRAINING".equals(row.getString("binding_state"))),
                session.getBindingId());
        if (live.size() != 1 || !live.getFirst()) {
            throw WorkspaceExecutionStore.unavailable();
        }
        requireMountFence(jdbc, session);
        int cleared = jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = NULL, is_rewind_pending = FALSE"
                + " WHERE execution_storage_id = ? AND binding_id = ? AND runtime_generation = ?"
                + " AND runtime_session_id = ? AND harness_session_id = ?"
                + (stopped ? "" : " AND is_rewind_pending = FALSE"),
                ManagedSchemaKeys.identity(key), session.getBindingId(),
                session.getRuntimeGeneration(), session.getRuntimeSessionId(),
                session.getSession().getHarnessSessionId());
        if (cleared == 0 && !stopped && !jdbc.queryForList("SELECT runtime_session_id FROM ma_runtime_session"
                + " WHERE binding_id = ? AND runtime_generation = ? AND runtime_session_id = ?"
                + " AND execution_storage_id = ? AND is_rewind_pending = TRUE FOR UPDATE",
                String.class, session.getBindingId(), session.getRuntimeGeneration(),
                session.getRuntimeSessionId(), ManagedSchemaKeys.identity(key)).isEmpty()) {
            throw new RuntimeBrokerException(409, "workspace_writer_unproven",
                    "A Workspace rewind must settle before its mount can be handed back.", false);
        }
        JdbcWorkspaceExecutionStore.releaseMembers(jdbc, key, cleared);
    }
}
