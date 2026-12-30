package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles;
import com.alibaba.qwen.code.managedagent.artifact.ManagedToolDetailsService;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetailsBatchResponse;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ClaimedImport;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.CompleteCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.FailCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportRecord;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedMessage;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedPart;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedToolDetailsEntry;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedTurn;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.InitiateCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.PublicBatchCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.StartSessionSpec;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

class SessionImportStoreContractTest {
    private static final String TENANT = "import-contract-tenant";
    private static final String OTHER_TENANT = "import-contract-other";
    private static final String ACTOR = "actor-contract-1";
    private static final String EMOJI = "\uD83D\uDE00";

    private final ObjectMapper json = new ObjectMapper();
    private Connection h2KeepAlive;
    private JdbcTemplate jdbc;
    private DataSourceTransactionManager txManager;
    private InMemoryObjectStore objects;
    private JdbcSessionImportStore importStore;
    private ManagedToolDetailsService toolDetailsService;

    @BeforeEach
    void setup() throws SQLException {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:session-import-contract-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000");
        h2KeepAlive = source.getConnection();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        txManager = new DataSourceTransactionManager(source);
        objects = new InMemoryObjectStore();
        ManagedAgentProperties settings = new ManagedAgentProperties();
        settings.getObjectStorage().setEnabled(true);
        settings.getSessionResources().setEnabled(true);
        settings.getSessionResources().setOssKeyPrefix("import-contract/");
        settings.getToolPublication().setGcEnabled(true);
        settings.getToolPublication().setDeletionGrace(Duration.ZERO);
        importStore = new JdbcSessionImportStore(jdbc, txManager, json, objects, settings);
        JdbcManagedWorkspaceRegistry workspaceRegistry = new JdbcManagedWorkspaceRegistry(jdbc);
        ManagedAgentStore agentStore = new ManagedAgentStore(
                jdbc, json, Clock.systemUTC(), ignored -> {},
                workspaceRegistry, settings, new SdkHarnessRules(),
                new LocalWorktreeFiles(),
                new JdbcManagedSessionSkills(jdbc, json, new RequestDigests(), null),
                null, null, null, null, null, null, null, null, null, txManager, objects);
        JdbcManagedToolDetailsStore toolDetailsStore = new JdbcManagedToolDetailsStore(
                jdbc, new JdbcManagedExtensionRecordStore(jdbc), json);
        toolDetailsStore.setObjectStore(objects);
        ManagedAgentService agentService = new ManagedAgentService(
                agentStore, new RequestDigests(),
                mock(HarnessCoordinator.class), mock(HarnessConnector.class),
                workspaceRegistry, new SdkHarnessRules());
        toolDetailsService = new ManagedToolDetailsService(agentService, toolDetailsStore);
    }

    @AfterEach
    void tearDown() throws SQLException {
        if (h2KeepAlive != null) {
            h2KeepAlive.close();
            h2KeepAlive = null;
        }
    }

