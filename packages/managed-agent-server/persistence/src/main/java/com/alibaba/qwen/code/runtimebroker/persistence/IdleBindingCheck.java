package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;

import javax.sql.DataSource;
import java.sql.Connection;
import java.sql.SQLException;

final class IdleBindingCheck {
    private IdleBindingCheck() { }

    // A cancelled wait can leave an initial bootstrap row behind. The prompt is
    // the runtime session identity, even when a later retry owns the directory.
    private static final String CANCELLED_WAIT = """
            r.session_state = 'ACQUIRING' AND r.record_version = 0 AND r.turn_kind = 'bootstrap'
            AND r.mount_operation_id IS NULL AND r.mount_operation_until IS NULL
            AND EXISTS (SELECT 1 FROM ma_turn cancelled WHERE cancelled.tenant_id = r.tenant_id
                AND cancelled.session_id = r.harness_session_id AND cancelled.prompt_id = r.runtime_session_id
                AND cancelled.status = 'CANCELLED')
            AND NOT EXISTS (SELECT 1 FROM ma_storage_owner holder WHERE holder.binding_id = r.binding_id
                AND holder.runtime_session_id = r.runtime_session_id)
            AND NOT EXISTS (SELECT 1 FROM ma_tool_execution tool WHERE tool.binding_id = r.binding_id
                AND tool.runtime_session_id = r.runtime_session_id)
            """;

    static final String OPEN_OPERATION = """
            o.completed_at IS NULL
                  AND NOT (o.claim_owner IS NULL AND o.claim_until IS NULL AND (
                      (o.scope_kind = 'PUBLICATION' AND o.target_kind = 'OUTPUT_CAPTURE'
                          AND o.operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')
                          AND o.state = 'SUCCEEDED')
                      OR (o.scope_kind = 'SESSION' AND o.target_kind = 'TOOL_EXECUTION'
                          AND o.operation_kind = 'TOOL_RESULT_PROJECTION'
                          AND o.state IN ('PENDING', 'RETRYABLE', 'READY', 'SUPPRESSED', 'UNSUPPORTED', 'QUARANTINED'))))
            """;

    // The committing CAS holds the Session root (Turn admission) and the binding
    // (Session and dispatch admission). Never drain even an apparently quiet
    // READY Runtime Session: it may own a terminal, parked MCP, or a control call.
    // Output commands record success without completed_at. Result projection
    // reads durable output and can stay pending when artifacts are disabled.
    private static final String IDLE = """
            SELECT s.workspace_generation FROM ma_runtime_binding b
            JOIN ma_session s ON s.tenant_id = b.tenant_id AND s.session_id = b.isolation_key
            JOIN ma_workspace w ON w.tenant_id = s.tenant_id AND w.workspace_id = ?
            WHERE b.binding_id = ? AND b.runtime_generation = ? AND b.record_version = ?
              AND b.binding_state = ? AND b.is_drain_requested = ? AND b.observation_owner IS NULL
              AND s.workspace_id = b.workspace_id AND s.workspace_storage_id = b.storage_id
              AND s.workspace_generation = w.workspace_generation AND w.storage_id = b.storage_id
              AND w.state = 'ACTIVE' AND s.status = 'ACTIVE' AND s.session_kind = 'PUBLIC'
              AND s.parent_session_id IS NULL AND s.deleted_at IS NULL AND s.retired_at IS NULL
              AND s.retirement_operation_id IS NULL AND s.is_recovery_protected = 0
              AND (s.owner_only = 0 OR s.owner_actor_key = ?)
              AND NOT EXISTS (SELECT 1 FROM ma_runtime_binding other WHERE other.binding_id <> b.binding_id
                  AND other.provisioner_kind = b.provisioner_kind AND other.binding_state <> 'RELEASED'
                  AND other.runtime_instance_id = b.runtime_instance_id)
              AND NOT EXISTS (SELECT 1 FROM ma_session_head h WHERE h.tenant_id = s.tenant_id
                  AND h.harness_session_id = s.session_id AND (h.phase <> 'OPEN' OR h.is_wake_pending = 1))
              AND NOT EXISTS (SELECT 1 FROM ma_turn t WHERE t.tenant_id = s.tenant_id
                  AND t.session_id = s.session_id AND t.status NOT IN ('COMPLETED', 'CANCELLED', 'FAILED'))
              AND NOT EXISTS (SELECT 1 FROM ma_operation o WHERE o.tenant_id = s.tenant_id
                  AND o.session_id = s.session_id AND %s)
              AND NOT EXISTS (SELECT 1 FROM ma_user_message m WHERE m.tenant_id = s.tenant_id
                  AND m.session_id = s.session_id AND m.state IN ('queued', 'claimed', 'recovery_blocked'))
              AND NOT EXISTS (SELECT 1 FROM ma_runtime_session r WHERE r.binding_id = b.binding_id
                  AND (r.runtime_generation <> b.runtime_generation OR r.tenant_id <> b.tenant_id
                    OR r.harness_session_id <> s.session_id OR r.is_rewind_pending <> 0 OR r.execution_storage_id IS NOT NULL
                    OR (r.session_state <> 'RELEASED' AND NOT (? = 1 AND r.scope_id = b.scope_id AND %s))))
              AND NOT EXISTS (SELECT 1 FROM ma_tool_execution e WHERE e.binding_id = b.binding_id
                  AND (e.execution_state <> 'SETTLED' OR e.harness_session_id <> s.session_id))
              AND (b.provisioner_kind = 'external-workspace' OR NOT EXISTS (
                  SELECT 1 FROM ma_storage_owner p WHERE p.binding_id = b.binding_id))
              AND NOT EXISTS (SELECT 1 FROM ma_runtime_stage g WHERE g.binding_id = ?)
            """.formatted(OPEN_OPERATION, CANCELLED_WAIT);

