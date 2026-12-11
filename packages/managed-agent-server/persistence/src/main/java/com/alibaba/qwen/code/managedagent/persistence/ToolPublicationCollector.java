package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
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

/** One bounded page per tick; storage deletion never holds a database transaction. */
public final class ToolPublicationCollector {
    private static final Logger LOG = LoggerFactory.getLogger(ToolPublicationCollector.class);
    private static final long CLAIM_MILLIS = 60_000;
    private static final int SCAN_ROWS = 32;
    private static final int ENQUEUE_ROWS = 32;
    private static final long PROTECTED_RECHECK_MILLIS = Duration.ofHours(24).toMillis();
    // The Session collector deletes the owner rows this blocker waits on, so the handoff clears
    // in seconds; a full claim interval there cost a retire its whole collection window (#15191).
    private static final long HANDOFF_RECHECK_MILLIS = 5_000;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;
    private final ToolPublicationRetentionStore retention;
    private final ToolPublicationObjectStore objects;
    private final ManagedAgentSettings properties;
    private final String owner = UUID.randomUUID().toString();
    private final ReentrantLock runLock = new ReentrantLock();
    private long operationScanId;
    private long operationScanRoundEnd;

    public ToolPublicationCollector(JdbcTemplate jdbc, PlatformTransactionManager manager,
            ToolPublicationRetentionStore retention, ToolPublicationObjectStore objects,
            ManagedAgentSettings properties) {
        this.jdbc = jdbc;
        this.transactions = new TransactionTemplate(manager);
        this.transactions.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        this.retention = retention;
        this.objects = objects;
        this.properties = properties;
    }

    @Scheduled(fixedDelay = 1000, scheduler = "managedToolOutputScheduler")
    public void tick() {
        try {
            runOnce();
        } catch (RuntimeException error) {
            LOG.warn("Tool output collection will retry owner={}", owner, error);
        }
    }

    public boolean runOnce() {
        runLock.lock();
        try {
            if (!properties.getToolPublication().isGcEnabled()) {
                return false;
            }
            ensureOperations();
            Claim claim = claim();
            if (claim == null) {
                return false;
            }
            try {
                var page =
                        jdbc.query(
                                "SELECT slot_key, capture_object_key AS object_key FROM ma_resource"
                                        + " WHERE scope_ref = ? AND publication_id = ? AND slot_key > ?"
                                        + " ORDER BY slot_key LIMIT 100",
                                (row, index) ->
                                        new ObjectKey(
                                                row.getString("slot_key"), row.getString("object_key")),
                                claim.scope(),
                                claim.publication(),
                                claim.cursor());
                if (page.stream().anyMatch(object -> object.key() != null)) {
                    objects.validateConfiguration();
                }
                for (var object : page) {
                    if (!renew(claim)) {
                        defer(claim);
                        return false;
                    }
                    if (object.key() != null) {
                        objects.deleteIfPresent(object.key());
                    }
                }
                boolean confirmed = Boolean.TRUE.equals(transactions.execute(status -> confirm(claim, page)));
                if (!confirmed) {
                    defer(claim);
                }
                return confirmed;
            } catch (RuntimeException error) {
                try {
                    defer(claim);
                } catch (RuntimeException later) {
                    error.addSuppressed(later);
                }
                throw error;
            }
        } finally {
            runLock.unlock();
        }
    }

    private static final ObjectMapper JSON = new ObjectMapper();

    private static String operationId(String scope, String publication) {
        return "capture-gc-" + ManagedSchemaKeys.key(scope, publication);
    }

    private static String operationKey(String tenant, String scope, String publication) {
        return ManagedIdentityRefs.operationRef(OperationKind.CAPTURE_GC.name(), tenant,
                "PUBLICATION", scope, publication, operationId(scope, publication));
    }

    private static JsonNode progress(Map<String, Object> row) {
        return row.get("result_json") == null ? JSON.createObjectNode()
                : JdbcManagedToolResultStore.parse((String) row.get("result_json"));
    }

