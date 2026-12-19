package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;

import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(properties = {
        "spring.datasource.url=" + ManagedTurnTimelineControllerTest.URL,
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
@AutoConfigureMockMvc
@Import(ManagedAgentServerIntegrationTest.FixtureConfiguration.class)
class ManagedTurnTimelineControllerTest {
    static final String URL = "jdbc:h2:mem:managed-turn-timeline-controller;"
            + "MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE;RECOMPILE_ALWAYS=TRUE";
    private static final String TENANT_HEADER = TenantContextFilter.HEADER;
    private static final long NEVER = Long.MAX_VALUE / 2;

    @Autowired
    private MockMvc mvc;

    @Autowired
    private ObjectMapper objectMapper;

    @Autowired
    private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;

    @Autowired
    private ManagedAgentStore store;

    @Test
    void servesTurnTimelineOnBothWebShellAndPublicRoutesWithPrivateNoStoreHeaders() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String actorId = "actor-owner";
        String sessionId = createPrivateSession(tenant, actorId);

        insertTurn(tenant, sessionId, "turn_1", "COMPLETED", 10_000L, 15_000L);
        String actionId = "tool_approval_" + "a".repeat(32);
        store.appendPublicEventIfAbsent(tenant, sessionId, null, "action.updated",
                Map.of("actionId", actionId, "state", "requested"), false, "act-req-1");
        store.appendPublicEventIfAbsent(tenant, sessionId, null, "action.updated",
                Map.of("actionId", actionId, "state", "decided"), false, "act-res-1");
        jdbc.update("UPDATE ma_public_event SET gmt_create = ? WHERE tenant_id = ? AND session_id = ?"
                        + " AND source_key = ?",
                11_000L, tenant, sessionId, "act-req-1");
        jdbc.update("UPDATE ma_public_event SET gmt_create = ? WHERE tenant_id = ? AND session_id = ?"
                        + " AND source_key = ?",
                13_500L, tenant, sessionId, "act-res-1");

        String webShellBody = mvc.perform(post("/api/agent/web-shell/v1/session-turn-timeline/query")
                        .principal(actor(tenant, actorId))
                        .header(TENANT_HEADER, tenant)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + sessionId + "\"}"))
                .andExpect(status().isOk())
                .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store, private"))
                .andReturn().getResponse().getContentAsString();

        String publicBody = mvc.perform(get("/v1/agents/sessions/{sessionId}/turn-timeline", sessionId)
                        .principal(actor(tenant, actorId))
                        .header(TENANT_HEADER, tenant))
                .andExpect(status().isOk())
                .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store, private"))
                .andReturn().getResponse().getContentAsString();

        JsonNode webShellJson = objectMapper.readTree(webShellBody);
        JsonNode publicJson = objectMapper.readTree(publicBody);
        assertThat(webShellJson).isEqualTo(publicJson);

        assertThat(webShellJson.path("schemaVersion").asInt()).isEqualTo(1);
        assertThat(webShellJson.path("sessionId").asText()).isEqualTo(sessionId);
        assertThat(webShellJson.path("availability").asText()).isEqualTo("available");
        assertThat(webShellJson.path("spans")).hasSize(2);
        assertThat(webShellJson.path("spans").get(0).path("category").asText()).isEqualTo("setup_or_queue");
        assertThat(webShellJson.path("spans").get(0).path("inferred").asBoolean()).isTrue();
        assertThat(webShellJson.path("spans").get(1).path("category").asText()).isEqualTo("approval_wait");
        assertThat(webShellJson.path("spans").get(1).path("startMs").asLong()).isEqualTo(11_000L);
        assertThat(webShellJson.path("spans").get(1).path("endMs").asLong()).isEqualTo(13_500L);

        JsonNode turn = webShellJson.path("turns").get(0);
        assertThat(turn.path("turnId").asText()).isEqualTo("turn_1");
        assertThat(turn.path("wallMs").asLong()).isEqualTo(5_000L);
        assertThat(turn.path("setupWaitMs").asLong()).isEqualTo(1_000L);
        assertThat(turn.path("approvalWaitMs").asLong()).isEqualTo(2_500L);
        assertThat(turn.path("workMs").isNull()).isTrue();
    }

    @Test
    void includesWorkflowAndChildAgentRunsFromPersistedStore() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String actorId = "actor-owner";
        String sessionId = createPrivateSession(tenant, actorId);

        insertTurn(tenant, sessionId, "turn_1", "COMPLETED", 10_000L, 20_000L);
        String insertRecord = "INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain,"
                + " record_id, revision, record_resource_id, task_kind, task_state, gmt_create,"
                + " started_at, settled_at) VALUES (?, 'workspace-timeline', ?, 'child_run', ?, 1,"
                + " ?, ?, 'completed', ?, ?, ?)";
        jdbc.update(insertRecord, tenant, sessionId, "rec-child", "res-child", "child_agent",
                11_000L, 11_000L, 13_000L);
        jdbc.update(insertRecord, tenant, sessionId, "rec-workflow", "res-workflow", "workflow",
                14_000L, 14_000L, 17_000L);
        jdbc.update(insertRecord, tenant, sessionId, "rec-bg", "res-bg", "background_shell",
                12_000L, 12_000L, 12_500L);

        String body = mvc.perform(post("/api/agent/web-shell/v1/session-turn-timeline/query")
                        .principal(actor(tenant, actorId))
                        .header(TENANT_HEADER, tenant)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + sessionId + "\"}"))
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();

        JsonNode json = objectMapper.readTree(body);
        assertThat(json.path("availability").asText()).isEqualTo("available");
        JsonNode spans = json.path("spans");
        assertThat(spans).hasSize(3);
        assertThat(spans.get(0).path("category").asText()).isEqualTo("setup_or_queue");

        JsonNode childSpan = spans.get(1);
        assertThat(childSpan.path("kind").asText()).isEqualTo("agent");
        assertThat(childSpan.path("category").asText()).isEqualTo("child_agent");
        assertThat(childSpan.has("label")).isFalse();
        assertThat(childSpan.path("startMs").asLong()).isEqualTo(11_000L);
        assertThat(childSpan.path("endMs").asLong()).isEqualTo(13_000L);

        JsonNode workflowSpan = spans.get(2);
        assertThat(workflowSpan.path("kind").asText()).isEqualTo("agent");
        assertThat(workflowSpan.path("category").asText()).isEqualTo("workflow");
        assertThat(workflowSpan.has("label")).isFalse();
        assertThat(workflowSpan.path("startMs").asLong()).isEqualTo(14_000L);
        assertThat(workflowSpan.path("endMs").asLong()).isEqualTo(17_000L);

        JsonNode turn = json.path("turns").get(0);
        assertThat(turn.path("setupWaitMs").asLong()).isEqualTo(1_000L);
        assertThat(turn.path("workMs").asLong()).isEqualTo(5_000L);
    }

    @Test
    void rejectsCrossTenantForeignActorAndBlankSessionId() throws Exception {
        String tenantA = UUID.randomUUID().toString();
        String tenantB = UUID.randomUUID().toString();
        String sessionId = createPrivateSession(tenantA, "owner-a");

        mvc.perform(post("/api/agent/web-shell/v1/session-turn-timeline/query")
                        .principal(actor(tenantB, "owner-a"))
                        .header(TENANT_HEADER, tenantB)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + sessionId + "\"}"))
                .andExpect(status().isNotFound());

        mvc.perform(get("/v1/agents/sessions/{sessionId}/turn-timeline", sessionId)
                        .principal(actor(tenantA, "other-actor"))
                        .header(TENANT_HEADER, tenantA))
                .andExpect(status().isNotFound());

        mvc.perform(post("/api/agent/web-shell/v1/session-turn-timeline/query")
                        .principal(actor(tenantA, "owner-a"))
                        .header(TENANT_HEADER, tenantA)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"   \"}"))
                .andExpect(status().isBadRequest());
    }

    private String createPrivateSession(String tenant, String actorId) throws Exception {
        String body = mvc.perform(post("/v1/agents/sessions")
                        .principal(actor(tenant, actorId))
                        .header(TENANT_HEADER, tenant)
                        .header("Idempotency-Key", UUID.randomUUID().toString())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"agent_id\":\"qwen-code\",\"input\":[]}"))
                .andExpect(status().isAccepted())
                .andReturn().getResponse().getContentAsString();
        return objectMapper.readTree(body).get("id").asText();
    }

    private void insertTurn(
            String tenant,
            String sessionId,
            String turnId,
            String status,
            long createdAt,
            Long completedAt) {
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id,"
                        + " turn_id, prompt_id, input_json, payload_digest,"
                        + " status, dispatch_owner, dispatch_lease_until,"
                        + " error_code, gmt_create, gmt_modified, completed_at)"
                        + " VALUES (?, ?, ?, ?, '[]', 'digest', ?,"
                        + " 'turn-timeline-test', ?, NULL, ?, ?, ?)",
                tenant, sessionId, turnId, UUID.randomUUID().toString(),
                status, NEVER, createdAt, createdAt, completedAt);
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
