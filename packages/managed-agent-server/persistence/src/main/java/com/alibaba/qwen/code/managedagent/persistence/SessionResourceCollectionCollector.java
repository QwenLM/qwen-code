package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.persistence.SessionOssResourceCollection.ExternalResource;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.OperationKind;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.LongSupplier;

/**
 * Collects unreferenced immutable SQL resources and deliverable objects of permanently retired
 * Sessions; every deletion checks claim, blocker, and in-flight recovery guards under lock before
 * removing uncopied bytes or metadata rows.
 */
public final class SessionResourceCollectionCollector {
    private static final Logger LOG = LoggerFactory.getLogger(SessionResourceCollectionCollector.class);
    private static final long CLAIM_MILLIS = 60_000;
    private static final long LEDGER_SCAN_NANOS = Duration.ofMinutes(1).toNanos();
    private static final int SCAN_ROWS = 32;
    private static final long PROTECTED_RECHECK_MILLIS = Duration.ofHours(24).toMillis();
    private static final int PAGE_ROWS = 100;
    private static final long PAGE_BYTES = 32L * 1024 * 1024;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;
    private final ManagedProjectionResourceCollector projections;
    private final ManagedAgentSettings properties;
    private final LongSupplier clock;
    private final boolean mysqlOnly;
    private final ToolPublicationObjectStore objects;
    private final String owner = UUID.randomUUID().toString();
    private final ReentrantLock runLock = new ReentrantLock();
    private long lastLedgerScanNanos;
    private long ledgerScanId;
    private long ledgerScanRoundEnd;

    public SessionResourceCollectionCollector(JdbcTemplate jdbc, PlatformTransactionManager manager,
            ManagedAgentSettings properties) {
        this(jdbc, manager, properties, System::nanoTime, false, null);
    }

    public SessionResourceCollectionCollector(JdbcTemplate jdbc, PlatformTransactionManager manager,
            ManagedAgentSettings properties, ToolPublicationObjectStore objects) {
        this(jdbc, manager, properties, System::nanoTime, false, objects);
    }

    SessionResourceCollectionCollector(JdbcTemplate jdbc, PlatformTransactionManager manager,
            ManagedAgentSettings properties, LongSupplier clock) {
        this(jdbc, manager, properties, clock, false, null);
    }

    public static SessionResourceCollectionCollector mysqlOnly(JdbcTemplate jdbc,
            PlatformTransactionManager manager, ManagedAgentSettings properties) {
        return new SessionResourceCollectionCollector(jdbc, manager, properties, System::nanoTime, true, null);
    }

    private SessionResourceCollectionCollector(JdbcTemplate jdbc, PlatformTransactionManager manager,
            ManagedAgentSettings properties, LongSupplier clock, boolean mysqlOnly,
            ToolPublicationObjectStore objects) {
        Duration grace = properties.getToolPublication().getDeletionGrace();
        if (grace == null || grace.isNegative()) {
            throw new IllegalStateException("Tool output deletion grace must be nonnegative");
        }
        this.jdbc = jdbc;
        this.transactions = new TransactionTemplate(manager);
        this.projections = new ManagedProjectionResourceCollector(jdbc, manager, objects);
        // The page-time recovery re-check fences a registration through InnoDB gap locks, which
        // exist
        // only under REPEATABLE READ; pin it rather than inherit the server default.
        this.transactions.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        this.properties = properties;
        this.clock = clock;
        this.mysqlOnly = mysqlOnly;
        this.objects = objects;
    }

    @Scheduled(fixedDelay = 1000, scheduler = "managedToolOutputScheduler")
    public void tick() {
        try {
            runOnce();
        } catch (RuntimeException error) {
            LOG.warn("Stream capture collection will retry owner={}", owner, error);
        }
    }

    public boolean runOnce() {
        runLock.lock();
        try {
            if (!mysqlOnly && !properties.getToolPublication().isGcEnabled()) {
                return false;
            }
            boolean projectionChanged = projections.runOnce();
            // Bounded reconciliation pages run at a coarse cadence; claim-time re-evaluation is authoritative.
            // The cadence reads a monotonic clock: a wall-clock step back (NTP, VM resume) would
            // otherwise keep the difference negative and silently stall ledger creation for the step.
            long scanNow = clock.getAsLong();
            if (scanNow - lastLedgerScanNanos >= LEDGER_SCAN_NANOS) {
                lastLedgerScanNanos = scanNow;
                ensureLedgers();
            }
            Claim claim = claim();
            if (claim == null) {
                return projectionChanged;
            }
            return collect(claim) || projectionChanged;
        } finally {
            runLock.unlock();
        }
    }

