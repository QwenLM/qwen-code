package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicContentPart;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicEvent;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicItem;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicItemList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicSession;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTurn;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicWorkspace;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.session.ManagedActionService;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.bean.override.mockito.MockitoBean;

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
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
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
    private final List<PublicEvent> events = new CopyOnWriteArrayList<>();
    @LocalServerPort private int port;
    @Autowired private ObjectMapper json;
    @Autowired @Qualifier("managedJdbcTemplate") private JdbcTemplate jdbc;
    @MockitoBean private ManagedAgentService sessions;
    @MockitoBean private ManagedActionService actions;

    @BeforeEach
    void stubApplicationBoundary() {
        var record = mock(SessionRecord.class);
        when(sessions.requireReadableSession(TENANT, ACTOR, SESSION)).thenReturn(record);
        when(sessions.createWorkspaceSession(eq(TENANT), eq(ACTOR), anyString(), eq("qwen-code"),
                isNull(), isNull(), isNull(), eq(List.of()), eq(new WorkspaceSelection("ws", "."))))
                .thenReturn(new CommandAdmission(SESSION, null, "active", false));
        when(sessions.submitTurn(eq(TENANT), eq(ACTOR), anyString(), eq(SESSION), any())).thenAnswer(invocation -> {
            events.add(event(1, TURN, "item.output_text.delta", "message-1", Map.of("text", "Before"), false));
            events.add(event(2, null, "action.updated", null, Map.of("actionId", ACTION, "state", "requested"), false));
            return new CommandAdmission(SESSION, TURN, "running", false);
        });
        when(sessions.publicEvents(eq(TENANT), eq(ACTOR), eq(SESSION), anyLong(), eq(100)))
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
                any(), eq("policy-1"), eq(option))).thenAnswer(invocation -> {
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
                eq(json.getNodeFactory().numberNode(1)), eq("policy-1"), eq(option));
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
                anyString(), anyString(), any(), anyString(), anyString());
    }

    @Test
    void loadsEveryPageBeforeReplyOnConnectionStreamAndScopesConnectionToActor() throws Exception {
        PublicSession session = mock(PublicSession.class);
        when(session.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sessions.getPublicSession(TENANT, ACTOR, SESSION)).thenReturn(session);
        var user = item("input-1", "input_text", "Historic question", 1);
        var agent = item("output-1", "output_text", "Historic answer", 2);
        when(sessions.listPublicItems(TENANT, ACTOR, SESSION, null, 0, 50))
                .thenThrow(new ManagedAgentException(503, "message_projection_pending",
                        "Retry after pending messages have been projected."))
                .thenReturn(new PublicItemList("list", List.of(user), true, "page-2", 2));
        when(sessions.listPublicItems(TENANT, ACTOR, SESSION, "page-2", 0, 50))
                .thenReturn(new PublicItemList("list", List.of(agent), false, null, 2));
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
                any(), eq("policy-1"), eq("allow"))).thenAnswer(invocation -> {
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
                assertThat(terminal.id()).isEqualTo("400");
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
        when(sessions.getPublicSession(TENANT, ACTOR, SESSION)).thenReturn(session);
        var user = item("input-1", "input_text", "Continue after reload", 1);
        when(sessions.listPublicItems(TENANT, ACTOR, SESSION, null, 0, 50))
                .thenReturn(new PublicItemList("list", List.of(user), false, null, 2));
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
                any(), eq("policy-1"), eq("allow"))).thenAnswer(invocation -> {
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
                eq(json.getNodeFactory().numberNode(1)), eq("policy-1"), eq("allow"));
    }

    @Test
    void cancelsAnAdoptedActiveTurnViaSessionCancel() throws Exception {
        PublicSession session = mock(PublicSession.class);
        when(session.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sessions.getPublicSession(TENANT, ACTOR, SESSION)).thenReturn(session);
        when(sessions.listPublicItems(TENANT, ACTOR, SESSION, null, 0, 50))
                .thenReturn(new PublicItemList("list", List.of(), false, null, 0));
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
                assertThat(err1.id()).isEqualTo("66");
                assertThat(err1.payload().path("id").asInt()).isEqualTo(10);

                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":11,"method":"session/prompt","params":{
                         "sessionId":"s1","prompt":[{"type":"text","text":"err 2"}]}}
                        """, 202);
                SseFrame err2 = nextEvent(output);
                assertThat(err2.id()).isEqualTo("67");
                assertThat(err2.payload().path("id").asInt()).isEqualTo(11);

                post(connection, SESSION, """
                        {"jsonrpc":"2.0","id":12,"method":"session/prompt","params":{
                         "sessionId":"s1","prompt":[{"type":"text","text":"ok 3"}]}}
                        """, 202);
                SseFrame delta = nextEvent(output);
                assertThat(delta.id()).isEqualTo("100");
                assertThat(delta.payload().at("/params/update/content/text").asText()).isEqualTo("Unblocked");
                SseFrame terminal = nextEvent(output);
                assertThat(terminal.id()).isEqualTo("200");
                assertThat(terminal.payload().path("id").asInt()).isEqualTo(12);
                assertThat(terminal.payload().at("/result/stopReason").asText()).isEqualTo("end_turn");
            }
        } finally {
            close(connection);
        }
    }

    @Test
    void adoptedReconnectDoesNotSkipRemainingPendingApprovalAfterEarlierOneIsAnsweredExternally() throws Exception {
        PublicSession session = mock(PublicSession.class);
        when(session.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sessions.getPublicSession(TENANT, ACTOR, SESSION)).thenReturn(session);
        when(sessions.listPublicItems(TENANT, ACTOR, SESSION, null, 0, 50))
                .thenReturn(new PublicItemList("list", List.of(), false, null, 2));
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
                any(), eq("policy-1"), eq("allow"))).thenAnswer(ignored -> {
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
        when(sessions.getPublicSession(TENANT, ACTOR, SESSION)).thenReturn(session);
        when(sessions.listPublicTurns(TENANT, ACTOR, SESSION, null, 20))
                .thenReturn(new PublicList<>("list", List.of(), false, null));
        PublicItem first = item("item-1", "input_text", "Page 1", 1);
        PublicItem second = item("item-2", "input_text", "Page 2", 2);
        when(sessions.listPublicItems(TENANT, ACTOR, SESSION, null, 0, 50))
                .thenReturn(new PublicItemList("list", List.of(first), true, "p2", 2));
        AtomicInteger page2Attempts = new AtomicInteger();
        when(sessions.listPublicItems(TENANT, ACTOR, SESSION, "p2", 0, 50)).thenAnswer(ignored -> {
            if (page2Attempts.incrementAndGet() == 1) {
                throw new ManagedAgentException(503, "storage_unavailable", "Transient projection error");
            }
            return new PublicItemList("list", List.of(second), false, null, 2);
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

    private static PublicEvent event(long sequence, String turnId, String type, String itemId,
            Map<String, Object> data, boolean terminal) {
        return new PublicEvent(1, 1, sequence, "event-" + sequence, SESSION, turnId, itemId, null,
                type, sequence, data, terminal);
    }

    private static PublicItem item(String id, String type, String text, long sequence) {
        return new PublicItem(id, "item", SESSION, TURN, "message", "user", 1, "completed",
                List.of(new PublicContentPart("part", type, text, sequence, sequence)), Map.of(),
                sequence, sequence, sequence, sequence);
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

    private record SseFrame(String id, JsonNode payload) {
    }
}
