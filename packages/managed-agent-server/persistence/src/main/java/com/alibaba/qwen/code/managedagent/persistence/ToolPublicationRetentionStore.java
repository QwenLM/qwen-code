package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ArtifactReadLease;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationRetention;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.persistence.TenantGuards;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.OperationKind;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.ArgumentPreparedStatementSetter;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.PreparedStatementSetter;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/** Durable Session-root protection; elapsed time never closes a physical PUT. */
public final class ToolPublicationRetentionStore implements ToolPublicationRetention {
    private static final ObjectMapper JSON = new ObjectMapper();
    static final long READ_BUDGET_MILLIS = 120_000;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;
    private final TransactionTemplate putTransactions;

    public ToolPublicationRetentionStore(JdbcTemplate jdbc, PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        this.transactions = new TransactionTemplate(manager);
        this.putTransactions = new TransactionTemplate(manager);
        this.putTransactions.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
    }

    static String hash(String value) {
        return ManagedSchemaKeys.key(value);
    }

    static long now(JdbcTemplate jdbc) {
        return jdbc.queryForObject("SELECT UNIX_TIMESTAMP(),"
                + " EXTRACT(MICROSECOND FROM CURRENT_TIMESTAMP(6))",
                (row, index) -> row.getLong(1) * 1000 + row.getLong(2) / 1000);
    }

    /** The instant the last live read lease expires, or 0 without one. */
    static long earliestReadLeaseExpiry(JdbcTemplate jdbc, String tenant, String session) {
        Long expiry = jdbc.queryForObject(
                "SELECT MIN(expires_at) FROM ma_read_lease WHERE tenant_id = ? AND session_id = ?"
                        + " AND expires_at > ?",
                Long.class, tenant, session, now(jdbc));
        return expiry == null ? 0 : expiry;
    }

    static void lockTenant(JdbcTemplate jdbc, String tenant) {
        // A zero statement timeout is unlimited, the historical shape.
        lockTenant(jdbc, tenant, 0);
    }

    /**
     * Bounded variant for hot paths: each acquisition statement gives up
     * after {@code timeoutSeconds} rather than out-waiting the caller
     * (#13800).
     */
    static void lockTenant(JdbcTemplate jdbc, String tenant, int timeoutSeconds) {
        jdbc.execute((ConnectionCallback<Void>) connection -> {
            TenantGuards.lockPublication(connection, tenant, timeoutSeconds);
            return null;
        });
    }

    static void lockSession(JdbcTemplate jdbc, String tenant, String session) {
        lockSessionHead(jdbc, tenant, session);
    }

    /**
     * Per-Session root row only; takes no tenant-wide guard (#13800).
     * Always returns {@code false} (CSI guards have been removed).
     */
    static boolean lockSessionRoot(JdbcTemplate jdbc, String tenant, String session) {
        lockSessionRoot(jdbc, tenant, session, 0);
        return false;
    }

    // Locks first and writes only what is missing, the protocol TenantGuards documents (#21129).
    private static void lockSessionRoot(
            JdbcTemplate jdbc, String tenant, String session, int timeoutSeconds) {
        JdbcManagedSessionStore.namedRootDeadlock(() -> {
            List<Boolean> registered = lockRegistration(jdbc, tenant, session, timeoutSeconds);
            if (registered.isEmpty()) {
                long time = now(jdbc);
                try {
                    jdbc.update("INSERT INTO ma_session (tenant_id, session_id, session_kind,"
                            + " is_publication_retention_registered, gmt_create, gmt_modified) VALUES (?, ?, 'CONTROL', 1, ?, ?)",
                            boundedParameters(jdbc, timeoutSeconds, tenant, session, time, time));
                    return null;
                } catch (DuplicateKeyException concurrentCreation) {
                    registered = lockRegistration(jdbc, tenant, session, timeoutSeconds);
                    if (registered.isEmpty()) {
                        throw concurrentCreation;
                    }
                }
            }
            if (!registered.getFirst()) {
                jdbc.update("UPDATE ma_session SET is_publication_retention_registered = 1 WHERE tenant_id = ? AND session_id = ?",
                        boundedParameters(jdbc, timeoutSeconds, tenant, session));
            }
            return null;
        });
    }

