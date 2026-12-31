package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.lang.Nullable;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.concurrent.TimeUnit;

/** Reclaims released public projection bodies, including those of still-live Sessions. */
@Component
public class ManagedProjectionResourceCollector {
    private static final Logger LOG = LoggerFactory.getLogger(ManagedProjectionResourceCollector.class);
    private static final int BATCH = 32;
    private static final int EXTERNAL_DELETE_LIMIT = 8;
    private static final long EXTERNAL_DELETE_BUDGET_NANOS = TimeUnit.SECONDS.toNanos(2);
    private static final String KINDS = "X'6d616e616765642d6d6573736167652d7061727473',"
            + "X'6d616e616765642d696d706f727465642d746f6f6c2d64657461696c73',"
            + "X'6d616e616765642d736964652d71756572792d696e707574',"
            + "X'6d616e616765642d736964652d71756572792d6368756e6b'";
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;
    private final ToolPublicationObjectStore objects;

    public ManagedProjectionResourceCollector(
            JdbcTemplate jdbc, PlatformTransactionManager manager) {
        this(jdbc, manager, (ToolPublicationObjectStore) null);
    }

    ManagedProjectionResourceCollector(JdbcTemplate jdbc, PlatformTransactionManager manager,
            @Nullable ToolPublicationObjectStore objects) {
        this.jdbc = jdbc;
        this.transactions = new TransactionTemplate(manager);
        this.transactions.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        this.objects = objects;
    }

    @Autowired
    public ManagedProjectionResourceCollector(
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            ObjectProvider<ToolPublicationObjectStore> objects) {
        this(jdbc, manager, objects == null ? null : objects.getIfAvailable());
    }

    @Scheduled(scheduler = "managedAgentScheduler", initialDelay = 5000, fixedDelay = 5000)
    public void tick() {
        try {
            runOnce();
        } catch (RuntimeException error) {
            LOG.warn("Projection resource collection will retry", error);
        }
    }

    static String deletionIntentRef(String tenant, String session, String resourceId) {
        return ManagedIdentityRefs.ref(ManagedIdentityRefs.OPERATION_REF_BYTES,
                "projection-gc", ManagedSchemaKeys.key(tenant, session, resourceId));
    }

