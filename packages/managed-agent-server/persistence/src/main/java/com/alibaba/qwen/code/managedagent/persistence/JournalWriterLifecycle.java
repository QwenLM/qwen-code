package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedHarnessReleaseRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.BlockRecoveryRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RecoveryStateReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RenewWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RestoreHead;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WakeStamp;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WriterGrant;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses.LockMode;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;
import java.sql.Timestamp;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;

final class JournalWriterLifecycle {
    private final JournalFencing fencing;
    private final JournalStoreRows storeRows;
    private final JdbcTemplate jdbc;
    private final WriterCredentialPolicy credentials;
    private final JdbcManagedExtensionRecordStore extensionRecords;

    JournalWriterLifecycle(JournalFencing fencing,
            JournalStoreRows storeRows,
            JdbcTemplate jdbc,
            WriterCredentialPolicy credentials, JdbcManagedExtensionRecordStore extensionRecords) {
        this.fencing = fencing;
        this.storeRows = storeRows;
        this.jdbc = jdbc;
        this.credentials = credentials;
        this.extensionRecords = extensionRecords;
    }

    void bindControlSessionStorage(String tenantId, String workspaceId, String sessionId) {
        String storage = WorkspaceMigrationAdmission.sessionStorage(jdbc, tenantId, sessionId, workspaceId);
        if (storage == null) {
            return;
        }
        var rows = jdbc.queryForList("SELECT session_kind, workspace_id, workspace_storage_id FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ? FOR UPDATE", tenantId, sessionId);
        if (rows.size() != 1 || !"CONTROL".equals(rows.getFirst().get("session_kind"))) {
            return;
        }
        var row = rows.getFirst();
        if (row.get("workspace_id") != null && !workspaceId.equals(row.get("workspace_id"))
                || row.get("workspace_storage_id") != null && !storage.equals(row.get("workspace_storage_id"))) {
            throw JournalStoreRows.conflict("managed_session_scope_conflict", "The Managed Session Workspace binding conflicts.");
        }
        jdbc.update(
                "UPDATE ma_session SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", workspace_id = ?, workspace_storage_id = ? WHERE tenant_id ="
                        + " ? AND session_id = ? AND session_kind = 'CONTROL'",
                workspaceId, storage, tenantId, sessionId);
    }

    RestoreHead lockSnapshotWriter(String tenant, String session, String token,
            ManagedNativeJournalSnapshots.PublishRequest request) {
        JournalStoreRows.validateScope(tenant, request.workspaceId(), session);
        fencing.requireCredential(tenant, request.workspaceId(), session, token);
        JournalStoreRows.validateStableId(request.writerId(), "writerId", 128);
        JournalStoreRows.validateStableId(request.snapshotId(), "snapshotId");
        JournalStoreRows.validateCounter(request.writerGeneration(), "writerGeneration", 1);
        JournalStoreRows.validateCounter(request.expectedJournalRevision(), "expectedJournalRevision", 1);
        JournalStoreRows.validateCounter(request.expectedCommittedSequence(), "expectedCommittedSequence", 0);
        JournalStoreRows.validateDigest(request.expectedLastCommitDigest(), "expectedLastCommitDigest", true);
        // No tenant guard: the build transaction holds only this snapshot's own
        // rows when it reaches the Session root, the read lease protects the
        // resources it copies, and root and head serialize the writer checks
        // (design 2026-11-05-managed-snapshot-writer-tenant-guards).
        lockPublicationWriter(tenant, request.workspaceId(), session, request.writerId(), request.writerGeneration(),
                token, false, false);
        fencing.requireOrdinaryAdmission(tenant, session);
        JournalStoreRows.HeadRow locked = storeRows.requireHeadForUpdate(tenant, session);
        RestoreHead head = storeRows.restoreHead(locked);
        if (!"READY".equals(head.recoveryStatus())) {
            throw JournalStoreRows.conflict("managed_session_recovery_blocked", "The Session is blocked from snapshot publication.");
        }
        return head;
    }

    RestoreHead lockRecoveryImageWriter(String tenant, String workspace, String session, String writer,
            long generation, String token) {
        JournalStoreRows.validateScope(tenant, workspace, session);
        fencing.requireCredential(tenant, workspace, session, token);
        JournalStoreRows.validateStableId(writer, "writerId", 128);
        JournalStoreRows.validateCounter(generation, "writerGeneration", 1);
        // No tenant guard: publication holds no row before the Session root
        // and copies no resource, so retention has nothing to protect here.
        lockPublicationWriter(tenant, workspace, session, writer, generation, token, false, false);
        fencing.requireOrdinaryAdmission(tenant, session);
        RestoreHead head = storeRows.restoreHead(storeRows.requireHeadForUpdate(tenant, session));
        if (!"READY".equals(head.recoveryStatus())) {
            throw JournalStoreRows.conflict("managed_session_recovery_blocked",
                    "The Session is blocked from recovery image publication.");
        }
        return head;
    }

    JdbcManagedSessionStore.PublicationWriter lockPublicationWriter(String tenant, String workspace,
            String session, String writer, long generation, String token) {
        return lockPublicationWriter(tenant, workspace, session, writer, generation, token, true, true);
    }

