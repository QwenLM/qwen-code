package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles;
import com.alibaba.qwen.code.managedagent.artifact.ManagedToolDetailsService;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.RuntimeBroker.WorkspaceMount;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.ClusterStoreSummary;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.QueuesSummarySnapshot;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RenewWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WriterGrant;
import com.alibaba.qwen.code.managedagent.contracts.session.UserMessagePolicy;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellShellResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetails;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetailsBatchResponse;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ClaimedImport;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.CompleteCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.FailCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.HeartbeatCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportRecord;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedMessage;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedPart;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedToolDetailsEntry;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedTurn;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.InitiateCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.Phase;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.PublicBatchCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.StartSessionSpec;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

class SessionImportStoreEdgeCasesTest {
    private static final String TENANT = "import-edge-tenant";
    private static final String ACTOR = "actor-edge-1";
    private static final String OTHER_ACTOR = "actor-edge-2";
    private static final String WRITER_TOKEN = "a".repeat(48);

    @TempDir
    Path tempDir;

    private final ObjectMapper json = new ObjectMapper();
    private Connection h2KeepAlive;
    private JdbcTemplate jdbc;
    private DataSourceTransactionManager txManager;
    private InMemoryObjectStore objects;
    private ManagedAgentProperties settings;
    private JdbcSessionImportStore importStore;
    private ManagedAgentStore agentStore;
    private JdbcManagedToolDetailsStore toolDetailsStore;
    private ManagedToolDetailsService toolDetailsService;
    private JdbcManagedSessionStore sessionStore;

    @BeforeEach
    void setup() throws SQLException {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:session-import-edge-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000");
        h2KeepAlive = source.getConnection();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        txManager = new DataSourceTransactionManager(source);
        objects = new InMemoryObjectStore();
        settings = ossEnabledProperties();
        importStore = new JdbcSessionImportStore(jdbc, txManager, json, objects, settings);
        JdbcManagedWorkspaceRegistry workspaceRegistry = new JdbcManagedWorkspaceRegistry(jdbc);
        agentStore = new ManagedAgentStore(
                jdbc, json, Clock.systemUTC(), ignored -> {},
                workspaceRegistry, settings, new SdkHarnessRules(),
                new LocalWorktreeFiles(),
                new JdbcManagedSessionSkills(jdbc, json, new RequestDigests(), null),
                null, null, null, null, null, null, null, null, null, txManager, objects);
        toolDetailsStore = new JdbcManagedToolDetailsStore(
                jdbc, new JdbcManagedExtensionRecordStore(jdbc), json);
        toolDetailsStore.setObjectStore(objects);
        ManagedAgentService agentService = new ManagedAgentService(
                agentStore, new RequestDigests(),
                mock(HarnessCoordinator.class), mock(HarnessConnector.class),
                workspaceRegistry, new SdkHarnessRules());
        toolDetailsService = new ManagedToolDetailsService(agentService, toolDetailsStore);
        sessionStore = new JdbcManagedSessionStore(jdbc);
    }

    @AfterEach
    void tearDown() throws SQLException {
        if (h2KeepAlive != null) {
            h2KeepAlive.close();
            h2KeepAlive = null;
        }
    }