    @Test
    void surrogateBoundaryTruncationsPreserveValidUnicodeAcrossTitlePreviewAndFailure() throws Exception {
        String straddledTitle = "a".repeat(511) + EMOJI + "tail";
        String straddledPreview = "b".repeat(1023) + EMOJI + "tail";
        String importId = "imp_surrogate_ok";
        String sessionId = UUID.randomUUID().toString();
        long deadline = System.currentTimeMillis() + 3_600_000L;
        importStore.initiate(new InitiateCommand(
                importId, TENANT, ACTOR, null, "idem-surr-1", "sha256:s1", "{}", deadline, 8));
        importStore.startImport(TENANT, ACTOR, importId, startSpec(sessionId, straddledTitle, "sha256:ss1", null));
        long gen = claim(importId);

        importStore.commitPublicBatch(TENANT, importId, gen, new PublicBatchCommand(
                0,
                List.of(new ImportedTurn(0, "t_surr", "p_surr", List.of(), "COMPLETED", 10L, 20L)),
                List.of(new ImportedMessage("m_surr", "t_surr", "message", "assistant", "completed",
                        Map.of(), List.of(new ImportedPart("ps1", "output_text", straddledPreview, 20L, 20L)),
                        20L, 20L)),
                Map.of()));
        ImportRecord completed = importStore.complete(TENANT, importId, gen, new CompleteCommand(
                "a".repeat(64), 100L, straddledTitle, "manual", 1, 1, "all_cold", 0L, null, null));
        assertThat(completed.state()).isEqualTo("SUCCEEDED");

        Map<String, Object> sessionRow = jdbc.queryForMap(
                "SELECT title, preview FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                TENANT, sessionId);
        assertThat(sessionRow.get("title")).isEqualTo("a".repeat(511));
        assertThat(sessionRow.get("preview")).isEqualTo("b".repeat(1023));

        // Failure code (128) and failure message (512) straddling an emoji also stay valid Unicode.
        String failId = "imp_surrogate_fail";
        String failSession = UUID.randomUUID().toString();
        importStore.initiate(new InitiateCommand(
                failId, TENANT, ACTOR, null, "idem-surr-2", "sha256:s2", "{}", deadline, 8));
        importStore.startImport(TENANT, ACTOR, failId, startSpec(failSession, "Ok", "sha256:ss2", null));
        long failGen = claim(failId);
        ImportRecord failed = importStore.fail(TENANT, failId, failGen, new FailCommand(
                "c".repeat(127) + EMOJI, "d".repeat(511) + EMOJI, false, null, 1, 0L));
        assertThat(failed.state()).isEqualTo("FAILED");
        assertThat(failed.failureCode()).isEqualTo("c".repeat(127));
        assertThat(json.readTree(failed.resultJson()).path("failureMessage").asText()).isEqualTo("d".repeat(511));
    }

    @Test
    void startImportRejectsCrossTenantAndSameTenantSessionIdCollision() {
        long deadline = System.currentTimeMillis() + 3_600_000L;
        String sharedSessionId = UUID.randomUUID().toString();
        importStore.initiate(new InitiateCommand(
                "imp_col_1", TENANT, ACTOR, null, "idem-col-1", "sha256:c1", "{}", deadline, 8));
        importStore.startImport(TENANT, ACTOR, "imp_col_1", startSpec(sharedSessionId, "First", "sha256:sc1", null));

        // Cross-tenant collision must fail with 409 session_id_conflict.
        importStore.initiate(new InitiateCommand(
                "imp_col_2", OTHER_TENANT, ACTOR, null, "idem-col-2", "sha256:c2", "{}", deadline, 8));
        assertThatThrownBy(() -> importStore.startImport(
                OTHER_TENANT, ACTOR, "imp_col_2", startSpec(sharedSessionId, "Cross", "sha256:sc2", null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    ManagedAgentException ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("session_id_conflict");
                });

        // Same-tenant collision must also fail with 409 session_id_conflict (never 500).
        importStore.initiate(new InitiateCommand(
                "imp_col_3", TENANT, ACTOR, null, "idem-col-3", "sha256:c3", "{}", deadline, 8));
        assertThatThrownBy(() -> importStore.startImport(
                TENANT, ACTOR, "imp_col_3", startSpec(sharedSessionId, "Same", "sha256:sc3", null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    ManagedAgentException ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("session_id_conflict");
                });
    }

    @Test
    void mixedBatchToolDetailsCombinesImportedLiveJournalAndLimitExceeded() throws Exception {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                + " storage_id, display_name, config_ref, policy_ref, state)"
                + " VALUES (?, 'ws-mix', 1, 'st-mix', 'WS', ?, ?, 'ACTIVE')",
                TENANT, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, 'ws-mix', ?, 'OPERATOR')", TENANT, ACTOR.getBytes(StandardCharsets.UTF_8));
        ContextBinding binding = new ContextBinding(
                TENANT, "ws-mix", 1L, "st-mix", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1L);

        String importId = "imp_mix_td";
        String sessionId = UUID.randomUUID().toString();
        long deadline = System.currentTimeMillis() + 3_600_000L;
        importStore.initiate(new InitiateCommand(
                importId, TENANT, ACTOR, "ws-mix", "idem-mix", "sha256:mix", "{}", deadline, 8));
        importStore.startImport(TENANT, ACTOR, importId, startSpec(sessionId, "Mixed Batch", "sha256:smix", binding));
        long gen = claim(importId);

        importStore.commitPublicBatch(TENANT, importId, gen, new PublicBatchCommand(
                0,
                List.of(new ImportedTurn(0, "t_imp", "p_imp", List.of(), "COMPLETED", 10L, 20L)),
                List.of(new ImportedMessage("tc_imp_ok", "t_imp", "tool_call", "assistant", "completed",
                        Map.of("name", "read_file", "toolCallId", "c_imp"), List.of(), 11L, 12L)),
                Map.of("tc_imp_ok", new ImportedToolDetailsEntry(
                        json.createObjectNode().put("file_path", "a.txt"),
                        "available", "from-import", null, false, "available", false, null))));
        importStore.complete(TENANT, importId, gen, new CompleteCommand(
                "a".repeat(64), 100L, "Mixed Batch", "auto", 1, 1, "all_cold", 0L, null, null));

        // Seed an oversized (>8 MiB READ_LIMIT) OSS-offloaded imported bundle referenced by tc_imp_huge.
        String hugeResId = "import-tool-details:huge-bundle";
        String hugeObjKey = "import-contract/huge-bundle";
        byte[] dummy = "{}".getBytes(StandardCharsets.UTF_8);
        objects.putIfAbsent(hugeObjKey, dummy);
        jdbc.update("INSERT INTO ma_resource (tenant_id, session_id, resource_id, kind, schema_version,"
                + " byte_length, sha256, storage_kind, object_key, state, gmt_create, last_verified_at)"
                + " VALUES (?, ?, ?, ?, 1, ?, ?, 'OSS_OBJECT', ?, 'REFERENCED', 100, 100)",
                TENANT, sessionId, hugeResId, SessionImportModels.IMPORTED_TOOL_DETAILS_KIND,
                9 * 1024 * 1024, DigestUtils.sha256Hex(dummy), ManagedSchemaKeys.identity(hugeObjKey));
        String hugeAttr = json.writeValueAsString(Map.of(
                "name", "read_file",
                "toolCallId", "c_huge",
                SessionImportModels.IMPORTED_TOOL_DETAILS_REF_ATTRIBUTE,
                Map.of("resourceId", hugeResId, "entryKey", "tc_imp_huge")));
        jdbc.update("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id, item_type,"
                + " item_role, item_status, attributes_json, parts_json, first_sequence, last_sequence,"
                + " gmt_create, gmt_modified, revision)"
                + " VALUES (?, ?, 'tc_imp_huge', 't_imp', 'tool_call', 'assistant', 'completed', ?, '[]', 2, 2, 13, 13, 1)",
                TENANT, sessionId, hugeAttr);

        // Append a post-import live journal turn + tool_call (tc_live).
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest,"
                + " status, is_submission_attempted, gmt_create, gmt_modified, completed_at, version)"
                + " VALUES (?, ?, 't_live', 'p_live', '[]', 'sha256:live', 'COMPLETED', 1, 30, 40, 40, 1)",
                TENANT, sessionId);
        jdbc.update("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id, item_type,"
                + " item_role, item_status, attributes_json, parts_json, first_sequence, last_sequence,"
                + " gmt_create, gmt_modified, revision)"
                + " VALUES (?, ?, 'tc_live', 't_live', 'tool_call', 'assistant', 'completed', ?, '[]', 3, 3, 31, 32, 1)",
                TENANT, sessionId, "{\"name\":\"read_file\",\"toolCallId\":\"c_live\"}");

        String callResId = "live-msg-call";
        String resResId = "live-msg-res";
        byte[] callJson = liveToolCallRecord("p_live", "u_call", "c_live", "read_file");
        byte[] resJson = liveToolResultRecord("p_live", "u_res", "c_live", "read_file", "from-live-journal");
        insertInlineMessageResource(sessionId, callResId, callJson);
        insertInlineMessageResource(sessionId, resResId, resJson);
        byte[] txBytes = (journalMessageLine(sessionId, "ws-mix", "assistant", "u_call", callResId, callJson) + "\n"
                + journalMessageLine(sessionId, "ws-mix", "tool_result", "u_res", resResId, resJson))
                .getBytes(StandardCharsets.UTF_8);
        jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id, journal_revision,"
                + " command_ref, transaction_id, operation, command_id, content_digest, first_sequence, last_sequence,"
                + " event_count, writer_generation, writer_id, writer_token_hash, activation_epoch, record_encoding,"
                + " record_bytes, byte_length, record_digest, commit_digest, gmt_create)"
                + " VALUES (?, 'ws-mix', ?, 1, ?, 'tx-live-1', 'turn', 'cmd-live-1', ?, 1, 2, 2, 1, 'worker-live',"
                + " ?, 0, 'jsonl', ?, ?, ?, ?, 40)",
                TENANT, sessionId, ManagedSchemaKeys.identity("cmd-live-1"), DigestUtils.sha256Hex("content-live-1"),
                DigestUtils.sha256Hex("token-live"), txBytes, txBytes.length,
                DigestUtils.sha256Hex(txBytes), DigestUtils.sha256Hex("commit-live-1"));

        WebShellToolDetailsBatchResponse resp = toolDetailsService.getBatch(
                new TenantContext(TENANT, ACTOR), sessionId, List.of("tc_imp_ok", "tc_imp_huge", "tc_live"));
        assertThat(resp.items().get("tc_imp_ok").status()).isEqualTo("available");
        assertThat(resp.items().get("tc_imp_ok").details().output()).isEqualTo("from-import");
        assertThat(resp.items().get("tc_imp_huge").status()).isEqualTo("limit_exceeded");
        assertThat(resp.items().get("tc_imp_huge").details()).isNull();
        assertThat(resp.items().get("tc_live").status()).isEqualTo("available");
        assertThat(resp.items().get("tc_live").details().output()).isEqualTo("from-live-journal");
    }