    JdbcManagedSessionStore.PublicationWriter lockPublicationWriter(String tenant, String workspace,
            String session, String writer, long generation, String token, boolean placement,
            boolean publicationGuard) {
        JournalStoreRows.validateScope(tenant, workspace, session);
        fencing.requireCredential(tenant, workspace, session, token);
        // A lane that took the Session root instead of placement must not take
        // placement after it: binding and lifecycle owners lock this root
        // behind placement (design 2026-11-04-managed-publication-placement).
        if (placement) {
            fencing.lockPlacementBounded(tenant);
        }
        // Publication-lane writer: keeps the tenant CAS row before the
        // Session root and before the head row, the order retention reads
        // take (CAS row, root, head) and the same as before #13800 decoupled
        // ordinary traffic. The ordinary apply lane skips the CAS row: it
        // never takes it after the root, so it cannot close a cycle with
        // retention, and the root serializes their writes.
        if (publicationGuard) {
            JournalFencing.lockBounded(() -> ToolPublicationRetentionStore.lockTenant(jdbc, tenant,
                    JournalFencing.GUARD_ACQUIRE_TIMEOUT_SECONDS));
        }
        fencing.requirePlacement(tenant, workspace, session, token, writer, false);
        fencing.lockSessionFirst(tenant, session);
        if (!placement) {
            // Physical maintenance is offline; ordinary publication must not
            // wait for unrelated membership updates.
            fencing.requireSessionStorageOpenForRead(tenant, workspace, session);
        } else {
            fencing.requireSessionStorageOpen(tenant, workspace, session);
        }
        JournalStoreRows.HeadRow head = fencing.requireHeadAfterRootLock(tenant, session);
        storeRows.requireHeadScope(head, tenant, workspace, session);
        Timestamp now = storeRows.databaseNow();
        fencing.requireWriter(head, writer, generation, token, now, true);
        return new JdbcManagedSessionStore.PublicationWriter(JournalStoreRows.epochMillis(now), JournalStoreRows.epochMillis(head.writerLeaseUntil()),
                head.journalRevision(), head.committedSequence(), head.activationEpoch(),
                head.latestCheckpointResourceId(), head.recoveryStatus(), head.activationId(),
                head.activationPhase(), head.activationEventEpoch(), head.activationExpiresAt(),
                head.activationHeadRevision());
    }

    WriterGrant acquireWriter(String tenantId, String sessionId, String writerToken,
            AcquireWriterRequest request, RuntimeLifecycleAuthority authority) {
        WriterGrant grant = acquire(tenantId, sessionId, writerToken, request, authority);
        // A null grant commits and retries, so only a granted writer consumes the claim.
        if (grant != null) {
            JdbcHarnessPlacementStore.consumeClaim(jdbc, tenantId, sessionId);
        }
        return grant;
    }

