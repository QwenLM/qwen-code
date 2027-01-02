package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;

import java.sql.Connection;
import java.sql.SQLException;
import javax.sql.DataSource;

/** Starts the drain of a shared external Workspace, if none of its Sessions uses the Worker. */
final class SharedIdleDrain {
    private static final int LOCK_TIMEOUT_SECONDS = 10;

    // Turn admission locks the Session root. A Turn that waits for it finds the binding draining, and a Session
    // that is not in the list yet has nothing on this generation.
    private static final String LOCK_SESSIONS = "SELECT session_id FROM ma_session WHERE tenant_id = ?"
            + " AND workspace_id = ? AND status = 'ACTIVE' ORDER BY session_id FOR UPDATE";

    private static final String BUSY_SESSION = """
            SELECT s.session_id FROM ma_session s
            WHERE s.tenant_id = ? AND s.workspace_id = ? AND s.session_kind = 'PUBLIC'
              AND s.status NOT IN ('CLOSED', 'ARCHIVED', 'DELETED') AND (s.status <> 'ACTIVE'
              OR EXISTS (SELECT 1 FROM ma_session_head h WHERE h.tenant_id = s.tenant_id
                  AND h.harness_session_id = s.session_id AND (h.phase <> 'OPEN' OR h.is_wake_pending = 1))
              OR EXISTS (SELECT 1 FROM ma_turn t WHERE t.tenant_id = s.tenant_id
                  AND t.session_id = s.session_id AND t.status NOT IN ('COMPLETED', 'CANCELLED', 'FAILED'))
              OR EXISTS (SELECT 1 FROM ma_operation o WHERE o.tenant_id = s.tenant_id
                  AND o.session_id = s.session_id AND %s)
              OR EXISTS (SELECT 1 FROM ma_user_message m WHERE m.tenant_id = s.tenant_id
                  AND m.session_id = s.session_id AND m.state IN ('queued', 'claimed', 'recovery_blocked'))
              OR EXISTS (SELECT 1 FROM ma_session_record c WHERE c.tenant_id = s.tenant_id
                  AND c.session_id = s.session_id AND c.record_kind = 'DOMAIN' AND c.domain = 'config_install'
                  AND c.settled_at IS NULL))
            LIMIT 1
            """.formatted(IdleBindingCheck.OPEN_OPERATION);

    private static final String BUSY_BINDING = """
            SELECT b.binding_id FROM ma_runtime_binding b WHERE b.binding_id = ?
              AND (b.observation_lease_until > ?
              OR EXISTS (SELECT 1 FROM ma_runtime_session r WHERE r.binding_id = b.binding_id AND r.is_rewind_pending <> 0)
              OR EXISTS (SELECT 1 FROM ma_runtime_stage g WHERE g.binding_id = ?))
            """;

    private SharedIdleDrain() { }

    static RuntimeBindingRecord begin(DataSource dataSource, JdbcRuntimeBindingRepository repository,
            RuntimeBindingRecord expected, RuntimeBindingRecord draining) {
        if (!WorkspaceExecutionProfile.isExternalWorkspaceRequest(expected.getRequest())) {
            return null;
        }
        return JdbcRepositorySupport.transaction(dataSource, connection -> {
            RuntimeScope scope = expected.getRequest().getScope();
            JdbcRuntimeBindingRepository.lockPlacementDomain(connection, scope.getTenantId(), LOCK_TIMEOUT_SECONDS);
            matches(connection, LOCK_SESSIONS, scope.getTenantId(), scope.getWorkspaceId());
            RuntimeBindingRecord current = repository.selectById(connection, expected.getBindingId(), true, LOCK_TIMEOUT_SECONDS);
            if (connection.getTransactionIsolation() != Connection.TRANSACTION_READ_COMMITTED
                    || current == null || !current.sameIdentity(expected) || current.getVersion() != expected.getVersion()
                    || current.getState() != RuntimeBindingRecord.State.READY || current.isDrainRequested()
                    || !current.sameOperation(expected)
                    || !current.hasLiveOperationAt(JdbcRepositorySupport.databaseNowPrecise(connection))
                    || JdbcToolExecutionRepository.hasActiveByBinding(connection, current.getBindingId(), current.getGeneration())
                    || matches(connection, BUSY_SESSION, scope.getTenantId(), scope.getWorkspaceId())
                    || bindingBusy(connection, current.getBindingId())) {
                return null;
            }
            RuntimeAdmissionFences.requireStorageAdmission(connection, current.getRequest());
            RuntimeBindingRecord updated = draining.withVersion(current.getVersion() + 1);
            repository.updateBinding(connection, updated);
            return updated;
        });
    }

    private static boolean matches(Connection connection, String sql, String tenantId, String workspaceId)
            throws SQLException {
        try (var statement = connection.prepareStatement(sql)) {
            statement.setQueryTimeout(LOCK_TIMEOUT_SECONDS);
            statement.setString(1, tenantId);
            statement.setString(2, workspaceId);
            try (var rows = statement.executeQuery()) {
                boolean found = false;
                while (rows.next()) {
                    found = true;
                }
                return found;
            }
        }
    }

    private static boolean bindingBusy(Connection connection, String bindingId) throws SQLException {
        try (var statement = connection.prepareStatement(BUSY_BINDING)) {
            statement.setString(1, bindingId);
            statement.setLong(2, JdbcRepositorySupport.databaseNow(connection).toEpochMilli());
            JdbcRepositorySupport.setIdentity(statement, 3, bindingId);
            try (var rows = statement.executeQuery()) {
                return rows.next();
            }
        }
    }
}