    static void release(JdbcTemplate jdbc, String tenant, String session, String kind, String owner) {
        // Readers can still hold this body's old read view; collection waits for their leases.
        jdbc.update(
                "UPDATE ma_resource SET retention_until = " + ManagedSchemaTime.SQL_NOW + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND kind IN ("
                        + KINDS
                        + ") AND state = 'REFERENCED' AND publication_id IS NULL AND resource_id"
                        + " IN (SELECT f.resource_id FROM ma_resource_ref f WHERE"
                        + " f.tenant_id = ? AND f.session_id = ? AND f.owner_kind = ? AND f.owner_ref = ?)",
                tenant,
                session,
                tenant,
                session,
                kind,
                ManagedSchemaKeys.identity(owner));
    }

    public boolean runOnce() {
        boolean changed = false;
        int externalDeletes = 0;
        long externalStartedNanos = 0L;
        var candidates = jdbc.queryForList(
                "SELECT resource_id, tenant_id, session_id, storage_kind FROM ma_resource WHERE retention_until <= "
                        + ManagedSchemaTime.SQL_NOW
                        + " ORDER BY retention_until, tenant_id, session_id, resource_id LIMIT "
                        + BATCH);
        for (var candidate : candidates) {
            if ("OSS_OBJECT".equals(candidate.get("storage_kind"))
                    && (externalDeletes >= EXTERNAL_DELETE_LIMIT
                            || (externalDeletes > 0
                                    && System.nanoTime() - externalStartedNanos >= EXTERNAL_DELETE_BUDGET_NANOS))) {
                continue;
            }
            String tenant = (String) candidate.get("tenant_id");
            String session = (String) candidate.get("session_id");
            String resourceId = (String) candidate.get("resource_id");
            CollectionStep step = JdbcManagedSessionStore.skipContended(transactions,
                    status -> prepare(tenant, session, resourceId));
            if (step == null) {
                continue;
            }
            if (step.inlineCollected()) {
                changed = true;
            } else if (step.objectKey() != null) {
                if (externalDeletes == 0) {
                    externalStartedNanos = System.nanoTime();
                }
                externalDeletes++;
                // Delete OSS bytes outside any database transaction or open connection.
                objects.deleteIfPresent(step.objectKey());
                changed |= Boolean.TRUE.equals(JdbcManagedSessionStore.skipContended(transactions,
                        status -> completeExternal(tenant, session, resourceId, step.intentRef())));
            }
        }
        return changed;
    }

    private CollectionStep prepare(String tenant, String session, String resourceId) {
        ToolPublicationRetentionStore.lockSessionHeadWithoutGuard(jdbc, tenant, session);
        var rows = jdbc.query(
                "SELECT storage_kind, object_key, deletion_operation_ref FROM ma_resource"
                        + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ? AND kind IN ("
                        + KINDS + ") AND retention_until <= " + ManagedSchemaTime.SQL_NOW
                        + " AND state = 'REFERENCED' AND storage_kind IN ('MYSQL_INLINE', 'OSS_OBJECT')"
                        + " AND publication_id IS NULL AND object_version_id IS NULL"
                        + " AND encryption_key_id IS NULL FOR UPDATE",
                (row, index) -> new LockedCandidate(
                        row.getString("storage_kind"),
                        ManagedSchemaRows.identity(row, "object_key"),
                        ManagedSchemaRows.identity(row, "deletion_operation_ref")),
                tenant, session, resourceId);
        if (rows.isEmpty()) {
            return CollectionStep.NONE;
        }
        LockedCandidate candidate = rows.getFirst();
        if ("MYSQL_INLINE".equals(candidate.storageKind())) {
            if (candidate.objectKey() != null || candidate.deletionOperationRef() != null) {
                return CollectionStep.NONE;
            }
            if (hasReferences(tenant, session, resourceId)) {
                clearRetention(tenant, session, resourceId);
                return CollectionStep.NONE;
            }
            if (isProtected(tenant, session)) {
                deferRetention(tenant, session, resourceId);
                return CollectionStep.NONE;
            }
            // SQL inline deletion and its non-referenceable tombstone commit atomically; no external
            // I/O.
            boolean collected = jdbc.update(
                    "UPDATE ma_resource SET inline_bytes = NULL, state = 'COLLECTED',"
                            + " retention_until = NULL WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                    tenant, session, resourceId) == 1;
            return collected ? CollectionStep.INLINE : CollectionStep.NONE;
        }
        if (candidate.objectKey() == null) {
            return CollectionStep.NONE;
        }
        String intent = deletionIntentRef(tenant, session, resourceId);
        if (candidate.deletionOperationRef() != null) {
            if (!intent.equals(candidate.deletionOperationRef())) {
                return CollectionStep.NONE;
            }
            if (hasReferences(tenant, session, resourceId)) {
                clearRetention(tenant, session, resourceId);
                return CollectionStep.NONE;
            }
            if (isProtected(tenant, session) || objects == null) {
                deferRetention(tenant, session, resourceId);
                return CollectionStep.NONE;
            }
            deferRetention(tenant, session, resourceId);
            return CollectionStep.external(candidate.objectKey(), intent);
        }
        if (hasReferences(tenant, session, resourceId)) {
            clearRetention(tenant, session, resourceId);
            return CollectionStep.NONE;
        }
        if (isProtected(tenant, session) || objects == null) {
            deferRetention(tenant, session, resourceId);
            return CollectionStep.NONE;
        }
        int stamped = jdbc.update(
                "UPDATE ma_resource SET deletion_operation_ref = ?, retention_until = ("
                        + ManagedSchemaTime.SQL_NOW + " + 60000) WHERE tenant_id = ? AND session_id = ?"
                        + " AND resource_id = ? AND storage_kind = 'OSS_OBJECT' AND state = 'REFERENCED'"
                        + " AND deletion_operation_ref IS NULL",
                ManagedSchemaKeys.identity(intent), tenant, session, resourceId);
        return stamped == 1 ? CollectionStep.external(candidate.objectKey(), intent) : CollectionStep.NONE;
    }

    private boolean completeExternal(String tenant, String session, String resourceId, String intent) {
        ToolPublicationRetentionStore.lockSessionHeadWithoutGuard(jdbc, tenant, session);
        return jdbc.update(
                "UPDATE ma_resource SET state = 'COLLECTED', retention_until = NULL"
                        + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?"
                        + " AND storage_kind = 'OSS_OBJECT' AND state = 'REFERENCED'"
                        + " AND deletion_operation_ref = ?",
                tenant, session, resourceId, ManagedSchemaKeys.identity(intent)) == 1;
    }

    private boolean hasReferences(String tenant, String session, String resourceId) {
        return !jdbc.queryForList(
                "SELECT resource_id FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ?"
                        + " AND resource_id = ? LIMIT 1 FOR UPDATE",
                tenant, session, resourceId).isEmpty();
    }

    private void clearRetention(String tenant, String session, String resourceId) {
        // Whichever owner still references it will mark it again when that reference is released.
        jdbc.update(
                "UPDATE ma_resource SET retention_until = NULL WHERE tenant_id = ? AND session_id = ?"
                        + " AND resource_id = ?",
                tenant, session, resourceId);
    }

    private void deferRetention(String tenant, String session, String resourceId) {
        jdbc.update(
                "UPDATE ma_resource SET retention_until = (" + ManagedSchemaTime.SQL_NOW + " + 60000)"
                        + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                tenant, session, resourceId);
    }

    private boolean isProtected(String tenant, String session) {
        long now = ToolPublicationRetentionStore.now(jdbc);
        boolean protectedBody = !jdbc.queryForList(
                "SELECT tenant_id FROM ma_session_head WHERE tenant_id = ? AND"
                        + " harness_session_id = ? AND session_id = ? AND"
                        + " head_kind = 'MANAGED_SESSION' AND recovery_status <> 'READY'",
                tenant, session, session).isEmpty();
        protectedBody |= !jdbc.queryForList(
                "SELECT session_id FROM ma_session WHERE tenant_id = ? AND"
                        + " session_id = ? AND is_recovery_protected = TRUE",
                tenant, session).isEmpty();
        protectedBody |= !jdbc.queryForList(
                "SELECT lease_id FROM ma_read_lease WHERE tenant_id = ? AND"
                        + " session_id = ? AND expires_at > ? LIMIT 1",
                tenant, session, now).isEmpty();
        protectedBody |= !jdbc.queryForList(
                "SELECT w.operation_ref FROM ma_operation_work w JOIN ma_operation"
                        + " o ON o.operation_ref = w.operation_ref WHERE w.tenant_id ="
                        + " ? AND w.session_id = ? AND w.work_kind = 'SESSION' AND"
                        + " o.operation_kind = 'WORKSPACE_RECOVERY' AND o.state IN"
                        + " ('CAPTURING', 'VERIFYING') LIMIT 1 FOR UPDATE",
                tenant, session).isEmpty();
        return protectedBody;
    }

    private record LockedCandidate(String storageKind, String objectKey, String deletionOperationRef) {}

    private record CollectionStep(boolean inlineCollected, String objectKey, String intentRef) {
        static final CollectionStep NONE = new CollectionStep(false, null, null);
        static final CollectionStep INLINE = new CollectionStep(true, null, null);

        static CollectionStep external(String objectKey, String intentRef) {
            return new CollectionStep(false, objectKey, intentRef);
        }
    }
}
