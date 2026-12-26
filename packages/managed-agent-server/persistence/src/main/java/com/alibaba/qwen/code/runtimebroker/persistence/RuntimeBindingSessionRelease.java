package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeAdmission;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.persistence.RuntimeAdmissionFences.HarnessFence;

import javax.sql.DataSource;

import java.sql.Connection;
import java.sql.SQLException;

import static com.alibaba.qwen.code.runtimebroker.persistence.RuntimeAdmissionFences.fence;
import static com.alibaba.qwen.code.runtimebroker.persistence.RuntimeAdmissionFences.localStorageOwnerKey;
import static com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository.lockPlacementDomain;
import static com.alibaba.qwen.code.runtimebroker.persistence.RuntimeAdmissionFences.requireHarnessAdmission;
import static com.alibaba.qwen.code.runtimebroker.persistence.JdbcRepositorySupport.unverifiedWorkspaceHolder;

/**
 * The Session release/stop-lock arm of the binding repository: the physical
 * storage admission and stopped-member checks plus the begin/complete release
 * transitions. Split out of JdbcRuntimeBindingRepository verbatim; the SQL,
 * lock order and verdicts are the ones the repository ran inline.
 */
final class RuntimeBindingSessionRelease {
    private final DataSource dataSource;
    private final JdbcRuntimeBindingRepository repository;

    RuntimeBindingSessionRelease(DataSource dataSource, JdbcRuntimeBindingRepository repository) {
        this.dataSource = dataSource;
        this.repository = repository;
    }

    RuntimeSessionRecord completeSessionRelease(RuntimeSessionRepository sessions,
            RuntimeSessionRecord expected) {
        if (!(sessions instanceof JdbcRuntimeSessionRepository jdbcSessions)
                || !jdbcSessions.usesDataSource(dataSource)) {
            throw new IllegalArgumentException("Release requires the same DataSource");
        }
        return JdbcRepositorySupport.transaction(
                dataSource,
                connection -> {
                    RuntimeBindingRecord binding =
                            repository.selectById(connection, expected.getBindingId(), true);
                    RuntimeAdmission.requireRelease(binding, expected);
                    return JdbcRuntimeSessionRepository.compareAndSet(
                            connection,
                            expected,
                            expected.withState(
                                    RuntimeSessionRecord.State.RELEASED,
                                    JdbcRepositorySupport.databaseNow(connection)));
                });
    }

