package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.ManagedAcpController;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpWebSocketHandler;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.artifact.ManagedArtifactService;
import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ArtifactAccess;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ArtifactResponse;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicCommandOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicSession;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTask;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTurn;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicWorkspace;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalChangeResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelChangeResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelOption;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelSelection;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellPage;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionApproval;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MessageHandoffPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.UnprojectedTail;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.ManagedActionService;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService.SessionMutationResult;
import com.alibaba.qwen.code.managedagent.session.ManagedSessionDiagnosticsService;
import com.alibaba.qwen.code.managedagent.session.ManagedTaskCancelService;
import com.alibaba.qwen.code.managedagent.session.ManagedTaskService;
import com.alibaba.qwen.code.managedagent.session.SessionLifecycleService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.http.server.ServletServerHttpRequest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.util.ReflectionTestUtils;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.WebSocket;
import java.net.http.WebSocketHandshakeException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.BooleanSupplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "server.address=127.0.0.1",
        "spring.datasource.url=jdbc:h2:mem:managed-acp;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.runtime-broker.enabled=false",
        "qwen.managed-agent.events.poll-interval=10ms"
})
class ManagedAgentAcpIntegrationTest {
    private static final String TENANT = "acp-tenant";
    private static final String ACTOR = "acp-actor";
    private static final String SESSION = "s1";
    private static final String TURN = "turn-1";
    private static final String ACTION = "tool_approval_example";
    private static final String PROMPT = """
            {"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{
             "sessionId":"s1","prompt":[{"type":"text","text":"Run the example"}]}}
            """;
    private final HttpClient http = HttpClient.newHttpClient();
    private final List<EventRecord> events = new CopyOnWriteArrayList<>();
    private SessionRecord sessionRecord;
    @LocalServerPort private int port;
    @Autowired private ObjectMapper json;
    @Autowired @Qualifier("managedJdbcTemplate") private JdbcTemplate jdbc;
    @Autowired private ManagedAcpController acpController;
    @Autowired private ManagedAcpWebSocketHandler wsHandler;
    @MockitoBean private ManagedAgentService sessions;
    @MockitoBean private ManagedActionService actions;
    @MockitoBean private ManagedSessionDiagnosticsService diagnostics;
    @MockitoBean private ManagedArtifactService artifacts;
    @MockitoBean private ManagedTaskService tasks;
    @MockitoBean private ManagedTaskCancelService taskCancels;
    @MockitoBean private SessionLifecycleService lifecycle;

    @BeforeEach
    void stubApplicationBoundary() {
        events.clear();
        sessionRecord = mock(SessionRecord.class);
        when(sessionRecord.lastSequence()).thenAnswer(
                ignored -> events.stream().mapToLong(EventRecord::sequence).max().orElse(0L));
        when(sessions.requireReadableSession(TENANT, ACTOR, SESSION)).thenReturn(sessionRecord);
        when(sessions.createWorkspaceSession(eq(TENANT), eq(ACTOR), anyString(), eq("qwen-code"),
                isNull(), isNull(), isNull(), eq(List.of()), eq(new WorkspaceSelection("ws", "."))))
                .thenReturn(new CommandAdmission(SESSION, null, "active", false));
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(invocation -> {
            events.add(event(1, TURN, "item.output_text.delta", "message-1", Map.of("text", "Before"), false));
            events.add(event(2, null, "action.updated", null, Map.of("actionId", ACTION, "state", "requested"), false));
            return new CommandAdmission(SESSION, TURN, "running", false);
        });
        when(sessions.sessionEvents(eq(TENANT), eq(ACTOR), eq(SESSION), anyLong(), eq(100)))
                .thenAnswer(invocation -> {
                    long after = invocation.getArgument(3);
                    var data = events.stream().filter(event -> event.sequence() > after).toList();
                    return new PublicList<>("list", data, false, null);
                });
    }

