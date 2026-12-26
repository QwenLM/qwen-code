package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.ManagedActionController;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellActionBatchRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellActionBatchTarget;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellPage;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.session.ManagedActionService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CancellationException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "server.address=127.0.0.1",
        "spring.datasource.url=jdbc:h2:mem:action-batch;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.auth.mode=signed",
        "qwen.managed-agent.auth.signing-key=" + ManagedActionBatchTest.KEY
})
class ManagedActionBatchTest {
    static final String KEY = "0123456789abcdef0123456789abcdef";
    private static final String QUERY = "/api/agent/web-shell/v1/actions/query";
    private static final String BATCH = QUERY + "-batch";
    private static final String TENANT = "batch-tenant";
    @LocalServerPort private int port;
    @Autowired private ObjectMapper json;
    @Autowired private JdbcManagedSessionStore journals;
    @Autowired @Qualifier("managedJdbcTemplate") private JdbcTemplate jdbc;
    @MockitoSpyBean private ManagedActionService actionService;
    private final HttpClient http = HttpClient.newHttpClient();

    @Test
    void matchesSinglePagesAndRechecksChildAccessOnContinuation() throws Exception {
        String root = create();
        String child = create();
        String other = create();
        jdbc.update("UPDATE ma_session SET public_child_agents_version=1 WHERE tenant_id=? AND session_id=?", TENANT, root);
        jdbc.update("UPDATE ma_session SET public_child_agents_version=1, parent_session_id=?, root_session_id=?,"
                + " parent_child_run_id='run-batch', child_depth=1 WHERE tenant_id=? AND session_id=?", root, root, TENANT, child);
        var expired = new ActionJournal(journals, TENANT, child, 100, 200);
        expired.change("requested", null);
        var question = new ActionJournal(journals, TENANT, root, 300, 9007199254740991L)
                .withQuestions(json.readTree("""
                        {"questions":[{"question":"Which targets?","header":"Targets","multiSelect":true,
                        "options":[{"label":"First","description":"One"},{"label":"Second","description":"Two"}]}]}
                        """));
        question.change("requested", null);
        var otherLog = new ActionJournal(journals, TENANT, other, 200, 9007199254740991L);
        new ActionJournal(otherLog, 200, 9007199254740991L).change("requested", null);
        new ActionJournal(otherLog, 150, 9007199254740991L).change("requested", null);
        var target = Map.of("sessionId", root, "includeChildren", true);
        var plain = Map.of("sessionId", other);
        var batch = Map.of("targets", List.of(target, plain), "limit", 1);
        var first = post(BATCH, batch, 200).path("results");
        assertThat(first.get(0).path("page")).isEqualTo(post(QUERY,
                Map.of("sessionId", root, "includeChildren", true, "limit", 1), 200));
        assertThat(first.at("/0/page/data/0/kind").asText()).isEqualTo("question");
        assertThat(first.at("/1/page")).isEqualTo(post(QUERY, Map.of("sessionId", other, "limit", 1), 200));
        assertThat(first.at("/1/page/hasMore").asBoolean()).isTrue();
        assertThat(first.at("/1/page/nextCursor").isTextual()).isTrue();
        String cursor = first.at("/0/page/nextCursor").asText();
        var next = Map.of("sessionId", root, "includeChildren", true, "cursor", cursor);
        var continuation = Map.of("targets", List.of(next, Map.of("sessionId", other, "cursor", cursor)));
        var second = post(BATCH, continuation, 200).path("results");
        assertThat(second.at("/0/page")).isEqualTo(post(QUERY, next, 200));
        assertThat(second.at("/0/page/data/0/sessionId").asText()).isEqualTo(child);
        assertThat(second.at("/0/page/data/0/expiresAt").asLong()).isEqualTo(200);
        assertThat(second.at("/1/error").asText()).isEqualTo("invalid_cursor");
        jdbc.update("UPDATE ma_session SET owner_only=TRUE, owner_actor_key='another' WHERE tenant_id=? AND session_id=?",
                TENANT, child);
        post(QUERY, next, 404);
        var denied = post(BATCH, batch, 200).path("results");
        assertThat(denied.get(0)).isEqualTo(json.valueToTree(Map.of("sessionId", root, "error", "session_not_found")));
        assertThat(denied.get(1)).isEqualTo(first.get(1));
        assertThat(post(BATCH, continuation, 200).at("/results/0")).isEqualTo(denied.get(0));
        assertThat(post(BATCH, Map.of("targets", List.of(Map.of("sessionId", root))), 200)
                .at("/results/0/page")).isEqualTo(post(QUERY, Map.of("sessionId", root), 200));
    }

