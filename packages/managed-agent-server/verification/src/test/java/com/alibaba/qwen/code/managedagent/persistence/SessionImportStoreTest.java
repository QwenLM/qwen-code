package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellShellResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetails;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ClaimedImport;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.CompleteCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.FailCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.HeartbeatCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.HeartbeatResult;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportRecord;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedMessage;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedPart;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedToolDetailsEntry;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedTurn;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.InitiateAdmission;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.InitiateCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.Phase;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.PublicBatchCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.PublicBatchResult;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.StartAdmission;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.StartSessionSpec;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MessagePage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import javax.sql.DataSource;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class SessionImportStoreTest {
    private static final String TENANT = "import-tenant";
    private static final String ACTOR = "actor-1";
    private static final String OTHER_ACTOR = "actor-2";

    private final ObjectMapper json = new ObjectMapper();
    private Connection h2KeepAlive;
    private DataSource dataSource;
    private JdbcTemplate jdbc;
    private DataSourceTransactionManager txManager;
    private InMemoryObjectStore objects;
    private ManagedAgentProperties settings;
    private JdbcSessionImportStore importStore;
    private ManagedAgentStore agentStore;
    private JdbcManagedToolDetailsStore toolDetailsStore;

    protected DataSource createDataSource() throws SQLException {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:session-import-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000");
        h2KeepAlive = source.getConnection();
        ManagedSchema.initialize(source);
        return source;
    }

    @BeforeEach
    void setup() throws SQLException {
        dataSource = createDataSource();
        jdbc = new ManagedSchemaJdbcTemplate(dataSource);
        txManager = new DataSourceTransactionManager(dataSource);
        objects = new InMemoryObjectStore();
        settings = ossEnabledProperties();
        importStore = new JdbcSessionImportStore(jdbc, txManager, json, objects, settings);
        agentStore = new ManagedAgentStore(
                jdbc, json, Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), settings, new SdkHarnessRules(),
                new LocalWorktreeFiles(),
                new JdbcManagedSessionSkills(jdbc, json, new RequestDigests(), null),
                null, null, null, null, null, null, null, null, null, txManager, objects);
        toolDetailsStore = new JdbcManagedToolDetailsStore(
                jdbc, new JdbcManagedExtensionRecordStore(jdbc), json);
        toolDetailsStore.setObjectStore(objects);
    }

    protected JdbcSessionImportStore importStore() {
        return importStore;
    }

    protected DataSource dataSource() {
        return dataSource;
    }

    protected JdbcTemplate jdbc() {
        return jdbc;
    }

    protected ObjectMapper json() {
        return json;
    }

    @AfterEach
    void tearDown() throws SQLException {
        if (h2KeepAlive != null) {
            h2KeepAlive.close();
            h2KeepAlive = null;
        }
    }

    @Test
    void initiateEnforcesIdempotencyConcurrencyLimitActorIsolationAndExpiry() {
        long futureDeadline = System.currentTimeMillis() + 3_600_000L;
        InitiateCommand cmd1 = new InitiateCommand(
                "imp_001", TENANT, ACTOR, null, "idem-1", "sha256:aaa",
                "{\"expectedBytes\":1024}", futureDeadline, 2);

        InitiateAdmission first = importStore.initiate(cmd1);
        assertThat(first.replayed()).isFalse();
        assertThat(first.record().importId()).isEqualTo("imp_001");
        assertThat(first.record().phase()).isEqualTo(Phase.AWAITING_UPLOAD);
        assertThat(first.record().state()).isEqualTo("PENDING");

        // Idempotent replay with matching digest returns original importId.
        InitiateAdmission replay = importStore.initiate(new InitiateCommand(
                "imp_ignored", TENANT, ACTOR, null, "idem-1", "sha256:aaa",
                "{\"expectedBytes\":1024}", futureDeadline, 2));
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.record().importId()).isEqualTo("imp_001");

        // Conflicting digest on same Idempotency-Key -> 409 idempotency_conflict.
        assertThatThrownBy(() -> importStore.initiate(new InitiateCommand(
                "imp_conflict", TENANT, ACTOR, null, "idem-1", "sha256:bbb",
                "{\"expectedBytes\":2048}", futureDeadline, 2)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    ManagedAgentException ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("idempotency_conflict");
                });

        // Actor isolation: foreign actor and foreign tenant cannot see imp_001.
        assertThat(importStore.findForActor(TENANT, ACTOR, "imp_001")).isPresent();
        assertThat(importStore.findForActor(TENANT, OTHER_ACTOR, "imp_001")).isEmpty();
        assertThat(importStore.findForActor("other-tenant", ACTOR, "imp_001")).isEmpty();

        // Second active import fills maxConcurrentPerTenant=2; third is rejected with 429.
        importStore.initiate(new InitiateCommand(
                "imp_002", TENANT, ACTOR, null, "idem-2", "sha256:ccc",
                "{\"expectedBytes\":512}", 1L, 2));
        assertThatThrownBy(() -> importStore.initiate(new InitiateCommand(
                "imp_003", TENANT, ACTOR, null, "idem-3", "sha256:ddd",
                "{\"expectedBytes\":512}", futureDeadline, 2)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    ManagedAgentException ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(429);
                    assertThat(ex.getCode()).isEqualTo("session_import_concurrency_limit");
                });

        // Expiring imp_002 (deadline=1) frees a concurrency slot for imp_003.
        assertThat(importStore.expireAwaitingUploads(10)).isEqualTo(1);
        assertThat(importStore.findById(TENANT, "imp_002")).get()
                .extracting(ImportRecord::state, ImportRecord::phase)
                .containsExactly("EXPIRED", Phase.EXPIRED);

        InitiateAdmission third = importStore.initiate(new InitiateCommand(
                "imp_003", TENANT, ACTOR, null, "idem-3", "sha256:ddd",
                "{\"expectedBytes\":512}", 1L, 2));
        assertThat(third.replayed()).isFalse();

        // Starting an already-past-deadline import persists EXPIRED and throws 410 session_import_expired.
        assertThatThrownBy(() -> importStore.startImport(
                TENANT, ACTOR, "imp_003", startSpec(UUID.randomUUID().toString(), null, "sha256:exp", 512L)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    ManagedAgentException ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(410);
                    assertThat(ex.getCode()).isEqualTo("session_import_expired");
                });
        assertThat(importStore.findById(TENANT, "imp_003")).get()
                .extracting(ImportRecord::state, ImportRecord::phase)
                .containsExactly("EXPIRED", Phase.EXPIRED);
    }

    @Test
    void fullImportLifecycleHidesImportingSessionIngestsInlineAndOssBatchesAndServesO1ToolDetails() {
        long deadline = System.currentTimeMillis() + 3_600_000L;
        String importId = "imp_full_001";
        String sessionId = UUID.randomUUID().toString();
        importStore.initiate(new InitiateCommand(
                importId, TENANT, ACTOR, null, "idem-full", "sha256:init",
                "{\"expectedBytes\":90000}", deadline, 2));

        StartSessionSpec startSpec = startSpec(sessionId, null, "sha256:start-1", 90_000L);
        StartAdmission started = importStore.startImport(TENANT, ACTOR, importId, startSpec);
        assertThat(started.replayed()).isFalse();
        assertThat(started.record().phase()).isEqualTo(Phase.QUEUED);
        assertThat(started.record().sessionId()).isEqualTo(sessionId);

        // Idempotent start replay succeeds; mismatched start digest returns 409.
        assertThat(importStore.startImport(TENANT, ACTOR, importId, startSpec).replayed()).isTrue();
        assertThatThrownBy(() -> importStore.startImport(
                TENANT, ACTOR, importId, startSpec(sessionId, null, "sha256:other", 90_000L)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getStatus()).isEqualTo(409));

        // IMPORTING session is invisible across public session list, find, require, message page, and visibility check.
        assertThat(agentStore.listSessions(TENANT, ACTOR, null, null, 20, "all", null).sessions()).isEmpty();
        assertThat(agentStore.findSession(TENANT, sessionId)).isEmpty();
        assertThatThrownBy(() -> agentStore.requireSession(TENANT, sessionId))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode()).isEqualTo("session_not_found"));
        assertThatThrownBy(() -> agentStore.findMessagePage(TENANT, sessionId, null, 20, true, 0L))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode()).isEqualTo("session_not_found"));
        assertThatThrownBy(() -> agentStore.findEvents(TENANT, sessionId, 0L, 20))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode()).isEqualTo("session_not_found"));
        SessionRecord syntheticImporting = new SessionRecord(
                TENANT, sessionId, "qwen-code", null, "IMPORTING", null, null, 0L, 0L, 1L, 1L, null, 0L);
        assertThatThrownBy(() -> ManagedWorkspaceRegistry.requireSessionVisibility(
                syntheticImporting, ACTOR, null))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode()).isEqualTo("session_not_found"));

        // Claim due import (claimGeneration=1) and confirm live lease prevents double-claim.
        List<ClaimedImport> claimed = importStore.claimDueImports("pod-worker-1", 60_000L, 4);
        assertThat(claimed).hasSize(1);
        long gen = claimed.getFirst().claimGeneration();
        assertThat(gen).isEqualTo(1L);
        assertThat(importStore.claimDueImports("pod-worker-2", 60_000L, 4)).isEmpty();

        // Heartbeat advances phase and extends lease; wrong generation is fenced with 409.
        HeartbeatResult hb = importStore.heartbeat(TENANT, importId, gen,
                new HeartbeatCommand(Phase.INDEXING, 45_000L, 90_000L, 0, 2, null), 60_000L);
        assertThat(hb.cancelled()).isFalse();
        assertThat(hb.leaseUntil()).isPositive();
        assertThatThrownBy(() -> importStore.heartbeat(TENANT, importId, gen + 1,
                new HeartbeatCommand(Phase.INDEXING, 45_000L, 90_000L, 0, 2, null), 60_000L))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("import_claim_superseded"));

        // Batch 0: inline message + tool_call with inline tool details & shellResult.
        WebShellShellResult shell = new WebShellShellResult(
                "shell_result", 1, "ok", "ok", "/workspace", 0L, null, 42L,
                null, "completed", List.of(), false, List.of());
        ImportedToolDetailsEntry inlineDetails = new ImportedToolDetailsEntry(
                json.createObjectNode().put("command", "echo hi"),
                "available", "hi\n", null, false, "available", false, shell);
        PublicBatchCommand batch0 = new PublicBatchCommand(
                0,
                List.of(new ImportedTurn(0, "turn_imp_000001", "imp_prompt_000001",
                        List.of(Map.of("type", "text", "text", "run echo")), "COMPLETED", 1000L, 1050L)),
                List.of(
                        new ImportedMessage("item_imp_001_u", "turn_imp_000001", "message", "user", "completed",
                                Map.of(), List.of(new ImportedPart("p1", "input_text", "run echo", 1000L, 1000L)),
                                1000L, 1000L),
                        new ImportedMessage("item_imp_001_t", "turn_imp_000001", "tool_call", "assistant", "completed",
                                Map.of("name", "run_shell_command", "toolCallId", "call_1"), List.of(),
                                1010L, 1040L),
                        new ImportedMessage("item_imp_001_a", "turn_imp_000001", "message", "assistant", "completed",
                                Map.of(), List.of(new ImportedPart("p2", "output_text", "Done!", 1050L, 1050L)),
                                1050L, 1050L)),
                Map.of("item_imp_001_t", inlineDetails));

        PublicBatchResult res0 = importStore.commitPublicBatch(TENANT, importId, gen, batch0);
        assertThat(res0.replayed()).isFalse();
        assertThat(res0.nextPublicBatchIndex()).isEqualTo(1);
        assertThat(res0.lastPublicSequence()).isEqualTo(3L);

        // Idempotent replay of batch 0 returns replayed=true without duplicating rows.
        PublicBatchResult res0Replay = importStore.commitPublicBatch(TENANT, importId, gen, batch0);
        assertThat(res0Replay.replayed()).isTrue();
        assertThat(res0Replay.lastPublicSequence()).isEqualTo(3L);

        // Out-of-order batch 2 returns 409 import_batch_out_of_order.
        assertThatThrownBy(() -> importStore.commitPublicBatch(TENANT, importId, gen,
                new PublicBatchCommand(2, List.of(), List.of(), Map.of())))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("import_batch_out_of_order"));

        // Batch 1: >64 KiB message parts (OSS_OBJECT) + >64 KiB tool-details bundle (OSS_OBJECT).
        String largeText = "LARGE_START_" + "x".repeat(70_000) + "_LARGE_END";
        Map<String, ImportedToolDetailsEntry> largeBundle = new LinkedHashMap<>();
        List<ImportedMessage> batch1Messages = new ArrayList<>();
        batch1Messages.add(new ImportedMessage(
                "item_imp_002_a", "turn_imp_000002", "message", "assistant", "completed",
                Map.of(), List.of(new ImportedPart("p3", "output_text", largeText, 2000L, 2000L)),
                2000L, 2000L));
        // 10 tool calls with 8 KiB output each -> >80 KiB bundle offloaded to OSS_OBJECT.
        // Entry 9 carries >4 KiB input to verify server-side too_large enforcement.
        String eightKib = "o".repeat(8_000);
        for (int i = 0; i < 10; i++) {
            String itemId = "item_imp_002_t_" + i;
            batch1Messages.add(new ImportedMessage(
                    itemId, "turn_imp_000002", "tool_call", "assistant", "completed",
                    Map.of("name", "read_file", "toolCallId", "call_2_" + i), List.of(),
                    2010L + i, 2020L + i));
            largeBundle.put(itemId, new ImportedToolDetailsEntry(
                    json.createObjectNode().put("file_path", i == 9 ? "p".repeat(5_000) : "/workspace/f" + i + ".txt"),
                    "available", "head-" + i + "-" + eightKib, null, false, "available", true, null));
        }
        PublicBatchCommand batch1 = new PublicBatchCommand(
                1,
                List.of(new ImportedTurn(1, "turn_imp_000002", "imp_prompt_000002",
                        List.of(Map.of("type", "text", "text", "big turn")), "COMPLETED", 2000L, 2050L)),
                batch1Messages,
                largeBundle);

        PublicBatchResult res1 = importStore.commitPublicBatch(TENANT, importId, gen, batch1);
        assertThat(res1.replayed()).isFalse();
        assertThat(res1.nextPublicBatchIndex()).isEqualTo(2);
        assertThat(res1.lastPublicSequence()).isEqualTo(14L);

        // Verify MessageMaterializer sees zero pending work on the imported stream.
        Map<String, Object> streamRow = jdbc.queryForMap(
                "SELECT last_sequence, covered_sequence, replay_floor_sequence,"
                        + " is_projection_pending, is_replay_floor_pending"
                        + " FROM ma_event_stream WHERE tenant_id = ? AND session_id = ?",
                TENANT, sessionId);
        assertThat(((Number) streamRow.get("last_sequence")).longValue()).isEqualTo(14L);
        assertThat(((Number) streamRow.get("covered_sequence")).longValue()).isEqualTo(14L);
        assertThat(((Number) streamRow.get("replay_floor_sequence")).longValue()).isEqualTo(14L);
        assertThat(isZeroFlag(streamRow.get("is_projection_pending"))).isTrue();
        assertThat(isZeroFlag(streamRow.get("is_replay_floor_pending"))).isTrue();

        // Both >64 KiB message parts and >64 KiB tool-details bundle were offloaded to OSS_OBJECT.
        assertThat(objects.keys()).hasSize(2);
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                        + " AND storage_kind = 'OSS_OBJECT' AND state = 'REFERENCED'",
                Integer.class, TENANT, sessionId)).isEqualTo(2);

        // Complete fails closed before ma_session_head is SEALED.
        CompleteCommand completeCmd = new CompleteCommand(
                "a".repeat(64), 90_000L, "Imported Session Title", "auto", 2, 1,
                "source_chat_compression", 4L, "b".repeat(64),
                json.createObjectNode().put("hotTurns", 1).put("coldTurns", 1));
        assertThatThrownBy(() -> importStore.complete(TENANT, importId, gen, completeCmd))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("import_journal_not_sealed"));

        // Seed a SEALED ma_session_head at committed_sequence=4 (with zero journal_tx rows!).
        insertSealedHead(TENANT, sessionId, 2L, 4L);
        ImportRecord completed = importStore.complete(TENANT, importId, gen, completeCmd);
        assertThat(completed.state()).isEqualTo("SUCCEEDED");
        assertThat(completed.phase()).isEqualTo(Phase.COMPLETED);
        // Complete is idempotent on same claimGeneration.
        assertThat(importStore.complete(TENANT, importId, gen, completeCmd).state()).isEqualTo("SUCCEEDED");

        // Session is now ACTIVE and visible in listSessions, findSession, and findMessagePage.
        SessionRecord active = agentStore.requireSession(TENANT, sessionId);
        assertThat(active.status()).isEqualTo("ACTIVE");
        assertThat(active.title()).isEqualTo("Imported Session Title");
        assertThat(agentStore.listSessions(TENANT, ACTOR, null, null, 20, "all", null).sessions())
                .extracting(SessionRecord::sessionId)
                .containsExactly(sessionId);

        MessagePage page = agentStore.findMessagePage(TENANT, sessionId, null, 50, true, 0L);
        assertThat(page.items()).hasSize(14);
        assertThat(page.items().stream()
                .filter(item -> "item_imp_002_a".equals(item.itemId()))
                .findFirst().orElseThrow().content().getFirst().text()).isEqualTo(largeText);

        // O(1) tool-details lookup works for BOTH inline bundle (batch 0) and OSS bundle (batch 1)
        // with zero ma_session_journal_tx rows in the database.
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_journal_tx WHERE tenant_id = ? AND session_id = ?",
                Integer.class, TENANT, sessionId)).isZero();

        WebShellToolDetails details0 = toolDetailsStore.read(TENANT, null, sessionId, "item_imp_001_t");
        assertThat(details0.inputStatus()).isEqualTo("available");
        assertThat(details0.input().path("command").asText()).isEqualTo("echo hi");
        assertThat(details0.output()).isEqualTo("hi\n");
        assertThat(details0.shellResult()).isNotNull();
        assertThat(details0.shellResult().exitCode()).isZero();

        WebShellToolDetails details1 = toolDetailsStore.read(TENANT, null, sessionId, "item_imp_002_t_7");
        assertThat(details1.inputStatus()).isEqualTo("available");
        assertThat(details1.input().path("file_path").asText()).isEqualTo("/workspace/f7.txt");
        assertThat(details1.output()).startsWith("head-7-");
        assertThat(details1.truncated()).isFalse();
        assertThat(details1.mediaOmitted()).isTrue();

        WebShellToolDetails detailsOversizedInput = toolDetailsStore.read(
                TENANT, null, sessionId, "item_imp_002_t_9");
        assertThat(detailsOversizedInput.inputStatus()).isEqualTo("too_large");
        assertThat(detailsOversizedInput.input()).isNull();

        // Cross-tenant isolation on O(1) tool details.
        assertThatThrownBy(() -> toolDetailsStore.read("other-tenant", null, sessionId, "item_imp_001_t"))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("tool_details_not_found"));

        // Corrupting the OSS bundle fails closed with 404 tool_details_not_found instead of returning corrupt data.
        String toolOssKey = objects.keys().stream()
                .filter(k -> k.contains("imported-tool-details/"))
                .findFirst().orElseThrow();
        byte[] corrupted = objects.raw(toolOssKey).clone();
        corrupted[0] ^= 0x01;
        objects.replace(toolOssKey, corrupted);
        assertThatThrownBy(() -> toolDetailsStore.read(TENANT, null, sessionId, "item_imp_002_t_7"))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("tool_details_not_found"));

        // Staging cleanup tracking.
        assertThat(importStore.findStagingCleanupCandidates(10))
                .extracting(ImportRecord::importId)
                .containsExactly(importId);
        importStore.markStagingCleaned(TENANT, importId);
        assertThat(importStore.findStagingCleanupCandidates(10)).isEmpty();
    }

    @Test
    void retryableFailureRequeuesAndTerminalFailureOrCancelRetiresSessionAndDeletesOssResources() {
        long deadline = System.currentTimeMillis() + 3_600_000L;
        String importId = "imp_fail_001";
        String sessionId = UUID.randomUUID().toString();
        importStore.initiate(new InitiateCommand(
                importId, TENANT, ACTOR, null, "idem-fail", "sha256:init-f",
                "{\"expectedBytes\":1000}", deadline, 2));
        importStore.startImport(TENANT, ACTOR, importId, startSpec(sessionId, "Temp", "sha256:sf", 1000L));

        ClaimedImport claim1 = importStore.claimDueImports("worker-a", 60_000L, 1).getFirst();
        assertThat(claim1.claimGeneration()).isEqualTo(1L);

        // Retryable failure with attemptCount=1 < maxAttempts=2 requeues without retiring session.
        ImportRecord requeued = importStore.fail(TENANT, importId, 1L,
                new FailCommand("transient_upstream", "503", true, null, 2, 0L));
        assertThat(requeued.state()).isEqualTo("PENDING");
        assertThat(jdbc.queryForObject(
                "SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, TENANT, sessionId)).isEqualTo("IMPORTING");

        // Second claim succeeds (generation=2, attempt=2), ingests OSS message + OSS tool details, then fails.
        ClaimedImport claim2 = importStore.claimDueImports("worker-b", 60_000L, 1).getFirst();
        assertThat(claim2.claimGeneration()).isEqualTo(2L);
        String big = "z".repeat(70_000);
        Map<String, ImportedToolDetailsEntry> failBundle = new LinkedHashMap<>();
        List<ImportedMessage> failMessages = new ArrayList<>();
        failMessages.add(new ImportedMessage("item_f_1", "turn_imp_000001", "message", "assistant", "completed",
                Map.of(), List.of(new ImportedPart("pf1", "output_text", big, 100L, 100L)), 100L, 100L));
        String eightKib = "q".repeat(8_000);
        for (int i = 0; i < 10; i++) {
            String itemId = "item_f_t_" + i;
            failMessages.add(new ImportedMessage(itemId, "turn_imp_000001", "tool_call", "assistant", "completed",
                    Map.of("name", "read_file", "toolCallId", "call_f_" + i), List.of(), 101L + i, 102L + i));
            failBundle.put(itemId, new ImportedToolDetailsEntry(
                    json.createObjectNode().put("file_path", "/workspace/f" + i),
                    "available", eightKib, null, false, "available", false, null));
        }
        importStore.commitPublicBatch(TENANT, importId, 2L, new PublicBatchCommand(
                0,
                List.of(new ImportedTurn(0, "turn_imp_000001", "imp_prompt_f_1",
                        List.of(Map.of("type", "text", "text", "hi")), "COMPLETED", 100L, 110L)),
                failMessages,
                failBundle));
        assertThat(objects.keys()).hasSize(2);

        ImportRecord failed = importStore.fail(TENANT, importId, 2L,
                new FailCommand("source_digest_mismatch", "bad sha", false, null, 2, 0L));
        assertThat(failed.state()).isEqualTo("FAILED");
        assertThat(failed.phase()).isEqualTo(Phase.FAILED);
        assertThat(failed.failureCode()).isEqualTo("source_digest_mismatch");
        assertThat(jdbc.queryForObject(
                "SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, TENANT, sessionId)).isEqualTo("DELETED");
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_operation WHERE tenant_id = ? AND session_id = ?"
                        + " AND operation_kind = 'SESSION_RESOURCE_GC'",
                Integer.class, TENANT, sessionId)).isEqualTo(1);

        // SessionResourceCollectionCollector reclaims the retired IMPORTING session and physically deletes OSS bytes.
        SessionResourceCollectionCollector collector = new SessionResourceCollectionCollector(
                jdbc, txManager, settings, objects);
        for (int i = 0; i < 6 && !objects.keys().isEmpty(); i++) {
            collector.runOnce();
        }
        assertThat(objects.keys()).isEmpty();

        // Cancel stops a running import and signals cancelled=true on the worker's next heartbeat.
        String cancelId = "imp_cancel_001";
        String cancelSessionId = UUID.randomUUID().toString();
        importStore.initiate(new InitiateCommand(
                cancelId, TENANT, ACTOR, null, "idem-cancel", "sha256:init-c",
                "{\"expectedBytes\":500}", deadline, 2));
        importStore.startImport(TENANT, ACTOR, cancelId, startSpec(cancelSessionId, null, "sha256:sc", 500L));
        ClaimedImport cancelClaim = importStore.claimDueImports("worker-c", 60_000L, 1).getFirst();

        // Foreign actor cancel fails with 404.
        assertThatThrownBy(() -> importStore.cancel(TENANT, OTHER_ACTOR, cancelId))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getStatus()).isEqualTo(404));

        ImportRecord cancelled = importStore.cancel(TENANT, ACTOR, cancelId);
        assertThat(cancelled.state()).isEqualTo("CANCELLED");
        assertThat(importStore.cancel(TENANT, ACTOR, cancelId).state()).isEqualTo("CANCELLED");
        HeartbeatResult afterCancel = importStore.heartbeat(TENANT, cancelId, cancelClaim.claimGeneration(),
                new HeartbeatCommand(Phase.INDEXING, 100L, 500L, 0, 1, null), 60_000L);
        assertThat(afterCancel.cancelled()).isTrue();
        assertThat(jdbc.queryForObject(
                "SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, TENANT, cancelSessionId)).isEqualTo("DELETED");
    }

    private static boolean isZeroFlag(Object value) {
        if (value instanceof Boolean flag) {
            return !flag;
        }
        return value instanceof Number number && number.intValue() == 0;
    }

    private void insertSealedHead(String tenantId, String sessionId, long journalRevision, long committedSequence) {
        jdbc.update(
                "INSERT INTO ma_session_head (head_kind, tenant_id, harness_session_id, session_id,"
                        + " state, writer_generation, journal_revision, committed_sequence,"
                        + " activation_epoch, compacted_through_revision, recovery_status, gmt_create, gmt_modified)"
                        + " VALUES ('MANAGED_SESSION', ?, ?, ?, 'SEALED', 1, ?, ?, 1, 0, 'READY', "
                        + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                tenantId, sessionId, sessionId, journalRevision, committedSequence);
    }

    private static StartSessionSpec startSpec(String sessionId, String title, String digest, long actualBytes) {
        return new StartSessionSpec(
                sessionId, "qwen-code", "1", null, title, "yolo", null,
                ACTOR, ACTOR, true, null, null, null,
                null, null, null, null, null, false,
                digest, actualBytes, null);
    }

    private static ManagedAgentProperties ossEnabledProperties() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getObjectStorage().setEnabled(true);
        properties.getSessionResources().setEnabled(true);
        properties.getSessionResources().setOssKeyPrefix("import-test/");
        properties.getToolPublication().setGcEnabled(true);
        properties.getToolPublication().setDeletionGrace(Duration.ZERO);
        return properties;
    }

    private static final class InMemoryObjectStore implements ToolPublicationObjectStore {
        private final Map<String, byte[]> store = new ConcurrentHashMap<>();

        @Override
        public void validateConfiguration() {
        }

        @Override
        public void putIfAbsent(String key, byte[] bytes) {
            store.putIfAbsent(key, bytes.clone());
        }

        @Override
        public InputStream open(String key) {
            return open(key, () -> {});
        }

        @Override
        public InputStream open(String key, Runnable guard) {
            guard.run();
            byte[] data = store.get(key);
            if (data == null) {
                throw new IllegalStateException("Object not found: " + key);
            }
            return new ByteArrayInputStream(data);
        }

        @Override
        public InputStream openRange(String key, long offset, long length, Runnable guard) {
            guard.run();
            byte[] data = store.get(key);
            if (data == null) {
                throw new IllegalStateException("Object not found: " + key);
            }
            return new ByteArrayInputStream(data, (int) offset, (int) length);
        }

        @Override
        public void deleteIfPresent(String key) {
            store.remove(key);
        }

        Set<String> keys() {
            return Set.copyOf(store.keySet());
        }

        byte[] raw(String key) {
            return store.get(key);
        }

        void replace(String key, byte[] bytes) {
            store.put(key, bytes.clone());
        }
    }
}