    private void ensureOperations() {
        if (operationScanId == 0) {
            Long roundEnd = jdbc.queryForObject("SELECT MAX(id) FROM ma_output_capture", Long.class);
            operationScanRoundEnd = roundEnd == null ? 0 : roundEnd;
        }
        // LIMIT inside the derived table bounds source reads, even with no missing operations.
        var page = jdbc.query(
                "SELECT c.*, CASE WHEN c.retention_state = 'RETIRING' AND NOT EXISTS"
                    + " (SELECT 1 FROM ma_operation o USE INDEX (idx_ma_operation_publication)"
                    + " WHERE o.scope_kind = 'PUBLICATION' AND o.scope_id = c.scope_ref"
                    + " AND o.publication_id = c.publication_id"
                    + " AND o.operation_kind = 'CAPTURE_GC' LIMIT 1) THEN 1 ELSE 0 END AS needs_operation"
                    + " FROM (SELECT id, scope_ref, publication_id, tenant_id, workspace_id,"
                    + " session_id, retention_state FROM ma_output_capture /*! FORCE INDEX (PRIMARY) */"
                    + " WHERE id > ? AND id <= ? ORDER BY id LIMIT " + SCAN_ROWS + ") c ORDER BY c.id",
                (row, index) -> ManagedSchemaRows.read(row), operationScanId, operationScanRoundEnd);
        long now = ToolPublicationRetentionStore.now(jdbc);
        for (var capture : page) {
            if (!ToolPublicationRetentionStore.flag(capture, "needs_operation")) {
                continue;
            }
            transactions.executeWithoutResult(status -> {
                ToolPublicationRetentionStore.lockSessionHeadWithoutGuard(jdbc,
                        (String) capture.get("tenant_id"), (String) capture.get("session_id"));
                enqueue(jdbc, List.of(capture), now);
            });
        }
        long lastId = page.isEmpty() ? 0 : ToolPublicationRetentionStore.number(page.getLast(), "id");
        operationScanId = page.size() < SCAN_ROWS || lastId >= operationScanRoundEnd ? 0 : lastId;
    }

    // Caller owns the transaction and upstream locks; never relock above its operation rows.
    static void enqueue(JdbcTemplate jdbc, List<Map<String, Object>> captures, long now) {
        for (int start = 0; start < captures.size(); start += ENQUEUE_ROWS) {
            var batch = captures.subList(start, Math.min(start + ENQUEUE_ROWS, captures.size()));
            var args = new ArrayList<Object>(batch.size() * 12);
            for (var capture : batch) {
                String scope = (String) capture.get("scope_ref");
                String publication = (String) capture.get("publication_id");
                String tenant = (String) capture.get("tenant_id");
                String session = (String) capture.get("session_id");
                String request = JSON.createObjectNode().put("version", 1)
                        .put("publicationId", publication).toString();
                Collections.addAll(args, operationKey(tenant, scope, publication), scope,
                        operationId(scope, publication), publication, tenant,
                        capture.get("workspace_id"), session, publication,
                        ManagedSchemaKeys.key(request), request, now, now);
            }
            jdbc.update(
                    "INSERT IGNORE INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind, operation_id, publication_id, tenant_id, workspace_id, session_id, target_kind, target_id, request_digest, request_json, phase, state, gmt_create, gmt_modified) VALUES "
                            + String.join(", ", Collections.nCopies(batch.size(),
                                    "(?, 'PUBLICATION', ?, 'CAPTURE_GC', ?, ?, ?, ?, ?, 'OUTPUT_CAPTURE', ?, ?, ?, 'COLLECTING', 'PENDING', ?, ?)")),
                    args.toArray());
        }
    }

    private boolean renew(Claim claim) {
        return transactions.execute(
                status -> {
                    long now = ToolPublicationRetentionStore.now(jdbc);
                    return jdbc.update(
                                    "UPDATE ma_operation SET claim_until = ?, gmt_modified = ? WHERE operation_ref = ? AND operation_kind = 'CAPTURE_GC' AND state = 'LEASED' AND claim_owner = ? AND claim_generation = ? AND claim_until > ?",
                                    now + CLAIM_MILLIS,
                                    now,
                                    operationKey(claim.tenant(), claim.scope(), claim.publication()),
                                    owner,
                                    claim.generation(),
                                    now)
                            == 1;
                });
    }