    @ParameterizedTest
    @ValueSource(strings = {"allow", "deny"})
    void toolPermissionUsesAnIndependentRpcAndCompletesTheSameTurn(String option) throws Exception {
        stubApproval();
        when(actions.respond(eq(TENANT), eq(ACTOR), eq(SESSION), eq(ACTION), anyString(), eq("permission"),
                any(), eq("policy-1"), eq(option), eq(null), eq(false))).thenAnswer(invocation -> {
                    events.add(event(3, TURN, "item.output_text.delta", "message-1", Map.of("text", "After"), false));
                    events.add(event(4, TURN, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
                    return null;
                });
        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            try (BufferedReader output = stream(connection, SESSION)) {
                post(connection, SESSION, PROMPT, 202);
                assertThat(next(output).at("/params/update/content/text").asText()).isEqualTo("Before");
                var tool = next(output);
                var approval = next(output);
                assertThat(tool.at("/params/update/sessionUpdate").asText()).isEqualTo("tool_call");
                assertThat(approval.path("method").asText()).isEqualTo("session/request_permission");
                assertThat(approval.at("/params/toolCall/toolCallId")).isEqualTo(tool.at("/params/update/toolCallId"));
                assertThat(approval.path("id").isTextual()).isTrue();
                assertThat(approval.at("/params/toolCall/content/0/content/text").asText()).isEqualTo("Example input");
                String reply = """
                        {"jsonrpc":"2.0","id":%s,"result":{"outcome":{"outcome":"selected","optionId":"%s"}}}
                        """.formatted(approval.path("id"), option);
                post(connection, SESSION, reply, 202);
                post(connection, SESSION, reply, 202);
                assertThat(next(output).at("/params/update/content/text").asText()).isEqualTo("After");
                JsonNode terminal = next(output);
                assertThat(terminal.path("id").asInt()).isEqualTo(3);
                assertThat(terminal.at("/result/stopReason").asText()).isEqualTo("end_turn");
            }
        } finally {
            close(connection);
        }
        verify(sessions, times(1)).submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION),
                eq(List.of(new InputBlock("input_text", "Run the example"))));
        verify(actions, times(1)).respond(eq(TENANT), eq(ACTOR), eq(SESSION), eq(ACTION), anyString(), eq("permission"),
                eq(json.getNodeFactory().numberNode(1)), eq("policy-1"), eq(option), eq(null), eq(false));
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void cancelsTheBoundTurnWhileWaitingForApproval(boolean replyToApproval) throws Exception {
        stubApproval();
        when(sessions.cancelTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq(TURN))).thenAnswer(invocation -> {
            events.add(event(3, TURN, "turn.cancelled", null, Map.of(), true));
            return new CommandAdmission(SESSION, TURN, "cancelled", false);
        });
        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            try (BufferedReader output = stream(connection, SESSION)) {
                post(connection, SESSION, PROMPT, 202);
                next(output);
                next(output);
                var approval = next(output);
                assertThat(approval.path("method").asText()).isEqualTo("session/request_permission");
                String cancellation = replyToApproval
                        ? """
                          {"jsonrpc":"2.0","id":%s,"result":{"outcome":{"outcome":"cancelled"}}}
                          """.formatted(approval.path("id"))
                        : "{\"jsonrpc\":\"2.0\",\"method\":\"session/cancel\",\"params\":{\"sessionId\":\"s1\"}}";
                post(connection, SESSION, cancellation, 202);
                JsonNode terminal = next(output);
                assertThat(terminal.path("id").asInt()).isEqualTo(3);
                assertThat(terminal.at("/result/stopReason").asText()).isEqualTo("cancelled");
            }
        } finally {
            close(connection);
        }
        verify(actions, never()).respond(anyString(), anyString(), anyString(), anyString(),
                anyString(), anyString(), any(), anyString(), anyString(), any(), org.mockito.ArgumentMatchers.anyBoolean());
    }

    @Test
    void loadsEveryPageBeforeReplyOnConnectionStreamAndScopesConnectionToActor() throws Exception {
        PublicSession session = mock(PublicSession.class);
        when(session.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(session);
        var user = item("input-1", "input_text", "Historic question", 1);
        var agent = item("output-1", "output_text", "Historic answer", 2);
        when(sessions.listPublicItemsForHandoff(TENANT, ACTOR, SESSION, null, 50))
                .thenThrow(new ManagedAgentException(503, "message_projection_pending",
                        "Retry after pending messages have been projected."))
                .thenReturn(handoffPage(List.of(user), true, "page-2", 2));
        when(sessions.listPublicItemsForHandoff(TENANT, ACTOR, SESSION, "page-2", 50))
                .thenReturn(handoffPage(List.of(agent), false, null, 2));
        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            var foreign = request(connection, null, "other-actor").DELETE().build();
            assertThat(http.send(foreign, HttpResponse.BodyHandlers.discarding()).statusCode()).isEqualTo(404);
            post(connection, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/load","params":{
                     "sessionId":"s1","cwd":"/workspaces/ws","mcpServers":[]}}
                    """, 202);
            assertThat(next(control).at("/params/update/content/text").asText()).isEqualTo("Historic question");
            assertThat(next(control).at("/params/update/content/text").asText()).isEqualTo("Historic answer");
            assertThat(next(control).path("id").asInt()).isEqualTo(2);
            try (BufferedReader output = stream(connection, SESSION)) {
                assertThat(output).isNotNull();
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void transcriptRetractionClosesTheStreamWithoutCancellingTheAdmittedTurn() throws Exception {
        stubApproval();
        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            try (BufferedReader output = stream(connection, SESSION)) {
                post(connection, SESSION, PROMPT, 202);
                next(output);
                next(output);
                assertThat(next(output).path("method").asText()).isEqualTo("session/request_permission");
                events.add(event(3, null, "stream.reconciled", null, Map.of(), false));
                JsonNode resync = next(output);
                assertThat(resync.path("method").asText()).isEqualTo("_qwen/notify");
                assertThat(resync.at("/params/kind").asText()).isEqualTo("state_resync_required");
                assertThat(resync.at("/params/data/sessionId").asText()).isEqualTo(SESSION);
                assertThat(resync.at("/params/data/reason").asText()).isEqualTo("stream_reconciled");
                assertThatThrownBy(() -> next(output)).hasRootCauseMessage("ACP stream ended before the next frame.");
            }
        } finally {
            close(connection);
        }
        verify(sessions, never()).cancelTurn(anyString(), anyString(), anyString(), anyString(), anyString());
    }

    @Test
    void resumesDetachedSessionStreamWithinGraceUsingLastEventId() throws Exception {
        stubApproval();
        when(actions.respond(eq(TENANT), eq(ACTOR), eq(SESSION), eq(ACTION), anyString(), eq("permission"),
                any(), eq("policy-1"), eq("allow"), isNull(), eq(false))).thenAnswer(invocation -> {
                    events.add(event(3, TURN, "item.output_text.delta", "message-1", Map.of("text", "After resume"), false));
                    events.add(event(4, TURN, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
                    return null;
                });
        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            String lastId;
            String approvalRpcId;
            try (BufferedReader first = stream(connection, SESSION)) {
                post(connection, SESSION, PROMPT, 202);
                var delta = nextEvent(first);
                assertThat(delta.id()).isEqualTo("100");
                assertThat(delta.payload().at("/params/update/content/text").asText()).isEqualTo("Before");
                var tool = nextEvent(first);
                assertThat(tool.id()).isEqualTo("200");
                var approval = nextEvent(first);
                assertThat(approval.id()).isEqualTo("201");
                approvalRpcId = approval.payload().path("id").asText();
                lastId = approval.id();
                // Drop the SSE socket while the Turn waits on approval.
            }
            // Invalid Last-Event-ID is refused with 400; out-of-range returns 410.
            assertThat(streamResponse(connection, SESSION, "not-a-number").statusCode()).isEqualTo(400);
            assertThat(streamResponse(connection, SESSION, "999").statusCode()).isEqualTo(410);
            // Submit the approval while detached; reply and deltas replay from persistent MA events.
            String reply = """
                    {"jsonrpc":"2.0","id":"%s","result":{"outcome":{"outcome":"selected","optionId":"allow"}}}
                    """.formatted(approvalRpcId);
            post(connection, SESSION, reply, 202);
            try (BufferedReader resumed = stream(connection, SESSION, lastId)) {
                var after = nextEvent(resumed);
                assertThat(after.id()).isEqualTo("300");
                assertThat(after.payload().at("/params/update/content/text").asText()).isEqualTo("After resume");
                var terminal = nextEvent(resumed);
                assertThat(terminal.id()).isEqualTo("402");
                assertThat(terminal.payload().path("id").asInt()).isEqualTo(3);
                assertThat(terminal.payload().at("/result/stopReason").asText()).isEqualTo("end_turn");
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void sessionLoadAdoptsActiveTurnAndPendingApprovalOnANewConnection() throws Exception {
        PublicSession session = mock(PublicSession.class);
        when(session.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(session);
        var user = item("input-1", "input_text", "Continue after reload", 1);
        when(sessions.listPublicItemsForHandoff(TENANT, ACTOR, SESSION, null, 50))
                .thenReturn(handoffPage(List.of(user), false, null, 2));
        when(sessions.listPublicTurns(TENANT, ACTOR, SESSION, null, 20))
                .thenReturn(new PublicList<>("list", List.of(
                        new PublicTurn(TURN, "agent.turn", SESSION, "input-1", "running", 1L, null, null)),
                        false, null));
        JsonNode pendingAction = json.readTree("""
                {"actionId":"tool_approval_example","turnId":"turn-1","state":"requested","kind":"permission",
                 "functionCallId":"call-1","toolName":"run_shell_command","inputRevision":1,"policyRevision":"policy-1",
                 "inputPreview":{"text":"Example input","truncated":false,"byteLength":13},
                 "options":[{"id":"allow","label":"Allow"},{"id":"deny","label":"Deny"}]}
                """);
        when(actions.listWebShell(TENANT, ACTOR, SESSION, null, 32))
                .thenReturn(new WebShellPage<>(List.of(pendingAction), null, false));
        when(actions.get(TENANT, ACTOR, SESSION, ACTION, true)).thenReturn(pendingAction);
        when(actions.respond(eq(TENANT), eq(ACTOR), eq(SESSION), eq(ACTION), anyString(), eq("permission"),
                any(), eq("policy-1"), eq("allow"), isNull(), eq(false))).thenAnswer(invocation -> {
                    events.add(event(3, TURN, "item.output_text.delta", "message-1", Map.of("text", "Resumed!"), false));
                    events.add(event(4, TURN, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
                    return null;
                });

        String connection = initializeWithNotices();
        try (BufferedReader control = stream(connection, null)) {
            post(connection, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/load","params":{
                     "sessionId":"s1","cwd":"/workspaces/ws","mcpServers":[]}}
                    """, 202);
            assertThat(next(control).at("/params/update/content/text").asText()).isEqualTo("Continue after reload");
            JsonNode loadReply = next(control);
            assertThat(loadReply.path("id").asInt()).isEqualTo(2);
            assertThat(loadReply.at("/result/_meta/qwen/activeTurn").asBoolean()).isTrue();
            try (BufferedReader output = stream(connection, SESSION)) {
                var tool = next(output);
                var approval = next(output);
                assertThat(tool.at("/params/update/sessionUpdate").asText()).isEqualTo("tool_call");
                assertThat(approval.path("method").asText()).isEqualTo("session/request_permission");
                String reply = """
                        {"jsonrpc":"2.0","id":%s,"result":{"outcome":{"outcome":"selected","optionId":"allow"}}}
                        """.formatted(approval.path("id"));
                post(connection, SESSION, reply, 202);
                assertThat(next(output).at("/params/update/content/text").asText()).isEqualTo("Resumed!");
                JsonNode settled = next(output);
                assertThat(settled.at("/params/update/sessionUpdate").asText()).isEqualTo("notice");
                assertThat(settled.at("/params/update/_meta/qwen/adoptedTurnSettled/status").asText())
                        .isEqualTo("completed");
                assertThat(settled.at("/params/update/_meta/qwen/adoptedTurnSettled/stopReason").asText())
                        .isEqualTo("end_turn");
            }
        } finally {
            close(connection);
        }
        verify(actions, times(1)).respond(eq(TENANT), eq(ACTOR), eq(SESSION), eq(ACTION), anyString(), eq("permission"),
                eq(json.getNodeFactory().numberNode(1)), eq("policy-1"), eq("allow"), isNull(), eq(false));
    }

    @Test
    void cancelsAnAdoptedActiveTurnViaSessionCancel() throws Exception {
        PublicSession session = mock(PublicSession.class);
        when(session.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(session);
        when(sessions.listPublicItemsForHandoff(TENANT, ACTOR, SESSION, null, 50))
                .thenReturn(handoffPage(List.of(), false, null, 0));
        when(sessions.listPublicTurns(TENANT, ACTOR, SESSION, null, 20))
                .thenReturn(new PublicList<>("list", List.of(
                        new PublicTurn(TURN, "agent.turn", SESSION, "input-1", "running", 1L, null, null)),
                        false, null));
        when(sessions.cancelTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq(TURN))).thenAnswer(invocation -> {
            events.add(event(1, TURN, "turn.cancelled", null, Map.of(), true));
            return new CommandAdmission(SESSION, TURN, "cancelled", false);
        });

        String connection = initializeWithNotices();
        try (BufferedReader control = stream(connection, null)) {
            post(connection, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/load","params":{
                     "sessionId":"s1","cwd":"/workspaces/ws","mcpServers":[]}}
                    """, 202);
            assertThat(next(control).at("/result/_meta/qwen/activeTurn").asBoolean()).isTrue();
            try (BufferedReader output = stream(connection, SESSION)) {
                post(connection, SESSION,
                        "{\"jsonrpc\":\"2.0\",\"method\":\"session/cancel\",\"params\":{\"sessionId\":\"s1\"}}", 202);
                JsonNode settled = next(output);
                assertThat(settled.at("/params/update/_meta/qwen/adoptedTurnSettled/status").asText())
                        .isEqualTo("cancelled");
            }
        } finally {
            close(connection);
        }
        verify(sessions, times(1)).cancelTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq(TURN));
    }

    @Test
    void recoversStaleAdmittingPromptEvenWithFreshGmtModifiedAndCancelsOrphanedLateTurn() throws Exception {
        CountDownLatch slowSubmitEntered = new CountDownLatch(1);
        CountDownLatch allowSlowSubmitReturn = new CountDownLatch(1);
        AtomicInteger calls = new AtomicInteger();
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(invocation -> {
            if (calls.incrementAndGet() == 1) {
                slowSubmitEntered.countDown();
                allowSlowSubmitReturn.await(10, TimeUnit.SECONDS);
                return new CommandAdmission(SESSION, "turn-orphan", "running", false);
            }
            events.add(event(1, "turn-2", "item.output_text.delta", "m-2", Map.of("text", "Recovered"), false));
            events.add(event(2, "turn-2", "turn.completed", null, Map.of("stopReason", "end_turn"), true));
            return new CommandAdmission(SESSION, "turn-2", "running", false);
        });

        String connection = initialize();
        String hash = DigestUtils.sha256Hex(connection);
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            try (BufferedReader output = stream(connection, SESSION)) {
                try (var submitter = Executors.newVirtualThreadPerTaskExecutor()) {
                    var slowPost = submitter.submit(() -> post(connection, SESSION, PROMPT, 202));
                    assertThat(slowSubmitEntered.await(5, TimeUnit.SECONDS)).isTrue();
                    // Backdate ONLY prompt_admitted_at while keeping gmt_modified fresh (simulating lease renew).
                    jdbc.update("UPDATE ma_acp_session_binding SET prompt_admitted_at = 1"
                                    + " WHERE connection_hash = ? AND session_id = ?",
                            hash, SESSION);
                    JsonNode timedOut = next(output);
                    assertThat(timedOut.path("id").asInt()).isEqualTo(3);
                    assertThat(timedOut.at("/error/data/code").asText()).isEqualTo("acp_request_failed");
                    allowSlowSubmitReturn.countDown();
                    slowPost.get(5, TimeUnit.SECONDS);
                }
                // Next prompt succeeds immediately after ADMITTING timeout recovery.
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{
                         "sessionId":"s1","prompt":[{"type":"text","text":"After recovery"}]}}
                        """, 202);
                assertThat(next(output).at("/params/update/content/text").asText()).isEqualTo("Recovered");
                JsonNode done = next(output);
                assertThat(done.path("id").asInt()).isEqualTo(4);
                assertThat(done.at("/result/stopReason").asText()).isEqualTo("end_turn");
            }
        } finally {
            allowSlowSubmitReturn.countDown();
            close(connection);
        }
        verify(sessions, times(1)).cancelTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq("turn-orphan"));
    }

    @Test
    void consecutivePromptErrorsStayWithinStrideAndDoNotSuppressNextEvent() throws Exception {
        AtomicInteger calls = new AtomicInteger();
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(invocation -> {
            int attempt = calls.incrementAndGet();
            if (attempt <= 2) {
                throw new ManagedAgentException(409, "turn_busy", "Busy " + attempt);
            }
            events.add(event(1, TURN, "item.output_text.delta", "m-1", Map.of("text", "Unblocked"), false));
            events.add(event(2, TURN, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
            return new CommandAdmission(SESSION, TURN, "running", false);
        });

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            try (BufferedReader output = stream(connection, SESSION)) {
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":10,"method":"session/prompt","params":{
                         "sessionId":"s1","prompt":[{"type":"text","text":"err 1"}]}}
                        """, 202);
                SseFrame err1 = nextEvent(output);
                assertThat(err1.id()).isEqualTo("67");
                assertThat(err1.payload().path("id").asInt()).isEqualTo(10);

                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":11,"method":"session/prompt","params":{
                         "sessionId":"s1","prompt":[{"type":"text","text":"err 2"}]}}
                        """, 202);
                SseFrame err2 = nextEvent(output);
                assertThat(err2.id()).isEqualTo("68");
                assertThat(err2.payload().path("id").asInt()).isEqualTo(11);

                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":12,"method":"session/prompt","params":{
                         "sessionId":"s1","prompt":[{"type":"text","text":"ok 3"}]}}
                        """, 202);
                SseFrame delta = nextEvent(output);
                assertThat(delta.id()).isEqualTo("100");
                assertThat(delta.payload().at("/params/update/content/text").asText()).isEqualTo("Unblocked");
                SseFrame terminal = nextEvent(output);
                assertThat(terminal.id()).isEqualTo("202");
                assertThat(terminal.payload().path("id").asInt()).isEqualTo(12);
                assertThat(terminal.payload().at("/result/stopReason").asText()).isEqualTo("end_turn");
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void adoptedReconnectDoesNotSkipRemainingPendingApprovalAfterEarlierOneIsAnsweredExternally() throws Exception {
        when(sessionRecord.lastSequence()).thenReturn(2L);
        PublicSession session = mock(PublicSession.class);
        when(session.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(session);
        when(sessions.listPublicItemsForHandoff(TENANT, ACTOR, SESSION, null, 50))
                .thenReturn(handoffPage(List.of(), false, null, 2));
        when(sessions.listPublicTurns(TENANT, ACTOR, SESSION, null, 20))
                .thenReturn(new PublicList<>("list", List.of(
                        new PublicTurn(TURN, "agent.turn", SESSION, "input-1", "running", 1L, null, null)),
                        false, null));
        JsonNode a2 = permissionNode("act-2", "call-2");
        JsonNode a1 = permissionNode("act-1", "call-1");
        JsonNode a0 = permissionNode("act-0", "call-0");
        AtomicReference<List<JsonNode>> listed = new AtomicReference<>(List.of(a0, a1, a2));
        when(actions.listWebShell(TENANT, ACTOR, SESSION, null, 32))
                .thenAnswer(ignored -> new WebShellPage<>(listed.get(), null, false));
        when(actions.get(TENANT, ACTOR, SESSION, "act-0", true)).thenReturn(a0);
        when(actions.respond(eq(TENANT), eq(ACTOR), eq(SESSION), eq("act-0"), anyString(), eq("permission"),
                any(), eq("policy-1"), eq("allow"), isNull(), eq(false))).thenAnswer(ignored -> {
                    events.add(event(3, TURN, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
                    return null;
                });

        String connection = initializeWithNotices();
        try (BufferedReader control = stream(connection, null)) {
            post(connection, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/load","params":{
                     "sessionId":"s1","cwd":"/workspaces/ws","mcpServers":[]}}
                    """, 202);
            assertThat(next(control).at("/result/_meta/qwen/activeTurn").asBoolean()).isTrue();
            String lastIdBeforeDrop;
            try (BufferedReader first = stream(connection, SESSION)) {
                nextEvent(first); // a2 tool
                nextEvent(first); // a2 perm (+3)
                nextEvent(first); // a1 tool
                lastIdBeforeDrop = nextEvent(first).id(); // a1 perm (+5)
            }
            // While disconnected, a2 was answered elsewhere, shifting [a1, a0] left.
            listed.set(List.of(a0, a1));
            try (BufferedReader resumed = stream(connection, SESSION, lastIdBeforeDrop)) {
                boolean sawA0 = false;
                for (int reads = 0; reads < 6 && !sawA0; reads++) {
                    JsonNode frame = next(resumed);
                    if ("session/request_permission".equals(frame.path("method").asText())
                            && "permission-act-0".equals(frame.path("id").asText())) {
                        sawA0 = true;
                    }
                }
                assertThat(sawA0).isTrue();
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":"permission-act-0",
                         "result":{"outcome":{"outcome":"selected","optionId":"allow"}}}
                        """, 202);
                JsonNode settled = next(resumed);
                assertThat(settled.at("/params/update/_meta/qwen/adoptedTurnSettled/status").asText())
                        .isEqualTo("completed");
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void sessionLoadTransientErrorAfterFirstPagePreservesConnectionForLastEventIdResume() throws Exception {
        PublicSession session = mock(PublicSession.class);
        when(session.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(session);
        when(sessions.listPublicTurns(TENANT, ACTOR, SESSION, null, 20))
                .thenReturn(new PublicList<>("list", List.of(), false, null));
        ItemRecord first = item("item-1", "input_text", "Page 1", 1);
        ItemRecord second = item("item-2", "input_text", "Page 2", 2);
        when(sessions.listPublicItemsForHandoff(TENANT, ACTOR, SESSION, null, 50))
                .thenReturn(handoffPage(List.of(first), true, "p2", 2));
        AtomicInteger page2Attempts = new AtomicInteger();
        when(sessions.listPublicItemsForHandoff(TENANT, ACTOR, SESSION, "p2", 50)).thenAnswer(ignored -> {
            if (page2Attempts.incrementAndGet() == 1) {
                throw new ManagedAgentException(503, "storage_unavailable", "Transient projection error");
            }
            return handoffPage(List.of(second), false, null, 2);
        });

        String connection = initialize();
        try {
            String page1EventId;
            try (BufferedReader control1 = stream(connection, null)) {
                post(connection, null, """
                        {"jsonrpc":"2.0","id":2,"method":"session/load","params":{
                         "sessionId":"s1","cwd":"/workspaces/ws","mcpServers":[]}}
                        """, 202);
                SseFrame frame1 = nextEvent(control1);
                assertThat(frame1.payload().at("/params/update/content/text").asText()).isEqualTo("Page 1");
                page1EventId = frame1.id();
                // Transient 503 closes only the current SSE response, NOT the connection.
                assertThatThrownBy(() -> nextEvent(control1))
                        .hasRootCauseMessage("ACP stream ended before the next frame.");
            }
            // Resuming with Last-Event-ID succeeds (200, not 404), skips Page 1, and finishes Page 2 + load result.
            try (BufferedReader control2 = stream(connection, null, page1EventId)) {
                assertThat(next(control2).at("/params/update/content/text").asText()).isEqualTo("Page 2");
                JsonNode loadReply = next(control2);
                assertThat(loadReply.path("id").asInt()).isEqualTo(2);
                assertThat(loadReply.has("result")).isTrue();
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void adoptedMidWindowResumeWith32PendingApprovalsDeliversAllRemainingPermissions() throws Exception {
        when(sessionRecord.lastSequence()).thenReturn(2L);
        PublicSession session = mock(PublicSession.class);
        when(session.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(session);
        when(sessions.listPublicItemsForHandoff(TENANT, ACTOR, SESSION, null, 50))
                .thenReturn(handoffPage(List.of(), false, null, 2));
        when(sessions.listPublicTurns(TENANT, ACTOR, SESSION, null, 20))
                .thenReturn(new PublicList<>("list", List.of(
                        new PublicTurn(TURN, "agent.turn", SESSION, "input-1", "running", 1L, null, null)),
                        false, null));
        // listWebShell returns newest-first; surfacePendingActions reverses it to chronological act-0..act-31.
        List<JsonNode> allDescending = new ArrayList<>();
        for (int index = 31; index >= 0; index--) {
            allDescending.add(permissionNode("act-" + index, "call-" + index));
        }
        AtomicReference<List<JsonNode>> listed = new AtomicReference<>(List.copyOf(allDescending));
        when(actions.listWebShell(TENANT, ACTOR, SESSION, null, 32))
                .thenAnswer(ignored -> new WebShellPage<>(listed.get(), null, false));

        String connection = initializeWithNotices();
        try (BufferedReader control = stream(connection, null)) {
            post(connection, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/load","params":{
                     "sessionId":"s1","cwd":"/workspaces/ws","mcpServers":[]}}
                    """, 202);
            assertThat(next(control).at("/result/_meta/qwen/activeTurn").asBoolean()).isTrue();

            Set<String> receivedPermissions = new HashSet<>();
            long prevId = 0L;
            String resumeId;
            try (BufferedReader first = stream(connection, SESSION)) {
                // Read 39 adopt frames: act-0..act-18 (tool+perm = 38) + act-19 tool (id=240).
                SseFrame last = null;
                for (int reads = 0; reads < 39; reads++) {
                    last = nextEvent(first);
                    long frameId = Long.parseLong(last.id());
                    assertThat(frameId).isGreaterThan(prevId);
                    prevId = frameId;
                    if ("session/request_permission".equals(last.payload().path("method").asText())) {
                        receivedPermissions.add(last.payload().path("id").asText());
                    }
                }
                assertThat(receivedPermissions).hasSize(19);
                assertThat(last.id()).isEqualTo("240");
                resumeId = last.id();
            }

            // Simulate act-0..act-2 answered externally while disconnected; remaining act-19..act-31 must still arrive.
            listed.set(allDescending.subList(0, 29));
            try (BufferedReader resumed = stream(connection, SESSION, resumeId)) {
                // Remaining frames: act-19 perm (241) + act-20..act-31 tool+perm (24 frames) = 25 frames.
                for (int reads = 0; reads < 25; reads++) {
                    SseFrame frame = nextEvent(resumed);
                    long frameId = Long.parseLong(frame.id());
                    assertThat(frameId).isGreaterThan(prevId);
                    assertThat(frameId).isLessThanOrEqualTo(265L);
                    prevId = frameId;
                    if ("session/request_permission".equals(frame.payload().path("method").asText())) {
                        assertThat(receivedPermissions.add(frame.payload().path("id").asText())).isTrue();
                    }
                }
                assertThat(receivedPermissions).hasSize(32);
                assertThat(prevId).isEqualTo(265L);
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void adoptedMidWindowResumeRefetchesPersistedPermissionsEvictedByNewerActions() throws Exception {
        when(sessionRecord.lastSequence()).thenReturn(2L);
        PublicSession session = mock(PublicSession.class);
        when(session.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(session);
        when(sessions.listPublicItemsForHandoff(TENANT, ACTOR, SESSION, null, 50))
                .thenReturn(handoffPage(List.of(), false, null, 2));
        when(sessions.listPublicTurns(TENANT, ACTOR, SESSION, null, 20))
                .thenReturn(new PublicList<>("list", List.of(
                        new PublicTurn(TURN, "agent.turn", SESSION, "input-1", "running", 1L, null, null)),
                        false, null));
        List<JsonNode> initialDescending = new ArrayList<>();
        for (int index = 31; index >= 0; index--) {
            initialDescending.add(permissionNode("act-" + index, "call-" + index));
        }
        AtomicReference<List<JsonNode>> listed = new AtomicReference<>(List.copyOf(initialDescending));
        when(actions.listWebShell(TENANT, ACTOR, SESSION, null, 32))
                .thenAnswer(ignored -> new WebShellPage<>(listed.get(), null, false));
        when(actions.get(TENANT, ACTOR, SESSION, "act-0", true)).thenReturn(json.readTree("""
                {"actionId":"act-0","turnId":"turn-1","state":"completed","kind":"permission",
                 "functionCallId":"call-0","toolName":"run_shell_command","inputRevision":1,"policyRevision":"policy-1",
                 "options":[{"id":"allow","label":"Allow"}]}
                """));
        when(actions.get(TENANT, ACTOR, SESSION, "act-1", true))
                .thenThrow(new ManagedAgentException(404, "action_not_found", "The Action was not found."));
        when(actions.get(TENANT, ACTOR, SESSION, "act-2", true)).thenReturn(json.readTree("""
                {"actionId":"act-2","turnId":"turn-1","state":"completed","kind":"permission",
                 "functionCallId":"call-2","toolName":"run_shell_command","inputRevision":1,"policyRevision":"policy-1",
                 "options":[{"id":"allow","label":"Allow"}]}
                """));
        for (int index = 3; index <= 14; index++) {
            when(actions.get(TENANT, ACTOR, SESSION, "act-" + index, true))
                    .thenReturn(permissionNode("act-" + index, "call-" + index));
        }

        String connection = initializeWithNotices();
        try (BufferedReader control = stream(connection, null)) {
            post(connection, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/load","params":{
                     "sessionId":"s1","cwd":"/workspaces/ws","mcpServers":[]}}
                    """, 202);
            assertThat(next(control).at("/result/_meta/qwen/activeTurn").asBoolean()).isTrue();

            Set<String> receivedPermissions = new HashSet<>();
            long prevId = 0L;
            String resumeId;
            try (BufferedReader first = stream(connection, SESSION)) {
                // Read 20 adopt frames: act-0..act-9 (tool+perm each -> last id 221).
                SseFrame last = null;
                for (int reads = 0; reads < 20; reads++) {
                    last = nextEvent(first);
                    long frameId = Long.parseLong(last.id());
                    assertThat(frameId).isGreaterThan(prevId);
                    prevId = frameId;
                    if ("session/request_permission".equals(last.payload().path("method").asText())) {
                        receivedPermissions.add(last.payload().path("id").asText());
                    }
                }
                assertThat(receivedPermissions).hasSize(10);
                assertThat(last.id()).isEqualTo("221");
                resumeId = last.id();
            }

            // While disconnected, 15 new requested actions slide the newest-32 page to act-46..act-15,
            // evicting still-requested undelivered permissions act-10..act-14.
            List<JsonNode> slidDescending = new ArrayList<>();
            for (int index = 46; index >= 15; index--) {
                slidDescending.add(permissionNode("act-" + index, "call-" + index));
            }
            listed.set(List.copyOf(slidDescending));
            try (BufferedReader resumed = stream(connection, SESSION, resumeId)) {
                // Remaining frames: act-10..act-31 (22 permissions x 2 frames = 44 frames, ids 222..265).
                for (int reads = 0; reads < 44; reads++) {
                    SseFrame frame = nextEvent(resumed);
                    long frameId = Long.parseLong(frame.id());
                    assertThat(frameId).isGreaterThan(prevId);
                    assertThat(frameId).isLessThanOrEqualTo(265L);
                    prevId = frameId;
                    if ("session/request_permission".equals(frame.payload().path("method").asText())) {
                        assertThat(receivedPermissions.add(frame.payload().path("id").asText())).isTrue();
                    }
                }
                assertThat(receivedPermissions).hasSize(32);
                assertThat(prevId).isEqualTo(265L);
            }
            for (int index = 10; index <= 14; index++) {
                verify(actions).get(TENANT, ACTOR, SESSION, "act-" + index, true);
            }
            verify(actions, never()).get(TENANT, ACTOR, SESSION, "act-15", true);
        } finally {
            close(connection);
        }
    }

    @Test
    void adoptedResumeRefetchesPersistedPermissionsWhenLatestPageHasOnlyQuestions() throws Exception {
        when(sessionRecord.lastSequence()).thenReturn(2L);
        PublicSession session = mock(PublicSession.class);
        when(session.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(session);
        when(sessions.listPublicItemsForHandoff(TENANT, ACTOR, SESSION, null, 50))
                .thenReturn(handoffPage(List.of(), false, null, 2));
        when(sessions.listPublicTurns(TENANT, ACTOR, SESSION, null, 20))
                .thenReturn(new PublicList<>("list", List.of(
                        new PublicTurn(TURN, "agent.turn", SESSION, "input-1", "running", 1L, null, null)),
                        false, null));
        JsonNode questionAction = json.readTree("""
                {"actionId":"q-1","turnId":"turn-1","state":"requested","kind":"question",
                 "functionCallId":"call-q1","toolName":"ask_user_question","inputRevision":1,"policyRevision":"policy-1"}
                """);
        AtomicReference<WebShellPage<JsonNode>> firstPage = new AtomicReference<>(new WebShellPage<>(
                List.of(questionAction, permissionNode("act-1", "call-1")), "p2", true));
        when(actions.listWebShell(TENANT, ACTOR, SESSION, null, 32)).thenAnswer(ignored -> firstPage.get());
        when(actions.listWebShell(TENANT, ACTOR, SESSION, "p2", 32))
                .thenReturn(new WebShellPage<>(List.of(permissionNode("act-0", "call-0")), null, false));
        when(actions.get(TENANT, ACTOR, SESSION, "act-0", true)).thenReturn(permissionNode("act-0", "call-0"));
        when(actions.get(TENANT, ACTOR, SESSION, "act-1", true)).thenReturn(permissionNode("act-1", "call-1"));

        String connection = initializeWithNotices();
        try (BufferedReader control = stream(connection, null)) {
            post(connection, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/load","params":{
                     "sessionId":"s1","cwd":"/workspaces/ws","mcpServers":[]}}
                    """, 202);
            assertThat(next(control).at("/result/_meta/qwen/activeTurn").asBoolean()).isTrue();

            String resumeId;
            try (BufferedReader first = stream(connection, SESSION)) {
                SseFrame tool0 = nextEvent(first);
                SseFrame perm0 = nextEvent(first);
                assertThat(tool0.id()).isEqualTo("202");
                assertThat(perm0.id()).isEqualTo("203");
                assertThat(perm0.payload().path("id").asText()).isEqualTo("permission-act-0");
                resumeId = perm0.id();
            }

            // On resume, the newest page holds only non-permission question actions (candidateIds is empty).
            firstPage.set(new WebShellPage<>(List.of(questionAction), null, false));
            try (BufferedReader resumed = stream(connection, SESSION, resumeId)) {
                SseFrame tool1 = nextEvent(resumed);
                SseFrame perm1 = nextEvent(resumed);
                assertThat(tool1.id()).isEqualTo("204");
                assertThat(perm1.id()).isEqualTo("205");
                assertThat(perm1.payload().path("id").asText()).isEqualTo("permission-act-1");
            }
            verify(actions).get(TENANT, ACTOR, SESSION, "act-1", true);
        } finally {
            close(connection);
        }
    }

    @Test
    void sessionLoad404AfterFirstPageFailsRequestWithoutClosingConnection() throws Exception {
        PublicSession session = mock(PublicSession.class);
        when(session.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(session);
        ItemRecord first = item("item-1", "input_text", "Page 1", 1);
        when(sessions.listPublicItemsForHandoff(TENANT, ACTOR, SESSION, null, 50))
                .thenReturn(handoffPage(List.of(first), true, "p2", 2));
        when(sessions.listPublicItemsForHandoff(TENANT, ACTOR, SESSION, "p2", 50))
                .thenThrow(new ManagedAgentException(404, "session_not_found", "The Session was deleted."));

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            post(connection, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/load","params":{
                     "sessionId":"s1","cwd":"/workspaces/ws","mcpServers":[]}}
                    """, 202);
            assertThat(next(control).at("/params/update/content/text").asText()).isEqualTo("Page 1");
            JsonNode errorReply = next(control);
            assertThat(errorReply.path("id").asInt()).isEqualTo(2);
            assertThat(errorReply.at("/error/data/code").asText()).isEqualTo("session_not_found");

            // Connection remains open and serves a subsequent session/new on the same control stream.
            post(connection, null, """
                    {"jsonrpc":"2.0","id":9,"method":"session/new","params":{"cwd":"/workspaces/ws","mcpServers":[]}}
                    """, 202);
            JsonNode created = next(control);
            assertThat(created.path("id").asInt()).isEqualTo(9);
            assertThat(created.at("/result/sessionId").asText()).isEqualTo(SESSION);
        } finally {
            close(connection);
        }
    }

    @Test
    void sessionNewLateAdmissionAfterTimeoutUnbindsOrphanedSession() throws Exception {
        CountDownLatch started = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        CountDownLatch finished = new CountDownLatch(1);
        when(sessions.createWorkspaceSession(eq(TENANT), eq(ACTOR), anyString(), eq("qwen-code"),
                isNull(), isNull(), isNull(), eq(List.of()), eq(new WorkspaceSelection("ws", "."))))
                .thenAnswer(ignored -> {
                    started.countDown();
                    assertThat(release.await(10, TimeUnit.SECONDS)).isTrue();
                    return new CommandAdmission("s-orphan", null, "active", false);
                });

        String connection = initialize();
        String hash = DigestUtils.sha256Hex(connection);
        try (BufferedReader control = stream(connection, null)) {
            Thread caller = Thread.startVirtualThread(() -> {
                try {
                    post(connection, null, """
                            {"jsonrpc":"2.0","id":2,"method":"session/new",
                             "params":{"cwd":"/workspaces/ws","mcpServers":[]}}
                            """, 202);
                } catch (Exception ignored) {
                    // Handled by assertions below.
                } finally {
                    finished.countDown();
                }
            });
            assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
            jdbc.update("UPDATE ma_acp_control_request SET gmt_modified = gmt_modified - 20000"
                    + " WHERE connection_hash = ? AND method = 'session/new'", hash);
            JsonNode timeoutError = next(control);
            assertThat(timeoutError.path("id").asInt()).isEqualTo(2);
            assertThat(timeoutError.at("/error/data/code").asText()).isEqualTo("acp_request_failed");

            release.countDown();
            assertThat(finished.await(5, TimeUnit.SECONDS)).isTrue();
            caller.join(5000L);
            Integer bindings = jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_acp_session_binding WHERE connection_hash = ? AND session_id = 's-orphan'",
                    Integer.class, hash);
            assertThat(bindings).isZero();
        } finally {
            release.countDown();
            close(connection);
        }
    }

    @Test
    void resumedStreamPromptErrorStaysStrictlyAboveLastEventId() throws Exception {
        AtomicInteger submits = new AtomicInteger();
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(ignored -> {
            if (submits.incrementAndGet() == 1) {
                events.add(event(7, TURN, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
                return new CommandAdmission(SESSION, TURN, "running", false);
            }
            throw new ManagedAgentException(400, "invalid_request", "Bad prompt after resume.");
        });

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            String lastId;
            try (BufferedReader first = stream(connection, SESSION)) {
                post(connection, SESSION, PROMPT, 202);
                SseFrame completed = nextEvent(first);
                assertThat(completed.id()).isEqualTo("702");
                lastId = completed.id();
            }
            // Fail a prompt while disconnected so the resumed loop enters ERROR directly at eventCursor=6.
            post(connection, SESSION, """
                    {"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{
                     "sessionId":"s1","prompt":[{"type":"text","text":"Fail while disconnected"}]}}
                    """, 202);
            String hash = DigestUtils.sha256Hex(connection);
            for (int poll = 0; poll < 50; poll++) {
                String state = jdbc.queryForObject(
                        "SELECT prompt_state FROM ma_acp_session_binding WHERE connection_hash = ? AND session_id = ?",
                        String.class, hash, SESSION);
                if ("ERROR".equals(state)) {
                    break;
                }
                Thread.sleep(20L);
            }
            // Reconnect with Last-Event-ID: 702 (eventCursor=6); the pending ERROR must land strictly above 702.
            try (BufferedReader resumed = stream(connection, SESSION, lastId)) {
                SseFrame errorFrame = nextEvent(resumed);
                assertThat(Long.parseLong(errorFrame.id())).isGreaterThan(702L);
                assertThat(errorFrame.id()).isEqualTo("767");
                assertThat(errorFrame.payload().path("id").asInt()).isEqualTo(4);
                assertThat(errorFrame.payload().at("/error/data/code").asText()).isEqualTo("invalid_request");
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void cancelArrivingDuringPromptAdmissionCancelsTurnOnceAdmitted() throws Exception {
        CountDownLatch admitting = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        CountDownLatch promptPosted = new CountDownLatch(1);
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(ignored -> {
            admitting.countDown();
            assertThat(release.await(10, TimeUnit.SECONDS)).isTrue();
            return new CommandAdmission(SESSION, TURN, "running", false);
        });
        when(sessions.cancelTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq(TURN))).thenAnswer(ignored -> {
            events.add(event(1, TURN, "turn.cancelled", null, Map.of(), true));
            return new CommandAdmission(SESSION, TURN, "cancelling", false);
        });

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            try (BufferedReader sessionStream = stream(connection, SESSION)) {
                Thread caller = Thread.startVirtualThread(() -> {
                    try {
                        post(connection, SESSION, PROMPT, 202);
                    } catch (Exception ignored) {
                        // Verified by assertions below.
                    } finally {
                        promptPosted.countDown();
                    }
                });
                assertThat(admitting.await(5, TimeUnit.SECONDS)).isTrue();
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"s1"}}
                        """, 202);
                release.countDown();
                assertThat(promptPosted.await(5, TimeUnit.SECONDS)).isTrue();
                caller.join(5000L);

                JsonNode reply = next(sessionStream);
                assertThat(reply.path("id").asInt()).isEqualTo(3);
                assertThat(reply.at("/result/stopReason").asText()).isEqualTo("cancelled");
                verify(sessions, times(1)).cancelTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq(TURN));
            }
        } finally {
            release.countDown();
            close(connection);
        }
    }

    @Test
    void throwingMarkPromptTrackingCancelsOrphanedAdmittedTurn() throws Exception {
        String oversizeTurnId = "t".repeat(128);
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any()))
                .thenReturn(new CommandAdmission(SESSION, oversizeTurnId, "running", false));

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            try (BufferedReader sessionStream = stream(connection, SESSION)) {
                post(connection, SESSION, PROMPT, 202);
                JsonNode errorReply = next(sessionStream);
                assertThat(errorReply.path("id").asInt()).isEqualTo(3);
                assertThat(errorReply.at("/error/data/code").asText()).isEqualTo("acp_request_failed");
                verify(sessions, times(1))
                        .cancelTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq(oversizeTurnId));
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void adoptedTerminalFallbackStaysStrictlyAboveSameStrideErrorId() throws Exception {
        PublicSession session = mock(PublicSession.class);
        when(session.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(session);
        when(sessions.listPublicItemsForHandoff(TENANT, ACTOR, SESSION, null, 50))
                .thenReturn(handoffPage(List.of(), false, null, 0));
        when(sessions.listPublicTurns(TENANT, ACTOR, SESSION, null, 20))
                .thenReturn(new PublicList<>("list", List.of(
                        new PublicTurn(TURN, "agent.turn", SESSION, "input-1", "running", 1L, null, null)),
                        false, null));
        when(sessions.getPublicTurn(TENANT, ACTOR, SESSION, TURN))
                .thenReturn(new PublicTurn(TURN, "agent.turn", SESSION, "input-1", "completed", 1L, 2L, null));
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any()))
                .thenThrow(new ManagedAgentException(400, "invalid_request", "Bad prompt before adopt."));

        String connection = initializeWithNotices();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            String errorId;
            try (BufferedReader first = stream(connection, SESSION)) {
                post(connection, SESSION, PROMPT, 202);
                SseFrame err = nextEvent(first);
                assertThat(err.id()).isEqualTo("67");
                errorId = err.id();
            }
            post(connection, null, """
                    {"jsonrpc":"2.0","id":9,"method":"session/load","params":{
                     "sessionId":"s1","cwd":"/workspaces/ws","mcpServers":[]}}
                    """, 202);
            assertThat(next(control).at("/result/_meta/qwen/activeTurn").asBoolean()).isTrue();
            try (BufferedReader resumed = stream(connection, SESSION, errorId)) {
                SseFrame settled = nextEvent(resumed);
                assertThat(Long.parseLong(settled.id())).isGreaterThan(67L);
                assertThat(settled.payload().at("/params/update/_meta/qwen/adoptedTurnSettled/status").asText())
                        .isEqualTo("completed");
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void initializeAdvertisesP0CapabilitiesAndAuthenticateSucceeds() throws Exception {
        var response = post(null, null,
                "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":1}}", 200);
        JsonNode body = json.readTree(response.body());
        assertThat(body.at("/result/protocolVersion").asInt()).isEqualTo(1);
        assertThat(body.at("/result/agentCapabilities/loadSession").asBoolean()).isTrue();
        assertThat(body.at("/result/agentCapabilities/configOptions").asBoolean()).isTrue();
        assertThat(body.at("/result/agentCapabilities/promptCapabilities/image").asBoolean()).isTrue();
        assertThat(body.at("/result/agentCapabilities/promptCapabilities/embeddedContext").asBoolean()).isTrue();
        assertThat(body.at("/result/agentCapabilities/sessionCapabilities/list").isObject()).isTrue();
        assertThat(body.at("/result/agentCapabilities/sessionCapabilities/resume").isObject()).isTrue();

        String connection = response.headers().firstValue("Acp-Connection-Id").orElseThrow();
        try (BufferedReader control = stream(connection, null)) {
            post(connection, SESSION,
                    "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"authenticate\",\"params\":{}}", 400);
            post(connection, null,
                    "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"authenticate\",\"params\":{}}", 202);
            JsonNode authReply = next(control);
            assertThat(authReply.path("id").asInt()).isEqualTo(2);
            assertThat(authReply.path("result").isObject()).isTrue();
        } finally {
            close(connection);
        }
    }

    @Test
    void sessionNewAcceptsModeAndModelAndListResumeCloseWorkEndToEnd() throws Exception {
        var approval = new WebShellSessionApproval("default", 0L, List.of("default", "auto-edit", "yolo"),
                true, true, true, true, false, null);
        var models = new WebShellSessionModels(
                List.of(new WebShellModelOption("qwen3-coder-plus", "Qwen3 Coder Plus")),
                new WebShellModelSelection("qwen3-coder-plus", 0L), true);
        when(sessions.createWorkspaceSession(eq(TENANT), eq(ACTOR), anyString(), eq("qwen-code"),
                isNull(), isNull(), isNull(), eq(List.of()), eq(new WorkspaceSelection("ws", ".")),
                isNull(), eq(Boolean.TRUE), isNull(), eq("qwen3-coder-plus")))
                .thenReturn(new CommandAdmission(SESSION, null, "active", false));
        when(sessions.queryWebShellSessionApproval(TENANT, ACTOR, SESSION)).thenReturn(approval);
        when(sessions.queryWebShellSessionModels(TENANT, ACTOR, SESSION)).thenReturn(models);

        PublicSession matching = new PublicSession(SESSION, "agent.session", "qwen-code", null, null, "active",
                1_700_000_000L, 1_700_000_100L, Map.of("title", "Deploy service"),
                new PublicTurn(TURN, "agent.turn", SESSION, "in-1", "running", 1_700_000_050L, null, null),
                5L, 0L, 5L, null, new PublicWorkspace("ws", ".", 1, "active"),
                null, null, null, null, null, null);
        PublicSession otherWs = new PublicSession("s-other", "agent.session", "qwen-code", null, null, "archived",
                1_700_000_000L, 1_700_000_050L, Map.of("title", "Other"),
                null, 2L, 0L, 2L, null, new PublicWorkspace("ws-2", ".", 1, "active"),
                null, null, null, null, null, null);
        when(sessions.listPublicSessions(TENANT, ACTOR, null, 10, "unarchived", "deploy"))
                .thenReturn(new PublicList<>("list", List.of(matching, otherWs), true, "cursor-2"));
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(matching);
        when(sessions.listPublicTurns(TENANT, ACTOR, SESSION, null, 20))
                .thenReturn(new PublicList<>("list", List.of(matching.activeTurn()), false, null));
        when(lifecycle.admitPublic(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq(OperationKind.CLOSE)))
                .thenReturn(new PublicCommandOperation("op-close", SESSION, "close_session",
                        "completed", "admitted", "delivered", "rcpt-1", false, null, null));

        String connection = initializeWithNotices();
        try (BufferedReader control = stream(connection, null)) {
            post(connection, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/new","params":{
                     "cwd":"/workspaces/ws","mcpServers":[],"approvalMode":"plan","modelId":"qwen3-coder-plus"}}
                    """, 202);
            JsonNode created = next(control);
            assertThat(created.at("/result/sessionId").asText()).isEqualTo(SESSION);
            assertThat(created.at("/result/modes/currentModeId").asText()).isEqualTo("plan");
            assertThat(created.at("/result/models/currentModelId").asText()).isEqualTo("qwen3-coder-plus");
            assertThat(created.at("/result/configOptions")).hasSize(2);

            post(connection, null, """
                    {"jsonrpc":"2.0","id":3,"method":"session/list","params":{
                     "cwd":"/workspaces/ws","archiveState":"active","titleQuery":"deploy","_meta":{"size":10}}}
                    """, 202);
            JsonNode listed = next(control);
            assertThat(listed.path("id").asInt()).isEqualTo(3);
            assertThat(listed.at("/result/sessions")).hasSize(1);
            assertThat(listed.at("/result/sessions/0/sessionId").asText()).isEqualTo(SESSION);
            assertThat(listed.at("/result/sessions/0/cwd").asText()).isEqualTo("/workspaces/ws");
            assertThat(listed.at("/result/sessions/0/title").asText()).isEqualTo("Deploy service");
            assertThat(listed.at("/result/sessions/0/hasActivePrompt").asBoolean()).isTrue();
            assertThat(listed.at("/result/sessions/0/isArchived").asBoolean()).isFalse();
            assertThat(listed.at("/result/sessions/0/createdAt").asText()).isEqualTo("2023-11-14T22:13:20Z");
            assertThat(listed.at("/result/nextCursor").asText()).isEqualTo("cursor-2");

            post(connection, null, """
                    {"jsonrpc":"2.0","id":4,"method":"session/close","params":{"sessionId":"s1"}}
                    """, 202);
            JsonNode closed = next(control);
            assertThat(closed.path("id").asInt()).isEqualTo(4);
            assertThat(closed.path("result").isObject()).isTrue();
            assertThat(streamResponse(connection, SESSION, null).statusCode()).isEqualTo(410);

            // session/resume binds from lastEventId=5 without replaying history and adopts the active Turn.
            when(sessionRecord.lastSequence()).thenReturn(5L);
            events.add(event(4, TURN, "item.output_text.delta", "m-old", Map.of("text", "Old"), false));
            events.add(event(6, TURN, "item.output_text.delta", "m-new", Map.of("text", "Fresh"), false));
            post(connection, null, """
                    {"jsonrpc":"2.0","id":5,"method":"session/resume","params":{
                     "sessionId":"s1","cwd":"/workspaces/ws","mcpServers":[]}}
                    """, 202);
            JsonNode resumed = next(control);
            assertThat(resumed.path("id").asInt()).isEqualTo(5);
            assertThat(resumed.at("/result/sessionId").asText()).isEqualTo(SESSION);
            assertThat(resumed.at("/result/_meta/qwen/activeTurn").asBoolean()).isTrue();
            assertThat(resumed.at("/result/modes/currentModeId").asText()).isEqualTo("plan");
            verify(sessions, never()).listPublicItemsForHandoff(eq(TENANT), eq(ACTOR), eq(SESSION), any(), anyInt());

            try (BufferedReader output = stream(connection, SESSION)) {
                JsonNode fresh = next(output);
                assertThat(fresh.at("/params/update/content/text").asText()).isEqualTo("Fresh");
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void sessionConfigModeModelAndRequestCancelDeliverOnSessionStreamAndReplayOnResume() throws Exception {
        AtomicReference<WebShellSessionApproval> approvalState = new AtomicReference<>(
                new WebShellSessionApproval("default", 0L, List.of("default", "auto-edit", "yolo"),
                        true, false, true, true, false, null));
        AtomicReference<WebShellSessionModels> modelState = new AtomicReference<>(
                new WebShellSessionModels(
                        List.of(new WebShellModelOption("qwen3-coder", "Qwen3 Coder"),
                                new WebShellModelOption("qwen3-max", "Qwen3 Max")),
                        new WebShellModelSelection("qwen3-coder", 0L), true));
        when(sessions.queryWebShellSessionApproval(TENANT, ACTOR, SESSION)).thenAnswer(i -> approvalState.get());
        when(sessions.queryWebShellSessionModels(TENANT, ACTOR, SESSION)).thenAnswer(i -> modelState.get());

        when(sessions.changeWebShellSessionApproval(eq(TENANT), eq(ACTOR), eq(SESSION), anyString(),
                eq("default"), eq(0L), eq(Boolean.TRUE))).thenAnswer(i -> {
                    approvalState.set(new WebShellSessionApproval("default", 1L,
                            List.of("default", "auto-edit", "yolo"), true, true, true, true, false, null));
                    events.add(event(1, null, "session.approval.changed", null,
                            Map.of("mode", "default", "revision", 1L, "planMode", true), false));
                    return new WebShellApprovalChangeResult(SESSION, "default", 1L, false, true, null);
                });
        when(sessions.changeWebShellSessionApproval(eq(TENANT), eq(ACTOR), eq(SESSION), anyString(),
                eq("auto-edit"), eq(1L), eq(Boolean.FALSE))).thenAnswer(i -> {
                    approvalState.set(new WebShellSessionApproval("auto-edit", 2L,
                            List.of("default", "auto-edit", "yolo"), true, false, true, true, false, null));
                    return new WebShellApprovalChangeResult(SESSION, "auto-edit", 2L, false, false, null);
                });
        when(sessions.changeWebShellSessionApproval(eq(TENANT), eq(ACTOR), eq(SESSION), anyString(),
                eq("yolo"), eq(2L), isNull())).thenAnswer(i -> {
                    approvalState.set(new WebShellSessionApproval("yolo", 3L,
                            List.of("default", "auto-edit", "yolo"), true, false, true, true, false, null));
                    return new WebShellApprovalChangeResult(SESSION, "yolo", 3L, false, false, null);
                });
        when(sessions.changeWebShellSessionModel(eq(TENANT), eq(ACTOR), eq(SESSION), anyString(),
                eq("qwen3-max"), eq(0L))).thenAnswer(i -> {
                    modelState.set(new WebShellSessionModels(modelState.get().models(),
                            new WebShellModelSelection("qwen3-max", 1L), true));
                    events.add(event(2, null, "session.model.changed", null,
                            Map.of("modelId", "qwen3-max", "revision", 1L), false));
                    return new WebShellModelChangeResult(SESSION, new WebShellModelSelection("qwen3-max", 1L), false);
                });

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            String beforeModelReplyId;
            try (BufferedReader output = stream(connection, SESSION)) {
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":10,"method":"session/set_config_option",
                         "params":{"sessionId":"s1","configId":"unsupported","value":"x"}}
                        """, 400);

                // Enter plan mode via session/set_config_option.
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":11,"method":"session/set_config_option",
                         "params":{"sessionId":"s1","configId":"mode","value":"plan"}}
                        """, 202);
                SseFrame modeUpdate = nextEvent(output);
                SseFrame cfgUpdate = nextEvent(output);
                SseFrame setPlanReply = nextEvent(output);
                assertThat(modeUpdate.id()).isEqualTo("100");
                assertThat(modeUpdate.payload().at("/params/update/sessionUpdate").asText())
                        .isEqualTo("current_mode_update");
                assertThat(modeUpdate.payload().at("/params/update/currentModeId").asText()).isEqualTo("plan");
                assertThat(cfgUpdate.id()).isEqualTo("101");
                assertThat(cfgUpdate.payload().at("/params/update/sessionUpdate").asText())
                        .isEqualTo("config_option_update");
                assertThat(setPlanReply.id()).isEqualTo("167");
                assertThat(setPlanReply.payload().path("id").asInt()).isEqualTo(11);
                assertThat(setPlanReply.payload().at("/result/configOptions/0/currentValue").asText())
                        .isEqualTo("plan");

                // Exit plan mode to auto-edit via session/set_mode (passes planMode=false), then switch to yolo (planMode=null).
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":12,"method":"session/set_mode",
                         "params":{"sessionId":"s1","modeId":"auto-edit"}}
                        """, 202);
                SseFrame exitPlanReply = nextEvent(output);
                assertThat(exitPlanReply.id()).isEqualTo("168");
                assertThat(exitPlanReply.payload().path("id").asInt()).isEqualTo(12);

                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":13,"method":"session/set_mode",
                         "params":{"sessionId":"s1","modeId":"yolo"}}
                        """, 202);
                SseFrame yoloReply = nextEvent(output);
                assertThat(yoloReply.id()).isEqualTo("169");
                assertThat(yoloReply.payload().path("id").asInt()).isEqualTo(13);

                // Switch model via session/set_model and emit a rename session.updated while idle.
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":14,"method":"session/set_model",
                         "params":{"sessionId":"s1","modelId":"qwen3-max"}}
                        """, 202);
                SseFrame modelEvent = nextEvent(output);
                assertThat(modelEvent.id()).isEqualTo("200");
                assertThat(modelEvent.payload().at("/params/update/sessionUpdate").asText())
                        .isEqualTo("config_option_update");
                beforeModelReplyId = modelEvent.id();
                SseFrame modelReply = nextEvent(output);
                assertThat(modelReply.id()).isEqualTo("267");
                assertThat(modelReply.payload().path("id").asInt()).isEqualTo(14);

                // Request-form session/cancel replies with {} on Session SSE stream.
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":15,"method":"session/cancel","params":{"sessionId":"s1"}}
                        """, 202);
                SseFrame cancelReply = nextEvent(output);
                assertThat(cancelReply.id()).isEqualTo("268");
                assertThat(cancelReply.payload().path("id").asInt()).isEqualTo(15);
                assertThat(cancelReply.payload().path("result").isObject()).isTrue();

                // Session rename arrives while idle as session_info_update.
                events.add(new EventRecord(TENANT, SESSION, 3L, "event-3", null, "session.updated",
                        Map.of("sessionId", SESSION, "metadata", Map.of("title", "Renamed title")), false,
                        null, 1_700_000_000_123L, 1, 1, null, null));
                SseFrame infoUpdate = nextEvent(output);
                assertThat(infoUpdate.id()).isEqualTo("300");
                assertThat(infoUpdate.payload().at("/params/update/sessionUpdate").asText())
                        .isEqualTo("session_info_update");
                assertThat(infoUpdate.payload().at("/params/update/title").asText()).isEqualTo("Renamed title");
                assertThat(infoUpdate.payload().at("/params/update/updatedAt").asText())
                        .isEqualTo("2023-11-14T22:13:20Z");
            }

            // Last-Event-ID resume replays assigned SESSION replies (267, 268) strictly before seq 3 (300).
            try (BufferedReader resumed = stream(connection, SESSION, beforeModelReplyId)) {
                SseFrame replayedModelReply = nextEvent(resumed);
                SseFrame replayedCancelReply = nextEvent(resumed);
                SseFrame replayedInfo = nextEvent(resumed);
                assertThat(replayedModelReply.id()).isEqualTo("267");
                assertThat(replayedModelReply.payload().path("id").asInt()).isEqualTo(14);
                assertThat(replayedCancelReply.id()).isEqualTo("268");
                assertThat(replayedCancelReply.payload().path("id").asInt()).isEqualTo(15);
                assertThat(replayedInfo.id()).isEqualTo("300");
            }
        } finally {
            close(connection);
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    void multimodalPromptMapsTextImageAndResourceBlocksAndRejectsUnsupported() throws Exception {
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(invocation -> {
            events.add(event(1, TURN, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
            return new CommandAdmission(SESSION, TURN, "running", false);
        });
        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            try (BufferedReader output = stream(connection, SESSION)) {
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":20,"method":"session/prompt","params":{"sessionId":"s1","prompt":[
                          {"type":"audio","data":"AAAA","mimeType":"audio/wav"}]}}
                        """, 400);
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":21,"method":"session/prompt","params":{"sessionId":"s1","prompt":[
                          {"type":"resource","resource":{"uri":"file:///bin.dat","blob":"AAAA"}}]}}
                        """, 400);
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":22,"method":"session/prompt","params":{"sessionId":"s1","prompt":[
                          {"type":"text","text":"Check this image and file"},
                          {"type":"image","data":"iVBORw0KGgo=","mimeType":"image/png"},
                          {"type":"resource","resource":{"uri":"file:///repo/src/App.java?rev=1","mimeType":"text/x-java","text":"class App {}"}}]}}
                        """, 202);
                JsonNode done = next(output);
                assertThat(done.path("id").asInt()).isEqualTo(22);
                assertThat(done.at("/result/stopReason").asText()).isEqualTo("end_turn");
            }
        } finally {
            close(connection);
        }
        ArgumentCaptor<List<InputBlock>> captor = ArgumentCaptor.forClass(List.class);
        verify(sessions).submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), captor.capture());
        List<InputBlock> blocks = captor.getValue();
        assertThat(blocks).hasSize(3);
        assertThat(blocks.get(0)).isEqualTo(new InputBlock("input_text", "Check this image and file"));
        assertThat(blocks.get(1)).isEqualTo(new InputBlock("input_image", null, "image/png", "iVBORw0KGgo=", null));
        assertThat(blocks.get(2)).isEqualTo(
                new InputBlock("input_file", "class App {}", "text/x-java", null, "App.java"));
    }

    @Test
    void enrichedToolUpdatesAndPlanStreamLiveAndOnSessionLoadReplay() throws Exception {
        String todoJson = "[{\"id\":\"t1\",\"content\":\"Implement P0\",\"status\":\"in_progress\"}]";
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(invocation -> {
            events.add(event(1, TURN, "item.tool_call.updated", "call-todo",
                    Map.of("name", "todo_write", "title", "Update plan", "status", "completed",
                            "todoSnapshot", todoJson), false));
            events.add(event(2, TURN, "item.tool_result.updated", "call-todo",
                    Map.of("name", "todo_write", "title", "Update plan", "status", "completed",
                            "result", Map.of("preview", Map.of("text", "Saved 1 item", "truncated", true))), false));
            events.add(event(3, TURN, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
            return new CommandAdmission(SESSION, TURN, "running", false);
        });

        PublicSession stored = mock(PublicSession.class);
        when(stored.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(stored);
        ItemRecord replayedTool = new ItemRecord(TENANT, SESSION, "call-todo", TURN, "tool_call", "assistant",
                "completed", Map.of("name", "todo_write", "title", "Update plan", "todoSnapshot", todoJson),
                1L, 1L, 1L, 1L, 1L, List.of());
        when(sessions.listPublicItemsForHandoff(TENANT, ACTOR, SESSION, null, 50))
                .thenReturn(handoffPage(List.of(replayedTool), false, null, 3L));

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            try (BufferedReader output = stream(connection, SESSION)) {
                post(connection, SESSION, PROMPT, 202);
                SseFrame toolCall = nextEvent(output);
                SseFrame plan = nextEvent(output);
                SseFrame toolResult = nextEvent(output);
                SseFrame done = nextEvent(output);
                assertThat(toolCall.id()).isEqualTo("100");
                assertThat(toolCall.payload().at("/params/update/sessionUpdate").asText()).isEqualTo("tool_call");
                assertThat(toolCall.payload().at("/params/update/kind").asText()).isEqualTo("think");
                assertThat(toolCall.payload().at("/params/update/_meta/toolName").asText()).isEqualTo("todo_write");
                assertThat(plan.id()).isEqualTo("101");
                assertThat(plan.payload().at("/params/update/sessionUpdate").asText()).isEqualTo("plan");
                assertThat(plan.payload().at("/params/update/entries/0/content").asText()).isEqualTo("Implement P0");
                assertThat(plan.payload().at("/params/update/entries/0/status").asText()).isEqualTo("in_progress");
                assertThat(plan.payload().at("/params/update/entries/0/_meta/qwenTodo/id").asText()).isEqualTo("t1");
                assertThat(toolResult.id()).isEqualTo("200");
                assertThat(toolResult.payload().at("/params/update/sessionUpdate").asText())
                        .isEqualTo("tool_call_update");
                assertThat(toolResult.payload().at("/params/update/content/0/content/text").asText())
                        .isEqualTo("Saved 1 item\n[Preview truncated]");
                assertThat(done.payload().at("/result/stopReason").asText()).isEqualTo("end_turn");
            }

            // Replaying via session/load also emits enriched tool_call + plan.
            post(connection, null, """
                    {"jsonrpc":"2.0","id":30,"method":"session/load","params":{
                     "sessionId":"s1","cwd":"/workspaces/ws","mcpServers":[]}}
                    """, 202);
            JsonNode replayedCall = next(control);
            JsonNode replayedPlan = next(control);
            JsonNode loadDone = next(control);
            assertThat(replayedCall.at("/params/update/kind").asText()).isEqualTo("think");
            assertThat(replayedPlan.at("/params/update/sessionUpdate").asText()).isEqualTo("plan");
            assertThat(loadDone.path("id").asInt()).isEqualTo(30);
        } finally {
            close(connection);
        }
    }

    @Test
    void questionActionSupportsDaemonMapAnswersStructuredArrayAnswersAndCancel() throws Exception {
        JsonNode questionAction = json.readTree("""
                {"actionId":"q-act-1","turnId":"turn-1","state":"requested","kind":"question",
                 "functionCallId":"call-q1","toolName":"ask_user_question","inputRevision":2,"policyRevision":"policy-q",
                 "questions":[
                   {"id":"q1","prompt":"Pick a DB","multiple":false,
                    "options":[{"id":"pg","label":"PostgreSQL","description":"Relational","recommended":true}]},
                   {"id":"q2","prompt":"Pick features","multiple":true,
                    "options":[
                      {"id":"api","label":"API, v2","description":"HTTP API"},
                      {"id":"cli","label":"CLI","description":"Command line"}]}
                 ]}
                """);
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(invocation -> {
            events.add(event(1, null, "action.updated", null,
                    Map.of("actionId", "q-act-1", "state", "requested"), false));
            return new CommandAdmission(SESSION, TURN, "running", false);
        });
        when(actions.get(TENANT, ACTOR, SESSION, "q-act-1", true)).thenReturn(questionAction);
        AtomicReference<JsonNode> capturedAnswers = new AtomicReference<>();
        when(actions.respond(eq(TENANT), eq(ACTOR), eq(SESSION), eq("q-act-1"), anyString(), eq("question"),
                any(), eq("policy-q"), isNull(), any(), eq(false))).thenAnswer(invocation -> {
                    capturedAnswers.set(invocation.getArgument(9));
                    events.add(event(2, TURN, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
                    return null;
                });

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            try (BufferedReader output = stream(connection, SESSION)) {
                post(connection, SESSION, PROMPT, 202);
                JsonNode tool = next(output);
                JsonNode promptReq = next(output);
                assertThat(tool.at("/params/update/kind").asText()).isEqualTo("other");
                assertThat(tool.at("/params/update/_meta/toolName").asText()).isEqualTo("ask_user_question");
                assertThat(promptReq.path("method").asText()).isEqualTo("session/request_permission");
                assertThat(promptReq.at("/params/_meta/qwen/requestId").asText()).isEqualTo("q-act-1");
                assertThat(promptReq.at("/params/toolCall/_meta/qwenInteractionKind").asText())
                        .isEqualTo("user_question");
                assertThat(promptReq.at("/params/toolCall/_meta/qwenQuestions")).hasSize(2);
                assertThat(promptReq.at("/params/toolCall/_meta/qwenQuestions/0").has("header")).isFalse();
                assertThat(promptReq.at("/params/toolCall/_meta/qwenQuestions/0/options/0/recommended").booleanValue())
                        .isTrue();
                assertThat(promptReq.at("/params/toolCall/_meta/qwenQuestions/1/options/0").has("recommended"))
                        .isFalse();
                assertThat(promptReq.at("/params/options/0/optionId").asText()).isEqualTo("proceed_once");
                assertThat(promptReq.at("/params/options/1/optionId").asText()).isEqualTo("cancel");

                // Reply with Daemon 0-based answerKey map including a comma-containing multi-select label.
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":%s,"result":{
                         "outcome":{"outcome":"selected","optionId":"proceed_once"},
                         "answers":{"0":"PostgreSQL","1":"API, v2, Custom note"}}}
                        """.formatted(promptReq.path("id")), 202);
                JsonNode completed = next(output);
                assertThat(completed.at("/result/stopReason").asText()).isEqualTo("end_turn");
                JsonNode answers = capturedAnswers.get();
                assertThat(answers).isNotNull();
                assertThat(answers.at("/0/questionId").asText()).isEqualTo("q1");
                assertThat(answers.at("/0/optionIds/0").asText()).isEqualTo("pg");
                assertThat(answers.at("/1/questionId").asText()).isEqualTo("q2");
                assertThat(answers.at("/1/optionIds/0").asText()).isEqualTo("api");
                assertThat(answers.at("/1/text").asText()).isEqualTo("Custom note");

                // Second prompt: reply with structured array answers (including snake_case fields).
                events.clear();
                when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(inv -> {
                    events.add(event(10, null, "action.updated", null,
                            Map.of("actionId", "q-act-1", "state", "requested"), false));
                    return new CommandAdmission(SESSION, TURN, "running", false);
                });
                when(actions.respond(eq(TENANT), eq(ACTOR), eq(SESSION), eq("q-act-1"), anyString(), eq("question"),
                        any(), eq("policy-q"), isNull(), any(), eq(false))).thenAnswer(inv -> {
                            capturedAnswers.set(inv.getArgument(9));
                            events.add(event(11, TURN, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
                            return null;
                        });
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{
                         "sessionId":"s1","prompt":[{"type":"text","text":"Ask with structured answers"}]}}
                        """, 202);
                next(output); // tool_call
                JsonNode secondPrompt = next(output);
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":%s,"result":{
                         "outcome":{"outcome":"selected","optionId":"proceed_once"},
                         "answers":[{"question_id":"q1","option_ids":["pg"]},{"questionId":"q2","text":"Only custom"}]}}
                        """.formatted(secondPrompt.path("id")), 202);
                JsonNode secondCompleted = next(output);
                assertThat(secondCompleted.path("id").asInt()).isEqualTo(4);
                assertThat(secondCompleted.at("/result/stopReason").asText()).isEqualTo("end_turn");
                JsonNode structured = capturedAnswers.get();
                assertThat(structured.at("/0/questionId").asText()).isEqualTo("q1");
                assertThat(structured.at("/0/optionIds/0").asText()).isEqualTo("pg");
                assertThat(structured.at("/1/questionId").asText()).isEqualTo("q2");
                assertThat(structured.at("/1/text").asText()).isEqualTo("Only custom");

                // Third prompt: question cancelled via optionId="cancel" cancels the Turn.
                events.clear();
                when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(inv -> {
                    events.add(event(20, null, "action.updated", null,
                            Map.of("actionId", "q-act-1", "state", "requested"), false));
                    return new CommandAdmission(SESSION, TURN, "running", false);
                });
                when(sessions.cancelTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq(TURN))).thenAnswer(inv -> {
                    events.add(event(21, TURN, "turn.cancelled", null, Map.of(), true));
                    return new CommandAdmission(SESSION, TURN, "cancelling", false);
                });
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":5,"method":"session/prompt","params":{
                         "sessionId":"s1","prompt":[{"type":"text","text":"Ask again"}]}}
                        """, 202);
                next(output); // tool_call
                JsonNode thirdPrompt = next(output);
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":%s,"result":{"outcome":{"outcome":"selected","optionId":"cancel"}}}
                        """.formatted(thirdPrompt.path("id")), 202);
                JsonNode cancelled = next(output);
                assertThat(cancelled.path("id").asInt()).isEqualTo(5);
                assertThat(cancelled.at("/result/stopReason").asText()).isEqualTo("cancelled");
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void pairedToolCallAndResultPreserveOriginalIdentityAndAdoptPendingQuestionAction() throws Exception {
        String readCallItemId = EventIdentity.toolCallItemId(TURN, "call-read");
        JsonNode readPerm = json.readTree("""
                {"actionId":"act-read","turnId":"turn-1","state":"requested","kind":"permission",
                 "functionCallId":"call-read","toolName":"read_file","inputRevision":1,"policyRevision":"policy-r",
                 "options":[{"id":"allow","label":"Allow"}]}
                """);
        when(actions.get(TENANT, ACTOR, SESSION, "act-read", true)).thenReturn(readPerm);
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(inv -> {
            events.add(event(1, TURN, "item.tool_call.updated", readCallItemId,
                    Map.of("name", "read_file", "title", "Read App.java", "status", "in_progress"), false));
            events.add(event(2, null, "action.updated", null,
                    Map.of("actionId", "act-read", "state", "requested"), false));
            return new CommandAdmission(SESSION, TURN, "running", false);
        });
        when(actions.respond(eq(TENANT), eq(ACTOR), eq(SESSION), eq("act-read"), anyString(), eq("permission"),
                any(), eq("policy-r"), eq("allow"), isNull(), eq(false))).thenAnswer(inv -> {
                    // Published tool results hardcode name=run_shell_command without a title; update must not clobber.
                    events.add(event(3, TURN, "item.tool_result.updated", readCallItemId,
                            Map.of("name", "run_shell_command", "status", "completed",
                                    "result", Map.of("preview", Map.of("text", "class App {}", "truncated", false))),
                            false));
                    events.add(event(4, TURN, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
                    return null;
                });

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            try (BufferedReader output = stream(connection, SESSION)) {
                post(connection, SESSION, PROMPT, 202);
                JsonNode callFrame = next(output);
                JsonNode permFrame = next(output);
                assertThat(callFrame.at("/params/update/sessionUpdate").asText()).isEqualTo("tool_call");
                assertThat(callFrame.at("/params/update/toolCallId").asText()).isEqualTo(readCallItemId);
                assertThat(callFrame.at("/params/update/kind").asText()).isEqualTo("read");
                assertThat(callFrame.at("/params/update/title").asText()).isEqualTo("Read App.java");
                assertThat(permFrame.path("method").asText()).isEqualTo("session/request_permission");
                assertThat(permFrame.at("/params/toolCall/toolCallId").asText()).isEqualTo(readCallItemId);

                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":%s,"result":{"outcome":{"outcome":"selected","optionId":"allow"}}}
                        """.formatted(permFrame.path("id")), 202);
                JsonNode resultFrame = next(output);
                assertThat(resultFrame.at("/params/update/sessionUpdate").asText()).isEqualTo("tool_call_update");
                assertThat(resultFrame.at("/params/update/toolCallId").asText()).isEqualTo(readCallItemId);
                assertThat(resultFrame.at("/params/update/status").asText()).isEqualTo("completed");
                assertThat(resultFrame.at("/params/update").has("title")).isFalse();
                assertThat(resultFrame.at("/params/update").has("kind")).isFalse();
                assertThat(resultFrame.at("/params/update/_meta").has("toolName")).isFalse();
                assertThat(resultFrame.at("/params/update/content/0/content/text").asText()).isEqualTo("class App {}");
                assertThat(next(output).at("/result/stopReason").asText()).isEqualTo("end_turn");
            }
        } finally {
            close(connection);
        }

        // Adopt a pending question Action carrying a real questions array on session/load.
        PublicSession stored = mock(PublicSession.class);
        when(stored.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(stored);
        when(sessions.listPublicItemsForHandoff(TENANT, ACTOR, SESSION, null, 50))
                .thenReturn(handoffPage(List.of(), false, null, 10L));
        when(sessions.listPublicTurns(TENANT, ACTOR, SESSION, null, 20))
                .thenReturn(new PublicList<>("list", List.of(
                        new PublicTurn("turn-q-adopt", "agent.turn", SESSION, "in-q", "running", 1L, null, null)),
                        false, null));
        JsonNode adoptedQuestion = json.readTree("""
                {"actionId":"q-adopt-1","turnId":"turn-q-adopt","state":"requested","kind":"question",
                 "functionCallId":"call-qa","toolName":"ask_user_question","inputRevision":1,"policyRevision":"policy-qa",
                 "questions":[{"id":"q1","prompt":"Confirm deploy?","multiple":false,
                   "options":[{"id":"yes","label":"Yes","description":"Proceed"}]}]}
                """);
        when(actions.listWebShell(TENANT, ACTOR, SESSION, null, 32))
                .thenReturn(new WebShellPage<>(List.of(adoptedQuestion), null, false));
        when(actions.get(TENANT, ACTOR, SESSION, "q-adopt-1", true)).thenReturn(adoptedQuestion);
        when(actions.respond(eq(TENANT), eq(ACTOR), eq(SESSION), eq("q-adopt-1"), anyString(), eq("question"),
                any(), eq("policy-qa"), isNull(), any(), eq(false))).thenAnswer(inv -> {
                    events.add(event(11, "turn-q-adopt", "turn.completed", null,
                            Map.of("stopReason", "end_turn"), true));
                    return null;
                });

        String adoptConn = initializeWithNotices();
        try (BufferedReader control = stream(adoptConn, null)) {
            post(adoptConn, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/load","params":{
                     "sessionId":"s1","cwd":"/workspaces/ws","mcpServers":[]}}
                    """, 202);
            assertThat(next(control).at("/result/_meta/qwen/activeTurn").asBoolean()).isTrue();
            try (BufferedReader output = stream(adoptConn, SESSION)) {
                JsonNode qTool = next(output);
                JsonNode qReq = next(output);
                assertThat(qTool.at("/params/update/sessionUpdate").asText()).isEqualTo("tool_call");
                assertThat(qReq.at("/params/toolCall/_meta/qwenInteractionKind").asText()).isEqualTo("user_question");
                post(adoptConn, SESSION, """
                        {"jsonrpc":"2.0","id":%s,"result":{
                         "outcome":{"outcome":"selected","optionId":"proceed_once"},
                         "answers":{"0":"Yes"}}}
                        """.formatted(qReq.path("id")), 202);
                JsonNode settled = next(output);
                assertThat(settled.at("/params/update/_meta/qwen/adoptedTurnSettled/status").asText())
                        .isEqualTo("completed");
            }
        } finally {
            close(adoptConn);
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    void sessionNewArmsConfigGatingResourceUrisAndIdleSlotOverflowFailClosed() throws Exception {
        // Unsupported approval omits mode option; unselected model omits currentValue/currentModelId.
        var unsupportedApproval = new WebShellSessionApproval("default", 0L, List.of("default"),
                false, false, true, false, false, null);
        var unselectedModels = new WebShellSessionModels(
                List.of(new WebShellModelOption("model-a", "Model A"),
                        new WebShellModelOption("model-b", "Model B")),
                new WebShellModelSelection(null, 0L), true);
        when(sessions.createWorkspaceSession(eq(TENANT), eq(ACTOR), anyString(), eq("qwen-code"),
                isNull(), isNull(), isNull(), eq(List.of()), eq(new WorkspaceSelection("ws", ".")),
                eq("auto-edit"), isNull(), isNull(), isNull()))
                .thenReturn(new CommandAdmission("s-auto", null, "active", false));
        when(sessions.createWorkspaceSession(eq(TENANT), eq(ACTOR), anyString(), eq("qwen-code"),
                isNull(), isNull(), isNull(), eq(List.of()), eq(new WorkspaceSelection("ws", ".")),
                isNull(), isNull(), isNull(), eq("model-b")))
                .thenReturn(new CommandAdmission(SESSION, null, "active", false));
        when(sessions.queryWebShellSessionApproval(TENANT, ACTOR, "s-auto")).thenReturn(unsupportedApproval);
        when(sessions.queryWebShellSessionModels(TENANT, ACTOR, "s-auto")).thenReturn(unselectedModels);
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(inv -> {
            events.add(event(1, TURN, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
            return new CommandAdmission(SESSION, TURN, "running", false);
        });

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            // Non-plan approvalMode pass-through + capability gating assertions.
            post(connection, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/new","params":{
                     "cwd":"/workspaces/ws","mcpServers":[],"approvalMode":"auto-edit"}}
                    """, 202);
            JsonNode autoCreated = next(control);
            assertThat(autoCreated.at("/result/sessionId").asText()).isEqualTo("s-auto");
            assertThat(autoCreated.at("/result").has("modes")).isFalse();
            assertThat(autoCreated.at("/result/configOptions")).hasSize(1);
            assertThat(autoCreated.at("/result/configOptions/0/id").asText()).isEqualTo("model");
            assertThat(autoCreated.at("/result/configOptions/0").has("currentValue")).isFalse();
            assertThat(autoCreated.at("/result/models").has("currentModelId")).isFalse();
            assertThat(autoCreated.at("/result/models/availableModels")).hasSize(2);

            // Model-only session/new arm.
            post(connection, null, """
                    {"jsonrpc":"2.0","id":3,"method":"session/new","params":{
                     "cwd":"/workspaces/ws","mcpServers":[],"modelId":"model-b"}}
                    """, 202);
            assertThat(next(control).at("/result/sessionId").asText()).isEqualTo(SESSION);

            // Percent-encoded and data URIs derive clean attachment names without double-encoding.
            try (BufferedReader output = stream(connection, SESSION)) {
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{"sessionId":"s1","prompt":[
                          {"type":"resource","resource":{"uri":"https://example.com/files/Q3%20Summary.pdf",
                            "mimeType":"text/plain","text":"Quarterly summary"}},
                          {"type":"resource","resource":{"uri":"data:text/plain;base64,aGVsbG8=",
                            "mimeType":"text/plain","text":"Inline note"}}]}}
                        """, 202);
                assertThat(next(output).at("/result/stopReason").asText()).isEqualTo("end_turn");

                // 33 sequential idle session/cancel RPCs occupy slots 167..199 without collision; 34th fails closed.
                for (int index = 0; index < 33; index++) {
                    int rpcId = 100 + index;
                    post(connection, SESSION, """
                            {"jsonrpc":"2.0","id":%d,"method":"session/cancel","params":{"sessionId":"s1"}}
                            """.formatted(rpcId), 202);
                    SseFrame frame = nextEvent(output);
                    assertThat(frame.id()).isEqualTo(String.valueOf(167 + index));
                    assertThat(frame.payload().path("id").asInt()).isEqualTo(rpcId);
                }
            }
            // Last-Event-ID=198 replays slot 199, then the 34th idle request fails closed instead of reusing 199.
            try (BufferedReader resumed = stream(connection, SESSION, "198")) {
                SseFrame replayed = nextEvent(resumed);
                assertThat(replayed.id()).isEqualTo("199");
                assertThat(replayed.payload().path("id").asInt()).isEqualTo(132);
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":133,"method":"session/cancel","params":{"sessionId":"s1"}}
                        """, 202);
                assertThatThrownBy(() -> nextEvent(resumed))
                        .hasRootCauseMessage("ACP stream ended before the next frame.");
            }
        } finally {
            close(connection);
        }
        ArgumentCaptor<List<InputBlock>> captor = ArgumentCaptor.forClass(List.class);
        verify(sessions).submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), captor.capture());
        assertThat(captor.getValue()).containsExactly(
                new InputBlock("input_file", "Quarterly summary", "text/plain", null, "Q3 Summary.pdf"),
                new InputBlock("input_file", "Inline note", "text/plain", null, "context.txt"));
    }

    @Test
    void postErrorsReturnUnifiedJsonRpcEnvelopesAndEdgeStatuses() throws Exception {
        // Missing Acp-Connection-Id on non-initialize POST -> 400 JSON-RPC -32600.
        var missingConn = post(null, null,
                "{\"jsonrpc\":\"2.0\",\"id\":10,\"method\":\"authenticate\",\"params\":{}}", 400);
        JsonNode missingBody = json.readTree(missingConn.body());
        assertThat(missingBody.path("jsonrpc").asText()).isEqualTo("2.0");
        assertThat(missingBody.path("id").asInt()).isEqualTo(10);
        assertThat(missingBody.at("/error/code").asInt()).isEqualTo(-32600);
        assertThat(missingBody.at("/error/data/code").asText()).isEqualTo("acp_connection_required");
        assertThat(missingBody.at("/error/data/httpStatus").asInt()).isEqualTo(400);

        // Unknown Acp-Connection-Id -> 404 JSON-RPC -32002.
        var unknownConn = post("missing-conn", null,
                "{\"jsonrpc\":\"2.0\",\"id\":11,\"method\":\"authenticate\",\"params\":{}}", 404);
        JsonNode unknownBody = json.readTree(unknownConn.body());
        assertThat(unknownBody.path("id").asInt()).isEqualTo(11);
        assertThat(unknownBody.at("/error/code").asInt()).isEqualTo(-32002);
        assertThat(unknownBody.at("/error/data/code").asText()).isEqualTo("acp_connection_not_found");
        assertThat(unknownBody.at("/error/data/httpStatus").asInt()).isEqualTo(404);

        // Batch JSON-RPC array -> 501 Not Implemented JSON-RPC envelope.
        var batch = post(null, null,
                "[{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":1}}]", 501);
        JsonNode batchBody = json.readTree(batch.body());
        assertThat(batchBody.path("jsonrpc").asText()).isEqualTo("2.0");
        assertThat(batchBody.at("/error/code").asInt()).isEqualTo(-32600);
        assertThat(batchBody.at("/error/data/code").asText()).isEqualTo("acp_batch_unsupported");
        assertThat(batchBody.at("/error/data/httpStatus").asInt()).isEqualTo(501);

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            // Unknown method -> 400 JSON-RPC -32601 with data.code + data.httpStatus.
            var unknownMethod = post(connection, null,
                    "{\"jsonrpc\":\"2.0\",\"id\":12,\"method\":\"session/unknown\",\"params\":{}}", 400);
            JsonNode methodBody = json.readTree(unknownMethod.body());
            assertThat(methodBody.path("id").asInt()).isEqualTo(12);
            assertThat(methodBody.at("/error/code").asInt()).isEqualTo(-32601);
            assertThat(methodBody.at("/error/data/code").asText()).isEqualTo("acp_method_not_found");
            assertThat(methodBody.at("/error/data/httpStatus").asInt()).isEqualTo(400);

            create(connection, control);
            // Concurrent prompt busy -> 409 JSON-RPC envelope.
            post(connection, SESSION, PROMPT, 202);
            var busy = post(connection, SESSION, """
                    {"jsonrpc":"2.0","id":14,"method":"session/prompt","params":{
                     "sessionId":"s1","prompt":[{"type":"text","text":"Second while busy"}]}}
                    """, 409);
            JsonNode busyBody = json.readTree(busy.body());
            assertThat(busyBody.path("id").asInt()).isEqualTo(14);
            assertThat(busyBody.at("/error/data/code").asText()).isEqualTo("acp_busy");
            assertThat(busyBody.at("/error/data/httpStatus").asInt()).isEqualTo(409);

            // Closed Session binding -> 410 JSON-RPC envelope.
            when(lifecycle.admitPublic(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq(OperationKind.CLOSE)))
                    .thenReturn(new PublicCommandOperation("op-close-410", SESSION, "close_session",
                            "completed", "admitted", "delivered", "rcpt-410", false, null, null));
            post(connection, null, "{\"jsonrpc\":\"2.0\",\"id\":16,\"method\":\"session/close\","
                    + "\"params\":{\"sessionId\":\"s1\"}}", 202);
            assertThat(next(control).path("id").asInt()).isEqualTo(16);
            var closed = post(connection, SESSION, """
                    {"jsonrpc":"2.0","id":17,"method":"session/prompt","params":{
                     "sessionId":"s1","prompt":[{"type":"text","text":"After close"}]}}
                    """, 410);
            JsonNode closedBody = json.readTree(closed.body());
            assertThat(closedBody.path("id").asInt()).isEqualTo(17);
            assertThat(closedBody.at("/error/data/code").asText()).isEqualTo("acp_stream_closed");
            assertThat(closedBody.at("/error/data/httpStatus").asInt()).isEqualTo(410);
        } finally {
            close(connection);
        }

        // Connection capacity reached -> 503 JSON-RPC envelope with Retry-After: 5.
        long futureExpiry = System.currentTimeMillis() + 600_000L;
        try {
            for (int index = 0; index < 128; index++) {
                jdbc.update("INSERT INTO ma_acp_connection (connection_hash, tenant_id, actor_id,"
                                + " is_notices_enabled, control_stream_gen, control_last_emitted_id,"
                                + " expires_at, gmt_create, gmt_modified)"
                                + " VALUES (?, ?, ?, 0, 0, 0, ?, 1, 1)",
                        DigestUtils.sha256Hex("cap-fill-" + index), TENANT, ACTOR, futureExpiry);
            }
            var capacity = post(null, null,
                    "{\"jsonrpc\":\"2.0\",\"id\":15,\"method\":\"initialize\",\"params\":{\"protocolVersion\":1}}",
                    503);
            assertThat(capacity.headers().firstValue("Retry-After")).contains("5");
            JsonNode capBody = json.readTree(capacity.body());
            assertThat(capBody.path("id").asInt()).isEqualTo(15);
            assertThat(capBody.at("/error/data/code").asText()).isEqualTo("acp_connection_capacity");
            assertThat(capBody.at("/error/data/httpStatus").asInt()).isEqualTo(503);
        } finally {
            jdbc.update("DELETE FROM ma_acp_connection WHERE tenant_id = ?", TENANT);
        }
    }

    @Test
    void sqlPreAttachBufferingAndHeaderlessSessionPostDeliverInOrderOnAttach() throws Exception {
        when(sessions.queryWebShellSessionApproval(TENANT, ACTOR, SESSION)).thenReturn(
                new WebShellSessionApproval("default", 0L, List.of("default", "auto-edit", "yolo"),
                        true, false, true, true, false, null));
        when(sessions.changeWebShellSessionApproval(eq(TENANT), eq(ACTOR), eq(SESSION), anyString(),
                eq("yolo"), eq(0L), isNull()))
                .thenReturn(new WebShellApprovalChangeResult(SESSION, "yolo", 1L, false, false, null));
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(invocation -> {
            events.add(event(1, TURN, "item.output_text.delta", "m-pre", Map.of("text", "Buffered delta"), false));
            events.add(event(2, TURN, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
            return new CommandAdmission(SESSION, TURN, "running", false);
        });

        // 1. Initialize, then POST session/new BEFORE opening Control GET /acp.
        String connection = initialize();
        try {
            post(connection, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/workspaces/ws","mcpServers":[]}}
                    """, 202);
            try (BufferedReader control = stream(connection, null)) {
                JsonNode created = next(control);
                assertThat(created.path("id").asInt()).isEqualTo(2);
                assertThat(created.at("/result/sessionId").asText()).isEqualTo(SESSION);

                // 2. POST session/set_mode and session/prompt WITHOUT Acp-Session-Id header and BEFORE Session GET.
                post(connection, null, """
                        {"jsonrpc":"2.0","id":3,"method":"session/set_mode",
                         "params":{"sessionId":"s1","modeId":"yolo"}}
                        """, 202);
                post(connection, null, """
                        {"jsonrpc":"2.0","id":4,"method":"session/prompt",
                         "params":{"sessionId":"s1","prompt":[{"type":"text","text":"Pre-attach prompt"}]}}
                        """, 202);

                // 3. Attach Session GET /acp afterward and drain all buffered frames in deterministic order.
                try (BufferedReader output = stream(connection, SESSION)) {
                    assertThat(next(output).at("/params/update/content/text").asText()).isEqualTo("Buffered delta");
                    JsonNode done = next(output);
                    assertThat(done.path("id").asInt()).isEqualTo(4);
                    assertThat(done.at("/result/stopReason").asText()).isEqualTo("end_turn");
                    JsonNode modeReply = next(output);
                    assertThat(modeReply.path("id").asInt()).isEqualTo(3);
                    assertThat(modeReply.path("result").isObject()).isTrue();

                    // 4. Headerless session/cancel notification also resolves params.sessionId cleanly.
                    when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any()))
                            .thenReturn(new CommandAdmission(SESSION, "turn-2", "running", false));
                    when(sessions.cancelTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq("turn-2")))
                            .thenAnswer(inv -> {
                                events.add(event(3, "turn-2", "turn.cancelled", null, Map.of(), true));
                                return new CommandAdmission(SESSION, "turn-2", "cancelled", false);
                            });
                    post(connection, null, """
                            {"jsonrpc":"2.0","id":5,"method":"session/prompt",
                             "params":{"sessionId":"s1","prompt":[{"type":"text","text":"Cancel me"}]}}
                            """, 202);
                    post(connection, null,
                            "{\"jsonrpc\":\"2.0\",\"method\":\"session/cancel\",\"params\":{\"sessionId\":\"s1\"}}",
                            202);
                    JsonNode cancelled = next(output);
                    assertThat(cancelled.path("id").asInt()).isEqualTo(5);
                    assertThat(cancelled.at("/result/stopReason").asText()).isEqualTo("cancelled");
                }
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void sessionPermissionRpcHandlesPermissionQuestionsAndErrorStatuses() throws Exception {
        stubApproval();
        when(actions.respond(eq(TENANT), eq(ACTOR), eq(SESSION), eq(ACTION), anyString(), eq("permission"),
                any(), eq("policy-1"), eq("allow"), isNull(), eq(false))).thenAnswer(invocation -> {
                    events.add(event(3, TURN, "item.output_text.delta", "message-1", Map.of("text", "Approved"), false));
                    return null;
                });

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            try (BufferedReader output = stream(connection, SESSION)) {
                post(connection, SESSION, PROMPT, 202);
                next(output); // delta
                next(output); // tool_call
                JsonNode approval = next(output);
                String requestId = approval.path("id").asText();

                // Unbound sessionId -> 403 error reply on Control stream.
                post(connection, null, """
                        {"jsonrpc":"2.0","id":20,"method":"session/permission","params":{
                         "requestId":"%s","sessionId":"s-unbound",
                         "outcome":{"outcome":"selected","optionId":"allow"}}}
                        """.formatted(requestId), 202);
                JsonNode unbound = next(control);
                assertThat(unbound.path("id").asInt()).isEqualTo(20);
                assertThat(unbound.at("/error/data/code").asText()).isEqualTo("acp_session_not_bound");
                assertThat(unbound.at("/error/data/httpStatus").asInt()).isEqualTo(403);

                // Unknown requestId -> 404 error reply on Control stream.
                post(connection, null, """
                        {"jsonrpc":"2.0","id":21,"method":"session/permission","params":{
                         "requestId":"permission-unknown",
                         "outcome":{"outcome":"selected","optionId":"allow"}}}
                        """, 202);
                JsonNode missing = next(control);
                assertThat(missing.path("id").asInt()).isEqualTo(21);
                assertThat(missing.at("/error/data/code").asText()).isEqualTo("acp_permission_not_found");
                assertThat(missing.at("/error/data/httpStatus").asInt()).isEqualTo(404);

                // Omit sessionId -> resolves owning tracking binding automatically and returns {}.
                post(connection, null, """
                        {"jsonrpc":"2.0","id":22,"method":"session/permission","params":{
                         "requestId":"%s",
                         "outcome":{"outcome":"selected","optionId":"allow"}}}
                        """.formatted(requestId), 202);
                JsonNode ok = next(control);
                assertThat(ok.path("id").asInt()).isEqualTo(22);
                assertThat(ok.path("result").isObject()).isTrue();

                // Duplicate vote before Turn finishes -> 409 error reply on Control stream.
                post(connection, null, """
                        {"jsonrpc":"2.0","id":23,"method":"session/permission","params":{
                         "requestId":"%s","sessionId":"s1",
                         "outcome":{"outcome":"selected","optionId":"allow"}}}
                        """.formatted(requestId), 202);
                JsonNode duplicate = next(control);
                assertThat(duplicate.path("id").asInt()).isEqualTo(23);
                assertThat(duplicate.at("/error/data/code").asText()).isEqualTo("acp_permission_already_resolved");
                assertThat(duplicate.at("/error/data/httpStatus").asInt()).isEqualTo(409);

                assertThat(next(output).at("/params/update/content/text").asText()).isEqualTo("Approved");
                events.add(event(4, TURN, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
                assertThat(next(output).at("/result/stopReason").asText()).isEqualTo("end_turn");

                // Question action answered via session/permission with explicit sessionId and answers map.
                JsonNode questionAction = json.readTree("""
                        {"actionId":"q-perm-1","turnId":"turn-q","state":"requested","kind":"question",
                         "functionCallId":"call-qp","toolName":"ask_user_question","inputRevision":1,
                         "policyRevision":"policy-q",
                         "questions":[{"id":"q1","prompt":"Env?","multiple":false,
                           "options":[{"id":"prod","label":"Production"}]}]}
                        """);
                when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(inv -> {
                    events.add(event(10, null, "action.updated", null,
                            Map.of("actionId", "q-perm-1", "state", "requested"), false));
                    return new CommandAdmission(SESSION, "turn-q", "running", false);
                });
                when(actions.get(TENANT, ACTOR, SESSION, "q-perm-1", true)).thenReturn(questionAction);
                AtomicReference<JsonNode> captured = new AtomicReference<>();
                when(actions.respond(eq(TENANT), eq(ACTOR), eq(SESSION), eq("q-perm-1"), anyString(), eq("question"),
                        any(), eq("policy-q"), isNull(), any(), eq(false))).thenAnswer(inv -> {
                            captured.set(inv.getArgument(9));
                            events.add(event(11, "turn-q", "turn.completed", null,
                                    Map.of("stopReason", "end_turn"), true));
                            return null;
                        });
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":24,"method":"session/prompt","params":{
                         "sessionId":"s1","prompt":[{"type":"text","text":"Ask via helper"}]}}
                        """, 202);
                next(output); // tool_call
                JsonNode qReq = next(output);
                post(connection, null, """
                        {"jsonrpc":"2.0","id":25,"method":"session/permission","params":{
                         "requestId":%s,"sessionId":"s1",
                         "outcome":{"outcome":"selected","optionId":"proceed_once"},
                         "answers":{"q1":"Production"}}}
                        """.formatted(qReq.path("id")), 202);
                JsonNode qOk = next(control);
                assertThat(qOk.path("id").asInt()).isEqualTo(25);
                assertThat(qOk.path("result").isObject()).isTrue();
                assertThat(next(output).at("/result/stopReason").asText()).isEqualTo("end_turn");
                assertThat(captured.get().at("/0/optionIds/0").asText()).isEqualTo("prod");
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void usageUpdateEmittedBeforeTurnCompletedWhenDiagnosticsMatchTurn() throws Exception {
        AtomicInteger turnNum = new AtomicInteger();
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(invocation -> {
            int num = turnNum.incrementAndGet();
            String tid = "turn-" + num;
            long base = (num - 1) * 2L;
            events.add(event(base + 1, tid, "item.output_text.delta", "m-" + num, Map.of("text", "Reply " + num),
                    false));
            events.add(event(base + 2, tid, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
            return new CommandAdmission(SESSION, tid, "running", false);
        });
        when(diagnostics.context(TENANT, ACTOR, SESSION))
                .thenReturn(json.readTree("""
                        {"stale":false,"context":{"turnId":"turn-1","inputTokens":1500,"contextWindowSize":128000}}
                        """))
                .thenReturn(json.readTree("""
                        {"stale":true,"context":{"turnId":"turn-2","inputTokens":2000,"contextWindowSize":128000}}
                        """));

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            try (BufferedReader output = stream(connection, SESSION)) {
                post(connection, SESSION, PROMPT, 202);
                assertThat(nextEvent(output).payload().at("/params/update/content/text").asText()).isEqualTo("Reply 1");
                SseFrame usage = nextEvent(output);
                assertThat(usage.id()).isEqualTo("200");
                assertThat(usage.payload().at("/params/update/sessionUpdate").asText()).isEqualTo("usage_update");
                assertThat(usage.payload().at("/params/update/used").asLong()).isEqualTo(1500L);
                assertThat(usage.payload().at("/params/update/size").asLong()).isEqualTo(128000L);
                SseFrame done1 = nextEvent(output);
                assertThat(done1.id()).isEqualTo("202");
                assertThat(done1.payload().path("id").asInt()).isEqualTo(3);
                assertThat(done1.payload().at("/result/stopReason").asText()).isEqualTo("end_turn");

                // Stale diagnostics context omits usage_update; the terminal reply keeps its slot.
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{
                         "sessionId":"s1","prompt":[{"type":"text","text":"Second turn"}]}}
                        """, 202);
                assertThat(nextEvent(output).payload().at("/params/update/content/text").asText()).isEqualTo("Reply 2");
                SseFrame done2 = nextEvent(output);
                assertThat(done2.id()).isEqualTo("402");
                assertThat(done2.payload().path("id").asInt()).isEqualTo(4);
                assertThat(done2.payload().at("/result/stopReason").asText()).isEqualTo("end_turn");
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void reportedTurnUsagePrecedesTheTerminalOnceAcrossReconnects() throws Exception {
        long textAt = 1_700_000_000_123L;
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(invocation -> {
            events.add(new EventRecord(TENANT, SESSION, 1L, "event-1", TURN, "item.output_text.delta",
                    Map.of("text", "Reply"), false, null, textAt, 1, 1, "m-1", null));
            events.add(event(2, TURN, "turn.completed", null, Map.of("stopReason", "end_turn",
                    "usage", Map.of("inputTokens", 300, "outputTokens", 30, "cachedReadTokens", 140)), true));
            return new CommandAdmission(SESSION, TURN, "running", false);
        });
        when(diagnostics.context(TENANT, ACTOR, SESSION)).thenReturn(json.readTree("""
                {"stale":false,"context":{"turnId":"turn-1","inputTokens":1500,"contextWindowSize":128000}}
                """));

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            try (BufferedReader output = stream(connection, SESSION)) {
                post(connection, SESSION, PROMPT, 202);
                assertThat(nextEvent(output).payload().at("/params/update/_meta/timestamp").asLong())
                        .isEqualTo(textAt);
                SseFrame context = nextEvent(output);
                assertThat(context.id()).isEqualTo("200");
                assertThat(context.payload().at("/params/update/sessionUpdate").asText()).isEqualTo("usage_update");
                SseFrame usage = nextEvent(output);
                assertThat(usage.id()).isEqualTo("201");
                assertThat(usage.payload().at("/params/update")).isEqualTo(json.readTree("""
                        {"sessionUpdate":"agent_message_chunk","messageId":"item_turn-1_assistant",
                         "content":{"type":"text","text":""},
                         "_meta":{"usage":{"inputTokens":300,"outputTokens":30,"cachedReadTokens":140}}}
                        """));
                assertThat(nextEvent(output).id()).isEqualTo("202");
            }
            // Each frame the client missed is replayed in its own slot, also when the diagnostics went stale.
            when(diagnostics.context(TENANT, ACTOR, SESSION)).thenReturn(json.readTree("{\"stale\":true}"));
            for (List<String> resume : List.of(List.of("100", "201", "202"), List.of("200", "201", "202"),
                    List.of("201", "202"))) {
                try (BufferedReader resumed = stream(connection, SESSION, resume.getFirst())) {
                    for (String id : resume.subList(1, resume.size())) {
                        SseFrame frame = nextEvent(resumed);
                        assertThat(frame.id()).isEqualTo(id);
                        assertThat(frame.payload().has("result")).isEqualTo("202".equals(id));
                    }
                }
            }
            try (BufferedReader afterTerminal = stream(connection, SESSION, "202")) {
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":6,"method":"session/cancel","params":{"sessionId":"s1"}}
                        """, 202);
                assertThat(nextEvent(afterTerminal).payload().path("id").asInt()).isEqualTo(6);
            }
        } finally {
            close(connection);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"turn.failed", "turn.cancelled"})
    void unfinishedTurnReportsItsUsageBeforeTheTerminal(String type) throws Exception {
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(invocation -> {
            events.add(event(1, TURN, type, null,
                    Map.of("usage", Map.of("inputTokens", 300, "outputTokens", 30)), true));
            return new CommandAdmission(SESSION, TURN, "running", false);
        });
        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            try (BufferedReader output = stream(connection, SESSION)) {
                post(connection, SESSION, PROMPT, 202);
                SseFrame usage = nextEvent(output);
                assertThat(usage.id()).isEqualTo("101");
                assertThat(usage.payload().at("/params/update/_meta/usage/inputTokens").asLong()).isEqualTo(300L);
                assertThat(nextEvent(output).id()).isEqualTo("102");
            }
            try (BufferedReader afterUsage = stream(connection, SESSION, "101")) {
                SseFrame terminal = nextEvent(afterUsage);
                assertThat(terminal.id()).isEqualTo("102");
                assertThat(terminal.payload().path("id").asInt()).isEqualTo(3);
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void webSocketUpgradeMultiplexesLifecyclePermissionsModeCloseAndRejectsInvalidFrames() throws Exception {
        stubApproval();
        when(sessions.queryWebShellSessionApproval(TENANT, ACTOR, SESSION)).thenReturn(
                new WebShellSessionApproval("default", 0L, List.of("default", "auto-edit", "yolo"),
                        true, false, true, true, false, null));
        when(sessions.changeWebShellSessionApproval(eq(TENANT), eq(ACTOR), eq(SESSION), anyString(),
                eq("yolo"), eq(0L), isNull()))
                .thenReturn(new WebShellApprovalChangeResult(SESSION, "yolo", 1L, false, false, null));
        when(actions.respond(eq(TENANT), eq(ACTOR), eq(SESSION), eq(ACTION), anyString(), eq("permission"),
                any(), eq("policy-1"), eq("allow"), isNull(), eq(false))).thenAnswer(invocation -> {
                    events.add(event(3, TURN, "item.output_text.delta", "message-1",
                            Map.of("text", "WS Approved"), false));
                    events.add(event(4, TURN, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
                    return null;
                });
        when(diagnostics.context(TENANT, ACTOR, SESSION)).thenReturn(json.readTree("""
                {"stale":false,"context":{"turnId":"turn-1","inputTokens":900,"contextWindowSize":64000}}
                """));
        when(lifecycle.admitPublic(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq(OperationKind.CLOSE)))
                .thenReturn(new PublicCommandOperation("op-ws-close", SESSION, "close_session",
                        "completed", "admitted", "delivered", "rcpt-ws", false, null, null));

        // 1. Actorless upgrade is refused with 401 before opening WebSocket.
        assertThatThrownBy(() -> http.newWebSocketBuilder()
                .header("X-Qwen-Tenant-Id", TENANT)
                .buildAsync(URI.create("ws://127.0.0.1:" + port + "/acp"), new WsCollector())
                .get(5, TimeUnit.SECONDS))
                .hasCauseInstanceOf(WebSocketHandshakeException.class)
                .satisfies(error -> assertThat(((WebSocketHandshakeException) error.getCause())
                        .getResponse().statusCode()).isEqualTo(401));

        // 2. Sending non-initialize as first frame receives error and closes with 1008.
        WsCollector uninitCollector = new WsCollector();
        WebSocket uninitWs = connectWs(uninitCollector);
        uninitWs.sendText("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"authenticate\",\"params\":{}}", true)
                .get(5, TimeUnit.SECONDS);
        JsonNode uninitErr = uninitCollector.nextJson(json);
        assertThat(uninitErr.path("id").asInt()).isEqualTo(1);
        assertThat(uninitErr.at("/error/code").asInt()).isEqualTo(-32600);
        assertThat(uninitErr.at("/error/data/code").asText()).isEqualTo("acp_not_initialized");
        assertThat(uninitCollector.awaitCloseCode()).isEqualTo(1008);

        // 3. Binary frame closes with 1003 Unsupported Data.
        WsCollector binCollector = new WsCollector();
        WebSocket binWs = connectWs(binCollector);
        binWs.sendBinary(ByteBuffer.wrap(new byte[] {1, 2, 3}), true).get(5, TimeUnit.SECONDS);
        assertThat(binCollector.awaitCloseCode()).isEqualTo(1003);

        // 4. Full multiplexed lifecycle on one WebSocket connection.
        WsCollector collector = new WsCollector();
        WebSocket ws = connectWs(collector);
        try {
            ws.sendText("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":1}}",
                    true).get(5, TimeUnit.SECONDS);
            JsonNode initReply = collector.nextJson(json);
            assertThat(initReply.path("id").asInt()).isEqualTo(1);
            assertThat(initReply.at("/result/protocolVersion").asInt()).isEqualTo(1);

            // Batch array returns 501 JSON-RPC error without closing socket.
            ws.sendText("[{\"jsonrpc\":\"2.0\",\"id\":99,\"method\":\"authenticate\"}]", true)
                    .get(5, TimeUnit.SECONDS);
            JsonNode batchErr = collector.nextJson(json);
            assertThat(batchErr.at("/error/data/code").asText()).isEqualTo("acp_batch_unsupported");
            assertThat(batchErr.at("/error/data/httpStatus").asInt()).isEqualTo(501);

            ws.sendText("""
                    {"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/workspaces/ws","mcpServers":[]}}
                    """, true).get(5, TimeUnit.SECONDS);
            JsonNode created = collector.nextJson(json);
            assertThat(created.path("id").asInt()).isEqualTo(2);
            assertThat(created.at("/result/sessionId").asText()).isEqualTo(SESSION);

            ws.sendText("""
                    {"jsonrpc":"2.0","id":3,"method":"session/set_mode",
                     "params":{"sessionId":"s1","modeId":"yolo"}}
                    """, true).get(5, TimeUnit.SECONDS);
            JsonNode modeReply = collector.nextJson(json);
            assertThat(modeReply.path("id").asInt()).isEqualTo(3);
            assertThat(modeReply.path("result").isObject()).isTrue();

            ws.sendText("""
                    {"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{
                     "sessionId":"s1","prompt":[{"type":"text","text":"Run over WS"}]}}
                    """, true).get(5, TimeUnit.SECONDS);
            assertThat(collector.nextJson(json).at("/params/update/content/text").asText()).isEqualTo("Before");
            assertThat(collector.nextJson(json).at("/params/update/sessionUpdate").asText()).isEqualTo("tool_call");
            JsonNode approval = collector.nextJson(json);
            assertThat(approval.path("method").asText()).isEqualTo("session/request_permission");

            // Approve via session/permission without sessionId on the same WebSocket.
            ws.sendText("""
                    {"jsonrpc":"2.0","id":5,"method":"session/permission","params":{
                     "requestId":%s,"outcome":{"outcome":"selected","optionId":"allow"}}}
                    """.formatted(approval.path("id")), true).get(5, TimeUnit.SECONDS);
            List<JsonNode> settledFrames = new ArrayList<>();
            for (int index = 0; index < 4; index++) {
                settledFrames.add(collector.nextJson(json));
            }
            assertThat(settledFrames).anySatisfy(frame -> {
                assertThat(frame.path("id").asInt()).isEqualTo(5);
                assertThat(frame.path("result").isObject()).isTrue();
            });
            assertThat(settledFrames).anySatisfy(frame ->
                    assertThat(frame.at("/params/update/content/text").asText()).isEqualTo("WS Approved"));
            assertThat(settledFrames).anySatisfy(frame -> {
                assertThat(frame.at("/params/update/sessionUpdate").asText()).isEqualTo("usage_update");
                assertThat(frame.at("/params/update/used").asLong()).isEqualTo(900L);
                assertThat(frame.at("/params/update/size").asLong()).isEqualTo(64000L);
            });
            assertThat(settledFrames).anySatisfy(frame -> {
                assertThat(frame.path("id").asInt()).isEqualTo(4);
                assertThat(frame.at("/result/stopReason").asText()).isEqualTo("end_turn");
            });

            // Second prompt on the same WS answered via direct JSON-RPC permission response (without sessionId).
            JsonNode secondAction = json.readTree("""
                    {"actionId":"act-ws-2","turnId":"turn-ws-2","state":"requested","kind":"permission",
                     "functionCallId":"call-ws-2","toolName":"write_file","inputRevision":1,"policyRevision":"policy-2",
                     "options":[{"id":"allow","label":"Allow"}]}
                    """);
            when(actions.get(TENANT, ACTOR, SESSION, "act-ws-2", true)).thenReturn(secondAction);
            when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(inv -> {
                events.add(event(10, null, "action.updated", null,
                        Map.of("actionId", "act-ws-2", "state", "requested"), false));
                return new CommandAdmission(SESSION, "turn-ws-2", "running", false);
            });
            when(actions.respond(eq(TENANT), eq(ACTOR), eq(SESSION), eq("act-ws-2"), anyString(), eq("permission"),
                    any(), eq("policy-2"), eq("allow"), isNull(), eq(false))).thenAnswer(inv -> {
                        events.add(event(11, "turn-ws-2", "turn.completed", null,
                                Map.of("stopReason", "end_turn"), true));
                        return null;
                    });
            ws.sendText("""
                    {"jsonrpc":"2.0","id":7,"method":"session/prompt","params":{
                     "sessionId":"s1","prompt":[{"type":"text","text":"Direct reply over WS"}]}}
                    """, true).get(5, TimeUnit.SECONDS);
            assertThat(collector.nextJson(json).at("/params/update/sessionUpdate").asText()).isEqualTo("tool_call");
            JsonNode secondApproval = collector.nextJson(json);
            assertThat(secondApproval.path("method").asText()).isEqualTo("session/request_permission");
            ws.sendText("""
                    {"jsonrpc":"2.0","id":%s,"result":{"outcome":{"outcome":"selected","optionId":"allow"}}}
                    """.formatted(secondApproval.path("id")), true).get(5, TimeUnit.SECONDS);
            JsonNode secondDone = collector.nextJson(json);
            assertThat(secondDone.path("id").asInt()).isEqualTo(7);
            assertThat(secondDone.at("/result/stopReason").asText()).isEqualTo("end_turn");

            ws.sendText("{\"jsonrpc\":\"2.0\",\"id\":6,\"method\":\"session/close\",\"params\":{\"sessionId\":\"s1\"}}",
                    true).get(5, TimeUnit.SECONDS);
            JsonNode closed = collector.nextJson(json);
            assertThat(closed.path("id").asInt()).isEqualTo(6);
            assertThat(closed.path("result").isObject()).isTrue();
        } finally {
            ws.sendClose(WebSocket.NORMAL_CLOSURE, "done").get(5, TimeUnit.SECONDS);
            collector.awaitCloseCode();
        }

        // Disconnect deletes the SQL connection row promptly.
        long deadline = System.nanoTime() + Duration.ofSeconds(5).toNanos();
        Long remaining = 1L;
        while (System.nanoTime() < deadline) {
            remaining = jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_acp_connection WHERE tenant_id = ?", Long.class, TENANT);
            if (remaining != null && remaining == 0L) {
                break;
            }
            Thread.sleep(25L);
        }
        assertThat(remaining).isZero();
    }

    @Test
    void turnTerminalResumeRecoversAcrossStaleAndFreshDiagnosticsFlips() throws Exception {
        AtomicInteger turnNum = new AtomicInteger();
        AtomicReference<JsonNode> diagResponse = new AtomicReference<>(json.readTree("""
                {"stale":true,"context":{"turnId":"turn-1","inputTokens":1500,"contextWindowSize":128000}}
                """));
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(invocation -> {
            int num = turnNum.incrementAndGet();
            String tid = "turn-" + num;
            long base = (num - 1) * 2L;
            events.add(event(base + 1, tid, "item.output_text.delta", "m-" + num, Map.of("text", "Reply " + num),
                    false));
            events.add(event(base + 2, tid, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
            return new CommandAdmission(SESSION, tid, "running", false);
        });
        when(diagnostics.context(TENANT, ACTOR, SESSION)).thenAnswer(ignored -> diagResponse.get());

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            create(connection, control);
            // 1. Turn 1 settles while diagnostics are stale -> terminal emitted at 202 (DONE, lastEmittedId=202).
            try (BufferedReader output = stream(connection, SESSION)) {
                post(connection, SESSION, PROMPT, 202);
                assertThat(nextEvent(output).id()).isEqualTo("100");
                SseFrame done1 = nextEvent(output);
                assertThat(done1.id()).isEqualTo("202");
                assertThat(done1.payload().path("id").asInt()).isEqualTo(3);
            }
            // Diagnostics turn fresh for turn-1; resuming below 200 must emit usage@200 + term@202.
            diagResponse.set(json.readTree("""
                    {"stale":false,"context":{"turnId":"turn-1","inputTokens":1500,"contextWindowSize":128000}}
                    """));
            try (BufferedReader resumedBelow = stream(connection, SESSION, "100")) {
                SseFrame usage = nextEvent(resumedBelow);
                assertThat(usage.id()).isEqualTo("200");
                assertThat(usage.payload().at("/params/update/sessionUpdate").asText()).isEqualTo("usage_update");
                SseFrame term = nextEvent(resumedBelow);
                assertThat(term.id()).isEqualTo("202");
                assertThat(term.payload().path("id").asInt()).isEqualTo(3);
                assertThat(term.payload().at("/result/stopReason").asText()).isEqualTo("end_turn");
            }

            // 2. Turn 2 settles with fresh diagnostics -> usage@400 + terminal@402 (DONE, lastEmittedId=402).
            diagResponse.set(json.readTree("""
                    {"stale":false,"context":{"turnId":"turn-2","inputTokens":2400,"contextWindowSize":128000}}
                    """));
            try (BufferedReader output = stream(connection, SESSION, "202")) {
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{
                         "sessionId":"s1","prompt":[{"type":"text","text":"Second turn"}]}}
                        """, 202);
                assertThat(nextEvent(output).id()).isEqualTo("300");
                assertThat(nextEvent(output).id()).isEqualTo("400");
                SseFrame done2 = nextEvent(output);
                assertThat(done2.id()).isEqualTo("402");
                assertThat(done2.payload().path("id").asInt()).isEqualTo(4);
            }
            // Diagnostics turn stale; client resumes at 400 (received usage@400, missed term@402) -> receives term@402.
            diagResponse.set(json.readTree("""
                    {"stale":true,"context":{"turnId":"turn-2","inputTokens":2400,"contextWindowSize":128000}}
                    """));
            try (BufferedReader resumedAfterUsage = stream(connection, SESSION, "400")) {
                SseFrame replayedTerm = nextEvent(resumedAfterUsage);
                assertThat(replayedTerm.id()).isEqualTo("402");
                assertThat(replayedTerm.payload().path("id").asInt()).isEqualTo(4);
                assertThat(replayedTerm.payload().at("/result/stopReason").asText()).isEqualTo("end_turn");

                // 3. Turn 3 completes with stale=false but mismatched turnId -> omits usage_update, terminal at 602.
                diagResponse.set(json.readTree("""
                        {"stale":false,"context":{"turnId":"turn-other","inputTokens":999,"contextWindowSize":128000}}
                        """));
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":5,"method":"session/prompt","params":{
                         "sessionId":"s1","prompt":[{"type":"text","text":"Third turn"}]}}
                        """, 202);
                assertThat(nextEvent(resumedAfterUsage).id()).isEqualTo("500");
                SseFrame done3 = nextEvent(resumedAfterUsage);
                assertThat(done3.id()).isEqualTo("602");
                assertThat(done3.payload().path("id").asInt()).isEqualTo(5);
            }
            // Reconnect at 602 after stale/no-usage settlement with fresh turn-3 diagnostics must not duplicate it.
            diagResponse.set(json.readTree("""
                    {"stale":false,"context":{"turnId":"turn-3","inputTokens":3000,"contextWindowSize":128000}}
                    """));
            try (BufferedReader resumedAtTerm = stream(connection, SESSION, "602")) {
                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":6,"method":"session/cancel","params":{"sessionId":"s1"}}
                        """, 202);
                SseFrame cancelReply = nextEvent(resumedAtTerm);
                assertThat(cancelReply.id()).isEqualTo("667");
                assertThat(cancelReply.payload().path("id").asInt()).isEqualTo(6);
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void sdkInitializeWithoutProtocolVersion413And429EnvelopesAndDeletedSessionPermission404() throws Exception {
        // Exact AcpHttpTransport initialize payload without protocolVersion defaults to 1.
        var sdkInit = post(null, null, """
                {"jsonrpc":"2.0","id":1,"method":"initialize",
                 "params":{"clientInfo":{"name":"qwen-code-sdk","version":"1.0.0"}}}
                """, 200);
        String connection = sdkInit.headers().firstValue("Acp-Connection-Id").orElseThrow();
        assertThat(json.readTree(sdkInit.body()).at("/result/protocolVersion").asInt()).isEqualTo(1);

        // Non-integral protocolVersion is still rejected with 400 acp_invalid_params.
        var badVersion = post(null, null,
                "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"v1\"}}",
                400);
        assertThat(json.readTree(badVersion.body()).at("/error/data/code").asText()).isEqualTo("acp_invalid_params");

        try (BufferedReader control = stream(connection, null)) {
            // Body > 10 MiB returns 413 JSON-RPC envelope.
            String oversized = "{\"jsonrpc\":\"2.0\",\"id\":9,\"method\":\"authenticate\",\"params\":{\"pad\":\""
                    + "a".repeat(ManagedAcpController.MAX_REQUEST_BYTES + 16) + "\"}}";
            var tooLarge = post(connection, null, oversized, 413);
            JsonNode largeBody = json.readTree(tooLarge.body());
            assertThat(largeBody.at("/error/data/code").asText()).isEqualTo("acp_payload_too_large");
            assertThat(largeBody.at("/error/data/httpStatus").asInt()).isEqualTo(413);

            // Deleted backing session propagates 404 session_not_found instead of acp_permission_not_found.
            create(connection, control);
            post(connection, SESSION, PROMPT, 202);
            when(actions.get(TENANT, ACTOR, SESSION, "act-deleted", true))
                    .thenThrow(new ManagedAgentException(404, "session_not_found", "The Session was not found."));
            post(connection, null, """
                    {"jsonrpc":"2.0","id":20,"method":"session/permission","params":{
                     "requestId":"permission-act-deleted","sessionId":"s1",
                     "outcome":{"outcome":"selected","optionId":"allow"}}}
                    """, 202);
            JsonNode permNotFound = next(control);
            assertThat(permNotFound.path("id").asInt()).isEqualTo(20);
            assertThat(permNotFound.at("/error/data/code").asText()).isEqualTo("session_not_found");
            assertThat(permNotFound.at("/error/data/httpStatus").asInt()).isEqualTo(404);

            // Reaching MAX_SESSIONS (16) returns 429 acp_session_limit JSON-RPC envelope.
            String connHash = DigestUtils.sha256Hex(connection);
            for (int index = 2; index <= 16; index++) {
                jdbc.update("INSERT INTO ma_acp_session_binding (connection_hash, session_id, stream_gen,"
                                + " stream_floor_seq, last_emitted_id, prompt_state, gmt_create, gmt_modified)"
                                + " VALUES (?, ?, 0, 0, 0, 'IDLE', 1, 1)",
                        connHash, "s-fill-" + index);
            }
            var sessionCap = post(connection, null, """
                    {"jsonrpc":"2.0","id":21,"method":"session/new","params":{"cwd":"/workspaces/ws","mcpServers":[]}}
                    """, 429);
            JsonNode capBody = json.readTree(sessionCap.body());
            assertThat(capBody.path("id").asInt()).isEqualTo(21);
            assertThat(capBody.at("/error/data/code").asText()).isEqualTo("acp_session_limit");
            assertThat(capBody.at("/error/data/httpStatus").asInt()).isEqualTo(429);
        } finally {
            close(connection);
        }
    }

    @Test
    void webSocketSupportsSdkInitPingKeepaliveInitTimeoutOversize413AndResumeLoadPumps() throws Exception {
        // 1. Silent uninitialized client is closed with 1008 when initTimeout elapses.
        Object originalTimeout = ReflectionTestUtils.getField(wsHandler, "initTimeout");
        try {
            ReflectionTestUtils.setField(wsHandler, "initTimeout", Duration.ofMillis(150));
            WsCollector silentCollector = new WsCollector();
            connectWs(silentCollector);
            assertThat(silentCollector.awaitCloseCode()).isEqualTo(1008);
        } finally {
            ReflectionTestUtils.setField(wsHandler, "initTimeout", originalTimeout);
        }

        // 2. SDK initialize without protocolVersion succeeds, emits protocol Ping keepalive, handles 413, and
        //    attaches Session pumps on both session/resume and session/load.
        PublicSession stored = mock(PublicSession.class);
        when(stored.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(stored);
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, "s2")).thenReturn(stored);
        SessionRecord session2 = mock(SessionRecord.class);
        when(session2.lastSequence()).thenReturn(0L);
        when(sessions.requireReadableSession(TENANT, ACTOR, "s2")).thenReturn(session2);
        when(sessions.listPublicTurns(TENANT, ACTOR, SESSION, null, 20))
                .thenReturn(new PublicList<>("list", List.of(), false, null));
        when(sessions.listPublicTurns(TENANT, ACTOR, "s2", null, 20))
                .thenReturn(new PublicList<>("list", List.of(), false, null));
        when(sessions.listPublicItemsForHandoff(TENANT, ACTOR, "s2", null, 50))
                .thenReturn(handoffPage(List.of(), false, null, 0L));
        List<EventRecord> s2Events = new CopyOnWriteArrayList<>();
        when(sessions.sessionEvents(eq(TENANT), eq(ACTOR), eq("s2"), anyLong(), eq(100))).thenAnswer(inv -> {
            long after = inv.getArgument(3);
            return new PublicList<>("list", s2Events.stream().filter(e -> e.sequence() > after).toList(), false, null);
        });
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(inv -> {
            events.add(event(1, "turn-r", "item.output_text.delta", "m-r", Map.of("text", "Resumed reply"), false));
            events.add(event(2, "turn-r", "turn.completed", null, Map.of("stopReason", "end_turn"), true));
            return new CommandAdmission(SESSION, "turn-r", "running", false);
        });
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq("s2"), any())).thenAnswer(inv -> {
            s2Events.add(event(1, "turn-l", "item.output_text.delta", "m-l", Map.of("text", "Loaded reply"), false));
            s2Events.add(event(2, "turn-l", "turn.completed", null, Map.of("stopReason", "end_turn"), true));
            return new CommandAdmission("s2", "turn-l", "running", false);
        });

        WsCollector collector = new WsCollector();
        WebSocket ws = connectWs(collector);
        try {
            ws.sendText("""
                    {"jsonrpc":"2.0","id":1,"method":"initialize",
                     "params":{"clientInfo":{"name":"qwen-code-sdk","version":"1.0.0"}}}
                    """, true).get(5, TimeUnit.SECONDS);
            JsonNode initReply = collector.nextJson(json);
            assertThat(initReply.path("id").asInt()).isEqualTo(1);
            assertThat(initReply.at("/result/protocolVersion").asInt()).isEqualTo(1);
            // Control stream emits an immediate protocol Ping keepalive on idle first pass.
            collector.awaitPing();

            // Exactly MAX_REQUEST_BYTES + 1 byte text frame hits per-session limit and returns JSON-RPC 413.
            String prefix = "{\"jsonrpc\":\"2.0\",\"id\":99,\"method\":\"authenticate\",\"params\":{\"p\":\"";
            String suffix = "\"}}";
            int padLen = ManagedAcpController.MAX_REQUEST_BYTES + 1 - prefix.length() - suffix.length();
            ws.sendText(prefix + "x".repeat(padLen) + suffix, true).get(5, TimeUnit.SECONDS);
            JsonNode tooLarge = collector.nextJson(json);
            assertThat(tooLarge.at("/error/data/code").asText()).isEqualTo("acp_payload_too_large");
            assertThat(tooLarge.at("/error/data/httpStatus").asInt()).isEqualTo(413);

            // session/resume attaches Session pump and streams prompt output on the same WebSocket.
            ws.sendText("""
                    {"jsonrpc":"2.0","id":2,"method":"session/resume",
                     "params":{"sessionId":"s1","cwd":"/workspaces/ws","mcpServers":[]}}
                    """, true).get(5, TimeUnit.SECONDS);
            assertThat(collector.nextJson(json).at("/result/sessionId").asText()).isEqualTo(SESSION);
            ws.sendText("""
                    {"jsonrpc":"2.0","id":3,"method":"session/prompt",
                     "params":{"sessionId":"s1","prompt":[{"type":"text","text":"After resume"}]}}
                    """, true).get(5, TimeUnit.SECONDS);
            assertThat(collector.nextJson(json).at("/params/update/content/text").asText()).isEqualTo("Resumed reply");
            assertThat(collector.nextJson(json).path("id").asInt()).isEqualTo(3);

            // session/load attaches Session pump and streams prompt output on the same WebSocket.
            ws.sendText("""
                    {"jsonrpc":"2.0","id":4,"method":"session/load",
                     "params":{"sessionId":"s2","cwd":"/workspaces/ws","mcpServers":[]}}
                    """, true).get(5, TimeUnit.SECONDS);
            assertThat(collector.nextJson(json).path("id").asInt()).isEqualTo(4);
            ws.sendText("""
                    {"jsonrpc":"2.0","id":5,"method":"session/prompt",
                     "params":{"sessionId":"s2","prompt":[{"type":"text","text":"After load"}]}}
                    """, true).get(5, TimeUnit.SECONDS);
            assertThat(collector.nextJson(json).at("/params/update/content/text").asText()).isEqualTo("Loaded reply");
            assertThat(collector.nextJson(json).path("id").asInt()).isEqualTo(5);
        } finally {
            ws.sendClose(WebSocket.NORMAL_CLOSURE, "done").get(5, TimeUnit.SECONDS);
            collector.awaitCloseCode();
        }
    }

    @Test
    void sdkInteropOptionalMcpServersWorkspaceCwdListAndSingleReaderTakeover() throws Exception {
        PublicWorkspace ws = new PublicWorkspace("ws", ".", 1, "active");
        PublicWorkspace otherWs = new PublicWorkspace("other-ws", ".", 1, "active");
        PublicSession matching = new PublicSession(SESSION, "agent.session", "qwen-code", null, null, "active",
                1_700_000_000L, 1_700_000_100L, Map.of("title", "Matching"), null, 0L, 0L, 0L, null, ws,
                null, null, null, null, null, null);
        PublicSession other = new PublicSession("s-other", "agent.session", "qwen-code", null, null, "active",
                1_700_000_000L, 1_700_000_100L, Map.of("title", "Other"), null, 0L, 0L, 0L, null, otherWs,
                null, null, null, null, null, null);
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(matching);
        when(sessions.listPublicSessions(eq(TENANT), eq(ACTOR), any(), anyInt(), any(), any()))
                .thenReturn(new PublicList<>("list", List.of(matching, other), false, null));
        when(sessions.listPublicTurns(TENANT, ACTOR, SESSION, null, 20))
                .thenReturn(new PublicList<>("list", List.of(), false, null));
        when(sessions.listPublicItemsForHandoff(TENANT, ACTOR, SESSION, null, 50))
                .thenReturn(handoffPage(List.of(), false, null, 0L));
        when(sessions.queryWebShellSessionModels(TENANT, ACTOR, SESSION)).thenReturn(new WebShellSessionModels(
                List.of(new WebShellModelOption("qwen-max", "Qwen Max")),
                new WebShellModelSelection("qwen-max", 0L), true));
        when(sessions.queryWebShellSessionApproval(TENANT, ACTOR, SESSION)).thenReturn(
                new WebShellSessionApproval("default", 0L, List.of("default", "auto-edit", "yolo"),
                        true, true, true, true, false, null));
        when(sessions.changeWebShellSessionModel(eq(TENANT), eq(ACTOR), eq(SESSION), anyString(),
                eq("qwen-max"), eq(0L)))
                .thenReturn(mock(WebShellModelChangeResult.class));
        when(sessions.changeWebShellSessionApproval(eq(TENANT), eq(ACTOR), eq(SESSION), anyString(),
                eq("auto-edit"), eq(0L), isNull()))
                .thenReturn(mock(WebShellApprovalChangeResult.class));

        String connection = initialize();
        try {
            // Non-empty or non-array mcpServers still return 400 acp_invalid_params.
            var nonEmptyMcp = post(connection, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/new",
                     "params":{"cwd":"/workspaces/ws","mcpServers":[{"name":"ext"}]}}
                    """, 400);
            assertThat(json.readTree(nonEmptyMcp.body()).at("/error/data/code").asText())
                    .isEqualTo("acp_invalid_params");
            var invalidMcp = post(connection, null, """
                    {"jsonrpc":"2.0","id":3,"method":"session/new",
                     "params":{"cwd":"/workspaces/ws","mcpServers":"bad"}}
                    """, 400);
            assertThat(json.readTree(invalidMcp.body()).at("/error/data/code").asText())
                    .isEqualTo("acp_invalid_params");

            // session/new, session/resume, session/load all accept omitted or null mcpServers.
            try (BufferedReader control1 = stream(connection, null)) {
                post(connection, null, """
                        {"jsonrpc":"2.0","id":4,"method":"session/new","params":{"cwd":"/workspaces/ws"}}
                        """, 202);
                assertThat(next(control1).at("/result/sessionId").asText()).isEqualTo(SESSION);

                // session/list accepts workspaceCwd (SDK GET /workspace/:cwd/sessions) and rejects conflicts.
                post(connection, null, """
                        {"jsonrpc":"2.0","id":5,"method":"session/list","params":{"workspaceCwd":"/workspaces/ws"}}
                        """, 202);
                JsonNode listed = next(control1);
                assertThat(listed.at("/result/sessions")).hasSize(1);
                assertThat(listed.at("/result/sessions/0/sessionId").asText()).isEqualTo(SESSION);

                var mismatch = post(connection, null, """
                        {"jsonrpc":"2.0","id":6,"method":"session/list",
                         "params":{"cwd":"/workspaces/ws","workspaceCwd":"/workspaces/other-ws"}}
                        """, 400);
                assertThat(json.readTree(mismatch.body()).at("/error/data/code").asText())
                        .isEqualTo("acp_invalid_params");

                // Single-reader Control SSE takeover without Last-Event-ID supersedes control1 cleanly.
                try (BufferedReader control2 = stream(connection, null)) {
                    post(connection, null, """
                            {"jsonrpc":"2.0","id":7,"method":"session/resume",
                             "params":{"sessionId":"s1","cwd":"/workspaces/ws","mcpServers":null}}
                            """, 202);
                    assertThat(next(control2).at("/result/sessionId").asText()).isEqualTo(SESSION);

                    post(connection, null, """
                            {"jsonrpc":"2.0","id":8,"method":"session/load",
                             "params":{"sessionId":"s1","cwd":"/workspaces/ws"}}
                            """, 202);
                    assertThat(next(control2).path("id").asInt()).isEqualTo(8);
                }

                // Single-reader Session SSE takeover without Last-Event-ID (matching AcpHttpTransport
                // sessionReplyPump release + immediate follow-up RPC / subscribeEvents).
                try (BufferedReader session1 = stream(connection, SESSION)) {
                    post(connection, null, """
                            {"jsonrpc":"2.0","id":9,"method":"session/set_model",
                             "params":{"sessionId":"s1","modelId":"qwen-max"}}
                            """, 202);
                    assertThat(next(session1).path("id").asInt()).isEqualTo(9);

                    // Immediately open a replacement Session SSE without Last-Event-ID while session1 is open.
                    try (BufferedReader session2 = stream(connection, SESSION)) {
                        post(connection, null, """
                                {"jsonrpc":"2.0","id":10,"method":"session/set_config_option",
                                 "params":{"sessionId":"s1","configId":"mode","value":"auto-edit"}}
                                """, 202);
                        JsonNode modeReply = next(session2);
                        assertThat(modeReply.path("id").asInt()).isEqualTo(10);
                        assertThat(modeReply.at("/result/configOptions")).isNotEmpty();
                    }
                }
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void sessionPermissionSucceedsWhilePreAttachSessionLoadIsPendingOnControlStream() throws Exception {
        stubApproval();
        PublicSession session2 = mock(PublicSession.class);
        when(session2.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        SessionRecord record2 = mock(SessionRecord.class);
        when(record2.lastSequence()).thenReturn(0L);
        when(sessions.requireReadableSession(TENANT, ACTOR, "s2")).thenReturn(record2);
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, "s2")).thenReturn(session2);
        when(sessions.listPublicItemsForHandoff(TENANT, ACTOR, "s2", null, 50))
                .thenReturn(handoffPage(List.of(), false, null, 0L));
        when(sessions.listPublicTurns(TENANT, ACTOR, "s2", null, 20))
                .thenReturn(new PublicList<>("list", List.of(), false, null));
        when(actions.respond(eq(TENANT), eq(ACTOR), eq(SESSION), eq(ACTION), anyString(), eq("permission"),
                any(), eq("policy-1"), eq("allow"), isNull(), eq(false))).thenAnswer(inv -> {
                    events.add(event(3, TURN, "item.output_text.delta", "message-1", Map.of("text", "Approved"), false));
                    events.add(event(4, TURN, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
                    return null;
                });

        String connection = initialize();
        try {
            // Create s1 before opening Control SSE; control stream remains detached.
            post(connection, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/workspaces/ws"}}
                    """, 202);
            try (BufferedReader output = stream(connection, SESSION)) {
                post(connection, null, PROMPT, 202);
                assertThat(next(output).at("/params/update/content/text").asText()).isEqualTo("Before");
                assertThat(next(output).at("/params/update/sessionUpdate").asText()).isEqualTo("tool_call");
                JsonNode approval = next(output);
                assertThat(approval.path("method").asText()).isEqualTo("session/request_permission");
                String requestId = approval.at("/params/_meta/qwen/requestId").asText();
                assertThat(requestId).isEqualTo(ACTION);

                // Queue an unrelated pre-attach session/load that remains PENDING until Control SSE opens.
                post(connection, null, """
                        {"jsonrpc":"2.0","id":4,"method":"session/load",
                         "params":{"sessionId":"s2","cwd":"/workspaces/ws"}}
                        """, 202);

                // Synchronous session/permission must NOT fail with 409 acp_busy while session/load is PENDING.
                post(connection, null, """
                        {"jsonrpc":"2.0","id":5,"method":"session/permission","params":{
                         "requestId":"%s","sessionId":"s1",
                         "outcome":{"outcome":"selected","optionId":"allow"}}}
                        """.formatted(requestId), 202);
                assertThat(next(output).at("/params/update/content/text").asText()).isEqualTo("Approved");
                JsonNode terminal = next(output);
                assertThat(terminal.path("id").asInt()).isEqualTo(3);
                assertThat(terminal.at("/result/stopReason").asText()).isEqualTo("end_turn");
            }

            // Attaching Control SSE later drains session/new, session/load, and session/permission in order.
            try (BufferedReader control = stream(connection, null)) {
                assertThat(next(control).path("id").asInt()).isEqualTo(2);
                assertThat(next(control).path("id").asInt()).isEqualTo(4);
                JsonNode permReply = next(control);
                assertThat(permReply.path("id").asInt()).isEqualTo(5);
                assertThat(permReply.path("result").isObject()).isTrue();
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void webSocketPreInitAdmissionCapEnforces503AndReleasesExactOnce() throws Exception {
        String capTenant = "ws-cap-tenant";
        List<WebSocket> opened = new ArrayList<>();
        List<WsCollector> collectors = new ArrayList<>();
        Object originalTimeout = ReflectionTestUtils.getField(wsHandler, "initTimeout");
        try {
            // Fill all 32 per-tenant pre-init slots with uninitialized WebSockets.
            for (int i = 0; i < 32; i++) {
                WsCollector c = new WsCollector();
                collectors.add(c);
                opened.add(connectWs(c, capTenant, ACTOR));
            }

            // 33rd uninitialized upgrade on the same tenant is rejected with 503 + Retry-After: 5.
            WsCollector rejected = new WsCollector();
            assertThatThrownBy(() -> connectWs(rejected, capTenant, ACTOR))
                    .hasCauseInstanceOf(WebSocketHandshakeException.class)
                    .satisfies(error -> {
                        WebSocketHandshakeException handshake = (WebSocketHandshakeException) error.getCause();
                        assertThat(handshake.getResponse().statusCode()).isEqualTo(503);
                        assertThat(handshake.getResponse().headers().firstValue("Retry-After")).contains("5");
                    });

            // A different tenant is not blocked by capTenant's per-tenant quota.
            WsCollector otherTenantCollector = new WsCollector();
            WebSocket otherTenantWs = connectWs(otherTenantCollector, "ws-cap-other", ACTOR);
            otherTenantWs.sendClose(WebSocket.NORMAL_CLOSURE, "done").get(5, TimeUnit.SECONDS);
            otherTenantCollector.awaitCloseCode();
            awaitCondition(() -> countPreInitSlots("ws-cap-other") == 0);

            // 1. Initializing one socket releases its pre-init slot -> one more upgrade succeeds.
            opened.getFirst().sendText("""
                    {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}
                    """, true).get(5, TimeUnit.SECONDS);
            assertThat(collectors.getFirst().nextJson(json).at("/result/protocolVersion").asInt()).isEqualTo(1);
            WsCollector afterInitCollector = new WsCollector();
            opened.add(connectWs(afterInitCollector, capTenant, ACTOR));
            collectors.add(afterInitCollector);

            // 2. Failed upgrade path in AcpHandshakeInterceptor.afterHandshake releases exact-once.
            var interceptor = new ManagedAcpWebSocketHandler.AcpHandshakeInterceptor(wsHandler);
            HttpServletRequest servletReq = mock(HttpServletRequest.class);
            Map<String, Object> reqAttrs = new HashMap<>();
            TenantContext ctx = new TenantContext(capTenant, ACTOR);
            when(servletReq.getAttribute(TenantContextFilter.ATTRIBUTE)).thenReturn(ctx);
            when(servletReq.getAttribute(anyString())).thenAnswer(inv -> {
                String name = inv.getArgument(0);
                return TenantContextFilter.ATTRIBUTE.equals(name) ? ctx : reqAttrs.get(name);
            });
            doAnswer(inv -> {
                reqAttrs.put(inv.getArgument(0), inv.getArgument(1));
                return null;
            }).when(servletReq).setAttribute(anyString(), any());
            ServerHttpResponse serverResp = mock(ServerHttpResponse.class);
            HttpHeaders respHeaders = new HttpHeaders();
            when(serverResp.getHeaders()).thenReturn(respHeaders);
            // At capacity -> beforeHandshake returns false with 503 + Retry-After: 5.
            assertThat(interceptor.beforeHandshake(new ServletServerHttpRequest(servletReq),
                    serverResp, wsHandler, new HashMap<>())).isFalse();
            verify(serverResp).setStatusCode(HttpStatus.SERVICE_UNAVAILABLE);
            assertThat(respHeaders.getFirst("Retry-After")).isEqualTo("5");

            // Free one slot by closing one uninitialized socket, acquire via beforeHandshake, fail via afterHandshake.
            WebSocket victim = opened.removeLast();
            WsCollector victimCollector = collectors.removeLast();
            victim.sendClose(WebSocket.NORMAL_CLOSURE, "free").get(5, TimeUnit.SECONDS);
            victimCollector.awaitCloseCode();
            // Client receives the close frame before Tomcat finishes invoking afterConnectionClosed.
            awaitCondition(() -> countPreInitSlots(capTenant) == 31);
            Map<String, Object> wsAttrs = new HashMap<>();
            assertThat(interceptor.beforeHandshake(new ServletServerHttpRequest(servletReq),
                    serverResp, wsHandler, wsAttrs)).isTrue();
            interceptor.afterHandshake(new ServletServerHttpRequest(servletReq),
                    serverResp, wsHandler, new IOException("upgrade failed"));
            // Second call is a no-op (exact-once release) and slot is now free for a real WebSocket upgrade.
            interceptor.afterHandshake(new ServletServerHttpRequest(servletReq),
                    serverResp, wsHandler, new IOException("upgrade failed again"));
            assertThat(countPreInitSlots(capTenant)).isEqualTo(31);

            // 3. Init-timeout close releases its slot cleanly so a subsequent upgrade succeeds.
            ReflectionTestUtils.setField(wsHandler, "initTimeout", Duration.ofMillis(120));
            WsCollector timedOutCollector = new WsCollector();
            connectWs(timedOutCollector, capTenant, ACTOR);
            assertThat(timedOutCollector.awaitCloseCode()).isEqualTo(1008);
            ReflectionTestUtils.setField(wsHandler, "initTimeout", originalTimeout);
            awaitCondition(() -> countPreInitSlots(capTenant) == 31);

            WsCollector recoveredCollector = new WsCollector();
            WebSocket recovered = connectWs(recoveredCollector, capTenant, ACTOR);
            opened.add(recovered);
            collectors.add(recoveredCollector);
        } finally {
            ReflectionTestUtils.setField(wsHandler, "initTimeout", originalTimeout);
            for (int i = 0; i < opened.size(); i++) {
                try {
                    opened.get(i).sendClose(WebSocket.NORMAL_CLOSURE, "cleanup").get(2, TimeUnit.SECONDS);
                } catch (Exception ignored) {
                    opened.get(i).abort();
                }
            }
            for (WsCollector c : collectors) {
                try {
                    c.awaitCloseCode();
                } catch (Exception ignored) {
                    // Best-effort wait so pre-init slots release before subsequent tests.
                }
            }
            try {
                awaitCondition(() -> countPreInitSlots(capTenant) == 0 && countPreInitSlots("ws-cap-other") == 0);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            } catch (AssertionError ignored) {
                // Best-effort drain without masking a primary test failure.
            }
        }
    }

    @Test
    void webSocketDetachedSessionPumpReattachesOnSessionMethodAndPermissionReply() throws Exception {
        AtomicBoolean failNextPoll = new AtomicBoolean(false);
        AtomicInteger pollFailures = new AtomicInteger(0);
        stubApproval();
        when(sessions.queryWebShellSessionApproval(TENANT, ACTOR, SESSION)).thenReturn(
                new WebShellSessionApproval("default", 0L, List.of("default", "auto-edit", "yolo"),
                        true, false, true, true, false, null));
        when(sessions.changeWebShellSessionApproval(eq(TENANT), eq(ACTOR), eq(SESSION), anyString(),
                eq("auto-edit"), eq(0L), isNull()))
                .thenReturn(mock(WebShellApprovalChangeResult.class));
        when(sessions.sessionEvents(eq(TENANT), eq(ACTOR), eq(SESSION), anyLong(), eq(100)))
                .thenAnswer(inv -> {
                    if (failNextPoll.compareAndSet(true, false)) {
                        pollFailures.incrementAndGet();
                        throw new ManagedAgentException(503, "transient_poll", "Transient event poll failure.");
                    }
                    long after = inv.getArgument(3);
                    return new PublicList<>("list",
                            events.stream().filter(e -> e.sequence() > after).toList(), false, null);
                });
        when(actions.respond(eq(TENANT), eq(ACTOR), eq(SESSION), eq(ACTION), anyString(), eq("permission"),
                any(), eq("policy-1"), eq("allow"), isNull(), eq(false))).thenAnswer(inv -> {
                    events.add(event(3, TURN, "item.output_text.delta", "message-1",
                            Map.of("text", "After reattach"), false));
                    events.add(event(4, TURN, "turn.completed", null, Map.of("stopReason", "end_turn"), true));
                    return null;
                });

        WsCollector collector = new WsCollector();
        WebSocket ws = connectWs(collector);
        try {
            ws.sendText("""
                    {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}
                    """, true).get(5, TimeUnit.SECONDS);
            assertThat(collector.nextJson(json).at("/result/protocolVersion").asInt()).isEqualTo(1);

            ws.sendText("""
                    {"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/workspaces/ws"}}
                    """, true).get(5, TimeUnit.SECONDS);
            assertThat(collector.nextJson(json).at("/result/sessionId").asText()).isEqualTo(SESSION);

            // Start Turn 1 and wait until session/request_permission arrives.
            ws.sendText(PROMPT, true).get(5, TimeUnit.SECONDS);
            assertThat(collector.nextJson(json).at("/params/update/content/text").asText()).isEqualTo("Before");
            assertThat(collector.nextJson(json).at("/params/update/sessionUpdate").asText()).isEqualTo("tool_call");
            JsonNode approval = collector.nextJson(json);
            assertThat(approval.path("method").asText()).isEqualTo("session/request_permission");
            String approvalRpcId = approval.path("id").asText();

            // Force the WS session pump to exit on a transient 503 poll error while the SQL binding stays open.
            failNextPoll.set(true);
            awaitCondition(() -> pollFailures.get() == 1 && countActiveSessionPumps() == 0);
            assertThat(collector.nextJson(json).at("/params/kind").asText()).isEqualTo("stream_error");

            // 1. Direct JSON-RPC permission reply frame (no method) re-attaches the detached pump and completes Turn 1.
            ws.sendText("""
                    {"jsonrpc":"2.0","id":"%s","result":{"outcome":{"outcome":"selected","optionId":"allow"}}}
                    """.formatted(approvalRpcId), true).get(5, TimeUnit.SECONDS);
            assertThat(collector.nextJson(json).at("/params/update/content/text").asText()).isEqualTo("After reattach");
            JsonNode terminal = collector.nextJson(json);
            assertThat(terminal.path("id").asInt()).isEqualTo(3);
            assertThat(terminal.at("/result/stopReason").asText()).isEqualTo("end_turn");

            // 2. Force another transient pump exit, then send session/set_mode -> pump re-attaches and delivers reply.
            failNextPoll.set(true);
            awaitCondition(() -> pollFailures.get() == 2 && countActiveSessionPumps() == 0);
            assertThat(collector.nextJson(json).at("/params/kind").asText()).isEqualTo("stream_error");

            ws.sendText("""
                    {"jsonrpc":"2.0","id":10,"method":"session/set_mode",
                     "params":{"sessionId":"s1","modeId":"auto-edit"}}
                    """, true).get(5, TimeUnit.SECONDS);
            JsonNode modeReply = collector.nextJson(json);
            assertThat(modeReply.path("id").asInt()).isEqualTo(10);
            assertThat(modeReply.path("result").isObject()).isTrue();
        } finally {
            ws.sendClose(WebSocket.NORMAL_CLOSURE, "done").get(5, TimeUnit.SECONDS);
            collector.awaitCloseCode();
        }
    }

    @Test
    void initializeAdvertisesQwenVendorMethodsOnHttpAndWebSocketWithoutLeakingWsConnectionId() throws Exception {
        // runtime-broker.enabled=false in this test context, so _qwen/session/shell is omitted.
        List<String> expectedMethods = List.of(
                "_qwen/file/list",
                "_qwen/file/read",
                "_qwen/health",
                "_qwen/session/artifacts",
                "_qwen/session/btw",
                "_qwen/session/context",
                "_qwen/session/context_usage",
                "_qwen/session/detach",
                "_qwen/session/heartbeat",
                "_qwen/session/recap",
                "_qwen/session/tasks",
                "_qwen/session/tasks/cancel",
                "_qwen/session/update_metadata",
                "_qwen/sessions/archive",
                "_qwen/sessions/delete",
                "_qwen/sessions/unarchive");

        var httpInit = post(null, null,
                "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":1}}", 200);
        String connId = httpInit.headers().firstValue("Acp-Connection-Id").orElseThrow();
        try {
            JsonNode httpQwenMeta = json.readTree(httpInit.body()).at("/result/agentCapabilities/_meta/qwen");
            assertThat(httpQwenMeta.path("methods")).hasSize(expectedMethods.size());
            List<String> httpMethods = new ArrayList<>();
            httpQwenMeta.path("methods").forEach(node -> httpMethods.add(node.asText()));
            assertThat(httpMethods).containsExactlyElementsOf(expectedMethods);
            assertThat(httpQwenMeta.has("connectionId")).isFalse();

            // Calling _qwen/session/shell when Runtime Broker user shell is disabled fails synchronously with 403.
            var disabledShell = post(connId, null, """
                    {"jsonrpc":"2.0","id":2,"method":"_qwen/session/shell",
                     "params":{"sessionId":"s1","command":"pwd"}}
                    """, 403);
            JsonNode disabledErr = json.readTree(disabledShell.body());
            assertThat(disabledErr.path("id").asInt()).isEqualTo(2);
            assertThat(disabledErr.at("/error/data/code").asText()).isEqualTo("session_shell_disabled");
            assertThat(disabledErr.at("/error/data/httpStatus").asInt()).isEqualTo(403);
        } finally {
            close(connId);
        }

        WsCollector collector = new WsCollector();
        WebSocket ws = connectWs(collector);
        try {
            ws.sendText("""
                    {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}
                    """, true).get(5, TimeUnit.SECONDS);
            JsonNode wsQwenMeta = collector.nextJson(json).at("/result/agentCapabilities/_meta/qwen");
            List<String> wsMethods = new ArrayList<>();
            wsQwenMeta.path("methods").forEach(node -> wsMethods.add(node.asText()));
            assertThat(wsMethods).containsExactlyElementsOf(expectedMethods);
            assertThat(wsQwenMeta.has("connectionId")).isFalse();
        } finally {
            ws.sendClose(WebSocket.NORMAL_CLOSURE, "done").get(5, TimeUnit.SECONDS);
            collector.awaitCloseCode();
        }
    }

    @Test
    void qwenHealthHeartbeatAndDetachFollowBindingAndAccessRules() throws Exception {
        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            // _qwen/health rejects Acp-Session-Id header and succeeds without it.
            var healthWithSession = post(connection, SESSION, """
                    {"jsonrpc":"2.0","id":2,"method":"_qwen/health","params":{}}
                    """, 400);
            assertThat(json.readTree(healthWithSession.body()).at("/error/data/code").asText())
                    .isEqualTo("acp_invalid_params");

            post(connection, null, """
                    {"jsonrpc":"2.0","id":3,"method":"_qwen/health","params":{}}
                    """, 202);
            JsonNode healthReply = next(control);
            assertThat(healthReply.path("id").asInt()).isEqualTo(3);
            assertThat(healthReply.at("/result/status").asText()).isEqualTo("ok");

            // Heartbeat on an unbound session returns synchronous 404 session_not_found.
            var unboundBeat = post(connection, null, """
                    {"jsonrpc":"2.0","id":4,"method":"_qwen/session/heartbeat","params":{"sessionId":"s1"}}
                    """, 404);
            assertThat(json.readTree(unboundBeat.body()).at("/error/data/code").asText())
                    .isEqualTo("session_not_found");

            // Bind session via session/new, then verify heartbeat succeeds.
            create(connection, control);
            post(connection, null, """
                    {"jsonrpc":"2.0","id":5,"method":"_qwen/session/heartbeat","params":{"sessionId":"s1"}}
                    """, 202);
            JsonNode beatReply = next(control);
            assertThat(beatReply.path("id").asInt()).isEqualTo(5);
            assertThat(beatReply.at("/result/sessionId").asText()).isEqualTo(SESSION);
            assertThat(beatReply.at("/result/lastSeenAt").asLong()).isGreaterThan(0L);

            // Revoked session access surfaces as 404 error frame on control stream.
            when(sessions.requireReadableSession(TENANT, ACTOR, SESSION))
                    .thenThrow(new ManagedAgentException(404, "session_not_found", "The Session was not found."));
            post(connection, null, """
                    {"jsonrpc":"2.0","id":55,"method":"_qwen/session/heartbeat","params":{"sessionId":"s1"}}
                    """, 202);
            JsonNode revokedBeat = next(control);
            assertThat(revokedBeat.path("id").asInt()).isEqualTo(55);
            assertThat(revokedBeat.at("/error/data/httpStatus").asInt()).isEqualTo(404);
            org.mockito.Mockito.doReturn(sessionRecord).when(sessions).requireReadableSession(TENANT, ACTOR, SESSION);

            // Detach closes ONLY the ACP binding without closing the underlying Managed Session.
            post(connection, null, """
                    {"jsonrpc":"2.0","id":6,"method":"_qwen/session/detach","params":{"sessionId":"s1"}}
                    """, 202);
            JsonNode detachReply = next(control);
            assertThat(detachReply.path("id").asInt()).isEqualTo(6);
            assertThat(detachReply.at("/result/ok").asBoolean()).isTrue();
            verify(lifecycle, never()).admitPublic(anyString(), anyString(), anyString(), eq(SESSION),
                    eq(OperationKind.CLOSE));

            // Subsequent heartbeat on the detached binding returns 410 acp_stream_closed.
            var closedBeat = post(connection, null, """
                    {"jsonrpc":"2.0","id":7,"method":"_qwen/session/heartbeat","params":{"sessionId":"s1"}}
                    """, 410);
            assertThat(json.readTree(closedBeat.body()).at("/error/data/code").asText())
                    .isEqualTo("acp_stream_closed");
            // Overlong (>64 char) sessionId is rejected synchronously with 400 rather than hitting DB column limit.
            String overlongId = "s".repeat(65);
            var overlongRes = post(connection, null,
                    "{\"jsonrpc\":\"2.0\",\"id\":8,\"method\":\"_qwen/session/context\",\"params\":{\"sessionId\":\""
                            + overlongId + "\"}}",
                    400);
            assertThat(json.readTree(overlongRes.body()).at("/error/data/code").asText())
                    .isEqualTo("acp_invalid_params");
        } finally {
            close(connection);
        }
    }

    @Test
    void qwenSessionUpdateMetadataAcceptsNestedAndFlatDisplayNameAndRejectsUnsupportedFields() throws Exception {
        PublicWorkspace ws = new PublicWorkspace("ws", ".", 1, "active");
        PublicSession current = new PublicSession(SESSION, "agent.session", "qwen-code", null, null, "active",
                1_700_000_000L, 1_700_000_050L, Map.of("title", "Original Title"), null, 0L, 0L, 0L, null, ws,
                null, null, null, null, null, null);
        PublicSession renamedNested = new PublicSession(SESSION, "agent.session", "qwen-code", null, null, "active",
                1_700_000_000L, 1_700_000_100L, Map.of("title", "Nested Title"), null, 0L, 0L, 0L, null, ws,
                null, null, null, null, null, null);
        PublicSession renamedFlat = new PublicSession(SESSION, "agent.session", "qwen-code", null, null, "active",
                1_700_000_000L, 1_700_000_150L, Map.of("title", "Flat Title"), null, 0L, 0L, 0L, null, ws,
                null, null, null, null, null, null);
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(current);
        when(sessions.renameSession(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq("Nested Title")))
                .thenReturn(new SessionMutationResult<>(renamedNested, false));
        when(sessions.renameSession(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq("Flat Title")))
                .thenReturn(new SessionMutationResult<>(renamedFlat, false));

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            // 1. Daemon nested metadata shape.
            post(connection, null, """
                    {"jsonrpc":"2.0","id":2,"method":"_qwen/session/update_metadata",
                     "params":{"sessionId":"s1","metadata":{"displayName":"Nested Title","titleSource":"manual"}}}
                    """, 202);
            JsonNode nestedReply = next(control);
            assertThat(nestedReply.path("id").asInt()).isEqualTo(2);
            assertThat(nestedReply.at("/result/displayName").asText()).isEqualTo("Nested Title");

            // 2. SDK flat displayName shape (works without requiring an open ACP session binding).
            post(connection, null, """
                    {"jsonrpc":"2.0","id":3,"method":"_qwen/session/update_metadata",
                     "params":{"sessionId":"s1","displayName":"Flat Title"}}
                    """, 202);
            JsonNode flatReply = next(control);
            assertThat(flatReply.path("id").asInt()).isEqualTo(3);
            assertThat(flatReply.at("/result/displayName").asText()).isEqualTo("Flat Title");

            // 3. No-op read when displayName is omitted.
            post(connection, null, """
                    {"jsonrpc":"2.0","id":4,"method":"_qwen/session/update_metadata",
                     "params":{"sessionId":"s1","metadata":{}}}
                    """, 202);
            JsonNode noopReply = next(control);
            assertThat(noopReply.path("id").asInt()).isEqualTo(4);
            assertThat(noopReply.at("/result/displayName").asText()).isEqualTo("Original Title");

            // 4. Synchronous validation failures: conflicting displayName, non-object metadata, unsupported pr.
            var conflict = post(connection, null, """
                    {"jsonrpc":"2.0","id":5,"method":"_qwen/session/update_metadata",
                     "params":{"sessionId":"s1","displayName":"A","metadata":{"displayName":"B"}}}
                    """, 400);
            assertThat(json.readTree(conflict.body()).at("/error/data/code").asText()).isEqualTo("acp_invalid_params");

            var badMeta = post(connection, null, """
                    {"jsonrpc":"2.0","id":6,"method":"_qwen/session/update_metadata",
                     "params":{"sessionId":"s1","metadata":"invalid"}}
                    """, 400);
            assertThat(json.readTree(badMeta.body()).at("/error/data/code").asText()).isEqualTo("acp_invalid_params");

            var unsupportedPr = post(connection, null, """
                    {"jsonrpc":"2.0","id":7,"method":"_qwen/session/update_metadata",
                     "params":{"sessionId":"s1","metadata":{"pr":{"number":42,"url":"https://example.com/pr/42"}}}}
                    """, 400);
            assertThat(json.readTree(unsupportedPr.body()).at("/error/data/code").asText())
                    .isEqualTo("acp_invalid_params");
        } finally {
            close(connection);
        }
    }

    @Test
    void qwenBulkSessionsArchiveUnarchiveAndDeleteClassifyMixedOutcomesAndEnforceBounds() throws Exception {
        PublicWorkspace ws = new PublicWorkspace("ws", ".", 1, "active");
        PublicSession closedSession = new PublicSession(SESSION, "agent.session", "qwen-code", null, null, "closed",
                1_700_000_000L, 1_700_000_050L, Map.of(), null, 0L, 0L, 0L, null, ws,
                null, null, null, null, null, null);
        PublicSession closedSession2 = new PublicSession("s-closed-2", "agent.session", "qwen-code", null, null,
                "closed", 1_700_000_000L, 1_700_000_050L, Map.of(), null, 0L, 0L, 0L, null, ws,
                null, null, null, null, null, null);
        PublicSession archivedSession = new PublicSession("s-archived", "agent.session", "qwen-code", null, null,
                "archived", 1_700_000_000L, 1_700_000_050L, Map.of(), null, 0L, 0L, 0L, null, ws,
                null, null, null, null, null, null);
        PublicSession busySession = new PublicSession("s-busy", "agent.session", "qwen-code", null, null, "active",
                1_700_000_000L, 1_700_000_050L, Map.of(),
                new PublicTurn(TURN, "agent.turn", "s-busy", "in-1", "running", 1_700_000_050L, null, null),
                1L, 0L, 1L, null, ws, null, null, null, null, null, null);
        PublicSession activeSession = new PublicSession("s-active", "agent.session", "qwen-code", null, null, "active",
                1_700_000_000L, 1_700_000_050L, Map.of(), null, 0L, 0L, 0L, null, ws,
                null, null, null, null, null, null);

        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(closedSession);
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, "s-closed-2")).thenReturn(closedSession2);
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, "s-archived")).thenReturn(archivedSession);
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, "s-busy")).thenReturn(busySession);
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, "s-active")).thenReturn(activeSession);
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, "s-missing"))
                .thenThrow(new ManagedAgentException(404, "session_not_found", "The Session was not found."));

        when(lifecycle.admitPublic(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq(OperationKind.ARCHIVE)))
                .thenReturn(new PublicCommandOperation("op-arch", SESSION, "archive",
                        "completed", "admitted", "delivered", "rcpt-a", false, null, null));
        when(lifecycle.admitPublic(eq(TENANT), eq(ACTOR), anyString(), eq("s-closed-2"), eq(OperationKind.ARCHIVE)))
                .thenReturn(new PublicCommandOperation("op-arch-2", "s-closed-2", "archive",
                        "completed", "admitted", "delivered", "rcpt-a2", false, null, null));
        when(lifecycle.admitPublic(eq(TENANT), eq(ACTOR), anyString(), eq("s-active"), eq(OperationKind.ARCHIVE)))
                .thenThrow(new ManagedAgentException(409, "session_state_conflict",
                        "The Session is active and cannot perform this operation."));
        when(sessions.unarchiveSession(eq(TENANT), eq(ACTOR), anyString(), eq("s-archived")))
                .thenReturn(new SessionMutationResult<>(closedSession, false));
        when(lifecycle.admitPublic(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq(OperationKind.DELETE)))
                .thenReturn(new PublicCommandOperation("op-del", SESSION, "delete",
                        "completed", "admitted", "delivered", "rcpt-d", false, null, null));

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            // Validation bounds: empty array, >100 items, >64 char sessionId, and Acp-Session-Id header rejected.
            post(connection, null, """
                    {"jsonrpc":"2.0","id":10,"method":"_qwen/sessions/archive","params":{"sessionIds":[]}}
                    """, 400);
            StringBuilder tooManyIds = new StringBuilder("[");
            for (int i = 0; i < 101; i++) {
                if (i > 0) {
                    tooManyIds.append(',');
                }
                tooManyIds.append("\"s").append(i).append('"');
            }
            tooManyIds.append(']');
            post(connection, null,
                    "{\"jsonrpc\":\"2.0\",\"id\":101,\"method\":\"_qwen/sessions/archive\",\"params\":{\"sessionIds\":"
                            + tooManyIds + "}}",
                    400);
            var overlongBulkId = post(connection, null,
                    "{\"jsonrpc\":\"2.0\",\"id\":102,\"method\":\"_qwen/sessions/archive\",\"params\":{\"sessionIds\":[\""
                            + "s".repeat(65) + "\"]}}",
                    400);
            assertThat(json.readTree(overlongBulkId.body()).at("/error/data/code").asText())
                    .isEqualTo("acp_invalid_params");
            post(connection, SESSION, """
                    {"jsonrpc":"2.0","id":11,"method":"_qwen/sessions/archive","params":{"sessionIds":["s1"]}}
                    """, 400);

            // Bind s1 first so we verify archive also closes its ACP binding on this connection.
            create(connection, control);

            // 1. Bulk archive with mixed outcomes (including duplicate "s1" deduplicated and distinct per-item keys).
            post(connection, null, """
                    {"jsonrpc":"2.0","id":12,"method":"_qwen/sessions/archive",
                     "params":{"sessionIds":["s1","s1","s-closed-2","s-archived","s-missing","s-busy","s-active"],"requireIdle":true}}
                    """, 202);
            JsonNode archiveResult = next(control).path("result");
            assertThat(archiveResult.path("archived")).hasSize(2);
            assertThat(archiveResult.at("/archived/0").asText()).isEqualTo(SESSION);
            assertThat(archiveResult.at("/archived/1").asText()).isEqualTo("s-closed-2");
            assertThat(archiveResult.at("/alreadyArchived/0").asText()).isEqualTo("s-archived");
            assertThat(archiveResult.path("resolvedConflicts")).isEmpty();
            assertThat(archiveResult.at("/notFound/0").asText()).isEqualTo("s-missing");
            assertThat(archiveResult.path("errors")).hasSize(2);
            assertThat(archiveResult.at("/errors/0/sessionId").asText()).isEqualTo("s-busy");
            assertThat(archiveResult.at("/errors/1/sessionId").asText()).isEqualTo("s-active");
            ArgumentCaptor<String> archiveKeyCaptor = ArgumentCaptor.forClass(String.class);
            verify(lifecycle, times(3)).admitPublic(eq(TENANT), eq(ACTOR), archiveKeyCaptor.capture(), anyString(),
                    eq(OperationKind.ARCHIVE));
            assertThat(new HashSet<>(archiveKeyCaptor.getAllValues())).hasSize(3);
            // Bound s1 stream should now be closed (410).
            post(connection, null, """
                    {"jsonrpc":"2.0","id":13,"method":"_qwen/session/heartbeat","params":{"sessionId":"s1"}}
                    """, 410);

            // 2. Bulk unarchive with mixed outcomes.
            post(connection, null, """
                    {"jsonrpc":"2.0","id":14,"method":"_qwen/sessions/unarchive",
                     "params":{"sessionIds":["s-archived","s-active","s-missing"]}}
                    """, 202);
            JsonNode unarchiveResult = next(control).path("result");
            assertThat(unarchiveResult.at("/unarchived/0").asText()).isEqualTo("s-archived");
            assertThat(unarchiveResult.at("/alreadyActive/0").asText()).isEqualTo("s-active");
            assertThat(unarchiveResult.at("/notFound/0").asText()).isEqualTo("s-missing");
            assertThat(unarchiveResult.path("errors")).isEmpty();

            // 3. Bulk delete with mixed outcomes + requireIdle check.
            post(connection, null, """
                    {"jsonrpc":"2.0","id":15,"method":"_qwen/sessions/delete",
                     "params":{"sessionIds":["s1","s-busy","s-missing"],"requireIdle":true}}
                    """, 202);
            JsonNode deleteResult = next(control).path("result");
            assertThat(deleteResult.at("/removed/0").asText()).isEqualTo(SESSION);
            assertThat(deleteResult.at("/notFound/0").asText()).isEqualTo("s-missing");
            assertThat(deleteResult.path("errors")).hasSize(1);
            assertThat(deleteResult.at("/errors/0/sessionId").asText()).isEqualTo("s-busy");
            // Concurrent deletion between getPublicSessionMetadata and admitPublic classifies into notFound without extra turn lookup.
            PublicSession vanishing = new PublicSession("s-vanish", "agent.session", "qwen-code", null, null, "closed",
                    1_700_000_000L, 1_700_000_050L, Map.of(), null, 0L, 0L, 0L, null, ws,
                    null, null, null, null, null, null);
            when(sessions.getPublicSessionMetadata(TENANT, ACTOR, "s-vanish")).thenReturn(vanishing);
            when(lifecycle.admitPublic(eq(TENANT), eq(ACTOR), anyString(), eq("s-vanish"), eq(OperationKind.DELETE)))
                    .thenThrow(new ManagedAgentException(404, "session_not_found", "The Session was not found."));
            post(connection, null, """
                    {"jsonrpc":"2.0","id":16,"method":"_qwen/sessions/delete",
                     "params":{"sessionIds":["s-vanish","s1"],"requireIdle":true}}
                    """, 202);
            JsonNode vanishDelete = next(control).path("result");
            assertThat(vanishDelete.at("/notFound/0").asText()).isEqualTo("s-vanish");
            assertThat(vanishDelete.at("/removed/0").asText()).isEqualTo(SESSION);
            assertThat(vanishDelete.path("errors")).isEmpty();
            verify(sessions, never()).listPublicTurns(eq(TENANT), eq(ACTOR), eq("s-vanish"), any(), anyInt());
        } finally {
            close(connection);
        }
    }

    @Test
    void qwenBulkSessionsRenewFreshnessAcrossLongBatchAndStopIfFenced() throws Exception {
        PublicWorkspace ws = new PublicWorkspace("ws", ".", 1, "active");
        List<String> longBatch = List.of("sb-1", "sb-2", "sb-3", "sb-4", "sb-5", "sb-6");
        for (String sid : longBatch) {
            PublicSession closed = new PublicSession(sid, "agent.session", "qwen-code", null, null, "closed",
                    1_700_000_000L, 1_700_000_050L, Map.of(), null, 0L, 0L, 0L, null, ws,
                    null, null, null, null, null, null);
            when(sessions.getPublicSessionMetadata(TENANT, ACTOR, sid)).thenReturn(closed);
            when(lifecycle.admitPublic(eq(TENANT), eq(ACTOR), anyString(), eq(sid), eq(OperationKind.ARCHIVE)))
                    .thenAnswer(inv -> {
                        Thread.sleep(80L);
                        return new PublicCommandOperation("op-" + sid, sid, "archive",
                                "completed", "admitted", "delivered", "rcpt-" + sid, false, null, null);
                    });
        }
        List<String> fencedBatch = List.of("sf-1", "sf-2", "sf-3");
        for (String sid : fencedBatch) {
            PublicSession closed = new PublicSession(sid, "agent.session", "qwen-code", null, null, "closed",
                    1_700_000_000L, 1_700_000_050L, Map.of(), null, 0L, 0L, 0L, null, ws,
                    null, null, null, null, null, null);
            when(sessions.getPublicSessionMetadata(TENANT, ACTOR, sid)).thenReturn(closed);
        }

        ReflectionTestUtils.setField(acpController, "admittingStaleMillis", 300L);
        try {
            String connection = initialize();
            String hash = DigestUtils.sha256Hex(connection);
            when(lifecycle.admitPublic(eq(TENANT), eq(ACTOR), anyString(), eq("sf-1"), eq(OperationKind.ARCHIVE)))
                    .thenAnswer(inv -> {
                        jdbc.update("UPDATE ma_acp_control_request SET state = 'FAILED', error_status = 500,"
                                + " error_code = 'acp_request_failed', error_message = 'The ACP request timed out.'"
                                + " WHERE connection_hash = ? AND method = '_qwen/sessions/archive'"
                                + " AND state = 'PENDING'", hash);
                        return new PublicCommandOperation("op-sf-1", "sf-1", "archive",
                                "completed", "admitted", "delivered", "rcpt-sf-1", false, null, null);
                    });
            try (BufferedReader control = stream(connection, null)) {
                // 1. 6 items * 80ms (~480ms > 300ms stale window) succeeds because per-item touch renews gmt_modified.
                post(connection, null, """
                        {"jsonrpc":"2.0","id":201,"method":"_qwen/sessions/archive",
                         "params":{"sessionIds":["sb-1","sb-2","sb-3","sb-4","sb-5","sb-6"]}}
                        """, 202);
                JsonNode longReply = next(control);
                assertThat(longReply.has("result")).isTrue();
                assertThat(longReply.has("error")).isFalse();
                assertThat(longReply.at("/result/archived")).hasSize(6);

                // 2. If another node fences the row FAILED mid-batch, remaining items are not mutated.
                post(connection, null, """
                        {"jsonrpc":"2.0","id":202,"method":"_qwen/sessions/archive",
                         "params":{"sessionIds":["sf-1","sf-2","sf-3"]}}
                        """, 202);
                JsonNode fencedReply = next(control);
                assertThat(fencedReply.path("id").asInt()).isEqualTo(202);
                assertThat(fencedReply.at("/error/data/code").asText()).isEqualTo("acp_request_failed");
                verify(lifecycle, never()).admitPublic(eq(TENANT), eq(ACTOR), anyString(), eq("sf-2"),
                        eq(OperationKind.ARCHIVE));
                verify(lifecycle, never()).admitPublic(eq(TENANT), eq(ACTOR), anyString(), eq("sf-3"),
                        eq(OperationKind.ARCHIVE));
            } finally {
                close(connection);
            }
        } finally {
            ReflectionTestUtils.setField(acpController, "admittingStaleMillis", 15_000L);
        }
    }

    @Test
    void qwenSessionContextAndContextUsageProjectStateAndDiagnostics() throws Exception {
        PublicWorkspace ws = new PublicWorkspace("ws", "sub", 1, "active");
        PublicSession session = new PublicSession(SESSION, "agent.session", "qwen-code", null, null, "active",
                1_700_000_000L, 1_700_000_050L, Map.of("title", "Work"), null, 0L, 0L, 0L, null, ws,
                null, null, null, null, null, null);
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(session);
        when(sessions.queryWebShellSessionApproval(TENANT, ACTOR, SESSION)).thenReturn(
                new WebShellSessionApproval("default", 1L, List.of("default", "auto-edit", "yolo"),
                        true, false, true, true, false, null));
        when(sessions.queryWebShellSessionModels(TENANT, ACTOR, SESSION)).thenReturn(new WebShellSessionModels(
                List.of(new WebShellModelOption("qwen3-coder-plus", "Qwen3 Coder Plus")),
                new WebShellModelSelection("qwen3-coder-plus", 1L), true));

        JsonNode recordedDiag = json.readTree("""
                {
                  "schemaVersion": 1,
                  "sessionId": "s1",
                  "availability": "available",
                  "estimated": true,
                  "stale": false,
                  "context": {
                    "version": 1,
                    "turnId": "turn-1",
                    "model": "qwen3-coder-plus",
                    "inputTokens": 25000,
                    "cachedTokens": 4000,
                    "contextWindowSize": 100000,
                    "breakdown": {
                      "systemPrompt": 2000,
                      "builtinTools": 3000,
                      "mcpTools": 1000,
                      "instructionFiles": 500,
                      "memoryFiles": 1500,
                      "skills": 800,
                      "startupContext": 200,
                      "messages": 15000
                    },
                    "thresholds": {"warn": 0.7, "auto": 0.85, "hard": 0.95},
                    "attributionComplete": false,
                    "detailsTruncated": false,
                    "details": [
                      {"category": "builtinTools", "name": "run_shell_command", "tokens": 3000},
                      {"category": "mcpTools", "name": "github.search", "tokens": 1000},
                      {"category": "instructionFiles", "name": "AGENTS.md", "tokens": 500},
                      {"category": "memoryFiles", "name": "MEMORY.md", "tokens": 1500},
                      {"category": "skills", "name": "babysit-pr", "tokens": 800}
                    ]
                  }
                }
                """);
        JsonNode unrecordedDiag = json.readTree("""
                {"schemaVersion":1,"sessionId":"s1","availability":"not_recorded","estimated":true,"context":null}
                """);
        when(diagnostics.context(TENANT, ACTOR, SESSION)).thenReturn(recordedDiag, recordedDiag, unrecordedDiag);

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            // 1. _qwen/session/context
            post(connection, null, """
                    {"jsonrpc":"2.0","id":20,"method":"_qwen/session/context","params":{"sessionId":"s1"}}
                    """, 202);
            JsonNode ctx = next(control).path("result");
            assertThat(ctx.path("v").asInt()).isEqualTo(1);
            assertThat(ctx.path("sessionId").asText()).isEqualTo(SESSION);
            assertThat(ctx.path("workspaceCwd").asText()).isEqualTo("/workspaces/ws/sub");
            assertThat(ctx.at("/state/models/currentModelId").asText()).isEqualTo("qwen3-coder-plus");
            assertThat(ctx.at("/state/modes/currentModeId").asText()).isEqualTo("default");
            assertThat(ctx.at("/state/configOptions")).hasSize(2);

            // 2. _qwen/session/context_usage with detail=true returns recorded breakdown + 5 detail arrays
            post(connection, null, """
                    {"jsonrpc":"2.0","id":21,"method":"_qwen/session/context_usage",
                     "params":{"sessionId":"s1","detail":true}}
                    """, 202);
            JsonNode usageRes = next(control).path("result");
            assertThat(usageRes.path("v").asInt()).isEqualTo(1);
            assertThat(usageRes.path("workspaceCwd").asText()).isEqualTo("/workspaces/ws/sub");
            assertThat(usageRes.path("workspaceRoot").asText()).isEqualTo("/workspaces/ws");
            assertThat(usageRes.at("/usage/modelName").asText()).isEqualTo("qwen3-coder-plus");
            assertThat(usageRes.at("/usage/totalTokens").asLong()).isEqualTo(25000L);
            assertThat(usageRes.at("/usage/contextWindowSize").asLong()).isEqualTo(100000L);
            assertThat(usageRes.at("/usage/breakdown/autocompactBuffer").asLong()).isEqualTo(15000L);
            assertThat(usageRes.at("/usage/breakdown/freeSpace").asLong()).isEqualTo(60000L);
            assertThat(usageRes.at("/usage/breakdown/unattributed").asLong()).isEqualTo(1000L);
            assertThat(usageRes.at("/usage/breakdown/cachedTokens").asLong()).isEqualTo(4000L);
            assertThat(usageRes.at("/usage/builtinTools/0/name").asText()).isEqualTo("run_shell_command");
            assertThat(usageRes.at("/usage/mcpTools/0/name").asText()).isEqualTo("github.search");
            assertThat(usageRes.at("/usage/instructionFiles/0/path").asText()).isEqualTo("AGENTS.md");
            assertThat(usageRes.at("/usage/memoryFiles/0/path").asText()).isEqualTo("MEMORY.md");
            assertThat(usageRes.at("/usage/skills/0/name").asText()).isEqualTo("babysit-pr");
            assertThat(usageRes.at("/usage/showDetails").asBoolean()).isTrue();
            assertThat(usageRes.path("formattedText").asText()).contains("25000 / 100000");

            // 3. _qwen/session/context_usage with detail omitted gates the 5 detail arrays empty
            post(connection, null, """
                    {"jsonrpc":"2.0","id":22,"method":"_qwen/session/context_usage","params":{"sessionId":"s1"}}
                    """, 202);
            JsonNode summaryUsage = next(control).path("result");
            assertThat(summaryUsage.at("/usage/totalTokens").asLong()).isEqualTo(25000L);
            assertThat(summaryUsage.at("/usage/showDetails").asBoolean()).isFalse();
            assertThat(summaryUsage.at("/usage/builtinTools")).isEmpty();
            assertThat(summaryUsage.at("/usage/mcpTools")).isEmpty();
            assertThat(summaryUsage.at("/usage/instructionFiles")).isEmpty();
            assertThat(summaryUsage.at("/usage/memoryFiles")).isEmpty();
            assertThat(summaryUsage.at("/usage/skills")).isEmpty();

            // 4. _qwen/session/context_usage fallback when diagnostics not recorded yet
            post(connection, null, """
                    {"jsonrpc":"2.0","id":23,"method":"_qwen/session/context_usage","params":{"sessionId":"s1"}}
                    """, 202);
            JsonNode emptyUsage = next(control).path("result");
            assertThat(emptyUsage.at("/usage/totalTokens").asLong()).isZero();
            assertThat(emptyUsage.at("/usage/contextWindowSize").asLong()).isZero();
            assertThat(emptyUsage.at("/usage/isEstimated").asBoolean()).isTrue();
            assertThat(emptyUsage.path("formattedText").asText()).isEqualTo("Context usage not recorded yet.");
        } finally {
            close(connection);
        }
    }

    @Test
    void qwenSessionArtifactsAndTasksProjectManagedModelsAndCancelMapsOutcomes() throws Exception {
        PublicWorkspace ws = new PublicWorkspace("ws", ".", 1, "active");
        PublicSession session = new PublicSession(SESSION, "agent.session", "qwen-code", null, null, "active",
                1_700_000_000L, 1_700_000_050L, Map.of(), null, 0L, 0L, 0L, null, ws,
                null, null, null, null, null, null);
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(session);

        JsonNode stdoutDesc = json.readTree("""
                {"id":"artifact_1","session_id":"s1","result_id":"res-1","revision":"rev-1",
                 "stream_role":"stdout","byte_length":512,"sha256":"abc123",
                 "media_type":"text/plain","availability":"available","created_at":1700000010000}
                """);
        JsonNode stderrDesc = json.readTree("""
                {"id":"artifact_2","session_id":"s1","result_id":"res-1","revision":"rev-1",
                 "stream_role":"stderr","byte_length":64,"sha256":"def456",
                 "media_type":"application/octet-stream","availability":"unavailable","created_at":1700000020000}
                """);
        when(artifacts.page(any(TenantContext.class), eq(SESSION), isNull(), eq(100)))
                .thenReturn(new WebShellPage<>(List.of(
                        new ArtifactResponse(stdoutDesc, new ArtifactAccess(true)),
                        new ArtifactResponse(stderrDesc, new ArtifactAccess(false))), null, false))
                .thenThrow(new ManagedAgentException(404, "artifact_not_found", "The resource was not found."));

        PublicTask agentTask = new PublicTask("task-agent", "agent.task", SESSION, "child_agent", "running",
                1L, "running", 1_700_000_000_000L, 1_700_000_001_000L, null, null, List.of(), List.of("cancel"),
                "child-s1", false, "default");
        PublicTask agentWaiting = new PublicTask("task-agent-wait", "agent.task", SESSION, "child_agent", "waiting",
                1L, "awaiting input", 1_700_000_000_000L, 1_700_000_001_000L, null, null, List.of(), List.of("cancel"),
                "child-s2", false, "default");
        PublicTask agentBlocked = new PublicTask("task-agent-blocked", "agent.task", SESSION, "child_agent",
                "recovery_blocked", 1L, "blocked", 1_700_000_000_000L, 1_700_000_001_000L, null, null, List.of(),
                List.of(), "child-s3", false, "default");
        PublicTask shellTask = new PublicTask("task-shell", "agent.task", SESSION, "background_shell", "completed",
                1L, "exited", 1_700_000_000_000L, 1_700_000_001_000L, 1_700_000_005_000L, null, List.of(), List.of(),
                null, false, null);
        PublicTask shellDegraded = new PublicTask("task-shell-deg", "agent.task", SESSION, "background_shell",
                "degraded", 1L, "degraded", 1_700_000_000_000L, 1_700_000_001_000L, null, null, List.of(), List.of(),
                null, false, null);
        PublicTask monitorTask = new PublicTask("task-mon", "agent.task", SESSION, "monitor", "cancelled",
                1L, "stopped", 1_700_000_000_000L, 1_700_000_001_000L, 1_700_000_003_000L, null, List.of(), List.of(),
                null, false, null);
        PublicTask internalTask = new PublicTask("task-chan", "agent.task", SESSION, "channel_delivery", "pending",
                1L, "queued", 1_700_000_000_000L, null, null, null, List.of(), List.of(), null, false, null);
        when(tasks.listPublicTasks(TENANT, ACTOR, SESSION, null, 100))
                .thenReturn(new PublicList<>("list",
                        List.of(agentTask, agentWaiting, agentBlocked, shellTask, shellDegraded,
                                monitorTask, internalTask),
                        false, null));

        when(sessions.requireReadableSession(TENANT, ACTOR, "s-revoked"))
                .thenThrow(new ManagedAgentException(404, "session_not_found", "The Session was not found."));
        when(taskCancels.cancelPublic(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq("task-agent")))
                .thenReturn(new PublicCommandOperation("op-tc", SESSION, "task_cancel",
                        "pending", "java_durable", "pending", null, false, null, null, "task-agent"));
        when(taskCancels.cancelPublic(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq("task-shell")))
                .thenThrow(new ManagedAgentException(409, "task_action_unavailable",
                        "The task does not accept a cancellation now."));
        when(taskCancels.cancelPublic(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), eq("task-forbidden")))
                .thenThrow(new ManagedAgentException(403, "task_forbidden", "Not allowed to cancel task."));

        String connection = initialize();
        try (BufferedReader control = stream(connection, null)) {
            // 1. _qwen/session/artifacts mapping
            post(connection, null, """
                    {"jsonrpc":"2.0","id":30,"method":"_qwen/session/artifacts","params":{"sessionId":"s1"}}
                    """, 202);
            JsonNode artRes = next(control).path("result");
            assertThat(artRes.path("v").asInt()).isEqualTo(1);
            assertThat(artRes.path("artifacts")).hasSize(2);
            assertThat(artRes.at("/artifacts/0/id").asText()).isEqualTo("artifact_1");
            assertThat(artRes.at("/artifacts/0/storage").asText()).isEqualTo("managed");
            assertThat(artRes.at("/artifacts/0/source").asText()).isEqualTo("tool");
            assertThat(artRes.at("/artifacts/0/status").asText()).isEqualTo("available");
            assertThat(artRes.at("/artifacts/0/sizeBytes").asLong()).isEqualTo(512L);
            assertThat(artRes.at("/artifacts/0/metadata/canReadContent").asBoolean()).isTrue();
            assertThat(artRes.at("/artifacts/1/status").asText()).isEqualTo("missing");
            assertThat(artRes.at("/limits/maxArtifacts").asInt()).isEqualTo(100);

            // 2. _qwen/session/artifacts empty fallback when artifacts feature is disabled
            post(connection, null, """
                    {"jsonrpc":"2.0","id":31,"method":"_qwen/session/artifacts","params":{"sessionId":"s1"}}
                    """, 202);
            JsonNode emptyArtifactsReply = next(control);
            assertThat(emptyArtifactsReply.has("result")).isTrue();
            assertThat(emptyArtifactsReply.has("error")).isFalse();
            assertThat(emptyArtifactsReply.at("/result/artifacts")).isEmpty();

            // 3. _qwen/session/tasks projection including waiting/recovery_blocked/degraded states
            post(connection, null, """
                    {"jsonrpc":"2.0","id":32,"method":"_qwen/session/tasks","params":{"sessionId":"s1"}}
                    """, 202);
            JsonNode tasksRes = next(control).path("result");
            assertThat(tasksRes.path("v").asInt()).isEqualTo(1);
            assertThat(tasksRes.path("tasks")).hasSize(6);
            assertThat(tasksRes.at("/tasks/0/kind").asText()).isEqualTo("agent");
            assertThat(tasksRes.at("/tasks/0/status").asText()).isEqualTo("running");
            assertThat(tasksRes.at("/tasks/0/isBackgrounded").asBoolean()).isTrue();
            assertThat(tasksRes.at("/tasks/1/kind").asText()).isEqualTo("agent");
            assertThat(tasksRes.at("/tasks/1/status").asText()).isEqualTo("paused");
            assertThat(tasksRes.at("/tasks/1").has("error")).isFalse();
            assertThat(tasksRes.at("/tasks/2/kind").asText()).isEqualTo("agent");
            assertThat(tasksRes.at("/tasks/2/status").asText()).isEqualTo("paused");
            assertThat(tasksRes.at("/tasks/2/resumeBlockedReason").asText()).isEqualTo("recovery_blocked");
            assertThat(tasksRes.at("/tasks/2/error").asText()).isEqualTo("recovery_blocked");
            assertThat(tasksRes.at("/tasks/3/kind").asText()).isEqualTo("shell");
            assertThat(tasksRes.at("/tasks/3/status").asText()).isEqualTo("completed");
            assertThat(tasksRes.at("/tasks/3/cwd").asText()).isEqualTo("/workspaces/ws");
            assertThat(tasksRes.at("/tasks/3/runtimeMs").asLong()).isEqualTo(4000L);
            assertThat(tasksRes.at("/tasks/4/kind").asText()).isEqualTo("shell");
            assertThat(tasksRes.at("/tasks/4/status").asText()).isEqualTo("running");
            assertThat(tasksRes.at("/tasks/4/error").asText()).isEqualTo("degraded");
            assertThat(tasksRes.at("/tasks/5/kind").asText()).isEqualTo("monitor");
            assertThat(tasksRes.at("/tasks/5/status").asText()).isEqualTo("cancelled");

            // 4. _qwen/session/tasks/cancel: admitted -> true, terminal -> false, cron -> false, revoked cron -> 404, 403 -> error
            post(connection, null, """
                    {"jsonrpc":"2.0","id":33,"method":"_qwen/session/tasks/cancel",
                     "params":{"sessionId":"s1","taskId":"task-agent","kind":"agent"}}
                    """, 202);
            JsonNode admittedCancelReply = next(control);
            assertThat(admittedCancelReply.has("result")).isTrue();
            assertThat(admittedCancelReply.has("error")).isFalse();
            assertThat(admittedCancelReply.at("/result/cancelled").asBoolean()).isTrue();

            post(connection, null, """
                    {"jsonrpc":"2.0","id":34,"method":"_qwen/session/tasks/cancel",
                     "params":{"sessionId":"s1","taskId":"task-shell","kind":"shell"}}
                    """, 202);
            JsonNode terminalCancelReply = next(control);
            assertThat(terminalCancelReply.has("result")).isTrue();
            assertThat(terminalCancelReply.has("error")).isFalse();
            assertThat(terminalCancelReply.at("/result/cancelled").asBoolean()).isFalse();

            post(connection, null, """
                    {"jsonrpc":"2.0","id":35,"method":"_qwen/session/tasks/cancel",
                     "params":{"sessionId":"s1","taskId":"cron-1","kind":"cron","source":"cron"}}
                    """, 202);
            JsonNode cronCancelReply = next(control);
            assertThat(cronCancelReply.has("result")).isTrue();
            assertThat(cronCancelReply.has("error")).isFalse();
            assertThat(cronCancelReply.at("/result/cancelled").asBoolean()).isFalse();

            post(connection, null, """
                    {"jsonrpc":"2.0","id":38,"method":"_qwen/session/tasks/cancel",
                     "params":{"sessionId":"s-revoked","taskId":"cron-2","kind":"cron","source":"cron"}}
                    """, 202);
            JsonNode revokedCronReply = next(control);
            assertThat(revokedCronReply.path("id").asInt()).isEqualTo(38);
            assertThat(revokedCronReply.at("/error/data/code").asText()).isEqualTo("session_not_found");
            assertThat(revokedCronReply.at("/error/data/httpStatus").asInt()).isEqualTo(404);

            post(connection, null, """
                    {"jsonrpc":"2.0","id":36,"method":"_qwen/session/tasks/cancel",
                     "params":{"sessionId":"s1","taskId":"task-forbidden","kind":"agent"}}
                    """, 202);
            JsonNode forbiddenReply = next(control);
            assertThat(forbiddenReply.path("id").asInt()).isEqualTo(36);
            assertThat(forbiddenReply.at("/error/data/code").asText()).isEqualTo("task_forbidden");
            assertThat(forbiddenReply.at("/error/data/httpStatus").asInt()).isEqualTo(403);

            // source without kind=cron fails synchronously with 400 acp_invalid_params
            var badSource = post(connection, null, """
                    {"jsonrpc":"2.0","id":37,"method":"_qwen/session/tasks/cancel",
                     "params":{"sessionId":"s1","taskId":"task-agent","kind":"agent","source":"cron"}}
                    """, 400);
            assertThat(json.readTree(badSource.body()).at("/error/data/code").asText()).isEqualTo("acp_invalid_params");
        } finally {
            close(connection);
        }
    }

    @Test
    void qwenVendorMethodsWorkOverMultiplexedWebSocketAndDetachStopsSessionPump() throws Exception {
        PublicWorkspace ws = new PublicWorkspace("ws", ".", 1, "active");
        PublicSession session = new PublicSession(SESSION, "agent.session", "qwen-code", null, null, "active",
                1_700_000_000L, 1_700_000_050L, Map.of("title", "WS Session"), null, 0L, 0L, 0L, null, ws,
                null, null, null, null, null, null);
        when(sessions.getPublicSessionMetadata(TENANT, ACTOR, SESSION)).thenReturn(session);

        WsCollector collector = new WsCollector();
        WebSocket wsConn = connectWs(collector);
        try {
            wsConn.sendText("""
                    {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}
                    """, true).get(5, TimeUnit.SECONDS);
            assertThat(collector.nextJson(json).at("/result/protocolVersion").asInt()).isEqualTo(1);

            wsConn.sendText("""
                    {"jsonrpc":"2.0","id":2,"method":"_qwen/health","params":{}}
                    """, true).get(5, TimeUnit.SECONDS);
            assertThat(collector.nextJson(json).at("/result/status").asText()).isEqualTo("ok");

            wsConn.sendText("""
                    {"jsonrpc":"2.0","id":3,"method":"session/new","params":{"cwd":"/workspaces/ws"}}
                    """, true).get(5, TimeUnit.SECONDS);
            assertThat(collector.nextJson(json).at("/result/sessionId").asText()).isEqualTo(SESSION);
            awaitCondition(() -> countActiveSessionPumps() == 1);

            wsConn.sendText("""
                    {"jsonrpc":"2.0","id":4,"method":"_qwen/session/context","params":{"sessionId":"s1"}}
                    """, true).get(5, TimeUnit.SECONDS);
            JsonNode ctxReply = collector.nextJson(json);
            assertThat(ctxReply.path("id").asInt()).isEqualTo(4);
            assertThat(ctxReply.at("/result/workspaceCwd").asText()).isEqualTo("/workspaces/ws");

            wsConn.sendText("""
                    {"jsonrpc":"2.0","id":5,"method":"_qwen/session/detach","params":{"sessionId":"s1"}}
                    """, true).get(5, TimeUnit.SECONDS);
            JsonNode detachReply = collector.nextJson(json);
            assertThat(detachReply.path("id").asInt()).isEqualTo(5);
            assertThat(detachReply.at("/result/ok").asBoolean()).isTrue();
            awaitCondition(() -> countActiveSessionPumps() == 0);
            verify(lifecycle, never()).admitPublic(anyString(), anyString(), anyString(), eq(SESSION),
                    eq(OperationKind.CLOSE));
        } finally {
            wsConn.sendClose(WebSocket.NORMAL_CLOSURE, "done").get(5, TimeUnit.SECONDS);
            collector.awaitCloseCode();
        }
    }

    private int countActiveSessionPumps() {
        Map<?, ?> sockets = (Map<?, ?>) ReflectionTestUtils.getField(wsHandler, "sockets");
        if (sockets == null) {
            return 0;
        }
        int total = 0;
        for (Object state : sockets.values()) {
            Map<?, ?> pumps = (Map<?, ?>) ReflectionTestUtils.getField(state, "sessionPumps");
            if (pumps != null) {
                total += pumps.size();
            }
        }
        return total;
    }

    private int countPreInitSlots(String tenantId) {
        ReentrantLock lock = (ReentrantLock) ReflectionTestUtils.getField(wsHandler, "preInitLock");
        @SuppressWarnings("unchecked")
        Map<String, Integer> byTenant = (Map<String, Integer>) ReflectionTestUtils.getField(
                wsHandler, "preInitByTenant");
        assertThat(lock).isNotNull();
        assertThat(byTenant).isNotNull();
        lock.lock();
        try {
            return byTenant.getOrDefault(tenantId, 0);
        } finally {
            lock.unlock();
        }
    }

    private static void awaitCondition(BooleanSupplier condition) throws InterruptedException {
        long deadline = System.nanoTime() + Duration.ofSeconds(5).toNanos();
        while (!condition.getAsBoolean()) {
            assertThat(System.nanoTime()).as("Timed out waiting for condition").isLessThan(deadline);
            Thread.sleep(20L);
        }
    }

    private WebSocket connectWs(WsCollector collector) throws Exception {
        return connectWs(collector, TENANT, ACTOR);
    }

    private WebSocket connectWs(WsCollector collector, String tenant, String actor) throws Exception {
        return http.newWebSocketBuilder()
                .header("X-Qwen-Tenant-Id", tenant)
                .header("X-Qwen-Actor-Id", actor)
                .buildAsync(URI.create("ws://127.0.0.1:" + port + "/acp"), collector)
                .get(5, TimeUnit.SECONDS);
    }

    private static final class WsCollector implements WebSocket.Listener {
        private final BlockingQueue<String> messages = new LinkedBlockingQueue<>();
        private final CompletableFuture<Integer> closeCode = new CompletableFuture<>();
        private final CompletableFuture<Boolean> pingReceived = new CompletableFuture<>();
        private final StringBuilder buffer = new StringBuilder();

        @Override
        public CompletionStage<?> onText(WebSocket webSocket, CharSequence data, boolean last) {
            buffer.append(data);
            if (last) {
                messages.add(buffer.toString());
                buffer.setLength(0);
            }
            webSocket.request(1);
            return null;
        }

        @Override
        public CompletionStage<?> onPing(WebSocket webSocket, ByteBuffer message) {
            pingReceived.complete(Boolean.TRUE);
            return WebSocket.Listener.super.onPing(webSocket, message);
        }

        @Override
        public CompletionStage<?> onClose(WebSocket webSocket, int statusCode, String reason) {
            closeCode.complete(statusCode);
            return WebSocket.Listener.super.onClose(webSocket, statusCode, reason);
        }

        @Override
        public void onError(WebSocket webSocket, Throwable error) {
            closeCode.completeExceptionally(error);
        }

        JsonNode nextJson(ObjectMapper mapper) throws Exception {
            String raw = messages.poll(6, TimeUnit.SECONDS);
            assertThat(raw).as("Timed out waiting for WebSocket ACP frame").isNotNull();
            return mapper.readTree(raw);
        }

        int awaitCloseCode() throws Exception {
            return closeCode.get(6, TimeUnit.SECONDS);
        }

        void awaitPing() throws Exception {
            assertThat(pingReceived.get(6, TimeUnit.SECONDS)).isTrue();
        }
    }

    private JsonNode permissionNode(String actionId, String callId) throws IOException {
        return json.readTree("""
                {"actionId":"%s","turnId":"turn-1","state":"requested","kind":"permission",
                 "functionCallId":"%s","toolName":"run_shell_command","inputRevision":1,"policyRevision":"policy-1",
                 "options":[{"id":"allow","label":"Allow"},{"id":"deny","label":"Deny"}]}
                """.formatted(actionId, callId));
    }

    private void stubApproval() throws IOException {
        when(actions.get(TENANT, ACTOR, SESSION, ACTION, true)).thenReturn(json.readTree("""
                {"turnId":"turn-1","state":"requested","kind":"permission","functionCallId":"call-1",
                 "toolName":"run_shell_command","inputRevision":1,"policyRevision":"policy-1",
                 "inputPreview":{"text":"Example input","truncated":false,"byteLength":13},
                 "options":[{"id":"allow","label":"Allow"},{"id":"deny","label":"Deny"}]}
                """));
    }

    private static EventRecord event(long sequence, String turnId, String type, String itemId,
            Map<String, Object> data, boolean terminal) {
        return new EventRecord(TENANT, SESSION, sequence, "event-" + sequence, turnId, type, data, terminal,
                null, sequence, 1, 1, itemId, null);
    }

    private static ItemRecord item(String id, String type, String text, long sequence) {
        return new ItemRecord(TENANT, SESSION, id, TURN, "message", "user", "completed", Map.of(),
                sequence, sequence, sequence, sequence, 1L,
                List.of(new ItemPartRecord("part", type, text, sequence, sequence, sequence, sequence, 1L)));
    }

    private HttpRequest.Builder request(String connection, String session, String actor) {
        var builder = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/acp"))
                .timeout(Duration.ofSeconds(12)).header("X-Qwen-Tenant-Id", TENANT).header("X-Qwen-Actor-Id", actor);
        if (connection != null) {
            builder.header("Acp-Connection-Id", connection);
        }
        if (session != null) {
            builder.header("Acp-Session-Id", session);
        }
        return builder;
    }

    private HttpResponse<String> post(String connection, String session, String body, int expected) throws Exception {
        var response = http.send(request(connection, session, ACTOR).header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body)).build(), HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as(response.body()).isEqualTo(expected);
        return response;
    }

    private String initialize() throws Exception {
        var response = post(null, null,
                "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":1}}", 200);
        assertThat(json.readTree(response.body()).at("/result/protocolVersion").asInt()).isEqualTo(1);
        return response.headers().firstValue("Acp-Connection-Id").orElseThrow();
    }

    private String initializeWithNotices() throws Exception {
        var response = post(null, null, """
                {"jsonrpc":"2.0","id":1,"method":"initialize",
                 "params":{"protocolVersion":1,"clientCapabilities":{"session":{"notices":{}}}}}
                """, 200);
        assertThat(json.readTree(response.body()).at("/result/protocolVersion").asInt()).isEqualTo(1);
        return response.headers().firstValue("Acp-Connection-Id").orElseThrow();
    }

    private BufferedReader stream(String connection, String session) throws Exception {
        return stream(connection, session, null);
    }

    private BufferedReader stream(String connection, String session, String lastEventId) throws Exception {
        var response = streamResponse(connection, session, lastEventId);
        if (response.statusCode() != 200) {
            response.body().close();
        }
        assertThat(response.statusCode()).isEqualTo(200);
        return new BufferedReader(new InputStreamReader(response.body(), StandardCharsets.UTF_8));
    }

    private HttpResponse<java.io.InputStream> streamResponse(String connection, String session, String lastEventId)
            throws Exception {
        var builder = request(connection, session, ACTOR).header("Accept", "text/event-stream");
        if (lastEventId != null) {
            builder.header("Last-Event-ID", lastEventId);
        }
        return http.send(builder.GET().build(), HttpResponse.BodyHandlers.ofInputStream());
    }

    private void create(String connection, BufferedReader control) throws Exception {
        post(connection, null, """
                {"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/workspaces/ws","mcpServers":[]}}
                """, 202);
        assertThat(next(control).at("/result/sessionId").asText()).isEqualTo(SESSION);
    }

    private void close(String connection) throws Exception {
        var response = http.send(request(connection, null, ACTOR).DELETE().build(), HttpResponse.BodyHandlers.discarding());
        assertThat(response.statusCode()).isIn(202, 404);
    }

    private JsonNode next(BufferedReader stream) throws Exception {
        return nextEvent(stream).payload();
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
                return future.get(6, TimeUnit.SECONDS);
            } finally {
                future.cancel(true);
            }
        }
    }

    private static MessageHandoffPage handoffPage(List<ItemRecord> items, boolean hasMore,
            String nextCursor, long sequence) {
        return new MessageHandoffPage(items, Map.of(), hasMore, nextCursor, sequence, sequence,
                sequence, null, UnprojectedTail.EMPTY);
    }

    private record SseFrame(String id, JsonNode payload) {
    }
}