    static boolean preview(DataSource dataSource, RuntimeBindingRecord binding, String actorId) {
        return RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(binding.getRequest().getProvisionerKind())
                ? JdbcRepositorySupport.transaction(dataSource, connection ->
                        !binding.hasLiveOperationAt(JdbcRepositorySupport.databaseNowPrecise(connection))
                                && allowed(connection, binding, actorId))
                : JdbcRepositorySupport.read(dataSource, connection -> allowed(connection, binding, actorId));
    }

    static boolean stoppedExternalSessionBinding(RuntimeBindingRecord binding) {
        return WorkspaceExecutionProfile.supportsIndividualExternalRelease(binding.getRequest())
                && binding.getState() == RuntimeBindingRecord.State.DRAINING && binding.isDrainRequested()
                && binding.getDrainReceipt() != null && binding.getDrainReceipt().matches(binding);
    }

    private static boolean personalStorage(JdbcExternalWorkspaceOwnership.Owner owner) {
        return !owner.fenced() && owner.registration().ownerSelfRecovery()
                && ManagedAgentSettings.LOCAL_OPERATOR_ACTOR_ID.equals(owner.registration().privateOwnerActorId())
                && !owner.registration().ephemeral();
    }

    // The binding and physical owner are locked by the stop transaction. A cancelled
    // waiter can stop its own Worker only if every turn missed the mount.
    static boolean cancelledShellWaiter(Connection connection, JdbcExternalWorkspaceOwnership.Owner owner,
            RuntimeBindingRecord binding) throws SQLException {
        var request = binding.getRequest();
        if (!WorkspaceExecutionProfile.isExternalShellRequest(request) || !personalStorage(owner)
                || binding.getState() != RuntimeBindingRecord.State.DRAINING || !binding.isDrainRequested()
                || binding.getDrainReceipt() != null || !RuntimeAdmissionFences.isHarnessDraining(connection,
                        request.getScope().getTenantId(), request.getIsolationKey())) {
            return false;
        }
        try (var statement = connection.prepareStatement("""
                SELECT COUNT(*) FROM ma_runtime_binding b
                JOIN ma_session s ON s.tenant_id = b.tenant_id AND s.session_id = b.isolation_key
                JOIN ma_runtime_session r ON r.binding_id = b.binding_id
                LEFT JOIN ma_turn t ON t.tenant_id = s.tenant_id AND t.session_id = s.session_id AND t.prompt_id = r.runtime_session_id
                WHERE b.binding_id = ? AND s.status = 'CLOSING'
                  AND NOT EXISTS (SELECT 1 FROM ma_tool_execution e WHERE e.binding_id = b.binding_id)
                  AND NOT EXISTS (SELECT 1 FROM ma_runtime_stage g WHERE g.binding_id = ?)
                  AND NOT EXISTS (SELECT 1 FROM ma_runtime_binding other WHERE other.binding_id <> b.binding_id
                      AND other.provisioner_kind = b.provisioner_kind AND other.binding_state <> 'RELEASED'
                      AND other.runtime_instance_id = b.runtime_instance_id)
                HAVING COUNT(*) > 0 AND COUNT(*) = SUM(CASE WHEN r.runtime_generation = b.runtime_generation
                  AND r.scope_id = b.scope_id AND r.tenant_id = b.tenant_id AND r.harness_session_id = b.isolation_key
                  AND r.session_state = 'RELEASED' AND r.turn_kind = 'bootstrap' AND t.status = 'CANCELLED'
                  AND r.execution_storage_id IS NULL AND r.is_rewind_pending = 0
                  AND r.mount_operation_id IS NULL AND r.mount_operation_until IS NULL THEN 1 ELSE 0 END)
                """)) {
            statement.setString(1, binding.getBindingId());
            JdbcRepositorySupport.setIdentity(statement, 2, binding.getBindingId());
            try (var rows = statement.executeQuery()) {
                return rows.next();
            }
        }
    }

