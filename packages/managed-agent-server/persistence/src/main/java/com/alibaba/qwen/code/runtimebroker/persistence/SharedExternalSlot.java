package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;

import java.sql.Connection;
import java.sql.SQLException;

/** The one dispatch slot that the Sessions of a shared external Workspace compete for. */
final class SharedExternalSlot {
    private SharedExternalSlot() {
    }

    static boolean claim(Connection connection,
            ToolExecutionRecord candidate, boolean sharedRead) throws SQLException {
        try (var binding = connection.prepareStatement(
                "SELECT provisioner_kind, isolation_class, runtime_generation"
                        + " FROM ma_runtime_binding WHERE binding_id = ? FOR UPDATE")) {
            JdbcRepositorySupport.setIdentity(
                    binding, 1, candidate.getBindingId());
            try (var row = binding.executeQuery()) {
                if (!row.next()
                        || !"external-workspace".equals(
                                row.getString("provisioner_kind"))
                        || !"workspace".equals(
                                row.getString("isolation_class"))) {
                    return true;
                }
                if (row.getLong("runtime_generation")
                        != candidate.getRuntimeGeneration()) {
                    return false;
                }
            }
        }
        try (var active = connection.prepareStatement(
                "SELECT execution_call_id FROM ma_tool_execution"
                        + " WHERE binding_id = ? AND runtime_generation = ?"
                        + " AND execution_call_id <> ?"
                        + " AND execution_state NOT IN"
                        + " ('PREPARED', 'SETTLED', 'ABANDONED')"
                        + (sharedRead
                                ? " AND (shared_dispatch_class IS NULL"
                                        + " OR shared_dispatch_class <> 'READ'"
                                        + " OR execution_state = 'UNKNOWN')"
                                : "")
                        + " LIMIT 1 FOR UPDATE")) {
            JdbcRepositorySupport.setIdentity(
                    active, 1, candidate.getBindingId());
            active.setLong(2, candidate.getRuntimeGeneration());
            JdbcRepositorySupport.setIdentity(
                    active, 3, candidate.getExecutionCallId());
            try (var rows = active.executeQuery()) {
                return !rows.next();
            }
        }
    }
}