    private void defer(Claim claim) {
        transactions.executeWithoutResult(
                status -> jdbc.update(
                        "UPDATE ma_operation SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", claim_owner = NULL, claim_until = NULL,"
                            + " available_at = ?, failure_code = 'collection_retry', state ="
                            + " 'PENDING' WHERE operation_ref = ? AND operation_kind ="
                            + " 'CAPTURE_GC' AND claim_owner = ? AND claim_generation = ?",
                        ToolPublicationRetentionStore.now(jdbc) + CLAIM_MILLIS,
                        operationKey(claim.tenant(), claim.scope(), claim.publication()),
                        owner,
                        claim.generation()));
    }

    private Claim claim() {
        long time = ToolPublicationRetentionStore.now(jdbc);
        var candidates =
                jdbc.query(
                        "SELECT scope_id, publication_id, tenant_id, session_id FROM ma_operation WHERE operation_kind = 'CAPTURE_GC' AND state <> 'SUCCEEDED' AND available_at >= 0 AND available_at <= ? AND (claim_owner = ? OR claim_until IS NULL OR claim_until <= ?) ORDER BY available_at, operation_ref LIMIT 32",
                        (row, index) -> ManagedSchemaRows.read(row),
                        time,
                        owner,
                        time);
        for (var candidate : candidates) {
            Claim claim =
                    JdbcManagedSessionStore.skipContended(
                            transactions,
                            status -> {
                                String scope = (String) candidate.get("scope_id");
                                String publication = (String) candidate.get("publication_id");
                                String tenant = (String) candidate.get("tenant_id");
                                String session = (String) candidate.get("session_id");
                                ToolPublicationRetentionStore.lockSessionHeadWithoutGuard(
                                        jdbc, tenant, session);
                                var capture =
                                        jdbc.query(
                                                        "SELECT " + ManagedSchemaProjection.OUTPUT_CAPTURE.columns() + " FROM ma_output_capture WHERE scope_ref = ? AND publication_id = ? FOR UPDATE",
                                                        (row, index) -> ManagedSchemaRows.read(row),
                                                        scope,
                                                        publication)
                                                .getFirst();
                                var work =
                                        jdbc.query(
                                                        "SELECT " + ManagedSchemaProjection.OPERATION.columns() + ", claim_until AS claim_until_epoch FROM ma_operation WHERE operation_ref = ? AND operation_kind = 'CAPTURE_GC' FOR UPDATE",
                                                        (row, index) -> ManagedSchemaRows.read(row),
                                                        operationKey(tenant, scope, publication))
                                                .getFirst();
                                long now = ToolPublicationRetentionStore.now(jdbc);
                                Number until = (Number) work.get("claim_until_epoch");
                                if ("SUCCEEDED".equals(work.get("state"))
                                        || ToolPublicationRetentionStore.number(
                                                        work, "available_at")
                                                > now
                                        || work.get("claim_owner") != null
                                                && !owner.equals(work.get("claim_owner"))
                                                && until != null
                                                && until.longValue() > now) {
                                    return null;
                                }
                                if ("RETIRING".equals(capture.get("retention_state"))) {
                                    Duration grace =
                                            properties.getToolPublication().getDeletionGrace();
                                    var observed = retention.candidate(capture, grace);
                                    if (observed.blocker() != null) {
                                        long next = nextAttempt(observed.blocker(), tenant, session,
                                                now, grace);
                                        if (!observed.blocker().equals(work.get("failure_code"))) {
                                            LOG.info("Tool output collection held scope={}"
                                                    + " publication={} blocker={}", scope,
                                                    publication, observed.blocker());
                                        }
                                        jdbc.update(
                                                "UPDATE ma_operation SET failure_code = ?, available_at = ?, gmt_modified = ? WHERE operation_ref = ?",
                                                observed.blocker(),
                                                next,
                                                now,
                                                operationKey(tenant, scope, publication));
                                        return null;
                                    }
                                    jdbc.update(
                                            "UPDATE ma_resource SET deletion_operation_ref = ?"
                                                + " WHERE scope_ref = ? AND publication_id = ? AND"
                                                + " deletion_operation_ref IS NULL",
                                            operationKey(tenant, scope, publication),
                                            scope,
                                            publication);
                                    jdbc.update(
                                            "UPDATE ma_output_capture SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", retention_state ="
                                                    + " 'DELETING' WHERE scope_ref = ? AND"
                                                    + " publication_id = ?",
                                            scope,
                                            publication);
                                } else if (!"DELETING".equals(capture.get("retention_state"))) {
                                    return null;
                                }
                                long generation =
                                        ToolPublicationRetentionStore.number(
                                                        work, "claim_generation")
                                                + 1;
                                jdbc.update(
                                        "UPDATE ma_operation SET state = 'LEASED', phase = 'DELETING', claim_generation = ?, claim_owner = ?, claim_until = ?, failure_code = NULL, gmt_modified = ? WHERE operation_ref = ?",
                                        generation,
                                        owner,
                                        now + CLAIM_MILLIS,
                                        now,
                                        operationKey(tenant, scope, publication));
                                return new Claim(
                                        scope,
                                        publication,
                                        tenant,
                                        session,
                                        generation,
                                        progress(work).path("cursor").asText(""));
                            });
            if (claim != null) {
                return claim;
            }
        }
        return null;
    }