    private void insertInlineMessageResource(String sessionId, String resourceId, byte[] bytes) {
        jdbc.update("INSERT INTO ma_resource (tenant_id, session_id, resource_id, kind, schema_version,"
                + " byte_length, sha256, storage_kind, inline_bytes, state, gmt_create, last_verified_at)"
                + " VALUES (?, ?, ?, 'managed-message', 1, ?, ?, 'MYSQL_INLINE', ?, 'REFERENCED', 35, 35)",
                TENANT, sessionId, resourceId, bytes.length, DigestUtils.sha256Hex(bytes), bytes);
    }

    private byte[] liveToolCallRecord(String promptId, String uuid, String callId, String name) throws Exception {
        ObjectNode rec = json.createObjectNode().put("uuid", uuid).put("daemonPromptId", promptId);
        rec.putObject("message").putArray("parts").addObject().putObject("functionCall")
                .put("id", callId).put("name", name)
                .set("args", json.createObjectNode().put("file_path", "live.txt"));
        return json.writeValueAsBytes(rec);
    }

    private byte[] liveToolResultRecord(
            String promptId, String uuid, String callId, String name, String output) throws Exception {
        ObjectNode rec = json.createObjectNode().put("uuid", uuid).put("daemonPromptId", promptId);
        rec.putObject("message").putArray("parts").addObject().putObject("functionResponse")
                .put("id", callId).put("name", name)
                .set("response", json.createObjectNode().put("output", output));
        return json.writeValueAsBytes(rec);
    }

