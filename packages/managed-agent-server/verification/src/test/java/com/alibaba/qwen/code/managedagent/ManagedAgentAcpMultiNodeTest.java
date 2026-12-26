package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicSession;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTurn;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicWorkspace;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalChangeResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellPage;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionApproval;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MessageHandoffPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.UnprojectedTail;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage;
import com.alibaba.qwen.code.managedagent.session.ManagedActionService;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.context.support.GenericApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * Multi-replica stateless ACP verification: two independent Spring Boot control-plane
 * instances share one SQL database with zero sticky-session routing. Requests alternate
 * freely between Node A and Node B, including cross-node session/new, session/prompt,
 * permission replies, Last-Event-ID failover, session/load active-Turn adoption, and DELETE.
 */
class ManagedAgentAcpMultiNodeTest {
    private static final String TENANT = "tenant-multi";
    private static final String ACTOR = "actor-multi";
    private static final String SESSION = "s-multi";
    private static final String TURN_1 = "turn-1";
    private static final String TURN_2 = "turn-2";
    private static final String ACTION_1 = "act-1";
    private static final String ACTION_2 = "act-2";

    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newHttpClient();
    private final List<EventRecord> sharedEvents = new CopyOnWriteArrayList<>();
    private final AtomicReference<String> turn2Status = new AtomicReference<>("running");
    private ManagedAgentService sharedSessions;
    private ManagedActionService sharedActions;
    private ServletWebServerApplicationContext nodeA;
    private ServletWebServerApplicationContext nodeB;
    private int portA;
    private int portB;

    @BeforeEach
    void bootTwoReplicas() throws Exception {
        sharedSessions = mock(ManagedAgentService.class);
        sharedActions = mock(ManagedActionService.class);
        SessionRecord record = mock(SessionRecord.class);
        when(record.lastSequence()).thenAnswer(ignored ->
                sharedEvents.isEmpty() ? 0L : sharedEvents.getLast().sequence());
        when(sharedSessions.requireReadableSession(TENANT, ACTOR, SESSION)).thenReturn(record);
        when(sharedSessions.createWorkspaceSession(eq(TENANT), eq(ACTOR), anyString(), eq("qwen-code"),
                isNull(), isNull(), isNull(), eq(List.of()), eq(new WorkspaceSelection("ws", "."))))
                .thenReturn(new CommandAdmission(SESSION, null, "active", false));
        when(sharedSessions.sessionEvents(eq(TENANT), eq(ACTOR), eq(SESSION), anyLong(), eq(100)))
                .thenAnswer(invocation -> {
                    long after = invocation.getArgument(3);
                    var data = sharedEvents.stream().filter(event -> event.sequence() > after).toList();
                    return new PublicList<>("list", data, false, null);
                });

        String dbUrl = "jdbc:h2:mem:acp-multi-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE";
        nodeA = startReplica(dbUrl);
        nodeB = startReplica(dbUrl);
        portA = nodeA.getWebServer().getPort();
        portB = nodeB.getWebServer().getPort();
        assertThat(portA).isNotEqualTo(portB);
    }

    @AfterEach
    void shutDownReplicas() {
        try {
            if (nodeA != null) {
                nodeA.close();
            }
        } finally {
            if (nodeB != null) {
                nodeB.close();
            }
        }
    }