    public void wake(String tenant, String session) {
        runLock.lock();
        try {
            // An unsolicited or stale message must not create a Session or tenant guard during lock acquisition.
            String key = operationKey(tenant, session);
            boolean pending = !jdbc.query("SELECT operation_ref FROM ma_operation"
                            + " WHERE operation_ref = ? AND operation_kind = 'SESSION_RESOURCE_GC'"
                            + " AND tenant_id = ? AND session_id = ? AND state <> 'SUCCEEDED'",
                    (row, index) -> row.getString(1), key, tenant, session).isEmpty();
            if (pending) {
                Claim claim = claim(tenant, session);
                if (claim != null) {
                    collect(claim);
                }
            }
        } finally {
            runLock.unlock();
        }
    }

    // Package-private so a test can interleave a recovery registration in the claim→page gap.
    boolean collect(Claim claim) {
        try {
            PageOutcome outcome = transactions.execute(status -> page(claim));
            if (outcome == null || !outcome.confirmed()) {
                defer(claim);
                return false;
            }
            if (!outcome.deliverableObjects().isEmpty()) {
                for (DeliverableObject item : outcome.deliverableObjects()) {
                    boolean canContinue = Boolean.TRUE.equals(transactions.execute(
                            status -> deleteDeliverableObject(claim, item)));
                    if (!canContinue) {
                        defer(claim);
                        return false;
                    }
                }
            }
            if (!outcome.externalResources().isEmpty()) {
                return deleteExternalResources(claim, outcome);
            }
            return true;
        } catch (RuntimeException error) {
            try {
                defer(claim);
            } catch (RuntimeException later) {
                error.addSuppressed(later);
            }
            throw error;
        }
    }

    private static final ObjectMapper JSON = new ObjectMapper();

    private static String operationId(String session) {
        return "session-resources-" + session;
    }

    private static String operationKey(String tenant, String session) {
        return ManagedIdentityRefs.operationRef(OperationKind.SESSION_RESOURCE_GC.name(), tenant,
                "SESSION", session, session, operationId(session));
    }

    private static JsonNode progress(Map<String, Object> row) {
        Object value = row.get("result_json");
        return value == null ? JSON.createObjectNode() : JdbcManagedToolResultStore.parse((String) value);
    }

    private void ensureLedgers() {
        if (ledgerScanId == 0) {
            Long roundEnd = jdbc.queryForObject("SELECT MAX(id) FROM ma_session", Long.class);
            ledgerScanRoundEnd = roundEnd == null ? 0 : roundEnd;
        }
        long current = ToolPublicationRetentionStore.now(jdbc);
        long due = current - properties.getToolPublication().getDeletionGrace().toMillis();
        // Keep every source id in the page so existing ledgers and live Sessions also advance it.
        // Pin the source index in MySQL so the limit bounds the scan as well as the result.
        var page = jdbc.query(
                "SELECT s.*, CASE WHEN s.retired_at <= ? AND NOT EXISTS"
                    + " (SELECT 1 FROM ma_operation o WHERE o.operation_kind = 'SESSION_RESOURCE_GC'"
                    + " AND o.tenant_id = s.tenant_id AND o.session_id = s.session_id"
                    + " LIMIT 1) THEN 1 ELSE 0 END AS needs_ledger FROM"
                    + " (SELECT id, tenant_id, session_id, retired_at"
                    + " FROM ma_session /*! FORCE INDEX (PRIMARY) */"
                    + " WHERE id > ? AND id <= ? ORDER BY id LIMIT " + SCAN_ROWS + ") s ORDER BY s.id",
                (row, index) -> ManagedSchemaRows.read(row), due, ledgerScanId, ledgerScanRoundEnd);
        for (var row : page) {
            if (!ToolPublicationRetentionStore.flag(row, "needs_ledger")) {
                continue;
            }
            transactions.executeWithoutResult(status -> {
                String tenant = (String) row.get("tenant_id");
                String session = (String) row.get("session_id");
                ToolPublicationRetentionStore.lockSessionHeadWithoutGuard(jdbc, tenant, session);
                enqueue(jdbc, tenant, session, current);
            });
        }
        long lastId = page.isEmpty() ? 0 : ToolPublicationRetentionStore.number(page.getLast(), "id");
        ledgerScanId = page.size() < SCAN_ROWS || lastId >= ledgerScanRoundEnd ? 0 : lastId;
    }