    @Test
    void enforcesRequestBoundsAndHidesForeignSessions() throws Exception {
        String id = create();
        var target = Map.of("sessionId", id);
        var body = Map.of("targets", List.of(target));
        send(BATCH, body, null, 401);
        var hidden = send(BATCH, body, "different-tenant", 200);
        assertThat(hidden.at("/results/0")).isEqualTo(json.valueToTree(Map.of("sessionId", id, "error", "session_not_found")));
        post(BATCH, Map.of("targets", List.of()), 400);
        assertThat(post(BATCH, Map.of("targets", List.of(target, target)), 400)
                .at("/error/code").asText()).isEqualTo("invalid_request");
        for (Object invalid : List.of(0, 21, 20.9, "20")) {
            post(BATCH, Map.of("targets", List.of(target), "limit", invalid), 400);
        }
        post(BATCH, Map.of("targets", List.of(Map.of("sessionId", id, "includeChildren", 1))), 400);
        post(BATCH, Map.of("targets", List.of(target), "limit", 20), 200);
        assertThat(post(BATCH, Map.of("targets", List.of(Map.of("sessionId", id, "includeChildren", true))), 200)
                .at("/results/0")).isEqualTo(json.valueToTree(
                        Map.of("sessionId", id, "error", "unsupported_feature")));
        post(BATCH, Map.of("targets", List.of(Map.of("sessionId", id, "cursor", "a".repeat(513)))), 400);
        post(BATCH, Map.of("targets", List.of(Map.of("sessionId", id, "actorId", "owner"))), 400);
        post(BATCH, Map.of("targets", List.of(Map.of("sessionId", "not-a-uuid"))), 400);
        post(BATCH, Map.of("targets", List.of(Map.of("sessionId", ""))), 400);
        post(BATCH, Map.of("targets", Collections.singletonList(null)), 400);
        post(BATCH, Map.of("targets", List.of(target), "unknown", true), 400);
        var targets = new ArrayList<Map<String, String>>();
        for (int i = 0; i < 10; i++) {
            targets.add(Map.of("sessionId", UUID.randomUUID().toString()));
        }
        var missing = post(BATCH, Map.of("targets", targets), 200).path("results");
        assertThat(missing.size()).isEqualTo(10);
        assertThat(missing.at("/0/error")).isEqualTo(hidden.at("/results/0/error"));
        targets.add(target);
        post(BATCH, Map.of("targets", targets), 400);
    }

    @Test
    void rejectsMalformedStructureBeforeReading() throws Exception {
        String id = create();
        String missing = UUID.randomUUID().toString();
        clearInvocations(actionService);
        for (String cursor : List.of("false", "42", "true", "null")) {
            assertThat(postRaw(BATCH, "{\"targets\":[{\"sessionId\":\"%s\",\"cursor\":%s},{\"sessionId\":\"%s\"}]}"
                    .formatted(id, cursor, missing), 400).at("/error/code").asText()).isEqualTo("invalid_request");
        }
        for (String target : List.of(
                "{\"sessionId\":\"" + id + "\",\"includeChildren\":null}",
                "{\"sessionId\":\"" + id + "\",\"includeChildren\":\"false\"}")) {
            assertThat(postRaw(BATCH, "{\"targets\":[" + target + "]}", 400)
                    .at("/error/code").asText()).isEqualTo("invalid_request");
        }
        assertThat(postRaw(BATCH, "{\"targets\":[{\"sessionId\":\"%s\"}],\"limit\":null}".formatted(id), 400)
                .at("/error/code").asText()).isEqualTo("invalid_request");
        assertThat(postRaw(BATCH, "{\"targets\":[{\"sessionId\":\"%s\"}]}{}".formatted(id), 400)
                .at("/error/code").asText()).isEqualTo("invalid_request");
        for (String body : List.of(
                "{\"targets\":{}}",
                "{\"targets\":[{\"sessionId\":\"" + id + "\",\"cursor\":\"a\",\"cursor\":\"b\"}]}",
                "{\"targets\":[{\"sessionId\":\"" + id + "\"}],\"limit\":true}")) {
            assertThat(postRaw(BATCH, body, 400).at("/error/code").asText()).isEqualTo("invalid_request");
        }
        verify(actionService, never()).listWebShell(any(), any(), any(), any(), anyInt(), anyBoolean());
        assertThat(postRaw(BATCH, "{\"targets\":[{\"sessionId\":\"%s\",\"cursor\":\"not-a-cursor\"}]}"
                .formatted(id), 200).at("/results/0/error").asText()).isEqualTo("invalid_cursor");
    }