    @Test
    void validateBatchRejectsNullEnumsInvalidToolDetailsDuplicatesAndSizeLimits() {
        String importId = "imp_val_001";
        String sessionId = UUID.randomUUID().toString();
        long gen = startAndClaim(importId, sessionId, null, "idem-val-1");

        // Null enum fields must return 400 invalid_public_batch rather than NPE.
        assertInvalidBatch(importId, gen, new PublicBatchCommand(0,
                List.of(new ImportedTurn(0, "t1", "p1", List.of(), null, 1L, 2L)),
                List.of(), Map.of()));
        assertInvalidBatch(importId, gen, new PublicBatchCommand(0, List.of(),
                List.of(new ImportedMessage("m1", "t1", null, "user", "completed",
                        Map.of(), List.of(), 1L, 2L)), Map.of()));
        assertInvalidBatch(importId, gen, new PublicBatchCommand(0, List.of(),
                List.of(new ImportedMessage("m1", "t1", "message", null, "completed",
                        Map.of(), List.of(), 1L, 2L)), Map.of()));
        assertInvalidBatch(importId, gen, new PublicBatchCommand(0, List.of(),
                List.of(new ImportedMessage("m1", "t1", "message", "user", null,
                        Map.of(), List.of(), 1L, 2L)), Map.of()));
        assertInvalidBatch(importId, gen, new PublicBatchCommand(0, List.of(),
                List.of(new ImportedMessage("m1", "t1", "message", "user", "completed",
                        Map.of(), List.of(new ImportedPart("p1", null, "hi", 1L, 2L)), 1L, 2L)), Map.of()));

        // Negative turnIndex and negative priorCount counters rejected.
        assertInvalidBatch(importId, gen, new PublicBatchCommand(0,
                List.of(new ImportedTurn(-1, "t1", "p1", List.of(), "COMPLETED", 1L, 2L)),
                List.of(), Map.of()));
        assertInvalidBatch(importId, gen, new PublicBatchCommand(
                0, List.of(), List.of(), Map.of(), 0, -1, 0, Map.of()));

        // Invalid toolDetails entries rejected on write (matches reader contract).
        ImportedMessage toolCall = new ImportedMessage("tc1", "t1", "tool_call", "assistant", "completed",
                Map.of("name", "run_shell_command", "toolCallId", "c1"), List.of(), 1L, 2L);
        assertInvalidBatch(importId, gen, new PublicBatchCommand(0, List.of(), List.of(toolCall),
                Map.of("tc1", new ImportedToolDetailsEntry(
                        json.createObjectNode(), "omitted", "out", null, false, "available", false, null))));
        assertInvalidBatch(importId, gen, new PublicBatchCommand(0, List.of(), List.of(toolCall),
                Map.of("tc1", new ImportedToolDetailsEntry(
                        json.createObjectNode(), "available", "out", null, false, "bogus", false, null))));
        assertInvalidBatch(importId, gen, new PublicBatchCommand(0, List.of(), List.of(toolCall),
                Map.of("tc1", new ImportedToolDetailsEntry(
                        null, "available", "out", null, false, "available", false, null))));
        WebShellShellResult badShell = new WebShellShellResult(
                "shell_result", 1, "t", "o", "/w", 0L, null, 1L, null, "bogus_outcome", List.of(), false, List.of());
        assertInvalidBatch(importId, gen, new PublicBatchCommand(0, List.of(), List.of(toolCall),
                Map.of("tc1", new ImportedToolDetailsEntry(
                        json.createObjectNode().put("command", "ls"),
                        "available", "o", null, false, "available", false, badShell))));
        WebShellShellResult oversizedDirShell = new WebShellShellResult(
                "shell_result", 1, "t", "o", "d".repeat(8193), 0L, null, 1L, null,
                "completed", List.of(), false, List.of());
        assertInvalidBatch(importId, gen, new PublicBatchCommand(0, List.of(), List.of(toolCall),
                Map.of("tc1", new ImportedToolDetailsEntry(
                        json.createObjectNode().put("command", "ls"),
                        "available", "o", null, false, "available", false, oversizedDirShell))));

        // In-batch duplicates rejected with 400.
        assertInvalidBatch(importId, gen, new PublicBatchCommand(0,
                List.of(
                        new ImportedTurn(0, "dup_turn", "p1", List.of(), "COMPLETED", 1L, 2L),
                        new ImportedTurn(1, "dup_turn", "p2", List.of(), "COMPLETED", 2L, 3L)),
                List.of(), Map.of()));
        assertInvalidBatch(importId, gen, new PublicBatchCommand(0,
                List.of(
                        new ImportedTurn(0, "t1", "dup_prompt", List.of(), "COMPLETED", 1L, 2L),
                        new ImportedTurn(1, "t2", "dup_prompt", List.of(), "COMPLETED", 2L, 3L)),
                List.of(), Map.of()));
        assertInvalidBatch(importId, gen, new PublicBatchCommand(0, List.of(),
                List.of(
                        new ImportedMessage("dup_item", "t1", "message", "user", "completed",
                                Map.of(), List.of(), 1L, 2L),
                        new ImportedMessage("dup_item", "t1", "message", "assistant", "completed",
                                Map.of(), List.of(), 2L, 3L)),
                Map.of()));

        // Oversized attributes (> 64 KiB) rejected with 400.
        assertInvalidBatch(importId, gen, new PublicBatchCommand(0, List.of(),
                List.of(new ImportedMessage("m_big_attr", "t1", "message", "user", "completed",
                        Map.of("blob", "a".repeat(70_000)), List.of(), 1L, 2L)),
                Map.of()));

        // Batch turn count ceiling (> 500) rejected with 400.
        List<ImportedTurn> tooManyTurns = new ArrayList<>();
        for (int i = 0; i < 501; i++) {
            tooManyTurns.add(new ImportedTurn(i, "tm_" + i, "pm_" + i, List.of(), "COMPLETED", 1L, 2L));
        }
        assertInvalidBatch(importId, gen, new PublicBatchCommand(0, tooManyTurns, List.of(), Map.of()));

        // Cross-batch duplicate turnId / itemId (inline and offloaded >64 KiB) mapped to 400 invalid_public_batch.
        String largeText = "z".repeat(70_000);
        importStore.commitPublicBatch(TENANT, importId, gen, new PublicBatchCommand(0,
                List.of(new ImportedTurn(0, "turn_cross_1", "prompt_cross_1", List.of(), "COMPLETED", 1L, 2L)),
                List.of(
                        new ImportedMessage("item_cross_1", "turn_cross_1", "message", "user", "completed",
                                Map.of(), List.of(new ImportedPart("p1", "input_text", "hi", 1L, 1L)), 1L, 1L),
                        new ImportedMessage("item_cross_big", "turn_cross_1", "message", "assistant", "completed",
                                Map.of(), List.of(new ImportedPart("p2", "output_text", largeText, 2L, 2L)), 2L, 2L)),
                Map.of()));
        assertInvalidBatch(importId, gen, new PublicBatchCommand(1,
                List.of(new ImportedTurn(1, "turn_cross_1", "prompt_cross_2", List.of(), "COMPLETED", 2L, 3L)),
                List.of(), Map.of()));
        assertInvalidBatch(importId, gen, new PublicBatchCommand(1,
                List.of(new ImportedTurn(1, "turn_cross_2", "prompt_cross_2", List.of(), "COMPLETED", 2L, 3L)),
                List.of(new ImportedMessage("item_cross_1", "turn_cross_2", "message", "user", "completed",
                        Map.of(), List.of(), 2L, 3L)),
                Map.of()));
        assertInvalidBatch(importId, gen, new PublicBatchCommand(1,
                List.of(new ImportedTurn(1, "turn_cross_2", "prompt_cross_2", List.of(), "COMPLETED", 2L, 3L)),
                List.of(new ImportedMessage("item_cross_big", "turn_cross_2", "message", "assistant", "completed",
                        Map.of(), List.of(new ImportedPart("p2", "output_text", largeText, 2L, 2L)), 2L, 3L)),
                Map.of()));

        // Conforming 50-turn x 41-message (2,050 messages) batch within byte budget is accepted (not 400).
        List<ImportedTurn> denseTurns = new ArrayList<>(50);
        List<ImportedMessage> denseMessages = new ArrayList<>(2_050);
        for (int t = 0; t < 50; t++) {
            String tid = "dense_t_" + t;
            denseTurns.add(new ImportedTurn(t + 1, tid, "dense_p_" + t, List.of(), "COMPLETED", 10L + t, 20L + t));
            for (int m = 0; m < 41; m++) {
                denseMessages.add(new ImportedMessage(
                        "dense_m_" + t + "_" + m, tid, "message", m == 0 ? "user" : "assistant", "completed",
                        Map.of(), List.of(new ImportedPart("dp_" + t + "_" + m,
                                m == 0 ? "input_text" : "output_text", "ok", 10L, 10L)),
                        10L, 10L));
            }
        }
        assertThat(importStore.commitPublicBatch(TENANT, importId, gen,
                new PublicBatchCommand(1, denseTurns, denseMessages, Map.of())).nextPublicBatchIndex())
                .isEqualTo(2);
    }