    // Caller owns the transaction and Session locks, including on retirement replay.
    static void enqueue(JdbcTemplate jdbc, String tenant, String session, long current) {
        String request = JSON.createObjectNode().put("version", 1).put("sessionId", session).toString();
        jdbc.update(
                "INSERT IGNORE INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind, tenant_id, session_id, target_kind, target_id, request_digest, request_json, phase, state, gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, ?, 'SESSION_RESOURCE_GC', ?, ?, 'SESSION', ?, ?, ?, 'COLLECTING', 'PENDING', ?, ?)",
                operationKey(tenant, session), session, operationId(session), tenant, session, session,
                ManagedSchemaKeys.key(request), request, current, current);
    }

    static void enqueueCollections(JdbcTemplate jdbc, String tenant, String session, long time) {
        enqueue(jdbc, tenant, session, time);
        var captures = jdbc.query(
                "SELECT scope_ref, publication_id, tenant_id, workspace_id, session_id"
                    + " FROM ma_output_capture WHERE tenant_id = ? AND session_id = ?"
                    + " AND retention_state = 'RETIRING' ORDER BY publication_id",
                (row, index) -> ManagedSchemaRows.read(row), tenant, session);
        ToolPublicationCollector.enqueue(jdbc, captures, time);
    }

    Claim claim() {
        long time = ToolPublicationRetentionStore.now(jdbc);
        var candidates = jdbc.query(
                "SELECT tenant_id, session_id FROM ma_operation WHERE operation_kind = 'SESSION_RESOURCE_GC'"
                        + " AND state <> 'SUCCEEDED' AND available_at >= 0 AND available_at <= ?"
                        + " AND (claim_owner = ? OR claim_until IS NULL OR claim_until <= ?)"
                        + " ORDER BY available_at, operation_ref LIMIT 32",
                (row, index) -> ManagedSchemaRows.read(row), time, owner, time);
        for (var candidate : candidates) {
            Claim claim = claim((String) candidate.get("tenant_id"), (String) candidate.get("session_id"));
            if (claim != null) {
                return claim;
            }
        }
        return null;
    }

    Claim claim(String tenant, String session) {
        String key = operationKey(tenant, session);
        return JdbcManagedSessionStore.skipContended(transactions, status -> {
            var head = ToolPublicationRetentionStore.lockSessionHeadWithoutGuard(jdbc, tenant, session);
            var rows = jdbc.query(
                    "SELECT " + ManagedSchemaProjection.OPERATION.columns() + ", claim_until AS claim_until_epoch"
                            + " FROM ma_operation WHERE operation_ref = ? AND operation_kind = 'SESSION_RESOURCE_GC'"
                            + " AND tenant_id = ? AND session_id = ? FOR UPDATE",
                    (result, index) -> ManagedSchemaRows.read(result), key, tenant, session);
            if (rows.isEmpty()) {
                return null;
            }
            var row = rows.getFirst();
            long now = ToolPublicationRetentionStore.now(jdbc);
            long available = ToolPublicationRetentionStore.number(row, "available_at");
            if ("SUCCEEDED".equals(row.get("state")) || available < 0 || available > now) {
                return null;
            }
            Number until = (Number) row.get("claim_until_epoch");
            if (row.get("claim_owner") != null && !owner.equals(row.get("claim_owner"))
                    && until != null && until.longValue() > now) {
                return null;
            }
            String blocker = blocker(tenant, session, now, head);
            if (blocker != null) {
                long next = nextCheck(tenant, session, now, blocker);
                if (!blocker.equals(row.get("failure_code"))) {
                    LOG.info("Session resource collection held tenant={} session={} blocker={}", tenant, session, blocker);
                }
                jdbc.update("UPDATE ma_operation SET failure_code = ?, available_at = ?, gmt_modified = ? WHERE operation_ref = ?",
                        blocker, next, now, key);
                return null;
            }
            long generation = ToolPublicationRetentionStore.number(row, "claim_generation") + 1;
            jdbc.update("UPDATE ma_operation SET claim_generation = ?, claim_owner = ?, claim_until = ?,"
                            + " failure_code = NULL, state = 'LEASED', gmt_modified = ? WHERE operation_ref = ?",
                    generation, owner, now + CLAIM_MILLIS, now, key);
            return new Claim(session, tenant, session, generation, progress(row).path("cursor").asText(""));
        });
    }