    @Test
    void limitsUtf8BytesAndPropagatesCancellationAndRequestFailures() throws Exception {
        var actions = mock(ManagedActionService.class);
        var controller = new ManagedActionController(actions, json);
        var tenant = new TenantContext(TENANT, "owner");
        String largeId = UUID.randomUUID().toString();
        String smallId = UUID.randomUUID().toString();
        String cancelId = UUID.randomUUID().toString();
        String deniedId = UUID.randomUUID().toString();
        String interruptingId = UUID.randomUUID().toString();
        var large = new WebShellPage<JsonNode>(List.of(json.createObjectNode().put("text", "界".repeat(90000))), null, false);
        var small = new WebShellPage<JsonNode>(List.of(json.createObjectNode().put("text", "ok")), "next", true);
        when(actions.listWebShell(TENANT, "owner", largeId, null, 20, false)).thenReturn(large);
        when(actions.listWebShell(TENANT, "owner", smallId, null, 20, false)).thenReturn(small);
        when(actions.listWebShell(TENANT, "owner", cancelId, null, 20, false)).thenThrow(new CancellationException());
        when(actions.listWebShell(TENANT, "owner", deniedId, null, 20, false))
                .thenThrow(new ManagedAgentException(403, "actor_scope_mismatch", "denied"));
        when(actions.listWebShell(TENANT, "owner", interruptingId, null, 20, false)).thenAnswer(invocation -> {
            Thread.currentThread().interrupt();
            return small;
        });
        var results = controller.queryBatch(tenant, batch(largeId, smallId)).get("results");
        assertThat(results).hasSize(2);
        assertThat(results.get(0)).containsOnlyKeys("sessionId", "error")
                .containsEntry("sessionId", largeId).containsEntry("error", "page_too_large");
        assertThat(results.get(1)).containsOnlyKeys("sessionId", "page")
                .containsEntry("sessionId", smallId).containsEntry("page", small);
        assertThatThrownBy(() -> controller.queryBatch(tenant, batch(cancelId)))
                .isInstanceOf(CancellationException.class);
        assertThatThrownBy(() -> controller.queryBatch(tenant, batch(deniedId)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(403);
                    assertThat(error.getCode()).isEqualTo("actor_scope_mismatch");
                });
        try {
            assertThatThrownBy(() -> controller.queryBatch(tenant, batch(interruptingId)))
                    .isInstanceOf(CancellationException.class);
        } finally {
            Thread.interrupted();
        }
        var interruptedActions = mock(ManagedActionService.class);
        var interruptedController = new ManagedActionController(interruptedActions, json);
        Thread.currentThread().interrupt();
        try {
            assertThatThrownBy(() -> interruptedController.queryBatch(tenant,
                    batch(UUID.randomUUID().toString()))).isInstanceOf(CancellationException.class);
        } finally {
            Thread.interrupted();
        }
        verifyNoInteractions(interruptedActions);
    }

    private static WebShellActionBatchRequest batch(String... sessionIds) {
        return new WebShellActionBatchRequest(Arrays.stream(sessionIds)
                .map(id -> new WebShellActionBatchTarget(id, null, false)).toList(), null);
    }

    private String create() throws Exception {
        return post("/v1/agents/sessions", Map.of("agent_id", "qwen-code", "input", List.of()), 202).get("id").asText();
    }

    private JsonNode post(String path, Object body, int status) throws Exception {
        return send(path, body, TENANT, status);
    }

    private JsonNode postRaw(String path, String body, int status) throws Exception {
        return send(path, body.getBytes(StandardCharsets.UTF_8), TENANT, status);
    }

    private JsonNode send(String path, Object body, String tenant, int status) throws Exception {
        return send(path, json.writeValueAsBytes(body), tenant, status);
    }

    private JsonNode send(String path, byte[] bytes, String tenant, int status) throws Exception {
        var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
                .timeout(Duration.ofSeconds(15)).header("Content-Type", "application/json")
                .header("X-Qwen-Tenant-Id", tenant == null ? TENANT : tenant)
                .POST(HttpRequest.BodyPublishers.ofByteArray(bytes));
        if (tenant != null) {
            String timestamp = Long.toString(System.currentTimeMillis() / 1000);
            String key = UUID.randomUUID().toString();
            request.header("X-Qwen-Actor-Id", "owner").header("Idempotency-Key", key)
                    .header("X-Qwen-Signature-Timestamp", timestamp)
                    .header("X-Qwen-Signature", BrokerSignatures.sign(KEY, "POST", path, null, tenant, "owner", timestamp, bytes, key));
        }
        var response = http.send(request.build(), HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as(response.body()).isEqualTo(status);
        return json.readTree(response.body());
    }
}
