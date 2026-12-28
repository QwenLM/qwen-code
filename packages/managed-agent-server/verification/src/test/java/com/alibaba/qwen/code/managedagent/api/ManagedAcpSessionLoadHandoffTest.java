package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.ManagedAgentServerApplication;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MessageHandoffPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.UnprojectedTail;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.notNull;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.reset;

@SpringBootTest(classes = ManagedAgentServerApplication.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
                "server.address=127.0.0.1",
                "spring.datasource.url=jdbc:h2:mem:managed-acp-handoff;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
                "spring.datasource.driver-class-name=org.h2.Driver",
                "spring.datasource.username=sa",
                "spring.datasource.password=",
                "qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id",
                "qwen.managed-agent.harness.enabled=false",
                "qwen.managed-agent.runtime-broker.enabled=false",
                "qwen.managed-agent.events.poll-interval=10ms",
                "qwen.managed-agent.events.materialize-interval=1h",
                "qwen.managed-agent.events.delta-materialize-delay=2s"
        })
class ManagedAcpSessionLoadHandoffTest {
    private static final String TENANT = "acp-handoff-tenant";
    private static final String ACTOR = "acp-handoff-actor";
    private static final String WORKSPACE_ID = "ws-handoff";
    private static final String OWNER = "owner-handoff";
    private static final String EPOCH = "epoch-handoff";

    private final HttpClient http = HttpClient.newHttpClient();

    @LocalServerPort
    private int port;
    @Autowired
    private ObjectMapper json;
    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;
    @Autowired
    @Qualifier("managedAgentTransactionManager")
    private PlatformTransactionManager transactionManager;
    @Autowired
    private ManagedAgentStore store;
    @MockitoSpyBean
    private ManagedAgentService sessions;

    private TransactionTemplate tx;

    @BeforeEach
    void setUp() {
        reset(sessions);
        tx = new TransactionTemplate(transactionManager);
        ensureWorkspace();
    }

    @Test
    void suffixComposabilityMatrixCoversStreamableAndBlockingCases() {
        assertThat(ManagedAcpController.isAcpSuffixComposable(
                page(10L, 10L, null, UnprojectedTail.EMPTY))).isTrue();
        assertThat(ManagedAcpController.isAcpSuffixComposable(
                page(10L, 12L, "t1", new UnprojectedTail(false,
                        Set.of("item.output_text.delta", "item.reasoning.delta"), Set.of("t1")))))
                .isTrue();
        assertThat(ManagedAcpController.isAcpSuffixComposable(
                page(10L, 12L, "t1", new UnprojectedTail(false,
                        Set.of("item.tool_call.updated", "session.metadata.updated"), Set.of("t1")))))
                .isTrue();
        assertThat(ManagedAcpController.isAcpSuffixComposable(
                page(10L, 12L, null, new UnprojectedTail(false,
                        Set.of("item.output_text.delta"), Set.of("t1")))))
                .isFalse();
        assertThat(ManagedAcpController.isAcpSuffixComposable(
                page(10L, 12L, "t1", new UnprojectedTail(true,
                        Set.of("item.output_text.delta"), Set.of("t1")))))
                .isFalse();
        for (String blocking : List.of("turn.accepted", "item.input.added",
                "user_shell.completed", "stream.reconciled")) {
            assertThat(ManagedAcpController.isAcpSuffixComposable(
                    page(10L, 11L, "t1", new UnprojectedTail(false, Set.of(blocking), Set.of("t1")))))
                    .as("blocking event %s", blocking)
                    .isFalse();
        }
        assertThat(ManagedAcpController.isAcpSuffixComposable(
                page(10L, 12L, "t2", new UnprojectedTail(false,
                        Set.of("item.output_text.delta"), Set.of("t1", "t2")))))
                .isFalse();
        assertThat(ManagedAcpController.isAcpSuffixComposable(
                page(10L, 11L, "t1", new UnprojectedTail(false,
                        Set.of("item.output_text.delta"), Set.of("")))))
                .isFalse();
    }

