package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;

import java.sql.Connection;
import java.sql.SQLException;

/** Frees durable EXTERNAL storage after its provider confirmed that the Worker is gone for good. */
public final class JdbcTerminatedExternalRelease {
    private JdbcTerminatedExternalRelease() {
    }

    /** {@code lost} carries the caller's recovery claim; the storage must still belong to exactly this generation. */
    public static void release(Connection connection, RuntimeBindingRecord lost) throws SQLException {
        if (lost.getLease() == null && lost.getAttestationGeneration() == 0) {
            // A Worker that never became ready was never given the storage.
            return;
        }
        var owner = JdbcExternalWorkspaceOwnership.lockOwner(connection, lost);
        requireClaim(connection, lost);
        JdbcExternalWorkspaceOwnership.requireDrainMembers(connection, owner, lost);
        if (JdbcToolExecutionRepository.hasActiveByBinding(connection, lost.getBindingId(), lost.getGeneration())) {
            throw unavailable();
        }
        String storage = owner.registration().ownerKey();
        try (var statement = connection.prepareStatement("UPDATE ma_runtime_session SET execution_storage_id = NULL,"
                + " is_rewind_pending = FALSE WHERE execution_storage_id = ? AND binding_id = ?"
                + " AND runtime_generation = ?")) {
            JdbcRepositorySupport.setIdentity(statement, 1, storage);
            JdbcRepositorySupport.setIdentity(statement, 2, lost.getBindingId());
            statement.setLong(3, lost.getGeneration());
            statement.executeUpdate();
        }
        if (owner.empty()) {
            return;
        }
        try (var statement = connection.prepareStatement("UPDATE ma_storage_owner SET holder_id = NULL,"
                + " binding_id = NULL, runtime_generation = NULL, runtime_session_id = NULL"
                + " WHERE physical_id = ? AND binding_id = ? AND runtime_generation = ?")) {
            JdbcRepositorySupport.setIdentity(statement, 1, storage);
            JdbcRepositorySupport.setIdentity(statement, 2, lost.getBindingId());
            statement.setLong(3, lost.getGeneration());
            if (statement.executeUpdate() != 1) {
                throw unavailable();
            }
        }
    }

    private static void requireClaim(Connection connection, RuntimeBindingRecord lost) throws SQLException {
        try (var statement = connection.prepareStatement("SELECT binding_id FROM ma_runtime_binding"
                + " WHERE binding_id = ? AND runtime_generation = ? AND binding_state = 'LOST' AND record_version = ?"
                + " AND operation_owner = ? AND operation_generation = ? AND operation_lease_until > "
                + ManagedSchemaTime.SQL_NOW + " FOR UPDATE")) {
            JdbcRepositorySupport.setIdentity(statement, 1, lost.getBindingId());
            statement.setLong(2, lost.getGeneration());
            statement.setLong(3, lost.getVersion());
            JdbcRepositorySupport.setIdentity(statement, 4, lost.getOperationOwner());
            statement.setLong(5, lost.getOperationGeneration());
            try (var row = statement.executeQuery()) {
                if (!row.next()) {
                    throw unavailable();
                }
            }
        }
    }

    private static RuntimeBrokerException unavailable() {
        return new RuntimeBrokerException(409, "workspace_close_identity_unverified",
                "Original EXTERNAL ownership is unavailable.", false);
    }
}
