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
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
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
    private SessionRecord sessionRecord;
    @LocalServerPort private int port;
    @Autowired private ObjectMapper json;
    @Autowired @Qualifier("managedJdbcTemplate") private JdbcTemplate jdbc;
    @MockitoBean private ManagedAgentService sessions;
    @MockitoBean private ManagedActionService actions;

    @BeforeEach
    void stubApplicationBoundary() {
        events.clear();
        sessionRecord = mock(SessionRecord.class);
        when(sessionRecord.lastSequence()).thenAnswer(
                ignored -> events.stream().mapToLong(PublicEvent::sequence).max().orElse(0L));
        when(sessions.requireReadableSession(TENANT, ACTOR, SESSION)).thenReturn(sessionRecord);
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
        when(sessionRecord.lastSequence()).thenReturn(2L);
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

    @Test
    void adoptedMidWindowResumeWith32PendingApprovalsDeliversAllRemainingPermissions() throws Exception {
        when(sessionRecord.lastSequence()).thenReturn(2L);
        PublicSession session = mock(PublicSession.class);
        when(session.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sessions.getPublicSession(TENANT, ACTOR, SESSION)).thenReturn(session);
        when(sessions.listPublicItems(TENANT, ACTOR, SESSION, null, 0, 50))
                .thenReturn(new PublicItemList("list", List.of(), false, null, 2));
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
        when(sessions.getPublicSession(TENANT, ACTOR, SESSION)).thenReturn(session);
        when(sessions.listPublicItems(TENANT, ACTOR, SESSION, null, 0, 50))
                .thenReturn(new PublicItemList("list", List.of(), false, null, 2));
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
        when(sessions.getPublicSession(TENANT, ACTOR, SESSION)).thenReturn(session);
        when(sessions.listPublicItems(TENANT, ACTOR, SESSION, null, 0, 50))
                .thenReturn(new PublicItemList("list", List.of(), false, null, 2));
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
        when(sessions.getPublicSession(TENANT, ACTOR, SESSION)).thenReturn(session);
        PublicItem first = item("item-1", "input_text", "Page 1", 1);
        when(sessions.listPublicItems(TENANT, ACTOR, SESSION, null, 0, 50))
                .thenReturn(new PublicItemList("list", List.of(first), true, "p2", 2));
        when(sessions.listPublicItems(TENANT, ACTOR, SESSION, "p2", 0, 50))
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
            jdbc.update("UPDATE ma_acp_control_request SET gmt_create = gmt_create - 20000"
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
                assertThat(completed.id()).isEqualTo("700");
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
            // Reconnect with Last-Event-ID: 700 (eventCursor=6); the pending ERROR must land strictly above 700.
            try (BufferedReader resumed = stream(connection, SESSION, lastId)) {
                SseFrame errorFrame = nextEvent(resumed);
                assertThat(Long.parseLong(errorFrame.id())).isGreaterThan(700L);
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
        when(sessions.getPublicSession(TENANT, ACTOR, SESSION)).thenReturn(session);
        when(sessions.listPublicItems(TENANT, ACTOR, SESSION, null, 0, 50))
                .thenReturn(new PublicItemList("list", List.of(), false, null, 0));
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
