package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.model.DirectModelSelection;
import com.alibaba.qwen.code.managedagent.model.ReasoningDeclaration;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import jakarta.servlet.Filter;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.core.Ordered;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.security.Principal;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

/**
 * End-to-end process verification for dynamic host model catalog publication,
 * actor authorization, unlisted model execution, direct selection by the embedding
 * host, context-attribution isolation, and pre-send auto-compaction across 128K -> 32K switches (resident and after
 * Hosted Harness reattachment).
 */
class HostedDynamicModelCatalogProcessIT {
    private static final String TOKEN = "hosted-dynamic-catalog-fixture";
    private static final String DIGEST = "sha256:" + "e".repeat(64);
    private static final String ACTOR = "catalog-actor";
    private static final String WORKSPACE_ID = "catalog-ws-0";
    private static final String COMPACTION_DIRECTIVE = "produce the <state_snapshot> XML";
    private static final String COMPACTION_SUMMARY =
            "<analysis>Summarizing conversation history.</analysis>\n"
                    + "<state_snapshot>\n"
                    + "<overall_goal>Verify dynamic model catalog context compaction</overall_goal>\n"
                    + "<key_knowledge>Earlier context compacted cleanly.</key_knowledge>\n"
                    + "</state_snapshot>";

    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newHttpClient();
    private final String tenant = UUID.randomUUID().toString();
    private final List<JsonNode> modelRequests = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    @TempDir private Path temporary;
    private ServletWebServerApplicationContext spring;
    private HttpServer model;
    private Process harness;
    private int port;
    private Path harnessLog;
    private Path decoy;
    private Path cli;
    private String node;
    private String modelUrl;

    @AfterEach
    void tearDown() throws Exception {
        try {
            stopHarness();
        } finally {
            try {
                if (spring != null) {
                    spring.close();
                }
            } finally {
                if (model != null) {
                    model.stop(0);
                }
            }
        }
    }

