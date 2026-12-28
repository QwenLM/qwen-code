package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedUserMessageStore;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Primary;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.hamcrest.Matchers.nullValue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:user-message-receipt-api;MODE=MySQL;"
                + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
@AutoConfigureMockMvc
@Import(UserMessageReceiptApiTest.QueueHarnessConfiguration.class)
class UserMessageReceiptApiTest {
    private static final String TENANT_HEADER = TenantContextFilter.HEADER;
    private static final String IDEMPOTENCY_KEY = "Idempotency-Key";

    @Autowired
    private MockMvc mvc;
    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;
    @Autowired
    private ObjectMapper json;
    @Autowired
    private JdbcManagedUserMessageStore userMessages;

    @TestConfiguration
    static class QueueHarnessConfiguration {
        @Bean
        @Primary
        HarnessConnector queueHarness() {
            HarnessConnector harness = mock(HarnessConnector.class);
            when(harness.isAvailable()).thenReturn(false);
            when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
            when(harness.supportsUserMessageQueue()).thenReturn(true);
            return harness;
        }
    }

    @Test
    void publicApiDistinguishesConsumedWithdrawnAndLateCommitWhilePreservingQueueSnapshot() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String workspaceId = "ws-" + UUID.randomUUID();
        seedWorkspace(tenant, workspaceId);
        grant(tenant, workspaceId, "operator", "OPERATOR");
        grant(tenant, workspaceId, "reader", "READER");
        String sessionId = createWorkspaceSession(tenant, "operator", workspaceId);

        JsonNode submittedFirst = queueCommand(tenant, "operator", sessionId, "submit-1", Map.of(
                "action", "submit",
                "input", List.of(Map.of("type", "input_text", "text", "first instruction"))));
        String consumedId = submittedFirst.path("messages").get(0).path("id").asText();

        JsonNode submittedSecond = queueCommand(tenant, "operator", sessionId, "submit-2", Map.of(
                "action", "submit",
                "input", List.of(Map.of("type", "input_text", "text", "second instruction"))));
        String withdrawnId = submittedSecond.path("messages").get(1).path("id").asText();

        // Edit first message and withdraw second message through the public queue API.
        queueCommand(tenant, "operator", sessionId, "edit-1", Map.of(
                "action", "edit",
                "messageId", consumedId,
                "expectedRevision", 1,
                "input", List.of(Map.of("type", "input_text", "text", "edited instruction"))));
        JsonNode afterWithdraw = queueCommand(tenant, "operator", sessionId, "withdraw-2", Map.of(
                "action", "withdraw",
                "messageId", withdrawnId,
                "expectedRevision", 1));
        assertThat(afterWithdraw.path("messages")).hasSize(1);
        assertThat(afterWithdraw.path("messages").get(0).path("id").asText()).isEqualTo(consumedId);

