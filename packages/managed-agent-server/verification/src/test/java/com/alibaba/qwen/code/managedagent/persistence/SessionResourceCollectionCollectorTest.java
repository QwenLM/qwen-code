package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.ExtensionRecordJournal;
import com.alibaba.qwen.code.managedagent.MySqlLockProbe;
import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.contracts.session.DelegationOrigin;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.OperationKind;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Duration;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

public class SessionResourceCollectionCollectorTest extends ToolPublicationRetentionFixture {
    private static final String CONTENT = "managed-tool-result-content";
    private static final String PAGE = "managed-tool-result-page";
    private static final String MANIFEST = "managed-tool-result-manifest";
    private static final ObjectMapper MEDIA_JSON = new ObjectMapper();
    private static final String MEDIA_TOKEN = "media-writer-token-0123456789abcdef";

    private String resScope;
    private String token;
    @TempDir
    private Path mediaDirectory;

    @Test
    void mysqlWakeHonorsGraceAndSkipsUnknownOrExternalSessions() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[] {1});
        retire();
        var properties = new ManagedAgentProperties();
        var collector = SessionResourceCollectionCollector.mysqlOnly(jdbc, manager, properties);
        collector.wake("unknown-tenant", "unknown-session");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tenant_guard WHERE tenant_id = 'unknown-tenant'",
                Long.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = 'unknown-tenant'",
                Long.class)).isZero();

        collector.wake(tenant, session);
        assertThat(ledger().get("gc_blocker")).isEqualTo("grace_period");
        assertThat(ledger().get("gc_generation")).isEqualTo(0L);
        properties.getToolPublication().setDeletionGrace(Duration.ZERO);
        jdbc.update("UPDATE ma_operation SET available_at = 0 WHERE operation_kind = 'SESSION_RESOURCE_GC'");
        collector.wake(tenant, session);
        assertThat(ledger().get("gc_blocker")).isEqualTo("external_storage_present");
        assertThat(ledger().get("gc_generation")).isEqualTo(0L);
        assertThat(rows()).singleElement().satisfies(row -> assertThat(row.get("inline_bytes")).isNotNull());
    }

    @Test
    void cleanupDebtSurvivesUntilItsNativeJournalIsPermanentlyCollected() {
        initSession();
        head(session);
        jdbc.update("UPDATE ma_session_head SET compacted_through_revision = 0");
        byte[] bytes = "cleanup descriptor".getBytes(java.nio.charset.StandardCharsets.UTF_8);
        publish("cleanup", "hosted-turn-cleanup", bytes);
        jdbc.update("INSERT INTO ma_resource_ref (owner_kind, owner_ref,"
                + " owner_revision, tenant_id, workspace_id, session_id,"
                + " journal_revision, resource_id, gmt_create) VALUES ('JOURNAL', ?, 1, ?,"
                + " 'workspace-1', ?, 1, 'cleanup', 0)", resScope, tenant, session);
        jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id,"
                + " journal_revision, command_ref, transaction_id, operation, command_id,"
                + " content_digest, first_sequence, last_sequence, event_count, writer_generation,"
                + " writer_id, writer_token_hash, activation_epoch, record_encoding, record_bytes,"
                + " byte_length, record_digest, gmt_create) VALUES (?, 'workspace-1', ?, 1, ?,"
                + " 'tx', 'hostedCleanup', 'cleanup', ?, 1, 1, 1, 1, 'writer', ?, 1, 'jsonl', ?, ?, ?, 0)",
                tenant, session, com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.commandRef("hostedCleanup", "cleanup"),
                "d".repeat(64), "e".repeat(64), bytes,
                bytes.length, ToolPublicationContract.sha256(bytes));
        jdbc.update("INSERT INTO ma_resource_ref (owner_kind, owner_ref,"
                + " owner_revision, runtime_binding_id, tenant_id, workspace_id,"
                + " session_id, journal_revision, resource_id, gmt_create) VALUES ("
                + " 'HOSTED_CLEANUP', ?, 7, ?, ?, 'workspace-1', ?, 1, 'cleanup', 0)",
                com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.ref(
                        com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.OWNER_REF_BYTES, "cleanup"),
                "binding", tenant, session);
        retire();
        var collector = collector(true, Duration.ZERO);
        assertThat(collector.runOnce()).isTrue();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx", Long.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref"
                + " WHERE owner_kind = 'HOSTED_CLEANUP'", Long.class)).isEqualTo(1);
        assertThat(rows()).singleElement().satisfies(row -> assertThat(row.get("inline_bytes")).isNotNull());
        assertThat(collector.runOnce()).isTrue();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref"
                + " WHERE owner_kind = 'HOSTED_CLEANUP'", Long.class)).isZero();
        assertThat(rows()).singleElement().satisfies(row -> assertThat(row.get("inline_bytes")).isNotNull());
        assertThat(collector.runOnce()).isTrue();
        assertThat(rows()).singleElement().satisfies(row -> assertThat(row.get("inline_bytes")).isNull());
        assertThat(((Number) ledger().get("collected_bytes")).longValue()).isEqualTo(bytes.length);
        assertThat(jdbc.queryForObject("SELECT is_resource_gc_completed FROM ma_session WHERE"
                + " tenant_id = ? AND session_id = ?", Boolean.class, tenant, session)).isTrue();
    }

    @Test
    void retirementInventoryCompletionIsAtomicWithVerifiedGcSettlement() {
        initSession();
        head(session);
        jdbc.update(
                "UPDATE ma_session_head SET journal_revision = 2, compacted_through_revision = 1"
                        + " WHERE tenant_id = ? AND session_id = ?",
                tenant, session);
        retire();
        var collector = collector(true, Duration.ZERO);
        assertThatThrownBy(collector::runOnce).isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("journal collection is incomplete");
        assertThat(jdbc.queryForObject(
                                "SELECT is_resource_gc_completed FROM ma_session WHERE tenant_id = ?"
                                        + " AND session_id = ?",
                Boolean.class, tenant, session)).isFalse();
        assertThat(jdbc.queryForObject(
                                "SELECT state FROM ma_operation WHERE operation_kind ="
                                    + " 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isNotEqualTo("SUCCEEDED");
        jdbc.update(
                "UPDATE ma_session_head SET compacted_through_revision = journal_revision WHERE"
                        + " tenant_id = ? AND session_id = ?",
                tenant, session);
        jdbc.update(
                "UPDATE ma_operation SET available_at = 0, claim_until = NULL WHERE operation_kind"
                        + " = 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?",
                tenant, session);
        assertThat(collector.runOnce()).isTrue();
        assertThat(jdbc.queryForObject(
                                "SELECT is_resource_gc_completed FROM ma_session WHERE tenant_id = ?"
                                        + " AND session_id = ?",
                Boolean.class, tenant, session)).isTrue();
        assertThat(jdbc.queryForObject(
                                "SELECT state FROM ma_operation WHERE operation_kind ="
                                    + " 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isEqualTo("SUCCEEDED");
        assertThat(jdbc.queryForObject(
                                "SELECT journal_revision FROM ma_session_head WHERE tenant_id = ?"
                                        + " AND session_id = ?", Long.class, tenant, session))
                .isEqualTo(2);
    }

    @Test
    void retirementClearsTheBootEpochThatItsCompletionCheckRefuses() {
        initSession();
        head(session);
        jdbc.update("UPDATE ma_session_head SET writer_boot_epoch = 1 WHERE tenant_id = ? AND session_id = ?",
                tenant, session);
        retire();
        assertThat(collector(true, Duration.ZERO).runOnce()).isTrue();
        assertThat(jdbc.queryForObject("SELECT is_resource_gc_completed FROM ma_session WHERE tenant_id = ?"
                + " AND session_id = ?", Boolean.class, tenant, session)).isTrue();
    }

    @Test
    void collectionWaitsForJournalPackPutClosureAndDeletion() {
        initSession();
        head(session);
        byte[] bytes = new byte[1];
        jdbc.update("INSERT INTO ma_journal_pack (pack_id, tenant_id, workspace_id, session_id,"
                        + " from_revision, through_revision, manifest_resource_ref, object_key, state, byte_length, sha256,"
                        + " builder_id, gmt_create, gmt_modified) VALUES ('retired-pack', ?, 'workspace-1', ?, 1, 1, '"
                        + com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.resourceRef(tenant, session, "manifest") + "',"
                        + " 'retired-key', 'BUILDING', 1, ?, 'builder', 1, 1)", tenant, session, ToolPublicationContract.sha256(bytes));
        retire();
        var collector = collector(true, Duration.ZERO);
        assertThat(collector.runOnce()).isTrue();
        assertThat(collector.runOnce()).isTrue();
        assertThat(jdbc.queryForObject("SELECT phase FROM ma_operation WHERE operation_kind = 'SESSION_RESOURCE_GC'"
                + " AND tenant_id = ? AND session_id = ?", String.class, tenant, session)).isEqualTo("WAITING_JOURNAL_PACKS");
        assertThat(jdbc.queryForObject("SELECT is_resource_gc_completed FROM ma_session WHERE tenant_id = ?"
                + " AND session_id = ?", Boolean.class, tenant, session)).isFalse();
        var objects = org.mockito.Mockito.mock(com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore.class);
        org.mockito.Mockito.when(objects.open(org.mockito.Mockito.eq("retired-key"), org.mockito.Mockito.any(Runnable.class)))
                .thenReturn(new java.io.ByteArrayInputStream(bytes));
        assertThat(new JournalPackTransactions(jdbc, objects).collectOrphans(0)).isEqualTo(1);
        org.mockito.Mockito.verify(objects).deleteIfPresent("retired-key");
        jdbc.update("UPDATE ma_operation SET available_at = 0 WHERE operation_kind = 'SESSION_RESOURCE_GC'"
                + " AND tenant_id = ? AND session_id = ?", tenant, session);
        assertThat(collector.runOnce()).isTrue();
        assertThat(jdbc.queryForObject("SELECT is_resource_gc_completed FROM ma_session WHERE tenant_id = ?"
                + " AND session_id = ?", Boolean.class, tenant, session)).isTrue();
    }

    private void initSession() {
        resScope = com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.ref(
                com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.OWNER_REF_BYTES, tenant, session);
        token = "a".repeat(32);
    }

    private void head(String sessionId) {
        jdbc.update(
                "INSERT INTO ma_session_head (head_kind, tenant_id, harness_session_id, workspace_id, session_id, state, writer_generation, writer_id, writer_lease_until, lease_token_hash, journal_revision, committed_sequence, last_commit_digest, activation_epoch, compacted_through_revision, recovery_status, gmt_create, gmt_modified) VALUES ('MANAGED_SESSION', ?, ?, 'workspace-1', ?, 'SEALED', 1, 'original', 946684800000, ?, 1, 1, ?, 1, 1, 'READY', " + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")", tenant, sessionId, sessionId, "a".repeat(64), "b".repeat(64));
    }

    private void publish(String resourceId, String kind, byte[] bytes) {
        publish(resourceId, kind, bytes, "PUBLISHED", "MYSQL_INLINE");
    }

    private void publish(String resourceId, String kind, byte[] bytes, String state, String storage) {
        publish(resourceId, kind, bytes, state, storage, 1);
    }

    private void publish(String resourceId, String kind, byte[] bytes, String state, String storage,
            int schemaVersion) {
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind, schema_version, byte_length, sha256, storage_kind, inline_bytes, object_key, publish_command_id, state, gmt_create, last_verified_at) VALUES (?, 'workspace-1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, " + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                tenant, session, resourceId, kind, schemaVersion, bytes.length,
                ToolPublicationContract.sha256(bytes), storage, bytes,
                "TOOL_PUBLICATION".equals(storage) ? "object-" + resourceId : null, resourceId, state);
    }

    private void reference(String resourceId) {
        jdbc.update(
                "INSERT INTO ma_resource_ref (owner_kind, owner_ref, owner_revision, tenant_id, workspace_id, session_id, journal_revision, resource_id, gmt_create) VALUES ('JOURNAL', ?, 1, ?, 'workspace-1', ?, 1, ?, " + ManagedSchemaTime.SQL_NOW + ")", resScope, tenant, session, resourceId);
    }

    private void seedLedger() {
        seedLedger(session);
    }

    private void seedLedger(String targetSession) {
        String id = "session-resources-" + targetSession;
        long now = ToolPublicationRetentionStore.now(jdbc);
        jdbc.update(
                "INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind, tenant_id, session_id, target_kind, target_id, request_digest, request_json, phase, state, gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, ?, 'SESSION_RESOURCE_GC', ?, ?, 'SESSION', ?, ?, '{}', 'COLLECTING', 'PENDING', ?, ?)",
                com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.operationRef(
                        OperationKind.SESSION_RESOURCE_GC.name(), tenant, "SESSION", targetSession, targetSession, id), targetSession, id,
                tenant, targetSession, targetSession, ManagedSchemaKeys.key(id), now, now);
    }

    private void recovery(String id, String state) {
        recovery(jdbc, id, state);
    }

    private void recovery(JdbcTemplate target, String id, String state) {
        String op = addRecoveryOperation(target, id, state);
        target.update(
                "INSERT INTO ma_operation_work (operation_ref, work_kind, target_id, tenant_id, session_id, state, payload_json, gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, ?, ?, 'PENDING', '{}', 0, 0)", op, session, tenant, session);
    }

    private String addRecoveryOperation(JdbcTemplate target, String id, String state) {
        String op = com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.operationRef(
                OperationKind.WORKSPACE_RECOVERY.name(), tenant, "SESSION", session, "storage-1", id);
        long now = ToolPublicationRetentionStore.now(target);
        target.update(
                "INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind, tenant_id, session_id, target_kind, target_id, request_digest, request_json, phase, state, gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, ?, 'WORKSPACE_RECOVERY', ?, ?, 'STORAGE', ?, ?, '{}', 'CAPTURE', ?, ?, ?)",
                op, session, id, tenant, session, "storage-1", "a".repeat(64), state, now, now);
        return op;
    }

    private void childRelayRow(String kind, String state) {
        long now = ToolPublicationRetentionStore.now(jdbc);
        jdbc.update(
                "INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind, tenant_id, session_id, target_kind, target_id, request_digest, request_json, phase, state, gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, 'run-1', ?, ?, ?, 'CHILD_RUN', ?, ?, '{}', 'STARTING', ?, ?, ?)",
                com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.operationRef(
                        kind, tenant, "SESSION", session, "run-1", "run-1"), session, kind, tenant, session, "run-1", "a".repeat(64), state, now, now);
    }

    private void tombstone(String id, String operation, long time) {
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, session_kind, retirement_operation_id, retirement_generation, retired_at, gmt_create, gmt_modified) VALUES (?, ?, 'CONTROL', ?, 1, ?, ?, ?)", tenant, id,
                operation, time, time, time);
    }

    private SessionResourceCollectionCollector collector(boolean enabled, Duration grace) {
        var props = new ManagedAgentProperties();
        props.getToolPublication().setGcEnabled(enabled);
        props.getToolPublication().setDeletionGrace(grace);
        return new SessionResourceCollectionCollector(jdbc, manager, props);
    }

    private Map<String, Object> ledger() {
        var row = jdbc.queryForMap(
                        "SELECT *, claim_until AS claim_until_epoch FROM ma_operation WHERE operation_kind = 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?", tenant, session);
        var progress = row.get("result_json") == null ? new ObjectMapper().createObjectNode()
                : JdbcManagedToolResultStore.parse((String) row.get("result_json"));
        row.put("collected_bytes", progress.path("collectedBytes").asLong());
        row.put("gc_cursor", progress.path("cursor").asText(""));
        row.put("collected_at", row.get("completed_at"));
        row.put("gc_owner", row.get("claim_owner"));
        row.put("gc_generation", row.get("claim_generation"));
        row.put("gc_blocker", row.get("failure_code"));
        row.put("gc_next_at", row.get("available_at"));
        return row;
    }

    private long countLedgers() {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation"
                + " WHERE operation_kind = 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?", Long.class, tenant, session);
    }

    private List<Map<String, Object>> rows() {
        return jdbc.queryForList("SELECT resource_id, state, inline_bytes FROM ma_resource"
                + " WHERE tenant_id = ? AND session_id = ? ORDER BY resource_id", tenant, session);
    }

    @Test
    void collectsRetiredStreamCaptureByteExact() {
        initSession();
        head(session);
        publish("b-manifest", MANIFEST, new byte[100]);
        publish("a-segment-1", CONTENT, new byte[1024]);
        publish("c-page", PAGE, new byte[256]);
        retire();
        var collector = collector(true, Duration.ZERO);
        assertThat(collector.runOnce()).isTrue();
        assertThat(rows()).allSatisfy(row -> {
            assertThat(row.get("state")).isEqualTo("COLLECTED");
            assertThat(row.get("inline_bytes")).isNull();
        });
        var ledger = ledger();
        assertThat(((Number) ledger.get("collected_bytes")).longValue()).isEqualTo(1024 + 100 + 256);
        assertThat(ledger.get("collected_at")).isNotNull();
        assertThat(ledger.get("gc_owner")).isNull();
        assertThat(ledger.get("gc_blocker")).isNull();
        assertThat(collector.runOnce()).isFalse();
    }

    @Test
    void gcDisabledKeepsBytesAndLedger() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        retire();
        assertThat(collector(false, Duration.ZERO).runOnce()).isFalse();
        assertThat(countLedgers()).isEqualTo(1);
        assertThat(ledger()).containsEntry("state", "PENDING").containsEntry("gc_owner", null)
                .containsEntry("gc_cursor", "").containsEntry("collected_bytes", 0L);
        assertThat(rows().getFirst().get("inline_bytes")).isNotNull();
    }

    @Test
    void untombstonedSessionNeverStartsCollection() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        assertThat(collector(true, Duration.ZERO).runOnce()).isFalse();
        assertThat(countLedgers()).isZero();
        assertThat(rows().getFirst().get("state")).isEqualTo("PUBLISHED");
    }

    @Test
    void recoveryProtectedBlockerRechecksAfterADay() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        retire();
        jdbc.update("UPDATE ma_session SET is_recovery_protected = TRUE"
                + " WHERE tenant_id = ? AND session_id = ?", tenant, session);
        var collector = collector(true, Duration.ZERO);
        assertThat(collector.runOnce()).isFalse();
        var ledger = ledger();
        assertThat(ledger.get("gc_blocker")).isEqualTo("recovery_protected");
        long now = System.currentTimeMillis();
        assertThat(((Number) ledger.get("gc_next_at")).longValue())
                .isBetween(now + Duration.ofHours(24).toMillis() - 10_000, now + Duration.ofHours(24).toMillis() + 60_000);
        assertThat(rows().getFirst().get("inline_bytes")).isNotNull();
    }

    @Test
    void gracePeriodBlockerDefersToRetiredAtPlusGrace() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        retire();
        var collector = collector(true, Duration.ofHours(24));
        assertThat(collector.runOnce()).isFalse();
        var ledger = ledger();
        long retiredAt = jdbc.queryForObject("SELECT retired_at FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, session);
        assertThat(ledger.get("gc_blocker")).isEqualTo("grace_period");
        assertThat(((Number) ledger.get("gc_next_at")).longValue())
                .isEqualTo(retiredAt + Duration.ofHours(24).toMillis());
        assertThat(rows().getFirst().get("state")).isEqualTo("PUBLISHED");
    }

    @Test
    void liveHeadBlocksCollection() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        retire();
        jdbc.update("UPDATE ma_session_head SET state = 'ACTIVE'"
                + " WHERE tenant_id = ? AND session_id = ?", tenant, session);
        assertThat(collector(true, Duration.ZERO).runOnce()).isFalse();
        var ledger = ledger();
        assertThat(ledger.get("gc_blocker")).isEqualTo("session_head_live");
        long nowMillis = System.currentTimeMillis();
        assertThat(((Number) ledger.get("gc_next_at")).longValue())
                .isBetween(nowMillis + 50_000, nowMillis + 70_000);
        assertThat(rows().getFirst().get("inline_bytes")).isNotNull();
    }

    @Test
    void activeReaderLeaseCapsTheRetryAtTheClaimInterval() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        var lease = retention.read(key);
        retire();
        var collector = collector(true, Duration.ZERO);
        assertThat(collector.runOnce()).isFalse();
        var blocked = ledger();
        assertThat(blocked.get("gc_blocker")).isEqualTo("reader_active");
        long nowMillis = System.currentTimeMillis();
        assertThat(((Number) blocked.get("gc_next_at")).longValue())
                .isBetween(nowMillis + 50_000, nowMillis + 70_000);
        assertThat(rows().getFirst().get("inline_bytes")).isNotNull();
        lease.close();
        jdbc.update("UPDATE ma_operation SET available_at = 0"
                + " WHERE operation_kind = 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?", tenant, session);
        assertThat(collector.runOnce()).isTrue();
        assertThat(rows().getFirst().get("state")).isEqualTo("COLLECTED");
        assertThat(ledger().get("gc_blocker")).isNull();
    }

    @Test
    void claimHoldsWhenALeaseCommitsWhileItWaitsOnTheHeadLock() throws Exception {
        // MySQL-only witness (R2-1 sibling check): a lease committed while claim()
        // waits on the head lock must not let it lease the operation. A live
        // Session is fenced by blocker()'s first check (session_not_retired), so
        // the lease probe is never reached and the early read view is harmless.
        assumeTrue(isMySql());
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        try (var seed = retention.read(key)) {
            // create the live root, then drop the seed lease
        }
        seedLedger();
        jdbc.update("UPDATE ma_operation SET available_at = 0 WHERE operation_kind ="
                + " 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?", tenant, session);
        var collector = collector(true, Duration.ZERO);
        try (Connection holder = dataSource().getConnection();
                var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            holder.setAutoCommit(false);
            JdbcTemplate holderJdbc = new JdbcTemplate(new SingleConnectionDataSource(holder, true));
            ToolPublicationRetentionStore.lockSessionHeadWithoutGuard(holderJdbc, tenant, session);
            Future<Boolean> run = executor.submit(collector::runOnce);
            MySqlLockProbe.awaitLockWaits(jdbc, jdbc.queryForObject("SELECT DATABASE()", String.class), 1,
                    "claim behind the reader's root/head lock");
            holderJdbc.update("INSERT INTO ma_read_lease (lease_id, tenant_id, session_id,"
                            + " retirement_generation, expires_at) VALUES (?, ?, ?, 0, ?)",
                    UUID.randomUUID().toString(), tenant,
                    session,
                    ToolPublicationRetentionStore.now(holderJdbc) + 120_000);
            holder.commit();
            assertThat(run.get(10, TimeUnit.SECONDS)).isFalse();
            assertThat(ledger().get("gc_blocker")).isEqualTo("session_not_retired");
            assertThat(jdbc.queryForObject("SELECT state FROM ma_operation WHERE operation_kind ="
                    + " 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?", String.class, tenant, session))
                    .isNotEqualTo("LEASED");
        }
    }

    @Test
    void claimSeesALeaseThatPredatesRetirementDespiteTheEarlyView() throws Exception {
        // MySQL-only witness: a retired Session's lease predates retirement and so
        // predates the view fixed by the consistent probe; blocker() still sees it
        // (reader_active) even though the view was fixed before the head lock.
        // Retired Sessions admit no new or renewed lease, so none can appear in the
        // wait window — the fence that distinguishes claim() from collect().
        assumeTrue(isMySql());
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        var lease = retention.read(key);
        retire();
        jdbc.update("UPDATE ma_operation SET available_at = 0 WHERE operation_kind ="
                + " 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?", tenant, session);
        var collector = collector(true, Duration.ZERO);
        try (Connection holder = dataSource().getConnection();
                var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            holder.setAutoCommit(false);
            JdbcTemplate holderJdbc = new JdbcTemplate(new SingleConnectionDataSource(holder, true));
            ToolPublicationRetentionStore.lockSessionHeadWithoutGuard(holderJdbc, tenant, session);
            Future<Boolean> run = executor.submit(collector::runOnce);
            MySqlLockProbe.awaitLockWaits(jdbc, jdbc.queryForObject("SELECT DATABASE()", String.class), 1,
                    "claim behind the reader's root/head lock");
            holder.commit();
            assertThat(run.get(10, TimeUnit.SECONDS)).isFalse();
            assertThat(ledger().get("gc_blocker")).isEqualTo("reader_active");
            assertThat(jdbc.queryForObject("SELECT state FROM ma_operation WHERE operation_kind ="
                    + " 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?", String.class, tenant, session))
                    .isNotEqualTo("LEASED");
        } finally {
            lease.close();
        }
    }

    private boolean isMySql() throws SQLException {
        try (Connection connection = dataSource().getConnection()) {
            return connection.getMetaData().getDatabaseProductName()
                    .toLowerCase(java.util.Locale.ROOT).contains("mysql");
        }
    }

    @Test
    void soonExpiringReadLeaseSchedulesItsOwnInstant() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        var lease = retention.read(key);
        retire();
        long near = ToolPublicationRetentionStore.now(jdbc) + 20_000;
        jdbc.update("UPDATE ma_read_lease SET expires_at = ? WHERE tenant_id = ?", near,
                tenant);
        assertThat(collector(true, Duration.ZERO).runOnce()).isFalse();
        var blocked = ledger();
        assertThat(blocked.get("gc_blocker")).isEqualTo("reader_active");
        assertThat(((Number) blocked.get("gc_next_at")).longValue()).isEqualTo(near);
        assertThat(rows().getFirst().get("inline_bytes")).isNotNull();
        lease.close();
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"CAPTURING", "VERIFYING"})
    void inFlightRecoveryHoldsCollectionUntilTheOperationTerminates(String state) {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        retire();
        recovery("op-recovery", state);
        var collector = collector(true, Duration.ZERO);
        assertThat(collector.runOnce()).isFalse();
        var blocked = ledger();
        assertThat(blocked.get("gc_blocker")).isEqualTo("recovery_active");
        long nowMillis = System.currentTimeMillis();
        assertThat(((Number) blocked.get("gc_next_at")).longValue())
                .isBetween(nowMillis + 50_000, nowMillis + 70_000);
        assertThat(rows().getFirst().get("inline_bytes")).isNotNull();
        jdbc.update(
                "UPDATE ma_operation SET state = ? WHERE operation_kind = 'WORKSPACE_RECOVERY' AND"
                        + " operation_id = 'op-recovery'",
                "CAPTURING".equals(state) ? "SEALED" : "VERIFIED");
        jdbc.update("UPDATE ma_operation SET available_at = 0"
                + " WHERE operation_kind = 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?", tenant, session);
        assertThat(collector.runOnce()).isTrue();
        assertThat(rows().getFirst().get("state")).isEqualTo("COLLECTED");
        assertThat(ledger().get("gc_blocker")).isNull();
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"done", "orphaned", "unknown"})
    void aChildStartHoldsCollectionOnlyUntilTheRelayClassifiesIt(String classification) {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        retire();
        childRelayRow("CHILD_SESSION_START", "watching");
        var collector = collector(true, Duration.ZERO);
        assertThat(collector.runOnce()).isFalse();
        assertThat(ledger().get("gc_blocker")).isEqualTo("child_start_unresolved");
        assertThat(rows().getFirst().get("inline_bytes")).isNotNull();
        // Every classification is terminal: an `unknown` walk (#14165 FG10d) is never rewritten,
        // so it releases the parent as `done` does, even beside a close a host without close
        // capability still owes on its own row.
        jdbc.update("UPDATE ma_operation SET state = ? WHERE operation_kind = 'CHILD_SESSION_START'"
                + " AND tenant_id = ? AND session_id = ?", classification, tenant, session);
        if (!"orphaned".equals(classification)) {
            childRelayRow("CHILD_SESSION_CLOSE", "close_debt");
        }
        jdbc.update("UPDATE ma_operation SET available_at = 0"
                + " WHERE operation_kind = 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?", tenant, session);
        assertThat(collector.runOnce()).isTrue();
        assertThat(rows().getFirst().get("state")).isEqualTo("COLLECTED");
        assertThat(ledger().get("gc_blocker")).isNull();
    }

    @Test
    void anOpenDelegationHoldsCollectionLikeAChildStart() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        retire();
        JdbcSessionDelegationStore.recordTarget(jdbc, tenant, new DelegationOrigin(session, "run-1", Set.of()),
                "actor", "target", "turn");
        jdbc.update("UPDATE ma_operation SET available_at = 0 WHERE tenant_id = ? AND session_id = ?", tenant, session);
        var collector = collector(true, Duration.ZERO);
        assertThat(collector.runOnce()).isFalse();
        assertThat(ledger().get("gc_blocker")).isEqualTo("child_start_unresolved");

        var delegations = new JdbcSessionDelegationStore(jdbc);
        delegations.finish(delegations.claim(tenant, session, "run-1", "relay", 1_000), "relay", "orphaned");
        jdbc.update("UPDATE ma_operation SET available_at = 0"
                + " WHERE operation_kind = 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?", tenant, session);
        assertThat(collector.runOnce()).isTrue();
        assertThat(rows().getFirst().get("state")).isEqualTo("COLLECTED");
    }

    @Test
    void recoveryRegisteringInTheClaimPageGapDefersCollection() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        retire();
        var collector = collector(true, Duration.ZERO);
        var claim = collector.claim();
        assertThat(claim).isNotNull();
        // The registration commits after claim()'s transaction and before page().
        recovery("op-late", "CAPTURING");
        assertThat(collector.collect(claim)).isFalse();
        assertThat(rows().getFirst().get("state")).isEqualTo("PUBLISHED");
        assertThat(rows().getFirst().get("inline_bytes")).isNotNull();
        var deferred = ledger();
        assertThat(deferred.get("collected_at")).isNull();
        assertThat(deferred.get("gc_blocker")).isEqualTo("collection_retry");
        jdbc.update(
                "UPDATE ma_operation SET state = 'SEALED' WHERE operation_kind ="
                        + " 'WORKSPACE_RECOVERY' AND operation_id = 'op-late'");
        jdbc.update("UPDATE ma_operation SET available_at = 0"
                + " WHERE operation_kind = 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?", tenant, session);
        assertThat(collector.runOnce()).isTrue();
        assertThat(rows().getFirst().get("state")).isEqualTo("COLLECTED");
    }

    @Test
    void uncommittedRecoveryRegistrationHoldsThePageUntilItCommits() throws Exception {
        String product;
        try (var connection = jdbc.getDataSource().getConnection()) {
            product = connection.getMetaData().getDatabaseProductName();
        }
        // Only InnoDB has the next-key and record locks this pins; H2 neither blocks nor sees the
        // insert.
        org.junit.jupiter.api.Assumptions.assumeTrue(product.equals("MySQL") || product.equals("MariaDB"));
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        retire();
        var collector = collector(true, Duration.ZERO);
        var claim = collector.claim();
        assertThat(claim).isNotNull();
        try (var registrar = jdbc.getDataSource().getConnection();
                var pages = java.util.concurrent.Executors.newSingleThreadExecutor()) {
            // A registration in flight: its pin row is inserted but not committed when the page
            // runs.
            registrar.setAutoCommit(false);
            recovery(new ManagedSchemaJdbcTemplate(new org.springframework.jdbc.datasource.SingleConnectionDataSource(registrar, true)),
                    "op-inflight", "CAPTURING");
            var page = pages.submit(() -> collector.collect(claim));
            Thread.sleep(1000);
            // The locking re-check waits on the uncommitted pin; a plain read would not see it and
            // collect.
            assertThat(page.isDone()).isFalse();
            registrar.commit();
            assertThat(page.get(30, java.util.concurrent.TimeUnit.SECONDS)).isFalse();
        }
        assertThat(rows().getFirst().get("state")).isEqualTo("PUBLISHED");
        assertThat(rows().getFirst().get("inline_bytes")).isNotNull();
        assertThat(ledger().get("gc_blocker")).isEqualTo("collection_retry");
    }

    @Test
    void pageGapLockHoldsARegistrationEvenOnAReadCommittedPool() throws Exception {
        String product;
        try (var connection = jdbc.getDataSource().getConnection()) {
            product = connection.getMetaData().getDatabaseProductName();
        }
        // Gap locks exist only on InnoDB, and only under REPEATABLE READ.
        org.junit.jupiter.api.Assumptions.assumeTrue(product.equals("MySQL") || product.equals("MariaDB"));
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        retire();
        // A pool whose connections default to READ COMMITTED, as many managed MySQL services ship.
        var readCommitted = new org.springframework.jdbc.datasource.DelegatingDataSource(jdbc.getDataSource()) {
            @Override public java.sql.Connection getConnection() throws java.sql.SQLException {
                var connection = super.getConnection();
                connection.setTransactionIsolation(java.sql.Connection.TRANSACTION_READ_COMMITTED);
                return connection;
            }
        };
        var dropReached = new java.util.concurrent.CountDownLatch(1);
        var paused = new ManagedSchemaJdbcTemplate(readCommitted) {
            @Override public int update(String sql, Object... args) {
                if (sql.startsWith("UPDATE ma_resource SET state = 'COLLECTED'")) {
                    dropReached.countDown();
                    try {
                        Thread.sleep(1500);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                }
                return super.update(sql, args);
            }
        };
        var props = new ManagedAgentProperties();
        props.getToolPublication().setGcEnabled(true);
        props.getToolPublication().setDeletionGrace(Duration.ZERO);
        var collector = new SessionResourceCollectionCollector(paused,
                new org.springframework.jdbc.datasource.DataSourceTransactionManager(readCommitted), props);
        var claim = collector.claim();
        assertThat(claim).isNotNull();
        try (var pages = java.util.concurrent.Executors.newSingleThreadExecutor()) {
            // The page passes its re-check first and holds its transaction just before the byte
            // drop.
            var page = pages.submit(() -> collector.collect(claim));
            assertThat(dropReached.await(30, java.util.concurrent.TimeUnit.SECONDS)).isTrue();
            long started = System.nanoTime();
            recovery("op-after", "CAPTURING");
            long waitedMillis = (System.nanoTime() - started) / 1_000_000;
            // The pin could not be written until the page committed its byte drop: the page's gap
            // lock
            // serialized it, so no registration can pin bytes that are being dropped.
            assertThat(page.get(30, java.util.concurrent.TimeUnit.SECONDS)).isTrue();
            assertThat(waitedMillis).isGreaterThanOrEqualTo(1000);
        }
    }

    @Test
    void collectorTransactionsPinRepeatableRead() {
        initSession();
        seedLedger();
        var isolations = new java.util.ArrayList<Integer>();
        var recording = new org.springframework.jdbc.datasource.DataSourceTransactionManager(jdbc.getDataSource()) {
            @Override protected void doBegin(Object transaction,
                    org.springframework.transaction.TransactionDefinition definition) {
                isolations.add(definition.getIsolationLevel());
                super.doBegin(transaction, definition);
            }
        };
        var props = new ManagedAgentProperties();
        props.getToolPublication().setGcEnabled(true);
        props.getToolPublication().setDeletionGrace(Duration.ZERO);
        new SessionResourceCollectionCollector(jdbc, recording, props).claim();
        // H2 cannot observe the gap locks this pin enables, so assert the requested isolation
        // directly; the InnoDB-observable half is the MySQL-only pair above.
        assertThat(isolations).isNotEmpty().allSatisfy(level -> assertThat(level)
                .isEqualTo(org.springframework.transaction.TransactionDefinition.ISOLATION_REPEATABLE_READ));
    }

    @Test
    void scheduledTickAbsorbsATransientFailureIntoAWarnAndTheRetryBlocker() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        retire();
        var failing = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override public int update(String sql, Object... args) {
                if (sql.startsWith("UPDATE ma_resource SET state = 'COLLECTED'")) {
                    throw new org.springframework.dao.DataAccessResourceFailureException("injected page failure");
                }
                return super.update(sql, args);
            }
        };
        var props = new ManagedAgentProperties();
        props.getToolPublication().setGcEnabled(true);
        props.getToolPublication().setDeletionGrace(Duration.ZERO);
        var collector = new SessionResourceCollectionCollector(failing, manager, props);
        var logger = (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory
                .getLogger(SessionResourceCollectionCollector.class);
        var appender = new ch.qos.logback.core.read.ListAppender<ch.qos.logback.classic.spi.ILoggingEvent>();
        appender.start();
        logger.addAppender(appender);
        try {
            collector.tick();
            assertThat(appender.list).singleElement().satisfies(event -> {
                assertThat(event.getLevel()).isEqualTo(ch.qos.logback.classic.Level.WARN);
                assertThat(event.getThrowableProxy()).isNotNull();
            });
            var ledger = ledger();
            assertThat(ledger.get("gc_blocker")).isEqualTo("collection_retry");
            assertThat(rows().getFirst().get("state")).isEqualTo("PUBLISHED");
        } finally {
            logger.detachAppender(appender);
            appender.stop();
        }
    }

    @Test
    void completionSweepsExpiredReadLeases() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        jdbc.update("INSERT INTO ma_read_lease (lease_id, tenant_id, session_id,"
                + " retirement_generation, expires_at) VALUES ('expired-1', ?, ?, 0, 1)",
                tenant, session);
        retire();
        assertThat(collector(true, Duration.ZERO).runOnce()).isTrue();
        assertThat(ledger().get("collected_at")).isNotNull();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_read_lease"
                + " WHERE tenant_id = ? AND session_id = ?", Long.class,
                tenant, session)).isZero();
    }

    @Test
    void failedPageDefersWithCollectionRetryAndRethrows() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        retire();
        var failing = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override public int update(String sql, Object... args) {
                if (sql.startsWith("UPDATE ma_resource SET state = 'COLLECTED'")) {
                    throw new org.springframework.dao.DataAccessResourceFailureException("injected page failure");
                }
                return super.update(sql, args);
            }
        };
        var props = new ManagedAgentProperties();
        props.getToolPublication().setGcEnabled(true);
        props.getToolPublication().setDeletionGrace(Duration.ZERO);
        var collector = new SessionResourceCollectionCollector(failing, manager, props);
        assertThatThrownBy(collector::runOnce)
                .isInstanceOf(org.springframework.dao.DataAccessResourceFailureException.class);
        var ledger = ledger();
        assertThat(ledger.get("gc_owner")).isNull();
        assertThat(ledger.get("gc_blocker")).isEqualTo("collection_retry");
        long nowMillis = System.currentTimeMillis();
        assertThat(((Number) ledger.get("gc_next_at")).longValue())
                .isBetween(nowMillis + 50_000, nowMillis + 70_000);
        assertThat(rows().getFirst().get("state")).isEqualTo("PUBLISHED");
    }

    @Test
    void blockedFirstCandidateDoesNotStarveTheNext() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        var lease = retention.read(key);
        String other = "session-b";
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind, schema_version, byte_length, sha256, storage_kind, inline_bytes, publish_command_id, state, gmt_create, last_verified_at) VALUES (?, 'workspace-1', ?, 'segment', ?, 1, ?, ?, 'MYSQL_INLINE', ?, 'segment', 'PUBLISHED', " + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                tenant, other, CONTENT, 64, ToolPublicationContract.sha256(new byte[64]),
                new byte[64]);
        tx.executeWithoutResult(status -> {
            ToolPublicationRetentionStore.lockDeletion(jdbc, tenant, other);
            ToolPublicationRetentionStore.retire(jdbc, tenant, other, "delete-2");
        });
        retire();
        var collector = collector(true, Duration.ZERO);
        assertThat(collector.runOnce()).isTrue();
        try (lease) {
            assertThat(jdbc.queryForList("SELECT state, inline_bytes FROM ma_resource"
                    + " WHERE tenant_id = ? AND session_id = ?", tenant, other)).singleElement()
                    .satisfies(row -> assertThat(row.get("state")).isEqualTo("COLLECTED"));
            assertThat(collector.runOnce()).isFalse();
            assertThat(ledger().get("gc_blocker")).isEqualTo("reader_active");
        }
    }

    @Test
    void ledgerCreationCapsAtThirtyTwoSourceRowsPerScan() {
        initSession();
        head(session);
        long now = ToolPublicationRetentionStore.now(jdbc);
        for (int index = 1; index <= 33; index++) {
            String retired = String.format("stale-%02d", index);
            tombstone(retired, "purge-" + index, now - (34 - index) * 1000);
        }
        retire();
        collector(true, Duration.ZERO).runOnce();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'SESSION_RESOURCE_GC'",
                Long.class)).isEqualTo(33);
        assertThat(jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_operation c JOIN ma_session r ON"
                                        + " r.tenant_id = c.tenant_id AND"
                                        + " r.session_id = c.session_id WHERE"
                                        + " r.session_id = 'stale-33'", Long.class)).isZero();
    }

    @ParameterizedTest
    @ValueSource(strings = {"full", "short", "deleted-tail", "rollback"})
    void ledgerRepairFreezesRoundAndRevisitsGraceOrRolledBackRows(String mode) {
        int sessions = "short".equals(mode) ? 65 : 64;
        boolean rollback = "rollback".equals(mode);
        boolean deletedTail = "deleted-tail".equals(mode);
        long now = ToolPublicationRetentionStore.now(jdbc);
        for (int index = 0; index < sessions; index++) {
            String legacy = "legacy-" + index;
            tombstone(legacy, "purge-" + index, now - Duration.ofDays(2).toMillis() - (index + 1) * 1000);
            if (index > 0 && index < sessions - 1) {
                seedLedger(legacy);
            }
        }
        jdbc.update("UPDATE ma_session SET is_recovery_protected = TRUE WHERE tenant_id = ?", tenant);
        if (!rollback) {
            jdbc.update("UPDATE ma_session SET retired_at = ? WHERE tenant_id = ? AND session_id = ?", now, tenant, "legacy-0");
        }
        jdbc.update("UPDATE ma_operation SET state = 'SUCCEEDED', available_at = ? WHERE operation_kind = 'SESSION_RESOURCE_GC'",
                ManagedSchemaTime.NEVER_DUE_MILLIS);
        var ids = jdbc.queryForList("SELECT id FROM ma_session ORDER BY id", Long.class);
        assertThat(ids).hasSize(sessions);
        var pages = new java.util.ArrayList<List<Long>>();
        var bounds = new java.util.ArrayList<List<Object>>();
        var maxima = new java.util.ArrayList<Long>();
        var recording = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override public <T> T queryForObject(String sql, Class<T> type) {
                T value = super.queryForObject(sql, type);
                if (sql.equals("SELECT MAX(id) FROM ma_session")) {
                    maxima.add(((Number) value).longValue());
                }
                return value;
            }
            @Override public <T> List<T> query(String sql, RowMapper<T> mapper, Object... args) {
                var rows = super.query(sql, mapper, args);
                if (sql.contains("AS needs_ledger")) {
                    assertThat(sql).contains("WHERE id > ? AND id <= ? ORDER BY id LIMIT 32) s ORDER BY s.id");
                    assertThat(args).hasSize(3);
                    bounds.add(List.of(args[1], args[2]));
                    pages.add(rows.stream().map(row -> ((Number) ((Map<?, ?>) row).get("id")).longValue()).toList());
                }
                return rows;
            }
        };
        var props = new ManagedAgentProperties();
        props.getToolPublication().setGcEnabled(true);
        props.getToolPublication().setDeletionGrace(Duration.ofDays(1));
        var nanos = new java.util.concurrent.atomic.AtomicLong(Duration.ofMinutes(1).toNanos());
        var collector = new SessionResourceCollectionCollector(recording, manager, props, nanos::get);
        String firstScope = "legacy-0";
        tx.executeWithoutResult(status -> {
            assertThat(collector.runOnce()).isFalse();
            if (rollback) {
                assertThat(ledgerCount(firstScope)).isEqualTo(1);
                status.setRollbackOnly();
            }
        });
        assertThat(pages).containsExactly(ids.subList(0, 32));
        assertThat(bounds).containsExactly(List.of(0L, ids.getLast()));
        assertThat(ledgerCount(firstScope)).isZero();
        assertThat(ledgerCount("legacy-" + (sessions - 1))).isZero();
        jdbc.update("UPDATE ma_session SET retired_at = 1 WHERE tenant_id = ? AND session_id = ?", tenant, "legacy-0");
        assertThat(collector.runOnce()).isFalse();
        assertThat(pages).hasSize(1);
        assertThat(maxima).containsExactly(ids.getLast());
        if (deletedTail) {
            jdbc.update("DELETE FROM ma_session WHERE id > ?", ids.get(31));
        }
        int roundPages = (sessions + 31) / 32;
        for (int scan = 1; scan <= roundPages; scan++) {
            for (int index = 0; index < 32; index++) {
                String added = "new-" + scan + "-" + index;
                tombstone(added, "purge-" + added, now);
            }
            assertThat(maxima).containsExactly(ids.getLast());
            nanos.addAndGet(Duration.ofMinutes(1).toNanos());
            assertThat(collector.runOnce()).isFalse();
            if (scan < roundPages) {
                assertThat(maxima).containsExactly(ids.getLast());
                assertThat(bounds.getLast()).containsExactly(ids.get(scan * 32 - 1), ids.getLast());
                assertThat(pages.getLast()).isEqualTo(deletedTail ? List.of()
                        : ids.subList(scan * 32, Math.min((scan + 1) * 32, sessions)));
                assertThat(ledgerCount(firstScope)).isZero();
            }
        }
        long latest = jdbc.queryForObject("SELECT MAX(id) FROM ma_session", Long.class);
        assertThat(maxima).containsExactly(ids.getLast(), latest);
        assertThat(bounds.getLast()).containsExactly(0L, latest);
        assertThat(pages).hasSize(roundPages + 1);
        assertThat(pages.getLast()).isEqualTo(ids.subList(0, 32));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'SESSION_RESOURCE_GC'",
                Long.class)).isEqualTo(sessions - (deletedTail ? 1 : 0));
        assertThat(jdbc.queryForObject("SELECT failure_code FROM ma_operation WHERE operation_kind = 'SESSION_RESOURCE_GC'"
                + " AND session_id = ?", String.class, "legacy-0")).isEqualTo("recovery_protected");
        if (!deletedTail) {
            assertThat(jdbc.queryForObject("SELECT failure_code FROM ma_operation WHERE operation_kind = 'SESSION_RESOURCE_GC'"
                    + " AND session_id = ?", String.class, "legacy-" + (sessions - 1))).isEqualTo("recovery_protected");
        }
        assertThat(jdbc.queryForList("SELECT is_resource_gc_completed FROM ma_session", Boolean.class)).containsOnly(false);
    }

    @Test
    void retirementEnqueuesWithoutWaitingForTheRepairCadence() {
        initSession();
        retire();
        var collector = collector(true, Duration.ZERO, () -> Duration.ofMinutes(1).toNanos());
        assertThat(collector.runOnce()).isTrue();
        String later = "session-later";
        tx.executeWithoutResult(status -> {
            ToolPublicationRetentionStore.lockDeletion(jdbc, tenant, later);
            ToolPublicationRetentionStore.retire(jdbc, tenant, later, "delete-later");
        });
        assertThat(ledgerCount(later)).isEqualTo(1);
        assertThat(collector.runOnce()).isTrue();
        assertThat(jdbc.queryForObject("SELECT is_resource_gc_completed FROM ma_session WHERE tenant_id = ?"
                + " AND session_id = ?", Boolean.class, tenant, later)).isTrue();
    }

    @Test
    void immutableSqlBodiesAreCollectedWhileReferencesAndExternalLayoutsRemainProtected() {
        initSession();
        head(session);
        publish("a-referenced", CONTENT, new byte[1], "REFERENCED", "MYSQL_INLINE");
        publish("b-monitor", "managed-monitor-observation", new byte[2]);
        publish("c-external", CONTENT, new byte[3], "PUBLISHED", "TOOL_PUBLICATION");
        publish("d-referenced-journal", CONTENT, new byte[4]);
        reference("d-referenced-journal");
        publish("e-overbound", CONTENT, new byte[2 * 1024 * 1024], "PUBLISHED", "MYSQL_INLINE");
        publish("f-version", PAGE, new byte[5], "PUBLISHED", "MYSQL_INLINE", 2);
        publish("g-unknown-layout", CONTENT, new byte[6]);
        jdbc.update(
                "UPDATE ma_resource SET object_key = 'injected' WHERE tenant_id = ? AND session_id = ? AND"
                        + " resource_id = 'g-unknown-layout'", tenant, session);
        publish("h-version-layout", CONTENT, new byte[7]);
        jdbc.update(
                "UPDATE ma_resource SET object_version_id = 'injected' WHERE tenant_id = ? AND session_id = ?"
                        + " AND resource_id = 'h-version-layout'", tenant, session);
        publish("i-encryption-layout", CONTENT, new byte[8]);
        jdbc.update(
                "UPDATE ma_resource SET encryption_key_id = 'injected' WHERE tenant_id = ? AND session_id = ?"
                        + " AND resource_id = 'i-encryption-layout'", tenant, session);
        retire();
        assertThat(collector(true, Duration.ZERO).runOnce()).isTrue();
        var collected = java.util.Set.of("a-referenced", "b-monitor", "e-overbound", "f-version");
        assertThat(rows()).allSatisfy(row -> {
            boolean expected = collected.contains(row.get("resource_id"));
            assertThat(row.get("state")).isEqualTo(expected ? "COLLECTED" : "PUBLISHED");
            assertThat(row.get("inline_bytes") == null).isEqualTo(expected);
        });
        assertThat(((Number) ledger().get("collected_bytes")).longValue()).isEqualTo(2L * 1024 * 1024 + 8);
        assertThat(ledger().get("collected_at")).isNotNull();
    }

    @Test
    void alreadyFreedRowsAreNotCountedAgain() {
        initSession();
        head(session);
        publish("eligible", CONTENT, new byte[500]);
        publish("freed", CONTENT, new byte[1000]);
        // The shape a byte-freeing writer leaves behind: bytes nulled, state and byte_length kept.
        jdbc.update("UPDATE ma_resource SET inline_bytes = NULL"
                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = 'freed'", tenant, session);
        retire();
        assertThat(collector(true, Duration.ZERO).runOnce()).isTrue();
        var ledger = ledger();
        assertThat(((Number) ledger.get("collected_bytes")).longValue()).isEqualTo(500);
        assertThat(ledger.get("collected_at")).isNotNull();
        assertThat(jdbc.queryForObject(
                                "SELECT state FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND"
                                        + " resource_id = 'eligible'", String.class, tenant, session))
                .isEqualTo("COLLECTED");
        assertThat(jdbc.queryForObject(
                                "SELECT state FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND"
                                        + " resource_id = 'freed'", String.class, tenant, session))
                .isEqualTo("PUBLISHED");
    }

    @Test
    void rowCountPageBoundariesAndResumeAcrossOwners() {
        initSession();
        head(session);
        for (int index = 0; index < 105; index++) {
            publish(String.format("segment-%03d", index), CONTENT, new byte[10]);
        }
        retire();
        var logger = (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory
                .getLogger(SessionResourceCollectionCollector.class);
        var appender = new ch.qos.logback.core.read.ListAppender<ch.qos.logback.classic.spi.ILoggingEvent>();
        appender.start();
        logger.addAppender(appender);
        try {
            var first = collector(true, Duration.ZERO);
            assertThat(first.runOnce()).isTrue();
            var ledger = ledger();
            assertThat(((Number) ledger.get("collected_bytes")).longValue()).isEqualTo(1000);
            assertThat(ledger.get("gc_cursor")).isEqualTo(rows().stream().map(row -> (String) row.get("resource_id")).sorted().toList().get(99));
            assertThat(ledger.get("collected_at")).isNull();
            // A second instance cannot take over while the claim is alive.
            assertThat(collector(true, Duration.ZERO).runOnce()).isFalse();
            assertThat(((Number) ledger().get("collected_bytes")).longValue()).isEqualTo(1000);
            // An expired claim is handed off and finishes exactly once.
            jdbc.update(
                    "UPDATE ma_operation SET claim_until = 0 WHERE operation_kind = 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?", tenant, session);
            assertThat(collector(true, Duration.ZERO).runOnce()).isTrue();
            var finished = ledger();
            assertThat(((Number) finished.get("collected_bytes")).longValue()).isEqualTo(1050);
            assertThat(finished.get("collected_at")).isNotNull();
            assertThat(((Number) finished.get("gc_generation")).longValue()).isEqualTo(2);
            assertThat(rows()).allSatisfy(row -> assertThat(row.get("inline_bytes")).isNull());
            // Only the completing page logs, and it logs the Session total, not its own bytes.
            assertThat(appender.list).singleElement().satisfies(event -> assertThat(
                    event.getFormattedMessage()).endsWith("bytes=1050"));
        } finally {
            logger.detachAppender(appender);
            appender.stop();
        }
    }

    @Test
    void byteBudgetCapsPagesBelowRowLimit() {
        initSession();
        head(session);
        for (int index = 0; index < 68; index++) {
            publish(String.format("segment-%02d", index), CONTENT, new byte[1024 * 1024]);
        }
        retire();
        var collector = collector(true, Duration.ZERO);
        assertThat(collector.runOnce()).isTrue();
        assertThat(((Number) ledger().get("collected_bytes")).longValue()).isEqualTo(32L * 1024 * 1024);
        assertThat(ledger().get("gc_cursor")).isEqualTo(rows().stream().map(row -> (String) row.get("resource_id")).sorted().toList().get(31));
        assertThat(ledger().get("collected_at")).isNull();
        assertThat(collector.runOnce()).isTrue();
        assertThat(collector.runOnce()).isTrue();
        var finished = ledger();
        assertThat(((Number) finished.get("collected_bytes")).longValue()).isEqualTo(68L * 1024 * 1024);
        assertThat(finished.get("collected_at")).isNotNull();
    }

    @Test
    void liveClaimHeldByAnotherOwnerIsNotStolen() {
        initSession();
        head(session);
        for (int index = 0; index < 105; index++) {
            publish(String.format("segment-%03d", index), CONTENT, new byte[10]);
        }
        retire();
        assertThat(collector(true, Duration.ZERO).runOnce()).isTrue();
        // Hold the claim alive while a competing instance retries; nothing may move.
        assertThat(collector(true, Duration.ZERO).runOnce()).isFalse();
        var ledger = ledger();
        assertThat(((Number) ledger.get("collected_bytes")).longValue()).isEqualTo(1000);
        assertThat(((Number) ledger.get("gc_generation")).longValue()).isEqualTo(1);
        assertThat(ledger.get("gc_blocker")).isNull();
    }

    @Test
    void readAfterCollectionAnswersTheSessionRetiredOutcome() {
        initSession();
        head(session);
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        tx.executeWithoutResult(status -> sessions.acquireWriter(tenant, session, token,
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace-1", "writer", 60000L)));
        publish("collected", CONTENT, new byte[64]);
        jdbc.update(
                "UPDATE ma_session_head SET state = 'SEALED', writer_lease_until = ?"
                        + " WHERE tenant_id = ? AND session_id = ?",
                java.time.Instant.parse("2000-01-01T00:00:00Z").toEpochMilli(), tenant, session);
        retire();
        assertThat(collector(true, Duration.ZERO).runOnce()).isTrue();
        assertThat(rows().getFirst().get("state")).isEqualTo("COLLECTED");
        assertThatThrownBy(() -> sessions.readResource(tenant, "workspace-1", session, "collected", token))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("tool_output_session_retired");
                    assertThat(error.getStatus()).isEqualTo(409);
                });
    }

    @Test
    void staleDeferCannotClobberAnActiveTakeover() {
        initSession();
        head(session);
        for (int index = 0; index < 105; index++) {
            publish(String.format("segment-%03d", index), CONTENT, new byte[10]);
        }
        retire();
        var plain = jdbc;
        var reads = new java.util.concurrent.atomic.AtomicInteger();
        var intercepted = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override public <T> List<T> query(String sql, RowMapper<T> mapper, Object... args) {
                if (sql.contains("ma_operation") && sql.contains("FOR UPDATE")
                        && reads.incrementAndGet() == 2) {
                    plain.update("UPDATE ma_operation SET claim_owner = 'b-owner', claim_generation = claim_generation + 1, claim_until = ? WHERE operation_kind = 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?",
                            System.currentTimeMillis() + 300_000, tenant, session);
                }
                return super.query(sql, mapper, args);
            }
        };
        var props = new ManagedAgentProperties();
        props.getToolPublication().setGcEnabled(true);
        props.getToolPublication().setDeletionGrace(Duration.ZERO);
        var first = new SessionResourceCollectionCollector(intercepted, manager, props);
        assertThat(first.runOnce()).isFalse();
        var ledger = ledger();
        assertThat(ledger.get("gc_owner")).isEqualTo("b-owner");
        assertThat(((Number) ledger.get("gc_generation")).longValue()).isEqualTo(2);
        assertThat(ledger.get("gc_blocker")).isNull();
    }

    @Test
    void headlessRetiredSessionCompletesWithZeroBytes() {
        initSession();
        retire();
        assertThat(collector(true, Duration.ZERO).runOnce()).isTrue();
        var ledger = ledger();
        assertThat(ledger.get("collected_at")).isNotNull();
        assertThat(((Number) ledger.get("collected_bytes")).longValue()).isZero();
        assertThat(ledger.get("gc_blocker")).isNull();
    }

    @Test
    void collectionNeverTouchesAnotherSessionsRows() {
        initSession();
        head(session);
        publish("segment-000", CONTENT, new byte[64]);
        String other = "session-2";
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind, schema_version, byte_length, sha256, storage_kind, inline_bytes, publish_command_id, state, gmt_create, last_verified_at) VALUES (?, 'workspace-1', ?, 'segment-000', ?, 1, ?, ?, 'MYSQL_INLINE', ?, 'segment-000', 'PUBLISHED', " + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                tenant, other, CONTENT, 64, ToolPublicationContract.sha256(new byte[64]),
                new byte[64]);
        retire();
        assertThat(collector(true, Duration.ZERO).runOnce()).isTrue();
        assertThat(rows().getFirst().get("state")).isEqualTo("COLLECTED");
        var survivors = jdbc.queryForList("SELECT state, inline_bytes FROM ma_resource"
                + " WHERE tenant_id = ? AND session_id = ?", tenant, other);
        assertThat(survivors).singleElement().satisfies(row -> {
            assertThat(row.get("state")).isEqualTo("PUBLISHED");
            assertThat(row.get("inline_bytes")).isNotNull();
        });
        assertThat(jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_operation WHERE operation_kind ="
                                        + " 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?", Long.class, tenant, other)).isZero();
    }

    @Test
    void collectsRowsAtTheirExactKindBounds() {
        initSession();
        head(session);
        publish("a-segment", CONTENT, new byte[1024 * 1024]);
        publish("b-page", PAGE, new byte[256 * 1024]);
        publish("c-manifest", MANIFEST, new byte[64 * 1024]);
        retire();
        assertThat(collector(true, Duration.ZERO).runOnce()).isTrue();
        assertThat(((Number) ledger().get("collected_bytes")).longValue())
                .isEqualTo(1024 * 1024 + 256 * 1024 + 64 * 1024);
        assertThat(rows()).allSatisfy(row -> assertThat(row.get("state")).isEqualTo("COLLECTED"));
    }

    @Test
    void negativeDeletionGraceIsRejected() {
        initSession();
        assertThatThrownBy(() -> collector(true, Duration.ofHours(-1)))
                .isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> collector(true, null))
                .isInstanceOf(IllegalStateException.class);
    }

    @Test
    void secondDueTombstoneInsideTheScanWindowWaitsForTheNextCadence() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        retire();
        var collector = collector(true, Duration.ZERO);
        collector.runOnce();
        String later = "session-later";
        long now = ToolPublicationRetentionStore.now(jdbc);
        tombstone(later, "purge-later", now - 1000);
        assertThat(collector.runOnce()).isFalse();
        assertThat(jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_operation WHERE operation_kind ="
                                        + " 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?", Long.class, tenant, later)).isZero();
    }

    @Test
    void inGraceTombstoneAlreadyHasALedgerButCannotDelete() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        retire();
        assertThat(countLedgers()).isEqualTo(1);
        assertThat(collector(true, Duration.ofHours(24)).runOnce()).isFalse();
        assertThat(ledger().get("gc_blocker")).isEqualTo("grace_period");
        assertThat(rows().getFirst().get("inline_bytes")).isNotNull();
        jdbc.update("UPDATE ma_session SET retired_at = retired_at - ?"
                + " WHERE tenant_id = ? AND session_id = ?",
                Duration.ofHours(25).toMillis(), tenant, session);
        assertThat(collector(true, Duration.ofHours(24)).runOnce()).isFalse();
        jdbc.update("UPDATE ma_operation SET available_at = 0 WHERE operation_kind = 'SESSION_RESOURCE_GC'"
                + " AND tenant_id = ? AND session_id = ?", tenant, session);
        assertThat(collector(true, Duration.ofHours(24)).runOnce()).isTrue();
        assertThat(countLedgers()).isEqualTo(1);
        assertThat(rows().getFirst().get("inline_bytes")).isNull();
    }

    @Test
    void completedLedgerIsExcludedFromClaimScans() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        retire();
        var collector = collector(true, Duration.ZERO);
        assertThat(collector.runOnce()).isTrue();
        var completed = ledger();
        assertThat(((Number) completed.get("gc_next_at")).longValue()).isEqualTo(ManagedSchemaTime.NEVER_DUE_MILLIS);
        assertThat(completed.get("state")).isEqualTo("SUCCEEDED");
        assertThat(collector.runOnce()).isFalse();
        assertThat(ledger().get("gc_generation")).isEqualTo(completed.get("gc_generation"));
    }

    @Test
    void recoveryReaderAnswersResourceCollected() {
        initSession();
        publish("collected", CONTENT, new byte[64], "COLLECTED", "MYSQL_INLINE");
        jdbc.update("UPDATE ma_resource SET inline_bytes = NULL"
                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = 'collected'", tenant, session);
        var reader = new WorkspaceRecoveryReader(jdbc, null);
        var source = new ObjectMapper().createObjectNode();
        source.putObject("head").put("tenantId", tenant).put("workspaceId", "workspace-1")
                .put("sessionId", session).put("journalRevision", 10)
                .putNull("latest_checkpoint_resource_id");
        byte[] bytes = new byte[64];
        var ref = new ObjectMapper().createObjectNode().put("resourceId", "collected")
                .put("kind", CONTENT).put("schemaVersion", 1).put("byteLength", bytes.length)
                .put("digest", ToolPublicationContract.sha256(bytes));
        assertThatThrownBy(() -> reader.resource(source, ref)).hasMessageContaining("resource_collected");
    }

    @Test
    void tamperedLiveRowStillFailsClosed() {
        initSession();
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        tx.executeWithoutResult(status -> sessions.acquireWriter(tenant, session, token,
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace-1", "writer", 60000L)));
        publish("tampered", CONTENT, new byte[64]);
        jdbc.update("UPDATE ma_resource SET inline_bytes = ?"
                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = 'tampered'", new byte[63], tenant, session);
        assertThatThrownBy(() -> sessions.readResource(tenant, "workspace-1", session, "tampered", token))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("managed_session_resource_corrupt");
                    assertThat(error.getStatus()).isEqualTo(500);
                });
    }

    @Test
    void pagesFetchEligibilityOnceWithoutAnExhaustionProbe() {
        initSession();
        head(session);
        for (int index = 0; index < 250; index++) {
            publish(String.format("segment-%03d", index), CONTENT, new byte[10]);
        }
        retire();
        var executions = new java.util.concurrent.atomic.AtomicInteger();
        var intercepted = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override public <T> List<T> query(String sql, RowMapper<T> mapper, Object... args) {
                if (sql.startsWith("SELECT") && sql.contains("byte_length") && sql.contains("FROM ma_resource")) {
                    executions.incrementAndGet();
                }
                return super.query(sql, mapper, args);
            }
        };
        var props = new ManagedAgentProperties();
        props.getToolPublication().setGcEnabled(true);
        props.getToolPublication().setDeletionGrace(Duration.ZERO);
        var collector = new SessionResourceCollectionCollector(intercepted, manager, props);
        assertThat(collector.runOnce()).isTrue();
        assertThat(collector.runOnce()).isTrue();
        assertThat(collector.runOnce()).isTrue();
        var ledger = ledger();
        assertThat(((Number) ledger.get("collected_bytes")).longValue()).isEqualTo(2500);
        assertThat(ledger.get("collected_at")).isNotNull();
        assertThat(executions).hasValue(3);
    }

    @Test
    void pageQueryNeverMaterializesInlineBytesWhileTheByteDropPredicatesOnThem() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        retire();
        var recording = new SqlRecordingDataSource(jdbc.getDataSource());
        var props = new ManagedAgentProperties();
        props.getToolPublication().setGcEnabled(true);
        props.getToolPublication().setDeletionGrace(Duration.ZERO);
        var collector = new SessionResourceCollectionCollector(new ManagedSchemaJdbcTemplate(recording),
                new org.springframework.jdbc.datasource.DataSourceTransactionManager(recording), props);
        assertThat(collector.runOnce()).isTrue();
        // Referencing the BLOB in the page SELECT makes InnoDB materialize up to PAGE_ROWS + 1
        // MEDIUMBLOBs per scan just to NULL-test them; the byte drop stays a primary-key lookup.
        assertThat(recording.statements)
                .filteredOn(sql -> sql.startsWith("SELECT") && sql.contains("byte_length") && sql.contains("FROM ma_resource"))
                .isNotEmpty()
                .allSatisfy(sql -> assertThat(sql).doesNotContain("inline_bytes"));
        assertThat(recording.statements)
                .filteredOn(sql -> sql.startsWith("UPDATE ma_resource SET state = 'COLLECTED'"))
                .isNotEmpty()
                .allSatisfy(sql -> assertThat(sql).contains("inline_bytes IS NOT NULL"));
    }

    @Test
    void blockerTransitionLogsOncePerChange() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        var lease = retention.read(key);
        retire();
        var logger = (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory
                .getLogger(SessionResourceCollectionCollector.class);
        var appender = new ch.qos.logback.core.read.ListAppender<ch.qos.logback.classic.spi.ILoggingEvent>();
        appender.start();
        logger.addAppender(appender);
        try {
            var collector = collector(true, Duration.ZERO);
            assertThat(collector.runOnce()).isFalse();
            assertThat(ledger().get("gc_blocker")).isEqualTo("reader_active");
            assertThat(appender.list).singleElement().satisfies(event -> assertThat(
                    event.getFormattedMessage()).contains("blocker=reader_active"));
            jdbc.update(
                    "UPDATE ma_operation SET available_at = 0 WHERE operation_kind ="
                            + " 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?", tenant, session);
            assertThat(collector.runOnce()).isFalse();
            assertThat(ledger().get("gc_blocker")).isEqualTo("reader_active");
            assertThat(appender.list).hasSize(1);
        } finally {
            logger.detachAppender(appender);
            appender.stop();
            lease.close();
        }
    }

    @Test
    void collectsRowsPublishedThroughTheRealProducerByteExact() {
        initSession();
        head(session);
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        var grant = tx.execute(status -> sessions.acquireWriter(tenant, session, token,
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace-1", "writer", 60000L)));
        publishThroughStore(sessions, grant.writerGeneration(), "produced-content", CONTENT, new byte[1024]);
        publishThroughStore(sessions, grant.writerGeneration(), "produced-page", PAGE, new byte[256]);
        publishThroughStore(sessions, grant.writerGeneration(), "produced-manifest", MANIFEST, new byte[64]);
        jdbc.update(
                "UPDATE ma_session_head SET state = 'SEALED', writer_lease_until = ?"
                        + " WHERE tenant_id = ? AND session_id = ?",
                java.time.Instant.parse("2000-01-01T00:00:00Z").toEpochMilli(), tenant, session);
        retire();
        assertThat(collector(true, Duration.ZERO).runOnce()).isTrue();
        assertThat(((Number) ledger().get("collected_bytes")).longValue()).isEqualTo(1024 + 256 + 64);
        assertThat(rows()).allSatisfy(row -> {
            assertThat(row.get("state")).isEqualTo("COLLECTED");
            assertThat(row.get("inline_bytes")).isNull();
        });
    }

    /** Records the SQL of every prepared statement the code under it creates. */
    private static final class SqlRecordingDataSource
            extends org.springframework.jdbc.datasource.AbstractDataSource {
        private final javax.sql.DataSource delegate;
        final List<String> statements = new java.util.concurrent.CopyOnWriteArrayList<>();

        SqlRecordingDataSource(javax.sql.DataSource delegate) {
            this.delegate = delegate;
        }

        @Override
        public java.sql.Connection getConnection() throws java.sql.SQLException {
            var connection = delegate.getConnection();
            return (java.sql.Connection) java.lang.reflect.Proxy.newProxyInstance(
                    SessionResourceCollectionCollectorTest.class.getClassLoader(),
                    new Class<?>[] {java.sql.Connection.class}, (proxy, method, args) -> {
                        if ("prepareStatement".equals(method.getName()) && args != null
                                && args.length > 0 && args[0] instanceof String sql) {
                            statements.add(sql);
                        }
                        try {
                            return method.invoke(connection, args);
                        } catch (java.lang.reflect.InvocationTargetException error) {
                            throw error.getCause();
                        }
                    });
        }

        @Override
        public java.sql.Connection getConnection(String username, String password) throws java.sql.SQLException {
            return getConnection();
        }
    }

    private void publishThroughStore(JdbcManagedSessionStore sessions, long generation, String resourceId,
            String kind, byte[] bytes) {
        sessions.publishToolResult(tenant, session, token,
                new ManagedSessionStoreModels.PublishToolResultRequest("workspace-1", "writer", generation,
                        resourceId, kind, 1, bytes.length, ToolPublicationContract.sha256(bytes),
                        Base64.getEncoder().encodeToString(bytes)));
    }

    @Test
    void recoveryReaderAnswersResourceCollectedForPublicationNulledInlineCopy() {
        initSession();
        publish("freed", MANIFEST, new byte[64], "REFERENCED", "MYSQL_INLINE");
        reference("freed");
        // The shape ToolPublicationCollector.confirm() leaves: bytes nulled, state untouched,
        // and the cataloged publication object marked COLLECTED in the same transaction.
        jdbc.update("UPDATE ma_resource SET inline_bytes = NULL"
                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = 'freed'", tenant, session);
        jdbc.update(
                "UPDATE ma_resource SET scope_ref = ?, publication_id = ?, slot_key ="
                        + " 'segment:stdout:0', capture_state = ? WHERE tenant_id = ? AND session_id = ? AND"
                        + " resource_id = ?", com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.publicationScopeRef(tenant, "workspace-1", session),
                "pub-collected", "COLLECTED", tenant, session, "freed");
        var reader = new WorkspaceRecoveryReader(jdbc, null);
        var source = new ObjectMapper().createObjectNode();
        source.putObject("head").put("tenantId", tenant).put("workspaceId", "workspace-1")
                .put("sessionId", session).put("journalRevision", 10)
                .putNull("latest_checkpoint_resource_id");
        var ref = new ObjectMapper().createObjectNode().put("resourceId", "freed")
                .put("kind", MANIFEST).put("schemaVersion", 1).put("byteLength", 64)
                .put("digest", ToolPublicationContract.sha256(new byte[64]));
        assertThatThrownBy(() -> reader.resource(source, ref)).hasMessageContaining("resource_collected");
    }

    @Test
    void recoveryReaderIgnoresCollectedMarkersOfOtherResourcesAndOtherSessions() {
        initSession();
        publish("lost", MANIFEST, new byte[64], "REFERENCED", "MYSQL_INLINE");
        reference("lost");
        jdbc.update("UPDATE ma_resource SET inline_bytes = NULL"
                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = 'lost'", tenant, session);
        // Neither marker is evidence for this row: one names another resource of the same
        // Session, the other names this resource id under another Session's scope.
        addCaptureObject(ToolPublicationDataStore.scope(tenant, "workspace-1", session), "pub-sibling", session, "segment:stdout:0", "sibling", null, new byte[64], "COLLECTED");
        addCaptureObject(ToolPublicationDataStore.scope(tenant, "workspace-1", "another-session"), "pub-elsewhere", "another-session", "segment:stdout:0", "lost", null, new byte[64], "COLLECTED");
        var reader = new WorkspaceRecoveryReader(jdbc, null);
        var source = new ObjectMapper().createObjectNode();
        source.putObject("head").put("tenantId", tenant).put("workspaceId", "workspace-1")
                .put("sessionId", session).put("journalRevision", 10)
                .putNull("latest_checkpoint_resource_id");
        var ref = new ObjectMapper().createObjectNode().put("resourceId", "lost")
                .put("kind", MANIFEST).put("schemaVersion", 1).put("byteLength", 64)
                .put("digest", ToolPublicationContract.sha256(new byte[64]));
        assertThatThrownBy(() -> reader.resource(source, ref)).hasMessageContaining("resource_corrupt");
    }

    @Test
    void recoveryReaderAnswersResourceCorruptForAnUnexplainedByteLoss() {
        initSession();
        publish("lost", MANIFEST, new byte[64], "REFERENCED", "MYSQL_INLINE");
        reference("lost");
        // The same byteless shape with no collected publication cataloging the resource:
        // nothing proves collection, so the read stays on the fail-closed path.
        jdbc.update("UPDATE ma_resource SET inline_bytes = NULL"
                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = 'lost'", tenant, session);
        var reader = new WorkspaceRecoveryReader(jdbc, null);
        var source = new ObjectMapper().createObjectNode();
        source.putObject("head").put("tenantId", tenant).put("workspaceId", "workspace-1")
                .put("sessionId", session).put("journalRevision", 10)
                .putNull("latest_checkpoint_resource_id");
        var ref = new ObjectMapper().createObjectNode().put("resourceId", "lost")
                .put("kind", MANIFEST).put("schemaVersion", 1).put("byteLength", 64)
                .put("digest", ToolPublicationContract.sha256(new byte[64]));
        assertThatThrownBy(() -> reader.resource(source, ref)).hasMessageContaining("resource_corrupt");
    }

    @Test
    void recoveryReaderAnswersResourceCorruptForANonCollectedCatalogEntry() {
        initSession();
        publish("inflight", MANIFEST, new byte[64], "REFERENCED", "MYSQL_INLINE");
        reference("inflight");
        // A cataloged publication object in a state the admission path actually leaves
        // behind (VERIFIED) is not evidence of collection: the byte loss stays fail-closed.
        jdbc.update("UPDATE ma_resource SET inline_bytes = NULL"
                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = 'inflight'", tenant, session);
        jdbc.update(
                "UPDATE ma_resource SET scope_ref = ?, publication_id = ?, slot_key ="
                        + " 'segment:stdout:0', capture_state = ? WHERE tenant_id = ? AND session_id = ? AND"
                        + " resource_id = ?", com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.publicationScopeRef(tenant, "workspace-1", session),
                "pub-inflight", "VERIFIED", tenant, session, "inflight");
        var reader = new WorkspaceRecoveryReader(jdbc, null);
        var source = new ObjectMapper().createObjectNode();
        source.putObject("head").put("tenantId", tenant).put("workspaceId", "workspace-1")
                .put("sessionId", session).put("journalRevision", 10)
                .putNull("latest_checkpoint_resource_id");
        var ref = new ObjectMapper().createObjectNode().put("resourceId", "inflight")
                .put("kind", MANIFEST).put("schemaVersion", 1).put("byteLength", 64)
                .put("digest", ToolPublicationContract.sha256(new byte[64]));
        assertThatThrownBy(() -> reader.resource(source, ref)).hasMessageContaining("resource_corrupt");
    }

    @Test
    void ledgerScanRescansAtTheCadenceOnAMonotonicClock() {
        initSession();
        head(session);
        publish("segment", CONTENT, new byte[64]);
        retire();
        var nanos = new java.util.concurrent.atomic.AtomicLong(Duration.ofSeconds(100).toNanos());
        var collector = collector(true, Duration.ZERO, nanos::get);
        collector.runOnce();
        assertThat(countLedgers()).isEqualTo(1);

        String later = "session-later";
        String laterScope = later;
        tombstone(later, "purge-later", ToolPublicationRetentionStore.now(jdbc) - 1000);
        // Inside the 60-second window the same instance does not re-scan.
        nanos.addAndGet(Duration.ofSeconds(30).toNanos());
        collector.runOnce();
        assertThat(ledgerCount(laterScope)).isZero();
        // Once the cadence elapses, the same instance re-scans and creates the ledger.
        nanos.addAndGet(Duration.ofSeconds(31).toNanos());
        collector.runOnce();
        assertThat(ledgerCount(laterScope)).isEqualTo(1);

        String third = "session-third";
        String thirdScope = third;
        tombstone(third, "purge-third", ToolPublicationRetentionStore.now(jdbc) - 1000);
        // A backward host-clock step (NTP, VM resume) reads as "within the window", not as a
        // permanent stall: scanning resumes as soon as the monotonic clock catches up.
        nanos.addAndGet(-Duration.ofHours(6).toNanos());
        collector.runOnce();
        assertThat(ledgerCount(thirdScope)).isZero();
        nanos.addAndGet(Duration.ofHours(6).toNanos() + Duration.ofSeconds(61).toNanos());
        collector.runOnce();
        assertThat(ledgerCount(thirdScope)).isEqualTo(1);
    }

    private SessionResourceCollectionCollector collector(boolean enabled, Duration grace, LongSupplier clock) {
        var props = new ManagedAgentProperties();
        props.getToolPublication().setGcEnabled(enabled);
        props.getToolPublication().setDeletionGrace(grace);
        return new SessionResourceCollectionCollector(jdbc, manager, props, clock);
    }

    private long ledgerCount(String sessionId) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation"
                + " WHERE operation_kind = 'SESSION_RESOURCE_GC' AND scope_kind = 'SESSION' AND scope_id = ?", Long.class, sessionId);
    }

    @Test
    void nativeMediaCollectionPreservesAnotherSessionsIdenticalBytes() throws Exception {
        initSession();
        JsonNode original = commitNativeMedia(session);
        JsonNode other = commitNativeMedia("media-other");
        byte[] bytes = mediaBytes(original);
        assertThat(mediaBytes(other)).isEqualTo(bytes);
        assertThat(original.path("outcomeRef")).isEqualTo(other.path("outcomeRef"));
        assertThat(com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.resourceRef(tenant, session, "media-outcome"))
                .isNotEqualTo(com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.resourceRef(
                        tenant, "media-other", "media-outcome"));
        assertThat(MEDIA_JSON.readTree(bytes).path("functionResponse").path("parts").get(0)
                .path("inlineData").path("data").asText()).isEqualTo("AQID");
        byte[] history = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc).readResource(tenant, "workspace-1", session,
                original.path("historyRef").path("resourceId").asText(), MEDIA_TOKEN).bytes();
        assertThat(history).isEqualTo(Base64.getDecoder().decode(
                original.required("historyBytesBase64").textValue()));
        assertThat(MEDIA_JSON.readTree(history).path("message").path("parts").get(0)
                .path("functionResponse").path("parts").get(0).path("inlineData").path("data")
                .asText()).isEqualTo("AQID");
        assertMediaReadable(session, bytes);
        sealMedia(session);
        assertThat(collector(true, Duration.ZERO).runOnce()).isFalse();
        assertThat(readRecoveryMedia(original)).isEqualTo(bytes);
        byte[] corrupt = bytes.clone();
        corrupt[0] ^= 1;
        jdbc.update("UPDATE ma_resource SET inline_bytes = ? WHERE tenant_id = ? AND session_id = ? AND"
                + " resource_id = ?", corrupt, tenant, session, "media-outcome");
        try {
            assertThatThrownBy(() -> readRecoveryMedia(original)).hasMessageContaining("resource_corrupt");
        } finally {
            jdbc.update("UPDATE ma_resource SET inline_bytes = ? WHERE tenant_id = ? AND session_id = ? AND"
                    + " resource_id = ?", bytes, tenant, session, "media-outcome");
        }
        var before = rows();
        long expected = jdbc.queryForObject("SELECT SUM(byte_length) FROM ma_resource WHERE"
                + " tenant_id = ? AND session_id = ?", Long.class, tenant, session);
        retire();
        assertThat(new ManagedAgentProperties().getToolPublication().isGcEnabled()).isFalse();
        assertThat(collector(false, Duration.ZERO).runOnce()).isFalse();
        assertThat(rows()).usingRecursiveComparison().isEqualTo(before);
        ageMediaRetirement();
        collectMedia();
        assertThat(rows()).hasSize(before.size()).allSatisfy(row -> {
            assertThat(row.get("state")).isEqualTo("COLLECTED");
            assertThat(row.get("inline_bytes")).isNull();
        });
        assertThat(ledger().get("collected_bytes")).isEqualTo(expected);
        assertThat(collector(true, Duration.ZERO).runOnce()).isFalse();
        assertThat(ledger().get("collected_bytes")).isEqualTo(expected);
        assertThatThrownBy(() -> com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc).readResource(tenant, "workspace-1",
                session, "media-outcome", MEDIA_TOKEN))
                .hasFieldOrPropertyWithValue("code", "tool_output_session_retired");
        assertThatThrownBy(() -> readRecoveryMedia(original)).hasMessageContaining("resource_collected");
        assertMediaReadable("media-other", bytes);
        assertThat(com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc).transactions(tenant, "workspace-1", "media-other",
                MEDIA_TOKEN, 0, 100).transactions()).hasSize(other.required("transactions").size());
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"reader", "recovery"})
    void nativeMediaRetirementKeepsReaderAndRecoveryEvidence(String protection) throws Exception {
        initSession();
        JsonNode original = commitNativeMedia(session);
        long expectedBytes = jdbc.queryForObject("SELECT SUM(byte_length) FROM ma_resource WHERE"
                + " tenant_id = ? AND session_id = ?", Long.class, tenant, session);
        long expectedRefs = jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE"
                + " tenant_id = ? AND session_id = ?", Long.class, tenant, session);
        boolean reader = "reader".equals(protection);
        if (!reader) {
            tx.executeWithoutResult(status -> com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc).blockRecovery(tenant,
                    session, MEDIA_TOKEN, new ManagedSessionStoreModels.BlockRecoveryRequest(
                            "workspace-1", "media-writer", 1, "BLOCKED_RESOURCE", "media_evidence")));
        }
        try (var lease = reader ? retention.read(key) : null) {
            sealMedia(session);
            retire();
            ageMediaRetirement();
            assertThat(collector(true, Duration.ZERO).runOnce()).isFalse();
            assertThat(ledger().get("gc_blocker"))
                    .isEqualTo(reader ? "reader_active" : "recovery_protected");
            assertThat(rows()).allSatisfy(row -> assertThat(row.get("inline_bytes")).isNotNull());
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE"
                    + " tenant_id = ? AND session_id = ?", Long.class, tenant, session)).isEqualTo(expectedRefs);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx WHERE"
                    + " tenant_id = ? AND session_id = ?", Long.class, tenant, session))
                    .isEqualTo(original.required("transactions").size());
        }
        if (reader) {
            jdbc.update("UPDATE ma_operation SET available_at = 0 WHERE operation_kind ="
                    + " 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?", tenant, session);
            collectMedia();
            assertThat(ledger().get("collected_bytes")).isEqualTo(expectedBytes);
        }
    }

    @Test
    void foreignReferenceProtectsRetiredNativeMediaWithoutInventingASharingProducer()
            throws Exception {
        initSession();
        JsonNode original = commitNativeMedia(session);
        commitNativeMedia("media-other");
        // Protection is session-scoped: the RECOVERY ref under "media-other"
        // keeps that Session's copy but cannot protect the retiring Session's
        // identical bytes, so the retiring Session is collected in full.
        long expectedBytes = jdbc.queryForObject("SELECT SUM(byte_length) FROM ma_resource WHERE"
                + " tenant_id = ? AND session_id = ?", Long.class, tenant, session);
        jdbc.update("INSERT INTO ma_resource_ref (owner_kind, owner_ref,"
                        + " owner_revision, tenant_id, workspace_id, session_id,"
                        + " resource_id, gmt_create) VALUES ('RECOVERY', ?, 1, ?,"
                        + " 'workspace-1', 'media-other', 'media-outcome', " + ManagedSchemaTime.SQL_NOW + ")",
                com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.ref(
                        com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.OWNER_REF_BYTES, "defensive-media-pin"), tenant);
        sealMedia(session);
        retire();
        ageMediaRetirement();
        collectMedia();
        assertThat(jdbc.queryForObject("SELECT inline_bytes FROM ma_resource WHERE tenant_id = ?"
                + " AND session_id = 'media-other' AND resource_id = 'media-outcome'", byte[].class, tenant)).isEqualTo(mediaBytes(original));
        // The other Session keeps its own JOURNAL ref plus the inserted RECOVERY
        // ref; the retiring Session's copy is collected, not protected.
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE resource_id ="
                + " 'media-outcome' AND tenant_id = ? AND session_id = ?", Long.class, tenant, "media-other")).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT inline_bytes FROM ma_resource WHERE tenant_id = ?"
                + " AND session_id = ? AND resource_id = 'media-outcome'", byte[].class, tenant, session)).isNull();
        assertThat(ledger().get("collected_bytes")).isEqualTo(expectedBytes);
        assertMediaReadable("media-other", mediaBytes(original));
    }

    private JsonNode commitNativeMedia(String sessionId) throws Exception {
        Path output = mediaDirectory.resolve(sessionId + ".json");
        Path log = mediaDirectory.resolve(sessionId + ".log");
        Path script = Path.of("src/test/resources/managed-media-retention-generator.mjs").toAbsolutePath();
        Process process = new ProcessBuilder(System.getProperty("node.executable", "node"),
                script.toString(), tenant, sessionId, output.toString())
                .directory(VerificationFixtures.repositoryRoot().toRealPath().toFile()).redirectErrorStream(true)
                .redirectOutput(log.toFile()).start();
        try {
            assertThat(process.waitFor(30, TimeUnit.SECONDS)).as("native media producer finishes").isTrue();
            assertThat(process.exitValue()).as(Files.readString(log)).isZero();
        } finally {
            if (process.isAlive()) {
                process.destroyForcibly().waitFor(10, TimeUnit.SECONDS);
            }
        }
        JsonNode fixture = MEDIA_JSON.readTree(output.toFile());
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        tx.executeWithoutResult(status -> store.acquireWriter(tenant, sessionId, MEDIA_TOKEN,
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace-1", "media-writer", 60000L)));
        for (JsonNode transaction : fixture.required("transactions")) {
            var request = MEDIA_JSON.treeToValue(transaction, ManagedSessionStoreModels.CommitTransactionRequest.class);
            tx.executeWithoutResult(status -> store.commit(tenant, sessionId, MEDIA_TOKEN, request));
        }
        return fixture;
    }

    private static byte[] mediaBytes(JsonNode fixture) {
        return Base64.getDecoder().decode(fixture.required("outcomeBytesBase64").textValue());
    }

    private void assertMediaReadable(String sessionId, byte[] expected) {
        assertThat(com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc).readResource(tenant, "workspace-1", sessionId,
                "media-outcome", MEDIA_TOKEN).bytes()).isEqualTo(expected);
    }

    private byte[] readRecoveryMedia(JsonNode fixture) {
        var source = MEDIA_JSON.createObjectNode();
        source.putObject("head").put("tenantId", tenant).put("workspaceId", "workspace-1")
                .put("sessionId", fixture.path("sessionKey").path("sessionId").asText())
                .put("journalRevision", fixture.required("transactions").size())
                .putNull("latest_checkpoint_resource_id");
        JsonNode resource = new WorkspaceRecoveryReader(jdbc, null).resource(source,
                fixture.required("outcomeRef"));
        return Base64.getDecoder().decode(resource.required("bytesBase64").textValue());
    }

    private void sealMedia(String sessionId) {
        tx.executeWithoutResult(status -> com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc).sealWriter(tenant,
                sessionId, MEDIA_TOKEN, new ManagedSessionStoreModels.SealWriterRequest(
                        "workspace-1", "media-writer", 1)));
    }

    private void ageMediaRetirement() {
        jdbc.update("UPDATE ma_session SET retired_at = retired_at - 60000 WHERE tenant_id = ?"
                + " AND session_id = ?", tenant, session);
    }

    private void collectMedia() {
        var collector = collector(true, Duration.ZERO);
        boolean complete = false;
        for (int page = 0; page < 16; page++) {
            assertThat(collector.runOnce()).isTrue();
            if ("SUCCEEDED".equals(ledger().get("state"))) {
                complete = true;
                break;
            }
            assertThat(rows()).allSatisfy(row -> assertThat(row.get("inline_bytes")).isNotNull());
        }
        assertThat(complete).isTrue();
    }

    @ParameterizedTest
    @ValueSource(strings = {"resource_read", "prompt_get"})
    void mcpEvidenceSurvivesReopenAndConnectionReleaseUntilRetirement(String operationKind)
            throws Exception {
        initSession();
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        var journal = tx.execute(status -> new ExtensionRecordJournal(sessions, tenant,
                "workspace-1", session).open());
        JsonNode templates = new ObjectMapper().readTree(Files.readString(VerificationFixtures.moduleRoot().resolve("../core/src/managed-runtime/contracts/managed-mcp-record-v1.fixtures.json")))
                .required("templates");
        ObjectNode configuration = templates.required("mcp_configuration").deepCopy();
        commitMcp(journal, "configure-intent", "mcp_configuration", configuration, List.of());
        mcpRun(configuration, "running", "dispatch_started");
        commitMcp(journal, "configure-dispatch", "mcp_configuration", configuration, List.of());
        var catalog = mcpResource("catalog", "managed-mcp-catalog", """
                {"serverId":"server-1","serverRevision":1,"definitionDigest":"%s",
                "configRevision":1,"connectionGeneration":1,"catalogRevision":1,
                "tools":[],"resources":[{"name":"fixture","uri":"fixture://result"}],
                "prompts":[{"name":"fixture-prompt"}],
                "discovery":{"tools":"complete","resources":"complete","prompts":"complete"}}
                """.formatted("b".repeat(64)));
        mcpRun(configuration, "settled", "settled");
        configuration.put("catalogRevision", 1).put("connectionGeneration", 1)
                .set("catalogRef", mcpRef(catalog));
        assertThatThrownBy(() -> commitMcp(journal, "missing-catalog", "mcp_configuration",
                configuration, List.of())).isInstanceOf(ManagedAgentException.class);
        commitMcp(journal, "configured", "mcp_configuration", configuration, List.of(catalog));

        String request = "resource_read".equals(operationKind)
                ? "{\"kind\":\"resource_read\",\"uri\":\"fixture://result\"}"
                : "{\"kind\":\"prompt_get\",\"name\":\"fixture-prompt\",\"arguments\":{}}";
        var arguments = mcpResource("arguments", "managed-mcp-arguments", request);
        ObjectNode operation = templates.required("mcp_operation").deepCopy();
        operation.put("operationKind", operationKind).set("argsRef", mcpRef(arguments));
        commitMcp(journal, "operation-intent", "mcp_operation", operation, List.of(arguments));
        mcpRun(operation, "running", "dispatch_started");
        commitMcp(journal, "operation-dispatch", "mcp_operation", operation, List.of());
        String result = "resource_read".equals(operationKind)
                ? "{\"contents\":[{\"uri\":\"fixture://result\",\"mimeType\":\"application/octet-stream\",\"blob\":\"AAH/\"}]}"
                : "{\"messages\":[{\"role\":\"user\",\"content\":{\"type\":\"text\",\"text\":\"exact evidence\"}}]}";
        var response = mcpResource("response", "managed-mcp-response",
                "{\"operationId\":\"operation-1\",\"state\":\"settled\",\"response\":" + result + "}");
        mcpRun(operation, "settled", "settled");
        operation.set("resultRef", mcpRef(response));
        long beforeRejectedCommit = jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx"
                + " WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, session);
        assertThatThrownBy(() -> commitMcp(journal, "missing-response", "mcp_operation", operation,
                List.of())).isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx WHERE tenant_id"
                        + " = ? AND session_id = ?", Long.class, tenant, session))
                .isEqualTo(beforeRejectedCommit);
        commitMcp(journal, "operation-settled", "mcp_operation", operation, List.of(response));

        for (String state : List.of("releasing", "drained", "released")) {
            configuration.put("releaseState", state);
            commitMcp(journal, "connection-" + state, "mcp_configuration", configuration, List.of());
        }
        var reopened = new JdbcManagedExtensionRecordStore(jdbc);
        assertThat(reopened.listRecords(tenant, session, "mcp_configuration"))
                .extracting(JsonNode::toString).containsExactly(configuration.toString());
        assertThat(reopened.listRecords(tenant, session, "mcp_operation"))
                .extracting(JsonNode::toString).containsExactly(operation.toString());
        for (var resource : List.of(catalog, arguments, response)) {
            assertThat(reopened.readRecordResource(tenant, session, mcpRef(resource)))
                    .isEqualTo(new ObjectMapper().readTree(Base64.getDecoder().decode(resource.bytesBase64())));
        }
        var before = rows();
        assertThat(collector(true, Duration.ZERO).runOnce()).isFalse();
        assertThat(rows()).usingRecursiveComparison().isEqualTo(before);
        long byteCount = jdbc.queryForObject("SELECT SUM(byte_length) FROM ma_resource WHERE"
                + " tenant_id = ? AND session_id = ?", Long.class, tenant, session);
        long refCount = jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE"
                + " tenant_id = ? AND session_id = ?", Long.class, tenant, session);
        assertThat(refCount).isGreaterThan(3);
        jdbc.update("UPDATE ma_session_head SET state = 'SEALED', writer_lease_until = 0"
                + " WHERE tenant_id = ? AND session_id = ?", tenant, session);
        retire();
        assertThat(new ManagedAgentProperties().getToolPublication().isGcEnabled()).isFalse();
        assertThat(collector(false, Duration.ZERO).runOnce()).isFalse();
        assertThat(rows()).usingRecursiveComparison().isEqualTo(before);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE"
                + " tenant_id = ? AND session_id = ?", Long.class, tenant, session)).isEqualTo(refCount);

        // Put this isolated tombstone beyond MySQL's timestamp-rounding boundary.
        jdbc.update("UPDATE ma_session SET retired_at = retired_at - 60000 WHERE tenant_id = ?"
                + " AND session_id = ?", tenant, session);
        var collector = collector(true, Duration.ZERO);
        boolean complete = false;
        for (int page = 0; page < 20; page++) {
            assertThat(collector.runOnce()).isTrue();
            if ("SUCCEEDED".equals(ledger().get("state"))) {
                complete = true;
                break;
            }
            assertThat(rows()).allSatisfy(row -> assertThat(row.get("inline_bytes")).isNotNull());
        }
        assertThat(complete).isTrue();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record WHERE"
                + " tenant_id = ? AND session_id = ?", Long.class, tenant, session)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE"
                + " tenant_id = ? AND session_id = ?", Long.class, tenant, session)).isZero();
        assertThat(rows()).hasSize(before.size()).allSatisfy(row -> {
            assertThat(row.get("state")).isEqualTo("COLLECTED");
            assertThat(row.get("inline_bytes")).isNull();
        });
        assertThat(ledger().get("collected_bytes")).isEqualTo(byteCount);
        assertThatThrownBy(() -> sessions.readResource(tenant, "workspace-1", session,
                response.resourceId(), "extension-writer-token-0123456789"))
                .hasFieldOrPropertyWithValue("code", "tool_output_session_retired");
        assertThat(collector(true, Duration.ZERO).runOnce()).isFalse();
        assertThat(ledger().get("collected_bytes")).isEqualTo(byteCount);
    }

    @Test
    void retiredSessionGcDeletesDeliverablesTurnsAndObjectsCrashSafely() {
        initSession();
        head(session);
        String objectKey = "managed-deliverables/scope/dlv_obj/1/obj-uuid";
        jdbc.update(
                "INSERT INTO ma_session_deliverable (tenant_id, session_id, deliverable_id,"
                        + " dedupe_key, kind, storage, source, status, content_status, title,"
                        + " workspace_path, sha256, object_key, size_bytes, revision,"
                        + " latest_turn_id, gmt_create, gmt_modified, version)"
                        + " VALUES (?, ?, 'dlv_obj', ?, 'file', 'workspace', 'tool', 'available',"
                        + " 'available', 'Report', 'out/report.csv', ?, ?, 12, 1, 'turn-1', 1, 1, 0)",
                tenant, session, "a".repeat(64), "b".repeat(64), objectKey);
        jdbc.update(
                "INSERT INTO ma_session_deliverable (tenant_id, session_id, deliverable_id,"
                        + " dedupe_key, kind, storage, source, status, content_status, title,"
                        + " url, revision, latest_turn_id, gmt_create, gmt_modified, version)"
                        + " VALUES (?, ?, 'dlv_meta', ?, 'link', 'external_url', 'client',"
                        + " 'available', 'none', 'PR Link', 'https://example.com/pr/1', 1,"
                        + " 'turn-1', 1, 1, 0)",
                tenant, session, "c".repeat(64));
        jdbc.update(
                "INSERT INTO ma_session_deliverable_turn (tenant_id, session_id, deliverable_id,"
                        + " turn_id, action, revision, source, occurred_at)"
                        + " VALUES (?, ?, 'dlv_obj', 'turn-1', 'created', 1, 'tool', 1)",
                tenant, session);
        jdbc.update(
                "INSERT INTO ma_session_deliverable_turn (tenant_id, session_id, deliverable_id,"
                        + " turn_id, action, revision, source, occurred_at)"
                        + " VALUES (?, ?, 'dlv_meta', 'turn-1', 'created', 1, 'client', 1)",
                tenant, session);
        jdbc.update("DELETE FROM ma_output_capture WHERE tenant_id = ? AND session_id = ?",
                tenant, session);
        retire();

        // MySQL-only collector refuses to drop a session solely because of external deliverable objects.
        var mysqlProps = new ManagedAgentProperties();
        mysqlProps.getToolPublication().setDeletionGrace(Duration.ZERO);
        var mysqlCollector = SessionResourceCollectionCollector.mysqlOnly(jdbc, manager, mysqlProps);
        jdbc.update("UPDATE ma_operation SET available_at = 0 WHERE operation_kind = 'SESSION_RESOURCE_GC'");
        assertThat(mysqlCollector.runOnce()).isFalse();
        assertThat(ledger().get("gc_blocker")).isEqualTo("external_storage_present");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_deliverable WHERE tenant_id = ?"
                + " AND session_id = ?", Long.class, tenant, session)).isEqualTo(2);

        // Full collector with object store retries cleanly after a transient object-delete failure.
        var objects = org.mockito.Mockito.mock(
                com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore.class);
        org.mockito.Mockito.doThrow(new IllegalStateException("transient object delete outage"))
                .doNothing()
                .when(objects).deleteIfPresent(objectKey);
        var fullProps = new ManagedAgentProperties();
        fullProps.getToolPublication().setGcEnabled(true);
        fullProps.getToolPublication().setDeletionGrace(Duration.ZERO);
        var fullCollector = new SessionResourceCollectionCollector(jdbc, manager, fullProps, objects);
        jdbc.update("UPDATE ma_operation SET available_at = 0, failure_code = NULL"
                + " WHERE operation_kind = 'SESSION_RESOURCE_GC'");

        // Pass 1 deletes deliverable turn attributions.
        assertThat(fullCollector.runOnce()).isTrue();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_deliverable_turn"
                + " WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, session)).isZero();

        // Pass 2 deletes metadata-only row, attempts object delete, fails transiently without dropping object row.
        assertThatThrownBy(fullCollector::runOnce)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("transient object delete outage");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_deliverable"
                + " WHERE tenant_id = ? AND session_id = ? AND deliverable_id = 'dlv_obj'",
                Long.class, tenant, session)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT is_resource_gc_completed FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ?", Boolean.class, tenant, session)).isFalse();

        // Pass 3 retries object delete, removes object row, and settles session GC completely.
        jdbc.update("UPDATE ma_operation SET available_at = 0, claim_until = NULL"
                + " WHERE operation_kind = 'SESSION_RESOURCE_GC'");
        assertThat(fullCollector.runOnce()).isTrue();
        org.mockito.Mockito.verify(objects, org.mockito.Mockito.times(2)).deleteIfPresent(objectKey);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_deliverable"
                + " WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, session)).isZero();
        assertThat(fullCollector.runOnce()).isTrue();
        assertThat(jdbc.queryForObject("SELECT is_resource_gc_completed FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ?", Boolean.class, tenant, session)).isTrue();
        assertThat(ledger().get("state")).isEqualTo("SUCCEEDED");
    }

    @Test
    void concurrentRecoveryDuringDeliverableObjectDeleteLeavesNoRowPointingToDeletedBytes() {
        initSession();
        head(session);
        String key1 = "managed-deliverables/scope/dlv_obj_1/1/uuid-1";
        String key2 = "managed-deliverables/scope/dlv_obj_2/1/uuid-2";
        jdbc.update(
                "INSERT INTO ma_session_deliverable (tenant_id, session_id, deliverable_id,"
                        + " dedupe_key, kind, storage, source, status, content_status, title,"
                        + " workspace_path, size_bytes, sha256, object_key, revision,"
                        + " latest_turn_id, gmt_create, gmt_modified, version)"
                        + " VALUES (?, ?, 'dlv_obj_1', ?, 'file', 'workspace', 'tool',"
                        + " 'available', 'available', 'One', 'out/one.txt', 10, ?, ?, 1,"
                        + " 'turn-1', 1, 1, 0)",
                tenant, session, "1".repeat(64), "a".repeat(64), key1);
        jdbc.update(
                "INSERT INTO ma_session_deliverable (tenant_id, session_id, deliverable_id,"
                        + " dedupe_key, kind, storage, source, status, content_status, title,"
                        + " workspace_path, size_bytes, sha256, object_key, revision,"
                        + " latest_turn_id, gmt_create, gmt_modified, version)"
                        + " VALUES (?, ?, 'dlv_obj_2', ?, 'file', 'workspace', 'tool',"
                        + " 'available', 'available', 'Two', 'out/two.txt', 10, ?, ?, 1,"
                        + " 'turn-1', 1, 1, 0)",
                tenant, session, "2".repeat(64), "b".repeat(64), key2);
        jdbc.update("DELETE FROM ma_output_capture WHERE tenant_id = ? AND session_id = ?",
                tenant, session);
        retire();

        var deletedKeys = new java.util.ArrayList<String>();
        var objects = org.mockito.Mockito.mock(
                com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore.class);
        org.mockito.Mockito.doAnswer(invocation -> {
            String key = invocation.getArgument(0);
            deletedKeys.add(key);
            if (key1.equals(key)) {
                recovery("op-concurrent", "CAPTURING");
            }
            return null;
        }).when(objects).deleteIfPresent(org.mockito.ArgumentMatchers.anyString());

        var props = new ManagedAgentProperties();
        props.getToolPublication().setGcEnabled(true);
        props.getToolPublication().setDeletionGrace(Duration.ZERO);
        var collector = new SessionResourceCollectionCollector(jdbc, manager, props, objects);
        jdbc.update("UPDATE ma_operation SET available_at = 0"
                + " WHERE operation_kind = 'SESSION_RESOURCE_GC'");

        assertThat(collector.runOnce()).isFalse();
        // key1 was deleted inside its guarded transaction and its row was deleted in the same commit;
        // key2 was deferred by the newly observed recovery before its bytes were ever touched.
        assertThat(deletedKeys).containsExactly(key1);
        var remaining = jdbc.queryForList(
                "SELECT deliverable_id, object_key FROM ma_session_deliverable"
                        + " WHERE tenant_id = ? AND session_id = ? ORDER BY deliverable_id",
                tenant, session);
        assertThat(remaining).singleElement().satisfies(row -> {
            assertThat(row.get("deliverable_id")).isEqualTo("dlv_obj_2");
            assertThat(row.get("object_key")).isEqualTo(key2);
        });
        assertThat(ledger().get("gc_blocker")).isEqualTo("collection_retry");
        assertThat(jdbc.queryForObject("SELECT is_resource_gc_completed FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ?", Boolean.class, tenant, session)).isFalse();
    }

    @Test
    void mysqlOnlyGcDeletesMetadataOnlyDeliverables() {
        initSession();
        head(session);
        jdbc.update(
                "INSERT INTO ma_session_deliverable (tenant_id, session_id, deliverable_id,"
                        + " dedupe_key, kind, storage, source, status, content_status, title,"
                        + " url, revision, latest_turn_id, gmt_create, gmt_modified, version)"
                        + " VALUES (?, ?, 'dlv_meta_only', ?, 'link', 'external_url', 'client',"
                        + " 'available', 'none', 'Docs', 'https://example.com/docs', 1,"
                        + " 'turn-1', 1, 1, 0)",
                tenant, session, "d".repeat(64));
        jdbc.update(
                "INSERT INTO ma_session_deliverable_turn (tenant_id, session_id, deliverable_id,"
                        + " turn_id, action, revision, source, occurred_at)"
                        + " VALUES (?, ?, 'dlv_meta_only', 'turn-1', 'created', 1, 'client', 1)",
                tenant, session);
        jdbc.update("DELETE FROM ma_output_capture WHERE tenant_id = ? AND session_id = ?",
                tenant, session);
        retire();

        var mysqlProps = new ManagedAgentProperties();
        mysqlProps.getToolPublication().setDeletionGrace(Duration.ZERO);
        var mysqlCollector = SessionResourceCollectionCollector.mysqlOnly(jdbc, manager, mysqlProps);
        jdbc.update("UPDATE ma_operation SET available_at = 0 WHERE operation_kind = 'SESSION_RESOURCE_GC'");
        for (int pass = 0; pass < 6 && !"SUCCEEDED".equals(ledger().get("state")); pass++) {
            assertThat(mysqlCollector.runOnce()).isTrue();
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_deliverable"
                + " WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, session)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_deliverable_turn"
                + " WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, session)).isZero();
        assertThat(jdbc.queryForObject("SELECT is_resource_gc_completed FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ?", Boolean.class, tenant, session)).isTrue();
    }

    private void commitMcp(ExtensionRecordJournal journal, String id, String domain,
            JsonNode record, List<ManagedSessionStoreModels.CommitResource> resources) {
        var request = journal.requestDomain(id, domain, record, resources, 1000);
        tx.executeWithoutResult(status -> journal.commit(request));
        journal.committed(request);
    }

    private static void mcpRun(ObjectNode record, String state, String execution) {
        ObjectNode run = record.withObject("/run").put("state", state).put("execution", execution);
        run.putObject("runtime").put("runtimeBindingId", "runtime-1").put("generation", "1");
    }

    private static ManagedSessionStoreModels.CommitResource mcpResource(String id, String kind,
            String content) {
        byte[] bytes = content.getBytes(StandardCharsets.UTF_8);
        return new ManagedSessionStoreModels.CommitResource(id, kind, 1, bytes.length,
                ToolPublicationContract.sha256(bytes), Base64.getEncoder().encodeToString(bytes));
    }

    private static ObjectNode mcpRef(ManagedSessionStoreModels.CommitResource resource) {
        return new ObjectMapper().createObjectNode().put("resourceId", resource.resourceId())
                .put("kind", resource.kind()).put("schemaVersion", resource.schemaVersion())
                .put("byteLength", resource.byteLength()).put("digest", resource.digest());
    }
}