    @Test
    @Timeout(180)
    void dynamicCatalogSwitchingContextSyncAndAutoCompactionWorkResidentAndAcrossReattach() throws Exception {
        boot();

        // Scenario 1: Publish model-a-128k dynamically (static model-catalog is empty) and create a Session.
        JsonNode catV1 = putCatalog(null, List.of(Map.of(
                "modelId", "model-a-128k",
                "label", "Model A (128K)",
                "contextWindowSize", 128_000,
                "reasoningEfforts", List.of("low", "high"))));
        assertThat(catV1.path("revision").asLong()).isEqualTo(1L);

        String session1 = request("POST", "/api/agent/web-shell/v1/sessions/create", Map.of(
                "agentId", "qwen-code",
                "workspace", Map.of("workspaceId", WORKSPACE_ID, "cwdRelative", "child"),
                "modelId", "model-a-128k",
                "idempotencyKey", "s1-create"), null, 202).path("sessionId").asText();

        // Publish unlisted model-b-32k (authorized for ACTOR) and model-restricted (authorized only for other-actor)
        // at runtime WITHOUT restarting Server or Harness or editing Harness settings.json.
        JsonNode catV2 = putCatalog(1L, List.of(
                Map.of("modelId", "model-a-128k", "label", "Model A (128K)",
                        "contextWindowSize", 128_000, "reasoningEfforts", List.of("low", "high")),
                Map.of("modelId", "model-b-32k", "label", "Model B (32K)",
                        "contextWindowSize", 32_768, "reasoningEfforts", List.of("low", "medium"),
                        "allowedActorIds", List.of(ACTOR)),
                Map.of("modelId", "model-declared-32k", "label", "Declared Model (32K)",
                        "contextWindowSize", 32_768, "reasoning", Map.of("profile", "openai-effort",
                                "efforts", List.of("low", "high"), "defaultEffort", "low")),
                Map.of("modelId", "model-restricted", "label", "Restricted Model",
                        "contextWindowSize", 65_536, "allowedActorIds", List.of("other-actor"))));
        assertThat(catV2.path("revision").asLong()).isEqualTo(2L);

        JsonNode options = request("POST", "/api/agent/web-shell/v1/session-options/query",
                Map.of("agentId", "qwen-code"), null, 200);
        assertThat(options.path("modelSelectionSupported").asBoolean()).isTrue();
        assertThat(options.path("models")).extracting(node -> node.path("modelId").asText())
                .containsExactly("model-a-128k", "model-b-32k", "model-declared-32k");

        JsonNode sessionModels = request("POST", "/api/agent/web-shell/v1/session-models/query",
                Map.of("sessionId", session1), null, 200);
        assertThat(sessionModels.path("models")).extracting(node -> node.path("modelId").asText())
                .containsExactly("model-a-128k", "model-b-32k", "model-declared-32k");
        assertThat(sessionModels.at("/models/1/contextWindowSize").asLong()).isEqualTo(32_768L);

        // Unauthorized model selection is explicitly rejected with 400 unsupported_model.
        JsonNode denied = request("POST", "/api/agent/web-shell/v1/session-models/change", Map.of(
                "sessionId", session1,
                "modelId", "model-restricted",
                "expectedRevision", 1,
                "idempotencyKey", "s1-denied"), null, 400);
        assertThat(denied.at("/error/code").asText()).isEqualTo("unsupported_model");

        // Scenario 2: Turn on A -> switch to B -> inspect stale/null views -> Turn on B -> switch back to A.
        String s1Turn1 = submitTurn(session1, "s1-t1", "MARKER_S1_A1");
        awaitTurnCompleted(session1, s1Turn1);
        assertThat(requestForMarker("MARKER_S1_A1").path("model").asText()).isEqualTo("model-a-128k");

        JsonNode afterA1 = getSessionSummary(session1);
        assertThat(afterA1.at("/modelSelection/modelId").asText()).isEqualTo("model-a-128k");
        assertThat(afterA1.at("/modelContext/modelId").asText()).isEqualTo("model-a-128k");
        assertThat(afterA1.at("/modelContext/contextWindowSize").asLong()).isEqualTo(128_000L);
        assertThat(afterA1.at("/modelContext/inputTokens").asLong()).isGreaterThan(0L);

        JsonNode usageAfterA1 = getContextUsage(session1);
        assertThat(usageAfterA1.path("stale").asBoolean()).isFalse();
        assertThat(usageAfterA1.at("/context/model").asText()).isEqualTo("model-a-128k");
        assertThat(usageAfterA1.at("/context/contextWindowSize").asLong()).isEqualTo(128_000L);

        // Switch to unlisted model-b-32k (with medium reasoning effort) BEFORE running a Turn.
        JsonNode switchedToB = request("POST", "/api/agent/web-shell/v1/session-models/change", Map.of(
                "sessionId", session1,
                "modelId", "model-b-32k",
                "reasoningEffort", "medium",
                "expectedRevision", 1,
                "idempotencyKey", "s1-to-b"), null, 200);
        assertThat(switchedToB.at("/modelSelection/modelId").asText()).isEqualTo("model-b-32k");
        assertThat(switchedToB.at("/modelSelection/revision").asLong()).isEqualTo(2L);

        // Immediately after switching (before B completes a request):
        // sessions/get.modelContext is omitted/null (never relabeling A's usage as B's),
        // and session-context-usage/query marks A's reading stale:true while keeping model == model-a-128k.
        JsonNode beforeBTurn = getSessionSummary(session1);
        assertThat(beforeBTurn.at("/modelSelection/modelId").asText()).isEqualTo("model-b-32k");
        assertThat(beforeBTurn.path("modelContext").isMissingNode() || beforeBTurn.path("modelContext").isNull())
                .isTrue();

        JsonNode usageBeforeBTurn = getContextUsage(session1);
        assertThat(usageBeforeBTurn.path("stale").asBoolean()).isTrue();
        assertThat(usageBeforeBTurn.at("/context/model").asText()).isEqualTo("model-a-128k");
        assertThat(usageBeforeBTurn.at("/context/contextWindowSize").asLong()).isEqualTo(128_000L);

        // Run a Turn on unlisted model-b-32k: verify outbound HTTP model + reasoning effort and synchronized 32K context views.
        String s1Turn2 = submitTurn(session1, "s1-t2", "MARKER_S1_B1");
        awaitTurnCompleted(session1, s1Turn2);
        JsonNode reqB1 = requestForMarker("MARKER_S1_B1");
        assertThat(reqB1.path("model").asText()).isEqualTo("model-b-32k");
        assertThat(reqB1.at("/reasoning/effort").asText()).isEqualTo("medium");

        JsonNode afterB1 = getSessionSummary(session1);
        assertThat(afterB1.at("/modelContext/modelId").asText()).isEqualTo("model-b-32k");
        assertThat(afterB1.at("/modelContext/contextWindowSize").asLong()).isEqualTo(32_768L);

        JsonNode usageAfterB1 = getContextUsage(session1);
        assertThat(usageAfterB1.path("stale").asBoolean()).isFalse();
        assertThat(usageAfterB1.at("/context/model").asText()).isEqualTo("model-b-32k");
        assertThat(usageAfterB1.at("/context/contextWindowSize").asLong()).isEqualTo(32_768L);

        // Switch back to model-a-128k (clearing reasoningEffort) and verify both views return to 128K.
        request("POST", "/api/agent/web-shell/v1/session-models/change", Map.of(
                "sessionId", session1,
                "modelId", "model-a-128k",
                "expectedRevision", 2,
                "idempotencyKey", "s1-back-to-a"), null, 200);
        String s1Turn3 = submitTurn(session1, "s1-t3", "MARKER_S1_A2");
        awaitTurnCompleted(session1, s1Turn3);
        JsonNode reqA2 = requestForMarker("MARKER_S1_A2");
        assertThat(reqA2.path("model").asText()).isEqualTo("model-a-128k");
        assertThat(reqA2.has("reasoning")).isFalse();
        assertThat(reqA2.has("reasoning_effort")).isFalse();
        assertThat(getSessionSummary(session1).at("/modelContext/contextWindowSize").asLong()).isEqualTo(128_000L);
        assertThat(getContextUsage(session1).at("/context/contextWindowSize").asLong()).isEqualTo(128_000L);

        // Scenario 3a (Resident Session): ~40K token history (below 128K threshold, above 32K threshold).
        int beforeExtraOnA = compactionRequestCount();
        String residentSession = buildFortyThousandTokenSession("res");
        String stayOnATurn = submitTurn(residentSession, "res-stay-a", "MARKER_RES_STAY_A");
        awaitTurnCompleted(residentSession, stayOnATurn);
        assertThat(compactionRequestCount()).as("128K model must not auto-compact ~40K history")
                .isEqualTo(beforeExtraOnA);

        request("POST", "/api/agent/web-shell/v1/session-models/change", Map.of(
                "sessionId", residentSession,
                "modelId", "model-b-32k",
                "expectedRevision", 1,
                "idempotencyKey", "res-to-b"), null, 200);
        int beforeResidentB = compactionRequestCount();
        String residentBTurn = submitTurn(residentSession, "res-run-b", "MARKER_RES_COMPACT_B");
        awaitTurnCompleted(residentSession, residentBTurn);
        assertThat(compactionRequestCount()).as("32K model must pre-send auto-compact ~40K history in resident Session")
                .isGreaterThan(beforeResidentB);
        assertThat(lastCompactionRequest().path("model").asText()).isEqualTo("model-b-32k");
        JsonNode residentBReq = requestForMarker("MARKER_RES_COMPACT_B");
        assertThat(residentBReq.path("model").asText()).isEqualTo("model-b-32k");
        assertThat(residentBReq.path("messages").toString()).contains("<state_snapshot>");

        // Scenario 3b (After Hosted Harness reattachment): ~40K token history switched to 32K with thinking off,
        // then Harness restarted.
        String reattachSession = buildFortyThousandTokenSession("reattach");
        request("POST", "/api/agent/web-shell/v1/session-models/change", Map.of(
                "sessionId", reattachSession,
                "modelId", "model-declared-32k",
                "reasoningEffort", "none",
                "expectedRevision", 1,
                "idempotencyKey", "reattach-to-b"), null, 200);

        stopHarness();
        startHarness("hosted-catalog-harness-restarted");

        int beforeReattachB = compactionRequestCount();
        String reattachBTurn = submitTurn(reattachSession, "reattach-run-b", "MARKER_REATTACH_COMPACT_B");
        awaitTurnCompleted(reattachSession, reattachBTurn);
        assertThat(compactionRequestCount()).as("32K model must pre-send auto-compact ~40K history after Harness reattachment")
                .isGreaterThan(beforeReattachB);
        assertThat(lastCompactionRequest().path("model").asText()).isEqualTo("model-declared-32k");
        assertThat(lastCompactionRequest().path("reasoning_effort").asText()).isEqualTo("none");
        JsonNode reattachBReq = requestForMarker("MARKER_REATTACH_COMPACT_B");
        assertThat(reattachBReq.path("model").asText()).isEqualTo("model-declared-32k");
        assertThat(reattachBReq.path("reasoning_effort").asText()).isEqualTo("none");
        assertThat(reattachBReq.path("messages").toString()).contains("<state_snapshot>");
        assertThat(getSessionSummary(reattachSession).at("/modelContext/contextWindowSize").asLong())
                .isEqualTo(32_768L);

        // Without an effort, a declared model thinks with its default tier.
        request("POST", "/api/agent/web-shell/v1/session-models/change", Map.of(
                "sessionId", reattachSession,
                "modelId", "model-declared-32k",
                "expectedRevision", 2,
                "idempotencyKey", "reattach-default"), null, 200);
        awaitTurnCompleted(reattachSession,
                submitTurn(reattachSession, "reattach-default-run", "MARKER_DECLARED_DEFAULT"));
        assertThat(requestForMarker("MARKER_DECLARED_DEFAULT").path("reasoning_effort").asText()).isEqualTo("low");

        // Scenario 1b: Removing model-declared-32k from the catalog blocks new Turns on reattachSession with 409 model_unavailable.
        putCatalog(2L, List.of(Map.of(
                "modelId", "model-a-128k",
                "label", "Model A (128K)",
                "contextWindowSize", 128_000)));
        JsonNode unavailable = request("POST", "/v1/agents/sessions/" + reattachSession + "/events", Map.of(
                "type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", "after-removal"))),
                "reattach-revoked", 409);
        assertThat(unavailable.at("/error/code").asText()).isEqualTo("model_unavailable");

        // Scenario 1c: the embedding host selects models that no catalog lists, on a change and at creation.
        var agents = spring.getBean(ManagedAgentService.class);
        var reasoning = new ReasoningDeclaration("openai-effort", List.of("low", "high"), "low", null);
        agents.changeSessionModel(tenant, ACTOR, reattachSession, "reattach-direct-off",
                new DirectModelSelection("model-b-32k", 32_768L, ReasoningDeclaration.OFF, reasoning), 3);
        String offTurn = submitTurn(reattachSession, "reattach-direct-off-run", "MARKER_DIRECT_OFF");
        awaitTurnCompleted(reattachSession, offTurn);
        assertThat(requestForMarker("MARKER_DIRECT_OFF").path("model").asText()).isEqualTo("model-b-32k");
        assertThat(requestForMarker("MARKER_DIRECT_OFF").path("reasoning_effort").asText()).isEqualTo("none");
        agents.changeSessionModel(tenant, ACTOR, reattachSession, "reattach-direct-high",
                new DirectModelSelection("model-b-32k", 32_768L, "high", reasoning), 4);
        String highTurn = submitTurn(reattachSession, "reattach-direct-high-run", "MARKER_DIRECT_HIGH");
        awaitTurnCompleted(reattachSession, highTurn);
        assertThat(requestForMarker("MARKER_DIRECT_HIGH").path("reasoning_effort").asText()).isEqualTo("high");
        String directSession = agents.createWorkspaceSession(tenant, ACTOR, "direct-create", "qwen-code", null,
                null, null, List.of(), new WorkspaceSelection(WORKSPACE_ID, "child"), null, null, null, null, null,
                null, null, null, null, null, null, null, null, null, null,
                new DirectModelSelection("model-c-unlisted", 65_536L, null, null)).sessionId();
        String createdTurn = submitTurn(directSession, "direct-run", "MARKER_DIRECT_CREATE");
        awaitTurnCompleted(directSession, createdTurn);
        assertThat(requestForMarker("MARKER_DIRECT_CREATE").path("model").asText()).isEqualTo("model-c-unlisted");
        assertThat(getSessionSummary(directSession).at("/modelContext/contextWindowSize").asLong()).isEqualTo(65_536L);
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(180)
    void turnsThatTheHarnessStartsRunOnTheSelectedModel() throws Exception {
        boot();
        Map<String, Object> modelA = Map.of("modelId", "model-a-128k", "label", "Model A (128K)",
                "contextWindowSize", 128_000);
        putCatalog(null, List.of(modelA, Map.of("modelId", "model-declared-32k", "label", "Declared Model (32K)",
                "contextWindowSize", 32_768, "reasoning", Map.of("profile", "openai-effort",
                        "efforts", List.of("low", "high"), "defaultEffort", "low"))));
        String session = request("POST", "/api/agent/web-shell/v1/sessions/create", Map.of(
                "agentId", "qwen-code",
                "workspace", Map.of("workspaceId", WORKSPACE_ID, "cwdRelative", "child"),
                "modelId", "model-declared-32k",
                "reasoningEffort", "none",
                "idempotencyKey", "wake-create"), null, 202).path("sessionId").asText();
        String automation = request("POST", "/v1/agent-automations", Map.of(
                "session_id", session, "goal", "report", "cron", "0 0 29 2 *", "timezone", "UTC",
                "prompt", "MARKER_WAKE"), "wake-automation", 202).path("id").asText();

        assertThat(runAutomation(automation, "wake-1")).isEqualTo("completed");
        assertThat(modelRequests).hasSize(1);
        assertThat(requestForMarker("MARKER_WAKE").path("model").asText()).isEqualTo("model-declared-32k");
        assertThat(requestForMarker("MARKER_WAKE").path("reasoning_effort").asText()).isEqualTo("none");
        assertThat(getSessionSummary(session).at("/modelContext/modelId").asText()).isEqualTo("model-declared-32k");
        assertThat(getSessionSummary(session).at("/modelContext/contextWindowSize").asLong()).isEqualTo(32_768L);

        // Without the model the run fails and sends nothing, and the Session stays usable.
        putCatalog(1L, List.of(modelA));
        assertThat(runAutomation(automation, "wake-2")).isEqualTo("failed");
        assertThat(modelRequests).hasSize(1);
        spring.getBean(ManagedAgentService.class).changeSessionModel(tenant, ACTOR, session, "wake-direct",
                new DirectModelSelection("model-c-unlisted", 65_536L, null, null), 1);
        assertThat(runAutomation(automation, "wake-3")).isEqualTo("completed");
        assertThat(requestForMarker("MARKER_WAKE").path("model").asText()).isEqualTo("model-c-unlisted");
        awaitTurnCompleted(session, submitTurn(session, "after-wake", "MARKER_AFTER_WAKE"));
        assertThat(modelFailure.get()).isNull();
    }

    /** Runs the automation now and returns how the run ended. */
    private String runAutomation(String automation, String key) throws Exception {
        String run = request("POST", "/v1/agent-automations/" + automation + "/runs", null, key, 202)
                .path("id").asText();
        var state = new AtomicReference<String>();
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            for (JsonNode item : request("GET", "/v1/agent-automations/" + automation + "/runs", null, null, 200)
                    .path("data")) {
                if (item.path("id").asText().equals(run)) {
                    state.set(item.path("state").asText());
                }
            }
            assertThat(state.get()).isIn("completed", "failed");
        });
        return state.get();
    }

    private String buildFortyThousandTokenSession(String prefix) throws Exception {
        String sessionId = request("POST", "/api/agent/web-shell/v1/sessions/create", Map.of(
                "agentId", "qwen-code",
                "workspace", Map.of("workspaceId", WORKSPACE_ID, "cwdRelative", "child"),
                "modelId", "model-a-128k",
                "idempotencyKey", prefix + "-create"), null, 202).path("sessionId").asText();
        // 4 turns x ~40,000 ASCII chars (~10K estimated tokens each) => ~40K tokens total.
        String chunk = "ContextPayloadSegment0123456789ABCDEF ".repeat(1_050);
        for (int i = 1; i <= 4; i++) {
            String turnId = submitTurn(sessionId, prefix + "-seed-" + i,
                    "SEED_" + prefix + "_" + i + " " + chunk);
            awaitTurnCompleted(sessionId, turnId);
        }
        return sessionId;
    }

    private int compactionRequestCount() {
        return (int) modelRequests.stream()
                .filter(body -> body.path("messages").toString().contains(COMPACTION_DIRECTIVE))
                .count();
    }

    private JsonNode lastCompactionRequest() {
        return modelRequests.stream()
                .filter(body -> body.path("messages").toString().contains(COMPACTION_DIRECTIVE))
                .reduce((first, second) -> second)
                .orElseThrow(() -> new AssertionError("No compaction request captured"));
    }

    private JsonNode putCatalog(Long expectedRevision, List<Map<String, Object>> models) throws Exception {
        Map<String, Object> body = expectedRevision == null
                ? Map.of("models", models)
                : Map.of("expectedRevision", expectedRevision, "models", models);
        HttpRequest req = HttpRequest.newBuilder(
                URI.create("http://127.0.0.1:" + port + "/internal/managed-model-catalog/v1/catalog"))
                .timeout(Duration.ofSeconds(30))
                .header("X-Qwen-Tenant-Id", tenant)
                .header("Authorization", "Bearer " + TOKEN)
                .header("Content-Type", "application/json")
                .PUT(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)))
                .build();
        HttpResponse<String> response = http.send(req, HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as("PUT catalog -> %s", response.body()).isEqualTo(200);
        return json.readTree(response.body());
    }

    private JsonNode getSessionSummary(String sessionId) throws Exception {
        return request("POST", "/api/agent/web-shell/v1/sessions/get",
                Map.of("sessionId", sessionId), null, 200);
    }

    private JsonNode getContextUsage(String sessionId) throws Exception {
        return request("POST", "/api/agent/web-shell/v1/session-context-usage/query",
                Map.of("sessionId", sessionId), null, 200);
    }

    private String submitTurn(String sessionId, String key, String marker) throws Exception {
        return request("POST", "/v1/agents/sessions/" + sessionId + "/events", Map.of(
                "type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", marker))), key, 202)
                .path("turn_id").asText();
    }

    private void awaitTurnCompleted(String sessionId, String turnId) {
        JdbcTemplate jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
        await().atMost(Duration.ofSeconds(60))
                .failFast(() -> "FAILED".equals(HostedGateTestSupport.turnStatus(jdbc, tenant, sessionId, turnId)))
                .untilAsserted(() -> {
                    assertThat(modelFailure.get()).isNull();
                    assertThat(HostedGateTestSupport.turnStatus(jdbc, tenant, sessionId, turnId))
                            .isEqualTo("COMPLETED");
                });
    }

    private JsonNode requestForMarker(String marker) {
        return modelRequests.stream()
                .filter(body -> !body.path("messages").toString().contains(COMPACTION_DIRECTIVE)
                        && body.path("messages").toString().contains(marker))
                .reduce((first, second) -> second)
                .orElseThrow(() -> new AssertionError("No model request captured for marker " + marker));
    }

    private void boot() throws Exception {
        cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath().normalize();
        assertThat(cli).as("Build and bundle dist/cli.js first").isRegularFile();
        node = resolveNode(System.getProperty("node.executable", System.getProperty("qwen.node", "node")));
        temporary = temporary.toRealPath();
        decoy = Files.createDirectory(temporary.resolve("harness-decoy"));
        Path brokerDirectory = Files.createDirectory(temporary.resolve("broker"));
        Path workspaceRoot = Files.createDirectory(temporary.resolve("workspace"));
        Files.createDirectory(workspaceRoot.resolve("child"));
        Files.setLastModifiedTime(workspaceRoot, FileTime.fromMillis(1));

        try (var springSocket = new ServerSocket(reservePort(), 1, InetAddress.getByName("127.0.0.1"))) {
            port = springSocket.getLocalPort();
        }
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        model.createContext("/v1/chat/completions", this::respondToModel);
        model.start();
        modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() + "/v1";

        String databaseUrl = "jdbc:h2:mem:" + tenant + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE";
        List<String> args = new ArrayList<>(List.of(
                "--server.address=127.0.0.1",
                "--server.port=" + port,
                "--spring.datasource.url=" + databaseUrl,
                "--spring.datasource.driver-class-name=org.h2.Driver",
                "--spring.datasource.username=sa",
                "--spring.datasource.password=",
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.binding-key=" + HostedGateTestSupport.PULL_BINDING_KEY,
                "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:" + port,
                "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.workspace-files-enabled=true",
                "--qwen.managed-agent.harness.approval-mode=default",
                "--qwen.managed-agent.harness.token=" + TOKEN,
                "--qwen.managed-agent.harness.capability-digest=" + DIGEST,
                "--qwen.managed-agent.events.poll-interval=25ms",
                "--qwen.managed-agent.automation.enabled=true",
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=" + TOKEN,
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.durable-local-process=false",
                "--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled=false",
                "--qwen.managed-agent.runtime-broker.workspace-cwd=" + decoy,
                "--qwen.managed-agent.runtime-broker.state-directory=" + brokerDirectory,
                "--qwen.managed-agent.runtime-broker.credential-key-id=catalog-fixture",
                "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                "--qwen.managed-agent.runtime-broker.worker-entry=" + cli,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=" + tenant,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage-0",
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root=" + workspaceRoot));
        spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .initializers(context -> context.getBeanFactory().registerSingleton("catalogAuth", authentication()))
                .run(args.toArray(String[]::new));
        JdbcTemplate jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
        WorkspaceTestStorage.register(jdbc, tenant, "storage-0");
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, ?, 1, 'storage-0',"
                        + " 'Catalog Workspace', ?, ?, 'ACTIVE')",
                tenant, WORKSPACE_ID, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OPERATOR')",
                tenant, WORKSPACE_ID, ACTOR.getBytes(StandardCharsets.UTF_8));
        startHarness("hosted-catalog-harness-1");
    }

    private void startHarness(String instanceId) throws Exception {
        Path home = Files.createDirectories(temporary.resolve("home-" + instanceId));
        Path config = Files.createDirectories(home.resolve(".qwen"));
        Path healthFile = temporary.resolve("runtime-" + instanceId).resolve("hosted-harness-health.json");
        // Intentionally register ONLY model-a-128k in settings.json: model-b-32k is published dynamically at runtime.
        Map<String, Object> settings = Map.of(
                "security", Map.of("auth", Map.of("selectedType", "openai")),
                "model", Map.of("name", "model-a-128k"),
                "telemetry", Map.of("enabled", false),
                "modelProviders", Map.of("openai", List.of(
                        Map.of("id", "model-a-128k", "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl))));
        Files.writeString(config.resolve("settings.json"), json.writeValueAsString(settings));
        harnessLog = temporary.resolve("harness-" + instanceId + ".log");
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(),
                "serve", "--profile", "hosted-harness", "--http-bridge",
                "--require-auth", "--no-web", "--workspace", decoy.toString(),
                "--managed-runtime-broker-url", "http://127.0.0.1:" + port,
                "--managed-runtime-broker-token", TOKEN)
                .directory(decoy.toFile()).redirectErrorStream(true)
                .redirectOutput(ProcessBuilder.Redirect.appendTo(harnessLog.toFile()));
        Map<String, String> environment = builder.environment();
        environment.clear();
        for (String name : List.of("PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT")) {
            if (System.getenv(name) != null) {
                environment.put(name, System.getenv(name));
            }
        }
        environment.putAll(Map.of(
                "HOME", home.toString(),
                "USERPROFILE", home.toString(),
                "QWEN_HOME", config.toString(),
                "QWEN_RUNTIME_DIR", temporary.resolve("runtime-" + instanceId).toString(),
                "QWEN_HOSTED_HARNESS_HEALTH_FILE", healthFile.toString(),
                "OPENAI_API_KEY", "fake-local-key",
                "OPENAI_BASE_URL", modelUrl,
                "QWEN_SERVER_TOKEN", TOKEN,
                "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", DIGEST,
                "QWEN_CODE_MODELS_DEV_REFRESH", "off"));
        environment.put("QWEN_HOSTED_HARNESS_INSTANCE_ID", instanceId);
        environment.put("QWEN_MANAGED_HARNESS_WORK_URL", "http://127.0.0.1:" + port);
        environment.put("TMPDIR", temporary.toString());
        environment.put("TMP", temporary.toString());
        environment.put("TEMP", temporary.toString());
        for (String name : List.of("QWEN_CODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_DEFAULTS_PATH",
                "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
            environment.put(name, temporary.resolve(name + ".json").toString());
        }
        harness = builder.start();
        HostedGateTestSupport.awaitHarnessHealth(harness, healthFile, harnessLog);
        HostedGateTestSupport.awaitHarnessContract(spring);
    }

    private void stopHarness() throws Exception {
        if (harness != null) {
            harness.descendants().forEach(ProcessHandle::destroyForcibly);
            harness.destroy();
            if (!harness.waitFor(5, TimeUnit.SECONDS)) {
                harness.destroyForcibly();
                harness.waitFor(5, TimeUnit.SECONDS);
            }
            harness = null;
        }
    }

    private void respondToModel(HttpExchange exchange) throws IOException {
        try {
            JsonNode body = json.readTree(exchange.getRequestBody());
            modelRequests.add(body);
            String messagesText = body.path("messages").toString();
            boolean isCompaction = messagesText.contains(COMPACTION_DIRECTIVE);
            String reply = isCompaction ? COMPACTION_SUMMARY : "OK";
            String requestedModel = body.path("model").asText("model-a-128k");
            int promptTokens = Math.max(64, messagesText.length() / 4);
            int completionTokens = Math.max(16, reply.length() / 4);
            boolean stream = body.path("stream").asBoolean(false);
            if (!stream) {
                var completion = json.createObjectNode()
                        .put("id", "cat-cmpl")
                        .put("object", "chat.completion")
                        .put("created", 0)
                        .put("model", requestedModel);
                var choice = completion.putArray("choices").addObject().put("index", 0);
                choice.putObject("message").put("role", "assistant").put("content", reply);
                choice.put("finish_reason", "stop");
                completion.putObject("usage")
                        .put("prompt_tokens", promptTokens)
                        .put("completion_tokens", completionTokens)
                        .put("total_tokens", promptTokens + completionTokens);
                byte[] bytes = json.writeValueAsBytes(completion);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, bytes.length);
                exchange.getResponseBody().write(bytes);
                return;
            }
            var firstChunk = json.createObjectNode()
                    .put("id", "cat-chunk")
                    .put("object", "chat.completion.chunk")
                    .put("created", 0)
                    .put("model", requestedModel);
            var firstChoice = firstChunk.putArray("choices").addObject().put("index", 0);
            firstChoice.putObject("delta").put("role", "assistant").put("content", reply);
            firstChoice.putNull("finish_reason");

            var stopChunk = json.createObjectNode()
                    .put("id", "cat-chunk")
                    .put("object", "chat.completion.chunk")
                    .put("created", 0)
                    .put("model", requestedModel);
            var stopChoice = stopChunk.putArray("choices").addObject().put("index", 0);
            stopChoice.putObject("delta");
            stopChoice.put("finish_reason", "stop");
            stopChunk.putObject("usage")
                    .put("prompt_tokens", promptTokens)
                    .put("completion_tokens", completionTokens)
                    .put("total_tokens", promptTokens + completionTokens);

            byte[] response = ("data: " + json.writeValueAsString(firstChunk) + "\n\n"
                    + "data: " + json.writeValueAsString(stopChunk) + "\n\n"
                    + "data: [DONE]\n\n").getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
        } finally {
            exchange.close();
        }
    }

    private JsonNode request(String method, String path, Object body, String idempotencyKey, int expected)
            throws Exception {
        var builder = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
                .timeout(Duration.ofSeconds(30))
                .header("X-Qwen-Tenant-Id", tenant)
                .header("X-Catalog-Actor", ACTOR);
        if (idempotencyKey != null) {
            builder.header("Idempotency-Key", idempotencyKey);
        }
        if (body != null) {
            builder.header("Content-Type", "application/json")
                    .method(method, HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)));
        } else {
            builder.method(method, HttpRequest.BodyPublishers.noBody());
        }
        HttpResponse<String> response = http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as("%s %s -> %s", method, path, response.body()).isEqualTo(expected);
        return json.readTree(response.body());
    }

    private static String resolveNode(String configured) {
        if (Path.of(configured).isAbsolute()) {
            return configured;
        }
        String path = System.getenv("PATH");
        if (path != null) {
            for (String dir : path.split(java.io.File.pathSeparator)) {
                Path candidate = Path.of(dir, configured);
                if (Files.isExecutable(candidate)) {
                    return candidate.toAbsolutePath().toString();
                }
            }
        }
        return configured;
    }

    private FilterRegistrationBean<Filter> authentication() {
        FilterRegistrationBean<Filter> filter = new FilterRegistrationBean<>((request, response, chain) ->
                chain.doFilter(new HttpServletRequestWrapper((HttpServletRequest) request) {
                    @Override
                    public Principal getUserPrincipal() {
                        String actor = getHeader("X-Catalog-Actor");
                        return actor == null ? null : new AuthenticatedTenantActor() {
                            @Override
                            public String tenantId() {
                                return tenant;
                            }

                            @Override
                            public String actorId() {
                                return actor;
                            }

                            @Override
                            public String getName() {
                                return actor;
                            }
                        };
                    }
                }, response));
        filter.setOrder(Ordered.HIGHEST_PRECEDENCE);
        filter.setAsyncSupported(true);
        filter.addUrlPatterns("/v1/agents/*", "/v1/agent-automations/*", "/api/agent/web-shell/v1/*");
        return filter;
    }
}
