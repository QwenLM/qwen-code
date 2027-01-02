package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WakeStamp;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.convention.TestBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Function;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;
import static org.mockito.Mockito.RETURNS_DEFAULTS;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.withSettings;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "spring.datasource.url=jdbc:h2:mem:idle-suspended-compression-api;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=true",
        "qwen.managed-agent.harness.workspace-files-enabled=true",
        "qwen.managed-agent.harness.token=test-harness-token",
        "qwen.managed-agent.harness.capability-digest=sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "qwen.managed-agent.harness.claim-deadline=1s",
        "qwen.managed-agent.session-store.enabled=true",
        "qwen.managed-agent.session-store.base-url=http://127.0.0.1:9",
        "qwen.managed-agent.session-store.binding-key=kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk",
        "qwen.managed-agent.runtime-broker.enabled=true",
        "qwen.managed-agent.runtime-broker.token=test-broker-token",
        "qwen.managed-agent.runtime-broker.credential-key-id=test-key",
        "qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        "qwen.managed-agent.runtime-broker.provisioner=local-process",
        "qwen.managed-agent.runtime-broker.isolation-class=session",
        "qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled=true",
        "qwen.managed-agent.runtime-broker.durable-local-process=false",
        "qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
        "qwen.managed-agent.dispatch.scan-delay=100ms"
})
@AutoConfigureMockMvc
class IdleSuspendedContextCompressionApiTest {
    private static final String TENANT = TenantContextFilter.HEADER;
    private static final String WEB_SHELL = "/api/agent/web-shell/v1";

    @TempDir
    static Path brokerStateDir;

    @DynamicPropertySource
    static void runtimeBrokerStateDir(DynamicPropertyRegistry registry) {
        Path root;
        try {
            root = brokerStateDir.toRealPath();
        } catch (IOException error) {
            throw new UncheckedIOException(error);
        }
        Path state = root.resolve("state");
        Path workspace = root.resolve("workspace");
        try {
            Files.createDirectories(state);
            Files.createDirectories(workspace);
        } catch (IOException error) {
            throw new UncheckedIOException(error);
        }
        registry.add("qwen.managed-agent.runtime-broker.state-directory", state::toString);
        registry.add("qwen.managed-agent.runtime-broker.workspace-cwd", workspace::toString);
        registry.add("qwen.managed-agent.runtime-broker.node-executable", () -> root.resolve("node").toString());
        registry.add("qwen.managed-agent.runtime-broker.worker-entry", () -> root.resolve("cli.js").toString());
    }

    @Autowired
    private MockMvc mvc;
    @Autowired
    private ObjectMapper mapper;
    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;
    @Autowired
    private JdbcManagedSessionStore sessionStore;
    @Autowired
    private WriterCredentialPolicy writerCredentials;
    @Autowired
    @Qualifier("managedAgentTransactionManager")
    private PlatformTransactionManager txManager;
    @TestBean(methodName = "createHarness")
    private HarnessConnector harness;

    private static final Map<String, Function<Map<?, ?>, HarnessConnector.ContextCompressionSubmission>>
            COMPRESSION_HANDLERS = new ConcurrentHashMap<>();

    // Scheduled coordinators poll harness.isAvailable() concurrently, so configure
    // answers at mock creation instead of mutating Mockito stubbing during tests.
    static HarnessConnector createHarness() {
        return mock(HarnessConnector.class, withSettings().stubOnly().defaultAnswer(call -> switch (call.getMethod().getName()) {
            case "isAvailable", "isWorkspaceFilesAvailable", "supportsContextCompression" -> true;
            case "prepareContextCompression" -> {
                var handler = COMPRESSION_HANDLERS.get(handlerKey(call.getArgument(0), call.getArgument(1)));
                yield handler == null ? null : handler.apply(call.getArgument(2));
            }
            default -> RETURNS_DEFAULTS.answer(call);
        }));
    }

    @AfterEach
    void clearCompressionHandlers() {
        COMPRESSION_HANDLERS.clear();
    }

