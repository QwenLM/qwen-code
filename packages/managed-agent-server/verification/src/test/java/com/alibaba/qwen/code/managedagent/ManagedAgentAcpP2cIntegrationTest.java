package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.ManagedAcpWebSocketHandler;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.ReplayCursorExpired;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicList;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ReplayWindow;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.session.ClientFilesRelayService;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.test.context.bean.override.mockito.MockitoBean;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.WebSocket;
import java.net.http.WebSocketHandshakeException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * Integration tests for Managed Agent {@code /acp} P2-c alignment:
 * browser single-use WebSocket ticket auth, session-scoped {@code local-files}
 * Client-MCP multiplexing over {@code /acp} WS, and session-scoped
 * {@code _qwen/notify} events over HTTP SSE and WebSocket.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "server.address=127.0.0.1",
        "spring.datasource.url=jdbc:h2:mem:managed-acp-p2c;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.runtime-broker.enabled=false",
        "qwen.managed-agent.client-files.enabled=true",
        "qwen.managed-agent.client-files.relay-url=http://127.0.0.1:4170",
        "qwen.managed-agent.events.poll-interval=10ms"
})
class ManagedAgentAcpP2cIntegrationTest {
    private static final String TENANT = "acp-p2c-tenant";
    private static final String ACTOR = "acp-p2c-actor";
    private static final String SESSION = "s-p2c";

    private final HttpClient http = HttpClient.newHttpClient();
    private final CopyOnWriteArrayList<EventRecord> events = new CopyOnWriteArrayList<>();
    private final AtomicBoolean sessionDeleted = new AtomicBoolean(false);
    @LocalServerPort private int port;
    @Autowired private ObjectMapper json;
    @Autowired private ClientFilesRelayService clientFiles;
    @Autowired private ManagedAgentProperties settings;
    @MockitoBean private ManagedAgentService sessions;
    @MockitoBean private JdbcManagedWorkspaceRegistry workspaces;
    @MockitoBean private HarnessConnector harness;

    @BeforeEach
    void setUp() {
        events.clear();
        sessionDeleted.set(false);
        settings.getClientFiles().setEnabled(true);
        SessionRecord record = mock(SessionRecord.class);
        ContextBinding binding = mock(ContextBinding.class);
        when(binding.getWorkspaceId()).thenReturn("ws-1");
        when(record.tenantId()).thenReturn(TENANT);
        when(record.sessionId()).thenReturn(SESSION);
        when(record.status()).thenReturn("ACTIVE");
        when(record.deletedAt()).thenReturn(null);
        when(record.workspace()).thenReturn(binding);
        when(record.lastSequence()).thenReturn(0L);
        when(sessions.requireReadableSession(TENANT, ACTOR, SESSION)).thenAnswer(invocation -> {
            if (sessionDeleted.get()) {
                throw new ManagedAgentException(404, "session_not_found", "Session was deleted.");
            }
            return record;
        });
        when(sessions.createWorkspaceSession(eq(TENANT), eq(ACTOR), anyString(), eq("qwen-code"),
                isNull(), isNull(), isNull(), eq(List.of()), eq(new WorkspaceSelection("ws-1", "."))))
                .thenReturn(new CommandAdmission(SESSION, null, "active", false));
        when(sessions.sessionEvents(eq(TENANT), eq(ACTOR), eq(SESSION), anyLong(), anyInt()))
                .thenAnswer(invocation -> {
                    long after = invocation.getArgument(3);
                    List<EventRecord> page = new ArrayList<>();
                    for (EventRecord event : events) {
                        if (event.sequence() > after) {
                            page.add(event);
                        }
                    }
                    return new PublicList<>("list", page, false, null);
                });
        when(workspaces.accessOf(TENANT, ACTOR, "ws-1")).thenReturn(WorkspaceAccess.OPERATOR);
        when(harness.clientFilesOperation(anyString(), anyString(), any()))
                .thenReturn(Map.of("registered", true, "toolCount", 0));
    }