    @Test
    void priorCountsAccumulateAcrossBatchesWithoutDoubleCountingOnReplay() throws Exception {
        String importId = "imp_prior_001";
        String sessionId = UUID.randomUUID().toString();
        long gen = startAndClaim(importId, sessionId, null, "idem-prior-1");

        PublicBatchCommand batch0 = new PublicBatchCommand(
                0,
                List.of(new ImportedTurn(0, "tp_0", "pp_0", List.of(), "COMPLETED", 10L, 20L)),
                List.of(new ImportedMessage("mp_0", "tp_0", "message", "user", "completed",
                        Map.of(), List.of(new ImportedPart("p0", "input_text", "hi", 10L, 10L)), 10L, 10L)),
                Map.of(),
                2, 2, 1, Map.of(1, 1));
        assertThat(importStore.commitPublicBatch(TENANT, importId, gen, batch0).replayed()).isFalse();
        assertThat(importStore.commitPublicBatch(TENANT, importId, gen, batch0).replayed()).isTrue();

        PublicBatchCommand batch1 = new PublicBatchCommand(
                1,
                List.of(new ImportedTurn(1, "tp_1", "pp_1", List.of(), "COMPLETED", 30L, 40L)),
                List.of(new ImportedMessage("mp_1", "tp_1", "message", "assistant", "completed",
                        Map.of(), List.of(new ImportedPart("p1", "output_text", "ok", 40L, 40L)), 40L, 40L)),
                Map.of(),
                1, 1, 2, Map.of(1, 1, 3, 1));
        assertThat(importStore.commitPublicBatch(TENANT, importId, gen, batch1).replayed()).isFalse();

        // Client wire JSON sends scalar truncatedDisplayTurns (packages/core ImportedPublicBatch contract).
        String clientWireBatch = """
                {
                  "batchIndex": 2,
                  "turns": [{"turnIndex":2,"turnId":"tp_2","promptId":"pp_2","input":[],"status":"COMPLETED","createdAt":50,"completedAt":60}],
                  "messages": [{"itemId":"mp_2","turnId":"tp_2","type":"message","role":"assistant","status":"completed","attributes":{},"parts":[{"partId":"p2","type":"output_text","text":"wire","createdAt":60,"updatedAt":60}],"createdAt":60,"updatedAt":60}],
                  "toolDetails": {},
                  "truncatedDisplayItems": 0,
                  "truncatedDisplayTurns": 1,
                  "closedDanglingToolCalls": 0,
                  "closedDanglingToolCallsByTurn": {}
                }
                """;
        PublicBatchCommand wireDecoded = json.readValue(clientWireBatch, PublicBatchCommand.class);
        assertThat(importStore.commitPublicBatch(TENANT, importId, gen, wireDecoded).replayed()).isFalse();

        ImportRecord saved = importStore.findById(TENANT, importId).orElseThrow();
        JsonNode priorCounts = json.readTree(saved.resultJson()).path("priorCounts");
        assertThat(priorCounts.path("truncatedDisplayItems").asInt()).isEqualTo(3);
        assertThat(priorCounts.path("truncatedDisplayTurns").isIntegralNumber()).isTrue();
        assertThat(priorCounts.path("truncatedDisplayTurns").asInt()).isEqualTo(4);
        assertThat(priorCounts.path("closedDanglingToolCalls").asInt()).isEqualTo(3);
        assertThat(priorCounts.path("closedDanglingToolCallsByTurn").path("1").asInt()).isEqualTo(2);
        assertThat(priorCounts.path("closedDanglingToolCallsByTurn").path("3").asInt()).isEqualTo(1);
    }