    private long nextAttempt(String blocker, String tenant, String session, long now,
            Duration grace) {
        return switch (blocker) {
            case "legacy_write_evidence_missing", "quarantined", "not_accepted_complete",
                    "recovery_protected" -> now + PROTECTED_RECHECK_MILLIS;
            case "grace_period" -> Math.addExact(
                    jdbc.queryForObject("SELECT retired_at FROM ma_session WHERE tenant_id = ?"
                            + " AND session_id = ?", Long.class, tenant, session),
                    grace.toMillis());
            // The lease expiry is the instant this blocker can clear, but a graceful close
            // deletes the row without moving the scheduled instant; the claim interval bounds
            // that path.
            case "reader_active" -> Math.min(
                    ToolPublicationRetentionStore.earliestReadLeaseExpiry(jdbc, tenant, session),
                    now + CLAIM_MILLIS);
            // The Session collector deletes these owner rows and then marks its ledger complete,
            // so this is a handoff in progress rather than a pinned publication.
            case "resource_referenced" -> sessionCollectionPending(tenant, session)
                    ? now + HANDOFF_RECHECK_MILLIS : now + CLAIM_MILLIS;
            default -> now + CLAIM_MILLIS;
        };
    }

    private boolean sessionCollectionPending(String tenant, String session) {
        return !Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT is_resource_gc_completed FROM ma_session WHERE tenant_id = ? AND session_id"
                        + " = ?", Boolean.class, tenant, session));
    }

    private boolean confirm(Claim claim, List<ObjectKey> page) {
        ToolPublicationRetentionStore.lockSessionHeadWithoutGuard(
                jdbc, claim.tenant(), claim.session());
        var row = jdbc.query(
                                "SELECT " + ManagedSchemaProjection.OPERATION.columns() + ", claim_until AS claim_until_epoch FROM ma_operation WHERE operation_ref = ? AND operation_kind = 'CAPTURE_GC' FOR UPDATE",
                (result, index) -> ManagedSchemaRows.read(result),
                operationKey(claim.tenant(), claim.scope(), claim.publication())).getFirst();
        long now = ToolPublicationRetentionStore.now(jdbc);
        if (!"LEASED".equals(row.get("state"))
                || !owner.equals(row.get("claim_owner"))
                || ToolPublicationRetentionStore.number(row, "claim_generation")
                        != claim.generation()
                || row.get("claim_until") == null
                || ((Number) row.get("claim_until_epoch")).longValue() <= now
                || !claim.cursor().equals(progress(row).path("cursor").asText(""))) {
            return false;
        }
        String cursor = page.isEmpty() ? claim.cursor() : page.getLast().slot();
        var remaining =
                jdbc.query(
                        "SELECT 1 FROM ma_resource WHERE scope_ref = ? AND publication_id = ? AND"
                                + " slot_key > ? LIMIT 1",
                        (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                        claim.scope(),
                        claim.publication(),
                        cursor);
        if (!remaining.isEmpty()) {
            jdbc.update(
                    "UPDATE ma_operation SET result_json = ?, gmt_modified = ? WHERE operation_ref = ? AND claim_generation = ?",
                    JSON.createObjectNode().put("version", 1).put("cursor", cursor).toString(), now,
                    operationKey(claim.tenant(), claim.scope(), claim.publication()), claim.generation());
            return true;
        }
        var capture = jdbc.query(
                                "SELECT " + ManagedSchemaProjection.OUTPUT_CAPTURE.columns() + " FROM ma_output_capture WHERE scope_ref = ? AND publication_id = ? FOR UPDATE",
                (result, index) -> ManagedSchemaRows.read(result), claim.scope(), claim.publication()).getFirst();
        long collected = ToolPublicationRetentionStore.number(capture, "capture_used_bytes")
                + ToolPublicationRetentionStore.number(capture, "producer_used_bytes")
                + ToolPublicationRetentionStore.number(capture, "admission_used_bytes");
        long released = ToolPublicationRetentionStore.number(capture, "capture_held_bytes")
                + ToolPublicationRetentionStore.number(capture, "producer_held_bytes")
                + ToolPublicationRetentionStore.number(capture, "admission_held_bytes");
        jdbc.update("DELETE FROM ma_resource_ref WHERE owner_kind = 'CAPTURE' AND owner_ref = ?",
                ManagedIdentityRefs.ref(ManagedIdentityRefs.OWNER_REF_BYTES,
                        "capture", claim.scope(), claim.publication()));
        jdbc.update(
                "UPDATE ma_resource SET inline_bytes = NULL, state = 'COLLECTED', capture_state ="
                        + " 'COLLECTED' WHERE scope_ref = ? AND publication_id = ? AND"
                        + " deletion_operation_ref = ?",
                claim.scope(), claim.publication(),
                operationKey(claim.tenant(), claim.scope(), claim.publication()));
        jdbc.update("UPDATE ma_output_capture SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", retention_state = 'COLLECTED', collected_at = ?,"
                        + " collected_bytes = ?, released_held_bytes = ?, capture_held_bytes = 0,"
                    + " producer_held_bytes = 0, admission_held_bytes = 0, capture_used_bytes = 0,"
                    + " producer_used_bytes = 0, admission_used_bytes = 0 WHERE scope_ref = ? AND"
                    + " publication_id = ?",
                now, collected, released, claim.scope(), claim.publication());
        jdbc.update(
                "UPDATE ma_operation SET state = 'SUCCEEDED', claim_owner = NULL, claim_until = NULL, completed_at = ?, gmt_modified = ?, available_at = "
                        + ManagedSchemaTime.NEVER_DUE_MILLIS
                        + ", result_json = ? WHERE operation_ref = ? AND claim_generation = ?",
                now,
                now,
                JSON.createObjectNode()
                        .put("version", 1)
                        .put("cursor", cursor)
                        .put("collectedBytes", collected)
                        .put("releasedHeldBytes", released)
                        .toString(),
                operationKey(claim.tenant(), claim.scope(), claim.publication()),
                claim.generation());
        jdbc.update(
                "DELETE FROM ma_read_lease WHERE tenant_id = ? AND session_id = ? AND expires_at"
                        + " <= ?",
                claim.tenant(), claim.session(),
                ToolPublicationRetentionStore.now(jdbc));
        return true;
    }

    private record Claim(String scope, String publication, String tenant, String session, long generation, String cursor) {}
    private record ObjectKey(String slot, String key) {}
}