    RuntimeSessionRecord completeStoppedSessionRelease(RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, RuntimeSessionRecord expected, RuntimeBindingRecord claim) {
        if (com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile
                        .isExternalWorkspaceRequest(claim.getRequest())
                && HarnessOwnership.sharesRuntimeSessions(
                        claim.getRequest())
                && !storageRetirement(claim, repository)) {
            throw new RuntimeBrokerException(409,
                    "external_workspace_recovery_required",
                    "A resident Workspace cannot be destroyed by closing one Session",
                    false);
        }
        if (!(sessions instanceof JdbcRuntimeSessionRepository jdbcSessions)
                || !jdbcSessions.usesDataSource(dataSource)
                || !(executions instanceof JdbcToolExecutionRepository jdbcExecutions)
                || !jdbcExecutions.usesDataSource(dataSource)) {
            throw new IllegalArgumentException("Release requires the same DataSource");
        }
        return JdbcRepositorySupport.transaction(dataSource, connection -> {
            boolean external = WorkspaceExecutionProfile.isExternalWorkspaceRequest(claim.getRequest());
            if (!external) {
                lockPlacementDomain(connection, claim.getRequest().getScope().getTenantId()); // binding, then storage rows
            }
            var externalOwner = external ? JdbcExternalWorkspaceOwnership.lockStoppedRelease(
                    connection, claim, expected.getSession().getScope(),
                    expected.getSession().getHarnessSessionId()) : null;
            RuntimeBindingRecord binding = external
                    ? JdbcExternalWorkspaceOwnership.requireCurrent(connection, repository, claim, false)
                    : repository.selectById(connection, expected.getBindingId(), true);
            String physical = external ? null : localStorageOwnerKey(connection, claim.getRequest().getScope().getTenantId(),
                    claim.getRequest().getStorageId(), true);
            if (physical == null && !external) {
                String member = null;
                try (var pinned = connection.prepareStatement(
                        "SELECT execution_storage_id FROM ma_runtime_session WHERE binding_id = ?"
                                + " AND runtime_generation = ? AND runtime_session_id = ? FOR UPDATE")) {
                    JdbcRepositorySupport.setIdentity(pinned, 1, expected.getBindingId());
                    pinned.setLong(2, expected.getRuntimeGeneration());
                    pinned.setString(3, expected.getRuntimeSessionId());
                    try (var rows = pinned.executeQuery()) {
                        if (rows.next()) {
                            member = com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(rows, "execution_storage_id");
                        }
                    }
                }
                if (member != null) {
                    try (var alias = connection.prepareStatement(
                            "SELECT tenant_id, storage_id FROM ma_storage WHERE physical_id = ?"
                                    + " AND tenant_id = ? AND storage_id = ? FOR UPDATE")) {
                        JdbcRepositorySupport.setIdentity(alias, 1, member);
                        JdbcRepositorySupport.setIdentity(alias, 2, claim.getRequest().getScope().getTenantId());
                        JdbcRepositorySupport.setIdentity(alias, 3, claim.getRequest().getStorageId());
                        try (var rows = alias.executeQuery()) {
                            if (!rows.next()) {
                                throw unverifiedWorkspaceHolder();
                            }
                        }
                    }
                }
            }
            if (physical != null) {
                try (var lock = connection.prepareStatement("SELECT physical_id FROM ma_storage_owner WHERE physical_id = ?"
                        + " AND storage_kind = (SELECT storage_kind FROM ma_storage WHERE tenant_id = ? AND storage_id = ?)"
                        + " FOR UPDATE")) {
                    JdbcRepositorySupport.setIdentity(lock, 1, physical);
                    JdbcRepositorySupport.setIdentity(lock, 2, claim.getRequest().getScope().getTenantId());
                    JdbcRepositorySupport.setIdentity(lock, 3, claim.getRequest().getStorageId());
                    try (var rows = lock.executeQuery()) {
                        if (!rows.next() || !physical.equals(com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(rows, "physical_id"))
                                || !com.alibaba.qwen.code.managedagent.persistence.StorageOwnerMembership.membersAllowed(
                                        connection, physical, com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses.LockMode.NONE)) {
                            throw unverifiedWorkspaceHolder();
                        }
                    }
                }
            }
            var authority = claim.getRequest().getScope().getLifecycleAuthority();
            if (authority != null) {
                requireHarnessAdmission(connection, claim.getRequest().getScope(), claim.getRequest().getIsolationKey(),
                        authority, fence(false, HarnessFence.CLEANUP));
            }
            RuntimeAdmission.requireStoppedRelease(binding, claim, expected, JdbcRepositorySupport.databaseNowPrecise(connection));
            if (JdbcToolExecutionRepository.hasActiveByBinding(connection, binding.getBindingId(), binding.getGeneration())) {
                throw new RuntimeBrokerException(409, "workspace_close_execution_unsettled",
                        "Original resources remain active", false);
            }
            RuntimeSessionRecord updated = JdbcRuntimeSessionRepository.compareAndSet(connection, expected,
                    expected.withState(RuntimeSessionRecord.State.RELEASED, JdbcRepositorySupport.databaseNow(connection)));
            if (updated != null) {
                JdbcExternalWorkspaceOwnership.releaseStoppedMember(connection, external, externalOwner, binding, claim, expected, physical);
                RuntimeAdmission.requireStoppedRelease(binding, claim, expected, JdbcRepositorySupport.databaseNowPrecise(connection));
            }
            return updated;
        });
    }

    static void clearStoppedMember(Connection connection, String key, RuntimeSessionRecord session) throws SQLException {
        try (var read = connection.prepareStatement("SELECT execution_storage_id FROM ma_runtime_session"
                + " WHERE binding_id = ? AND runtime_generation = ? AND runtime_session_id = ?")) {
            JdbcRepositorySupport.setIdentity(read, 1, session.getBindingId());
            read.setLong(2, session.getRuntimeGeneration());
            JdbcRepositorySupport.setIdentity(read, 3, session.getRuntimeSessionId());
            try (var rows = read.executeQuery()) {
                if (!rows.next()) {
                    throw unverifiedWorkspaceHolder();
                }
                String stored = com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(rows, "execution_storage_id");
                if (stored != null && !key.equals(stored)) {
                    throw unverifiedWorkspaceHolder();
                }
            }
        }
        try (var clear = connection.prepareStatement("UPDATE ma_runtime_session SET execution_storage_id = NULL,"
                + " is_rewind_pending = FALSE WHERE execution_storage_id = ? AND binding_id = ?"
                + " AND runtime_generation = ? AND runtime_session_id = ?")) {
            JdbcRepositorySupport.setIdentity(clear, 1, key);
            JdbcRepositorySupport.setIdentity(clear, 2, session.getBindingId());
            clear.setLong(3, session.getRuntimeGeneration());
            JdbcRepositorySupport.setIdentity(clear, 4, session.getRuntimeSessionId());
            com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore.releaseMembers(connection, key,
                    clear.executeUpdate());
        }
    }