    @Test
    void browserTicketAuthenticatesAcpWebSocketOnceEchoingNonSecretSubprotocol() throws Exception {
        // Actorless ticket mint is refused with 401 actor_required.
        HttpResponse<String> noActor = http.send(HttpRequest.newBuilder(uri("/api/agent/web-shell/v1/acp/ticket"))
                .header("X-Qwen-Tenant-Id", TENANT)
                .POST(HttpRequest.BodyPublishers.noBody())
                .build(), HttpResponse.BodyHandlers.ofString());
        assertThat(noActor.statusCode()).isEqualTo(401);

        // Authenticated ticket mint returns single-use ticket with no-store Cache-Control.
        HttpResponse<String> minted = http.send(HttpRequest.newBuilder(uri("/api/agent/web-shell/v1/acp/ticket"))
                .header("X-Qwen-Tenant-Id", TENANT)
                .header("X-Qwen-Actor-Id", ACTOR)
                .POST(HttpRequest.BodyPublishers.noBody())
                .build(), HttpResponse.BodyHandlers.ofString());
        assertThat(minted.statusCode()).isEqualTo(200);
        assertThat(minted.headers().firstValue("Cache-Control").orElse("")).contains("no-store");
        JsonNode mintedBody = json.readTree(minted.body());
        String ticket = mintedBody.path("ticket").asText();
        assertThat(ticket).isNotBlank();
        assertThat(mintedBody.path("expiresInSeconds").asLong()).isEqualTo(30L);

        // Browser-style WS upgrade carries NO tenant/actor headers — only qwen-ws + qwen-bearer.<ticket>.
        WsCollector collector = new WsCollector();
        WebSocket ws = http.newWebSocketBuilder()
                .subprotocols(ManagedAcpWebSocketHandler.WS_SUBPROTOCOL, "qwen-bearer." + ticket)
                .buildAsync(wsUri("/acp"), collector)
                .get(5, TimeUnit.SECONDS);
        try {
            assertThat(ws.getSubprotocol()).isEqualTo(ManagedAcpWebSocketHandler.WS_SUBPROTOCOL);
            ws.sendText("""
                    {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}
                    """, true).get(5, TimeUnit.SECONDS);
            JsonNode init = collector.nextJson(json);
            assertThat(init.at("/result/agentCapabilities/_meta/qwen/clientMcpOverWs").asBoolean()).isTrue();

            ws.sendText("""
                    {"jsonrpc":"2.0","id":2,"method":"_qwen/health","params":{}}
                    """, true).get(5, TimeUnit.SECONDS);
            JsonNode health = collector.nextJson(json);
            assertThat(health.path("id").asInt()).isEqualTo(2);
            assertThat(health.at("/result/status").asText()).isEqualTo("ok");
        } finally {
            ws.sendClose(WebSocket.NORMAL_CLOSURE, "done").get(5, TimeUnit.SECONDS);
        }

        // Replaying the consumed ticket must fail with 401.
        assertUpgradeRejected(401, ManagedAcpWebSocketHandler.WS_SUBPROTOCOL, "qwen-bearer." + ticket);
        // Unknown or duplicated bearer subprotocols must fail with 401.
        assertUpgradeRejected(401, ManagedAcpWebSocketHandler.WS_SUBPROTOCOL, "qwen-bearer.unknown-ticket");
        assertUpgradeRejected(401, ManagedAcpWebSocketHandler.WS_SUBPROTOCOL,
                "qwen-bearer.first", "qwen-bearer.second");

        // Existing header-authenticated WS upgrade (with no subprotocol) continues working.
        WsCollector headerCollector = new WsCollector();
        WebSocket headerWs = connectHeaderWs(headerCollector);
        try {
            assertThat(headerWs.getSubprotocol()).isEmpty();
            headerWs.sendText("""
                    {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}
                    """, true).get(5, TimeUnit.SECONDS);
            assertThat(headerCollector.nextJson(json).at("/result/protocolVersion").asInt()).isEqualTo(1);
        } finally {
            headerWs.sendClose(WebSocket.NORMAL_CLOSURE, "done").get(5, TimeUnit.SECONDS);
        }
    }