        // Claim first message on a running Turn: claimed does not count as consumed.
        String turnId = "turn-" + UUID.randomUUID();
        String promptId = "prompt-" + UUID.randomUUID();
        insertTurn(tenant, sessionId, turnId, promptId, "RUNNING", 1);
        assertThat(userMessages.claim(tenant, sessionId, promptId, false)).hasSize(1);

        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionId, consumedId)
                        .header(TENANT_HEADER, tenant).principal(actor(tenant, "operator")))
                .andExpect(status().isOk())
                .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store, private"))
                .andExpect(jsonPath("$.id").value(consumedId))
                .andExpect(jsonPath("$.sequence").value(1))
                .andExpect(jsonPath("$.revision").value(2))
                .andExpect(jsonPath("$.state").value("claimed"))
                .andExpect(jsonPath("$.turnId").value(turnId))
                .andExpect(jsonPath("$.consumedSequence").value(nullValue()))
                .andExpect(jsonPath("$.input").doesNotExist());

        // Commit the matching revision and confirm both messages have left the active queue snapshot.
        capture(tenant, sessionId, consumedId + ":2", 14L);
        JsonNode activeQueue = json.readTree(mvc.perform(
                        get("/v1/agents/sessions/{sessionId}/user-messages", sessionId)
                                .header(TENANT_HEADER, tenant).principal(actor(tenant, "operator")))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString());
        assertThat(activeQueue.path("messages")).isEmpty();

        // Reconnecting caller can distinguish consumed from withdrawn via the read-only receipt endpoint.
        JsonNode consumedReceipt = json.readTree(mvc.perform(
                        get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionId, consumedId)
                                .header(TENANT_HEADER, tenant).principal(actor(tenant, "reader")))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString());
        assertThat(consumedReceipt.path("id").asText()).isEqualTo(consumedId);
        assertThat(consumedReceipt.path("sequence").asLong()).isEqualTo(1L);
        assertThat(consumedReceipt.path("revision").asLong()).isEqualTo(2L);
        assertThat(consumedReceipt.path("state").asText()).isEqualTo("consumed");
        assertThat(consumedReceipt.path("turnId").asText()).isEqualTo(turnId);
        assertThat(consumedReceipt.path("consumedSequence").asLong()).isEqualTo(14L);
        assertThat(consumedReceipt.has("input")).isFalse();

        JsonNode withdrawnReceipt = json.readTree(mvc.perform(
                        get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionId, withdrawnId)
                                .header(TENANT_HEADER, tenant).principal(actor(tenant, "reader")))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString());
        assertThat(withdrawnReceipt.path("id").asText()).isEqualTo(withdrawnId);
        assertThat(withdrawnReceipt.path("sequence").asLong()).isEqualTo(2L);
        assertThat(withdrawnReceipt.path("revision").asLong()).isEqualTo(2L);
        assertThat(withdrawnReceipt.path("state").asText()).isEqualTo("withdrawn");
        assertThat(withdrawnReceipt.has("turnId")).isTrue();
        assertThat(withdrawnReceipt.get("turnId").isNull()).isTrue();
        assertThat(withdrawnReceipt.has("consumedSequence")).isTrue();
        assertThat(withdrawnReceipt.get("consumedSequence").isNull()).isTrue();
        assertThat(withdrawnReceipt.has("input")).isFalse();

        // Recovery-blocked claim discarded to withdrawn, then settled by a late matching commit.
        JsonNode submittedThird = queueCommand(tenant, "operator", sessionId, "submit-3", Map.of(
                "action", "submit",
                "input", List.of(Map.of("type", "input_text", "text", "late commit candidate"))));
        String lateId = submittedThird.path("messages").get(0).path("id").asText();
        String failedTurnId = "turn-" + UUID.randomUUID();
        String failedPromptId = "prompt-" + UUID.randomUUID();
        insertTurn(tenant, sessionId, failedTurnId, failedPromptId, "RUNNING", 2);
        assertThat(userMessages.claim(tenant, sessionId, failedPromptId, false)).hasSize(1);
        jdbc.update("UPDATE ma_turn SET status = 'FAILED' WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                tenant, sessionId, failedTurnId);
        long revisionBeforeRead = jdbc.queryForObject(
                "SELECT queue_revision FROM ma_user_message_queue WHERE tenant_id = ? AND session_id = ?",
                Long.class, tenant, sessionId);

        // Receipt reports recovery_blocked without mutating queue_revision or stored row state.
        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionId, lateId)
                        .header(TENANT_HEADER, tenant).principal(actor(tenant, "operator")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.state").value("recovery_blocked"))
                .andExpect(jsonPath("$.revision").value(1))
                .andExpect(jsonPath("$.turnId").value(failedTurnId))
                .andExpect(jsonPath("$.consumedSequence").value(nullValue()));
        assertThat(jdbc.queryForObject(
                "SELECT queue_revision FROM ma_user_message_queue WHERE tenant_id = ? AND session_id = ?",
                Long.class, tenant, sessionId)).isEqualTo(revisionBeforeRead);
        assertThat(jdbc.queryForObject(
                "SELECT state FROM ma_user_message WHERE tenant_id = ? AND session_id = ? AND message_id = ?",
                String.class, tenant, sessionId, lateId)).isEqualTo("claimed");

        queueCommand(tenant, "operator", sessionId, "withdraw-3", Map.of(
                "action", "withdraw",
                "messageId", lateId,
                "expectedRevision", 1));
        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionId, lateId)
                        .header(TENANT_HEADER, tenant).principal(actor(tenant, "operator")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.state").value("withdrawn"))
                .andExpect(jsonPath("$.revision").value(1))
                .andExpect(jsonPath("$.turnId").value(failedTurnId))
                .andExpect(jsonPath("$.consumedSequence").value(nullValue()));

        capture(tenant, sessionId, lateId + ":1", 29L);
        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionId, lateId)
                        .header(TENANT_HEADER, tenant).principal(actor(tenant, "operator")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.state").value("consumed"))
                .andExpect(jsonPath("$.revision").value(1))
                .andExpect(jsonPath("$.turnId").value(failedTurnId))
                .andExpect(jsonPath("$.consumedSequence").value(29));
    }

    @Test
    void enforcesTenantSessionAndLifecycleAccessRulesWithoutLeakingForeignIds() throws Exception {
        String tenantA = UUID.randomUUID().toString();
        String tenantB = UUID.randomUUID().toString();
        String workspaceA = "ws-a-" + UUID.randomUUID();
        String workspaceB = "ws-b-" + UUID.randomUUID();
        seedWorkspace(tenantA, workspaceA);
        seedWorkspace(tenantB, workspaceB);
        grant(tenantA, workspaceA, "operator", "OPERATOR");
        grant(tenantA, workspaceA, "reader", "READER");
        grant(tenantB, workspaceB, "other-operator", "OPERATOR");

        String sessionA1 = createWorkspaceSession(tenantA, "operator", workspaceA);
        String sessionA2 = createWorkspaceSession(tenantA, "operator", workspaceA);
        String sessionB = createWorkspaceSession(tenantB, "other-operator", workspaceB);

        String messageId = queueCommand(tenantA, "operator", sessionA1, "seed", Map.of(
                "action", "submit",
                "input", List.of(Map.of("type", "input_text", "text", "scoped"))))
                .path("messages").get(0).path("id").asText();

        // Anonymous, cross-tenant principal, missing tenant, and unauthorized Workspace caller.
        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionA1, messageId))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_tenant"));
        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionA1, messageId)
                        .header(TENANT_HEADER, tenantA))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.error.code").value("actor_required"));
        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionA1, messageId)
                        .header(TENANT_HEADER, tenantA).principal(actor(tenantB, "other-operator")))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("actor_scope_mismatch"));
        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionA1, messageId)
                        .header(TENANT_HEADER, tenantA).principal(actor(tenantA, "stranger")))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("session_not_found"));

        // Workspace READER can look up receipts, even though queue mutation remains OPERATOR-only.
        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionA1, messageId)
                        .header(TENANT_HEADER, tenantA).principal(actor(tenantA, "reader")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.state").value("queued"));
        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages", sessionA1)
                        .header(TENANT_HEADER, tenantA).principal(actor(tenantA, "reader")))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("session_operation_forbidden"));

        // Unknown ID, same-tenant different Session, and cross-tenant lookups.
        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionA1, "umsg_unknown")
                        .header(TENANT_HEADER, tenantA).principal(actor(tenantA, "operator")))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("user_message_not_found"));
        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionA2, messageId)
                        .header(TENANT_HEADER, tenantA).principal(actor(tenantA, "operator")))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("user_message_not_found"));
        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionB, messageId)
                        .header(TENANT_HEADER, tenantB).principal(actor(tenantB, "other-operator")))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("user_message_not_found"));
        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionA1, messageId)
                        .header(TENANT_HEADER, tenantB).principal(actor(tenantB, "other-operator")))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("session_not_found"));
        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionA1, "m".repeat(65))
                        .header(TENANT_HEADER, tenantA).principal(actor(tenantA, "operator")))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_request"));

        // Closed and archived Sessions remain readable while active queue snapshot rejects them; deleted hides the Session.
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?", tenantA, sessionA1);
        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages", sessionA1)
                        .header(TENANT_HEADER, tenantA).principal(actor(tenantA, "operator")))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("workspace_unavailable"));
        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionA1, messageId)
                        .header(TENANT_HEADER, tenantA).principal(actor(tenantA, "reader")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.id").value(messageId));
        jdbc.update("UPDATE ma_session SET status = 'ARCHIVED' WHERE tenant_id = ? AND session_id = ?", tenantA, sessionA1);
        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionA1, messageId)
                        .header(TENANT_HEADER, tenantA).principal(actor(tenantA, "reader")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.id").value(messageId));
        jdbc.update("UPDATE ma_session SET status = 'DELETED' WHERE tenant_id = ? AND session_id = ?", tenantA, sessionA1);
        mvc.perform(get("/v1/agents/sessions/{sessionId}/user-messages/{messageId}", sessionA1, messageId)
                        .header(TENANT_HEADER, tenantA).principal(actor(tenantA, "operator")))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("session_not_found"));
    }

    private void seedWorkspace(String tenant, String workspaceId) {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, ?, 1, ?, 'Receipt Test', ?, ?, 'ACTIVE')",
                tenant, workspaceId, "storage-" + workspaceId,
                WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
    }

    private void grant(String tenant, String workspaceId, String actorId, String role) {
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, ?)",
                tenant, workspaceId, actorId.getBytes(StandardCharsets.UTF_8), role);
    }

    private String createWorkspaceSession(String tenant, String actorId, String workspaceId) throws Exception {
        String body = mvc.perform(post("/v1/agents/sessions")
                        .header(TENANT_HEADER, tenant)
                        .header(IDEMPOTENCY_KEY, "create-" + UUID.randomUUID())
                        .principal(actor(tenant, actorId))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(Map.of(
                                "agent_id", "qwen-code",
                                "input", List.of(),
                                "workspace", Map.of("workspace_id", workspaceId)))))
                .andExpect(status().isAccepted())
                .andReturn().getResponse().getContentAsString();
        return json.readTree(body).path("id").asText();
    }

    private JsonNode queueCommand(String tenant, String actorId, String sessionId, String key,
            Map<String, Object> body) throws Exception {
        String response = mvc.perform(post("/v1/agents/sessions/{sessionId}/user-messages", sessionId)
                        .header(TENANT_HEADER, tenant)
                        .header(IDEMPOTENCY_KEY, key)
                        .principal(actor(tenant, actorId))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(body)))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        return json.readTree(response);
    }

    private void insertTurn(String tenant, String sessionId, String turnId, String promptId,
            String status, long created) {
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest,"
                        + " status, gmt_create, gmt_modified) VALUES (?, ?, ?, ?, '[]', ?, ?, ?, ?)",
                tenant, sessionId, turnId, promptId, "sha256:" + "0".repeat(64), status, created, created);
    }

    private void capture(String tenant, String sessionId, String identity, long sequence) {
        JsonNode record = json.valueToTree(Map.of("managedSession", Map.of(
                "kind", "message.committed", "sequence", sequence,
                "payload", Map.of("role", "user", "messageId", identity))));
        JdbcManagedUserMessageStore.capture(jdbc, tenant, sessionId, List.of(record));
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
