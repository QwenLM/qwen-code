package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceLifecycleStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.dao.DeadlockLoserDataAccessException;
import org.springframework.dao.PessimisticLockingFailureException;
import org.springframework.dao.QueryTimeoutException;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceUtils;
import org.springframework.transaction.support.TransactionCallback;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.util.function.Supplier;
import java.util.regex.Pattern;

final class JournalFencing {
    private final JournalStoreRows storeRows;
    private final JdbcTemplate jdbc;
    private final WriterCredentialPolicy credentials;

    JournalFencing(JournalStoreRows storeRows,
            JdbcTemplate jdbc,
            WriterCredentialPolicy credentials) {
        this.storeRows = storeRows;
        this.jdbc = jdbc;
        this.credentials = credentials;
    }

    // Hot paths touch the tenant-wide guard rows only on admission, and
    // never wait on them past this per-statement bound: a held row degrades
    // to a named, retryable failure instead of out-waiting the caller's own
    // request budget (#13800).
    static final int GUARD_ACQUIRE_TIMEOUT_SECONDS = 5;

    static final Pattern WRITER_TOKEN = Pattern.compile(
            "^[A-Za-z0-9_-]{"
                    + ManagedSessionStoreModels.MIN_WRITER_TOKEN_LENGTH + ","
                    + ManagedSessionStoreModels.MAX_WRITER_TOKEN_LENGTH + "}$");

    void checkLifecycleWriter(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority) {
        // Ordinary traffic fences per Session (head row, drain admission);
        // taking the two tenant-wide rows here would let any long holder of
        // them wedge every Session of the tenant (#13800). No v2 probe may
        // run here: a plain consistent read pins the REPEATABLE READ snapshot
        // before the guard waits below; a row-locking read inverts against
        // the claim order (guards → operation) of a concurrently claiming
        // lifecycle; and borrowing a second pooled connection deadlocks the
        // pool under saturation. The fence
        // that rejects ordinary writes against a v2 Session lives in
        // requireOrdinaryAdmission, where the caller's own guards are already
        // held and the same consistent read layer is established.
        if (authority == null) {
            return;
        }
        lockBounded(() -> JdbcWorkspaceLifecycleStore.lockPlacement(jdbc, tenantId,
                GUARD_ACQUIRE_TIMEOUT_SECONDS));
        lockBounded(() -> ToolPublicationRetentionStore.lockTenant(jdbc, tenantId,
                GUARD_ACQUIRE_TIMEOUT_SECONDS));
        ToolPublicationRetentionStore.lockSessionRoot(jdbc, tenantId, sessionId);
        if (SessionImportRows.hasLiveImportClaim(jdbc, tenantId, sessionId, authority)) {
            return;
        }
        JdbcWorkspaceLifecycleStore.requireClaim(jdbc, tenantId, sessionId, authority, true);
    }

    void requireAcquireAuthority(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority) {
        if (SessionImportRows.hasLiveImportClaim(jdbc, tenantId, sessionId, authority)) {
            return;
        }
        JdbcWorkspaceLifecycleStore.requireClaim(jdbc, tenantId, sessionId, authority,
                JdbcWorkspaceLifecycleStore.resourceClaim(jdbc, tenantId, sessionId, authority));
    }

    boolean isResourceCleanupClaim(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority) {
        if (authority == null || SessionImportRows.hasLiveImportClaim(jdbc, tenantId, sessionId, authority)) {
            return false;
        }
        return JdbcWorkspaceLifecycleStore.resourceClaim(jdbc, tenantId, sessionId, authority);
    }

    static ManagedAgentException guardContended() {
        return new ManagedAgentException(503,
                "tenant_guard_contended",
                "A tenant-wide Managed Session guard could not be acquired"
                        + " within the hot-path bound; retry.");
    }

    /**
     * Runs one sweep candidate in its own transaction. A guard refusal skips that candidate
     * instead of aborting the sweep; any other failure propagates unchanged.
     */
    static <T> T skipContended(
            TransactionTemplate transactions,
            TransactionCallback<T> body) {
        try {
            return transactions.execute(body);
        } catch (ManagedAgentException refusal) {
            if (!"tenant_guard_contended".equals(refusal.getCode())) {
                throw refusal;
            }
            return null;
        }
    }

    static void lockBounded(Runnable lock) {
        lockBoundedResult(() -> {
            lock.run();
            return null;
        });
    }

