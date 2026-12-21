package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses.LockMode;

import javax.sql.DataSource;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.Objects;

/**
 * Which tool execution admissions may skip tenant placement, and the first
 * lock each one takes (design 2026-11-05-managed-admission-placement).
 *
 * <p>An ordinary session-class admission locks its Session root first
 * instead of placement. Every writer that closes the Harness fence holds that
 * root: lifecycle begin and effects already do, and
 * {@link #lockDrainRoot} makes {@code requestHarnessDrain} do so too.
 */
final class ExecutionAdmissionPlacement {
    private ExecutionAdmissionPlacement() {
    }

    record SessionAdmissionPlan(RuntimeBindingRecord original, boolean free) {
    }

    /**
     * Decided before the admission transaction, on its own connection, so
     * the transaction's first statement can be the root lock. A missing root
     * keeps placement: a locking read of it would take only a gap lock.
     * Storage stays limited to none or {@code LOCAL}, whose alias and owner
     * rows every writer locks after the binding.
     */
    static boolean free(DataSource dataSource, RuntimeBindingRecord original) {
        if (!eligible(original)) {
            return false;
        }
        return JdbcRepositorySupport.read(dataSource, connection -> free(connection, original));
    }

    static SessionAdmissionPlan planSession(
            DataSource dataSource,
            JdbcRuntimeBindingRepository bindings,
            RuntimeSessionRecord candidate) {
        return JdbcRepositorySupport.read(dataSource, connection -> {
            RuntimeBindingRecord original = bindings.selectById(
                    connection, candidate.getBindingId(), LockMode.NONE, 10);
            boolean free = original != null
                    && original.getRequest().getScope().equals(candidate.getSession().getScope())
                    && Objects.equals(original.getRequest().getIsolationKey(),
                            candidate.getSession().getHarnessSessionId())
                    && eligible(original)
                    && free(connection, original);
            return new SessionAdmissionPlan(original, free);
        });
    }

    private static boolean eligible(RuntimeBindingRecord original) {
        var request = original.getRequest();
        var scope = request.getScope();
        return "session".equals(scope.getIsolationClass())
                && !HarnessOwnership.sharesRuntimeSessions(request)
                && scope.getLifecycleAuthority() == null
                && request.getIsolationKey() != null;
    }

    private static boolean free(Connection connection, RuntimeBindingRecord original) throws SQLException {
        var request = original.getRequest();
        var scope = request.getScope();
        return sessionRootExists(connection, scope.getTenantId(), request.getIsolationKey(), LockMode.NONE)
                && (request.getStorageId() == null
                        || localOrAbsent(connection, scope.getTenantId(), request.getStorageId()));
    }

    static void lockSessionEntry(Connection connection, RuntimeBindingRecord original,
            RuntimeSessionRecord candidate, boolean free) throws SQLException {
        if (!free || original == null) {
            JdbcRuntimeBindingRepository.lockPlacementDomain(
                    connection, candidate.getSession().getScope().getTenantId());
            return;
        }
        lockEntry(connection, original, true);
    }

    /**
     * The admission's first lock. Under REPEATABLE READ the first plain read
     * fixes the snapshot, and the Harness fence read must see every drain
     * that committed before this root was granted, so nothing reads first.
     */
    static void lockEntry(Connection connection, RuntimeBindingRecord original, boolean free) throws SQLException {
        String tenant = original.getRequest().getScope().getTenantId();
        if (!free) {
            JdbcRuntimeBindingRepository.lockPlacementDomain(connection, tenant);
        } else if (!sessionRootExists(connection, tenant,
                original.getRequest().getIsolationKey(), LockMode.SHARE)) {
            throw new RuntimeBrokerException(409, "runtime_admission_closed", "Session admission is closed", false);
        }
    }

    /**
     * Drain closes the Harness fence behind the Session root, after
     * placement, so a placement-free admission holding that root is ordered
     * against it. A Harness Session without a root admits only under
     * placement.
     */
    static void lockDrainRoot(Connection connection, String tenantId, String harnessSessionId) throws SQLException {
        sessionRootExists(connection, tenantId, harnessSessionId, LockMode.UPDATE);
    }

    private static boolean sessionRootExists(Connection connection, String tenantId,
            String sessionId, LockMode mode) throws SQLException {
        String sql = "SELECT 1 FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                + JdbcLockClauses.clause(connection, mode);
        try (PreparedStatement statement = connection.prepareStatement(sql)) {
            statement.setQueryTimeout(10);
            statement.setString(1, tenantId);
            statement.setString(2, sessionId);
            try (ResultSet row = statement.executeQuery()) {
                return row.next();
            }
        }
    }

    private static boolean localOrAbsent(Connection connection, String tenant, String storage) throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement(
                "SELECT storage_kind FROM ma_storage WHERE tenant_id = ? AND storage_id = ?")) {
            statement.setString(1, tenant);
            JdbcRepositorySupport.setIdentity(statement, 2, storage);
            try (ResultSet row = statement.executeQuery()) {
                return !row.next() || "LOCAL".equals(row.getString(1));
            }
        }
    }
}
