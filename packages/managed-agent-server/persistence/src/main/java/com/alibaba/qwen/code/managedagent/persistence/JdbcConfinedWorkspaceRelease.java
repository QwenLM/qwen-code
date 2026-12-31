package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.List;

import static com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.unavailable;

/** Releases a confined membership while the proved binding and session rows are locked. */
final class JdbcConfinedWorkspaceRelease {
    private JdbcConfinedWorkspaceRelease() {}

    static void release(JdbcTemplate jdbc, ContextBinding binding, RuntimeSessionRecord session,
            RuntimeBindingRecord runtime) {
        WorkspaceStorageKindGuard.requireExecutionAlias(jdbc, binding.getTenantId(), binding.getStorageId());
        String key = JdbcWorkspaceExecutionStore.storageKey(jdbc, binding);
        var handle = runtime.getResourceHandle();
        List<Boolean> current = jdbc.query("SELECT runtime_generation, provision_request_id, resource_handle_version,"
                + " resource_handle_json, binding_state FROM ma_runtime_binding WHERE binding_id = ? FOR UPDATE",
                (row, index) -> runtime.getGeneration() == row.getLong("runtime_generation")
                        && "READY".equals(row.getString("binding_state"))
                        && runtime.getProvisionSeed().getProvisionRequestId().equals(row.getString("provision_request_id"))
                        && handle.getVersion() == row.getInt("resource_handle_version")
                        && handle.equals(RuntimeResourceHandle.fromJson(
                                handle.getKind(), handle.getVersion(), row.getString("resource_handle_json"))),
                runtime.getBindingId());
        if (!current.equals(List.of(true))) {
            throw unavailable();
        }
        List<String> effective = jdbc.query("SELECT execution_storage_id FROM ma_runtime_session WHERE"
                + " binding_id = ? AND runtime_generation = ? AND runtime_session_id = ? AND harness_session_id = ?"
                + " AND session_state = 'RELEASING' AND is_rewind_pending = FALSE FOR UPDATE",
                (row, index) -> row.getString("execution_storage_id"), runtime.getBindingId(), runtime.getGeneration(),
                session.getRuntimeSessionId(), session.getSession().getHarnessSessionId());
        if (effective.size() != 1 || effective.getFirst() != null && !key.equals(effective.getFirst())) {
            throw unavailable();
        }
        int cleared = jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = NULL"
                + " WHERE execution_storage_id = ? AND binding_id = ? AND runtime_generation = ?"
                + " AND runtime_session_id = ? AND harness_session_id = ? AND session_state = 'RELEASING'"
                + " AND is_rewind_pending = FALSE", ManagedSchemaKeys.identity(key), runtime.getBindingId(), runtime.getGeneration(),
                session.getRuntimeSessionId(), session.getSession().getHarnessSessionId());
        JdbcWorkspaceExecutionStore.releaseMembers(jdbc, key, cleared);
    }
}
