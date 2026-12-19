package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;

import java.sql.Connection;
import java.sql.SQLException;
import java.time.Instant;
import java.util.List;

import static com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository.lockPlacementDomain;
import static com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository.requireSlotIdentity;
import static com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository.selectSlot;

final class ExternalRuntimeBindingSettlement {
    private ExternalRuntimeBindingSettlement() {}

    /** 平台已证明实例终止后结清 external binding；历史记录可保留，活动执行不可退役。 */
    static RuntimeBindingRecord retireTerminated(Connection connection,
            JdbcRuntimeBindingRepository repository, RuntimeBindingRecord expected) throws SQLException {
        RuntimeBindingRecord current = repository.lockActiveForRetirement(connection, expected);
        Instant now = JdbcRepositorySupport.databaseNowPrecise(connection);
        if (!WorkspaceExecutionProfile.isExternalWorkspaceRetirementRequest(
                    current.getRequest())
                || current.getVersion() != expected.getVersion()
                || current.isDrainRequested()
                || current.hasLiveOperationAt(now)
                || current.getState()
                        != RuntimeBindingRecord.State.PROVISIONING
                        && current.getState()
                                != RuntimeBindingRecord.State.RECOVERY_BLOCKED
                        && current.getState()
                                != RuntimeBindingRecord.State.READY
                        && current.getState()
                                != RuntimeBindingRecord.State.LOST) {
            throw new IllegalStateException(
                    "Original terminated external binding is unavailable");
        }
        String shareLock = JdbcLockClauses.share(connection);
        for (String table : List.of("ma_runtime_session", "ma_tool_execution")) {
            String nonterminal = "ma_runtime_session".equals(table)
                    ? " AND session_state NOT IN ('RELEASED', 'FAILED')"
                    : " AND execution_state NOT IN ('SETTLED', 'ABANDONED')";
            try (var statement = connection.prepareStatement(
                    "SELECT binding_id FROM " + table
                            + " WHERE binding_id = ?"
                            + " AND runtime_generation = ?" + nonterminal
                            + " LIMIT 1" + shareLock)) {
                JdbcRepositorySupport.setIdentity(
                        statement, 1, current.getBindingId());
                statement.setLong(2, current.getGeneration());
                try (var rows = statement.executeQuery()) {
                    if (rows.next()) {
                        throw new IllegalStateException(
                                "Original runtime has nonterminal execution");
                    }
                }
            }
        }
        byte[] storageOwnerKey;
        try (var statement = connection.prepareStatement(
                "SELECT physical_id, storage_kind FROM ma_storage WHERE tenant_id = ? AND storage_id = ?")) {
            JdbcRepositorySupport.setIdentity(
                    statement, 1, current.getRequest().getScope().getTenantId());
            JdbcRepositorySupport.setIdentity(
                    statement, 2, current.getRequest().getStorageId());
            try (var rows = statement.executeQuery()) {
                if (!rows.next()) {
                    throw new IllegalStateException(
                            "Workspace storage registration is unavailable");
                }
                storageOwnerKey = rows.getBytes(1);
                if (current.getState() == RuntimeBindingRecord.State.LOST
                        && !"EPHEMERAL".equals(rows.getString("storage_kind"))) {
                    throw new IllegalStateException("Lost external retirement requires ephemeral storage");
                }
            }
        }
        try (var statement = connection.prepareStatement(
                "SELECT holder_id, binding_id, runtime_generation, runtime_session_id,"
                        + " maintenance_id, maintenance_generation"
                        + " FROM ma_storage_owner WHERE physical_id = ? FOR UPDATE")) {
            statement.setBytes(1, storageOwnerKey);
            try (var rows = statement.executeQuery()) {
                if (!rows.next()) {
                    throw new IllegalStateException(
                            "Workspace owner is unavailable");
                }
                boolean emptyOwner = rows.getObject("holder_id") == null
                        && rows.getObject("binding_id") == null
                        && rows.getObject("runtime_generation") == null
                        && rows.getObject("runtime_session_id") == null;
                boolean exactOwner = rows.getObject("holder_id") != null
                        && current.getBindingId().equals(rows.getString("binding_id"))
                        && rows.getObject("runtime_generation") != null
                        && current.getGeneration() == rows.getLong("runtime_generation");
                if (rows.getObject("maintenance_id") != null
                        || rows.getObject("maintenance_generation") != null
                        || !emptyOwner && !exactOwner) {
                    throw new IllegalStateException(
                            "Workspace owner does not match terminated binding");
                }
            }
        }
        try (var statement = connection.prepareStatement(
                "UPDATE ma_storage_owner SET holder_id = NULL,"
                        + " binding_id = NULL, runtime_generation = NULL,"
                        + " runtime_session_id = NULL"
                        + " WHERE physical_id = ? AND ((binding_id = ?"
                        + " AND runtime_generation = ?) OR (holder_id IS NULL"
                        + " AND binding_id IS NULL AND runtime_generation IS NULL"
                        + " AND runtime_session_id IS NULL))")) {
            statement.setBytes(1, storageOwnerKey);
            JdbcRepositorySupport.setIdentity(
                    statement, 2, current.getBindingId());
            statement.setLong(3, current.getGeneration());
            if (statement.executeUpdate() != 1) {
                throw new IllegalStateException(
                        "Terminated workspace owner changed");
            }
        }
        return release(connection, repository, current, now, true);
    }