    private static String handlerKey(String tenantId, String sessionId) {
        return tenantId + ":" + sessionId;
    }

    @Test
    void publicAndWebShellAllowCompressionAfterCleanIdleSuspensionAndContinueSameSession() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String sessionId = createWorkspaceSession(tenant, "ws-compress", "actor-a");

        // Finish an initial Turn and transition to clean idle suspension.
        seedCompletedTurn(tenant, sessionId, "turn-1");
        sealCleanIdleSuspension(tenant, sessionId, "ws-compress", 1L, 0L, 1L);

        // Verify recovery reports ready / nextTurnAllowed=true and both surfaces advertise contextCompression.
        JsonNode recovery = json(mvc.perform(get("/v1/agents/sessions/{id}/recovery", sessionId)
                        .header(TENANT, tenant).principal(actor(tenant, "actor-a")))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
        assertThat(recovery.path("state").asText()).isEqualTo("ready");
        assertThat(recovery.path("nextTurnAllowed").asBoolean()).isTrue();

        JsonNode publicSession = json(mvc.perform(get("/v1/agents/sessions/{id}", sessionId)
                        .header(TENANT, tenant).principal(actor(tenant, "actor-a")))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
        assertThat(publicSession.path("capabilities").path("context_compression").asBoolean()).isTrue();
        assertThat(publicSession.path("compaction_revision").asLong()).isZero();

        JsonNode webSession = json(mvc.perform(post(WEB_SHELL + "/sessions/get")
                        .header(TENANT, tenant).principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + sessionId + "\"}"))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
        assertThat(webSession.path("capabilities").path("contextCompression").asBoolean()).isTrue();
        assertThat(webSession.path("compactionRevision").asLong()).isZero();

        // Simulate Harness waking on demand and committing a settled compressed outcome at revision 12.
        COMPRESSION_HANDLERS.put(handlerKey(tenant, sessionId), body -> {
            String opId = String.valueOf(body.get("operationId"));
            long expected = ((Number) body.get("expectedCompactionRevision")).longValue();
            return () -> {
                wakeAndAcquireWriter(tenant, sessionId, "ws-compress", expected == 0L ? 2L : 3L);
                try {
                    if (expected == 0L) {
                        writeHistoryMaintenanceRecord(tenant, "ws-compress", sessionId, opId,
                                "compressed", 12L, 0L);
                        updateCompactionRevision(tenant, sessionId, 12L);
                    } else {
                        writeHistoryMaintenanceRecord(tenant, "ws-compress", sessionId, opId,
                                "noop", null, expected);
                    }
                } catch (Exception error) {
                    throw new RuntimeException(error);
                }
                return Map.of("operationId", opId, "status", "completed");
            };
        });

        // 1. Public API compression on cleanly idle-suspended Session completes as compressed.
        JsonNode publicAdmitted = json(mvc.perform(post("/v1/agents/sessions/{id}/compress", sessionId)
                        .header(TENANT, tenant).principal(actor(tenant, "actor-a"))
                        .header("Idempotency-Key", "public-compress-1")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"expected_compaction_revision\":0}"))
                .andExpect(status().isAccepted()).andReturn().getResponse().getContentAsString());
        String publicOpId = publicAdmitted.path("id").asText();
        assertThat(publicAdmitted.path("replayed").asBoolean()).isFalse();

        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> {
            JsonNode polled = json(mvc.perform(get("/v1/agents/sessions/{id}/operations/{op}", sessionId, publicOpId)
                            .header(TENANT, tenant).principal(actor(tenant, "actor-a")))
                    .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
            assertThat(polled.path("status").asText()).isEqualTo("completed");
            assertThat(polled.path("outcome").asText()).isEqualTo("compressed");
            assertThat(polled.path("compaction_revision").asLong()).isEqualTo(12L);
        });

        // Same-key replay after wake-up returns original operation; stale revision fails with 409.
        JsonNode replayed = json(mvc.perform(post("/v1/agents/sessions/{id}/compress", sessionId)
                        .header(TENANT, tenant).principal(actor(tenant, "actor-a"))
                        .header("Idempotency-Key", "public-compress-1")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"expected_compaction_revision\":0}"))
                .andExpect(status().isAccepted()).andReturn().getResponse().getContentAsString());
        assertThat(replayed.path("id").asText()).isEqualTo(publicOpId);
        assertThat(replayed.path("replayed").asBoolean()).isTrue();