    @Test
    void clientMcpOverAcpWebSocketHandlesDiscoveryToolCallsUnregisterDisconnectAndGuards() throws Exception {
        AtomicReference<String> capturedToken = new AtomicReference<>();
        AtomicReference<String> discoveryReply = new AtomicReference<>();
        when(harness.clientFilesOperation(eq(TENANT), eq(SESSION), any())).thenAnswer(invocation -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> body = invocation.getArgument(2);
            if ("register".equals(body.get("action"))) {
                String token = (String) body.get("token");
                capturedToken.set(token);
                // Simulate Hosted Harness MCP discovery while register() is in flight (must not deadlock).
                String reply = clientFiles.mcpSession(SESSION, token,
                        "{\"jsonrpc\":\"2.0\",\"id\":\"disc-1\",\"method\":\"tools/list\",\"params\":{}}")
                        .get(5, TimeUnit.SECONDS);
                discoveryReply.set(reply);
                return Map.of("registered", true, "toolCount", 4);
            }
            return Map.of("unregistered", true);
        });

        WsCollector collector = new WsCollector();
        WebSocket ws = connectHeaderWs(collector);
        try {
            // Pre-initialize mcp_register gets structured mcp_error without closing the socket.
            ws.sendText("""
                    {"type":"mcp_register","server":"local-files","sessionId":"s-p2c"}
                    """, true).get(5, TimeUnit.SECONDS);
            JsonNode preInit = collector.nextJson(json);
            assertThat(preInit.path("type").asText()).isEqualTo("mcp_error");
            assertThat(preInit.path("code").asText()).isEqualTo("not_initialized");

            // Initialize without protocolVersion + string id (matching WebShell LocalFilesBridge).
            ws.sendText("""
                    {"jsonrpc":"2.0","id":"local-files-acp-initialize","method":"initialize","params":{"clientInfo":{"name":"local-files"}}}
                    """, true).get(5, TimeUnit.SECONDS);
            JsonNode init = collector.nextJson(json);
            assertThat(init.path("id").asText()).isEqualTo("local-files-acp-initialize");
            assertThat(init.at("/result/agentCapabilities/_meta/qwen/clientMcpOverWs").asBoolean()).isTrue();

            // Invalid server name and omitted sessionId are refused cleanly.
            ws.sendText("""
                    {"type":"mcp_register","server":"chrome-devtools","sessionId":"s-p2c"}
                    """, true).get(5, TimeUnit.SECONDS);
            JsonNode badServer = collector.nextJson(json);
            assertThat(badServer.path("type").asText()).isEqualTo("mcp_error");
            assertThat(badServer.path("code").asText()).isEqualTo("invalid_server_name");

            ws.sendText("""
                    {"type":"mcp_register","server":"local-files"}
                    """, true).get(5, TimeUnit.SECONDS);
            JsonNode missingSession = collector.nextJson(json);
            assertThat(missingSession.path("type").asText()).isEqualTo("mcp_error");
            assertThat(missingSession.path("code").asText()).isEqualTo("invalid_session_id");

            // Register local-files: server pushes discovery mcp_message while register() awaits tools/list.
            ws.sendText("""
                    {"type":"mcp_register","server":"local-files","sessionId":"s-p2c"}
                    """, true).get(5, TimeUnit.SECONDS);
            JsonNode discovery = collector.nextJson(json);
            assertThat(discovery.path("type").asText()).isEqualTo("mcp_message");
            assertThat(discovery.path("id").asText()).isEqualTo("disc-1");
            assertThat(discovery.path("server").asText()).isEqualTo("local-files");
            assertThat(discovery.at("/payload/method").asText()).isEqualTo("tools/list");

            ws.sendText("""
                    {"type":"mcp_message","id":"disc-1","server":"local-files",
                     "payload":{"jsonrpc":"2.0","id":"disc-1","result":{"tools":[{"name":"read_file"}]}}}
                    """, true).get(5, TimeUnit.SECONDS);
            JsonNode registered = collector.nextJson(json);
            assertThat(registered.path("type").asText()).isEqualTo("mcp_registered");
            assertThat(registered.path("server").asText()).isEqualTo("local-files");
            assertThat(registered.path("toolCount").asInt()).isEqualTo(4);
            assertThat(discoveryReply.get()).contains("read_file");

            // Duplicate register on the same socket returns already_registered.
            ws.sendText("""
                    {"type":"mcp_register","server":"local-files","sessionId":"s-p2c"}
                    """, true).get(5, TimeUnit.SECONDS);
            JsonNode dup = collector.nextJson(json);
            assertThat(dup.path("type").asText()).isEqualTo("mcp_error");
            assertThat(dup.path("code").asText()).isEqualTo("already_registered");

            // Steady-state tool call from Hosted Harness routes through WS and settles waiter.
            CompletableFuture<String> toolCall = clientFiles.mcpSession(SESSION, capturedToken.get(),
                    "{\"jsonrpc\":\"2.0\",\"id\":\"call-42\",\"method\":\"tools/call\","
                            + "\"params\":{\"name\":\"read_file\",\"arguments\":{\"path\":\"README.md\"}}}");
            JsonNode outboundCall = collector.nextJson(json);
            assertThat(outboundCall.path("type").asText()).isEqualTo("mcp_message");
            assertThat(outboundCall.path("id").asText()).isEqualTo("call-42");
            ws.sendText("""
                    {"type":"mcp_message","id":"call-42","server":"local-files",
                     "payload":{"jsonrpc":"2.0","id":"call-42","result":{"content":[{"type":"text","text":"hello"}]}}}
                    """, true).get(5, TimeUnit.SECONDS);
            assertThat(toolCall.get(5, TimeUnit.SECONDS)).contains("hello");

            // Explicit unregister tears down binding and is idempotent.
            ws.sendText("""
                    {"type":"mcp_unregister","server":"local-files"}
                    """, true).get(5, TimeUnit.SECONDS);
            JsonNode unregistered = collector.nextJson(json);
            assertThat(unregistered.path("type").asText()).isEqualTo("mcp_unregistered");
            assertThat(unregistered.path("server").asText()).isEqualTo("local-files");
            assertThat(clientFiles.status(TENANT, ACTOR, SESSION, null).state()).isEqualTo("closed");

            ws.sendText("""
                    {"type":"mcp_unregister","server":"local-files"}
                    """, true).get(5, TimeUnit.SECONDS);
            assertThat(collector.nextJson(json).path("type").asText()).isEqualTo("mcp_unregistered");

            // Re-register then close socket abruptly -> binding closes automatically.
            when(harness.clientFilesOperation(eq(TENANT), eq(SESSION), any()))
                    .thenReturn(Map.of("registered", true, "toolCount", 2));
            ws.sendText("""
                    {"type":"mcp_register","server":"local-files","sessionId":"s-p2c"}
                    """, true).get(5, TimeUnit.SECONDS);
            assertThat(collector.nextJson(json).path("type").asText()).isEqualTo("mcp_registered");
            assertThat(clientFiles.status(TENANT, ACTOR, SESSION, null).state()).isEqualTo("active");
        } finally {
            ws.sendClose(WebSocket.NORMAL_CLOSURE, "bye").get(5, TimeUnit.SECONDS);
        }
        long deadline = System.nanoTime() + Duration.ofSeconds(5).toNanos();
        while (!"closed".equals(clientFiles.status(TENANT, ACTOR, SESSION, null).state())
                && System.nanoTime() < deadline) {
            Thread.sleep(25L);
        }
        assertThat(clientFiles.status(TENANT, ACTOR, SESSION, null).state()).isEqualTo("closed");

