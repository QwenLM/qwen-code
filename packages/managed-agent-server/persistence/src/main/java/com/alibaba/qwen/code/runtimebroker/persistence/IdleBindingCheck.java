package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;

import java.sql.Connection;
import java.sql.SQLException;

final class IdleBindingCheck {
    private IdleBindingCheck() { }

    // The committing CAS holds the Session root (Turn admission) and the binding
    // (Session and dispatch admission). Never drain even an apparently quiet
    // READY Runtime Session: it may own a terminal, parked MCP, or a control call.
    private static final String IDLE = """
            SELECT s.workspace_generation FROM ma_runtime_binding b
            JOIN ma_session s ON s.tenant_id = b.tenant_id AND s.session_id = b.isolation_key
            JOIN ma_workspace w ON w.tenant_id = s.tenant_id AND w.workspace_id = ?
            WHERE b.binding_id = ? AND b.runtime_generation = ? AND b.record_version = ?
              AND b.binding_state = 'READY' AND b.is_drain_requested = 0 AND b.observation_owner IS NULL
              AND s.workspace_id = b.workspace_id AND s.workspace_storage_id = b.storage_id
              AND s.workspace_generation = w.workspace_generation AND w.storage_id = b.storage_id
              AND w.state = 'ACTIVE' AND s.status = 'ACTIVE' AND s.session_kind = 'PUBLIC'
              AND s.parent_session_id IS NULL AND s.deleted_at IS NULL AND s.retired_at IS NULL
              AND s.retirement_operation_id IS NULL AND s.is_recovery_protected = 0
              AND (s.owner_only = 0 OR s.owner_actor_key = 'local-user')
              AND NOT EXISTS (SELECT 1 FROM ma_runtime_binding other WHERE other.binding_id <> b.binding_id
                  AND other.provisioner_kind = b.provisioner_kind AND other.binding_state <> 'RELEASED'
                  AND other.runtime_instance_id = b.runtime_instance_id)
              AND NOT EXISTS (SELECT 1 FROM ma_session_head h WHERE h.tenant_id = s.tenant_id
                  AND h.harness_session_id = s.session_id AND (h.phase <> 'OPEN' OR h.is_wake_pending = 1))
              AND NOT EXISTS (SELECT 1 FROM ma_turn t WHERE t.tenant_id = s.tenant_id
                  AND t.session_id = s.session_id AND t.status NOT IN ('COMPLETED', 'CANCELLED', 'FAILED'))
              AND NOT EXISTS (SELECT 1 FROM ma_operation o WHERE o.tenant_id = s.tenant_id
                  AND o.session_id = s.session_id AND o.completed_at IS NULL)
              AND NOT EXISTS (SELECT 1 FROM ma_user_message m WHERE m.tenant_id = s.tenant_id
                  AND m.session_id = s.session_id AND m.state IN ('queued', 'claimed', 'recovery_blocked'))
              AND NOT EXISTS (SELECT 1 FROM ma_runtime_session r WHERE r.binding_id = b.binding_id
                  AND (r.runtime_generation <> b.runtime_generation OR r.tenant_id <> b.tenant_id
                    OR r.harness_session_id <> s.session_id OR r.session_state <> 'RELEASED'
                    OR r.is_rewind_pending <> 0 OR r.execution_storage_id IS NOT NULL))
              AND NOT EXISTS (SELECT 1 FROM ma_tool_execution e WHERE e.binding_id = b.binding_id
                  AND (e.execution_state <> 'SETTLED' OR e.harness_session_id <> s.session_id))
              AND (b.provisioner_kind = 'external-workspace' OR NOT EXISTS (
                  SELECT 1 FROM ma_storage_owner p WHERE p.binding_id = b.binding_id))
              AND NOT EXISTS (SELECT 1 FROM ma_runtime_stage g WHERE g.binding_id = ?)
            """;

    private static boolean personalStorage(JdbcExternalWorkspaceOwnership.Owner owner) {
        return !owner.fenced() && owner.registration().ownerSelfRecovery()
                && "local-user".equals(owner.registration().privateOwnerActorId())
                && (owner.empty() || owner.hasSessionHolder());
    }

    private static boolean personalCandidate(Connection connection, RuntimeBindingRecord binding) throws SQLException {
        try {
            var owner = JdbcExternalWorkspaceOwnership.lockOwner(connection, binding);
            if (!personalStorage(owner)) {
                return false;
            }
            if (!binding.getBindingId().equals(owner.bindingId())) {
                return releasedWaiter(connection, binding);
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

    static boolean drainingWaiter(Connection connection, JdbcExternalWorkspaceOwnership.Owner owner,
            RuntimeBindingRecord binding) throws SQLException {
        return !owner.empty() && !binding.getBindingId().equals(owner.bindingId()) && binding.isDrainRequested()
                && binding.getState() == RuntimeBindingRecord.State.DRAINING
                && WorkspaceExecutionProfile.isSessionFilesRequest(binding.getRequest()) && personalStorage(owner)
                && releasedWaiter(connection, binding);
    }

    // A waiter never acquired the mount. A tool row would require the original holder's ACK path.
    private static boolean releasedWaiter(Connection connection, RuntimeBindingRecord binding) throws SQLException {
        try (var statement = connection.prepareStatement("""
                SELECT COUNT(*) FROM ma_runtime_session r WHERE r.binding_id = ?
                  AND NOT EXISTS (SELECT 1 FROM ma_tool_execution e WHERE e.binding_id = r.binding_id)
                HAVING COUNT(*) > 0 AND COUNT(*) = SUM(CASE WHEN r.runtime_generation = ? AND r.tenant_id = ?
                  AND r.harness_session_id = ? AND r.session_state = 'RELEASED' AND r.execution_storage_id IS NULL
                  AND r.is_rewind_pending = 0 THEN 1 ELSE 0 END)
                """)) {
            JdbcRepositorySupport.setIdentity(statement, 1, binding.getBindingId());
            statement.setLong(2, binding.getGeneration());
            JdbcRepositorySupport.setIdentity(statement, 3, binding.getRequest().getScope().getTenantId());
            JdbcRepositorySupport.setIdentity(statement, 4, binding.getRequest().getIsolationKey());
            try (var rows = statement.executeQuery()) {
                return rows.next();
            }
        }
    }

    static boolean allowed(Connection connection, RuntimeBindingRecord binding) throws SQLException {
        var request = binding.getRequest();
        if (connection.getTransactionIsolation() != Connection.TRANSACTION_READ_COMMITTED
                || !"session".equals(request.getScope().getIsolationClass()) || !request.isManagedContext()
                || binding.getLease() == null || binding.getProvisionSeed() == null
                || binding.getResourceHandle() == null || binding.getDrainReceipt() != null
                || !request.getProvisionerKind().equals(binding.getResourceHandle().getKind())) {
            return false;
        }
        if (!RuntimeProviderKinds.LOCAL_PROCESS.equals(request.getProvisionerKind())
                && (!WorkspaceExecutionProfile.isSessionFilesRequest(request) || connection.getAutoCommit()
                        || !personalCandidate(connection, binding))) {
            return false;
        }
        try (var statement = connection.prepareStatement(IDLE)) {
            statement.setString(1, request.getScope().getWorkspaceId());
            statement.setString(2, binding.getBindingId());
            statement.setLong(3, binding.getGeneration());
            statement.setLong(4, binding.getVersion());
            JdbcRepositorySupport.setIdentity(statement, 5, binding.getBindingId());
            try (var rows = statement.executeQuery()) {
                return rows.next() && request.getScope().getWorkspaceGeneration().equals(rows.getString(1));
            }
        }
    }
}