    private WriterGrant acquire(String tenantId, String sessionId, String writerToken,
            AcquireWriterRequest request, RuntimeLifecycleAuthority authority) {
        JournalStoreRows.validateScope(tenantId, request.workspaceId(), sessionId);
        fencing.requireCredential(tenantId, request.workspaceId(), sessionId,
                writerToken);
        fencing.checkLifecycleWriter(tenantId, sessionId, authority);
        JournalStoreRows.validateStableId(request.writerId(), "writerId", 128);
        validateLeaseMillis(request.leaseMillis());
        // A first acquisition, or one with a lifecycle authority, keeps both
        // tenant guards before the Session root, in the placement-before-
        // publication order and bounded so a held row fails named (#13800):
        // while a Session has no head row, the tenant CAS row is the only
        // ordering point against an in-flight delete/retire. Re-acquiring an
        // established head is ordered by the Session root, the storage rows and
        // the head instead (#20962), except on external storage, whose execution
        // membership locks the owner row before the Session row.
        if (authority != null || !reacquiresWithoutGuards(tenantId, sessionId, request.workspaceId())) {
            JournalFencing.lockBounded(() -> JdbcWorkspaceLifecycleStore.lockPlacement(jdbc, tenantId,
                    JournalFencing.GUARD_ACQUIRE_TIMEOUT_SECONDS));
            JournalFencing.lockBounded(() -> ToolPublicationRetentionStore.lockTenant(jdbc,
                    tenantId, JournalFencing.GUARD_ACQUIRE_TIMEOUT_SECONDS));
        }
        fencing.lockSessionFirst(tenantId, sessionId);
        WorkspaceMigrationAdmission.requireSessionOpenForAdmission(jdbc, tenantId, sessionId, request.workspaceId());
        // The read above pinned the snapshot, and stream and head rows are never
        // deleted, so a key the snapshot shows is not inserted again: a duplicate
        // insert keeps its AUTO_INCREMENT PRIMARY tail locked until commit, which
        // queues other tenants' inserts there and deadlocks a second one (#20962).
        if (jdbc.queryForList("SELECT 1 FROM ma_event_stream WHERE tenant_id = ? AND session_id = ?"
                + " AND stream_kind = 'SESSION' AND stream_id = ''", tenantId, sessionId).isEmpty()) {
            storeRows.ensureSessionRoot(tenantId, sessionId);
        } else {
            ToolPublicationRetentionStore.lockSessionRoot(jdbc, tenantId, sessionId);
        }
        fencing.requirePlacement(tenantId, request.workspaceId(), sessionId, writerToken, request.writerId(), true);
        bindControlSessionStorage(tenantId, request.workspaceId(), sessionId);
        // Materialize the key before any locking read: missing-key RR locks can
        // deadlock independent tenants when both first writers insert a head.
        if (jdbc.queryForList("SELECT 1 FROM ma_session_head WHERE tenant_id = ? AND harness_session_id = ?",
                tenantId, sessionId).isEmpty()) {
            jdbc.update("INSERT IGNORE INTO ma_session_head (tenant_id, harness_session_id, session_id, head_kind, phase, gmt_create, gmt_modified) VALUES (?, ?, ?, 'HARNESS', 'OPEN', " + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                    tenantId, sessionId, sessionId);
        }
        if (authority != null) {
            JdbcWorkspaceLifecycleStore.requireClaim(jdbc, tenantId, sessionId, authority,
                    JdbcWorkspaceLifecycleStore.resourceClaim(jdbc, tenantId, sessionId, authority));
        } else {
            fencing.requireOrdinaryAdmission(tenantId, sessionId);
        }
        ToolPublicationRetentionStore.requireLive(jdbc, tenantId, sessionId);
        List<String> closed = jdbc.query(
                        "SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ? AND"
                                + " (workspace_id IS NOT NULL OR session_kind = 'PUBLIC') FOR UPDATE",
                (row, index) -> row.getString("status"), tenantId, sessionId);
        if (authority == null && !closed.isEmpty() && !"ACTIVE".equals(closed.getFirst())) {
            throw JournalStoreRows.conflict("managed_session_not_writable", "The Session is closing or closed.");
        }
        String tokenHash = JournalFencing.tokenHash(writerToken);
        Timestamp createdAt = storeRows.databaseNow();
        Timestamp initialLeaseUntil = plusMillis(createdAt,
                request.leaseMillis());
        Long bootEpoch = JdbcHarnessBootLeaseStore.acquisitionEpoch(jdbc, request.writerId(), createdAt.getTime());
        List<String> kinds =
                jdbc.queryForList(
                        "SELECT head_kind FROM ma_session_head WHERE tenant_id = ? AND harness_session_id = ?"
                            + " FOR UPDATE",
                        String.class,
                        tenantId,
                        sessionId);
        if (!kinds.isEmpty() && "HARNESS".equals(kinds.getFirst())) {
            jdbc.update(
                    "UPDATE ma_session_head SET head_kind = 'MANAGED_SESSION', workspace_id = ?, has_activity_diagnostics = 0, state = 'ACTIVE', writer_generation = 1, writer_id = ?, writer_lease_until = ?, writer_boot_epoch = ?, lease_token_hash = ?, journal_revision = 0, wake_head_revision = 0, cleanup_head_revision = 0, committed_sequence = 0, activation_epoch = 0, compacted_through_revision = 0, recovery_status = 'READY', gmt_modified = ? WHERE tenant_id = ? AND harness_session_id = ? AND head_kind = 'HARNESS'",
                    request.workspaceId(),
                    request.writerId(),
                    initialLeaseUntil.getTime(),
                    bootEpoch,
                    tokenHash,
                    createdAt.getTime(),
                    tenantId,
                    sessionId);
            return advertise(new WriterGrant(1, JournalStoreRows.epochMillis(initialLeaseUntil), 0, 0, null, 0, false),
                    bootEpoch != null);
        }
        JournalStoreRows.HeadRow head = storeRows.requireHeadForUpdate(tenantId, sessionId);
        storeRows.requireHeadScope(head, tenantId, request.workspaceId(), sessionId);
        if ("DELETING".equals(head.state())
                || "DELETED".equals(head.state())) {
            throw JournalStoreRows.conflict("managed_session_not_writable",
                    "The Managed Session does not accept a writer.");
        }
        if (!"ACTIVE".equals(head.state())
                && !"SEALED".equals(head.state())) {
            throw JournalStoreRows.conflict("managed_session_not_writable",
                    "The Managed Session state is not writable.");
        }
        Timestamp now = storeRows.databaseNow();
        if ("ACTIVE".equals(head.state()) && HeadLiveness.writerLive(head, now)) {
            if (!request.writerId().equals(head.writerId())
                    || !JournalFencing.secureEquals(tokenHash, head.leaseTokenHash())) {
                throw JournalFencing.writerConflict();
            }
            if (!extensionRecords.rebuildActivityBatch(tenantId, request.workspaceId(), sessionId, head.activityDiagnostics(), head.journalRevision(), head.committedSequence(), head.lastCommitDigest(),
                    id -> storeRows.storedResource(tenantId, request.workspaceId(), sessionId, id, null))) {
                return null;
            }
            Timestamp leaseUntil = laterOf(head.writerLeaseUntil(),
                    plusMillis(now, request.leaseMillis()));
            jdbc.update(
                    "UPDATE ma_session_head SET writer_lease_until = ?, writer_boot_epoch = ?, gmt_modified = ? WHERE tenant_id = ? AND harness_session_id = ?",
                    leaseUntil.getTime(),
                    bootEpoch,
                    now.getTime(),
                    tenantId,
                    sessionId);
            return advertise(grant(head, leaseUntil, true), bootEpoch != null);
        }
        long generation = JournalStoreRows.increment(head.writerGeneration(),
                "writer generation");
        if (!extensionRecords.rebuildActivityBatch(tenantId, request.workspaceId(), sessionId, head.activityDiagnostics(), head.journalRevision(), head.committedSequence(), head.lastCommitDigest(),
                id -> storeRows.storedResource(tenantId, request.workspaceId(), sessionId, id, null))) {
            return null;
        }
        Timestamp leaseUntil = plusMillis(now, request.leaseMillis());
        // A new writer may commit, so it voids any seal-time wake stamp. The
        // cap pulls a stamped future due time back to the backstop's claim
        // pace, so a crash after accepting an immediate input is recovered as
        // today; it never lowers a delay a claim just set.
        jdbc.update(
                "UPDATE ma_session_head SET state = 'ACTIVE', writer_generation = ?, writer_id = ?, writer_lease_until = ?, writer_boot_epoch = ?, lease_token_hash = ?, gmt_modified = ?, wake_seal_revision = NULL, wake_seal_background = 0, wake_seal_parked_prompt_id = NULL, wake_seal_parked_until = NULL, wake_seal_parked_approval_revision = NULL, wake_seal_parked_owner = NULL, wake_retry_at = LEAST(wake_retry_at, ?) WHERE tenant_id = ? AND harness_session_id = ?",
                generation,
                request.writerId(),
                leaseUntil.getTime(),
                bootEpoch,
                tokenHash,
                now.getTime(),
                now.getTime() + JdbcWakeRecoveryStore.RETRY_MS,
                tenantId,
                sessionId);
        return advertise(new WriterGrant(generation, JournalStoreRows.epochMillis(leaseUntil),
                head.journalRevision(), head.committedSequence(),
                head.lastCommitDigest(), head.activationEpoch(), false), bootEpoch != null);
    }