        // Close WebSocket WHILE register() is still in flight -> post-register rollback must still close the binding.
        java.util.concurrent.CountDownLatch registerEntered = new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.CountDownLatch allowRegisterFinish = new java.util.concurrent.CountDownLatch(1);
        when(harness.clientFilesOperation(eq(TENANT), eq(SESSION), any())).thenAnswer(invocation -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> body = invocation.getArgument(2);
            if ("register".equals(body.get("action"))) {
                registerEntered.countDown();
                allowRegisterFinish.await(5, TimeUnit.SECONDS);
                return Map.of("registered", true, "toolCount", 1);
            }
            return Map.of("unregistered", true);
        });
        WsCollector raceCollector = new WsCollector();
        WebSocket raceWs = connectHeaderWs(raceCollector);
        raceWs.sendText("""
                {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}
                """, true).get(5, TimeUnit.SECONDS);
        raceCollector.nextJson(json);
        raceWs.sendText("""
                {"type":"mcp_register","server":"local-files","sessionId":"s-p2c"}
                """, true).get(5, TimeUnit.SECONDS);
        assertThat(registerEntered.await(5, TimeUnit.SECONDS)).isTrue();
        raceWs.sendClose(WebSocket.NORMAL_CLOSURE, "closing mid-register").get(5, TimeUnit.SECONDS);
        // Wait briefly for server cleanup/dispose() to run BEFORE allowing register() to return.
        Thread.sleep(150L);
        allowRegisterFinish.countDown();
        long rollbackDeadline = System.nanoTime() + Duration.ofSeconds(5).toNanos();
        while (!"closed".equals(clientFiles.status(TENANT, ACTOR, SESSION, null).state())
                && System.nanoTime() < rollbackDeadline) {
            Thread.sleep(25L);
        }
        assertThat(clientFiles.status(TENANT, ACTOR, SESSION, null).state()).isEqualTo("closed");
    }

    @Test
    void clientMcpFeatureFlagOffOmitsAdvertisementAndReturnsNotWired() throws Exception {
        settings.getClientFiles().setEnabled(false);
        try {
            WsCollector collector = new WsCollector();
            WebSocket ws = connectHeaderWs(collector);
            try {
                ws.sendText("""
                        {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}
                        """, true).get(5, TimeUnit.SECONDS);
                JsonNode init = collector.nextJson(json);
                assertThat(init.at("/result/agentCapabilities/_meta/qwen").has("clientMcpOverWs")).isFalse();

                ws.sendText("""
                        {"type":"mcp_register","server":"local-files","sessionId":"s-p2c"}
                        """, true).get(5, TimeUnit.SECONDS);
                JsonNode refused = collector.nextJson(json);
                assertThat(refused.path("type").asText()).isEqualTo("mcp_error");
                assertThat(refused.path("code").asText()).isEqualTo("not_wired");
            } finally {
                ws.sendClose(WebSocket.NORMAL_CLOSURE, "done").get(5, TimeUnit.SECONDS);
            }
        } finally {
            settings.getClientFiles().setEnabled(true);
        }
    }

    @Test
    void sessionStreamEmitsQwenNotifyForPermissionResolvedSessionClosedResyncAndStreamError() throws Exception {
        String connId = initializeHttp();
        try (BufferedReader control = openSse(connId, null, null)) {
            postAcp(connId, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/workspaces/ws-1","mcpServers":[]}}
                    """, 202);
            assertThat(readSse(control).data().at("/result/sessionId").asText()).isEqualTo(SESSION);

            // 1. Sequenced permission_resolved and session_closed (closed + archived) with Last-Event-ID resume.
            String resolvedEventId;
            try (BufferedReader first = openSse(connId, SESSION, null)) {
                events.add(event(1L, "action.updated",
                        Map.of("actionId", "act-9", "state", "approved"), false));
                SseFrame resolved = readSse(first);
                resolvedEventId = resolved.id();
                assertThat(resolvedEventId).isNotBlank();
                assertThat(resolved.data().path("method").asText()).isEqualTo("_qwen/notify");
                assertThat(resolved.data().at("/params/kind").asText()).isEqualTo("permission_resolved");
                assertThat(resolved.data().at("/params/data/requestId").asText()).isEqualTo("act-9");
                assertThat(resolved.data().at("/params/data/sessionId").asText()).isEqualTo(SESSION);
                assertThat(resolved.data().at("/params/data/state").asText()).isEqualTo("approved");
            }

            // Reconnect with Last-Event-ID: must NOT duplicate permission_resolved; receives closed, archived, deleted.
            try (BufferedReader resumed = openSse(connId, SESSION, resolvedEventId)) {
                events.add(event(2L, "session.closed", Map.of(), false));
                events.add(event(3L, "session.archived", Map.of(), false));

                SseFrame closed = readSse(resumed);
                assertThat(closed.data().path("method").asText()).isEqualTo("_qwen/notify");
                assertThat(closed.data().at("/params/kind").asText()).isEqualTo("session_closed");
                assertThat(closed.data().at("/params/data/reason").asText()).isEqualTo("closed");

                SseFrame archived = readSse(resumed);
                assertThat(archived.data().at("/params/kind").asText()).isEqualTo("session_closed");
                assertThat(archived.data().at("/params/data/reason").asText()).isEqualTo("archived");

                // Flip sessionDeleted right when session.deleted lands: the deleted notification must still be delivered.
                events.add(event(4L, "session.deleted", Map.of(), true));
                sessionDeleted.set(true);

                SseFrame deleted = readSse(resumed);
                assertThat(deleted.data().at("/params/kind").asText()).isEqualTo("session_closed");
                assertThat(deleted.data().at("/params/data/reason").asText()).isEqualTo("deleted");
                assertThatThrownBy(() -> readSse(resumed))
                        .hasMessageContaining("ACP stream ended");
            }
        } finally {
            closeHttp(connId);
        }

        // 2. Synthetic id-less state_resync_required on ReplayCursorExpired.
        sessionDeleted.set(false);
        events.clear();
        when(sessions.sessionEvents(eq(TENANT), eq(ACTOR), eq(SESSION), anyLong(), anyInt()))
                .thenThrow(new ReplayCursorExpired(new ReplayWindow(10L, 10L)));
        String resyncConn = initializeHttp();
        try (BufferedReader control = openSse(resyncConn, null, null)) {
            postAcp(resyncConn, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/workspaces/ws-1","mcpServers":[]}}
                    """, 202);
            assertThat(readSse(control).data().at("/result/sessionId").asText()).isEqualTo(SESSION);
            try (BufferedReader sessionStream = openSse(resyncConn, SESSION, null)) {
                SseFrame resync = readSse(sessionStream);
                assertThat(resync.id()).isNull();
                assertThat(resync.data().path("method").asText()).isEqualTo("_qwen/notify");
                assertThat(resync.data().at("/params/kind").asText()).isEqualTo("state_resync_required");
                assertThat(resync.data().at("/params/data/reason").asText()).isEqualTo("replay_cursor_expired");
                assertThatThrownBy(() -> readSse(sessionStream))
                        .hasMessageContaining("ACP stream ended");
            }
        } finally {
            closeHttp(resyncConn);
        }

        // 3. Synthetic id-less stream_error on transient 503 error (no internal detail leakage).
        when(sessions.sessionEvents(eq(TENANT), eq(ACTOR), eq(SESSION), anyLong(), anyInt()))
                .thenThrow(new ManagedAgentException(503, "storage_unavailable", "internal sql detail"));
        String errorConn = initializeHttp();
        try (BufferedReader control = openSse(errorConn, null, null)) {
            postAcp(errorConn, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/workspaces/ws-1","mcpServers":[]}}
                    """, 202);
            assertThat(readSse(control).data().at("/result/sessionId").asText()).isEqualTo(SESSION);
            try (BufferedReader sessionStream = openSse(errorConn, SESSION, null)) {
                SseFrame err = readSse(sessionStream);
                assertThat(err.id()).isNull();
                assertThat(err.data().path("method").asText()).isEqualTo("_qwen/notify");
                assertThat(err.data().at("/params/kind").asText()).isEqualTo("stream_error");
                assertThat(err.data().at("/params/sessionId").asText()).isEqualTo(SESSION);
                assertThat(err.data().at("/params/error").asText()).doesNotContain("internal sql detail");
            }
        } finally {
            closeHttp(errorConn);
        }

        // 4. WebSocket session stream delivers _qwen/notify permission_resolved and state_resync_required.
        events.clear();
        when(sessions.sessionEvents(eq(TENANT), eq(ACTOR), eq(SESSION), anyLong(), anyInt()))
                .thenAnswer(invocation -> {
                    long after = invocation.getArgument(3);
                    List<EventRecord> page = new ArrayList<>();
                    for (EventRecord event : events) {
                        if (event.sequence() > after) {
                            page.add(event);
                        }
                    }
                    return new PublicList<>("list", page, false, null);
                });
        WsCollector wsCollector = new WsCollector();
        WebSocket ws = connectHeaderWs(wsCollector);
        try {
            ws.sendText("""
                    {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}
                    """, true).get(5, TimeUnit.SECONDS);
            wsCollector.nextJson(json);
            ws.sendText("""
                    {"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/workspaces/ws-1","mcpServers":[]}}
                    """, true).get(5, TimeUnit.SECONDS);
            assertThat(wsCollector.nextJson(json).at("/result/sessionId").asText()).isEqualTo(SESSION);
            events.add(event(1L, "action.updated",
                    Map.of("actionId", "act-ws-1", "state", "denied"), false));
            JsonNode wsResolved = wsCollector.nextJson(json);
            assertThat(wsResolved.path("method").asText()).isEqualTo("_qwen/notify");
            assertThat(wsResolved.at("/params/kind").asText()).isEqualTo("permission_resolved");
            assertThat(wsResolved.at("/params/data/requestId").asText()).isEqualTo("act-ws-1");
            assertThat(wsResolved.at("/params/data/state").asText()).isEqualTo("denied");

            events.add(event(2L, "stream.reconciled", Map.of(), false));
            JsonNode wsResync = wsCollector.nextJson(json);
            assertThat(wsResync.path("method").asText()).isEqualTo("_qwen/notify");
            assertThat(wsResync.at("/params/kind").asText()).isEqualTo("state_resync_required");
            assertThat(wsResync.at("/params/data/reason").asText()).isEqualTo("stream_reconciled");
        } finally {
            ws.sendClose(WebSocket.NORMAL_CLOSURE, "done").get(5, TimeUnit.SECONDS);
        }
    }

    private void assertUpgradeRejected(int expectedStatus, String firstProtocol, String... rest) {
        assertThatThrownBy(() -> http.newWebSocketBuilder()
                .subprotocols(firstProtocol, rest)
                .buildAsync(wsUri("/acp"), new WsCollector())
                .get(5, TimeUnit.SECONDS))
                .isInstanceOf(ExecutionException.class)
                .hasCauseInstanceOf(WebSocketHandshakeException.class)
                .satisfies(error -> {
                    WebSocketHandshakeException handshake = (WebSocketHandshakeException) error.getCause();
                    assertThat(handshake.getResponse().statusCode()).isEqualTo(expectedStatus);
                });
    }

    private WebSocket connectHeaderWs(WsCollector collector) throws Exception {
        return http.newWebSocketBuilder()
                .header("X-Qwen-Tenant-Id", TENANT)
                .header("X-Qwen-Actor-Id", ACTOR)
                .buildAsync(wsUri("/acp"), collector)
                .get(5, TimeUnit.SECONDS);
    }

    private String initializeHttp() throws Exception {
        HttpResponse<String> response = postAcp(null, null,
                "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":1}}", 200);
        return response.headers().firstValue("Acp-Connection-Id").orElseThrow();
    }

    private HttpResponse<String> postAcp(String connectionId, String sessionId, String body, int expectedStatus)
            throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(uri("/acp"))
                .header("Content-Type", "application/json")
                .header("X-Qwen-Tenant-Id", TENANT)
                .header("X-Qwen-Actor-Id", ACTOR);
        if (connectionId != null) {
            builder.header("Acp-Connection-Id", connectionId);
        }
        if (sessionId != null) {
            builder.header("Acp-Session-Id", sessionId);
        }
        HttpResponse<String> response = http.send(
                builder.POST(HttpRequest.BodyPublishers.ofString(body)).build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).isEqualTo(expectedStatus);
        return response;
    }

    private BufferedReader openSse(String connectionId, String sessionId, String lastEventId) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(uri("/acp"))
                .header("Accept", "text/event-stream")
                .header("X-Qwen-Tenant-Id", TENANT)
                .header("X-Qwen-Actor-Id", ACTOR)
                .header("Acp-Connection-Id", connectionId);
        if (sessionId != null) {
            builder.header("Acp-Session-Id", sessionId);
        }
        if (lastEventId != null) {
            builder.header("Last-Event-ID", lastEventId);
        }
        HttpResponse<java.io.InputStream> response = http.send(
                builder.GET().build(), HttpResponse.BodyHandlers.ofInputStream());
        assertThat(response.statusCode()).isEqualTo(200);
        return new BufferedReader(new InputStreamReader(response.body(), StandardCharsets.UTF_8));
    }

    private void closeHttp(String connectionId) throws Exception {
        http.send(HttpRequest.newBuilder(uri("/acp"))
                .header("X-Qwen-Tenant-Id", TENANT)
                .header("X-Qwen-Actor-Id", ACTOR)
                .header("Acp-Connection-Id", connectionId)
                .DELETE()
                .build(), HttpResponse.BodyHandlers.discarding());
    }

    private SseFrame readSse(BufferedReader reader) throws IOException {
        String id = null;
        StringBuilder data = new StringBuilder();
        String line;
        while ((line = reader.readLine()) != null) {
            if (line.isEmpty()) {
                if (!data.isEmpty()) {
                    return new SseFrame(id, json.readTree(data.toString()));
                }
                id = null;
                continue;
            }
            if (line.startsWith(":")) {
                continue;
            }
            if (line.startsWith("id:")) {
                id = line.substring(3).trim();
            } else if (line.startsWith("data:")) {
                if (!data.isEmpty()) {
                    data.append('\n');
                }
                data.append(line.substring(5).trim());
            }
        }
        throw new IOException("ACP stream ended before the next frame.");
    }

    private static EventRecord event(long sequence, String type, Map<String, Object> data, boolean terminal) {
        return new EventRecord(TENANT, SESSION, sequence, "event-" + sequence, null, type, data, terminal,
                null, sequence);
    }

    private URI uri(String path) {
        return URI.create("http://127.0.0.1:" + port + path);
    }

    private URI wsUri(String path) {
        return URI.create("ws://127.0.0.1:" + port + path);
    }

    private record SseFrame(String id, JsonNode data) {
    }

    private static final class WsCollector implements WebSocket.Listener {
        private final BlockingQueue<String> messages = new LinkedBlockingQueue<>();
        private final StringBuilder buffer = new StringBuilder();

        @Override
        public void onOpen(WebSocket webSocket) {
            webSocket.request(1);
        }

        @Override
        public CompletionStage<?> onText(WebSocket webSocket, CharSequence data, boolean last) {
            buffer.append(data);
            if (last) {
                messages.add(buffer.toString());
                buffer.setLength(0);
            }
            webSocket.request(1);
            return CompletableFuture.completedFuture(null);
        }

        JsonNode nextJson(ObjectMapper mapper) throws Exception {
            String raw = messages.poll(5, TimeUnit.SECONDS);
            assertThat(raw).as("Expected ACP WebSocket frame").isNotNull();
            return mapper.readTree(raw);
        }
    }
}
