package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedModelDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedModelAttemptStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.PreparedStatementSetter;
import org.springframework.jdbc.core.ResultSetExtractor;
import org.springframework.jdbc.core.RowCallbackHandler;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedModelAttemptProjectionTest {
    private static final String TENANT = "attempt-proj-tenant";
    private static final String WORKSPACE = "attempt-proj-workspace";
    private static final String MODEL_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    private final ObjectMapper json = new ObjectMapper();
    private ObservedJdbc jdbc;
    private JdbcManagedSessionStore sessions;
    private JdbcManagedExtensionRecordStore records;
    private JdbcManagedModelAttemptStore attempts;
    private TransactionTemplate transactions;

    @BeforeEach
    void setUp() {
        DataSource source = dataSource();
        jdbc = new ObservedJdbc(source);
        records = new JdbcManagedExtensionRecordStore(jdbc);
        records.configureModelAttempts(true, 1_000);
        attempts = new JdbcManagedModelAttemptStore(jdbc);
        sessions = VerificationFixtures.managedSessionStore(jdbc, records);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
    }

    protected DataSource dataSource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:attempt-proj-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        return source;
    }

    @Test
    void retainsOverTwentyAttemptsWithIdempotentProjectionAndKeysetPagination() throws Exception {
        String sessionId = "attempts-over-20-" + UUID.randomUUID().toString().substring(0, 8);
        var journal = open(TENANT, sessionId);

        List<ObjectNode> allSamples = new ArrayList<>();
        for (int i = 1; i <= 25; i++) {
            allSamples.add(v2Sample(i, i <= 15 ? "turn-1" : "turn-2", i % 5 == 0 ? "hook" : "main"));
        }

        // First commit carries samples 1..15; second commit carries sliding window 6..25 (overlap 6..15).
        ObjectNode firstBody = v2SnapshotBody(1, allSamples.subList(0, 15), 15);
        commit(journal, snapshotRequest(journal, "snap-1", firstBody));
        ObjectNode secondBody = v2SnapshotBody(2, allSamples.subList(5, 25), 25);
        commit(journal, snapshotRequest(journal, "snap-2", secondBody));

        long head = Long.parseLong(records.diagnosticCommittedSequence(TENANT, sessionId));
        var page1 = attempts.listAttempts(TENANT, sessionId, null, null, head, null, null, 10);
        assertThat(page1.items()).hasSize(10);
        assertThat(page1.hasMore()).isTrue();
        var page2 = attempts.listAttempts(TENANT, sessionId, null, null, head, page1.lastTime(), page1.lastKey(), 10);
        assertThat(page2.items()).hasSize(10);
        assertThat(page2.hasMore()).isTrue();
        var page3 = attempts.listAttempts(TENANT, sessionId, null, null, head, page2.lastTime(), page2.lastKey(), 10);
        assertThat(page3.items()).hasSize(5);
        assertThat(page3.hasMore()).isFalse();

        List<String> returnedIds = new ArrayList<>();
        page1.items().forEach(item -> returnedIds.add(item.get("executionId").asText()));
        page2.items().forEach(item -> returnedIds.add(item.get("executionId").asText()));
        page3.items().forEach(item -> returnedIds.add(item.get("executionId").asText()));
        assertThat(returnedIds).hasSize(25).doesNotHaveDuplicates();
        assertThat(returnedIds.getFirst()).isEqualTo(allSamples.get(24).get("executionId").asText());
        assertThat(returnedIds.getLast()).isEqualTo(allSamples.get(0).get("executionId").asText());

        // Turn and source filters.
        var turn2 = attempts.listAttempts(TENANT, sessionId, "turn-2", null, head, null, null, 50);
        assertThat(turn2.items()).hasSize(10);
        var turn2Hooks = attempts.listAttempts(TENANT, sessionId, "turn-2", "hook", head, null, null, 2);
        assertThat(turn2Hooks.items()).hasSize(2);
        assertThat(turn2Hooks.hasMore()).isFalse();

        // Recent window truncation flag.
        var capped = attempts.listRecentAttempts(TENANT, sessionId, head, 12);
        assertThat(capped.items()).hasSize(12);
        assertThat(capped.truncated()).isTrue();
    }

    @Test
    void upgradesV1ToV2RejectsDowngradeAndCountsSessionTurns() throws Exception {
        String sessionId = "v1-to-v2-" + UUID.randomUUID().toString().substring(0, 8);
        var journal = open(TENANT, sessionId);

        ObjectNode v1 = json.readTree(VerificationFixtures.moduleRoot()
                .resolve("../core/src/managed-runtime/contracts/managed-model-statistics-v1.fixtures.json").toFile())
                .get("valid").get(0).get("body").deepCopy();
        v1.withObject("/statistics").put("snapshotRevision", 1);
        String unknownModelKey = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
        ObjectNode namedModel = v1.withObject("/statistics").withArray("models").addObject()
                .put("key", MODEL_KEY).put("name", "qwen-v1-named").put("nameTruncated", false);
        namedModel.set("metrics", v1.at("/statistics/totals").deepCopy());
        ObjectNode v1NamedSample = v1.withObject("/statistics").withArray("recent").addObject();
        v1NamedSample.put("executionId", "00000000-0000-4000-8000-000000000001")
                .put("source", "main").put("modelKey", MODEL_KEY).put("at", 5000)
                .put("outcome", "success").put("durationMs", 200).putNull("ttftMs")
                .putNull("generationMs").put("outputTokens", 12).putNull("failureKind")
                .putNull("statusCode").put("backoffRetryOrdinal", 0);
        ObjectNode v1UnknownSample = v1.withObject("/statistics").withArray("recent").addObject();
        v1UnknownSample.put("executionId", "00000000-0000-4000-8000-000000000099")
                .put("source", "main").put("modelKey", unknownModelKey).put("at", 5100)
                .put("outcome", "success").put("durationMs", 150).putNull("ttftMs")
                .putNull("generationMs").put("outputTokens", 8).putNull("failureKind")
                .putNull("statusCode").put("backoffRetryOrdinal", 0);
        commit(journal, mainRequest(journal, "v1-main", v1));

        ObjectNode v2 = v2SnapshotBody(2, List.of(v2Sample(2, "turn-2", "main")), 2);
        commit(journal, snapshotRequest(journal, "v2-snap", v2));

        long head = Long.parseLong(records.diagnosticCommittedSequence(TENANT, sessionId));
        var projected = attempts.listAttempts(TENANT, sessionId, null, null, head, null, null, 10);
        assertThat(projected.items()).hasSize(3);
        // Legacy v1 sample is backfilled with startedAt = at - durationMs, resolved model name, and nullable v2 fields.
        JsonNode unknownLegacySample = projected.items().get(1);
        assertThat(unknownLegacySample.get("model").isNull()).isTrue();
        JsonNode legacySample = projected.items().get(2);
        assertThat(legacySample.get("startedAt").longValue()).isEqualTo(4800L);
        assertThat(legacySample.get("model").textValue()).isEqualTo("qwen-v1-named");
        assertThat(legacySample.get("inputTokens").isNull()).isTrue();

        // Attempting a v2 -> v1 downgrade must be rejected.
        ObjectNode downgrade = v1.deepCopy();
        downgrade.withObject("/statistics").put("snapshotRevision", 3);
        downgrade.withObject("/statistics/totals/requests").put("total", 2).put("success", 2);
        downgrade.withObject("/statistics/sources/main/requests").put("total", 2).put("success", 2);
        assertThatThrownBy(() -> commit(journal, mainRequest(journal, "v1-downgrade", downgrade)))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("downgrade");

        // Verify ma_turn count & turn window queries.
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                + " payload_digest, status, gmt_create, gmt_modified) VALUES"
                + " (?, ?, 'turn-1', ?, '[]', 'sha256:0000000000000000000000000000000000000000000000000000000000000001',"
                + " 'COMPLETED', 1000, 1500),"
                + " (?, ?, 'turn-2', ?, '[]', 'sha256:0000000000000000000000000000000000000000000000000000000000000002',"
                + " 'COMPLETED', 2000, 2500)",
                TENANT, sessionId, "prompt-of-turn-1", TENANT, sessionId, "prompt-of-turn-2");
        assertThat(attempts.countSessionTurns(TENANT, sessionId)).isEqualTo(2L);
        // Attempt records store the Harness prompt id; the public Turn id is looked up, in bounded chunks.
        List<String> probe = new ArrayList<>(List.of("prompt-of-turn-1", "prompt-of-turn-2", "not-a-prompt"));
        for (int i = 0; i < 450; i++) {
            probe.add("filler-" + i);
        }
        assertThat(attempts.publicTurnIds(TENANT, sessionId, probe))
                .containsExactlyInAnyOrderEntriesOf(java.util.Map.of(
                        "prompt-of-turn-1", "turn-1", "prompt-of-turn-2", "turn-2"));
        assertThat(attempts.publicTurnIds("other-tenant", sessionId, probe)).isEmpty();
        assertThat(attempts.promptIdOf(TENANT, sessionId, "turn-2")).isEqualTo("prompt-of-turn-2");
        assertThat(attempts.promptIdOf(TENANT, sessionId, "turn-9")).isNull();
        assertThat(attempts.listSessionTurns(TENANT, sessionId, 10))
                .extracting(t -> t.turnId())
                .containsExactly("turn-2", "turn-1");
    }

    @Test
    void listsCompactionTimestampsPastNewerNoopAndFailedRecords() throws Exception {
        String sessionId = "compactions-" + UUID.randomUUID().toString().substring(0, 8);
        var journal = open(TENANT, sessionId);
        long head = 10_000;
        // An old successful compression sits below more than one scan batch of
        // newer settled noop and failed maintenance records.
        insertHistoryMaintenance(sessionId, "compaction-old", 1_000, 1_000, "compressed");
        for (int i = 0; i < 70; i++) {
            insertHistoryMaintenance(sessionId, "settled-" + i, 2_000 + i, 2_000 + i,
                    i % 2 == 0 ? "noop" : "failed");
        }
        insertHistoryMaintenance(sessionId, "compaction-new", 3_000, 3_000, "compressed");

        assertThat(attempts.listCompactionTimestamps(TENANT, sessionId, head, 60))
                .containsExactly(3_000L, 1_000L);
        jdbc.queries.clear();
        assertThat(attempts.listCompactionTimestamps(TENANT, sessionId, head, 60))
                .containsExactly(3_000L, 1_000L);
        assertThat(jdbc.queries).filteredOn(sql -> sql.contains("FROM ma_resource")).hasSize(2);
        assertThat(attempts.listCompactionTimestamps(TENANT, sessionId, head, 1))
                .containsExactly(3_000L);
        assertThat(attempts.listCompactionTimestamps(TENANT, sessionId, 1_500L, 60))
                .containsExactly(1_000L);
    }

    @Test
    void batchesResourceReadsAcrossChunkBoundariesAndFailsClosedWhenMissing() throws Exception {
        String sessionId = "batched-attempts-" + UUID.randomUUID().toString().substring(0, 8);
        open(TENANT, sessionId);
        // 205 rows strictly exceeds LOOKUP_CHUNK (200), exercising the second chunk.
        String lastResourceId = null;
        String secondChunkResourceId = null;
        byte[] secondChunkBytes = null;
        for (int i = 1; i <= 205; i++) {
            ObjectNode sample = v2Sample(i, "turn-1", "main");
            byte[] bytes = ExtensionRecordJournal.bytes(sample);
            String resourceId = ManagedModelDiagnostics.ATTEMPT_PROJECTION_KIND + ":"
                    + ExtensionRecordJournal.sha256(bytes);
            lastResourceId = resourceId;
            if (i == 1) {
                secondChunkResourceId = resourceId;
                secondChunkBytes = bytes;
            }
            jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id,"
                            + " kind, schema_version, byte_length, sha256, storage_kind, inline_bytes,"
                            + " publish_command_id, state, gmt_create) VALUES (?, ?, ?, ?, ?,"
                            + " 1, ?, ?, 'MYSQL_INLINE', ?, ?, 'REFERENCED', ?)",
                    TENANT, WORKSPACE, sessionId, resourceId, ManagedModelDiagnostics.ATTEMPT_PROJECTION_KIND,
                    bytes.length, ExtensionRecordJournal.sha256(bytes), bytes, "pub-" + i,
                    sample.get("at").longValue());
            jdbc.update("INSERT INTO ma_session_record (record_kind, tenant_id, workspace_id, session_id,"
                            + " domain, record_id, revision, record_resource_id, gmt_create, started_at,"
                            + " settled_at, first_sequence) VALUES ('DOMAIN', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    TENANT, WORKSPACE, sessionId, ManagedModelDiagnostics.ATTEMPTS_DOMAIN,
                    sample.get("executionId").textValue(), i, resourceId, sample.get("at").longValue(),
                    sample.get("startedAt").longValue(), sample.get("at").longValue(), i);
        }

        jdbc.queries.clear();
        var recent = attempts.listRecentAttempts(TENANT, sessionId, 1_000L, 205);
        assertThat(recent.items()).hasSize(205);
        assertThat(recent.truncated()).isFalse();
        assertThat(recent.items().get(204).get("executionId").asText())
                .isEqualTo("00000000-0000-4000-8000-000000000001");
        assertThat(jdbc.queries).filteredOn(sql -> sql.contains("FROM ma_resource")).hasSize(2);

        jdbc.queries.clear();
        var page = attempts.listAttempts(TENANT, sessionId, null, null, 1_000L, null, null, 20);
        assertThat(page.items()).hasSize(20);
        assertThat(page.hasMore()).isTrue();
        assertThat(jdbc.queries).filteredOn(sql -> sql.contains("FROM ma_resource")).hasSize(1);

        // Corrupting a resource in the second lookup chunk must fail closed on both read paths.
        byte[] corrupt = secondChunkBytes.clone();
        corrupt[corrupt.length - 1] ^= 0x20;
        jdbc.update("UPDATE ma_resource SET inline_bytes = ? WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                corrupt, TENANT, sessionId, secondChunkResourceId);
        assertThatThrownBy(() -> attempts.listRecentAttempts(TENANT, sessionId, 1_000L, 205))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("committed MCP resource is corrupt");
        assertThatThrownBy(() -> attempts.listAttempts(TENANT, sessionId, null, null, 1_000L, null, null, 205))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("committed MCP resource is corrupt");
        jdbc.update("UPDATE ma_resource SET inline_bytes = ? WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                secondChunkBytes, TENANT, sessionId, secondChunkResourceId);

        // Deleting a referenced resource must still fail closed.
        jdbc.update("DELETE FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                TENANT, sessionId, lastResourceId);
        assertThatThrownBy(() -> attempts.listRecentAttempts(TENANT, sessionId, 1_000L, 5))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("Missing committed MCP resource");
    }

    @Test
    void skipsAttemptProjectionWhenDisabledWhilePersistingV2Snapshot() throws Exception {
        String sessionId = "attempts-disabled-" + UUID.randomUUID().toString().substring(0, 8);
        var journal = open(TENANT, sessionId);
        records.configureModelAttempts(false, 1_000);

        List<ObjectNode> samples = List.of(
                v2Sample(1, "turn-1", "main"),
                v2Sample(2, "turn-1", "main"));
        commit(journal, snapshotRequest(journal, "snap-disabled", v2SnapshotBody(1, samples, 2)));

        var diagnostics = records.findModelDiagnostics(TENANT, sessionId);
        assertThat(diagnostics.statistics()).isNotNull();
        assertThat(diagnostics.statistics().path("version").asInt()).isEqualTo(2);
        assertThat(diagnostics.statistics().at("/totals/requests/total").asLong()).isEqualTo(2L);
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_record WHERE tenant_id = ? AND session_id = ? AND domain = ?",
                Integer.class, TENANT, sessionId, ManagedModelDiagnostics.ATTEMPTS_DOMAIN)).isZero();
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND kind = ?",
                Integer.class, TENANT, sessionId, ManagedModelDiagnostics.ATTEMPT_PROJECTION_KIND)).isZero();
    }

    @Test
    void avoidsNormalPathReadBackAndRefDeleteAndEvictsOldestBeyondSessionCap() throws Exception {
        String sessionId = "attempts-cap-" + UUID.randomUUID().toString().substring(0, 8);
        var journal = open(TENANT, sessionId);
        records.configureModelAttempts(true, 5);

        List<ObjectNode> all = new ArrayList<>();
        for (int i = 1; i <= 8; i++) {
            all.add(v2Sample(i, "turn-1", "main"));
        }

        // First commit (4 samples <= cap 5): no ma_resource SELECT read-back, no redundant ref DELETE,
        // and no overflow COUNT query on the hot commit path.
        jdbc.queries.clear();
        jdbc.updates.clear();
        commit(journal, snapshotRequest(journal, "snap-cap-1", v2SnapshotBody(1, all.subList(0, 4), 4)));
        long attemptResourceSelects = jdbc.queries.stream()
                .filter(sql -> sql.contains("FROM ma_resource") && !sql.contains("ma_resource_ref"))
                .count();
        long attemptRefDeletes = jdbc.updates.stream()
                .filter(sql -> sql.contains("DELETE FROM ma_resource_ref"))
                .count();
        // Only the latest snapshot record writes one ref delete; per-attempt inserts add zero ref deletes.
        assertThat(attemptRefDeletes).isEqualTo(1L);
        // Only the incoming stats resource is read back for commit validation; projected attempts do not read back.
        assertThat(attemptResourceSelects).isLessThanOrEqualTo(2L);
        assertThat(jdbc.queries.stream()
                .filter(sql -> sql.contains("COUNT(*)") && sql.contains("ma_session_record"))
                .count()).isZero();

        // Second commit brings total to 8 > cap 5: oldest 3 rows (1..3) are evicted cleanly across all 3 tables.
        commit(journal, snapshotRequest(journal, "snap-cap-2", v2SnapshotBody(2, all.subList(4, 8), 8)));
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_record WHERE tenant_id = ? AND session_id = ? AND domain = ?",
                Integer.class, TENANT, sessionId, ManagedModelDiagnostics.ATTEMPTS_DOMAIN)).isEqualTo(5);
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND kind = ?",
                Integer.class, TENANT, sessionId, ManagedModelDiagnostics.ATTEMPT_PROJECTION_KIND)).isEqualTo(5);
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ?"
                        + " AND owner_kind = 'SESSION_RECORD' AND resource_id LIKE ?",
                Integer.class, TENANT, sessionId, ManagedModelDiagnostics.ATTEMPT_PROJECTION_KIND + ":%"))
                .isEqualTo(5);

        long head = Long.parseLong(records.diagnosticCommittedSequence(TENANT, sessionId));
        var page = attempts.listAttempts(TENANT, sessionId, null, null, head, null, null, 20);
        assertThat(page.items()).hasSize(5);
        assertThat(page.items().getFirst().path("executionId").asText())
                .isEqualTo(all.get(7).path("executionId").asText());
        assertThat(page.items().getLast().path("executionId").asText())
                .isEqualTo(all.get(3).path("executionId").asText());

        // DuplicateKeyException branch still reads back and rejects a conflicting digest.
        ObjectNode conflictSample = v2Sample(9, "turn-1", "main");
        byte[] sampleBytes = conflictSample.toString().getBytes(StandardCharsets.UTF_8);
        String digest = ExtensionRecordJournal.sha256(sampleBytes);
        String resourceId = ManagedModelDiagnostics.ATTEMPT_PROJECTION_KIND + ":" + digest;
        byte[] mismatched = "{\"wrong\":true}".getBytes(StandardCharsets.UTF_8);
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id,"
                        + " kind, schema_version, byte_length, sha256, storage_kind, inline_bytes, state, gmt_create)"
                        + " VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'MYSQL_INLINE', ?, 'REFERENCED', 1)",
                TENANT, WORKSPACE, sessionId, resourceId, ManagedModelDiagnostics.ATTEMPT_PROJECTION_KIND,
                mismatched.length, ExtensionRecordJournal.sha256(mismatched), mismatched);
        var conflictReq = snapshotRequest(journal, "snap-conflict",
                v2SnapshotBody(3, List.of(conflictSample), 9));
        assertThatThrownBy(() -> commit(journal, conflictReq))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("digest conflict");
    }

    @Test
    void projectsCompressionAttemptsFromSchemaVersion3HistoryMaintenanceWithoutSubsequentTurn() throws Exception {
        String sessionId = "manual-compress-v3-" + UUID.randomUUID().toString().substring(0, 8);
        var journal = open(TENANT, sessionId);
        byte[] reqBytes = "{}".getBytes(StandardCharsets.UTF_8);
        var reqResource = ManagedExtensionRecordStoreTest.hookResource("compress-req", "managed-message", reqBytes);

        ObjectNode body = json.createObjectNode().put("schemaVersion", 3).put("kind", "context_compression")
                .put("operationId", "op_manual_v3").put("expectedCompactionRevision", 0).put("historyCutSequence", 0)
                .put("phase", "admitted").put("attempt", 0);
        body.set("requestRef", ManagedExtensionRecordStoreTest.hookRef(reqResource));
        for (String key : List.of("candidateRef", "outcome", "failureCode", "compactionRevision",
                "modelStatsRef", "apiErrorDetail")) {
            body.putNull(key);
        }
        ObjectNode run = body.putObject("run").put("state", "admitted");
        for (String key : List.of("reason", "definition", "executionCallId", "effectId", "dispatchId",
                "deliveryId", "execution", "runtime", "delivery")) {
            run.putNull(key);
        }
        commit(journal, journal.requestDomain("v3-admit", "history_maintenance", body, List.of(reqResource), 1_000));

        body.put("phase", "generating").put("attempt", 1);
        run.put("state", "running");
        commit(journal, journal.requestDomain("v3-gen", "history_maintenance", body, List.of(reqResource), 2_000));

        // Settled noop with schemaVersion 3 and a non-null modelStatsRef containing 1 compression attempt.
        ObjectNode statsBody = v2SnapshotBody(1, List.of(v2Sample(1, null, "compression")), 1);
        byte[] statsBytes = ExtensionRecordJournal.bytes(statsBody);
        String statsResId = ManagedModelDiagnostics.STATS_KIND + ":" + ExtensionRecordJournal.sha256(statsBytes);
        var statsResource = new CommitResource(statsResId, ManagedModelDiagnostics.STATS_KIND, 1, statsBytes.length,
                ExtensionRecordJournal.sha256(statsBytes), Base64.getEncoder().encodeToString(statsBytes));
        body.put("phase", "settled").put("outcome", "noop");
        body.set("modelStatsRef", ManagedExtensionRecordStoreTest.hookRef(statsResource));
        run.put("state", "settled");
        commit(journal, journal.requestDomain("v3-settle", "history_maintenance", body,
                List.of(reqResource, statsResource), 3_000));

        // Without any subsequent user turn, both the statistics snapshot and the compression attempt are projected.
        var diagnostics = records.findModelDiagnostics(TENANT, sessionId);
        assertThat(diagnostics.statistics()).isNotNull();
        assertThat(diagnostics.statistics().at("/totals/requests/total").asInt()).isEqualTo(1);
        long head = Long.parseLong(records.diagnosticCommittedSequence(TENANT, sessionId));
        var projected = attempts.listAttempts(TENANT, sessionId, null, "compression", head, null, null, 10);
        assertThat(projected.items()).hasSize(1);
        assertThat(projected.items().get(0).get("source").textValue()).isEqualTo("compression");
    }

    private void insertHistoryMaintenance(String sessionId, String recordId, long createdAt,
            long settledAt, String outcome) throws Exception {
        byte[] bytes = ExtensionRecordJournal.bytes(json.createObjectNode()
                .put("schemaVersion", 1).put("recordId", recordId).put("outcome", outcome));
        String resourceId = ExtensionRecordJournal.resourceId(bytes);
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id,"
                + " kind, schema_version, byte_length, sha256, storage_kind, inline_bytes,"
                + " publish_command_id, state, gmt_create) VALUES (?, ?, ?, ?, 'managed-message',"
                + " 1, ?, ?, 'MYSQL_INLINE', ?, ?, 'REFERENCED', ?)",
                TENANT, WORKSPACE, sessionId, resourceId, bytes.length,
                ExtensionRecordJournal.sha256(bytes), bytes, "publish-" + recordId, createdAt);
        jdbc.update("INSERT INTO ma_session_record (record_kind, tenant_id, workspace_id, session_id,"
                + " domain, record_id, operation_id, revision, record_resource_id, gmt_create,"
                + " started_at, settled_at, first_sequence) VALUES ('DOMAIN', ?, ?, ?,"
                + " 'history_maintenance', ?, ?, 1, ?, ?, ?, ?, ?)",
                TENANT, WORKSPACE, sessionId, recordId, "op-" + recordId, resourceId,
                createdAt, createdAt, settledAt, createdAt);
    }

    private ObjectNode v2Sample(int index, String turnId, String source) {
        ObjectNode sample = json.createObjectNode();
        String execId = String.format("00000000-0000-4000-8000-%012d", index);
        long startedAt = 1766000000000L + index * 1000L;
        long durationMs = 250L + index;
        sample.put("executionId", execId)
                .put("source", source)
                .put("modelKey", MODEL_KEY)
                .put("startedAt", startedAt)
                .put("at", startedAt + durationMs)
                .put("outcome", "success")
                .put("durationMs", durationMs)
                .put("ttftMs", 50)
                .put("generationMs", durationMs - 50)
                .put("firstVisibleOffsetMs", 60)
                .put("model", "qwen-test")
                .put("turnId", turnId)
                .put("attemptId", "att-" + index)
                .put("inputTokens", 1000 + index * 10)
                .put("outputTokens", 100 + index)
                .put("cachedTokens", 500)
                .put("thoughtsTokens", 20)
                .put("totalTokens", 1100 + index * 11)
                .putNull("failureKind")
                .putNull("statusCode")
                .put("backoffRetryOrdinal", 0);
        return sample;
    }

    private ObjectNode v2SnapshotBody(long revision, List<ObjectNode> recent, int totalRequests) throws Exception {
        ObjectNode template = json.readTree(VerificationFixtures.moduleRoot()
                .resolve("../core/src/managed-runtime/contracts/managed-model-statistics-v2.fixtures.json").toFile())
                .get("valid").get(0).get("body").deepCopy();
        ObjectNode body = json.createObjectNode().put("version", 1).putNull("budget").putNull("context");
        ObjectNode stats = template.get("statistics").deepCopy();
        stats.put("snapshotRevision", revision);
        stats.put("observedAt", recent.getLast().get("at").longValue());
        stats.withObject("/totals/requests").put("total", totalRequests).put("success", totalRequests);
        stats.withObject("/sources/main/requests").put("total", totalRequests).put("success", totalRequests);
        stats.withObject("/models/0/metrics/requests").put("total", totalRequests).put("success", totalRequests);
        ArrayNode recentNode = stats.putArray("recent");
        recent.forEach(item -> recentNode.add(item.deepCopy()));
        body.set("statistics", stats);
        return body;
    }

    private ExtensionRecordJournal open(String tenant, String session) {
        jdbc.update("INSERT IGNORE INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, ?, 1,"
                + " 'storage', 'Workspace', ?, ?, 'ACTIVE')", tenant, WORKSPACE,
                WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified,"
                + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative,"
                + " context_config_ref, context_revision, workspace_config_ref, workspace_policy_ref)"
                + " VALUES (?, ?, 'qwen-code', 1, 1, ?, 1, 'storage', '.', ?, 1, ?, ?)", tenant,
                session, WORKSPACE, WorkspaceExecutionProfile.CONTEXT_CONFIG_REF,
                WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        return transactions.execute(status -> new ExtensionRecordJournal(sessions, tenant, WORKSPACE, session).open());
    }

    private CommitTransactionRequest snapshotRequest(ExtensionRecordJournal journal, String command, ObjectNode body) {
        byte[] bytes = ExtensionRecordJournal.bytes(body);
        String resource = ExtensionRecordJournal.resourceId(bytes);
        var base = journal.request("hostedModelAttempt", command, bytes, 1000, event -> {
            event.put("kind", "turn.settled").put("eventId", "settled:" + command);
            ObjectNode payload = event.putObject("payload").put("turnId", "turn-1").put("outcome", "completed")
                    .put("stopReason", "end_turn").putNull("resultRef").putNull("pendingOwnersRef");
            payload.putObject("usageRef").put("resourceId", resource).put("kind", ManagedModelDiagnostics.STATS_KIND)
                    .put("schemaVersion", 1).put("byteLength", bytes.length)
                    .put("digest", ExtensionRecordJournal.sha256(bytes));
        }, lines -> lines);
        return new CommitTransactionRequest(base.workspaceId(), base.writerId(), base.writerGeneration(),
                base.expectedJournalRevision(), base.expectedCommittedSequence(), base.transactionId(),
                base.operation(), base.commandId(), base.contentDigest(), base.firstSequence(),
                base.lastSequence(), base.eventCount(), base.eventsDigest(), base.previousCommitDigest(),
                base.commitDigest(), base.activationEpoch(), base.latestCheckpointResourceId(), base.recordCount(),
                base.recordBytesBase64(), base.recordDigest(), List.of(new CommitResource(resource,
                        ManagedModelDiagnostics.STATS_KIND, 1, bytes.length,
                        ExtensionRecordJournal.sha256(bytes), Base64.getEncoder().encodeToString(bytes))));
    }

    private CommitTransactionRequest mainRequest(ExtensionRecordJournal journal, String command, ObjectNode body) {
        if (!body.path("context").isNull()) {
            body.withObject("/context").put("attemptId", command);
        }
        ObjectNode route = json.createObjectNode().put("version", 1).put("turnId", body.path("turnId").asText())
                .put("model", body.path("model").asText());
        route.set("budget", body.get("budget"));
        byte[] routeBytes = ExtensionRecordJournal.bytes(route);
        CommitResource routeResource = ManagedExtensionRecordStoreTest.hookResource(
                ExtensionRecordJournal.resourceId(routeBytes), "managed-hosted-model-route", routeBytes);
        byte[] bodyBytes = ExtensionRecordJournal.bytes(body);
        String resource = ExtensionRecordJournal.resourceId(bodyBytes);
        var base = journal.request("hostedModelAttempt", command, bodyBytes, 1000, event -> {
            event.put("kind", "model.attempt").put("eventId", "attempt:" + command);
            ObjectNode payload = event.putObject("payload").put("attemptId", command).put("state", "output_committed");
            payload.putObject("usageRef").put("resourceId", resource).put("kind", ManagedModelDiagnostics.MAIN_KIND)
                    .put("schemaVersion", 1).put("byteLength", bodyBytes.length)
                    .put("digest", ExtensionRecordJournal.sha256(bodyBytes));
            payload.set("routeRef", ManagedExtensionRecordStoreTest.hookRef(routeResource));
            payload.putNull("inputCheckpointRef");
        }, lines -> lines);
        return new CommitTransactionRequest(base.workspaceId(), base.writerId(), base.writerGeneration(),
                base.expectedJournalRevision(), base.expectedCommittedSequence(), base.transactionId(),
                base.operation(), base.commandId(), base.contentDigest(), base.firstSequence(),
                base.lastSequence(), base.eventCount(), base.eventsDigest(), base.previousCommitDigest(),
                base.commitDigest(), base.activationEpoch(), base.latestCheckpointResourceId(), base.recordCount(),
                base.recordBytesBase64(), base.recordDigest(), List.of(
                        new CommitResource(resource, ManagedModelDiagnostics.MAIN_KIND, 1, bodyBytes.length,
                                ExtensionRecordJournal.sha256(bodyBytes), Base64.getEncoder().encodeToString(bodyBytes)),
                        routeResource));
    }

    private void commit(ExtensionRecordJournal journal, CommitTransactionRequest request) {
        transactions.executeWithoutResult(status -> journal.commit(request));
        journal.committed(request);
    }

    private static final class ObservedJdbc extends ManagedSchemaJdbcTemplate {
        private final List<String> queries = new ArrayList<>();
        private final List<String> updates = new ArrayList<>();

        private ObservedJdbc(DataSource source) {
            super(source);
        }

        @Override
        public <T> T query(String sql, PreparedStatementSetter setter, ResultSetExtractor<T> extractor) {
            queries.add(sql);
            return super.query(sql, setter, extractor);
        }

        @Override
        public void query(String sql, PreparedStatementSetter setter, RowCallbackHandler handler) {
            queries.add(sql);
            super.query(sql, setter, handler);
        }

        @Override
        public int update(String sql, Object... args) {
            updates.add(sql);
            return super.update(sql, args);
        }

        @Override
        public int[] batchUpdate(String sql, List<Object[]> batchArgs) {
            updates.add(sql);
            return super.batchUpdate(sql, batchArgs);
        }
    }
}