    /** Only called after a trusted host has durably cancelled this exact, never-allocated request. */
    static RuntimeBindingRecord cancelUnallocated(Connection connection,
            JdbcRuntimeBindingRepository repository, RuntimeBindingRecord expected) throws SQLException {
        if (connection == null || connection.getAutoCommit() || expected == null) {
            throw new IllegalArgumentException("An active transaction and binding are required");
        }
        lockPlacementDomain(connection, expected.getRequest().getScope().getTenantId(), 10);
        String requestKey = JdbcRepositorySupport.requestKey(expected.getRequest());
        var slot = selectSlot(connection, requestKey, true, 10);
        if (slot == null) {
            throw new IllegalStateException("Original slot is unavailable");
        }
        requireSlotIdentity(slot, expected.getRequest());
        RuntimeBindingRecord current = repository.selectById(connection, expected.getBindingId(), true, 10);
        Instant now = JdbcRepositorySupport.databaseNowPrecise(connection);
        if (current == null || !current.sameIdentity(expected) || current.getVersion() != expected.getVersion()
                || !WorkspaceExecutionProfile.isExternalWorkspaceRetirementRequest(current.getRequest())
                || current.isDrainRequested() || current.getLease() != null || current.getAttestationGeneration() != 0
                || current.hasLiveOperationAt(now)
                || current.getState() != RuntimeBindingRecord.State.PROVISIONING
                        && current.getState() != RuntimeBindingRecord.State.RECOVERY_BLOCKED
                || slot.lastGeneration < current.getGeneration()
                // Normal slot clearing commits together with the binding becoming inactive.
                || !current.getBindingId().equals(slot.activeBindingId) && slot.lastGeneration <= current.getGeneration()) {
            throw new IllegalStateException("Original unallocated binding changed");
        }
        String shareLock = JdbcLockClauses.share(connection);
        for (String table : List.of("ma_runtime_session", "ma_tool_execution")) {
            // Never allocated means no execution history at all, including terminal history.
            try (var statement = connection.prepareStatement("SELECT binding_id FROM " + table
                    + " WHERE binding_id = ? LIMIT 1" + shareLock)) {
                JdbcRepositorySupport.setIdentity(statement, 1, current.getBindingId());
                try (var rows = statement.executeQuery()) {
                    if (rows.next()) {
                        throw new IllegalStateException("Unallocated binding has execution history");
                    }
                }
            }
        }
        try (var statement = connection.prepareStatement(
                "SELECT o.binding_id FROM ma_storage s JOIN ma_storage_owner o ON o.physical_id = s.physical_id"
                        + " WHERE s.tenant_id = ? AND s.storage_id = ? AND s.storage_kind = 'EPHEMERAL'" + shareLock)) {
            JdbcRepositorySupport.setIdentity(statement, 1, current.getRequest().getScope().getTenantId());
            JdbcRepositorySupport.setIdentity(statement, 2, current.getRequest().getStorageId());
            try (var rows = statement.executeQuery()) {
                if (!rows.next() || current.getBindingId().equals(ManagedSchemaRows.identity(rows, "binding_id"))) {
                    throw new IllegalStateException("Unallocated storage owner evidence is unavailable");
                }
            }
        }
        return release(connection, repository, current, now, current.getBindingId().equals(slot.activeBindingId));
    }

    private static RuntimeBindingRecord release(Connection connection, JdbcRuntimeBindingRepository repository,
            RuntimeBindingRecord current, Instant now, boolean clearSlot) throws SQLException {
        RuntimeBindingRecord released = current.withState(RuntimeBindingRecord.State.RELEASED, null, now)
                .withDrainRequested(true, now).withOperation(null, null, current.getOperationGeneration() + 1)
                .withVersion(current.getVersion() + 1);
        repository.updateBinding(connection, released);
        if (clearSlot) {
            try (var statement = connection.prepareStatement("UPDATE ma_runtime_slot SET active_binding_id = NULL"
                    + " WHERE request_id = ? AND active_binding_id = ? AND last_generation = ?")) {
                JdbcRepositorySupport.setIdentity(statement, 1, JdbcRepositorySupport.requestKey(current.getRequest()));
                JdbcRepositorySupport.setIdentity(statement, 2, current.getBindingId());
                statement.setLong(3, current.getGeneration());
                if (statement.executeUpdate() != 1) {
                    throw new IllegalStateException("Original external slot changed");
                }
            }
        }
        return released;
    }
}