    private static boolean personalHolder(Connection connection, RuntimeBindingRecord binding) throws SQLException {
        try {
            var owner = JdbcExternalWorkspaceOwnership.lockOwner(connection, binding);
            if (!personalStorage(owner)) {
                return false;
            }
            if (!binding.getBindingId().equals(owner.bindingId())) {
                return stoppedExternalSessionBinding(binding);
            }
            if (!JdbcExternalWorkspaceOwnership.hasHolder(connection, owner, binding)) {
                return false;
            }
            JdbcExternalWorkspaceOwnership.requireDrainMembers(connection, owner, binding);
            return true;
        } catch (RuntimeBrokerException refusal) {
            if ("workspace_busy".equals(refusal.getCode()) || "workspace_close_identity_unverified".equals(refusal.getCode())) {
                return false;
            }
            throw refusal;
        }
    }

    static boolean beginDrain(Connection connection, RuntimeBindingRecord binding, String actorId) throws SQLException {
        if (!allowed(connection, binding, actorId)) {
            return false;
        }
        // Retire the wait only inside the drain transaction, with the binding and holder locked.
        var request = binding.getRequest();
        if (WorkspaceExecutionProfile.isExternalShellRequest(request) && binding.getState() == RuntimeBindingRecord.State.READY) {
            try (var statement = connection.prepareStatement("""
                    UPDATE ma_runtime_session r SET session_state = 'RELEASED', record_version = record_version + 1,
                        last_active_at = ? WHERE r.binding_id = ? AND r.runtime_generation = ? AND r.scope_id = ?
                        AND r.tenant_id = ? AND r.harness_session_id = ? AND r.is_rewind_pending = 0
                        AND r.execution_storage_id IS NULL AND %s
                    """.formatted(CANCELLED_WAIT))) {
                JdbcRepositorySupport.setInstant(statement, 1, JdbcRepositorySupport.databaseNow(connection));
                statement.setString(2, binding.getBindingId());
                statement.setLong(3, binding.getGeneration());
                JdbcRepositorySupport.setIdentity(statement, 4, JdbcRepositorySupport.scopeKey(request.getScope()));
                statement.setString(5, request.getScope().getTenantId());
                statement.setString(6, request.getIsolationKey());
                statement.executeUpdate();
            }
        }
        return true;
    }

    private static boolean allowed(Connection connection, RuntimeBindingRecord binding, String actorId) throws SQLException {
        var request = binding.getRequest();
        boolean external = WorkspaceExecutionProfile.supportsIndividualExternalRelease(request);
        boolean resume = external && binding.getState() == RuntimeBindingRecord.State.DRAINING && binding.isDrainRequested();
        if (connection.getTransactionIsolation() != Connection.TRANSACTION_READ_COMMITTED
                || !"session".equals(request.getScope().getIsolationClass()) || !request.isManagedContext()
                || binding.getLease() == null || binding.getProvisionSeed() == null
                || binding.getResourceHandle() == null || binding.getDrainReceipt() != null && !stoppedExternalSessionBinding(binding)
                || !request.getProvisionerKind().equals(binding.getResourceHandle().getKind())) {
            return false;
        }
        if (!RuntimeProviderKinds.LOCAL_PROCESS.equals(request.getProvisionerKind())
                && (!external || connection.getAutoCommit() || !personalHolder(connection, binding))) {
            return false;
        }
        try (var statement = connection.prepareStatement(IDLE)) {
            statement.setString(1, request.getScope().getWorkspaceId());
            statement.setString(2, binding.getBindingId());
            statement.setLong(3, binding.getGeneration());
            statement.setLong(4, binding.getVersion());
            statement.setString(5, resume ? "DRAINING" : "READY");
            statement.setBoolean(6, resume);
            statement.setString(7, actorId);
            statement.setInt(8, !resume && WorkspaceExecutionProfile.isExternalShellRequest(request) ? 1 : 0);
            JdbcRepositorySupport.setIdentity(statement, 9, binding.getBindingId());
            try (var rows = statement.executeQuery()) {
                return rows.next() && request.getScope().getWorkspaceGeneration().equals(rows.getString(1));
            }
        }
    }
}