    // Head rows are never deleted and only turn from HARNESS into
    // MANAGED_SESSION, so a MANAGED_SESSION head read before any lock stays.
    private boolean reacquiresWithoutGuards(String tenantId, String sessionId, String workspaceId) {
        if (jdbc.queryForList("SELECT 1 FROM ma_session_head WHERE tenant_id = ? AND harness_session_id = ?"
                + " AND head_kind = 'MANAGED_SESSION'", tenantId, sessionId).isEmpty()) {
            return false;
        }
        String storage = WorkspaceMigrationAdmission.sessionStorage(jdbc, tenantId, sessionId, workspaceId);
        return storage == null || jdbc.queryForList("SELECT 1 FROM ma_storage WHERE tenant_id = ? AND storage_id = ?"
                + " AND storage_kind IN ('EXTERNAL', 'EPHEMERAL')", tenantId, storage).isEmpty();
    }

    WriterGrant renewWriter(String tenantId, String sessionId, String writerToken,
            RenewWriterRequest request, RuntimeLifecycleAuthority authority) {
        JournalStoreRows.validateScope(tenantId, request.workspaceId(), sessionId);
        fencing.requireCredential(tenantId, request.workspaceId(), sessionId,
                writerToken);
        fencing.checkLifecycleWriter(tenantId, sessionId, authority);
        JournalStoreRows.validateStableId(request.writerId(), "writerId", 128);
        JournalStoreRows.validateCounter(request.writerGeneration(), "writerGeneration", 1);
        validateLeaseMillis(request.leaseMillis());
        var root = fencing.lockRegisteredRoot(tenantId, sessionId);
        var placement = fencing.requirePlacement(root, tenantId, request.workspaceId(), sessionId, writerToken, request.writerId());
        JournalStoreRows.HeadRow head = fencing.requireHeadUnderRoot(root, tenantId, sessionId);
        storeRows.requireHeadScope(head, tenantId, request.workspaceId(), sessionId);
        Timestamp now = authority == null
                ? fencing.requireNoLifecycleClaimAndNow(tenantId, sessionId)
                : storeRows.databaseNow();
        boolean cleanup = authority != null && JdbcWorkspaceLifecycleStore.resourceClaim(jdbc, tenantId, sessionId, authority);
        // A resident cleanup writer may outlive its lease while the coordinator
        // is down; its token and generation must still own the locked head.
        fencing.requireWriter(head, request.writerId(), request.writerGeneration(),
                writerToken, now, !cleanup);
        Timestamp leaseUntil = laterOf(head.writerLeaseUntil(),
                plusMillis(now, request.leaseMillis()));
        if (cleanup && placement != null) {
            JdbcHarnessPlacementStore.consumeClaim(jdbc, tenantId, sessionId);
        }
        if (request.activation() != null) {
            var activation = request.activation();
            JournalStoreRows.validateStableId(activation.activationId(), "activationId", 128);
            JournalStoreRows.validateCounter(activation.epoch(), "activation epoch", 1);
            JournalStoreRows.validateCounter(activation.renewalSeq(), "activation renewalSeq", 1);
            validateLeaseMillis(activation.leaseDurationMs());
            if (!"READY".equals(head.recoveryStatus()) || !"active".equals(head.activationPhase())
                    || !Objects.equals(head.activationHeadRevision(), head.journalRevision())
                    || !activation.activationId().equals(head.activationId())
                    || !Objects.equals(head.activationEventEpoch(), activation.epoch())) {
                throw JournalStoreRows.conflict("managed_session_activation_conflict", "The activation is no longer current.");
            }
            var row = storeRows.activationLeaseRow(head);
            if (!request.writerId().equals(row.workerId())
                    || activation.renewalSeq() < row.lease().renewalSeq()
                    || activation.renewalSeq() > row.lease().renewalSeq() + 1) {
                throw JournalStoreRows.conflict("managed_session_activation_conflict", "The activation renewal is stale or out of order.");
            }
            long until = row.lease().expiresAt();
            if (activation.renewalSeq() != row.lease().renewalSeq()) {
                until = Math.max(until, plusMillis(now, activation.leaseDurationMs()).getTime());
                jdbc.update("UPDATE ma_session_journal_tx SET activation_lease_until = ?, activation_renewal_seq = ?"
                                + " WHERE tenant_id = ? AND session_id = ? AND journal_revision = ?",
                        until, activation.renewalSeq(), tenantId, sessionId, row.revision());
            }
            // One head write carries both leases. A renewal that repeats the
            // stored sequence rewrites the expiry activationLeaseRow just
            // matched against the locked head.
            jdbc.update("UPDATE ma_session_head SET writer_lease_until = ?, activation_expires_at = ?, gmt_modified = ?"
                            + " WHERE tenant_id = ? AND harness_session_id = ?",
                    leaseUntil.getTime(), until, now.getTime(), tenantId, sessionId);
            var lease = new ManagedSessionStoreModels.ActivationLease(
                    activation.activationId(), activation.epoch(), activation.renewalSeq(), until);
            return advertise(new WriterGrant(head.writerGeneration(), JournalStoreRows.epochMillis(leaseUntil),
                    head.journalRevision(), head.committedSequence(), head.lastCommitDigest(), head.activationEpoch(),
                    false, true, lease), HeadLiveness.bootLease(head, now));
        }
        jdbc.update(
                "UPDATE ma_session_head SET writer_lease_until = ?, gmt_modified = ? WHERE tenant_id = ? AND harness_session_id = ?",
                leaseUntil.getTime(),
                now.getTime(),
                tenantId,
                sessionId);
        return advertise(grant(head, leaseUntil, false), HeadLiveness.bootLease(head, now));
    }