    private long nextCheck(String tenant, String session, long now, String blocker) {
        return switch (blocker) {
            case "recovery_protected", "external_storage_present" -> now + PROTECTED_RECHECK_MILLIS;
            case "grace_period" -> Math.addExact(jdbc.queryForObject(
                    "SELECT retired_at FROM ma_session WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, session),
                    properties.getToolPublication().getDeletionGrace().toMillis());
            case "reader_active" -> Math.min(now + CLAIM_MILLIS,
                    ToolPublicationRetentionStore.earliestReadLeaseExpiry(jdbc, tenant, session));
            default -> now + CLAIM_MILLIS;
        };
    }

    private String blocker(String tenant, String session, long now, Map<String, Object> head) {
        return blocker(tenant, session, now, head, false);
    }

    private String blocker(String tenant, String session, long now, Map<String, Object> head, boolean lockRecovery) {
        var roots =
                jdbc.query(
                        "SELECT retired_at, is_recovery_protected FROM ma_session WHERE tenant_id = ?"
                                + " AND session_id = ? AND retired_at IS NOT NULL",
                        (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                        tenant,
                        session);
        if (roots.isEmpty()) {
            return "session_not_retired";
        }
        if (ToolPublicationRetentionStore.flag(roots.getFirst(), "is_recovery_protected")) {
            return "recovery_protected";
        }
        if (ToolPublicationRetentionStore.number(roots.getFirst(), "retired_at")
                > now - properties.getToolPublication().getDeletionGrace().toMillis()) {
            return "grace_period";
        }
        // A missing head is a closed writer: publishing requires one, and retirement fences
        // creation.
        if (head != null && !"DELETED".equals(head.get("state"))) {
            return "session_head_live";
        }
        if (mysqlOnly && hasExternalStorage(tenant, session)) {
            return "external_storage_present";
        }
        if (!mysqlOnly && objects == null && hasDeliverableObjects(tenant, session)) {
            return "deliverable_object_store_unavailable";
        }
        if (!mysqlOnly && objects == null
                && SessionOssResourceCollection.hasExternalResourceObjects(jdbc, tenant, session)) {
            return "session_resource_object_store_unavailable";
        }
        long leases =
                jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_read_lease"
                                + " WHERE tenant_id = ? AND session_id = ? AND expires_at > ?",
                        Long.class,
                        tenant,
                        session,
                        now);
        if (leases > 0) {
            return "reader_active";
        }
        if (!jdbc.query(
                        "SELECT operation_ref FROM ma_operation WHERE tenant_id = ? AND session_id = ? AND"
                                + " operation_kind = 'OBJECT_PUT' AND state <> 'RETURNED' LIMIT 1",
                (row, index) -> row.getString(1), tenant, session).isEmpty()) {
            return "put_unresolved";
        }
        // The relay's classifications are all terminal (its discovery page and claim exclude
        // them): an `unknown` walk is never rewritten, so holding for it would hold forever. A
        // close still owed rides its own CHILD_SESSION_CLOSE row and reads no parent resource.
        if (!jdbc.query(
                        "SELECT operation_ref FROM ma_operation WHERE tenant_id = ? AND session_id = ? AND"
                            + " operation_kind = 'CHILD_SESSION_START' AND state NOT IN ('done',"
                            + " 'orphaned', 'unknown') LIMIT 1",
                (row, index) -> row.getString(1), tenant, session).isEmpty()) {
            return "child_start_unresolved";
        }
        // A recovery capture or verification reads a retired Session's bytes through
        // WorkspaceRecoveryReader without a read lease, so only a live operation state can
        // observe that reader; the session rows are never deleted and cannot key the check.
        return recoveryInFlight(tenant, session, lockRecovery) ? "recovery_active" : null;
    }

    private boolean hasExternalStorage(String tenant, String session) {
        return Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT EXISTS (SELECT 1 FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                        + " AND (storage_kind <> 'MYSQL_INLINE' OR object_key IS NOT NULL"
                        + " OR object_version_id IS NOT NULL OR encryption_key_id IS NOT NULL"
                        + " OR capture_object_key IS NOT NULL OR publication_id IS NOT NULL))"
                        + " OR EXISTS (SELECT 1 FROM ma_output_capture WHERE tenant_id = ? AND session_id = ?)"
                        + " OR EXISTS (SELECT 1 FROM ma_journal_pack WHERE tenant_id = ? AND session_id = ?)"
                        + " OR EXISTS (SELECT 1 FROM ma_session_deliverable WHERE tenant_id = ?"
                        + " AND session_id = ? AND object_key IS NOT NULL)",
                Boolean.class, tenant, session, tenant, session, tenant, session, tenant, session));
    }