    private String journalMessageLine(String sessionId, String workspaceId, String role,
            String messageId, String resourceId, byte[] bytes) throws Exception {
        ObjectNode line = json.createObjectNode();
        ObjectNode ms = line.putObject("managedSession").put("kind", "message.committed");
        ms.putObject("sessionKey").put("tenantId", TENANT).put("workspaceId", workspaceId).put("sessionId", sessionId);
        ObjectNode payload = ms.putObject("payload").put("role", role).put("messageId", messageId);
        payload.putObject("contentRef").put("kind", "managed-message").put("schemaVersion", 1)
                .put("resourceId", resourceId).put("byteLength", bytes.length)
                .put("digest", DigestUtils.sha256Hex(bytes));
        return json.writeValueAsString(line);
    }

    private long claim(String importId) {
        List<ClaimedImport> claimed = importStore.claimDueImports("worker-c", 60_000L, 10);
        return claimed.stream()
                .filter(c -> importId.equals(c.record().importId()))
                .findFirst().orElseThrow()
                .claimGeneration();
    }

    private static StartSessionSpec startSpec(
            String sessionId, String title, String digest, ContextBinding binding) {
        return new StartSessionSpec(
                sessionId, "qwen-code", "1", null, title, "yolo",
                binding == null ? null : WorkspaceToolProfiles.FILES,
                ACTOR, ACTOR, binding == null, binding,
                binding == null ? null : WorkspaceExecutionProfile.CONFIG_REF,
                binding == null ? null : WorkspaceExecutionProfile.POLICY_REF,
                null, null, null, null, null, false,
                digest, 100L, null);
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