    SealReceipt sealWriter(String tenantId, String sessionId, String writerToken,
            SealWriterRequest request, RuntimeLifecycleAuthority authority) {
        JournalStoreRows.validateScope(tenantId, request.workspaceId(), sessionId);
        fencing.requireCredential(tenantId, request.workspaceId(), sessionId,
                writerToken);
        fencing.checkLifecycleWriter(tenantId, sessionId, authority);
        JournalStoreRows.validateStableId(request.writerId(), "writerId", 128);
        JournalStoreRows.validateCounter(request.writerGeneration(), "writerGeneration", 1);
        fencing.requirePlacement(tenantId, request.workspaceId(), sessionId, writerToken, request.writerId(), false);
        fencing.lockSessionFirst(tenantId, sessionId);
        JournalStoreRows.HeadRow head = fencing.requireHeadAfterRootLock(tenantId, sessionId);
        storeRows.requireHeadScope(head, tenantId, request.workspaceId(), sessionId);
        if (authority == null) {
            fencing.requireNoLifecycleClaim(tenantId, sessionId);
        }
        if ("SEALED".equals(head.state())
                && request.writerGeneration() == head.writerGeneration()
                && request.writerId().equals(head.writerId())
                && JournalFencing.secureEquals(JournalFencing.tokenHash(writerToken),
                        head.leaseTokenHash())) {
            return new SealReceipt(head.writerGeneration(), "SEALED", true);
        }
        Timestamp now = storeRows.databaseNow();
        fencing.requireWriter(head, request.writerId(), request.writerGeneration(),
                writerToken, now, false);
        boolean stagedWake = JdbcRuntimeStageStore.hasWakeWorthyRow(
                jdbc, ManagedSessionStore.sessionScopeKey(tenantId, sessionId));
        WakeStamp wake = request.wake();
        if (wake == null) {
            if (stagedWake) {
                jdbc.update(
                        "UPDATE ma_session_head SET state = 'SEALED', is_wake_pending = TRUE,"
                            + " wake_retry_at = CASE WHEN wake_retry_at IS NULL OR wake_retry_at > ?"
                            + " THEN ? ELSE wake_retry_at END, gmt_modified = ? WHERE tenant_id = ? AND"
                            + " harness_session_id = ?",
                        now.getTime(),
                        now.getTime(),
                        now.getTime(),
                        tenantId,
                        sessionId);
            } else {
                jdbc.update(
                        "UPDATE ma_session_head SET state = 'SEALED', gmt_modified = ? WHERE tenant_id = ? AND"
                            + " harness_session_id = ?",
                        now.getTime(),
                        tenantId,
                        sessionId);
            }
            return new SealReceipt(head.writerGeneration(), "SEALED", false);
        }
        JournalStoreRows.validateCounter(wake.revision(), "wake.revision", 0);
        JournalStoreRows.validateCounter(wake.dueAt(), "wake.dueAt", 0);
        // The stamp certifies the writer's wake projection of exactly this
        // committed prefix; nothing can commit until the next acquisition
        // clears it.
        if (wake.revision() != head.journalRevision()) {
            throw JournalStoreRows.conflict("managed_session_wake_stamp_stale",
                    "The wake stamp does not match the committed journal revision.");
        }
        boolean effectivePending = wake.pending() || stagedWake;
        ManagedSessionStoreModels.ParkedTurn parked = wake.parkedTurn();
        if (parked != null) {
            // A coordinator Turn row is redispatched from its own retry time,
            // so its park never claims a wake; a wake-started Turn has no row,
            // and only the wake claim's due time brings it back. A background
            // hold proves its runs separately, and staged work seals through
            // the staged-wake path below, which makes the park due now.
            boolean wakeOwned = "wake".equals(parked.owner());
            if ((parked.owner() != null && !wakeOwned) || wake.pending() != wakeOwned) {
                throw JournalStoreRows.invalid(
                        "A parked Turn claims a wake exactly when the wake pump owns it.");
            }
            JournalStoreRows.validateStableId(parked.promptId(), "wake.parkedTurn.promptId", 128);
            JournalStoreRows.validateCounter(parked.wakeAt(), "wake.parkedTurn.wakeAt", 0);
            if (parked.approvalRevision() != null) {
                JournalStoreRows.validateCounter(parked.approvalRevision(),
                        "wake.parkedTurn.approvalRevision", 0);
            }
        }
        if (stagedWake) {
            jdbc.update(
                    "UPDATE ma_session_head SET state = 'SEALED', gmt_modified = ?,"
                        + " wake_seal_revision = journal_revision, wake_head_revision = journal_revision,"
                        + " wake_seal_background = ?, is_wake_pending = TRUE,"
                        + " wake_seal_parked_prompt_id = ?, wake_seal_parked_until = ?,"
                        + " wake_seal_parked_approval_revision = ?, wake_seal_parked_owner = ?,"
                        + " wake_retry_at = CASE WHEN wake_retry_at IS NULL OR wake_retry_at > ?"
                        + " THEN ? ELSE wake_retry_at END"
                        + " WHERE tenant_id = ? AND harness_session_id = ?",
                    now.getTime(),
                    wake.backgroundHeld(),
                    parked == null ? null : parked.promptId(),
                    parked == null ? null : Math.min(parked.wakeAt(), now.getTime()),
                    parked == null ? null : parked.approvalRevision(),
                    parked == null ? null : parked.owner(),
                    now.getTime(),
                    now.getTime(),
                    tenantId,
                    sessionId);
        } else {
            List<Object> parameters = new ArrayList<>();
            parameters.add(now.getTime());
            parameters.add(wake.backgroundHeld());
            parameters.add(effectivePending);
            parameters.add(parked == null ? null : parked.promptId());
            parameters.add(parked == null ? null : parked.wakeAt());
            parameters.add(parked == null ? null : parked.approvalRevision());
            parameters.add(parked == null ? null : parked.owner());
            if (effectivePending) {
                parameters.add(wake.dueAt());
            }
            parameters.add(tenantId);
            parameters.add(sessionId);
            jdbc.update(
                    "UPDATE ma_session_head SET state = 'SEALED', gmt_modified = ?, wake_seal_revision = journal_revision,"
                        + " wake_head_revision = journal_revision, wake_seal_background = ?, is_wake_pending = ?,"
                        + " wake_seal_parked_prompt_id = ?, wake_seal_parked_until = ?,"
                        + " wake_seal_parked_approval_revision = ?, wake_seal_parked_owner = ?"
                        + (effectivePending ? ", wake_retry_at = ?" : "")
                        + " WHERE tenant_id = ? AND harness_session_id = ?",
                    parameters.toArray());
        }
        return new SealReceipt(head.writerGeneration(), "SEALED", false);
    }