        JsonNode stale = json(mvc.perform(post("/v1/agents/sessions/{id}/compress", sessionId)
                        .header(TENANT, tenant).principal(actor(tenant, "actor-a"))
                        .header("Idempotency-Key", "public-compress-stale")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"expected_compaction_revision\":0}"))
                .andExpect(status().isConflict()).andReturn().getResponse().getContentAsString());
        assertThat(stale.at("/error/code").asText()).isEqualTo("compaction_revision_conflict");

        // Next prompt continues the same Session cleanly.
        JsonNode nextTurn = json(mvc.perform(post("/v1/agents/sessions/{id}/events", sessionId)
                        .header(TENANT, tenant).principal(actor(tenant, "actor-a"))
                        .header("Idempotency-Key", "next-turn-after-compress")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"type":"agent.session.input.message","input":[{"type":"input_text","text":"continue"}]}
                                """))
                .andExpect(status().isAccepted()).andReturn().getResponse().getContentAsString());
        String nextTurnId = nextTurn.path("turn_id").asText();
        assertThat(nextTurnId).isNotBlank();
        jdbc.update("UPDATE ma_turn SET status = 'COMPLETED', completed_at = 2"
                + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?", tenant, sessionId, nextTurnId);

        // 2. Suspend again and compress via WebShell API -> completes as noop.
        sealCleanIdleSuspension(tenant, sessionId, "ws-compress", 2L, 12L, 2L);
        JsonNode webAdmitted = json(mvc.perform(post(WEB_SHELL + "/sessions/compress")
                        .header(TENANT, tenant).principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + sessionId + "\",\"idempotencyKey\":\"web-compress-1\","
                                + "\"expectedCompactionRevision\":12}"))
                .andExpect(status().isAccepted()).andReturn().getResponse().getContentAsString());
        String webOpId = webAdmitted.path("operationId").asText();

        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> {
            JsonNode polled = json(mvc.perform(post(WEB_SHELL + "/operations/query")
                            .header(TENANT, tenant).principal(actor(tenant, "actor-a"))
                            .contentType(MediaType.APPLICATION_JSON)
                            .content("{\"sessionId\":\"" + sessionId + "\",\"operationId\":\"" + webOpId + "\"}"))
                    .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
            assertThat(polled.path("status").asText()).isEqualTo("completed");
            assertThat(polled.path("outcome").asText()).isEqualTo("noop");
            assertThat(polled.path("compactionRevision").asLong()).isEqualTo(12L);
        });

        // 3. Genuinely busy suspended Session (pending wake) is refused on both surfaces.
        sealCleanIdleSuspension(tenant, sessionId, "ws-compress", 3L, 12L, 3L);
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = 1 WHERE tenant_id = ? AND session_id = ?",
                tenant, sessionId);
        JsonNode busyPublic = json(mvc.perform(post("/v1/agents/sessions/{id}/compress", sessionId)
                        .header(TENANT, tenant).principal(actor(tenant, "actor-a"))
                        .header("Idempotency-Key", "busy-public")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"expected_compaction_revision\":12}"))
                .andExpect(status().isConflict()).andReturn().getResponse().getContentAsString());
        assertThat(busyPublic.at("/error/code").asText()).isEqualTo("session_context_busy");

        JsonNode busyWeb = json(mvc.perform(post(WEB_SHELL + "/sessions/compress")
                        .header(TENANT, tenant).principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + sessionId + "\",\"idempotencyKey\":\"busy-web\","
                                + "\"expectedCompactionRevision\":12}"))
                .andExpect(status().isConflict()).andReturn().getResponse().getContentAsString());
        assertThat(busyWeb.at("/error/code").asText()).isEqualTo("session_context_busy");
    }

    @Test
    void suspendedCompressionFailsWithinBoundedClaimDeadlineWhenCapacityUnavailableAndRecoversOnRetry()
            throws Exception {
        String tenant = UUID.randomUUID().toString();
        String sessionId = createWorkspaceSession(tenant, "ws-capacity", "actor-b");
        seedCompletedTurn(tenant, sessionId, "turn-cap-1");
        sealCleanIdleSuspension(tenant, sessionId, "ws-capacity", 1L, 0L, 1L);

        AtomicBoolean capacityAvailable = new AtomicBoolean(false);
        COMPRESSION_HANDLERS.put(handlerKey(tenant, sessionId), body -> {
            if (!capacityAvailable.get()) {
                jdbc.update("UPDATE ma_session SET harness_claim_requested_at = COALESCE(harness_claim_requested_at, ?)"
                        + " WHERE tenant_id = ? AND session_id = ?", System.currentTimeMillis(), tenant, sessionId);
                throw new HarnessClaimWait(2_000L);
            }
            String opId = String.valueOf(body.get("operationId"));
            return () -> {
                wakeAndAcquireWriter(tenant, sessionId, "ws-capacity", 2L);
                try {
                    writeHistoryMaintenanceRecord(tenant, "ws-capacity", sessionId, opId, "noop", null, 0L);
                } catch (Exception error) {
                    throw new RuntimeException(error);
                }
                return Map.of("operationId", opId, "status", "completed");
            };
        });

        JsonNode admitted = json(mvc.perform(post("/v1/agents/sessions/{id}/compress", sessionId)
                        .header(TENANT, tenant).principal(actor(tenant, "actor-b"))
                        .header("Idempotency-Key", "cap-miss-1")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"expected_compaction_revision\":0}"))
                .andExpect(status().isAccepted()).andReturn().getResponse().getContentAsString());
        String failedOpId = admitted.path("id").asText();

        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> {
            JsonNode polled = json(mvc.perform(get("/v1/agents/sessions/{id}/operations/{op}", sessionId, failedOpId)
                            .header(TENANT, tenant).principal(actor(tenant, "actor-b")))
                    .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
            assertThat(polled.path("status").asText()).isEqualTo("failed");
            assertThat(polled.path("failure_code").asText()).isEqualTo("hosted_harness_capacity_unavailable");
        });
        assertThat(jdbc.queryForObject("SELECT harness_claim_requested_at FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, sessionId)).isNull();

        // Once capacity returns, a fresh request succeeds cleanly.
        capacityAvailable.set(true);
        JsonNode retried = json(mvc.perform(post("/v1/agents/sessions/{id}/compress", sessionId)
                        .header(TENANT, tenant).principal(actor(tenant, "actor-b"))
                        .header("Idempotency-Key", "cap-retry-2")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"expected_compaction_revision\":0}"))
                .andExpect(status().isAccepted()).andReturn().getResponse().getContentAsString());
        String retryOpId = retried.path("id").asText();

        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> {
            JsonNode polled = json(mvc.perform(get("/v1/agents/sessions/{id}/operations/{op}", sessionId, retryOpId)
                            .header(TENANT, tenant).principal(actor(tenant, "actor-b")))
                    .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
            assertThat(polled.path("status").asText()).isEqualTo("completed");
            assertThat(polled.path("outcome").asText()).isEqualTo("noop");
        });
    }

    private String createWorkspaceSession(String tenant, String workspaceId, String actorId) throws Exception {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES (?, ?, 1, 'storage-comp',"
                + " 'Compress Workspace', ?, ?, 'ACTIVE')", tenant, workspaceId,
                WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, ?, ?, 'OPERATOR')", tenant, workspaceId, actorId.getBytes(StandardCharsets.UTF_8));
        var created = mvc.perform(post("/v1/agents/sessions")
                        .principal(actor(tenant, actorId)).header(TENANT, tenant)
                        .header("Idempotency-Key", "create-" + workspaceId)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"agent_id\":\"qwen-code\",\"input\":[],"
                                + "\"workspace\":{\"workspace_id\":\"" + workspaceId + "\",\"cwd_relative\":\".\"}}"))
                .andExpect(status().isAccepted()).andReturn().getResponse();
        return json(created.getContentAsString()).path("id").asText();
    }

    private void seedCompletedTurn(String tenant, String sessionId, String turnId) {
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest,"
                + " status, is_submission_attempted, gmt_create, gmt_modified, completed_at, version)"
                + " VALUES (?, ?, ?, ?, '[]', ?, 'COMPLETED', TRUE, 1, 1, 1, 1)",
                tenant, sessionId, turnId, "prompt-" + turnId, "sha256:" + "a".repeat(64));
    }

    private void wakeAndAcquireWriter(String tenant, String sessionId, String workspaceId, long epoch) {
        String instanceId = "pod-" + epoch;
        String bootId = "boot-" + epoch;
        jdbc.update("UPDATE ma_session SET harness_instance_id = ?, harness_owner_boot_id = ?,"
                + " harness_placement_epoch = ?, harness_placement_state = 'ACTIVE',"
                + " harness_claim_requested_at = NULL WHERE tenant_id = ? AND session_id = ?",
                instanceId, bootId, epoch, tenant, sessionId);
        String token = writerCredentials.issue(tenant, workspaceId, sessionId, instanceId, bootId, epoch);
        tx(() -> sessionStore.acquireWriter(tenant, sessionId, token,
                new AcquireWriterRequest(workspaceId, bootId, 60_000L)));
    }

    private void sealCleanIdleSuspension(String tenant, String sessionId, String workspaceId,
            long revision, long compactionRevision, long epoch) {
        String instanceId = "pod-" + epoch;
        String bootId = "boot-" + epoch;
        jdbc.update("UPDATE ma_session SET harness_instance_id = ?, harness_owner_boot_id = ?,"
                + " harness_placement_epoch = ?, harness_placement_state = 'ACTIVE'"
                + " WHERE tenant_id = ? AND session_id = ?",
                instanceId, bootId, epoch, tenant, sessionId);
        String token = writerCredentials.issue(tenant, workspaceId, sessionId, instanceId, bootId, epoch);
        var grant = tx(() -> sessionStore.acquireWriter(tenant, sessionId, token,
                new AcquireWriterRequest(workspaceId, bootId, 60_000L)));
        jdbc.update("UPDATE ma_session_head SET journal_revision = ?, wake_head_revision = ?,"
                + " activation_phase = 'released', activation_head_revision = ?, is_wake_pending = 0"
                + " WHERE tenant_id = ? AND session_id = ?",
                revision, revision, revision, tenant, sessionId);
        if (jdbc.queryForList("SELECT 1 FROM ma_session_record WHERE tenant_id = ? AND session_id = ?"
                + " AND domain = 'hosted_context_compaction' AND record_id = 'latest'", tenant, sessionId).isEmpty()) {
            jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id,"
                    + " revision, record_resource_id, gmt_create, settled_at, first_sequence, record_kind)"
                    + " VALUES (?, ?, ?, 'hosted_context_compaction', 'latest', ?, 'res-empty', 1, 1, ?, 'DOMAIN')",
                    tenant, workspaceId, sessionId, compactionRevision, compactionRevision);
        } else {
            updateCompactionRevision(tenant, sessionId, compactionRevision);
        }
        tx(() -> sessionStore.sealWriter(tenant, sessionId, token,
                new SealWriterRequest(workspaceId, bootId, grant.writerGeneration(),
                        new WakeStamp(revision, false, 0, false, null))));
        jdbc.update("UPDATE ma_session SET harness_placement_state = 'RELEASED'"
                + " WHERE tenant_id = ? AND session_id = ?", tenant, sessionId);
    }

    private void updateCompactionRevision(String tenant, String sessionId, long revision) {
        jdbc.update("UPDATE ma_session_record SET revision = ?, settled_at = 2"
                + " WHERE tenant_id = ? AND session_id = ? AND domain = 'hosted_context_compaction'"
                + " AND record_id = 'latest'", revision, tenant, sessionId);
    }

    private void writeHistoryMaintenanceRecord(String tenant, String workspaceId, String sessionId,
            String operationId, String outcome, Long compactionRevision, long expectedRevision) throws Exception {
        byte[] placeholder = "{}".getBytes(StandardCharsets.UTF_8);
        String placeholderSha = DigestUtils.sha256Hex(placeholder);
        String requestResourceId = "res-req-" + operationId;
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind,"
                + " schema_version, byte_length, sha256, storage_kind, inline_bytes, state, gmt_create, last_verified_at)"
                + " VALUES (?, ?, ?, ?, 'managed-message', 1, ?, ?, 'MYSQL_INLINE', ?, 'REFERENCED', 2, 2)",
                tenant, workspaceId, sessionId, requestResourceId, placeholder.length, placeholderSha, placeholder);
        var ref = mapper.createObjectNode()
                .put("resourceId", requestResourceId)
                .put("kind", "managed-message")
                .put("schemaVersion", 1)
                .put("byteLength", placeholder.length)
                .put("digest", placeholderSha);
        var body = mapper.createObjectNode()
                .put("schemaVersion", 1)
                .put("kind", "context_compression")
                .put("operationId", operationId)
                .put("expectedCompactionRevision", expectedRevision)
                .put("historyCutSequence", expectedRevision)
                .put("phase", "settled")
                .put("attempt", 1)
                .put("outcome", outcome)
                .putNull("failureCode");
        body.set("requestRef", ref);
        if ("compressed".equals(outcome)) {
            body.set("candidateRef", ref);
            body.put("compactionRevision", compactionRevision);
        } else {
            body.putNull("candidateRef");
            body.putNull("compactionRevision");
        }
        var run = body.putObject("run").put("state", "settled");
        for (String key : List.of("reason", "definition", "executionCallId", "effectId",
                "dispatchId", "deliveryId", "execution", "runtime", "delivery")) {
            run.putNull(key);
        }
        byte[] bytes = mapper.writeValueAsBytes(body);
        String resourceId = "res-hm-" + operationId;
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind,"
                + " schema_version, byte_length, sha256, storage_kind, inline_bytes, state, gmt_create, last_verified_at)"
                + " VALUES (?, ?, ?, ?, 'managed-history_maintenance', 1, ?, ?, 'MYSQL_INLINE', ?, 'REFERENCED', 2, 2)",
                tenant, workspaceId, sessionId, resourceId, bytes.length, DigestUtils.sha256Hex(bytes), bytes);
        jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id,"
                + " operation_id, revision, record_resource_id, gmt_create, settled_at, first_sequence, record_kind)"
                + " VALUES (?, ?, ?, 'history_maintenance', ?, ?, 1, ?, 2, 2, 1, 'DOMAIN')",
                tenant, workspaceId, sessionId, operationId, operationId, resourceId);
    }

    private <T> T tx(Supplier<T> action) {
        return new TransactionTemplate(txManager).execute(status -> action.get());
    }

    private JsonNode json(String raw) throws Exception {
        return mapper.readTree(raw);
    }

    private static AuthenticatedTenantActor actor(String tenant, String actorId) {
        return new AuthenticatedTenantActor() {
            @Override
            public String getName() {
                return actorId;
            }

            @Override
            public String tenantId() {
                return tenant;
            }

            @Override
            public String actorId() {
                return actorId;
            }
        };
    }
}