    @Test
    void workspaceLessImportedSessionServesSingleAndBatchToolDetailsThroughManagedToolDetailsService() {
        String importId = "imp_td_001";
        String sessionId = UUID.randomUUID().toString();
        long gen = startAndClaim(importId, sessionId, null, "idem-td-1");

        WebShellShellResult shell = new WebShellShellResult(
                "shell_result", 1, "done", "done", "/work", 0L, null, 7L,
                null, "completed", List.of(), false, List.of());
        importStore.commitPublicBatch(TENANT, importId, gen, new PublicBatchCommand(
                0,
                List.of(new ImportedTurn(0, "t_td_1", "p_td_1", List.of(), "COMPLETED", 10L, 20L)),
                List.of(
                        new ImportedMessage("tc_td_1", "t_td_1", "tool_call", "assistant", "completed",
                                Map.of("name", "run_shell_command", "toolCallId", "c1"), List.of(), 11L, 12L),
                        new ImportedMessage("tc_td_2", "t_td_1", "tool_call", "assistant", "completed",
                                Map.of("name", "read_file", "toolCallId", "c2"), List.of(), 13L, 14L),
                        new ImportedMessage("tc_no_ref", "t_td_1", "tool_call", "assistant", "completed",
                                Map.of("name", "read_file", "toolCallId", "c3"), List.of(), 15L, 16L)),
                Map.of(
                        "tc_td_1", new ImportedToolDetailsEntry(
                                json.createObjectNode().put("command", "pwd"),
                                "available", "/work\n", null, false, "available", false, shell),
                        "tc_td_2", new ImportedToolDetailsEntry(
                                json.createObjectNode().put("file_path", "README.md"),
                                "available", "hello", null, false, "available", false, null))));
        importStore.complete(TENANT, importId, gen, new CompleteCommand(
                "a".repeat(64), 128L, "No-WS Import", "auto", 1, 1, "all_cold", 0L, null, null));

        TenantContext owner = new TenantContext(TENANT, ACTOR);
        TenantContext foreign = new TenantContext(TENANT, OTHER_ACTOR);

        // Single lookup succeeds for workspace-less imported session via ManagedToolDetailsService.
        WebShellToolDetails single = toolDetailsService.get(owner, sessionId, "tc_td_1");
        assertThat(single.inputStatus()).isEqualTo("available");
        assertThat(single.output()).isEqualTo("/work\n");
        assertThat(single.shellResult()).isNotNull();

        // Batch lookup serves imported tool details in O(1) and marks non-imported/missing items unavailable.
        WebShellToolDetailsBatchResponse batch = toolDetailsService.getBatch(
                owner, sessionId, List.of("tc_td_1", "tc_td_2", "tc_no_ref", "unknown"));
        assertThat(batch.items().get("tc_td_1").status()).isEqualTo("available");
        assertThat(batch.items().get("tc_td_1").details().output()).isEqualTo("/work\n");
        assertThat(batch.items().get("tc_td_2").status()).isEqualTo("available");
        assertThat(batch.items().get("tc_td_2").details().output()).isEqualTo("hello");
        assertThat(batch.items().get("tc_no_ref").status()).isEqualTo("unavailable");
        assertThat(batch.items().get("unknown").status()).isEqualTo("unavailable");

        // Non-imported tool_call on workspace-less session fails closed with 404 (never NPE).
        assertThatThrownBy(() -> toolDetailsService.get(owner, sessionId, "tc_no_ref"))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("tool_details_not_found"));