    private static List<Boolean> lockRegistration(JdbcTemplate jdbc, String tenant, String session, int timeoutSeconds) {
        return jdbc.query("SELECT is_publication_retention_registered FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                boundedParameters(jdbc, timeoutSeconds, tenant, session), (row, index) -> row.getInt(1) == 1);
    }

    static PreparedStatementSetter boundedParameters(
            JdbcTemplate jdbc, int timeoutSeconds, Object... parameters) {
        PreparedStatementSetter arguments = jdbc instanceof ManagedSchemaJdbcTemplate managed
                ? managed.newArgPreparedStatementSetter(parameters)
                : new ArgumentPreparedStatementSetter(parameters);
        return statement -> {
            if (timeoutSeconds > 0) {
                int existingTimeout = statement.getQueryTimeout();
                if (existingTimeout == 0 || existingTimeout > timeoutSeconds) {
                    statement.setQueryTimeout(timeoutSeconds);
                }
            }
            arguments.setValues(statement);
        };
    }

    static Map<String, Object> lockSessionHead(JdbcTemplate jdbc, String tenant, String session) {
        return lockSessionHead(jdbc, tenant, session, true);
    }

    private static Map<String, Object> lockSessionHead(
            JdbcTemplate jdbc, String tenant, String session, boolean tenantGuard) {
        // Bound the root and head waits as well: holding the tenant guard
        // behind one Session's writer must not convoy unrelated Sessions
        // until the database's default lock timeout (#14393 A.2).
        return JdbcManagedSessionStore.lockBoundedResult(() -> {
            int timeoutSeconds = JdbcManagedSessionStore.GUARD_ACQUIRE_TIMEOUT_SECONDS;
            if (tenantGuard) {
                lockTenant(jdbc, tenant, timeoutSeconds);
            }
            lockSessionRoot(jdbc, tenant, session, timeoutSeconds);
            var heads = jdbc.query(
                    "SELECT state FROM ma_session_head WHERE head_kind = 'MANAGED_SESSION' AND"
                            + " tenant_id = ? AND harness_session_id = ? FOR UPDATE",
                    boundedParameters(jdbc, timeoutSeconds, tenant, session),
                    (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow));
            return heads.isEmpty() ? null : heads.getFirst();
        });
    }

    static void requireLive(JdbcTemplate jdbc, String tenant, String session) {
        if (!jdbc.query(
                        "SELECT retirement_generation FROM ma_session WHERE tenant_id = ? AND"
                                + " session_id = ? AND retired_at IS NOT NULL",
                        (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                        tenant,
                        session)
                .isEmpty()) {
            throw retired();
        }
    }

    static void lockDeletion(JdbcTemplate jdbc, String tenant, String session) {
        lockGenericSession(jdbc, tenant, session);
        jdbc.query(
                "SELECT publication_id FROM ma_output_capture WHERE tenant_id = ? AND session_id ="
                        + " ? ORDER BY publication_id FOR UPDATE",
                (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                tenant,
                session);
    }

    static void retire(JdbcTemplate jdbc, String tenant, String session, String operation) {
        ManagedSideQueryStore.cancelSession(jdbc, tenant, session);
        var existing =
                jdbc.query(
                        "SELECT retirement_operation_id AS operation_id FROM ma_session WHERE"
                                + " tenant_id = ? AND session_id = ? AND retired_at IS NOT NULL",
                        (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                        tenant,
                        session);
        if (!existing.isEmpty()) {
            ToolPublicationContract.require(
                    operation.equals(existing.getFirst().get("operation_id")),
                    "Session was retired by another operation");
            SessionResourceCollectionCollector.enqueueCollections(jdbc, tenant, session, now(jdbc));
            return;
        }
        var heads =
                jdbc.query(
                        "SELECT state, recovery_status, CASE WHEN " + HeadLiveness.writerLive("ma_session_head") + " THEN 1 ELSE 0 END AS writer_active FROM ma_session_head WHERE head_kind = 'MANAGED_SESSION' AND tenant_id = ? AND harness_session_id = ? FOR UPDATE",
                        (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                        tenant,
                        session);
        long time = now(jdbc);
        boolean protectedRecovery = false;
        if (!heads.isEmpty()) {
            var head = heads.getFirst();
            if ("ACTIVE".equals(head.get("state"))
                    && ((Number) head.get("writer_active")).intValue() != 0) {
                throw new ManagedAgentException(409, "managed_session_writer_active",
                        "Session deletion is waiting for its writer to stop.");
            }
            protectedRecovery = !"READY".equals(head.get("recovery_status"));
        }
        jdbc.update(
                "UPDATE ma_session SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", retirement_operation_id = ?, retirement_generation ="
                        + " retirement_generation + 1, retired_at = ?, is_recovery_protected = ? WHERE"
                        + " tenant_id = ? AND session_id = ? AND retired_at IS NULL",
                operation,
                time,
                protectedRecovery,
                tenant,
                session);
        jdbc.update(
                "UPDATE ma_session_head SET state = 'DELETED', writer_id = NULL, writer_lease_until = NULL, writer_boot_epoch = NULL, lease_token_hash = NULL, latest_checkpoint_resource_id = NULL, is_wake_pending = 0, wake_retry_at = 0, gmt_modified = " + ManagedSchemaTime.SQL_NOW + " WHERE head_kind = 'MANAGED_SESSION' AND tenant_id = ? AND harness_session_id = ?",
                tenant,
                session);
        jdbc.update("UPDATE ma_output_capture SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", retention_state = 'RETIRING' WHERE tenant_id = ?"
                + " AND session_id = ? AND retention_state = 'PINNED'", tenant, session);
        jdbc.update(
                "UPDATE ma_operation SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", state = 'SUPPRESSED', claim_until = NULL, failure_code ="
                    + " 'session_retired' WHERE scope_kind = 'SESSION' AND scope_id = ? AND tenant_id = ? AND session_id = ?"
                    + " AND operation_kind = 'TOOL_RESULT_PROJECTION' AND state <> 'READY'",
                session,
                tenant,
                session);
        SessionResourceCollectionCollector.enqueueCollections(jdbc, tenant, session, time);
    }

    /**
     * The Session's root and head without the tenant publication guard, for a
     * lane that never takes the guard after them: root, head, then its own
     * rows is the order collection takes below the guard.
     */
    static Map<String, Object> lockSessionHeadWithoutGuard(JdbcTemplate jdbc, String tenant, String session) {
        return lockSessionHead(jdbc, tenant, session, false);
    }

    static Map<String, Object> lockGenericSession(
            JdbcTemplate jdbc, String tenant, String session) {
        return lockSessionHead(jdbc, tenant, session, true);
    }

    void lockRetainedPublication(String scope, String publication) {
        var row =
                jdbc.query(
                                "SELECT tenant_id, session_id FROM ma_output_capture"
                                        + " WHERE scope_ref = ? AND publication_id = ?",
                                (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                                scope,
                                publication)
                        .getFirst();
        lockSessionHeadWithoutGuard(jdbc, (String) row.get("tenant_id"), (String) row.get("session_id"));
        String state =
                jdbc.queryForObject(
                        "SELECT retention_state FROM ma_output_capture"
                                + " WHERE scope_ref = ? AND publication_id = ? FOR UPDATE",
                        String.class,
                        scope,
                        publication);
        ToolPublicationContract.require(
                List.of("PINNED", "RETIRING").contains(state), "Publication is collected");
    }

    void quarantineResource(String scope, String resource, String objectKey) {
        transactions.executeWithoutResult(
                status -> {
                    var row =
                            jdbc.query(
                                            "SELECT scope_ref, publication_id, slot_key FROM"
                                                + " ma_resource WHERE scope_ref = ? AND resource_id"
                                                + " = ? AND capture_object_key = ?",
                                            (schemaRow, schemaIndex) ->
                                                    ManagedSchemaRows.read(schemaRow),
                                            scope,
                                            resource,
                                            objectKey)
                                    .getFirst();
                    String publication = (String) row.get("publication_id");
                    // Quarantine is Session-local: root, head and publication suffice,
                    // including when a reader already holds the root in this transaction.
                    lockRetainedPublication(scope, publication);
                    jdbc.update(
                            "UPDATE ma_output_capture SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", is_quarantined = TRUE WHERE scope_ref = ?"
                                    + " AND publication_id = ?",
                            scope,
                            publication);
                    jdbc.update(
                            "UPDATE ma_resource SET capture_state = 'QUARANTINED' WHERE scope_ref ="
                                + " ? AND publication_id = ? AND slot_key = ? AND capture_state ="
                                + " 'VERIFIED'",
                            scope,
                            publication,
                            row.get("slot_key"));
                });
    }

    public ReadLease readPublication(String scope, String publication) {
        var row =
                jdbc.query(
                                "SELECT tenant_id, session_id FROM ma_output_capture"
                                        + " WHERE scope_ref = ? AND publication_id = ?",
                                (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                                scope,
                                publication)
                        .getFirst();
        return read((String) row.get("tenant_id"), (String) row.get("session_id"));
    }

    public InputStream open(String scope, String publication, String objectKey,
            ToolPublicationObjectStore objects) {
        return open(scope, publication, objectKey, objects, () -> {});
    }

    public InputStream open(String scope, String publication, String objectKey,
            ToolPublicationObjectStore objects, Runnable guard) {
        var lease = readPublication(scope, publication);
        try {
            var input = open(objectKey, objects, lease, guard);
            return new FilterInputStream(input) {
                @Override
                public void close() throws IOException {
                    try (lease) {
                        super.close();
                    }
                }
            };
        } catch (RuntimeException error) {
            try {
                lease.close();
            } catch (RuntimeException cleanup) {
                error.addSuppressed(cleanup);
            }
            throw error;
        }
    }

    InputStream open(String objectKey, ToolPublicationObjectStore objects,
            ArtifactReadLease lease, Runnable guard) {
        lease.check();
        guard.run();
        var input = objects.open(objectKey, () -> {
            lease.check();
            guard.run();
        });
        return new FilterInputStream(input) {
            @Override
            public int read() throws IOException {
                byte[] one = new byte[1];
                return read(one, 0, 1) < 0 ? -1 : one[0] & 255;
            }
            @Override
            public int read(byte[] bytes, int offset, int length) throws IOException {
                lease.check();
                guard.run();
                int result = in.readNBytes(bytes, offset, Math.min(length, 1024 * 1024));
                lease.check();
                guard.run();
                return result == 0 && length > 0 ? -1 : result;
            }
        };
    }

    public ReadLease read(JsonNode key) {
        return read(key.path("tenantId").asText(), key.path("sessionId").asText());
    }

    /**
     * Takes a read lease under the Session's root and head only. Retirement
     * and collection check leases while holding that root and head, so they
     * and a new lease exclude each other without the tenant publication
     * guard; a caller that already holds the root and head (a publication
     * writer) relocks them re-entrantly, and never takes the guard after its
     * root (design 2026-11-04-managed-publication-tenant-guards).
     */
    public ReadLease read(String tenant, String session) {
        return transactions.execute(
                status -> {
                    lockSessionHead(jdbc, tenant, session, false);
                    requireLive(jdbc, tenant, session);
                    long generation =
                            jdbc.queryForObject(
                                    "SELECT retirement_generation FROM ma_session"
                                            + " WHERE tenant_id = ? AND session_id = ?",
                                    Long.class,
                                    tenant,
                                    session);
                    String id = UUID.randomUUID().toString();
                    jdbc.update(
                            "INSERT INTO ma_read_lease (lease_id, tenant_id, session_id,"
                                    + " retirement_generation, expires_at) VALUES (?, ?, ?, ?, ?)",
                            id,
                            tenant,
                            session,
                            generation,
                            Math.addExact(now(jdbc), READ_BUDGET_MILLIS));
                    return new ReadLease(id, tenant, session, generation);
                });
    }

    public final class ReadLease implements ArtifactReadLease {
        final String id;
        private final String tenant;
        private final String session;
        private final long generation;
        private boolean closed;

        private ReadLease(String id, String tenant, String session, long generation) {
            this.id = id;
            this.tenant = tenant;
            this.session = session;
            this.generation = generation;
        }

        public void requireScope(JsonNode key) {
            requireScope(key.path("tenantId").asText(), key.path("sessionId").asText());
        }

        public void requireScope(String requestedTenant, String requestedSession) {
            ToolPublicationContract.require(tenant.equals(requestedTenant)
                    && session.equals(requestedSession), "Read lease scope conflicts");
        }

        public synchronized void check() {
            check(true);
        }

        public synchronized void checkReadView() {
            check(false);
        }

        private void check(boolean renew) {
            var rows =
                    jdbc.query(
                            "SELECT l.expires_at, l.retirement_generation, r.retirement_generation"
                                + " AS generation, r.retired_at, CAST(UNIX_TIMESTAMP() AS"
                                + " DECIMAL(20, 0)) * 1000 + EXTRACT(MICROSECOND FROM"
                                + " CURRENT_TIMESTAMP(6)) / 1000 AS db_now FROM ma_read_lease l"
                                + " LEFT JOIN ma_session r ON r.tenant_id = l.tenant_id AND"
                                + " r.session_id = l.session_id AND"
                                + " r.is_publication_retention_registered = 1 WHERE l.lease_id = ?"
                                + " AND l.tenant_id = ? AND l.session_id = ?",
                            (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                            id,
                            tenant,
                            session);
            if (closed || rows.size() != 1 || rows.getFirst().get("retired_at") != null
                    || number(rows.getFirst(), "expires_at") <= number(rows.getFirst(), "db_now")
                    || rows.getFirst().get("generation") == null
                    || number(rows.getFirst(), "retirement_generation") != generation
                    || number(rows.getFirst(), "generation") != generation) {
                throw expired();
            }
            var row = rows.getFirst();
            if (renew
                    && number(row, "expires_at") - number(row, "db_now")
                            <= READ_BUDGET_MILLIS * 3 / 4) {
                Boolean renewed = transactions.execute(status -> {
                    var roots = jdbc.query(
                                                    "SELECT retirement_generation, retired_at FROM"
                                                            + " ma_session WHERE tenant_id = ? AND"
                                                            + " session_id = ? FOR UPDATE",
                            (result, index) -> ManagedSchemaRows.read(result), tenant, session);
                    if (roots.size() != 1 || roots.getFirst().get("retired_at") != null
                            || number(roots.getFirst(), "retirement_generation") != generation) {
                        return false;
                    }
                    long time = now(jdbc);
                    return jdbc.update(
                                                    "UPDATE ma_read_lease SET expires_at = ? WHERE"
                                                            + " lease_id = ? AND tenant_id = ? AND"
                                                            + " session_id = ? AND"
                                                            + " retirement_generation = ? AND"
                                                            + " expires_at > ?",
                            Math.addExact(time, READ_BUDGET_MILLIS), id, tenant, session, generation, time) == 1;
                });
                if (!Boolean.TRUE.equals(renewed)) {
                    throw expired();
                }
            }
        }

        private ManagedAgentException expired() {
            return new ManagedAgentException(409, "tool_output_read_expired",
                    "The output read lease expired or its Session was retired.");
        }

        @Override
        public synchronized void close() {
            if (closed) {
                return;
            }
            closed = true;
            jdbc.update("DELETE FROM ma_read_lease WHERE lease_id = ?", id);
        }
    }

    private record PutAttempt(String key, String id, long generation, boolean reconcile) {}

    public void put(JsonNode key, String scope, String publication, String objectKey,
            byte[] bytes, ToolPublicationObjectStore objects) {
        String bodyDigest = ToolPublicationContract.sha256(bytes);
        String request =
                JSON.createObjectNode()
                        .put("version", 1)
                        .put("objectKey", objectKey)
                        .put("byteLength", bytes.length)
                        .put("sha256", bodyDigest)
                        .toString();
        String digest = ToolPublicationContract.sha256(request.getBytes(StandardCharsets.UTF_8));
        String target = objectKey;
        PutAttempt attempt =
                putTransactions.execute(
                        status -> {
                            String tenant = key.path("tenantId").asText();
                            String session = key.path("sessionId").asText();
                            lockSessionRoot(jdbc, tenant, session);
                            requireLive(jdbc, tenant, session);
                            var rows =
                                    jdbc.query(
                                            "SELECT retention_state FROM ma_output_capture WHERE"
                                                + " scope_ref = ? AND publication_id = ? AND"
                                                + " tenant_id = ? AND session_id = ? FOR UPDATE",
                                            (row, index) -> row.getString(1),
                                            scope,
                                            publication,
                                            tenant,
                                            session);
                            ToolPublicationContract.require(
                                    rows.size() == 1 && "PINNED".equals(rows.getFirst()),
                                    "Publication is retired");
                            var previous =
                                    jdbc.query(
                                            "SELECT operation_ref, operation_id, state,"
                                                + " claim_generation, request_digest, request_json"
                                                + " FROM ma_operation WHERE scope_kind ="
                                                + " 'PUBLICATION' AND scope_id = ? AND"
                                                + " publication_id = ? AND operation_kind ="
                                                + " 'OBJECT_PUT' AND target_id = ? FOR UPDATE",
                                            (row, index) -> ManagedSchemaRows.read(row),
                                            scope,
                                            publication,
                                            target);
                            ToolPublicationContract.require(
                                    previous.size() <= 1, "Object write identity is ambiguous");
                            if (!previous.isEmpty()) {
                                var prior = previous.getFirst();
                                ToolPublicationContract.require(
                                        digest.equals(prior.get("request_digest"))
                                                && request.equals(prior.get("request_json")),
                                        "Object write content conflicts");
                                String id = (String) prior.get("operation_id");
                                String originalKey =
                                        ManagedIdentityRefs.operationRef(
                                                OperationKind.OBJECT_PUT.name(), tenant, "PUBLICATION",
                                                scope, target, id);
                                ToolPublicationContract.require(
                                        originalKey.equals(prior.get("operation_ref")),
                                        "Object write identity conflicts");
                                if ("RETURNED".equals(prior.get("state"))) {
                                    return null;
                                }
                                if (List.of("UNKNOWN", "IN_FLIGHT").contains(prior.get("state"))) {
                                    return new PutAttempt(
                                            originalKey,
                                            id,
                                            number(prior, "claim_generation"),
                                            true);
                                }
                                throw unresolvedPut();
                            }
                            String id = UUID.randomUUID().toString();
                            String originalKey =
                                    ManagedIdentityRefs.operationRef(
                                            OperationKind.OBJECT_PUT.name(), tenant, "PUBLICATION",
                                            scope, target, id);
                            long time = now(jdbc);
                            jdbc.update(
                                    "INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind, operation_id, tenant_id, session_id, workspace_id, target_kind, target_id, publication_id, request_digest, request_json, state, phase, claim_generation, gmt_create, gmt_modified) VALUES (?, 'PUBLICATION', ?, 'OBJECT_PUT', ?, ?, ?, ?, 'RESOURCE', ?, ?, ?, ?, 'IN_FLIGHT', 'PUT', 1, ?, ?)",
                                    originalKey,
                                    scope,
                                    id,
                                    tenant,
                                    session,
                                    key.path("workspaceId").asText(),
                                    target,
                                    publication,
                                    digest,
                                    request,
                                    time,
                                    time);
                            return new PutAttempt(originalKey, id, 1, false);
                        });
        if (attempt == null) {
            return;
        }
        if (attempt.reconcile()) {
            // This operation exclusively owns one non-retried physical create. Its complete
            // immutable object proves that create committed, even if its SQL receipt was lost.
            try (var original = objects.open(objectKey)) {
                byte[] observed = original.readNBytes(bytes.length + 1);
                if (observed.length != bytes.length || !bodyDigest.equals(ToolPublicationContract.sha256(observed))) {
                    throw unresolvedPut();
                }
            } catch (IOException | RuntimeException error) {
                throw unresolvedPut();
            }
            String proof =
                    JSON.createObjectNode()
                            .put("version", 1)
                            .put("proof", "original_object")
                            .put("objectKey", objectKey)
                            .put("byteLength", bytes.length)
                            .put("sha256", bodyDigest)
                            .toString();
            Boolean settled = transactions.execute(status -> {
                lockRetainedPublication(scope, publication);
                int changed = jdbc.update(
                                                "UPDATE ma_operation SET state = 'RETURNED', result_json = ?, completed_at = ?, gmt_modified = ? WHERE operation_ref = ? AND scope_kind = 'PUBLICATION' AND scope_id = ? AND publication_id = ? AND operation_kind = 'OBJECT_PUT' AND operation_id = ? AND target_id = ? AND request_digest = ? AND claim_generation = ? AND state IN ('UNKNOWN', 'IN_FLIGHT')",
                        proof, now(jdbc), now(jdbc), attempt.key(), scope, publication, attempt.id(), target,
                        digest, attempt.generation());
                return changed == 1 || !jdbc.query(
                                                        "SELECT 1 FROM ma_operation WHERE"
                                                            + " operation_ref = ? AND"
                                                            + " operation_kind = 'OBJECT_PUT' AND"
                                                            + " operation_id = ? AND request_digest"
                                                            + " = ? AND claim_generation = ? AND"
                                                            + " state = 'RETURNED'",
                        (row, index) -> row.getInt(1), attempt.key(), attempt.id(), digest, attempt.generation()).isEmpty();
            });
            if (!Boolean.TRUE.equals(settled)) {
                throw unresolvedPut();
            }
            return;
        }
        try {
            objects.putIfAbsent(objectKey, bytes);
        } catch (RuntimeException error) {
            jdbc.update(
                    "UPDATE ma_operation SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", state = 'UNKNOWN' WHERE operation_ref = ?"
                            + " AND claim_generation = ? AND state = 'IN_FLIGHT'",
                    attempt.key(),
                    attempt.generation());
            throw error;
        }
        jdbc.update(
                "UPDATE ma_operation SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", state = 'RETURNED', completed_at = ? WHERE operation_ref ="
                        + " ? AND state = 'IN_FLIGHT' AND claim_generation = ?",
                now(jdbc),
                attempt.key(),
                attempt.generation());
    }

    private static ManagedAgentException unresolvedPut() {
        return new ManagedAgentException(409, "tool_output_put_unresolved",
                "The original object write is unresolved; a new write is not admitted.");
    }

    public List<Candidate> observe(Duration grace) {
        if (grace.isNegative()) {
            throw new IllegalArgumentException("Negative deletion grace");
        }
        return jdbc
                .query(
                        "SELECT scope_ref, publication_id, tenant_id, session_id,"
                            + " capture_used_bytes, producer_used_bytes, admission_used_bytes,"
                            + " is_write_evidence, is_quarantined, is_accepted_complete, producer_phase FROM"
                            + " ma_output_capture WHERE retention_state = 'RETIRING' ORDER BY"
                            + " scope_ref, publication_id LIMIT 100",
                        (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow))
                .stream()
                .map(row -> candidate(row, grace))
                .toList();
    }

    Candidate candidate(Map<String, Object> row, Duration grace) {
        String scope = (String) row.get("scope_ref");
        String publication = (String) row.get("publication_id");
        String tenant = (String) row.get("tenant_id");
        String session = (String) row.get("session_id");
        long bytes = number(row, "capture_used_bytes") + number(row, "producer_used_bytes")
                + number(row, "admission_used_bytes");
        var roots =
                jdbc.query(
                        "SELECT retired_at, is_recovery_protected FROM ma_session WHERE tenant_id = ?"
                                + " AND session_id = ? AND retired_at IS NOT NULL",
                        (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                        tenant,
                        session);
        String blocker;
        if (roots.isEmpty()) {
            blocker = "session_not_retired";
        } else if (flag(roots.getFirst(), "is_recovery_protected")) {
            blocker = "recovery_protected";
        } else if (number(roots.getFirst(), "retired_at") > now(jdbc) - grace.toMillis()) {
            blocker = "grace_period";
        } else if (!flag(row, "is_write_evidence")) {
            blocker = "legacy_write_evidence_missing";
        } else if (flag(row, "is_quarantined")) {
            blocker = "quarantined";
        } else if (!"REFERENCED".equals(row.get("producer_phase"))
                || !flag(row, "is_accepted_complete")) {
            blocker = "not_accepted_complete";
        } else if (count(
                        "SELECT COUNT(*) FROM ma_read_lease WHERE tenant_id = ? AND session_id ="
                                + " ? AND expires_at > ?",
                        tenant,
                        session,
                        now(jdbc))
                != 0) {
            blocker = "reader_active";
        } else if (count(
                        "SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'OBJECT_PUT' AND"
                                + " scope_kind = 'PUBLICATION' AND scope_id = ? AND publication_id = ? AND state <> 'RETURNED'",
                        scope,
                        publication)
                != 0) {
            blocker = "put_unresolved";
        } else if (count(
                        "SELECT COUNT(*) FROM ma_operation WHERE operation_kind IN"
                            + " ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH') AND scope_kind ="
                            + " 'PUBLICATION' AND scope_id = ? AND publication_id = ? AND state NOT IN ('SUCCEEDED', 'FAILED')",
                        scope,
                        publication)
                != 0) {
            blocker = "operation_unresolved";
        } else if (count(
                        "SELECT COUNT(*) FROM ma_resource WHERE scope_ref = ?"
                                + " AND publication_id = ? AND capture_state <> 'VERIFIED'",
                        scope,
                        publication)
                != 0) {
            blocker = "object_unverified";
        } else if (recoveryActive(tenant, session)) {
            blocker = "recovery_active";
        } else if (count(
                        "SELECT COUNT(*) FROM ma_resource r JOIN ma_resource_ref f ON"
                                + " f.resource_id = r.resource_id AND f.tenant_id = r.tenant_id AND"
                                + " f.session_id = r.session_id WHERE r.scope_ref = ? AND"
                                + " r.publication_id = ? AND f.owner_kind <> 'CAPTURE'",
                        scope,
                        publication)
                != 0) {
            blocker = "resource_referenced";
        } else {
            blocker = null;
        }
        return new Candidate(scope, publication, tenant, session, bytes, blocker);
    }

    private boolean recoveryActive(String tenant, String session) {
        boolean locking = TransactionSynchronizationManager.isActualTransactionActive();
        return !jdbc.query(
                        "SELECT w.operation_ref FROM ma_operation_work w JOIN ma_operation o ON"
                            + " o.operation_ref = w.operation_ref WHERE w.tenant_id = ? AND"
                            + " w.session_id = ? AND w.work_kind = 'SESSION' AND o.operation_kind ="
                            + " 'WORKSPACE_RECOVERY' AND o.state IN ('CAPTURING', 'VERIFYING')"
                            + " LIMIT 1"
                                + (locking ? " FOR UPDATE" : ""),
                (row, index) -> row.getString(1), tenant, session).isEmpty();
    }

    private long count(String sql, Object... args) { return jdbc.queryForObject(sql, Long.class, args); }
    static long number(Map<String, Object> row, String field) { return ((Number) row.get(field)).longValue(); }
    static boolean flag(Map<String, Object> row, String field) {
        Object value = row.get(field);
        return Boolean.TRUE.equals(value) || value instanceof Number number && number.intValue() != 0;
    }
    static ManagedAgentException retired() {
        return new ManagedAgentException(409, "tool_output_session_retired",
                "The Session output is permanently retired.");
    }
}
