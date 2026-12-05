package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses.LockMode;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcExternalWorkspaceOwnership;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.file.Path;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Instant;
import java.util.List;
import java.util.Set;
import java.util.function.Consumer;

import static com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.unavailable;

@Repository
public class JdbcWorkspaceExecutionStore
        implements WorkspaceExecutionStore {
    private WorktreeFiles worktreeFiles;
    @Autowired
    public void configureWorktreeFiles(WorktreeFiles value) { worktreeFiles = value; }

    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final WorkspaceStorageGuard storageGuard;
    private final WorkspaceAttachmentAuthorizer authorizer;
    private volatile Consumer<String> maintenanceBusy = storageKey -> {};

    WorktreeFiles worktreeFiles() { return worktreeFiles; }

    @Autowired
    public JdbcWorkspaceExecutionStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager transactionManager, WorkspaceStorageGuard storageGuard) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(transactionManager);
        this.storageGuard = storageGuard;
        this.authorizer = new WorkspaceAttachmentAuthorizer(this, jdbc);
    }

    public JdbcWorkspaceExecutionStore(JdbcTemplate jdbc,
            PlatformTransactionManager transactionManager) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(transactionManager);
        // Offline saved-owner cleanup must not require the current mount.
        this.storageGuard = null;
        this.authorizer = new WorkspaceAttachmentAuthorizer(this, jdbc);
    }

    public Path createdStorageRoot(String tenantId, String storageId) {
        return storageGuard == null ? null : storageGuard.createdStorageRoot(tenantId, storageId);
    }

    public boolean verifiedRecoveryEnabled() {
        return storageGuard != null && storageGuard.enabled();
    }

    @Autowired(required = false)
    private JdbcManagedWorkspaceRegistry externalAdmission;

    public void requireExternalExecution(ContextBinding binding) {
        if (isExternal(binding) && (externalAdmission == null
                || !externalAdmission.externalExecutionAllowed(binding))) {
            throw unavailable();
        }
    }

    boolean externalSession(SessionRecord session) {
        return (WorkspaceToolProfiles.isExternal(session.toolProfile())
                || WorkspaceToolProfiles.isPublicShell(session.toolProfile())) && isExternal(session.workspace());
    }

    public void authorize(SessionRecord session) {
        requireExternalExecution(session.workspace());
        authorizePassiveAttachment(session);
        if (storageGuard != null
                && !externalSession(session)) {
            storageGuard.verify(session.workspace());
        }
    }

    public void authorizeLifecycle(SessionRecord session, RuntimeLifecycleAuthority authority) {
        try {
            JdbcWorkspaceLifecycleStore.requireClaim(jdbc, session.tenantId(), session.sessionId(), authority, false);
        } catch (ManagedAgentException error) {
            throw lifecycleFailure(error);
        }
        authorizePassiveAttachment(session, authority);
        if (storageGuard != null
                && !externalSession(session)) {
            storageGuard.verify(session.workspace());
        }
    }

    public void authorizeLegacyClose(SessionRecord session) {
        if (!JdbcWorkspaceLifecycleStore.legacyClose(jdbc, session.tenantId(), session.sessionId())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        authorizePassiveAttachment(session, null, true);
        if (storageGuard != null
                && !externalSession(session)) {
            storageGuard.verify(session.workspace());
        }
    }

    // The mount guard of an execution authority, without the Session-level
    // checks; the W2 settlement probe must not fail a Session it only
    // reads. It uses the guard's probe-only entry: momentary I/O failures
    // classify retryable-with-cause, structural refusals keep the terminal
    // verdict, and the shared acquire path (claim/assertHeld) is untouched.
    public void verifyMountForProbe(ContextBinding binding) {
        if (storageGuard != null && !isExternal(binding)) {
            storageGuard.verifyProbe(binding);
        }
    }

    public void authorizePassiveAttachment(SessionRecord session) {
        authorizer.authorizeAttachment(session, false, false, null, false);
    }

    private void authorizePassiveAttachment(SessionRecord session,
            RuntimeLifecycleAuthority authority) {
        authorizer.authorizeAttachment(session, false, false, authority, false);
    }

    private void authorizePassiveAttachment(SessionRecord session,
            RuntimeLifecycleAuthority authority, boolean legacyClose) {
        authorizer.authorizeAttachment(session, false, false, authority, legacyClose);
    }

    public void authorizeCancellation(SessionRecord session) {
        authorizer.authorizeAttachment(session, true, false, null, false);
    }

    public void authorizeRecoveryCancellation(SessionRecord session,
            String turnId, String dispatchOwner) {
        if (turnId == null || dispatchOwner == null
                || jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ?"
                        + " AND session_id = ? AND turn_id = ? AND status = 'RUNNING'"
                        + " AND is_submission_attempted = TRUE AND harness_event_epoch IS NOT NULL"
                        + " AND dispatch_owner = ? AND dispatch_lease_until >= " + ManagedSchemaTime.SQL_NOW,
                        Long.class, session.tenantId(), session.sessionId(), turnId, dispatchOwner) != 1) {
            throw WorkspaceExecutionStore.unavailable();
        }
        authorizer.authorizeAttachment(session, false, false, null, false, true);
    }

    /**
     * H4f × H4d-b: the attachment that carries a stopped run's message
     * stop. Like a persisted cancellation it was authorized when the stop
     * request committed on the parent, which its caller (the child result
     * relay) has read, so it needs no CANCELLING Turn (message work never
     * makes one) and no operator-mutable grant: only the Session's own
     * structural binding is checked.
     */
    public void authorizeCommittedStop(SessionRecord session) {
        authorizer.authorizeAttachment(session, false, false, null, false, true);
    }

    // Action-response delivery only: a refusal stemming solely from
    // operator-mutable grants or registry state must not certify the
    // terminal verdict, so it answers with the retryable variant instead.
    public void authorizeActionResponse(SessionRecord session) {
        authorizer.authorizeAttachment(session, false, true, null, false);
    }

    public boolean isExternal(ContextBinding binding) {
        return JdbcExternalWorkspaceOwnership.externalStorage(jdbc, binding);
    }

    @Override
    public boolean isExternalPackageWorkspace(ContextBinding binding) {
        return externalAdmission != null && externalAdmission.isExternalPackageWorkspace(binding);
    }

    public void authorizeExternal(SessionRecord session,
            RuntimeLifecycleAuthority authority) {
        if (!externalSession(session)
                || !WorkspaceToolProfiles.hasAgentIdentity(session.agentId(), session.agentDefinitionDigest())) {
            throw unavailable();
        }
        if (authority == null && WorkspaceToolProfiles.isPublicShell(session.toolProfile())
                && (externalAdmission == null || !externalAdmission.externalExtensionsAllowed(session.workspace()))) {
            throw unavailable();
        }
        if (authority != null) {
            try {
                JdbcWorkspaceLifecycleStore.requireClaim(jdbc, session.tenantId(), session.sessionId(), authority, false);
            } catch (ManagedAgentException error) {
                throw lifecycleFailure(error);
            }
        }
        authorizer.authorizeAttachment(session, false, false, authority, false, false, true);
    }

    @Override
    public void authorizeExternalWorkspace(String tenantId, String workspaceId,
            long workspaceGeneration, String actorId) {
        if (tenantId == null || workspaceId == null || actorId == null || workspaceGeneration <= 0) {
            throw unavailable();
        }
        ContextBinding candidate;
        try {
            ManagedWorkspaceRegistry.actorKey(tenantId, actorId);
            candidate = new ContextBinding(tenantId, workspaceId, workspaceGeneration,
                    workspaceId, ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1L);
        } catch (IllegalArgumentException invalid) {
            throw unavailable();
        }
        if (externalAdmission == null || !externalAdmission.externalWarmAllowed(candidate)) {
            throw unavailable();
        }
        authorizer.authorizeExternalWorkspace(tenantId, workspaceId, workspaceGeneration, actorId);
    }

    private static RuntimeBrokerException lifecycleFailure(ManagedAgentException error) {
        return new RuntimeBrokerException(error.getStatus(), error.getCode(), error.getMessage(), false, error);
    }

    public void claim(ContextBinding context, RuntimeSessionRecord session, RuntimeBindingRecord binding,
            RuntimeBindingRepository repository) {
        if (!WorkspaceExecutionProfile.isExternalWorkspaceRequest(binding.getRequest())) {
            claim(context, session);
            return;
        }
        // Lifecycle recovery switches only the session admission fence from ACTIVE-only
        // to the live cleanup lifecycle claim; JdbcExternalWorkspaceOwnership.claim still
        // enforces ma_storage_owner FOR UPDATE, READY && !isDrainRequested(), and held().
        boolean lifecycleRecovery = session.getSession().getScope().getLifecycleAuthority() != null;
        external(context, binding, repository, session.getSession().getScope(),
                session.getSession().getHarnessSessionId(), !lifecycleRecovery,
                (connection, owner, current) -> {
                    JdbcExternalWorkspaceOwnership.claim(connection, owner, current, session);
                    return null;
                });
    }

    public boolean isHeld(ContextBinding context, RuntimeSessionRecord session, RuntimeBindingRecord binding,
            RuntimeBindingRepository repository) {
        if (!WorkspaceExecutionProfile.isExternalWorkspaceRequest(binding.getRequest())) {
            return isHeld(context, session);
        }
        return external(context, binding, repository,
                session.getSession().getScope(),
                session.getSession().getHarnessSessionId(), false,
                (connection, owner, current) ->
                JdbcExternalWorkspaceOwnership.held(connection, owner, current, session, false));
    }

    public void assertHeld(ContextBinding context, RuntimeSessionRecord session, RuntimeBindingRecord binding,
            RuntimeBindingRepository repository) {
        if (!WorkspaceExecutionProfile.isExternalWorkspaceRequest(binding.getRequest())) {
            assertHeld(context, session);
            return;
        }
        external(context, binding, repository, session.getSession().getScope(),
                session.getSession().getHarnessSessionId(), true,
                (connection, owner, current) -> {
                if (!JdbcExternalWorkspaceOwnership.held(connection, owner, current, session, true)) {
                    throw busy();
                }
                return null;
            });
    }

    public void release(ContextBinding context, RuntimeSessionRecord session, RuntimeBindingRecord binding,
            RuntimeBindingRepository repository) {
        if (!WorkspaceExecutionProfile.isExternalWorkspaceRequest(binding.getRequest())) {
            release(context, session);
            return;
        }
        external(context, binding, repository, session.getSession().getScope(),
                session.getSession().getHarnessSessionId(), false,
                (connection, owner, current) -> {
                JdbcExternalWorkspaceOwnership.releaseMember(connection, owner, current, session);
                return null;
            });
    }

    public void assertOriginalExternal(ContextBinding context, RuntimeSessionRecord session, RuntimeBindingRecord binding,
            RuntimeBindingRepository repository) {
        external(context, binding, repository, session.getSession().getScope(),
                session.getSession().getHarnessSessionId(), false, false, true,
                (connection, owner, current) -> {
                JdbcExternalWorkspaceOwnership.assertOriginalMember(connection, owner, current, session);
                return null;
            });
    }

    public void releaseStopped(ContextBinding context, RuntimeSessionRecord session, RuntimeBindingRecord binding,
            RuntimeBindingRepository repository) {
        external(context, binding, repository, session.getSession().getScope(),
                session.getSession().getHarnessSessionId(), false, true, true,
                (connection, owner, current) -> {
                    JdbcExternalWorkspaceOwnership.releaseStopped(connection, owner, current, binding, session);
                    return null;
                });
    }

    private <T> T external(ContextBinding context, RuntimeBindingRecord binding, RuntimeBindingRepository repository,
            RuntimeScope scope, String harnessSessionId, boolean acquiring, ExternalWork<T> work) {
        return external(context, binding, repository, scope, harnessSessionId, acquiring, false, false, work);
    }

    private <T> T external(ContextBinding context, RuntimeBindingRecord binding, RuntimeBindingRepository repository,
            RuntimeScope scope, String harnessSessionId, boolean acquiring, boolean claimDriftRetryable,
            boolean allowDeletedSharedRetirement, ExternalWork<T> work) {
        if (!(repository instanceof JdbcRuntimeBindingRepository original) || !original.usesDataSource(jdbc.getDataSource())) {
            throw unavailable();
        }
        WorkspaceStorageKindGuard.requireFreshTransaction();
        return transaction.execute(status -> jdbc.execute((ConnectionCallback<T>) connection -> {
            var owner = JdbcExternalWorkspaceOwnership.lockOwner(connection, binding);
            boolean storageRetirement = harnessSessionId == null
                    && HarnessOwnership.sharesRuntimeSessions(binding.getRequest());
            if (!storageRetirement) {
                var saved = JdbcExternalWorkspaceOwnership.savedContext(
                        connection, binding, harnessSessionId, acquiring,
                        allowDeletedSharedRetirement && scope.getLifecycleAuthority() == null);
                if (context != null && !context.equals(saved)) {
                    throw unavailable();
                }
                JdbcExternalWorkspaceOwnership.requireExternalHarnessAdmission(
                        connection, binding.getRequest(), scope,
                        harnessSessionId, !acquiring);
            } else if (context != null) {
                throw unavailable();
            }
            if (claimDriftRetryable) {
                JdbcExternalWorkspaceOwnership.requireUnchangedClaimOrRetry(connection, original, binding);
            }
            var current = JdbcExternalWorkspaceOwnership.requireCurrent(connection, original, binding, acquiring);
            return work.apply(connection, owner, current);
        }));
    }

    @FunctionalInterface
    private interface ExternalWork<T> {
        T apply(Connection connection, JdbcExternalWorkspaceOwnership.Owner owner,
                RuntimeBindingRecord current) throws SQLException;
    }

    public void claim(ContextBinding binding, RuntimeSessionRecord session) {
        WorkspaceStorageKindGuard.requireFreshTransaction();
        WorkspaceStorageKindGuard.requireExecutionAlias(jdbc, binding.getTenantId(), binding.getStorageId());
        String key = storageKey(binding);
        List<Long> revisions = jdbc.query("SELECT mount_revision FROM ma_storage_owner WHERE physical_id = ?"
                + " AND mount_state = 'READY' AND storage_kind IN ('LOCAL', 'SSH_LOCAL')",
                (row, index) -> row.getLong("mount_revision"), ManagedSchemaKeys.identity(key));
        if (revisions.size() != 1) {
            throw WorkspaceExecutionStore.unavailable();
        }
        long mountRevision = revisions.getFirst();
        if (storageGuard != null) {
            storageGuard.verify(binding);
        }
        transaction.executeWithoutResult(status -> admit(binding, session, key, mountRevision));
    }

    private void admit(ContextBinding binding, RuntimeSessionRecord session, String key, long mountRevision) {
        WorkspaceStorageKindGuard.requireExecutionAlias(jdbc, binding.getTenantId(), binding.getStorageId());
        if (!key.equals(storageKey(binding))) {
            throw WorkspaceExecutionStore.unavailable();
        }
        WorkspaceMigrationAdmission.requireOpen(jdbc, binding.getTenantId(), binding.getStorageId());
        List<Boolean> live = jdbc.query("SELECT binding_id, runtime_generation, binding_state, is_drain_requested,"
                + " tenant_id, workspace_id, workspace_generation, storage_id FROM ma_runtime_binding"
                + " WHERE binding_id = ? " + bindingShareLock(), (row, index) ->
                        session.getBindingId().equals(row.getString("binding_id"))
                        && session.getRuntimeGeneration() == row.getLong("runtime_generation")
                        && "READY".equals(row.getString("binding_state")) && !row.getBoolean("is_drain_requested")
                        && binding.getTenantId().equals(row.getString("tenant_id"))
                        && binding.getWorkspaceId().equals(row.getString("workspace_id"))
                        && Long.toString(binding.getWorkspaceGeneration()).equals(row.getString("workspace_generation"))
                        && binding.getStorageId().equals(row.getString("storage_id")), session.getBindingId());
        if (live.size() != 1 || !live.getFirst()) {
            throw WorkspaceExecutionStore.unavailable();
        }
        List<String> held = jdbc.query("SELECT binding_id, runtime_generation, runtime_session_id,"
                + " harness_session_id, session_state, execution_storage_id FROM ma_runtime_session"
                + " WHERE binding_id = ? AND runtime_generation = ? AND runtime_session_id = ? FOR UPDATE",
                (row, index) -> {
                    if (!session.getBindingId().equals(row.getString("binding_id"))
                            || session.getRuntimeGeneration() != row.getLong("runtime_generation")
                            || !session.getRuntimeSessionId().equals(row.getString("runtime_session_id"))
                            || !session.getSession().getHarnessSessionId().equals(row.getString("harness_session_id"))
                            || (!"ACQUIRING".equals(row.getString("session_state"))
                                    && !"READY".equals(row.getString("session_state")))) {
                        throw WorkspaceExecutionStore.unavailable();
                    }
                    return row.getString("execution_storage_id");
                },
                session.getBindingId(), session.getRuntimeGeneration(), session.getRuntimeSessionId());
        if (held.size() != 1 || (held.getFirst() != null && !key.equals(held.getFirst()))) {
            throw WorkspaceExecutionStore.unavailable();
        }
        if (!directoryAdmits(key)) {
            throw busy();
        }
        if (key.equals(held.getFirst())) {
            return;
        }
        if (jdbc.update("UPDATE ma_storage_owner SET member_count = member_count + 1 WHERE physical_id = ?"
                + " AND mount_state = 'READY' AND mount_revision = ?",
                ManagedSchemaKeys.identity(key), mountRevision) != 1) {
            throw busy();
        }
        if (jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = ? WHERE binding_id = ?"
                + " AND runtime_generation = ? AND runtime_session_id = ? AND harness_session_id = ?"
                + " AND session_state IN ('ACQUIRING', 'READY') AND execution_storage_id IS NULL",
                ManagedSchemaKeys.identity(key), session.getBindingId(), session.getRuntimeGeneration(), session.getRuntimeSessionId(),
                session.getSession().getHarnessSessionId()) != 1) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    /** H2 has no share-lock syntax, so its tests take the stricter point lock. */
    private String bindingShareLock() {
        return JdbcLockClauses.share(jdbc).trim();
    }

    private boolean directoryAdmits(String key) {
        return !jdbc.queryForList("SELECT physical_id FROM ma_storage_owner WHERE physical_id = ?"
                + " AND mount_state = 'READY' FOR UPDATE", String.class, ManagedSchemaKeys.identity(key)).isEmpty()
                && StorageOwnerMembership.membersAllowed(jdbc, key, LockMode.NONE);
    }

    public void beginRewind(ContextBinding binding, RuntimeSessionRecord session) {
        if (storageGuard != null) {
            storageGuard.requireOwnedRoot(binding.getTenantId(), binding.getStorageId());
        }
        transaction.executeWithoutResult(status -> {
            String key = storageKey(binding);
            if (!isHeld(binding, session) || !directoryAdmits(key)) {
                throw WorkspaceExecutionStore.unavailable();
            }
            if (jdbc.update("UPDATE ma_runtime_session SET is_rewind_pending = TRUE WHERE binding_id = ?"
                    + " AND runtime_generation = ? AND runtime_session_id = ? AND harness_session_id = ?"
                    + " AND execution_storage_id = ? AND session_state = 'READY' AND is_rewind_pending = FALSE",
                    session.getBindingId(), session.getRuntimeGeneration(), session.getRuntimeSessionId(),
                    session.getSession().getHarnessSessionId(), ManagedSchemaKeys.identity(key)) != 1) {
                if (hasPendingRewind(session)) {
                    throw new RuntimeBrokerException(409, "workspace_rewind_recovery_required",
                            "An earlier Workspace rewind has an unconfirmed outcome.", false);
                }
                throw WorkspaceExecutionStore.unavailable();
            }
        });
    }

    public void endRewind(ContextBinding binding, RuntimeSessionRecord session) {
        transaction.executeWithoutResult(status -> {
            String key = storageKey(binding);
            jdbc.update("UPDATE ma_runtime_session SET is_rewind_pending = FALSE WHERE binding_id = ?"
                    + " AND runtime_generation = ? AND runtime_session_id = ? AND harness_session_id = ? AND execution_storage_id = ?"
                    + " AND is_rewind_pending = TRUE",
                    session.getBindingId(), session.getRuntimeGeneration(), session.getRuntimeSessionId(),
                    session.getSession().getHarnessSessionId(), ManagedSchemaKeys.identity(key));
        });
    }

    public boolean hasPendingRewind(RuntimeSessionRecord session) {
        return !jdbc.queryForList("SELECT runtime_session_id FROM ma_runtime_session WHERE binding_id = ?"
                + " AND runtime_generation = ? AND runtime_session_id = ? AND execution_storage_id IS NOT NULL"
                + " AND is_rewind_pending = TRUE", String.class, session.getBindingId(), session.getRuntimeGeneration(),
                session.getRuntimeSessionId()).isEmpty();
    }

    public void assertHeld(ContextBinding binding, RuntimeSessionRecord session) {
        if (storageGuard != null) {
            storageGuard.verify(binding);
        }
        if (!isHeld(binding, session)) {
            throw busy();
        }
        if (hasPendingRewind(session)) {
            throw new RuntimeBrokerException(409, "workspace_rewind_recovery_required",
                    "Workspace rewind is active or has an unconfirmed outcome.", false);
        }
    }

    public boolean isHeld(ContextBinding binding, RuntimeSessionRecord session) {
        WorkspaceStorageKindGuard.requireExecutionAlias(jdbc, binding.getTenantId(), binding.getStorageId());
        String key = storageKey(binding);
        if (!StorageOwnerMembership.membersAllowed(jdbc, key)) {
            return false;
        }
        return !jdbc.queryForList("SELECT runtime_session_id FROM ma_runtime_session WHERE execution_storage_id = ?"
                + " AND binding_id = ? AND runtime_generation = ? AND runtime_session_id = ? AND harness_session_id = ?",
                String.class, ManagedSchemaKeys.identity(key), session.getBindingId(), session.getRuntimeGeneration(),
                session.getRuntimeSessionId(), session.getSession().getHarnessSessionId()).isEmpty();
    }

    public void release(ContextBinding binding, RuntimeSessionRecord session) {
        release(binding, session, true);
    }

    public void releaseMount(ContextBinding binding, RuntimeSessionRecord session) {
        release(binding, session, false);
    }

    @Override
    public void releaseConfined(ContextBinding binding, RuntimeSessionRecord session, RuntimeBindingRecord runtime) {
        transaction.executeWithoutResult(status -> JdbcConfinedWorkspaceRelease.release(jdbc, binding, session, runtime));
    }

    /** Told the storage key whenever execution members refuse physical maintenance. */
    public void onMaintenanceBusy(Consumer<String> listener) {
        maintenanceBusy = listener;
    }

    private void release(ContextBinding binding, RuntimeSessionRecord session, boolean stopped) {
        transaction.executeWithoutResult(status -> {
            WorkspaceStorageKindGuard.requireExecutionAlias(jdbc, binding.getTenantId(), binding.getStorageId());
            String key = storageKey(binding);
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
            releaseMembers(jdbc, key, cleared);
        });
    }

    /**
     * Physical maintenance excludes other maintenance. Child steps and checkout
     * cleanup also exclude execution members; main Session worktree preparation
     * from a frozen commit permits them. W1a fence and registration still need
     * an idle lease. Runtime holder columns stay null and maintenance_id names
     * the owning operation. Its claim generation owns the hold; another
     * generation cannot take it over. A physical step releases
     * only its own generation after returning; claim expiry leaves the
     * original holder in place until its process is reconciled.
     */
    public String holdForMaintenance(ContextBinding binding, String maintenanceId,
            long claimGeneration) {
        WorkspaceStorageKindGuard.requireLocalAlias(jdbc, binding.getTenantId(), binding.getStorageId());
        WorkspaceStorageKindGuard.requireFreshTransaction();
        String holder = StorageOwnerMembership.maintenanceHolderKey(maintenanceId, claimGeneration);
        return transaction.execute(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, binding.getTenantId());
            WorkspaceStorageKindGuard.requireLocalAlias(jdbc, binding.getTenantId(), binding.getStorageId());
            String key = storageKey(binding);
            WorkspaceMigrationAdmission.requireOpen(jdbc, binding.getTenantId(), binding.getStorageId());
            WorkspaceOperations.Kind kind = WorkspaceMaintenanceRecovery.kind(jdbc, binding, maintenanceId);
            List<Long> generations = jdbc.queryForList("SELECT claim_generation FROM ma_operation WHERE operation_ref = ? AND operation_kind = ? AND claim_until > " + ManagedSchemaTime.SQL_NOW + " FOR UPDATE",
                    Long.class, ManagedSchemaKeys.identity(WorkspaceOperations.key(kind, binding.getTenantId(), maintenanceId)), kind.name());
            if (generations.size() != 1 || generations.getFirst() != claimGeneration) {
                throw WorkspaceExecutionStore.unavailable();
            }
            if (storageGuard != null) {
                storageGuard.verifyLocked(binding);
            }
            boolean preparing = Boolean.TRUE.equals(jdbc.execute((ConnectionCallback<Boolean>) connection ->
                    StorageOwnerMembership.isWorktreePreparation(connection, key, maintenanceId, claimGeneration)));
            if (jdbc.update("UPDATE ma_storage_owner SET holder_id = ?,"
                    + " binding_id = NULL, runtime_generation = NULL, runtime_session_id = NULL,"
                    + " maintenance_id = ?, maintenance_generation = ? WHERE physical_id = ? AND storage_kind = 'LOCAL'"
                    + " AND (? OR member_count = 0) AND (holder_id IS NULL OR holder_id = ?)",
                    ManagedSchemaKeys.identity(holder), maintenanceId, claimGeneration, ManagedSchemaKeys.identity(key),
                    preparing, ManagedSchemaKeys.identity(holder)) != 1) {
                maintenanceBusy.accept(key);
                throw busy();
            }
            return WorkspaceMaintenanceRecovery.recordStart(jdbc, binding, maintenanceId, claimGeneration);
        });
    }

    /** Releases a maintenance hold, and only the one this claim took. */
    public void releaseMaintenance(ContextBinding binding, String maintenanceId,
            long claimGeneration, String executionId) {
        transaction.executeWithoutResult(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, binding.getTenantId());
            String key = storageKey(binding);
            if (!WorkspaceMaintenanceRecovery.recordReturned(jdbc, binding, maintenanceId, claimGeneration, executionId)) {
                return;
            }
            int released = jdbc.update("UPDATE ma_storage_owner SET holder_id = NULL,"
                    + " maintenance_id = NULL, maintenance_generation = NULL WHERE physical_id = ? AND storage_kind = 'LOCAL'"
                    + " AND holder_id = ? AND maintenance_id = ? AND maintenance_generation = ?", ManagedSchemaKeys.identity(key),
                    ManagedSchemaKeys.identity(StorageOwnerMembership.maintenanceHolderKey(maintenanceId, claimGeneration)),
                    maintenanceId, claimGeneration);
            if (released != 1) {
                status.setRollbackOnly();
            }
        });
    }

    /** Expired claims cannot prove that the original physical worker stopped. */
    public int releaseStaleMaintenance(long now, long resumableGraceMillis) {
        return 0;
    }

    public boolean hasHolder(RuntimeBindingRecord saved) {
        if (RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(saved.getRequest().getProvisionerKind())) {
            WorkspaceStorageKindGuard.requireFreshTransaction();
            return transaction.execute(status -> jdbc.execute((ConnectionCallback<Boolean>) connection ->
                    JdbcExternalWorkspaceOwnership.hasHolder(connection,
                            JdbcExternalWorkspaceOwnership.lockOwner(connection, saved), saved)));
        }
        return !jdbc.queryForList("SELECT runtime_session_id FROM ma_runtime_session"
                + " WHERE binding_id = ? AND runtime_generation = ? AND execution_storage_id IS NOT NULL LIMIT 1",
                String.class, saved.getBindingId(), saved.getGeneration()).isEmpty();
    }

    public boolean canStopExternalDrained(RuntimeBindingRecord saved, RuntimeBindingRepository repository) {
        if (!WorkspaceExecutionProfile.isExternalWorkspaceRequest(saved.getRequest())
                || saved.getState() != RuntimeBindingRecord.State.DRAINING && saved.getState() != RuntimeBindingRecord.State.LOST
                || !saved.isDrainRequested()
                || saved.getOperationOwner() == null) {
            return false;
        }
        boolean shared = HarnessOwnership.sharesRuntimeSessions(saved.getRequest());
        return external(null, saved, repository,
                saved.getRequest().getScope(), shared ? null : saved.getRequest().getIsolationKey(), false,
                (connection, owner, current) -> {
                if (shared && !JdbcExternalWorkspaceOwnership.storageFenced(connection, current.getRequest())) {
                    return false;
                }
                JdbcExternalWorkspaceOwnership.requireDrainMembers(connection, owner, current);
                return noActiveExecutions(current);
            });
    }

    private boolean noActiveExecutions(RuntimeBindingRecord binding) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE binding_id = ?"
                + " AND runtime_generation = ? AND execution_state NOT IN ('SETTLED', 'ABANDONED')", Long.class,
                binding.getBindingId(), binding.getGeneration()) == 0;
    }

    public boolean canStopDrained(RuntimeBindingRecord saved) {
        if ((saved.getState() != RuntimeBindingRecord.State.DRAINING && saved.getState() != RuntimeBindingRecord.State.LOST)
                || !saved.isDrainRequested() || !saved.getRequest().isManagedContext() || saved.getOperationOwner() == null
                || !Set.of(RuntimeProviderKinds.LOCAL_PROCESS, RuntimeProviderKinds.SSH_PROCESS).contains(saved.getRequest().getProvisionerKind())
                || !(WorkspaceExecutionProfile.admitsIsolationClass(saved.getRequest().getScope().getIsolationClass())
                        || HarnessOwnership.sharesRuntimeSessions(saved.getRequest()))) {
            return false;
        }
        var claims = jdbc.query("SELECT binding_state, is_drain_requested, operation_owner, operation_generation,"
                + " operation_lease_until, tenant_id, storage_id, UNIX_TIMESTAMP() AS db_seconds,"
                + " EXTRACT(MICROSECOND FROM CURRENT_TIMESTAMP(6)) AS db_micros FROM ma_runtime_binding"
                + " WHERE binding_id = ? AND runtime_generation = ?", (row, index) ->
                        saved.getState().name().equals(row.getString("binding_state")) && row.getBoolean("is_drain_requested")
                        && saved.getOperationOwner().equals(row.getString("operation_owner"))
                        && saved.getOperationGeneration() == row.getLong("operation_generation")
                        && ManagedSchemaTime.timestamp(row, "operation_lease_until") != null
                        && ManagedSchemaTime.timestamp(row, "operation_lease_until").toInstant().isAfter(Instant.ofEpochMilli(
                                        row.getLong("db_seconds") * 1000 + row.getLong("db_micros") / 1000))
                        && saved.getRequest().getScope().getTenantId().equals(row.getString("tenant_id"))
                        && saved.getRequest().getStorageId().equals(row.getString("storage_id")),
                saved.getBindingId(), saved.getGeneration());
        if (claims.size() != 1 || !claims.getFirst()
                || jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE binding_id = ?"
                        + " AND runtime_generation = ? AND execution_state NOT IN ('SETTLED', 'ABANDONED')",
                        Long.class, saved.getBindingId(), saved.getGeneration()) != 0) {
            return false;
        }
        String physical = storageKey(jdbc, saved.getRequest().getScope().getTenantId(),
                saved.getRequest().getStorageId(), LockMode.NONE);
        var members = jdbc.query("SELECT execution_storage_id, harness_session_id, tenant_id FROM ma_runtime_session"
                + " WHERE binding_id = ? AND runtime_generation = ? AND execution_storage_id IS NOT NULL", (row, index) ->
                        physical.equals(row.getString("execution_storage_id"))
                                && saved.getRequest().getScope().getTenantId().equals(row.getString("tenant_id"))
                                && (HarnessOwnership.sharesRuntimeSessions(saved.getRequest())
                                        || saved.getRequest().getIsolationKey().equals(row.getString("harness_session_id"))),
                saved.getBindingId(), saved.getGeneration());
        if (members.contains(false)) {
            return false;
        }
        return StorageOwnerMembership.membersAllowed(jdbc, physical, LockMode.NONE);
    }

    public void releaseLost(RuntimeBindingRecord saved) {
        if (RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(saved.getRequest().getProvisionerKind())) {
            // LOST cannot bypass the persisted native receipt and DRAINING lifecycle gate.
            throw unavailable();
        }
        if (!saved.getRequest().isManagedContext() || saved.getState() != RuntimeBindingRecord.State.LOST
                || !saved.hasStoppedWriters() || saved.getOperationOwner() == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        transaction.executeWithoutResult(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, saved.getRequest().getScope().getTenantId());
            String key = hasHolder(saved)
                    ? storageKey(saved.getRequest().getScope().getTenantId(), saved.getRequest().getStorageId()) : null;
            List<Boolean> exact = jdbc.query("SELECT binding_id, runtime_generation, binding_state, tenant_id,"
                    + " workspace_id, storage_id, record_version, operation_owner, operation_generation,"
                    + " operation_lease_until, loss_evidence_json, stop_evidence_json, UNIX_TIMESTAMP() AS db_seconds,"
                    + " EXTRACT(MICROSECOND FROM CURRENT_TIMESTAMP(6)) AS db_micros"
                    + " FROM ma_runtime_binding WHERE binding_id = ? FOR UPDATE", (row, index) ->
                            saved.getBindingId().equals(row.getString("binding_id"))
                            && saved.getGeneration() == row.getLong("runtime_generation")
                            && "LOST".equals(row.getString("binding_state"))
                            && saved.getRequest().getScope().getTenantId().equals(row.getString("tenant_id"))
                            && saved.getRequest().getScope().getWorkspaceId().equals(row.getString("workspace_id"))
                            && saved.getRequest().getStorageId().equals(row.getString("storage_id"))
                            && saved.getVersion() == row.getLong("record_version")
                            && saved.getOperationOwner().equals(row.getString("operation_owner"))
                            && saved.getOperationGeneration() == row.getLong("operation_generation")
                            && ManagedSchemaTime.timestamp(row, "operation_lease_until") != null
                            && ManagedSchemaTime.timestamp(row, "operation_lease_until").toInstant().isAfter(Instant.ofEpochMilli(
                                            row.getLong("db_seconds") * 1000 + row.getLong("db_micros") / 1000))
                            && row.getString("loss_evidence_json") != null && row.getString("stop_evidence_json") != null,
                    saved.getBindingId());
            if (exact.size() != 1 || !exact.getFirst()
                    || jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE binding_id = ?"
                            + " AND runtime_generation = ? AND execution_state NOT IN ('SETTLED', 'ABANDONED')",
                            Long.class, saved.getBindingId(), saved.getGeneration()) != 0) {
                throw WorkspaceExecutionStore.unavailable();
            }
            var memberKeys = jdbc.queryForList("SELECT execution_storage_id FROM ma_runtime_session"
                    + " WHERE binding_id = ? AND runtime_generation = ? AND execution_storage_id IS NOT NULL FOR UPDATE",
                    String.class, saved.getBindingId(), saved.getGeneration());
            if (memberKeys.isEmpty()) {
                return;
            }
            if (key == null || memberKeys.stream().anyMatch(member -> !key.equals(member))) {
                throw WorkspaceExecutionStore.unavailable();
            }
            if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_binding WHERE binding_id = ?"
                    + " AND runtime_generation = ? AND operation_owner = ? AND operation_generation = ?"
                    + " AND operation_lease_until > " + ManagedSchemaTime.SQL_NOW, Long.class, saved.getBindingId(),
                    saved.getGeneration(), saved.getOperationOwner(), saved.getOperationGeneration()) != 1) {
                throw WorkspaceExecutionStore.unavailable();
            }
            int cleared = jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = NULL, is_rewind_pending = FALSE"
                    + " WHERE binding_id = ? AND runtime_generation = ? AND execution_storage_id = ?",
                    saved.getBindingId(), saved.getGeneration(), ManagedSchemaKeys.identity(key));
            releaseMembers(jdbc, key, cleared);
        });
    }

    // Same structural refusal, with the discarded cause kept for the log:
    // without it a failed mount verification reports nothing but the verdict.

    // A probe's momentary I/O failure is not the structural verdict the
    // terminal refusal promises: it retries through the delivery machine,
    // keeping the cause for the log. Structural refusals keep
    // WorkspaceExecutionStore.unavailable().

    // A creation grant or the registry state changes under operator
    // control: refusing a committed decision over it is not the
    // structural verdict of WorkspaceExecutionStore.unavailable(), and the delivery machine must
    // retry so a restored grant still reaches the Harness. Structural
    // refusals keep WorkspaceExecutionStore.unavailable().

    static RuntimeBrokerException busy() {
        return new RuntimeBrokerException(409, "workspace_busy",
                "Workspace is not available for this operation.", true);
    }

    static void releaseMembers(JdbcTemplate jdbc, String storageKey, int count) {
        if (count > 0 && jdbc.update(RELEASE_MEMBERS, count, ManagedSchemaKeys.identity(storageKey), count) != 1) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    public static void releaseMembers(Connection connection, String storageKey, int count)
            throws SQLException {
        if (count <= 0) {
            return;
        }
        try (var statement = connection.prepareStatement(RELEASE_MEMBERS)) {
            statement.setInt(1, count);
            statement.setBytes(2, ManagedSchemaKeys.identity(storageKey));
            statement.setInt(3, count);
            if (statement.executeUpdate() != 1) {
                throw WorkspaceExecutionStore.unavailable();
            }
        }
    }

    private String storageKey(ContextBinding binding) { return storageKey(jdbc, binding); }

    private String storageKey(String tenant, String storage) {
        return storageKey(jdbc, tenant, storage,
                TransactionSynchronizationManager.isActualTransactionActive() ? LockMode.UPDATE : LockMode.NONE);
    }

    static String storageKey(JdbcTemplate jdbc, ContextBinding binding) {
        return storageKey(jdbc, binding.getTenantId(), binding.getStorageId(),
                TransactionSynchronizationManager.isActualTransactionActive() ? LockMode.UPDATE : LockMode.NONE);
    }

    static String storageKey(JdbcTemplate jdbc, String tenant, String storage, LockMode mode) {
        String lock = JdbcLockClauses.clause(jdbc, mode);
        var rows = WorkspaceOperations.rows(jdbc, "SELECT tenant_id, storage_id, storage_kind, registration_state,"
                + " physical_id, fence_operation_id FROM ma_storage WHERE tenant_id = ? AND storage_id = ?" + lock,
                tenant, storage);
        if (rows.isEmpty()) {
            throw WorkspaceExecutionStore.unavailable();
        }
        var row = rows.getFirst();
        if ("SSH_LOCAL".equals(row.get("storage_kind"))) {
            JdbcSshWorkspaceStore.requireOwner(jdbc, tenant, storage, row, lock);
            return (String) row.get("physical_id");
        }
        if (!tenant.equals(row.get("tenant_id")) || !storage.equals(row.get("storage_id"))
                || !Set.of("LOCAL", "UNREGISTERED").contains(row.get("storage_kind"))) {
            throw WorkspaceExecutionStore.unavailable();
        }
        LocalStorageOwners.requireOwner(jdbc, row, lock);
        return (String) row.get("physical_id");
    }

    private static final String RELEASE_MEMBERS = "UPDATE ma_storage_owner SET member_count = member_count - ?"
            + " WHERE physical_id = ? AND member_count >= ?";
}