    private boolean hasDeliverableObjects(String tenant, String session) {
        return Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT EXISTS (SELECT 1 FROM ma_session_deliverable WHERE tenant_id = ?"
                        + " AND session_id = ? AND object_key IS NOT NULL)",
                Boolean.class, tenant, session));
    }

    private boolean recoveryInFlight(String tenant, String session, boolean locking) {
        return !jdbc.query(
                        "SELECT w.operation_ref FROM ma_operation_work w JOIN ma_operation o ON"
                            + " o.operation_ref = w.operation_ref WHERE w.tenant_id = ? AND"
                            + " w.session_id = ? AND w.work_kind = 'SESSION' AND o.operation_kind ="
                            + " 'WORKSPACE_RECOVERY' AND o.state IN ('CAPTURING', 'VERIFYING')"
                            + " LIMIT 1" + (locking ? JdbcLockClauses.share(jdbc) : ""),
                (row, index) -> row.getString(1), tenant, session).isEmpty();
    }

    private PageOutcome page(Claim claim) {
        // Session locks precede the ledger row lock, matching claim()'s order.
        var head = ToolPublicationRetentionStore.lockSessionHeadWithoutGuard(
                jdbc, claim.tenant(), claim.session());
        var row =
                jdbc.query(
                                "SELECT " + ManagedSchemaProjection.OPERATION.columns() + ", claim_until AS claim_until_epoch FROM ma_operation WHERE operation_ref = ? AND operation_kind = 'SESSION_RESOURCE_GC' FOR UPDATE",
                                (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                                operationKey(claim.tenant(), claim.scope()))
                        .getFirst();
        long now = ToolPublicationRetentionStore.now(jdbc);
        if ("SUCCEEDED".equals(row.get("state"))
                || !owner.equals(row.get("claim_owner"))
                || ToolPublicationRetentionStore.number(row, "claim_generation")
                        != claim.generation()
                || (row.get("claim_until") == null
                        || ((Number) row.get("claim_until_epoch")).longValue() <= now)
                || !claim.cursor().equals(progress(row).path("cursor").asText(""))) {
            return PageOutcome.rejected();
        }
        // blocker() ran in claim()'s already-committed transaction; a recovery registered in the
        // claim→page gap is invisible to a plain re-read under REPEATABLE READ, so re-check with a
        // locking read before dropping bytes that have no other copy.
        if (blocker(claim.tenant(), claim.session(), now, head, true) != null) {
            return PageOutcome.rejected();
        }
        if (ManagedSessionRetirementStore.deleteOwnerBatch(jdbc, claim.tenant(), claim.session(), PAGE_ROWS)
                || deleteArtifactBatch(claim.tenant(), claim.session())
                || deleteDeliverableTurnBatch(claim.tenant(), claim.session())) {
            jdbc.update(
                    "UPDATE ma_operation SET phase = 'RELEASING_OWNERS', claim_until = ?, gmt_modified = ? WHERE operation_ref = ? AND claim_generation = ?",
                    now + CLAIM_MILLIS, now, operationKey(claim.tenant(), claim.scope()), claim.generation());
            return PageOutcome.confirmedOnly();
        }
        DeliverableBatch deliverables = prepareDeliverableBatch(claim.tenant(), claim.session());
        if (deliverables.missingObjectStore()) {
            return PageOutcome.rejected();
        }
        if (deliverables.worked()) {
            jdbc.update(
                    "UPDATE ma_operation SET phase = 'RELEASING_OWNERS', claim_until = ?, gmt_modified = ? WHERE operation_ref = ? AND claim_generation = ?",
                    now + CLAIM_MILLIS, now, operationKey(claim.tenant(), claim.scope()), claim.generation());
            return PageOutcome.withDeliverableObjects(deliverables.objects());
        }
        String opKey = operationKey(claim.tenant(), claim.scope());
        var batch = SessionOssResourceCollection.selectPage(
                jdbc, claim.tenant(), claim.session(), claim.cursor(), opKey, PAGE_ROWS, PAGE_BYTES);
        if (!batch.externalResources().isEmpty() && objects == null) {
            return PageOutcome.rejected();
        }
        long freed = SessionOssResourceCollection.collectInline(
                jdbc, claim.tenant(), claim.session(), batch.inlineIds());
        long total = Math.addExact(progress(row).path("collectedBytes").asLong(), freed);
        if (!batch.externalResources().isEmpty()) {
            SessionOssResourceCollection.stampExternalDeletionIntent(
                    jdbc, claim.tenant(), claim.session(), opKey, batch.externalResources());
            String intermediate = JSON.createObjectNode().put("version", 1)
                    .put("cursor", claim.cursor()).put("collectedBytes", total).toString();
            jdbc.update(
                    "UPDATE ma_operation SET result_json = ?, claim_until = ?, gmt_modified = ?"
                            + " WHERE operation_ref = ? AND claim_generation = ?",
                    intermediate, now + CLAIM_MILLIS, now, opKey, claim.generation());
            return PageOutcome.withExternalResources(batch.externalResources(), batch.cursor(), batch.more());
        }
        settlePage(claim, opKey, batch.cursor(), total, batch.more(), now);
        return PageOutcome.confirmedOnly();
    }

    private void settlePage(Claim claim, String opKey, String cursor, long total, boolean more, long now) {
        String result = JSON.createObjectNode().put("version", 1).put("cursor", cursor)
                .put("collectedBytes", total).toString();
        if (more) {
            jdbc.update(
                    "UPDATE ma_operation SET result_json = ?, claim_until = ?, gmt_modified = ? WHERE operation_ref = ? AND claim_generation = ?",
                    result, now + CLAIM_MILLIS, now, opKey, claim.generation());
        } else if (ManagedSessionRetirementStore.hasJournalPacks(jdbc, claim.tenant(), claim.session())) {
            jdbc.update("UPDATE ma_operation SET result_json = ?, state = 'PENDING', phase = 'WAITING_JOURNAL_PACKS',"
                            + " claim_owner = NULL, claim_until = NULL, available_at = ?, failure_code = NULL, gmt_modified = ?"
                            + " WHERE operation_ref = ? AND claim_generation = ?",
                    result, now + CLAIM_MILLIS, now, opKey, claim.generation());
        } else {
            jdbc.update(
                    "UPDATE ma_operation SET result_json = ?, state = 'SUCCEEDED', completed_at = ?, claim_owner = NULL, claim_until = NULL, available_at = "
                            + ManagedSchemaTime.NEVER_DUE_MILLIS
                            + ", failure_code = NULL, gmt_modified = ? WHERE operation_ref = ? AND claim_generation = ?",
                    result, now, now, opKey, claim.generation());
            ManagedSessionRetirementStore.markCollectionCompleted(jdbc, claim.tenant(), claim.session(), opKey);
            jdbc.update(
                    "DELETE FROM ma_read_lease WHERE tenant_id = ? AND session_id = ? AND"
                            + " expires_at <= ?",
                    claim.tenant(), claim.session(), now);
            LOG.info("Stream capture collection completed scope={} bytes={}", claim.scope(), total);
        }
    }

    private boolean deleteExternalResources(Claim claim, PageOutcome outcome) {
        for (ExternalResource item : outcome.externalResources()) {
            if (!renewClaim(claim)) {
                defer(claim);
                return false;
            }
            // Delete OSS bytes outside any database transaction; durable deletion_operation_ref
            // intent was committed under session and recovery locks in page().
            objects.deleteIfPresent(item.objectKey());
        }
        boolean settled = Boolean.TRUE.equals(transactions.execute(
                status -> confirmExternalResources(claim, outcome)));
        if (!settled) {
            defer(claim);
        }
        return settled;
    }

    private boolean renewClaim(Claim claim) {
        return Boolean.TRUE.equals(transactions.execute(status -> {
            long now = ToolPublicationRetentionStore.now(jdbc);
            return jdbc.update(
                    "UPDATE ma_operation SET claim_until = ?, gmt_modified = ?"
                            + " WHERE operation_ref = ? AND operation_kind = 'SESSION_RESOURCE_GC'"
                            + " AND state = 'LEASED' AND claim_owner = ? AND claim_generation = ?"
                            + " AND claim_until > ?",
                    now + CLAIM_MILLIS, now, operationKey(claim.tenant(), claim.scope()),
                    owner, claim.generation(), now) == 1;
        }));
    }

    private Boolean confirmExternalResources(Claim claim, PageOutcome outcome) {
        String opKey = operationKey(claim.tenant(), claim.scope());
        var head = ToolPublicationRetentionStore.lockSessionHeadWithoutGuard(
                jdbc, claim.tenant(), claim.session());
        var rows = jdbc.query(
                "SELECT " + ManagedSchemaProjection.OPERATION.columns()
                        + ", claim_until AS claim_until_epoch FROM ma_operation"
                        + " WHERE operation_ref = ? AND operation_kind = 'SESSION_RESOURCE_GC' FOR UPDATE",
                (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow), opKey);
        if (rows.isEmpty()) {
            return false;
        }
        var row = rows.getFirst();
        long now = ToolPublicationRetentionStore.now(jdbc);
        if ("SUCCEEDED".equals(row.get("state"))
                || !owner.equals(row.get("claim_owner"))
                || ToolPublicationRetentionStore.number(row, "claim_generation") != claim.generation()
                || row.get("claim_until") == null
                || ((Number) row.get("claim_until_epoch")).longValue() <= now
                || !claim.cursor().equals(progress(row).path("cursor").asText(""))) {
            return false;
        }
        long freed = SessionOssResourceCollection.markExternalCollected(
                jdbc, claim.tenant(), claim.session(), opKey, outcome.externalResources());
        long total = Math.addExact(progress(row).path("collectedBytes").asLong(), freed);
        if (!outcome.more()
                && !ManagedSessionRetirementStore.hasJournalPacks(jdbc, claim.tenant(), claim.session())
                && blocker(claim.tenant(), claim.session(), now, head, true) != null) {
            String advanced = JSON.createObjectNode().put("version", 1)
                    .put("cursor", outcome.nextCursor()).put("collectedBytes", total).toString();
            jdbc.update(
                    "UPDATE ma_operation SET result_json = ?, gmt_modified = ?"
                            + " WHERE operation_ref = ? AND claim_generation = ?",
                    advanced, now, opKey, claim.generation());
            return false;
        }
        settlePage(claim, opKey, outcome.nextCursor(), total, outcome.more(), now);
        return true;
    }

    private boolean deleteDeliverableTurnBatch(String tenant, String session) {
        List<Long> ids = jdbc.queryForList(
                "SELECT id FROM ma_session_deliverable_turn"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " ORDER BY deliverable_id, turn_id LIMIT ?",
                Long.class, tenant, session, PAGE_ROWS);
        if (ids.isEmpty()) {
            return false;
        }
        String placeholders = String.join(", ", Collections.nCopies(ids.size(), "?"));
        List<Object> args = new ArrayList<>(ids.size() + 2);
        args.add(tenant);
        args.add(session);
        args.addAll(ids);
        jdbc.update(
                "DELETE FROM ma_session_deliverable_turn WHERE tenant_id = ?"
                        + " AND session_id = ? AND id IN (" + placeholders + ")",
                args.toArray());
        return true;
    }

    private DeliverableBatch prepareDeliverableBatch(String tenant, String session) {
        var rows = jdbc.query(
                "SELECT deliverable_id, object_key FROM ma_session_deliverable"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " ORDER BY deliverable_id LIMIT ?",
                (row, index) -> new DeliverableObject(row.getString(1), row.getString(2)),
                tenant, session, PAGE_ROWS);
        if (rows.isEmpty()) {
            return new DeliverableBatch(false, false, List.of());
        }
        var inlineIds = new ArrayList<String>();
        var withObjects = new ArrayList<DeliverableObject>();
        for (DeliverableObject item : rows) {
            if (item.objectKey() == null) {
                inlineIds.add(item.deliverableId());
            } else {
                withObjects.add(item);
            }
        }
        if (!inlineIds.isEmpty()) {
            String placeholders = String.join(", ", Collections.nCopies(inlineIds.size(), "?"));
            List<Object> args = new ArrayList<>(inlineIds.size() + 2);
            args.add(tenant);
            args.add(session);
            args.addAll(inlineIds);
            jdbc.update(
                    "DELETE FROM ma_session_deliverable WHERE tenant_id = ?"
                            + " AND session_id = ? AND deliverable_id IN (" + placeholders + ")"
                            + " AND object_key IS NULL",
                    args.toArray());
        }
        if (!withObjects.isEmpty() && objects == null) {
            return new DeliverableBatch(true, true, List.of());
        }
        return new DeliverableBatch(!inlineIds.isEmpty() || !withObjects.isEmpty(),
                false, List.copyOf(withObjects));
    }

    private Boolean deleteDeliverableObject(Claim claim, DeliverableObject item) {
        var head = ToolPublicationRetentionStore.lockSessionHeadWithoutGuard(
                jdbc, claim.tenant(), claim.session());
        var rows = jdbc.query(
                "SELECT " + ManagedSchemaProjection.OPERATION.columns()
                        + ", claim_until AS claim_until_epoch FROM ma_operation"
                        + " WHERE operation_ref = ? AND operation_kind = 'SESSION_RESOURCE_GC' FOR UPDATE",
                (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                operationKey(claim.tenant(), claim.scope()));
        if (rows.isEmpty()) {
            return false;
        }
        var row = rows.getFirst();
        long now = ToolPublicationRetentionStore.now(jdbc);
        if ("SUCCEEDED".equals(row.get("state"))
                || !owner.equals(row.get("claim_owner"))
                || ToolPublicationRetentionStore.number(row, "claim_generation")
                        != claim.generation()
                || (row.get("claim_until") == null
                        || ((Number) row.get("claim_until_epoch")).longValue() <= now)
                || blocker(claim.tenant(), claim.session(), now, head, true) != null) {
            return false;
        }
        List<String> present = jdbc.queryForList(
                "SELECT object_key FROM ma_session_deliverable WHERE tenant_id = ?"
                        + " AND session_id = ? AND deliverable_id = ? AND object_key = ? FOR UPDATE",
                String.class, claim.tenant(), claim.session(),
                item.deliverableId(), item.objectKey());
        if (!present.isEmpty()) {
            // Delete uncopied object bytes while holding the session head, GC operation, and
            // deliverable row locks so a concurrent WORKSPACE_RECOVERY cannot start capturing
            // this deliverable before its metadata row is removed in the same transaction.
            // If this fails transiently, the transaction rolls back and the row stays intact.
            objects.deleteIfPresent(item.objectKey());
            jdbc.update(
                    "DELETE FROM ma_session_deliverable WHERE tenant_id = ?"
                            + " AND session_id = ? AND deliverable_id = ? AND object_key = ?",
                    claim.tenant(), claim.session(), item.deliverableId(), item.objectKey());
        }
        jdbc.update(
                "UPDATE ma_operation SET claim_until = ?, gmt_modified = ?"
                        + " WHERE operation_ref = ? AND claim_generation = ?",
                now + CLAIM_MILLIS, now, operationKey(claim.tenant(), claim.scope()),
                claim.generation());
        return true;
    }

    private boolean deleteArtifactBatch(String tenant, String session) {
        String scope = JdbcManagedToolResultStore.scope(tenant, session);
        var artifacts = jdbc.query("SELECT artifact_id FROM ma_artifact WHERE scope_ref = ?"
                        + " ORDER BY creation_sequence, artifact_id LIMIT ?",
                (row, index) -> row.getString(1), scope, PAGE_ROWS);
        for (String artifact : artifacts) {
            jdbc.update(
                    "DELETE FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ? AND owner_kind ="
                            + " 'ARTIFACT' AND owner_ref = ?",
                    tenant,
                    session,
                    ManagedIdentityRefs.ref(ManagedIdentityRefs.OWNER_REF_BYTES, tenant, session, artifact));
            jdbc.update(
                    "DELETE FROM ma_artifact WHERE scope_ref = ? AND artifact_id = ?",
                    scope,
                    artifact);
        }
        return !artifacts.isEmpty();
    }

    private void defer(Claim claim) {
        transactions.executeWithoutResult(
                status -> jdbc.update(
                        "UPDATE ma_operation SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", claim_owner = NULL, claim_until = NULL,"
                            + " available_at = ?, failure_code = 'collection_retry', state ="
                            + " 'PENDING' WHERE operation_ref = ? AND operation_kind ="
                            + " 'SESSION_RESOURCE_GC' AND claim_owner = ? AND claim_generation"
                            + " = ?",
                        ToolPublicationRetentionStore.now(jdbc) + CLAIM_MILLIS,
                        operationKey(claim.tenant(), claim.scope()),
                        owner,
                        claim.generation()));
    }

    record Claim(String scope, String tenant, String session, long generation, String cursor) {}

    private record DeliverableObject(String deliverableId, String objectKey) {}

    private record DeliverableBatch(boolean worked, boolean missingObjectStore,
            List<DeliverableObject> objects) {}

    private record PageOutcome(boolean confirmed, List<DeliverableObject> deliverableObjects,
            List<ExternalResource> externalResources, String nextCursor, boolean more) {
        static PageOutcome rejected() {
            return new PageOutcome(false, List.of(), List.of(), "", false);
        }

        static PageOutcome confirmedOnly() {
            return new PageOutcome(true, List.of(), List.of(), "", false);
        }

        static PageOutcome withDeliverableObjects(List<DeliverableObject> objects) {
            return new PageOutcome(true, objects, List.of(), "", false);
        }

        static PageOutcome withExternalResources(List<ExternalResource> resources, String nextCursor, boolean more) {
            return new PageOutcome(true, List.of(), resources, nextCursor, more);
        }
    }
}