    void quiesceOwnership(String tenant, String session, String token,
            ManagedSessionStoreModels.QuiesceOwnershipRequest request) {
        JournalStoreRows.validateScope(tenant, request.workspaceId(), session);
        fencing.requireCredential(tenant, request.workspaceId(), session, token);
        credentials.requirePlacement(tenant, request.workspaceId(), session, request.instanceId(), request.bootId(),
                request.placementEpoch(), token);
        fencing.requirePlacement(tenant, request.workspaceId(), session, token, request.writerId(), false);
        JournalStoreRows.HeadRow head = storeRows.requireHeadForUpdate(tenant, session);
        storeRows.requireHeadScope(head, tenant, request.workspaceId(), session);
        fencing.requireWriter(head, request.writerId(), request.writerGeneration(), token, storeRows.databaseNow(), true);
        jdbc.update("UPDATE ma_session SET harness_placement_state = 'QUIESCING' WHERE tenant_id = ? AND session_id = ?", tenant, session);
    }

    JsonNode releaseOwnership(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.ReleaseOwnershipRequest request) {
        JournalStoreRows.validateScope(tenantId, request.workspaceId(), sessionId);
        fencing.requireCredential(tenantId, request.workspaceId(), sessionId, writerToken);
        JournalStoreRows.validateStableId(request.operationId(), "operationId", 128);
        JournalStoreRows.validateStableId(request.writerId(), "writerId", 128);
        JournalStoreRows.validateCounter(request.writerGeneration(), "writerGeneration", 1);
        JournalStoreRows.validateCounter(request.journalRevision(), "journalRevision", 1);
        JournalStoreRows.validateCounter(request.placementEpoch(), "placementEpoch", 1);
        if (request.commitProof() == null || !request.bootId().equals(request.writerId())) {
            throw JournalStoreRows.invalid("Ownership release requires the original boot and committed prefix.");
        }
        JournalStoreRows.validateDigest(request.commitProof().committedPrefixHash(), "committedPrefixHash", false);
        credentials.requirePlacement(tenantId, request.workspaceId(), sessionId,
                request.instanceId(), request.bootId(), request.placementEpoch(), writerToken);
        JournalFencing.lockBounded(() -> JdbcWorkspaceLifecycleStore.lockPlacement(jdbc, tenantId, JournalFencing.GUARD_ACQUIRE_TIMEOUT_SECONDS));
        JournalFencing.lockBounded(() -> ToolPublicationRetentionStore.lockTenant(jdbc, tenantId, JournalFencing.GUARD_ACQUIRE_TIMEOUT_SECONDS));
        ToolPublicationRetentionStore.lockSessionRoot(jdbc, tenantId, sessionId);
        String recordId = JdbcHarnessPlacementStore.releaseId(request.placementEpoch());
        ObjectNode receipt = JournalStoreRows.JSON.createObjectNode();
        receipt.put("format", "qwen-hosted-harness-release/1");
        receipt.put("tenantId", tenantId);
        receipt.put("workspaceId", request.workspaceId());
        receipt.put("sessionId", sessionId);
        receipt.put("operationId", request.operationId());
        receipt.put("instanceId", request.instanceId());
        receipt.put("bootId", request.bootId());
        receipt.put("placementEpoch", request.placementEpoch());
        receipt.put("writerGeneration", request.writerGeneration());
        receipt.put("journalRevision", request.journalRevision());
        receipt.put("committedSequence", request.commitProof().lastCommitSequence());
        receipt.set("commitProof", JournalStoreRows.JSON.valueToTree(request.commitProof()));
        receipt.put("state", "RELEASED");
        // Normalize integer nodes to the representation read back from the stored JSON.
        receipt = (ObjectNode) ManagedExtensionRecordStore.parse(receipt.toString());
        var saved = jdbc.query("SELECT record_resource_id FROM ma_session_record WHERE tenant_id = ? AND session_id = ?"
                + " AND domain = ? AND record_id = ? AND record_kind = 'DOMAIN'",
                (row, index) -> row.getString(1), tenantId, sessionId, JdbcHarnessPlacementStore.RELEASE_DOMAIN, recordId);
        if (!saved.isEmpty()) {
            var resource = storeRows.findResource(tenantId, sessionId, saved.getFirst(), LockMode.NONE);
            if (resource == null) {
                throw JdbcHarnessPlacementStore.blocked("harness_release_receipt_missing");
            }
            storeRows.verifyStoredResource(resource);
            JsonNode original = ManagedExtensionRecordStore.parse(new String(resource.bytes(), StandardCharsets.UTF_8));
            if (!receipt.equals(original)) {
                throw JdbcHarnessPlacementStore.blocked("harness_release_operation_conflict");
            }
            return original;
        }
        var placement = fencing.requirePlacement(tenantId, request.workspaceId(), sessionId, writerToken, request.writerId(), false);
        if (placement == null || !"QUIESCING".equals(placement.state())) {
            throw JdbcHarnessPlacementStore.blocked("harness_placement_not_quiescing");
        }
        fencing.requireNoLifecycleClaim(tenantId, sessionId);
        JournalStoreRows.HeadRow head = storeRows.requireHeadForUpdate(tenantId, sessionId);
        storeRows.requireHeadScope(head, tenantId, request.workspaceId(), sessionId);
        Timestamp now = storeRows.databaseNow();
        boolean sealedRelease = "SEALED".equals(head.state());
        if (sealedRelease) {
            if (request.writerGeneration() != head.writerGeneration()
                    || !request.writerId().equals(head.writerId())
                    || !JournalFencing.secureEquals(JournalFencing.tokenHash(writerToken),
                            head.leaseTokenHash())
                    || !Objects.equals(head.wakeSealRevision(), head.journalRevision())) {
                throw JournalFencing.writerConflict();
            }
        } else {
            fencing.requireWriter(head, request.writerId(), request.writerGeneration(), writerToken, now, true);
        }
        if (head.journalRevision() != request.journalRevision()
                || head.committedSequence() != request.commitProof().lastCommitSequence()
                || !Objects.equals(head.lastCommitDigest(), request.commitProof().committedPrefixHash())
                || !"released".equals(head.activationPhase())
                || !Objects.equals(head.activationHeadRevision(), head.journalRevision())) {
            throw JdbcHarnessPlacementStore.blocked("harness_release_proof_conflict");
        }
        String resourceId = "harness-release:" + request.placementEpoch();
        byte[] bytes;
        try {
            bytes = JournalStoreRows.JSON.writeValueAsBytes(receipt);
        } catch (JsonProcessingException failure) {
            throw new IllegalStateException("Ownership release receipt cannot be encoded.", failure);
        }
        ManagedHarnessReleaseRecords.require(receipt);
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id,"
                + " resource_id, kind, schema_version, byte_length, sha256, storage_kind, inline_bytes, state, gmt_create, last_verified_at)"
                + " VALUES (?, ?, ?, ?, 'managed-hosted_harness_release', 1, ?, ?, 'MYSQL_INLINE', ?, 'REFERENCED', ?, ?)",
                tenantId, request.workspaceId(), sessionId, resourceId,
                bytes.length, JournalStoreRows.sha256(bytes), bytes, now.getTime(), now.getTime());
        jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id,"
                + " domain, record_id, operation_id, revision, record_resource_id, gmt_create, settled_at, first_sequence)"
                + " VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)", tenantId,
                request.workspaceId(), sessionId, JdbcHarnessPlacementStore.RELEASE_DOMAIN, recordId, request.operationId(),
                resourceId, now.getTime(), now.getTime(), head.committedSequence());
        jdbc.update("INSERT INTO ma_resource_ref (owner_kind, owner_ref, owner_revision,"
                + " tenant_id, workspace_id, session_id, resource_id, gmt_create) VALUES ('SESSION_RECORD', ?, 1, ?, ?, ?, ?, ?)",
                ManagedSchemaKeys.identity(ManagedIdentityRefs.ref(ManagedIdentityRefs.OWNER_REF_BYTES,
                        sessionId, JdbcHarnessPlacementStore.RELEASE_DOMAIN, recordId)),
                tenantId, request.workspaceId(), sessionId, resourceId, now.getTime());
        if (!sealedRelease) {
            jdbc.update("UPDATE ma_session_head SET state = 'SEALED', gmt_modified = ? WHERE tenant_id = ? AND"
                    + " harness_session_id = ? AND head_kind = 'MANAGED_SESSION'", now.getTime(),
                    tenantId, sessionId);
        }
        jdbc.update("UPDATE ma_session SET harness_placement_state = 'RELEASED' WHERE tenant_id = ? AND session_id = ?",
                tenantId, sessionId);
        JdbcHarnessRequestStore.expireThroughEpoch(jdbc, tenantId, sessionId, request.placementEpoch());
        return receipt;
    }

    RecoveryStateReceipt blockRecovery(String tenantId,
            String sessionId, String writerToken,
            BlockRecoveryRequest request) {
        JournalStoreRows.validateScope(tenantId, request.workspaceId(), sessionId);
        fencing.requireCredential(tenantId, request.workspaceId(), sessionId,
                writerToken);
        JournalStoreRows.validateStableId(request.writerId(), "writerId", 128);
        JournalStoreRows.validateCounter(request.writerGeneration(), "writerGeneration", 1);
        if (!JournalStoreRows.RECOVERY_STATES.contains(request.recoveryStatus())
                || "READY".equals(request.recoveryStatus())) {
            throw JournalStoreRows.invalid("recoveryStatus must be a blocked state.");
        }
        // The 128-character column width is enforced one layer up by
        // @Size(max = 128) on BlockRecoveryRequest — byte-counting here
        // would reject non-ASCII codes that legitimately fit VARCHAR(128).
        JournalStoreRows.validateText(request.recoveryDetailCode(), "recoveryDetailCode",
                JournalStoreRows.MAX_TEXT_BYTES);
        fencing.requirePlacement(tenantId, request.workspaceId(), sessionId, writerToken, request.writerId(), false);
        fencing.lockSessionFirst(tenantId, sessionId);
        JournalStoreRows.HeadRow head = fencing.requireHeadAfterRootLock(tenantId, sessionId);
        storeRows.requireHeadScope(head, tenantId, request.workspaceId(), sessionId);
        Timestamp now = storeRows.databaseNow();
        fencing.requireWriter(head, request.writerId(), request.writerGeneration(),
                writerToken, now, true);
        if (request.recoveryStatus().equals(head.recoveryStatus())
                && request.recoveryDetailCode()
                        .equals(head.recoveryDetailCode())) {
            return new RecoveryStateReceipt(head.writerGeneration(),
                    head.recoveryStatus(), head.recoveryDetailCode(), true);
        }
        if (!"READY".equals(head.recoveryStatus())) {
            throw JournalStoreRows.conflict(
                    ManagedSessionStoreModels.ERROR_RECOVERY_CONFLICT,
                    "The Managed Session already has a different recovery"
                            + " block.");
        }
        jdbc.update(
                "UPDATE ma_session_head SET recovery_status = ?, recovery_detail_code = ?,"
                    + " gmt_modified = ? WHERE tenant_id = ? AND"
                    + " harness_session_id = ?",
                request.recoveryStatus(),
                request.recoveryDetailCode(),
                now.getTime(),
                tenantId,
                sessionId);
        return new RecoveryStateReceipt(head.writerGeneration(),
                request.recoveryStatus(), request.recoveryDetailCode(),
                false);
    }

    long authenticateEventIngest(String tenantId, String sessionId,
            String writerToken, String workspaceId, String writerId,
            long writerGeneration, boolean sealed) {
        JournalStoreRows.validateScope(tenantId, workspaceId, sessionId);
        fencing.requireCredential(tenantId, workspaceId, sessionId, writerToken);
        JournalStoreRows.validateStableId(writerId, "writerId", 128);
        JournalStoreRows.validateCounter(writerGeneration, "writerGeneration", 1);
        // Every streaming push runs this check. One statement reads a single
        // snapshot, so it needs no transaction and none of its round trips.
        // Either row may be missing, and the refusals keep their order.
        IngestRows rows = jdbc.query("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns("h")
                        + ", " + HeadLiveness.bootLeaseColumn("h") + ", m.harness_instance_id, m.harness_owner_boot_id, m.harness_placement_epoch,"
                        + " m.harness_placement_state, m.retired_at, " + ManagedSchemaTime.SQL_NOW + " AS database_now"
                        + " FROM (SELECT 1 AS present) one"
                        + " LEFT JOIN ma_session m ON m.tenant_id = ? AND m.session_id = ?"
                        + " LEFT JOIN ma_session_head h ON h.tenant_id = ? AND h.harness_session_id = ?"
                        + " AND h.head_kind = 'MANAGED_SESSION'",
                (row, index) -> new IngestRows(
                        new JdbcHarnessPlacementStore.SessionRoot(new JdbcHarnessPlacementStore.Placement(
                                tenantId, sessionId, workspaceId,
                                row.getString("harness_instance_id"), row.getString("harness_owner_boot_id"),
                                row.getLong("harness_placement_epoch"), row.getString("harness_placement_state")),
                                null, null, false, row.getObject("retired_at") != null),
                        row.getString("tenant_id") == null ? null : storeRows.headMapper.mapRow(row, index),
                        ManagedSchemaTime.timestamp(row, "database_now")),
                tenantId, sessionId, tenantId, sessionId).getFirst();
        fencing.requirePlacement(rows.root(), tenantId, workspaceId, sessionId, writerToken, writerId);
        if (rows.root().retired()) {
            throw ToolPublicationRetentionStore.retired();
        }
        JournalStoreRows.HeadRow head = rows.head();
        if (head == null) {
            throw JournalStoreRows.sessionNotFound();
        }
        storeRows.requireHeadScope(head, tenantId, workspaceId, sessionId);
        if (sealed && "SEALED".equals(head.state())) {
            // The clean-sealed release arm's proof: the sealed incarnation
            // itself is the fence, and only a wake-stamped seal qualifies.
            if (writerGeneration != head.writerGeneration()
                    || !writerId.equals(head.writerId())
                    || !JournalFencing.secureEquals(JournalFencing.tokenHash(writerToken),
                            head.leaseTokenHash())
                    || !Objects.equals(head.wakeSealRevision(), head.journalRevision())) {
                throw JournalFencing.writerConflict();
            }
        } else {
            fencing.requireWriter(head, writerId, writerGeneration, writerToken,
                    rows.now(), true);
        }
        return head.committedSequence();
    }

    private record IngestRows(JdbcHarnessPlacementStore.SessionRoot root, JournalStoreRows.HeadRow head,
            Timestamp now) {
    }

    /**
     * Whether a writer still holds the Session's journal under a lease that has not expired by
     * database time. A Harness renews that lease while it holds the Session and seals the writer
     * when it closes the Session.
     */
    boolean hasLiveWriter(String tenantId, String sessionId) {
        List<Long[]> leases =
                jdbc.query(
                        "SELECT writer_lease_until, writer_boot_epoch, " + HeadLiveness.bootLeaseColumn("ma_session_head")
                            + " FROM ma_session_head WHERE tenant_id = ? AND"
                            + " harness_session_id = ? AND state = 'ACTIVE' FOR UPDATE",
                        (result, row) -> new Long[] {result.getObject(1, Long.class), result.getObject(2, Long.class),
                                result.getObject(3, Long.class)},
                        tenantId,
                        sessionId);
        if (leases.isEmpty()) {
            return false;
        }
        Long[] lease = leases.getFirst();
        return HeadLiveness.live(lease[0], lease[1], lease[2], storeRows.databaseNow().getTime());
    }

    WriterGrant grant(JournalStoreRows.HeadRow head, Timestamp leaseUntil,
            boolean replayed) {
        return new WriterGrant(head.writerGeneration(), JournalStoreRows.epochMillis(leaseUntil),
                head.journalRevision(), head.committedSequence(),
                head.lastCommitDigest(), head.activationEpoch(), replayed);
    }

    static Timestamp plusMillis(Timestamp timestamp, long millis) {
        return Timestamp.from(timestamp.toInstant().plusMillis(millis));
    }

    static Timestamp laterOf(Timestamp left, Timestamp right) {
        return left != null && left.after(right) ? left : right;
    }

    private static WriterGrant advertise(WriterGrant grant, boolean bootLease) {
        return bootLease ? grant.withBootLease() : grant;
    }

    static void validateLeaseMillis(Long leaseMillis) {
        if (leaseMillis == null
                || leaseMillis < ManagedSessionStoreModels.MIN_LEASE_MILLIS
                || leaseMillis > ManagedSessionStoreModels.MAX_LEASE_MILLIS) {
            throw JournalStoreRows.invalid("leaseMillis is outside its bound.");
        }
    }
}