        // Foreign actor cannot read owner-only workspace-less session.
        assertThatThrownBy(() -> toolDetailsService.get(foreign, sessionId, "tc_td_1"))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getStatus()).isEqualTo(404));

        // DELETING session still fails closed with 404 tool_details_not_found.
        jdbc.update("UPDATE ma_session SET status = 'DELETING' WHERE tenant_id = ? AND session_id = ?",
                TENANT, sessionId);
        assertThatThrownBy(() -> toolDetailsService.get(owner, sessionId, "tc_td_1"))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("tool_details_not_found"));
        assertThatThrownBy(() -> toolDetailsService.getBatch(owner, sessionId, List.of("tc_td_1")))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("tool_details_not_found"));
    }

    @Test
    void workspaceBoundImportPassesWorkspaceRecoveryInFlightCompletedAndRetiredAndDetectsTampering()
            throws Exception {
        Path sourceRoot = Files.createDirectory(tempDir.resolve("src")).toRealPath();
        Path bundleRoot = Files.createDirectory(tempDir.resolve("bundle")).toRealPath();
        ManagedAgentProperties recoveryProps = new ManagedAgentProperties();
        recoveryProps.getHarness().setCapabilityDigest("a".repeat(64));
        recoveryProps.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
        recoveryProps.getRuntimeBroker().setWorkspaceMounts(
                List.of(new WorkspaceMount(TENANT, "storage-1", sourceRoot.toString())));
        WorkspaceStorageGuard guard = new WorkspaceStorageGuard(
                jdbc, txManager, recoveryProps, path -> new StorageIdentityReader.Identity(
                        path.toRealPath().toString(), "test-host", "test-dev", "test-ino", "2026-10-01T00:00:00Z"));
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                + " storage_id, display_name, config_ref, policy_ref, state)"
                + " VALUES (?, 'workspace-1', 1, 'storage-1', 'WS', ?, ?, 'ACTIVE')",
                TENANT, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, 'workspace-1', ?, 'OPERATOR')", TENANT, ACTOR.getBytes(StandardCharsets.UTF_8));
        guard.register(TENANT, "storage-1", UUID.randomUUID().toString());
        ContextBinding binding = new ContextBinding(
                TENANT, "workspace-1", 1L, "storage-1", ".", "ctx-ref", 1L);

        // 1) Start imports before installing the migration fence; verify creation receipts and in-flight state.
        String impInFlight = "imp_rec_inflight";
        String sidInFlight = UUID.randomUUID().toString();
        long genInFlight = startAndClaim(impInFlight, sidInFlight, binding, "idem-rec-1");
        String expectedActorScope = ManagedReceipts.actorScope(ManagedWorkspaceRegistry.actorKey(TENANT, ACTOR));
        Map<String, Object> creationReceipt = jdbc.queryForMap(
                "SELECT scope_kind, scope_id, idempotency_key FROM ma_request_receipt"
                        + " WHERE namespace = 'SESSION_CREATE_ACTOR' AND tenant_id = ? AND session_id = ?",
                TENANT, sidInFlight);
        assertThat(creationReceipt.get("scope_kind")).isEqualTo("ACTOR");
        assertThat(creationReceipt.get("scope_id")).isEqualTo(expectedActorScope);
        assertThat(creationReceipt.get("idempotency_key")).isEqualTo("session-import:" + impInFlight);

        // Long importId (>113 chars) uses the hashed SESSION_CREATE_ACTOR receipt key; workspace-less writes none.
        String longImportId = "imp_" + "l".repeat(116);
        String sidLong = UUID.randomUUID().toString();
        long genLong = startAndClaim(longImportId, sidLong, binding, "idem-rec-long");
        assertThat(jdbc.queryForObject(
                "SELECT idempotency_key FROM ma_request_receipt"
                        + " WHERE namespace = 'SESSION_CREATE_ACTOR' AND tenant_id = ? AND session_id = ?",
                String.class, TENANT, sidLong))
                .isEqualTo("session-import:" + ManagedSchemaKeys.key(longImportId));
        importStore.cancel(TENANT, ACTOR, longImportId);
        String sidWorkspaceLess = UUID.randomUUID().toString();
        startAndClaim("imp_rec_noworkspace", sidWorkspaceLess, null, "idem-rec-nows");
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_request_receipt"
                        + " WHERE namespace = 'SESSION_CREATE_ACTOR' AND tenant_id = ? AND session_id = ?",
                Integer.class, TENANT, sidWorkspaceLess)).isZero();
        assertThat(genLong).isGreaterThan(0L);

        // Pre-admit two additional imports that will later be cancelled and terminally failed under the fence.
        String impCancelled = "imp_rec_cancel";
        String sidCancelled = UUID.randomUUID().toString();
        startAndClaim(impCancelled, sidCancelled, binding, "idem-rec-2");

        String impFailed = "imp_rec_fail";
        String sidFailed = UUID.randomUUID().toString();
        long genFailed = startAndClaim(impFailed, sidFailed, binding, "idem-rec-3");

        String fence = UUID.randomUUID().toString();
        guard.fence(TENANT, "storage-1", 1L, fence);

        // Starting a new workspace-bound import while fenced fails closed with 409 workspace_unavailable.
        assertThatThrownBy(() -> startAndClaim("imp_rec_fenced", UUID.randomUUID().toString(), binding, "idem-fenced"))
                .isInstanceOf(RuntimeBrokerException.class)
                .satisfies(err -> {
                    var ex = (RuntimeBrokerException) err;
                    assertThat(ex.getStatusCode()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("workspace_unavailable");
                });

        // In-flight IMPORTING sessions are ignored by WorkspaceRecoveryStore; retired sidLong is captured.
        WorkspaceRecoveryStore capture1 = startRecoveryCapture(guard, fence, sourceRoot, bundleRoot);
        assertThat(capture1.inspect().path("sessions"))
                .extracting(node -> node.path("sessionId").asText())
                .containsExactly(sidLong);
        clearRecoveryOps();

        // 2) Completed (ACTIVE) workspace-bound imported session passes WorkspaceRecoveryStore capture.
        importStore.complete(TENANT, impInFlight, genInFlight, new CompleteCommand(
                "a".repeat(64), 100L, "Bound Completed", "auto", 0, 0, "all_cold", 0L, null, null));
        WorkspaceRecoveryStore capture2 = startRecoveryCapture(guard, fence, sourceRoot, bundleRoot);
        assertThat(capture2.inspect().path("sessions"))
                .extracting(node -> node.path("sessionId").asText())
                .containsExactlyInAnyOrder(sidInFlight, sidLong);
        clearRecoveryOps();

        // 3) Cancelled and terminally failed workspace-bound imports pass WorkspaceRecoveryStore capture.
        importStore.cancel(TENANT, ACTOR, impCancelled);
        importStore.fail(TENANT, impFailed, genFailed,
                new FailCommand("invalid_jsonl", "corrupt", false, null, 1, 0L));

        WorkspaceRecoveryStore capture3 = startRecoveryCapture(guard, fence, sourceRoot, bundleRoot);
        assertThat(capture3.inspect().path("sessions"))
                .extracting(node -> node.path("sessionId").asText())
                .containsExactlyInAnyOrder(sidInFlight, sidLong, sidCancelled, sidFailed);
        clearRecoveryOps();

        // 4) Genuine tampering (clearing completed_at on the retiring import operation) still trips source_drift.
        jdbc.update("UPDATE ma_operation SET completed_at = NULL WHERE tenant_id = ? AND operation_id = ?",
                TENANT, impFailed);
        assertThatThrownBy(() -> startRecoveryCapture(guard, fence, sourceRoot, bundleRoot))
                .hasMessageContaining("source_drift");
    }

    @Test
    void importingSessionJournalWriterRequiresLiveImportAuthorityAndSealsForComplete() throws Exception {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                + " storage_id, display_name, config_ref, policy_ref, state)"
                + " VALUES (?, 'ws-j', 1, 'st-j', 'WS', ?, ?, 'ACTIVE')",
                TENANT, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        ContextBinding binding = new ContextBinding(
                TENANT, "ws-j", 1L, "st-j", ".", "ctx-ref", 1L);
        String importId = "imp_journal_001";
        String sessionId = UUID.randomUUID().toString();
        long gen = startAndClaim(importId, sessionId, binding, "idem-j-1");

        // Ordinary writer (authority == null) MUST be rejected on IMPORTING sessions.
        AcquireWriterRequest acquireReq = new AcquireWriterRequest("ws-j", "worker-1", 60_000L);
        assertThatThrownBy(() -> sessionStore.acquireWriter(TENANT, sessionId, WRITER_TOKEN, acquireReq, null))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("managed_session_not_writable"));

        // Stale claim generation authority MUST be rejected with workspace_lifecycle_claim_fenced.
        RuntimeLifecycleAuthority staleAuth = new RuntimeLifecycleAuthority(importId, gen + 1);
        assertThatThrownBy(() -> sessionStore.acquireWriter(TENANT, sessionId, WRITER_TOKEN, acquireReq, staleAuth))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("workspace_lifecycle_claim_fenced"));

        // Live SESSION_IMPORT authority can acquire, renew, commitTransaction, and sealWriter.
        RuntimeLifecycleAuthority liveAuth = new RuntimeLifecycleAuthority(importId, gen);
        WriterGrant grant = sessionStore.acquireWriter(TENANT, sessionId, WRITER_TOKEN, acquireReq, liveAuth);
        assertThat(grant.writerGeneration()).isEqualTo(1L);

        WriterGrant renewed = sessionStore.renewWriter(
                TENANT, sessionId, WRITER_TOKEN,
                new RenewWriterRequest("ws-j", "worker-1", grant.writerGeneration(), 60_000L), liveAuth);
        assertThat(renewed.writerGeneration()).isEqualTo(1L);

        CommitTransactionRequest genesisReq = buildGenesisCommitRequest(
                TENANT, "ws-j", sessionId, "worker-1", grant.writerGeneration());
        CommitReceipt genesisReceipt = sessionStore.commit(
                TENANT, sessionId, WRITER_TOKEN, genesisReq, liveAuth);
        assertThat(genesisReceipt.journalRevision()).isEqualTo(1L);
        assertThat(genesisReceipt.lastSequence()).isZero();

        CommitTransactionRequest commitReq = buildEventCommitRequest(
                TENANT, "ws-j", sessionId, "worker-1", grant.writerGeneration());
        CommitReceipt commitReceipt = sessionStore.commit(
                TENANT, sessionId, WRITER_TOKEN, commitReq, liveAuth);
        assertThat(commitReceipt.journalRevision()).isEqualTo(2L);
        assertThat(commitReceipt.lastSequence()).isEqualTo(1L);

        // Completing with negative committedSequence returns 400 invalid_complete_command.
        assertThatThrownBy(() -> importStore.complete(TENANT, importId, gen, new CompleteCommand(
                "a".repeat(64), 256L, "Title", "auto", 1, 0, "tail", -1L, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("invalid_complete_command"));

        // Completing while head is ACTIVE (even with committedSequence == 0) fails closed with import_journal_not_sealed.
        assertThatThrownBy(() -> importStore.complete(TENANT, importId, gen, new CompleteCommand(
                "a".repeat(64), 256L, "Title", "auto", 1, 0, "tail", 0L, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("import_journal_not_sealed"));

        // Seal with live import authority; over-reporting committedSequence > sealed head fails closed.
        SealReceipt sealed = sessionStore.sealWriter(
                TENANT, sessionId, WRITER_TOKEN,
                new SealWriterRequest("ws-j", "worker-1", grant.writerGeneration()), liveAuth);
        assertThat(sealed.state()).isEqualTo("SEALED");

        assertThatThrownBy(() -> importStore.complete(TENANT, importId, gen, new CompleteCommand(
                "a".repeat(64), 256L, "Imported Journal Session", "auto", 1, 0, "tail",
                commitReceipt.lastSequence() + 1, commitReceipt.commitDigest(), null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    ManagedAgentException ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("import_journal_not_sealed");
                });

        ImportRecord done = importStore.complete(TENANT, importId, gen, new CompleteCommand(
                "a".repeat(64), 256L, "Imported Journal Session", "auto", 1, 0, "tail",
                1L, commitReceipt.commitDigest(), null));
        assertThat(done.state()).isEqualTo("SUCCEEDED");
        assertThat(json.readTree(done.resultJson()).path("journalRevision").asLong()).isEqualTo(2L);

        // Once completed, the old SESSION_IMPORT authority can no longer acquire the session writer.
        assertThatThrownBy(() -> sessionStore.acquireWriter(TENANT, sessionId, WRITER_TOKEN, acquireReq, liveAuth))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("workspace_lifecycle_claim_fenced"));
    }

    @Test
    void expiredLeaseReclaimRetryDelayBackoffPostSweep410PreviewRevisionZeroAndOpsHygiene() {
        // 1) Post-sweep expired import still throws 410 session_import_expired on startImport.
        importStore.initiate(new InitiateCommand(
                "imp_exp_sweep", TENANT, ACTOR, null, "idem-exp-sweep", "sha256:exp",
                "{}", 1L, 4));
        assertThat(importStore.expireAwaitingUploads(10)).isEqualTo(1);
        assertThatThrownBy(() -> importStore.startImport(
                TENANT, ACTOR, "imp_exp_sweep", startSpec(UUID.randomUUID().toString(), null, "sha256:s", 10L)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    ManagedAgentException ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(410);
                    assertThat(ex.getCode()).isEqualTo("session_import_expired");
                });

        // 2) Expired RUNNING lease reclaim & fencing + retryDelayMs backoff.
        String importId = "imp_lease_001";
        String sessionId = UUID.randomUUID().toString();
        long gen1 = startAndClaim(importId, sessionId, null, "idem-lease-1");
        jdbc.update("UPDATE ma_operation SET claim_until = 1 WHERE tenant_id = ? AND operation_id = ?",
                TENANT, importId);
        List<ClaimedImport> reclaimed = importStore.claimDueImports("worker-2", 60_000L, 4);
        assertThat(reclaimed).hasSize(1);
        long gen2 = reclaimed.getFirst().claimGeneration();
        assertThat(gen2).isEqualTo(gen1 + 1);
        assertThatThrownBy(() -> importStore.heartbeat(TENANT, importId, gen1,
                new HeartbeatCommand(Phase.INDEXING, 1L, 10L, 0, 1, null), 60_000L))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("import_claim_superseded"));
        assertThatThrownBy(() -> importStore.commitPublicBatch(TENANT, importId, gen1,
                new PublicBatchCommand(0, List.of(), List.of(), Map.of())))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("import_claim_superseded"));
        assertThatThrownBy(() -> importStore.complete(TENANT, importId, gen1, new CompleteCommand(
                "a".repeat(64), 10L, "Stale", "auto", 0, 0, "all_cold", 0L, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("import_claim_superseded"));
        assertThatThrownBy(() -> importStore.fail(TENANT, importId, gen1,
                new FailCommand("stale", "stale", false, null, 1, 0L)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("import_claim_superseded"));

        // Retry with retryDelayMs = 60s keeps import unclaimable until available_at arrives.
        importStore.fail(TENANT, importId, gen2,
                new FailCommand("transient", "retry later", true, null, 3, 60_000L));
        assertThat(importStore.claimDueImports("worker-3", 60_000L, 4)).isEmpty();
        jdbc.update("UPDATE ma_operation SET available_at = 1 WHERE tenant_id = ? AND operation_id = ?",
                TENANT, importId);
        long gen3 = importStore.claimDueImports("worker-3", 60_000L, 4).getFirst().claimGeneration();
        assertThat(gen3).isEqualTo(gen2 + 1);

        // 3) Commit message with preview, complete, and verify preview_revision == 0 lets first queued message win.
        importStore.commitPublicBatch(TENANT, importId, gen3, new PublicBatchCommand(
                0,
                List.of(new ImportedTurn(0, "t_prev_1", "p_prev_1", List.of(), "COMPLETED", 10L, 20L)),
                List.of(new ImportedMessage("m_prev_1", "t_prev_1", "message", "assistant", "completed",
                        Map.of(), List.of(new ImportedPart("pp1", "output_text", "Imported preview", 20L, 20L)),
                        20L, 20L)),
                Map.of()));
        importStore.complete(TENANT, importId, gen3, new CompleteCommand(
                "a".repeat(64), 100L, "Preview Test", "auto", 1, 1, "all_cold", 0L, null, null));

        Map<String, Object> sessionRow = jdbc.queryForMap(
                "SELECT preview, preview_revision FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                TENANT, sessionId);
        assertThat(sessionRow.get("preview")).isEqualTo("Imported preview");
        assertThat(((Number) sessionRow.get("preview_revision")).longValue()).isZero();

        JdbcManagedUserMessageStore userMessages = new JdbcManagedUserMessageStore(
                jdbc, json, new RequestDigests(), new UserMessagePolicy() {
                    @Override
                    public boolean supportsUserMessageQueue() {
                        return true;
                    }

                    @Override
                    public SessionRecord authorizeUserMessageActor(String tenant, String actor, String session) {
                        return agentStore.requireSession(tenant, session);
                    }

                    @Override
                    public SessionRecord authorizeUserMessageRead(String tenant, String actor, String session) {
                        return agentStore.requireSession(tenant, session);
                    }

                    @Override
                    public SessionRecord authorizeUserMessages(String tenant, String actor, String session) {
                        return agentStore.requireSession(tenant, session);
                    }

                    @Override
                    public List<Map<String, Object>> userMessageInput(List<InputBlock> blocks) {
                        return blocks.stream()
                                .map(b -> Map.<String, Object>of("type", b.type(), "text", b.text()))
                                .toList();
                    }
                });
        userMessages.command(TENANT, ACTOR, sessionId, "umsg-key-1",
                new ManagedUserMessageStore.Command(
                        "submit", null, null,
                        List.of(new InputBlock("text", "First post-import message"))));
        assertThat(jdbc.queryForObject(
                "SELECT preview FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, TENANT, sessionId)).isEqualTo("First post-import message");

        // 4) Terminal operations clear claim_owner/claim_until and ManagedOpsQueryStore reports zero pending/expired.
        String failId = "imp_ops_fail";
        long genFail = startAndClaim(failId, UUID.randomUUID().toString(), null, "idem-ops-f");
        importStore.fail(TENANT, failId, genFail, new FailCommand("bad", "bad", false, null, 1, 0L));
        String cancelId = "imp_ops_cancel";
        startAndClaim(cancelId, UUID.randomUUID().toString(), null, "idem-ops-c");
        importStore.cancel(TENANT, ACTOR, cancelId);

        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'SESSION_IMPORT'"
                        + " AND (claim_owner IS NOT NULL OR claim_until IS NOT NULL)",
                Integer.class)).isZero();

        ManagedOpsQueryStore ops = new ManagedOpsQueryStore(jdbc);
        ClusterStoreSummary clusterBeforeGc = ops.queryClusterStoreSummary();
        QueuesSummarySnapshot queuesBeforeGc = ops.queryQueuesSummary();
        assertThat(clusterBeforeGc.expiredLeaseOperations()).isZero();
        assertThat(queuesBeforeGc.expiredLeaseOperations()).isZero();
        assertThat(queuesBeforeGc.pendingOperationsByKind())
                .doesNotContainKey("SESSION_IMPORT")
                .containsEntry("SESSION_RESOURCE_GC", 2L);

        // Drain the two enqueued SESSION_RESOURCE_GC ops and verify SUCCEEDED drops pendingOperations to 0 too.
        SessionResourceCollectionCollector collector = new SessionResourceCollectionCollector(
                jdbc, txManager, settings, objects);
        for (int i = 0; i < 6; i++) {
            collector.runOnce();
        }
        ClusterStoreSummary clusterAfterGc = ops.queryClusterStoreSummary();
        QueuesSummarySnapshot queuesAfterGc = ops.queryQueuesSummary();
        assertThat(clusterAfterGc.pendingOperations()).isZero();
        assertThat(clusterAfterGc.expiredLeaseOperations()).isZero();
        assertThat(queuesAfterGc.pendingOperations()).isZero();
        assertThat(queuesAfterGc.expiredLeaseOperations()).isZero();
        assertThat(queuesAfterGc.pendingOperationsByKind()).isEmpty();
    }

    private long startAndClaim(String importId, String sessionId, ContextBinding binding, String idemKey) {
        long deadline = System.currentTimeMillis() + 3_600_000L;
        importStore.initiate(new InitiateCommand(
                importId, TENANT, ACTOR, binding == null ? null : binding.getWorkspaceId(),
                idemKey, "sha256:" + idemKey, "{}", deadline, 8));
        importStore.startImport(TENANT, ACTOR, importId, startSpec(sessionId, null, "sha256:s-" + idemKey, 100L, binding));
        List<ClaimedImport> claimed = importStore.claimDueImports("worker-1", 60_000L, 10);
        return claimed.stream()
                .filter(c -> importId.equals(c.record().importId()))
                .findFirst().orElseThrow()
                .claimGeneration();
    }

    private void assertInvalidBatch(String importId, long gen, PublicBatchCommand command) {
        assertThatThrownBy(() -> importStore.commitPublicBatch(TENANT, importId, gen, command))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    ManagedAgentException ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(400);
                    assertThat(ex.getCode()).isEqualTo("invalid_public_batch");
                });
    }

    private WorkspaceRecoveryStore startRecoveryCapture(
            WorkspaceStorageGuard guard, String fence, Path sourceRoot, Path bundleRoot) {
        ObjectNode req = json.createObjectNode()
                .put("version", 1)
                .put("operationId", UUID.randomUUID().toString())
                .put("tenantId", TENANT)
                .put("storageId", "storage-1")
                .put("fenceOperationId", fence)
                .put("mountRevision", 1)
                .put("sourceRoot", sourceRoot.toString())
                .put("bundleRoot", bundleRoot.toString())
                .put("fileHistoryRoot", tempDir.resolve("history").toString())
                .put("nodeExecutable", "/test/node")
                .put("cliEntry", "/test/cli.js");
        return new WorkspaceRecoveryStore(
                jdbc, txManager, guard, null, "capture", req.toString().getBytes(StandardCharsets.UTF_8));
    }

    private void clearRecoveryOps() {
        jdbc.update("DELETE FROM ma_operation_work");
        jdbc.update("DELETE FROM ma_operation WHERE operation_kind = 'WORKSPACE_RECOVERY'");
        jdbc.update("UPDATE ma_session SET is_recovery_protected = 0");
    }

    private CommitTransactionRequest buildGenesisCommitRequest(
            String tenantId, String workspaceId, String sessionId, String writerId, long writerGen) throws Exception {
        ObjectNode header = json.createObjectNode();
        header.put("type", "system");
        header.put("subtype", "managed_session_header_v1");
        ObjectNode ms = header.putObject("managedSession");
        ms.put("kind", "session.initialized");
        ObjectNode sk = ms.putObject("sessionKey");
        sk.put("tenantId", tenantId).put("workspaceId", workspaceId).put("sessionId", sessionId);
        ObjectNode commitMarker = json.createObjectNode();
        commitMarker.put("type", "system");
        commitMarker.put("subtype", "managed_session_commit_v1");
        byte[] recordBytes = (json.writeValueAsString(header) + "\n"
                + json.writeValueAsString(commitMarker) + "\n").getBytes(StandardCharsets.UTF_8);
        String recordDigest = DigestUtils.sha256Hex(recordBytes);
        return new CommitTransactionRequest(
                workspaceId, writerId, writerGen, 0L, 0L,
                "tx-import-0", "session.create", "cmd-import-0",
                DigestUtils.sha256Hex("genesis"), 0L, 0L, 0, null, null, null,
                0L, null, 2, Base64.getEncoder().encodeToString(recordBytes),
                recordDigest, List.of());
    }

    private CommitTransactionRequest buildEventCommitRequest(
            String tenantId, String workspaceId, String sessionId, String writerId, long writerGen) throws Exception {
        ObjectNode ms = json.createObjectNode()
                .put("v", 1)
                .put("sequence", 1)
                .put("eventId", "evt-import-1")
                .put("kind", "message.delta")
                .put("occurredAt", 1000L);
        ms.putObject("sessionKey")
                .put("tenantId", tenantId)
                .put("workspaceId", workspaceId)
                .put("sessionId", sessionId);
        ms.putObject("payload")
                .put("messageId", "msg-1")
                .put("turnId", "turn-1")
                .put("role", "assistant")
                .put("text", "imported");
        ObjectNode line = json.createObjectNode().put("subtype", "managed_session_event_v1");
        line.set("managedSession", ms);
        byte[] recordBytes = (json.writeValueAsString(line)
                + "\n{\"subtype\":\"managed_session_commit_v1\"}\n").getBytes(StandardCharsets.UTF_8);
        String recordDigest = DigestUtils.sha256Hex(recordBytes);
        String zeroDigest = DigestUtils.sha256Hex("import-journal");
        return new CommitTransactionRequest(
                workspaceId, writerId, writerGen, 1L, 0L,
                "tx-import-1", "importJournal", "cmd-import-1",
                zeroDigest, 1L, 1L, 1, zeroDigest, null, recordDigest,
                0L, null, 2, Base64.getEncoder().encodeToString(recordBytes),
                recordDigest, List.of());
    }

    private static StartSessionSpec startSpec(String sessionId, String title, String digest, long actualBytes) {
        return startSpec(sessionId, title, digest, actualBytes, null);
    }

    private static StartSessionSpec startSpec(
            String sessionId, String title, String digest, long actualBytes, ContextBinding binding) {
        return new StartSessionSpec(
                sessionId, "qwen-code", "1", null, title, "yolo",
                binding == null ? null : WorkspaceToolProfiles.FILES,
                ACTOR, ACTOR, binding == null, binding,
                binding == null ? null : WorkspaceExecutionProfile.CONFIG_REF,
                binding == null ? null : WorkspaceExecutionProfile.POLICY_REF,
                null, null, null, null, null, false,
                digest, actualBytes, null);
    }

    private static ManagedAgentProperties ossEnabledProperties() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getObjectStorage().setEnabled(true);
        properties.getSessionResources().setEnabled(true);
        properties.getSessionResources().setOssKeyPrefix("import-edge/");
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
    }
}
