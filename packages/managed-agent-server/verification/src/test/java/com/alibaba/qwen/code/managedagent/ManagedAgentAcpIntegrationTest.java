package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicCommandOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicContentPart;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicEvent;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicItem;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicItemList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicSession;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTurn;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicWorkspace;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalChangeResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelChangeResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelOption;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelSelection;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellPage;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionApproval;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.session.ManagedActionService;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.SessionLifecycleService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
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
import static org.mockito.ArgumentMatchers.anyInt;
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
    @MockitoBean private SessionLifecycleService lifecycle;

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
        when(sessions.getPublicSession(TENANT, ACTOR, SESSION)).thenReturn(matching);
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
            verify(sessions, never()).listPublicItems(eq(TENANT), eq(ACTOR), eq(SESSION), any(), anyInt(), anyInt());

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
                events.add(event(3, null, "session.updated", null,
                        Map.of("sessionId", SESSION, "metadata", Map.of("title", "Renamed title")), false));
                SseFrame infoUpdate = nextEvent(output);
                assertThat(infoUpdate.id()).isEqualTo("300");
                assertThat(infoUpdate.payload().at("/params/update/sessionUpdate").asText())
                        .isEqualTo("session_info_update");
                assertThat(infoUpdate.payload().at("/params/update/title").asText()).isEqualTo("Renamed title");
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
        when(sessions.getPublicSession(TENANT, ACTOR, SESSION)).thenReturn(stored);
        PublicItem replayedTool = new PublicItem("call-todo", "item", SESSION, TURN, "tool_call", "assistant",
                1, "completed", List.of(),
                Map.of("name", "todo_write", "title", "Update plan", "todoSnapshot", todoJson),
                1L, 1L, 1L, 1L);
        when(sessions.listPublicItems(TENANT, ACTOR, SESSION, null, 0, 50))
                .thenReturn(new PublicItemList("list", List.of(replayedTool), false, null, 3L));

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
                any(), eq("policy-r"), eq("allow"))).thenAnswer(inv -> {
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
                assertThat(resultFrame.at("/params/update").has("_meta")).isFalse();
                assertThat(resultFrame.at("/params/update/content/0/content/text").asText()).isEqualTo("class App {}");
                assertThat(next(output).at("/result/stopReason").asText()).isEqualTo("end_turn");
            }
        } finally {
            close(connection);
        }

        // Adopt a pending question Action carrying a real questions array on session/load.
        PublicSession stored = mock(PublicSession.class);
        when(stored.workspace()).thenReturn(new PublicWorkspace("ws", ".", 1, "active"));
        when(sessions.getPublicSession(TENANT, ACTOR, SESSION)).thenReturn(stored);
        when(sessions.listPublicItems(TENANT, ACTOR, SESSION, null, 0, 50))
                .thenReturn(new PublicItemList("list", List.of(), false, null, 10L));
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