    // The drain coordinator admits a shared binding only for storage
    // retirement: no loss evidence, no harness authority, and a fenced
    // storage (RuntimeDrainCoordinator.drainBinding). A single-Session close
    // can never present that fence, so it keeps the refusal above; the fenced
    // retirement has to be able to release the Session rows it just stopped.
    static boolean storageRetirement(RuntimeBindingRecord claim,
            RuntimeBindingRepository repository) {
        String storage = claim.getRequest().getStorageId();
        return storage != null
                && repository.isStorageFenced(
                        claim.getRequest().getScope().getTenantId(), storage, null);
    }

    RuntimeSessionRecord beginSessionRelease(RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, RuntimeSessionRecord expected) {
        if (!(sessions instanceof JdbcRuntimeSessionRepository jdbcSessions)
                || !jdbcSessions.usesDataSource(dataSource)
                || !(executions instanceof JdbcToolExecutionRepository jdbcExecutions)
                || !jdbcExecutions.usesDataSource(dataSource)) {
            throw new IllegalArgumentException("Release requires the same DataSource");
        }
        return JdbcRepositorySupport.transaction(
                dataSource,
                connection -> {
                    // Statement order is load-bearing under InnoDB REPEATABLE READ:
                    // this locking read must stay first, and the plain execution read
                    // below must stay the transaction's first consistent read, so its
                    // read view is built after the row lock is held and therefore
                    // sees an admission that committed before it. A read moved ahead
                    // of the lock silently reopens the race, and H2 would not show it.
                    RuntimeSessionRecord current =
                            JdbcRuntimeSessionRepository.selectSession(
                                    connection,
                                    expected.getSession().getScope(),
                                    expected.getRuntimeSessionId(),
                                    true);
                    if (current == null
                            || !current.sameIdentity(expected)
                            || current.getVersion() != expected.getVersion()) {
                        return null;
                    }
                    JdbcRuntimeMountOperations.requireFence(connection, expected);
                    if (current.getState() == RuntimeSessionRecord.State.RELEASING
                            || current.getState() == RuntimeSessionRecord.State.RELEASED) {
                        return current;
                    }
                    if (current.getState() != RuntimeSessionRecord.State.READY
                            && current.getState() != RuntimeSessionRecord.State.ACQUIRING) {
                        throw new RuntimeBrokerException(
                                409,
                                "runtime_session_not_ready",
                                "Runtime Session is not ready for release",
                                false);
                    }
                    if (JdbcToolExecutionRepository.hasActiveByRuntimeSession(
                            connection,
                            current.getBindingId(),
                            current.getRuntimeGeneration(),
                            current.getRuntimeSessionId())) {
                        throw new RuntimeBrokerException(
                                409,
                                "runtime_session_busy",
                                "Runtime Session has an active operation",
                                false);
                    }
                    // A failed terminal acquisition can leave an ACQUIRING row
                    // without a storage claim. No worker context could have been
                    // installed: claim sets execution_storage_id before dispatch,
                    // and mount handback requires a READY Session. Close it here
                    // under the same row lock that fences a concurrent claim.
                    RuntimeSessionRecord.State nextState = neverClaimedUserShell(connection, current)
                            ? RuntimeSessionRecord.State.RELEASED : RuntimeSessionRecord.State.RELEASING;
                    return JdbcRuntimeSessionRepository.compareAndSet(
                            connection,
                            current,
                            current.withState(
                                    nextState,
                                    JdbcRepositorySupport.databaseNow(connection)));
                });
    }

    private static boolean neverClaimedUserShell(Connection connection,
            RuntimeSessionRecord session) throws SQLException {
        String digest = session.getSession().getScope().getCapabilityDigest();
        if (session.getState() != RuntimeSessionRecord.State.ACQUIRING
                || !"terminal".equals(session.getSession().getTurnKind())
                || !(WorkspaceExecutionProfile.isExternalShell(digest)
                        || ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST.equals(digest))) {
            return false;
        }
        try (var statement = connection.prepareStatement("SELECT 1 FROM ma_runtime_session"
                + " WHERE scope_id = ? AND runtime_session_id = ?"
                + " AND execution_storage_id IS NULL AND is_rewind_pending = FALSE FOR UPDATE")) {
            JdbcRepositorySupport.setIdentity(statement, 1,
                    JdbcRepositorySupport.scopeKey(session.getSession().getScope()));
            JdbcRepositorySupport.setIdentity(statement, 2, session.getRuntimeSessionId());
            try (var row = statement.executeQuery()) {
                return row.next();
            }
        }
    }
}