    @Test
    void sessionLoadStreamsImmediatelyDuringPacedDeltasAndResumesWithoutGapsOrDuplicates() throws Exception {
        String sessionId = seedMultiPageSessionWithActiveTurn("acp-paced", 28, "turn-live", "Hello");
        long sourceId = 1L;
        appendHarness(sessionId, "turn-live", List.of(
                delta(++sourceId, "item.output_text.delta", " world"),
                delta(++sourceId, "item.output_text.delta", ", streamed")));

        // Forward export stays 503 message_projection_pending while continuing deltas are paced.
        assertThatThrownBy(() -> sessions.listPublicItems(TENANT, ACTOR, sessionId, null, 0L, 50))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(503);
                    assertThat(e.getCode()).isEqualTo("message_projection_pending");
                });

        AtomicInteger handoffCalls = new AtomicInteger();
        doAnswer(invocation -> {
            handoffCalls.incrementAndGet();
            return invocation.callRealMethod();
        }).when(sessions).listPublicItemsForHandoff(eq(TENANT), eq(ACTOR), eq(sessionId),
                org.mockito.ArgumentMatchers.any(), anyInt());

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            post(connection, null, loadRequest(2, sessionId), 202);
            List<JsonNode> historyUpdates = new ArrayList<>();
            JsonNode loadReply;
            while (true) {
                JsonNode frame = next(control);
                if (frame.path("id").asInt(-1) == 2) {
                    loadReply = frame;
                    break;
                }
                historyUpdates.add(frame);
            }
            assertThat(handoffCalls.get()).isEqualTo(2);
            assertThat(loadReply.at("/result/_meta/qwen/activeTurn").asBoolean()).isTrue();
            // 28 historical turns * 2 (user + assistant) + active turn user + first assistant delta = 58 chunks.
            assertThat(historyUpdates).hasSize(58);
            assertThat(historyUpdates.getLast().at("/params/update/content/text").asText()).isEqualTo("Hello");

            // Commit one more delta and terminal event, then consume the ACP session stream.
            appendHarness(sessionId, "turn-live", List.of(
                    delta(++sourceId, "item.output_text.delta", "!"),
                    terminal(++sourceId, "turn.completed", "COMPLETED")));

            StringBuilder liveText = new StringBuilder();
            JsonNode settled;
            try (BufferedReader output = stream(connection, sessionId)) {
                while (true) {
                    JsonNode frame = next(output);
                    JsonNode update = frame.path("params").path("update");
                    if ("agent_message_chunk".equals(update.path("sessionUpdate").asText())) {
                        liveText.append(update.path("content").path("text").asText());
                    } else if ("notice".equals(update.path("sessionUpdate").asText())
                            && update.at("/_meta/qwen/adoptedTurnSettled").isObject()) {
                        settled = update.at("/_meta/qwen/adoptedTurnSettled");
                        break;
                    }
                }
            }
            assertThat("Hello" + liveText).isEqualTo("Hello world, streamed!");
            assertThat(settled.path("status").asText()).isEqualTo("completed");
            assertThat(settled.path("stopReason").asText()).isEqualTo("end_turn");
        } finally {
            close(connection);
        }
    }

    @Test
    void sessionLoadTimesTheTranscriptFromItsEventsAndReportsTurnUsage() throws Exception {
        String sessionId = seedMultiPageSessionWithActiveTurn("acp-usage", 0, "turn-used",
                delta(1L, "item.reasoning.delta", "Thinking"));
        appendHarness(sessionId, "turn-used", List.of(
                delta(2L, "item.output_text.delta", "Used"),
                delta(3L, "item.output_text.delta", " tokens"),
                new HarnessEvent(4L, "boot-1:" + EPOCH + ":4:" + UUID.randomUUID(),
                        new ProjectedEvent("turn.completed", Map.of("stopReason", "end_turn", "usage",
                                Map.of("inputTokens", 300, "outputTokens", 30, "cachedReadTokens", 140)),
                                true, "COMPLETED", null, null))));
        long base = 1_700_000_000_000L;
        jdbc.update("UPDATE ma_public_event SET gmt_create = ? + sequence_id WHERE tenant_id = ? AND session_id = ?",
                base, TENANT, sessionId);
        jdbc.update("DELETE FROM ma_message WHERE tenant_id = ? AND session_id = ?", TENANT, sessionId);
        jdbc.update("UPDATE ma_event_stream SET covered_sequence = 0 WHERE tenant_id = ? AND session_id = ?",
                TENANT, sessionId);
        materializeAll(sessionId);
        long lastText = jdbc.queryForObject("SELECT MAX(sequence_id) FROM ma_public_event WHERE tenant_id = ?"
                + " AND session_id = ? AND event_type = 'item.output_text.delta'", Long.class, TENANT, sessionId);
        long accepted = jdbc.queryForObject("SELECT MAX(sequence_id) FROM ma_public_event WHERE tenant_id = ?"
                + " AND session_id = ? AND event_type = 'turn.accepted'", Long.class, TENANT, sessionId);

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            post(connection, null, loadRequest(2, sessionId), 202);
            JsonNode question = next(control).at("/params/update");
            assertThat(question.path("sessionUpdate").asText()).isEqualTo("user_message_chunk");
            assertThat(question.at("/_meta/timestamp").asLong()).isEqualTo(base + accepted);
            JsonNode thought = next(control).at("/params/update");
            assertThat(thought.path("sessionUpdate").asText()).isEqualTo("agent_thought_chunk");
            assertThat(thought.at("/_meta").has("usage")).isFalse();
            JsonNode reply = next(control).at("/params/update");
            assertThat(reply.at("/content/text").asText()).isEqualTo("Used tokens");
            assertThat(reply.at("/_meta/timestamp").asLong()).isEqualTo(base + lastText);
            assertThat(reply.at("/_meta/usage/inputTokens").asLong()).isEqualTo(300L);
            assertThat(reply.at("/_meta/usage/outputTokens").asLong()).isEqualTo(30L);
            assertThat(reply.at("/_meta/usage/cachedReadTokens").asLong()).isEqualTo(140L);
            assertThat(next(control).path("id").asInt()).isEqualTo(2);
        } finally {
            close(connection);
        }
    }

    @Test
    void sessionLoadHandlesActiveMessageMaterializationAndTurnCompletionBetweenPages() throws Exception {
        String sessionId = seedMultiPageSessionWithActiveTurn("acp-interleave", 28, "turn-mid", "Start");
        AtomicBoolean injected = new AtomicBoolean();
        doAnswer(invocation -> {
            if (injected.compareAndSet(false, true)) {
                long sourceId = 1L;
                appendHarness(sessionId, "turn-mid", List.of(
                        delta(++sourceId, "item.output_text.delta", " middle"),
                        toolEvent(++sourceId, "item.tool_call.updated", "call-mid", "in_progress",
                                Map.of("name", "read_file", "title", "Read file")),
                        delta(++sourceId, "item.output_text.delta", " after-tool"),
                        terminal(++sourceId, "turn.completed", "COMPLETED")));
                materializeAll(sessionId);
            }
            return invocation.callRealMethod();
        }).when(sessions).listPublicItemsForHandoff(eq(TENANT), eq(ACTOR), eq(sessionId), notNull(), anyInt());

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            post(connection, null, loadRequest(2, sessionId), 202);
            List<JsonNode> historyUpdates = new ArrayList<>();
            JsonNode loadReply;
            while (true) {
                JsonNode frame = next(control);
                if (frame.path("id").asInt(-1) == 2) {
                    loadReply = frame;
                    break;
                }
                historyUpdates.add(frame);
            }
            assertThat(injected.get()).isTrue();
            assertThat(loadReply.at("/result/_meta/qwen/activeTurn").asBoolean()).isTrue();
            // Active message on Page 2 must be rewound to "Start" and post-cut tool call excluded.
            assertThat(historyUpdates).hasSize(58);
            assertThat(historyUpdates.getLast().at("/params/update/content/text").asText()).isEqualTo("Start");
            assertThat(historyUpdates).noneMatch(
                    frame -> "tool_call".equals(frame.at("/params/update/sessionUpdate").asText()));

            // Session stream must deliver every post-cut event in strict chronological order,
            // even though the Turn already completed before bindSession ran.
            List<String> suffixTrace = new ArrayList<>();
            try (BufferedReader output = stream(connection, sessionId)) {
                while (true) {
                    JsonNode update = next(output).path("params").path("update");
                    String kind = update.path("sessionUpdate").asText();
                    if ("agent_message_chunk".equals(kind)) {
                        suffixTrace.add("text:" + update.path("content").path("text").asText());
                    } else if ("tool_call".equals(kind)) {
                        suffixTrace.add("tool:" + update.path("title").asText());
                    } else if ("notice".equals(kind)
                            && update.at("/_meta/qwen/adoptedTurnSettled").isObject()) {
                        suffixTrace.add("settled:" + update.at("/_meta/qwen/adoptedTurnSettled/status").asText());
                        break;
                    }
                }
            }
            assertThat(suffixTrace).containsExactly(
                    "text: middle",
                    "tool:Read file",
                    "text: after-tool",
                    "settled:completed");
        } finally {
            close(connection);
        }
    }

    @Test
    void sessionLoadWaitsForUnmaterializedTurnAcceptedBeforeReplaying() throws Exception {
        String sessionId = seedMultiPageSessionWithActiveTurn("acp-blocking-tail", 1, "turn-done", "Done");
        appendHarness(sessionId, "turn-done", List.of(terminal(2L, "turn.completed", "COMPLETED")));
        materializeAll(sessionId);

        // Append a new turn.accepted (non-streamable in ACP) without materializing yet.
        long now = System.currentTimeMillis();
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, harness_event_epoch, dispatch_owner,"
                        + " dispatch_lease_until, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'turn-new', ?, ?, 'digest', 'RUNNING', ?, ?, ?, ?, ?)",
                TENANT, sessionId, "prompt-" + UUID.randomUUID(),
                "[{\"type\":\"text\",\"text\":\"Fresh prompt\"}]",
                EPOCH, OWNER, now + 3_600_000L, now, now);
        tx.executeWithoutResult(status -> store.appendPublicEventIfAbsent(
                TENANT, sessionId, "turn-new", "turn.accepted",
                Map.of("input", List.of(Map.of("type", "text", "text", "Fresh prompt"))),
                false, "accepted:" + sessionId + ":turn-new"));

        AtomicInteger attempts = new AtomicInteger();
        doAnswer(invocation -> {
            if (attempts.incrementAndGet() == 2) {
                materializeAll(sessionId);
            }
            return invocation.callRealMethod();
        }).when(sessions).listPublicItemsForHandoff(eq(TENANT), eq(ACTOR), eq(sessionId),
                org.mockito.ArgumentMatchers.isNull(), anyInt());

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            post(connection, null, loadRequest(2, sessionId), 202);
            List<String> texts = new ArrayList<>();
            while (true) {
                JsonNode frame = next(control);
                if (frame.path("id").asInt(-1) == 2) {
                    assertThat(frame.at("/result/_meta/qwen/activeTurn").asBoolean()).isTrue();
                    break;
                }
                texts.add(frame.at("/params/update/content/text").asText());
            }
            assertThat(attempts.get()).isGreaterThanOrEqualTo(2);
            assertThat(texts).contains("Fresh prompt");
        } finally {
            close(connection);
        }
    }

    private void ensureWorkspace() {
        WorkspaceTestStorage.register(jdbc, TENANT, "storage-handoff");
        Integer exists = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ?",
                Integer.class, TENANT, WORKSPACE_ID);
        if (exists == null || exists == 0) {
            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                            + " storage_id, display_name, config_ref, policy_ref, state)"
                            + " VALUES (?, ?, 1, 'storage-handoff', 'Handoff WS', ?, ?, 'ACTIVE')",
                    TENANT, WORKSPACE_ID, WorkspaceExecutionProfile.CONFIG_REF,
                    WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                            + " VALUES (?, ?, ?, 'OPERATOR')",
                    TENANT, WORKSPACE_ID, ACTOR.getBytes(StandardCharsets.UTF_8));
        }
    }

    private String seedMultiPageSessionWithActiveTurn(String prefix, int historicalTurns,
            String activeTurnId, String firstDelta) {
        return seedMultiPageSessionWithActiveTurn(prefix, historicalTurns, activeTurnId,
                delta(1L, "item.output_text.delta", firstDelta));
    }

    private String seedMultiPageSessionWithActiveTurn(String prefix, int historicalTurns,
            String activeTurnId, HarnessEvent first) {
        String sessionId = sessions.createWorkspaceSession(TENANT, ACTOR,
                "create-" + prefix + "-" + UUID.randomUUID(), "qwen-code",
                null, null, null, List.of(), new WorkspaceSelection(WORKSPACE_ID, ".")).sessionId();
        jdbc.update("UPDATE ma_session SET harness_boot_id = 'boot-1', harness_event_epoch = ?"
                        + " WHERE tenant_id = ? AND session_id = ?",
                EPOCH, TENANT, sessionId);
        for (int index = 1; index <= historicalTurns; index++) {
            String turnId = "hist-" + index;
            seedTurn(sessionId, turnId, "Question " + index);
            appendHarness(sessionId, turnId, List.of(
                    delta(1L, "item.output_text.delta", "Answer " + index),
                    terminal(2L, "turn.completed", "COMPLETED")));
            materializeAll(sessionId);
        }
        seedTurn(sessionId, activeTurnId, "Live question");
        appendHarness(sessionId, activeTurnId, List.of(first));
        materializeAll(sessionId);
        return sessionId;
    }

    private void seedTurn(String sessionId, String turnId, String promptText) {
        long now = System.currentTimeMillis();
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, harness_event_epoch, dispatch_owner,"
                        + " dispatch_lease_until, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, ?, 'digest', 'RUNNING', ?, ?, ?, ?, ?)",
                TENANT, sessionId, turnId, "prompt-" + sessionId + "-" + turnId,
                "[{\"type\":\"text\",\"text\":\"" + promptText + "\"}]",
                EPOCH, OWNER, now + 3_600_000L, now, now);
        tx.executeWithoutResult(status -> store.appendPublicEventIfAbsent(
                TENANT, sessionId, turnId, "turn.accepted",
                Map.of("input", List.of(Map.of("type", "text", "text", promptText))),
                false, "accepted:" + sessionId + ":" + turnId));
        materializeAll(sessionId);
    }

    private void appendHarness(String sessionId, String turnId, List<HarnessEvent> events) {
        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH, events));
    }

    private void materializeAll(String sessionId) {
        while (Boolean.TRUE.equals(tx.execute(
                status -> store.materializeNextBatch(TENANT, sessionId, 200).advanced()))) {
            // Drain all pending batches.
        }
    }

    private static HarnessEvent delta(long sourceId, String type, String text) {
        return new HarnessEvent(sourceId, "boot-1:" + EPOCH + ":" + sourceId + ":" + UUID.randomUUID(),
                new ProjectedEvent(type, Map.of("text", text), false, null, null, null));
    }

    private static HarnessEvent toolEvent(long sourceId, String type, String callId,
            String status, Map<String, Object> extra) {
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("toolCallId", callId);
        data.put("status", status);
        data.putAll(extra);
        return new HarnessEvent(sourceId, "boot-1:" + EPOCH + ":" + sourceId + ":" + UUID.randomUUID(),
                new ProjectedEvent(type, Map.copyOf(data), false, null, null, null));
    }

    private static HarnessEvent terminal(long sourceId, String type, String terminalStatus) {
        return new HarnessEvent(sourceId, "boot-1:" + EPOCH + ":" + sourceId + ":" + UUID.randomUUID(),
                new ProjectedEvent(type, Map.of("stopReason", "end_turn"), true, terminalStatus, null, null));
    }

    private static MessageHandoffPage page(long covered, long last, String activeTurnId,
            UnprojectedTail tail) {
        return new MessageHandoffPage(List.of(), Map.of(), false, null,
                covered, covered, last, activeTurnId, tail);
    }

    private static String loadRequest(int id, String sessionId) {
        return """
                {"jsonrpc":"2.0","id":%d,"method":"session/load","params":{
                 "sessionId":"%s","cwd":"/workspaces/%s","mcpServers":[]}}
                """.formatted(id, sessionId, WORKSPACE_ID);
    }

    private String initialize() throws Exception {
        HttpResponse<String> response = http.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/acp"))
                        .header("X-Qwen-Tenant-Id", TENANT)
                        .header("X-Qwen-Actor-Id", ACTOR)
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString("""
                                {"jsonrpc":"2.0","id":1,"method":"initialize",
                                 "params":{"protocolVersion":1,"clientCapabilities":{"session":{"notices":{}}}}}
                                """))
                        .build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).isEqualTo(200);
        return response.headers().firstValue("Acp-Connection-Id").orElseThrow();
    }

    private void post(String connection, String session, String body, int expectedStatus) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/acp"))
                .header("X-Qwen-Tenant-Id", TENANT)
                .header("X-Qwen-Actor-Id", ACTOR)
                .header("Acp-Connection-Id", connection)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body));
        if (session != null) {
            builder.header("Acp-Session-Id", session);
        }
        HttpResponse<String> response = http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as("response body: %s", response.body()).isEqualTo(expectedStatus);
    }

    private BufferedReader stream(String connection, String session) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/acp"))
                .header("X-Qwen-Tenant-Id", TENANT)
                .header("X-Qwen-Actor-Id", ACTOR)
                .header("Acp-Connection-Id", connection)
                .header("Accept", "text/event-stream")
                .GET();
        if (session != null) {
            builder.header("Acp-Session-Id", session);
        }
        HttpResponse<java.io.InputStream> response = http.send(builder.build(), HttpResponse.BodyHandlers.ofInputStream());
        assertThat(response.statusCode()).isEqualTo(200);
        return new BufferedReader(new InputStreamReader(response.body(), StandardCharsets.UTF_8));
    }

    private void close(String connection) throws Exception {
        HttpResponse<Void> response = http.send(
                HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/acp"))
                        .header("X-Qwen-Tenant-Id", TENANT)
                        .header("X-Qwen-Actor-Id", ACTOR)
                        .header("Acp-Connection-Id", connection)
                        .DELETE()
                        .build(),
                HttpResponse.BodyHandlers.discarding());
        assertThat(response.statusCode()).isIn(202, 404);
    }

    private JsonNode next(BufferedReader stream) throws Exception {
        try (var reader = Executors.newVirtualThreadPerTaskExecutor()) {
            var future = reader.submit(() -> {
                String line;
                while ((line = stream.readLine()) != null) {
                    if (line.startsWith("data: ")) {
                        return json.readTree(line.substring(6));
                    }
                }
                throw new IOException("ACP stream ended before the next frame.");
            });
            try {
                return future.get(6, TimeUnit.SECONDS);
            } finally {
                future.cancel(true);
            }
        }
    }
}