    static <T> T lockBoundedResult(Supplier<T> lock) {
        try {
            return lock.get();
        } catch (PessimisticLockingFailureException | QueryTimeoutException error) {
            throw guardContended();
        }
    }

    /**
     * The root-side half of {@link #lockBounded}'s mapping. A root wait that
     * closes an InnoDB cycle with a guard-first lane may be rolled back on
     * either side (#13800 R1-1). The root acquisitions name that rollback
     * the way the guard side does; an ordinary wait on the root stays
     * unbounded and keeps its own failure. The default translator reports a
     * deadlock (MySQL/MariaDB 1213, SQLState 40001) as
     * CannotAcquireLockException, the error-code translator as
     * DeadlockLoserDataAccessException, so the victim is recognized by its
     * vendor code.
     */
    static <T> T namedRootDeadlock(Supplier<T> lock) {
        try {
            return lock.get();
        } catch (PessimisticLockingFailureException error) {
            if (error instanceof DeadlockLoserDataAccessException || deadlockVictim(error)) {
                throw guardContended();
            }
            throw error;
        }
    }

    static boolean deadlockVictim(Throwable error) {
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            if (cause instanceof SQLException sql && sql.getErrorCode() == 1213) {
                return true;
            }
        }
        return false;
    }

    /**
     * Normalizes MySQL deadlock victims (1213 / SQLState 40001) to
     * {@link DeadlockLoserDataAccessException} regardless of which Spring JDBC
     * exception translator ran, so callers outside the transaction can retry
     * without depending on {@code java.sql}.
     */
    static <T> T normalizeDeadlock(String message, Supplier<T> action) {
        try {
            return action.get();
        } catch (PessimisticLockingFailureException error) {
            if (error instanceof DeadlockLoserDataAccessException) {
                throw error;
            }
            if (deadlockVictim(error)) {
                throw new DeadlockLoserDataAccessException(message, error);
            }
            throw error;
        }
    }

    void lockPlacementBounded(String tenantId) {
        // Placement is the tenant-wide row migration admission shares; on
        // these per-turn paths it stays bounded with the shared named-failure
        // mapping, so a held row answers tenant_guard_contended instead of
        // out-waiting the caller (#13800).
        lockBounded(() -> JdbcWorkspaceLifecycleStore.lockPlacement(jdbc, tenantId,
                GUARD_ACQUIRE_TIMEOUT_SECONDS));
    }

    // The fence check: locking reads of the storage's alias and directory
    // rows. Every caller takes them after its Session row and before the
    // head row, the order Turn admission, Session commands and journal
    // commits use without the tenant guard; taking them before the Session
    // row would close a cycle with those lanes on the same Session.
    void requireSessionStorageOpen(String tenantId, String workspaceId, String sessionId) {
        WorkspaceMigrationAdmission.requirePhysicalOpenForAdmission(jdbc, tenantId,
                WorkspaceMigrationAdmission.sessionStorage(jdbc, tenantId, sessionId, workspaceId));
    }

    void requireSessionStorageOpenForRead(String tenantId, String workspaceId, String sessionId) {
        WorkspaceMigrationAdmission.requirePhysicalOpenForRead(jdbc, tenantId,
                WorkspaceMigrationAdmission.sessionStorage(jdbc, tenantId, sessionId, workspaceId));
    }

    // Locks the Session root by its unique key (a record lock once the row exists) as
    // the transaction's first statement, ahead of the head row — the order
    // Turn admission, Session commands and journal commits share. Outside a
    // transaction the lock would be released at once, so nothing is taken
    // and requireHeadAfterRootLock keeps its standalone root-then-head read.
    void lockSessionFirst(String tenantId, String sessionId) {
        if (transactional()) {
            ToolPublicationRetentionStore.lockSessionRoot(jdbc, tenantId, sessionId);
        }
    }

    // The first statement of a commit or an ordinary authorization: the same
    // root lock, taken by a read that also returns the placement, storage and
    // retirement the caller checks. acquireWriter registers the root, so the
    // upsert runs only when no writer has done so yet.
    JdbcHarnessPlacementStore.SessionRoot lockRegisteredRoot(String tenantId, String sessionId) {
        if (!transactional()) {
            return JdbcHarnessPlacementStore.lockRoot(jdbc, tenantId, sessionId);
        }
        var root = namedRootDeadlock(() -> JdbcHarnessPlacementStore.lockRoot(jdbc, tenantId, sessionId));
        if (root != null && root.registered()) {
            return root;
        }
        ToolPublicationRetentionStore.lockSessionRoot(jdbc, tenantId, sessionId);
        return JdbcHarnessPlacementStore.lockRoot(jdbc, tenantId, sessionId);
    }

    static boolean isTransactional(JdbcTemplate jdbc) {
        Boolean transactional = jdbc.execute((ConnectionCallback<Boolean>) connection -> {
            var target = DataSourceUtils.getTargetConnection(connection);
            return !target.getAutoCommit() && DataSourceUtils
                    .isConnectionTransactional(target, jdbc.getDataSource());
        });
        return Boolean.TRUE.equals(transactional);
    }

    boolean transactional() {
        return isTransactional(jdbc);
    }

    // An ordinary write against a v2-claimed Session must fail with the
    // claim's name, and the read that names it must never walk the three
    // cliffs the earlier probes hit: no plain consistent read ahead of the
    // guard waits in the calling path (it pins the snapshot before the retry
    // learns its winner), no row lock ahead of the claim order (guards →
    // operation), and no second pooled connection while this transaction
    // holds its own (the pool self-deadlocks at saturation).
    // Every call site invokes this only after its own guard or head row has
    // been taken, so the consistent read layer the flow required is already
    // established and the classification costs one lock-free session-scoped
    // range scan on the caller's own connection.
    void requireNoLifecycleClaim(String tenantId, String sessionId) {
        if (!jdbc.queryForList("SELECT operation_id FROM ma_operation WHERE scope_kind = 'SESSION' AND scope_id = ?"
                + " AND operation_kind IN ('CLOSE', 'ARCHIVE', 'DELETE') AND tenant_id = ? AND session_id = ?"
                + " AND lifecycle_protocol_version = 2", ManagedSchemaKeys.identity(sessionId), tenantId, sessionId).isEmpty()) {
            throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_claim_fenced");
        }
    }

    Timestamp requireNoLifecycleClaimAndNow(String tenantId, String sessionId) {
        record ClaimAndNow(boolean claimed, Timestamp now) {
        }
        ClaimAndNow result = jdbc.query(
                "SELECT CASE WHEN EXISTS (SELECT 1 FROM ma_operation WHERE scope_kind = 'SESSION' AND scope_id = ?"
                        + " AND operation_kind IN ('CLOSE', 'ARCHIVE', 'DELETE') AND tenant_id = ? AND session_id = ?"
                        + " AND lifecycle_protocol_version = 2) THEN 1 ELSE 0 END AS has_v2_claim, "
                        + ManagedSchemaTime.SQL_NOW + " AS database_now",
                (row, index) -> new ClaimAndNow(
                        row.getInt("has_v2_claim") == 1,
                        ManagedSchemaTime.timestamp(row, "database_now")),
                ManagedSchemaKeys.identity(sessionId), tenantId, sessionId).getFirst();
        if (result.claimed()) {
            throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_claim_fenced");
        }
        if (result.now() == null) {
            throw new IllegalStateException("Database time is unavailable");
        }
        return result.now();
    }

    void requireOrdinaryAdmission(String tenantId, String sessionId) {
        requireNoLifecycleClaim(tenantId, sessionId);
        if (lifecycleFenced(tenantId, sessionId)) {
            throw JournalStoreRows.conflict(
                    "managed_session_lifecycle_active", "Ordinary execution admission is closed.");
        }
    }

    boolean lifecycleFenced(String tenantId, String sessionId) {
        return !jdbc.queryForList(
                        "SELECT phase FROM ma_session_head WHERE phase <> 'OPEN' AND"
                            + " tenant_id = ? AND harness_session_id = ?"
                            + " FOR UPDATE",
                        tenantId,
                        sessionId)
                .isEmpty();
    }

    // A bound credential is checked before any state lookup so a foreign
    // token never learns whether a Session exists.
    void requireCredential(String tenantId, String workspaceId,
            String sessionId, String writerToken) {
        credentials.require(tenantId, workspaceId, sessionId, writerToken);
    }

    JdbcHarnessPlacementStore.Placement requirePlacement(String tenant, String workspace,
            String session, String token, String writer, boolean newWork) {
        return JdbcHarnessPlacementStore.requireCurrent(jdbc, credentials, tenant, workspace, session, token, writer, newWork);
    }

    JdbcHarnessPlacementStore.Placement requirePlacement(JdbcHarnessPlacementStore.SessionRoot root, String tenant,
            String workspace, String session, String token, String writer) {
        return JdbcHarnessPlacementStore.requireCurrent(root == null ? null : root.placement(), credentials,
                tenant, workspace, session, token, writer, false);
    }

    void requireWriter(JournalStoreRows.HeadRow head, String writerId,
            long writerGeneration, String writerToken, Timestamp now,
            boolean requireUnexpired) {
        boolean owner = "ACTIVE".equals(head.state())
                && writerGeneration == head.writerGeneration()
                && writerId.equals(head.writerId())
                && secureEquals(tokenHash(writerToken), head.leaseTokenHash());
        if (!owner || requireUnexpired && !HeadLiveness.writerLive(head, now)) {
            throw owner ? refusal(head, now) : writerConflict();
        }
    }

    void requireReadGrant(JournalStoreRows.HeadRow head, String writerToken) {
        ToolPublicationRetentionStore.requireLive(jdbc, head.tenantId(), head.sessionId());
        Timestamp now = storeRows.databaseNow();
        boolean owner = "ACTIVE".equals(head.state())
                && secureEquals(tokenHash(writerToken), head.leaseTokenHash());
        if (!owner || !HeadLiveness.writerLive(head, now)) {
            throw owner ? refusal(head, now) : writerConflict();
        }
    }

    /** A writer that still owns its head and stored lease but lost its boot is told to re-acquire. */
    private static ManagedAgentException refusal(JournalStoreRows.HeadRow head, Timestamp now) {
        return HeadLiveness.bootLapsed(head, now) ? writerBootLapsed() : writerConflict();
    }

    JournalStoreRows.HeadRow requireHeadAfterRootLock(String tenantId, String sessionId) {
        // lockSessionFirst retains the root lock only on this DataSource's
        // transaction connection; a standalone caller takes the root here,
        // ahead of the head row.
        return transactional()
                ? storeRows.requireHeadWithRootLocked(tenantId, sessionId)
                : storeRows.requireHeadForUpdate(tenantId, sessionId);
    }

    JournalStoreRows.HeadRow requireHeadUnderRoot(JdbcHarnessPlacementStore.SessionRoot root,
            String tenantId, String sessionId) {
        return !transactional() ? storeRows.requireHeadForUpdate(tenantId, sessionId)
                : verifyHeadUnderRoot(root, storeRows.lockHead(tenantId, sessionId));
    }

    JournalStoreRows.HeadRow requireHeadUnderRoot(JdbcHarnessPlacementStore.SessionRoot root,
            JournalStoreRows.HeadRow head, String tenantId, String sessionId) {
        return !transactional() ? storeRows.requireHeadForUpdate(tenantId, sessionId)
                : verifyHeadUnderRoot(root, head);
    }

    private static JournalStoreRows.HeadRow verifyHeadUnderRoot(JdbcHarnessPlacementStore.SessionRoot root,
            JournalStoreRows.HeadRow head) {
        if (root.retired()) {
            throw ToolPublicationRetentionStore.retired();
        }
        if (head == null || !"MANAGED_SESSION".equals(head.headKind())) {
            throw JournalStoreRows.sessionNotFound();
        }
        return head;
    }

    static String tokenHash(String writerToken) {
        if (writerToken == null
                || !WRITER_TOKEN.matcher(writerToken).matches()) {
            throw new ManagedAgentException(400,
                    "invalid_writer_token",
                    ManagedSessionStoreModels.WRITER_TOKEN_HEADER
                            + " must contain 32-512 Base64URL characters.");
        }
        return JournalStoreRows.sha256(writerToken.getBytes(StandardCharsets.UTF_8));
    }

    static boolean secureEquals(String left, String right) {
        return left != null && right != null && MessageDigest.isEqual(
                left.getBytes(StandardCharsets.US_ASCII),
                right.getBytes(StandardCharsets.US_ASCII));
    }

    static ManagedAgentException writerConflict() {
        return JournalStoreRows.conflict(ManagedSessionStoreModels.ERROR_WRITER_CONFLICT,
                "The Managed Session writer grant is stale or unavailable.");
    }

    static ManagedAgentException writerBootLapsed() {
        return JournalStoreRows.conflict(ManagedSessionStoreModels.ERROR_WRITER_BOOT_LAPSED,
                "The writer's boot lease has lapsed; acquire the writer again.");
    }
}