    @Test
    @Timeout(120)
    void zeroStickyMultiReplicaPromptApprovalFailoverAndDelete() throws Exception {
        JsonNode action1 = permissionAction(ACTION_1, TURN_1, "call-1");
        when(sharedActions.get(TENANT, ACTOR, SESSION, ACTION_1, true)).thenReturn(action1);
        when(sharedSessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(ignored -> {
            sharedEvents.add(event(1, TURN_1, "item.output_text.delta", "m-1", Map.of("text", "From Node B"), false));
            sharedEvents.add(event(2, null, "action.updated", null,
                    Map.of("actionId", ACTION_1, "state", "requested"), false));
            return new CommandAdmission(SESSION, TURN_1, "running", false);
        });
        when(sharedActions.respond(eq(TENANT), eq(ACTOR), eq(SESSION), eq(ACTION_1), anyString(), eq("permission"),
                any(), eq("policy-1"), eq("allow"), isNull(), eq(false))).thenAnswer(ignored -> {
                    sharedEvents.add(event(3, TURN_1, "item.output_text.delta", "m-1",
                            Map.of("text", "Resumed on Node B"), false));
                    sharedEvents.add(event(4, TURN_1, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
                    return null;
                });

        // 1. Initialize and open Control SSE on Node A.
        String connection = initialize(portA);
        try (BufferedReader controlA = stream(portA, connection, null, null)) {
            // 2. POST session/new hits Node B -> Node A's Control SSE receives the result!
            post(portB, connection, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/workspaces/ws","mcpServers":[]}}
                    """, 202);
            SseFrame created = nextEvent(controlA);
            assertThat(created.payload().path("id").asInt()).isEqualTo(2);
            assertThat(created.payload().at("/result/sessionId").asText()).isEqualTo(SESSION);

            // 3. Open Session SSE on Node A, submit session/prompt on Node B.
            String approvalRpcId;
            String lastId;
            try (BufferedReader sessionA = stream(portA, connection, SESSION, null)) {
                post(portB, connection, SESSION, """
                        {"jsonrpc":"2.0","id":3,"method":"session/prompt",
                         "params":{"sessionId":"%s","prompt":[{"type":"text","text":"Hello across nodes"}]}}
                        """.formatted(SESSION), 202);
                SseFrame delta = nextEvent(sessionA);
                assertThat(delta.payload().at("/params/update/content/text").asText()).isEqualTo("From Node B");
                SseFrame tool = nextEvent(sessionA);
                assertThat(tool.payload().at("/params/update/sessionUpdate").asText()).isEqualTo("tool_call");
                SseFrame approval = nextEvent(sessionA);
                assertThat(approval.payload().path("method").asText()).isEqualTo("session/request_permission");
                approvalRpcId = approval.payload().path("id").asText();
                lastId = approval.id();
                // 4. Simulate Node A Session SSE disconnect while Turn 1 waits on approval.
            }

            // 5. Submit approval reply on Node B, then failover Session SSE to Node B with Last-Event-ID!
            post(portB, connection, SESSION, """
                    {"jsonrpc":"2.0","id":"%s","result":{"outcome":{"outcome":"selected","optionId":"allow"}}}
                    """.formatted(approvalRpcId), 202);
            String beforeModeId;
            try (BufferedReader sessionB = stream(portB, connection, SESSION, lastId)) {
                SseFrame after = nextEvent(sessionB);
                assertThat(after.payload().at("/params/update/content/text").asText()).isEqualTo("Resumed on Node B");
                SseFrame terminal = nextEvent(sessionB);
                assertThat(terminal.payload().path("id").asInt()).isEqualTo(3);
                assertThat(terminal.payload().at("/result/stopReason").asText()).isEqualTo("end_turn");
                beforeModeId = terminal.id();

                // Cross-replica SESSION-scoped RPC: POST session/set_mode on Node A delivers on Node B's Session SSE.
                when(sharedSessions.queryWebShellSessionApproval(TENANT, ACTOR, SESSION)).thenReturn(
                        new WebShellSessionApproval("default", 0L, List.of("default", "auto-edit", "yolo"),
                                true, false, true, true, false, null));
                when(sharedSessions.changeWebShellSessionApproval(eq(TENANT), eq(ACTOR), eq(SESSION), anyString(),
                        eq("yolo"), eq(0L), isNull()))
                        .thenReturn(new WebShellApprovalChangeResult(SESSION, "yolo", 1L, false, false, null));
                post(portA, connection, SESSION, """
                        {"jsonrpc":"2.0","id":4,"method":"session/set_mode",
                         "params":{"sessionId":"%s","modeId":"yolo"}}
                        """.formatted(SESSION), 202);
                SseFrame modeReply = nextEvent(sessionB);
                assertThat(modeReply.id()).isEqualTo("467");
                assertThat(modeReply.payload().path("id").asInt()).isEqualTo(4);
                assertThat(modeReply.payload().path("result").isObject()).isTrue();
            }
            // Failover Session SSE back to Node A with Last-Event-ID replays the SESSION-scoped reply monotonically.
            try (BufferedReader sessionAResumed = stream(portA, connection, SESSION, beforeModeId)) {
                SseFrame replayedMode = nextEvent(sessionAResumed);
                assertThat(replayedMode.id()).isEqualTo("467");
                assertThat(replayedMode.payload().path("id").asInt()).isEqualTo(4);
            }

            // 6. Cross-node DELETE /acp on Node B closes Node A's active Control SSE promptly!
            close(portB, connection);
            assertThatThrownBy(() -> nextEvent(controlA))
                    .hasRootCauseMessage("ACP stream ended before the next frame.");
        }
        // Both nodes immediately reject the closed connection with 404.
        assertThat(streamResponse(portA, connection, null, null).statusCode()).isEqualTo(404);
        assertThat(streamResponse(portB, connection, null, null).statusCode()).isEqualTo(404);
    }

    @Test
    @Timeout(120)
    void crossNodeSessionLoadAdoptsActiveTurnAndCancelsFromAnotherReplica() throws Exception {
        PublicSession session = mock(PublicSession.class);
        when(session.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sharedSessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(session);
        ItemRecord history = new ItemRecord(TENANT, SESSION, "item-1", TURN_1, "message", "user", "completed",
                Map.of(), 1, 1, 1, 1, 1,
                List.of(new ItemPartRecord("part", "input_text", "Cross-node history", 1, 1, 1, 1, 1)));
        when(sharedSessions.listPublicItemsForHandoff(TENANT, ACTOR, SESSION, null, 50))
                .thenReturn(new MessageHandoffPage(List.of(history), Map.of(), false, null, 2L, 2L, 2L,
                        null, UnprojectedTail.EMPTY));
        PublicTurn activeTurn = mock(PublicTurn.class);
        when(activeTurn.turnId()).thenReturn(TURN_2);
        when(activeTurn.status()).thenAnswer(ignored -> turn2Status.get());
        when(sharedSessions.listPublicTurns(TENANT, ACTOR, SESSION, null, 20))
                .thenReturn(new PublicList<>("list", List.of(activeTurn), false, null));
        when(sharedSessions.getPublicTurn(TENANT, ACTOR, SESSION, TURN_2)).thenReturn(activeTurn);
        JsonNode action2 = permissionAction(ACTION_2, TURN_2, "call-2");
        when(sharedActions.listWebShell(TENANT, ACTOR, SESSION, null, 32))
                .thenReturn(new WebShellPage<>(List.of(action2), null, false));
        when(sharedSessions.cancelTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq(TURN_2)))
                .thenAnswer(ignored -> {
                    turn2Status.set("cancelled");
                    sharedEvents.add(event(3, TURN_2, "turn.cancelled", null, Map.of(), true));
                    return new CommandAdmission(SESSION, TURN_2, "cancelled", false);
                });

        // Initialize on Node B, open Control SSE on Node A, POST session/load on Node B!
        String connection = initialize(portB);
        try (BufferedReader controlA = stream(portA, connection, null, null)) {
            post(portB, connection, null, """
                    {"jsonrpc":"2.0","id":10,"method":"session/load",
                     "params":{"sessionId":"%s","cwd":"/workspaces/ws","mcpServers":[]}}
                    """.formatted(SESSION), 202);
            assertThat(nextEvent(controlA).payload().at("/params/update/content/text").asText())
                    .isEqualTo("Cross-node history");
            JsonNode loadReply = nextEvent(controlA).payload();
            assertThat(loadReply.path("id").asInt()).isEqualTo(10);
            assertThat(loadReply.at("/result/_meta/qwen/activeTurn").asBoolean()).isTrue();

            // Open Session SSE on Node A (adopts Turn 2 & surfaces pending approval), then cancel from Node B!
            try (BufferedReader sessionA = stream(portA, connection, SESSION, null)) {
                assertThat(nextEvent(sessionA).payload().at("/params/update/sessionUpdate").asText())
                        .isEqualTo("tool_call");
                assertThat(nextEvent(sessionA).payload().path("method").asText())
                        .isEqualTo("session/request_permission");
                post(portB, connection, SESSION, """
                        {"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"%s"}}
                        """.formatted(SESSION), 202);
                JsonNode settled = nextEvent(sessionA).payload();
                assertThat(settled.at("/params/update/sessionUpdate").asText()).isEqualTo("notice");
                assertThat(settled.at("/params/update/_meta/qwen/adoptedTurnSettled/status").asText())
                        .isEqualTo("cancelled");
            }
        } finally {
            close(portA, connection);
        }
    }

    @Test
    @Timeout(120)
    void realDatabaseBackedReplicasStreamAndResumeEventsWithoutSharedMocks() throws Exception {
        String realDb = "jdbc:h2:mem:acp-multi-real-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE";
        ServletWebServerApplicationContext realA = startRealReplica(realDb);
        ServletWebServerApplicationContext realB = startRealReplica(realDb);
        try {
            int realPortA = realA.getWebServer().getPort();
            int realPortB = realB.getWebServer().getPort();
            JdbcTemplate jdbc = realA.getBean("managedJdbcTemplate", JdbcTemplate.class);
            ManagedAgentStore storeB = realB.getBean(ManagedAgentStore.class);
            WorkspaceTestStorage.register(jdbc, TENANT, "storage-0");
            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                            + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, ?, 1, 'storage-0',"
                            + " 'ACP Real Multi Workspace', ?, ?, 'ACTIVE')",
                    TENANT, "ws", WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                            + " VALUES (?, ?, ?, 'OPERATOR')",
                    TENANT, "ws", ACTOR.getBytes(StandardCharsets.UTF_8));

            String connection = initialize(realPortA);
            try (BufferedReader controlA = stream(realPortA, connection, null, null)) {
                post(realPortB, connection, null, """
                        {"jsonrpc":"2.0","id":2,"method":"session/new",
                         "params":{"cwd":"/workspaces/ws","mcpServers":[]}}
                        """, 202);
                String sessionId = nextEvent(controlA).payload().at("/result/sessionId").asText();
                assertThat(sessionId).isNotBlank();

                // Persist a real Turn directly in shared SQL, then adopt it via cross-node session/load.
                String turnId = "turn_real_" + UUID.randomUUID().toString().replace("-", "");
                String digest = "sha256:" + "d".repeat(64);
                jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                                + " payload_digest, status, gmt_create, gmt_modified)"
                                + " VALUES (?, ?, ?, ?, '[]', ?, 'RUNNING', 1, 1)",
                        TENANT, sessionId, turnId, "prompt-" + turnId, digest);

                post(realPortB, connection, null, """
                        {"jsonrpc":"2.0","id":3,"method":"session/load",
                         "params":{"sessionId":"%s","cwd":"/workspaces/ws","mcpServers":[]}}
                        """.formatted(sessionId), 202);
                JsonNode loadReply = nextEvent(controlA).payload();
                assertThat(loadReply.path("id").asInt()).isEqualTo(3);
                assertThat(loadReply.at("/result/_meta/qwen/activeTurn").asBoolean()).isTrue();

                String lastId;
                try (BufferedReader sessionA = stream(realPortA, connection, sessionId, null)) {
                    storeB.appendPublicEventIfAbsent(TENANT, sessionId, turnId, "item.output_text.delta",
                            Map.of("itemId", "m-real", "text", "Via real SQL "), false, "real-multi:1");
                    SseFrame delta1 = nextEvent(sessionA);
                    assertThat(delta1.payload().at("/params/update/content/text").asText())
                            .isEqualTo("Via real SQL ");
                    lastId = delta1.id();
                }

                // Append second delta + terminal on Node B while disconnected, then resume on Node B!
                storeB.appendPublicEventIfAbsent(TENANT, sessionId, turnId, "item.output_text.delta",
                        Map.of("itemId", "m-real", "text", "and resumed"), false, "real-multi:2");
                storeB.appendPublicEventIfAbsent(TENANT, sessionId, turnId, "turn.completed",
                        Map.of("stopReason", "end_turn"), true, "real-multi:3");
                try (BufferedReader sessionB = stream(realPortB, connection, sessionId, lastId)) {
                    assertThat(nextEvent(sessionB).payload().at("/params/update/content/text").asText())
                            .isEqualTo("and resumed");
                    JsonNode settled = nextEvent(sessionB).payload();
                    assertThat(settled.at("/params/update/sessionUpdate").asText()).isEqualTo("notice");
                    assertThat(settled.at("/params/update/_meta/qwen/adoptedTurnSettled/status").asText())
                            .isEqualTo("completed");
                }
            } finally {
                close(realPortB, connection);
            }
        } finally {
            try {
                realA.close();
            } finally {
                realB.close();
            }
        }
    }

    private ServletWebServerApplicationContext startRealReplica(String dbUrl) {
        return (ServletWebServerApplicationContext) new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .run("--server.address=127.0.0.1",
                        "--server.port=0",
                        "--spring.datasource.url=" + dbUrl,
                        "--spring.datasource.driver-class-name=org.h2.Driver",
                        "--spring.datasource.username=sa",
                        "--spring.datasource.password=",
                        "--qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id",
                        "--qwen.managed-agent.harness.enabled=false",
                        "--qwen.managed-agent.runtime-broker.enabled=false",
                        "--qwen.managed-agent.events.poll-interval=25ms",
                        "--qwen.managed-agent.events.heartbeat-interval=5s");
    }

    private ServletWebServerApplicationContext startReplica(String dbUrl) {
        return (ServletWebServerApplicationContext) new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .initializers(context -> {
                    GenericApplicationContext generic = (GenericApplicationContext) context;
                    generic.registerBean("sharedAcpSessions", ManagedAgentService.class,
                            () -> sharedSessions, definition -> definition.setPrimary(true));
                    generic.registerBean("sharedAcpActions", ManagedActionService.class,
                            () -> sharedActions, definition -> definition.setPrimary(true));
                })
                .run("--server.address=127.0.0.1",
                        "--server.port=0",
                        "--spring.datasource.url=" + dbUrl,
                        "--spring.datasource.driver-class-name=org.h2.Driver",
                        "--spring.datasource.username=sa",
                        "--spring.datasource.password=",
                        "--qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id",
                        "--qwen.managed-agent.harness.enabled=false",
                        "--qwen.managed-agent.events.poll-interval=25ms",
                        "--qwen.managed-agent.events.heartbeat-interval=5s");
    }

    private JsonNode permissionAction(String actionId, String turnId, String callId) throws Exception {
        return json.readTree("""
                {"actionId":"%s","sessionId":"%s","turnId":"%s","kind":"permission","state":"requested",
                 "functionCallId":"%s","toolName":"write_file","inputRevision":1,"policyRevision":"policy-1",
                 "options":[{"id":"allow","label":"Allow once"},{"id":"deny","label":"Reject"}]}
                """.formatted(actionId, SESSION, turnId, callId));
    }

    private static EventRecord event(long sequence, String turn, String type, String item,
            Map<String, Object> data, boolean terminal) {
        return new EventRecord(TENANT, SESSION, sequence, "ev-" + sequence, turn, type, data, terminal,
                null, sequence, 1, 1, item, null);
    }

    private HttpRequest.Builder request(int port, String connection, String session, String lastEventId) {
        var builder = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/acp"))
                .timeout(Duration.ofSeconds(15))
                .header("X-Qwen-Tenant-Id", TENANT)
                .header("X-Qwen-Actor-Id", ACTOR);
        if (connection != null) {
            builder.header("Acp-Connection-Id", connection);
        }
        if (session != null) {
            builder.header("Acp-Session-Id", session);
        }
        if (lastEventId != null) {
            builder.header("Last-Event-ID", lastEventId);
        }
        return builder;
    }

    private String initialize(int port) throws Exception {
        var response = post(port, null, null, """
                {"jsonrpc":"2.0","id":1,"method":"initialize",
                 "params":{"protocolVersion":1,"clientCapabilities":{"session":{"notices":{}}}}}
                """, 200);
        return response.headers().firstValue("Acp-Connection-Id").orElseThrow();
    }

    private HttpResponse<String> post(int port, String connection, String session, String body, int expected)
            throws Exception {
        var response = http.send(request(port, connection, session, null)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body)).build(), HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as(response.body()).isEqualTo(expected);
        return response;
    }

    private BufferedReader stream(int port, String connection, String session, String lastEventId) throws Exception {
        var response = streamResponse(port, connection, session, lastEventId);
        if (response.statusCode() != 200) {
            response.body().close();
        }
        assertThat(response.statusCode()).isEqualTo(200);
        return new BufferedReader(new InputStreamReader(response.body(), StandardCharsets.UTF_8));
    }

    private HttpResponse<java.io.InputStream> streamResponse(int port, String connection, String session,
            String lastEventId) throws Exception {
        return http.send(request(port, connection, session, lastEventId)
                .header("Accept", "text/event-stream").GET().build(), HttpResponse.BodyHandlers.ofInputStream());
    }

    private void close(int port, String connection) throws Exception {
        var response = http.send(request(port, connection, null, null).DELETE().build(),
                HttpResponse.BodyHandlers.discarding());
        assertThat(response.statusCode()).isIn(202, 404);
    }

    private SseFrame nextEvent(BufferedReader stream) throws Exception {
        try (var reader = Executors.newVirtualThreadPerTaskExecutor()) {
            var future = reader.submit(() -> {
                String line;
                String id = null;
                while ((line = stream.readLine()) != null) {
                    if (line.startsWith("id: ")) {
                        id = line.substring(4);
                    } else if (line.startsWith("data: ")) {
                        return new SseFrame(id, json.readTree(line.substring(6)));
                    }
                }
                throw new IOException("ACP stream ended before the next frame.");
            });
            try {
                return future.get(15, TimeUnit.SECONDS);
            } finally {
                future.cancel(true);
            }
        }
    }

    private record SseFrame(String id, JsonNode payload) {
    }
}
