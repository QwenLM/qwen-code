package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.ManagedAcpController;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.UserShellCommandResult;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.ManagedSideQueryService;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceUserShellService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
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
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * Integration tests for Managed Agent {@code /acp} P2-b alignment: non-blocking
 * out-of-order async control-stream completion, {@code _qwen/session/btw},
 * {@code _qwen/session/recap}, conditional {@code _qwen/session/shell}, and
 * {@code _qwen/file/{list,read}} over HTTP/SSE and WebSocket.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "server.address=127.0.0.1",
        "spring.datasource.url=jdbc:h2:mem:managed-acp-p2b;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.runtime-broker.enabled=false",
        "qwen.managed-agent.events.poll-interval=10ms"
})
class ManagedAgentAcpP2bIntegrationTest {
    private static final String TENANT = "acp-p2b-tenant";
    private static final String ACTOR = "acp-p2b-actor";
    private static final String SESSION = "s-p2b";
    private static final ManagedSideQueryModels.Prefix PREFIX =
            new ManagedSideQueryModels.Prefix(1L, 1L, "d1", 1L, "v1", 2L, 1L);

    private final HttpClient http = HttpClient.newHttpClient();
    @LocalServerPort private int port;
    @Autowired private ObjectMapper json;
    @Autowired private ManagedAcpController acpController;
    @MockitoBean private ManagedAgentService sessions;
    @MockitoBean private ManagedSideQueryService sideQueries;
    @MockitoBean private WorkspaceFileStore workspaceFiles;
    @MockitoBean private WorkspaceUserShellService userShell;

    @BeforeEach
    void setUp() {
        ReflectionTestUtils.setField(acpController, "asyncPollMillis", 25L);
        ReflectionTestUtils.setField(acpController, "asyncShellDeadlineMillis", 95_000L);
        SessionRecord record = mock(SessionRecord.class);
        when(record.lastSequence()).thenReturn(0L);
        when(sessions.requireReadableSession(TENANT, ACTOR, SESSION)).thenReturn(record);
        when(sessions.sessionEvents(eq(TENANT), eq(ACTOR), eq(SESSION), anyLong(), anyInt()))
                .thenAnswer(ignored -> new PublicList<>("list", List.of(), false, null));
        when(sessions.createWorkspaceSession(eq(TENANT), eq(ACTOR), anyString(), eq("qwen-code"),
                isNull(), isNull(), isNull(), eq(List.of()), eq(new WorkspaceSelection("ws-1", "."))))
                .thenReturn(new CommandAdmission(SESSION, null, "active", false));
    }

    @Test
    void initializeAdvertisesShellWhenUserShellBeanIsPresentOnHttpAndWebSocket() throws Exception {
        var httpInit = post(null, null,
                "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":1}}", 200);
        String connId = httpInit.headers().firstValue("Acp-Connection-Id").orElseThrow();
        try {
            List<String> httpMethods = readStringArray(
                    json.readTree(httpInit.body()).at("/result/agentCapabilities/_meta/qwen/methods"));
            assertThat(httpMethods).contains(
                    "_qwen/file/list",
                    "_qwen/file/read",
                    "_qwen/session/btw",
                    "_qwen/session/recap",
                    "_qwen/session/shell");
            assertThat(httpMethods).hasSize(17);
        } finally {
            close(connId);
        }

        WsCollector collector = new WsCollector();
        WebSocket ws = connectWs(collector);
        try {
            ws.sendText("""
                    {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion\":1}}
                    """, true).get(5, TimeUnit.SECONDS);
            List<String> wsMethods = readStringArray(
                    collector.nextJson(json).at("/result/agentCapabilities/_meta/qwen/methods"));
            assertThat(wsMethods).contains("_qwen/session/shell", "_qwen/session/btw", "_qwen/file/read");
            assertThat(wsMethods).hasSize(17);
        } finally {
            ws.sendClose(WebSocket.NORMAL_CLOSURE, "done").get(5, TimeUnit.SECONDS);
            collector.awaitCloseCode();
        }
    }

    @Test
    void asyncBtwCompletesOutOfOrderWithoutHeadOfLineBlockingAndSupportsLastEventIdResume() throws Exception {
        long now = System.currentTimeMillis();
        ManagedSideQueryModels.Query runningBtw = new ManagedSideQueryModels.Query(
                "sq-btw-1", SESSION, "btw", "manual", "What changed?", "running", null,
                PREFIX, 1L, null, null, null, now, now, now + 300_000L);
        ManagedSideQueryModels.Query completedBtw = new ManagedSideQueryModels.Query(
                "sq-btw-1", SESSION, "btw", "manual", "What changed?", "completed", "success",
                PREFIX, 2L, "Only the ACP control stream changed.", null, null, now, now + 50L, now + 300_000L);
        AtomicReference<ManagedSideQueryModels.Query> currentState = new AtomicReference<>(runningBtw);

        when(sideQueries.create(eq(TENANT), eq(ACTOR), eq(SESSION), any())).thenReturn(runningBtw);
        when(sideQueries.get(TENANT, ACTOR, SESSION, "sq-btw-1")).thenAnswer(ignored -> currentState.get());

        String connId = initialize();
        try {
            try (BufferedReader control = stream(connId, null, null)) {
                // 1. Submit slow async _qwen/session/btw first (id = 10).
                post(connId, null, """
                        {"jsonrpc":"2.0","id":10,"method":"_qwen/session/btw",
                         "params":{"sessionId":"s-p2b","question":"  What changed?  "}}
                        """, 202);

                // 2. Submit fast sync _qwen/health second (id = 11); it MUST complete immediately before btw finishes.
                post(connId, null, """
                        {"jsonrpc":"2.0","id":11,"method":"_qwen/health","params":{}}
                        """, 202);

                SseEvent healthEvent = nextEvent(control);
                assertThat(healthEvent.frame().path("id").asInt()).isEqualTo(11);
                assertThat(healthEvent.frame().at("/result/status").asText()).isEqualTo("ok");

                // 3. Now complete the side-query; btw arrives with a strictly higher SSE id.
                currentState.set(completedBtw);
                SseEvent btwEvent = nextEvent(control);
                assertThat(btwEvent.frame().path("id").asInt()).isEqualTo(10);
                assertThat(btwEvent.frame().at("/result/sessionId").asText()).isEqualTo(SESSION);
                assertThat(btwEvent.frame().at("/result/answer").asText())
                        .isEqualTo("Only the ACP control stream changed.");
                assertThat(btwEvent.id()).isGreaterThan(healthEvent.id());
                verify(sideQueries).create(eq(TENANT), eq(ACTOR), eq(SESSION), argThat(req ->
                        "btw".equals(req.kind()) && "manual".equals(req.trigger())
                                && "What changed?".equals(req.question())));

                // 4. Reconnect with Last-Event-ID = healthEvent.id replays ONLY btwEvent in emission order.
                try (BufferedReader resumed = stream(connId, null, String.valueOf(healthEvent.id()))) {
                    SseEvent replayed = nextEvent(resumed);
                    assertThat(replayed.id()).isEqualTo(btwEvent.id());
                    assertThat(replayed.frame().path("id").asInt()).isEqualTo(10);
                    assertThat(replayed.frame().at("/result/answer").asText())
                            .isEqualTo("Only the ACP control stream changed.");
                }
            }
        } finally {
            close(connId);
        }
    }

    @Test
    void btwAndRecapHandleValidationCachedReuseInsufficientContextFailuresAndCrossStreamTakeover() throws Exception {
        long now = System.currentTimeMillis();
        String connId = initialize();
        try {
            // Blank / oversized question fails synchronously with 400.
            var blankQ = post(connId, null, """
                    {"jsonrpc":"2.0","id":1,"method":"_qwen/session/btw",
                     "params":{"sessionId":"s-p2b","question":"   "}}
                    """, 400);
            assertThat(json.readTree(blankQ.body()).at("/error/data/code").asText()).isEqualTo("acp_invalid_params");
            var oversizedQ = post(connId, null,
                    "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"_qwen/session/btw\",\"params\":{\"sessionId\":\""
                            + SESSION + "\",\"question\":\"" + "x".repeat(4097) + "\"}}",
                    400);
            assertThat(json.readTree(oversizedQ.body()).at("/error/data/code").asText())
                    .isEqualTo("acp_invalid_params");

            try (BufferedReader control = stream(connId, null, null)) {
                // 1. Cached recap already terminal on create() completes immediately without polling.
                ManagedSideQueryModels.Query cachedRecap = new ManagedSideQueryModels.Query(
                        "sq-recap-cached", SESSION, "recap", "manual", null, "completed", "success",
                        PREFIX, 1L, "We aligned P2-b.", null, null, now, now, now + 300_000L);
                when(sideQueries.create(eq(TENANT), eq(ACTOR), eq(SESSION), any())).thenReturn(cachedRecap);
                post(connId, null, """
                        {"jsonrpc":"2.0","id":20,"method":"_qwen/session/recap","params":{"sessionId":"s-p2b"}}
                        """, 202);
                JsonNode recapOk = nextEvent(control).frame();
                assertThat(recapOk.path("id").asInt()).isEqualTo(20);
                assertThat(recapOk.at("/result/sessionId").asText()).isEqualTo(SESSION);
                assertThat(recapOk.at("/result/recap").asText()).isEqualTo("We aligned P2-b.");

                // 2. Recap with insufficient_context maps to { sessionId, recap: null }.
                ManagedSideQueryModels.Query shortRecap = new ManagedSideQueryModels.Query(
                        "sq-recap-short", SESSION, "recap", "manual", null, "completed", "insufficient_context",
                        PREFIX, 1L, null, null, null, now, now, now + 300_000L);
                when(sideQueries.create(eq(TENANT), eq(ACTOR), eq(SESSION), any())).thenReturn(shortRecap);
                post(connId, null, """
                        {"jsonrpc":"2.0","id":21,"method":"_qwen/session/recap","params":{"sessionId":"s-p2b"}}
                        """, 202);
                JsonNode recapNull = nextEvent(control).frame();
                assertThat(recapNull.path("id").asInt()).isEqualTo(21);
                assertThat(recapNull.at("/result/recap").isNull()).isTrue();

                // 3. Recap with model failure also returns best-effort { sessionId, recap: null }.
                ManagedSideQueryModels.Query failedRecap = new ManagedSideQueryModels.Query(
                        "sq-recap-fail", SESSION, "recap", "manual", null, "failed", "model_error",
                        PREFIX, 1L, null, null, "model_error", now, now, now + 300_000L);
                when(sideQueries.create(eq(TENANT), eq(ACTOR), eq(SESSION), any())).thenReturn(failedRecap);
                post(connId, null, """
                        {"jsonrpc":"2.0","id":22,"method":"_qwen/session/recap","params":{"sessionId":"s-p2b"}}
                        """, 202);
                JsonNode recapFailedNull = nextEvent(control).frame();
                assertThat(recapFailedNull.path("id").asInt()).isEqualTo(22);
                assertThat(recapFailedNull.at("/result/recap").isNull()).isTrue();

                // 4. Btw model failure surfaces as JSON-RPC error (502) with errorCode.
                ManagedSideQueryModels.Query failedBtw = new ManagedSideQueryModels.Query(
                        "sq-btw-fail", SESSION, "btw", "manual", "why?", "failed", "model_error",
                        PREFIX, 1L, null, null, "model_error", now, now, now + 300_000L);
                when(sideQueries.create(eq(TENANT), eq(ACTOR), eq(SESSION), any())).thenReturn(failedBtw);
                post(connId, null, """
                        {"jsonrpc":"2.0","id":23,"method":"_qwen/session/btw",
                         "params":{"sessionId":"s-p2b","question":"why?"}}
                        """, 202);
                JsonNode btwFailed = nextEvent(control).frame();
                assertThat(btwFailed.path("id").asInt()).isEqualTo(23);
                assertThat(btwFailed.at("/error/data/code").asText()).isEqualTo("model_error");
                assertThat(btwFailed.at("/error/data/httpStatus").asInt()).isEqualTo(502);

                // 5. Expired side-query surfaces as 504 side_query_expired.
                ManagedSideQueryModels.Query expiredBtw = new ManagedSideQueryModels.Query(
                        "sq-btw-exp", SESSION, "btw", "manual", "slow?", "interrupted", "interrupted",
                        PREFIX, 1L, null, null, "side_query_expired", now, now, now + 300_000L);
                when(sideQueries.create(eq(TENANT), eq(ACTOR), eq(SESSION), any())).thenReturn(expiredBtw);
                post(connId, null, """
                        {"jsonrpc":"2.0","id":24,"method":"_qwen/session/btw",
                         "params":{"sessionId":"s-p2b","question":"slow?"}}
                        """, 202);
                JsonNode btwExpired = nextEvent(control).frame();
                assertThat(btwExpired.path("id").asInt()).isEqualTo(24);
                assertThat(btwExpired.at("/error/data/code").asText()).isEqualTo("side_query_expired");
                assertThat(btwExpired.at("/error/data/httpStatus").asInt()).isEqualTo(504);

                // 6. Admission ManagedAgentException (e.g. 503 side_query_unavailable) surfaces as control error.
                when(sideQueries.create(eq(TENANT), eq(ACTOR), eq(SESSION), any()))
                        .thenThrow(new ManagedAgentException(503, "side_query_unavailable",
                                "Side queries are disabled."));
                post(connId, null, """
                        {"jsonrpc":"2.0","id":25,"method":"_qwen/session/recap","params":{"sessionId":"s-p2b"}}
                        """, 202);
                JsonNode unavailable = nextEvent(control).frame();
                assertThat(unavailable.path("id").asInt()).isEqualTo(25);
                assertThat(unavailable.at("/error/data/code").asText()).isEqualTo("side_query_unavailable");
                assertThat(unavailable.at("/error/data/httpStatus").asInt()).isEqualTo(503);

                // 7. Cross-stream takeover resumes polling durable external_ref without losing the pending side-query.
                ManagedSideQueryModels.Query runningTakeover = new ManagedSideQueryModels.Query(
                        "sq-takeover", SESSION, "btw", "manual", "after takeover?", "running", null,
                        PREFIX, 1L, null, null, null, now, now, now + 300_000L);
                ManagedSideQueryModels.Query doneTakeover = new ManagedSideQueryModels.Query(
                        "sq-takeover", SESSION, "btw", "manual", "after takeover?", "completed", "success",
                        PREFIX, 2L, "Delivered by new control stream.", null, null, now, now + 40L, now + 300_000L);
                AtomicReference<ManagedSideQueryModels.Query> takeoverState = new AtomicReference<>(runningTakeover);
                when(sideQueries.create(eq(TENANT), eq(ACTOR), eq(SESSION), any())).thenReturn(runningTakeover);
                when(sideQueries.get(TENANT, ACTOR, SESSION, "sq-takeover"))
                        .thenAnswer(ignored -> takeoverState.get());
                post(connId, null, """
                        {"jsonrpc":"2.0","id":26,"method":"_qwen/session/btw",
                         "params":{"sessionId":"s-p2b","question":"after takeover?"}}
                        """, 202);
                // Supersede control stream 1 with control stream 2 before the side-query completes.
                try (BufferedReader control2 = stream(connId, null, null)) {
                    takeoverState.set(doneTakeover);
                    JsonNode resumedReply = nextEvent(control2).frame();
                    assertThat(resumedReply.path("id").asInt()).isEqualTo(26);
                    assertThat(resumedReply.at("/result/answer").asText())
                            .isEqualTo("Delivered by new control stream.");
                }
            }
        } finally {
            close(connId);
        }
    }

    @Test
    void shellExecutesAsynchronouslyOnBoundSessionOverHttpAndWebSocketAndMapsTimeoutToAborted() throws Exception {
        CountDownLatch shellEntered = new CountDownLatch(1);
        CountDownLatch releaseShell = new CountDownLatch(1);
        when(userShell.execute(TENANT, ACTOR, SESSION, "echo hello")).thenAnswer(ignored -> {
            shellEntered.countDown();
            assertThat(releaseShell.await(5, TimeUnit.SECONDS)).isTrue();
            return new UserShellCommandResult(SESSION, "cmd-1", "echo hello", "hello\n", 0, false, false, false);
        });
        when(userShell.execute(TENANT, ACTOR, SESSION, "sleep 999")).thenReturn(
                new UserShellCommandResult(SESSION, "cmd-2", "sleep 999", "partial", 124, false, true, false));

        String connId = initialize();
        try {
            // Unbound session is rejected synchronously with 404 session_not_found.
            var unbound = post(connId, null, """
                    {"jsonrpc":"2.0","id":1,"method":"_qwen/session/shell",
                     "params":{"sessionId":"s-p2b","command":"echo hello"}}
                    """, 404);
            assertThat(json.readTree(unbound.body()).at("/error/data/code").asText()).isEqualTo("session_not_found");

            try (BufferedReader control = stream(connId, null, null)) {
                // Bind session via session/new.
                post(connId, null, """
                        {"jsonrpc":"2.0","id":2,"method":"session/new",
                         "params":{"cwd":"/workspaces/ws-1","mcpServers":[]}}
                        """, 202);
                assertThat(nextEvent(control).frame().at("/result/sessionId").asText()).isEqualTo(SESSION);

                // Blank / NUL command fails synchronously with 400.
                post(connId, null, """
                        {"jsonrpc":"2.0","id":3,"method":"_qwen/session/shell",
                         "params":{"sessionId":"s-p2b","command":"   "}}
                        """, 400);

                // Submit slow shell command, then verify _qwen/health is NOT head-of-line blocked.
                post(connId, null, """
                        {"jsonrpc":"2.0","id":4,"method":"_qwen/session/shell",
                         "params":{"sessionId":"s-p2b","command":"echo hello"}}
                        """, 202);
                assertThat(shellEntered.await(5, TimeUnit.SECONDS)).isTrue();

                post(connId, null, """
                        {"jsonrpc":"2.0","id":5,"method":"_qwen/health","params":{}}
                        """, 202);
                SseEvent health = nextEvent(control);
                assertThat(health.frame().path("id").asInt()).isEqualTo(5);

                releaseShell.countDown();
                SseEvent shellDone = nextEvent(control);
                assertThat(shellDone.frame().path("id").asInt()).isEqualTo(4);
                assertThat(shellDone.frame().at("/result/exitCode").asInt()).isZero();
                assertThat(shellDone.frame().at("/result/output").asText()).isEqualTo("hello\n");
                assertThat(shellDone.frame().at("/result/aborted").asBoolean()).isFalse();
                assertThat(shellDone.id()).isGreaterThan(health.id());

                // Timed-out command maps timedOut=true to aborted=true.
                post(connId, null, """
                        {"jsonrpc":"2.0","id":6,"method":"_qwen/session/shell",
                         "params":{"sessionId":"s-p2b","command":"sleep 999"}}
                        """, 202);
                JsonNode timedOut = nextEvent(control).frame();
                assertThat(timedOut.path("id").asInt()).isEqualTo(6);
                assertThat(timedOut.at("/result/exitCode").asInt()).isEqualTo(124);
                assertThat(timedOut.at("/result/aborted").asBoolean()).isTrue();

                // A wedged shell worker exceeding asyncShellDeadlineMillis fails cleanly with 504 acp_request_timeout.
                CountDownLatch wedgedRelease = new CountDownLatch(1);
                when(userShell.execute(TENANT, ACTOR, SESSION, "hang")).thenAnswer(ignored -> {
                    wedgedRelease.await(5, TimeUnit.SECONDS);
                    return new UserShellCommandResult(SESSION, "cmd-hang", "hang", "", 0, false, false, false);
                });
                ReflectionTestUtils.setField(acpController, "asyncShellDeadlineMillis", 120L);
                try {
                    post(connId, null, """
                            {"jsonrpc":"2.0","id":7,"method":"_qwen/session/shell",
                             "params":{"sessionId":"s-p2b","command":"hang"}}
                            """, 202);
                    JsonNode deadlineErr = nextEvent(control).frame();
                    assertThat(deadlineErr.path("id").asInt()).isEqualTo(7);
                    assertThat(deadlineErr.at("/error/data/code").asText()).isEqualTo("acp_request_timeout");
                    assertThat(deadlineErr.at("/error/data/httpStatus").asInt()).isEqualTo(504);
                } finally {
                    wedgedRelease.countDown();
                    ReflectionTestUtils.setField(acpController, "asyncShellDeadlineMillis", 95_000L);
                }

                // Pre-start refusal vs ambiguous post-dispatch failure preserve their distinct 409 codes over ACP.
                when(userShell.execute(TENANT, ACTOR, SESSION, "pre-start"))
                        .thenThrow(new ManagedAgentException(409,
                                WorkspaceUserShellService.CODE_WORKSPACE_UNAVAILABLE,
                                "The Session worker did not return a shell result."));
                post(connId, null, """
                        {"jsonrpc":"2.0","id":8,"method":"_qwen/session/shell",
                         "params":{"sessionId":"s-p2b","command":"pre-start"}}
                        """, 202);
                JsonNode preStartErr = nextEvent(control).frame();
                assertThat(preStartErr.path("id").asInt()).isEqualTo(8);
                assertThat(preStartErr.at("/error/data/code").asText())
                        .isEqualTo(WorkspaceUserShellService.CODE_WORKSPACE_UNAVAILABLE);
                assertThat(preStartErr.at("/error/data/httpStatus").asInt()).isEqualTo(409);

                when(userShell.execute(TENANT, ACTOR, SESSION, "ambiguous"))
                        .thenThrow(new ManagedAgentException(409,
                                WorkspaceUserShellService.CODE_OUTCOME_UNKNOWN,
                                "Shell execution status is unknown; check the Session before retrying."));
                post(connId, null, """
                        {"jsonrpc":"2.0","id":9,"method":"_qwen/session/shell",
                         "params":{"sessionId":"s-p2b","command":"ambiguous"}}
                        """, 202);
                JsonNode ambiguousErr = nextEvent(control).frame();
                assertThat(ambiguousErr.path("id").asInt()).isEqualTo(9);
                assertThat(ambiguousErr.at("/error/data/code").asText())
                        .isEqualTo(WorkspaceUserShellService.CODE_OUTCOME_UNKNOWN);
                assertThat(ambiguousErr.at("/error/data/httpStatus").asInt()).isEqualTo(409);
            }
        } finally {
            releaseShell.countDown();
            close(connId);
        }

        // Verify multiplexed WebSocket dispatch for _qwen/session/shell.
        when(userShell.execute(TENANT, ACTOR, SESSION, "pwd")).thenReturn(
                new UserShellCommandResult(SESSION, "cmd-3", "pwd", "/workspace\n", 0, false, false, false));
        WsCollector collector = new WsCollector();
        WebSocket ws = connectWs(collector);
        try {
            ws.sendText("""
                    {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}
                    """, true).get(5, TimeUnit.SECONDS);
            collector.nextJson(json);

            ws.sendText("""
                    {"jsonrpc":"2.0","id":2,"method":"session/new",
                     "params":{"cwd":"/workspaces/ws-1","mcpServers":[]}}
                    """, true).get(5, TimeUnit.SECONDS);
            collector.nextJson(json);

            ws.sendText("""
                    {"jsonrpc":"2.0","id":3,"method":"_qwen/session/shell",
                     "params":{"sessionId":"s-p2b","command":"pwd"}}
                    """, true).get(5, TimeUnit.SECONDS);
            JsonNode wsShell = collector.nextJson(json);
            assertThat(wsShell.path("id").asInt()).isEqualTo(3);
            assertThat(wsShell.at("/result/output").asText()).isEqualTo("/workspace\n");
            assertThat(wsShell.at("/result/exitCode").asInt()).isZero();
        } finally {
            ws.sendClose(WebSocket.NORMAL_CLOSURE, "done").get(5, TimeUnit.SECONDS);
            collector.awaitCloseCode();
        }
    }

    @Test
    void fileListAndFileReadValidatePathsSliceLinesAndBytesSafelyAndPropagateErrors() throws Exception {
        String sampleText = "\uFEFFline1\r\n第二行\r\nline3\r\n";
        byte[] rawBytes = sampleText.getBytes(StandardCharsets.UTF_8);
        String sha = DigestUtils.sha256Hex(rawBytes);

        when(workspaceFiles.query(TENANT, ACTOR, "ws-1", ".", ".", "", null)).thenReturn(
                new WorkspaceFileStore.QueryResult("rev-1", ".", List.of(
                        new WorkspaceFileStore.Entry("README.md", "README.md", "file"),
                        new WorkspaceFileStore.Entry("src", "src", "directory")), false, null));
        when(workspaceFiles.query(TENANT, ACTOR, "ws-1", ".", "src", "", null)).thenReturn(
                new WorkspaceFileStore.QueryResult("rev-1", "src", List.of(
                        new WorkspaceFileStore.Entry("src/App.java", "App.java", "file")), true, null));
        when(workspaceFiles.read(TENANT, ACTOR, "ws-1", ".", "README.md", null)).thenReturn(
                new WorkspaceFileStore.FileResult("rev-1", "README.md", "README.md", "text/plain",
                        sampleText, rawBytes.length, sha));
        when(workspaceFiles.read(TENANT, ACTOR, "ws-1", ".", "disabled.txt", null))
                .thenThrow(new ManagedAgentException(409, "workspace_files_disabled",
                        "Workspace file access is disabled."));

        String connId = initialize();
        try {
            // Connection-only: Acp-Session-Id header is rejected synchronously with 400.
            post(connId, SESSION, """
                    {"jsonrpc":"2.0","id":1,"method":"_qwen/file/list","params":{"path":"/workspaces/ws-1"}}
                    """, 400);
            // Invalid virtual paths, root path on file/read, and cursor+line mutual exclusion fail with 400.
            post(connId, null, """
                    {"jsonrpc":"2.0","id":2,"method":"_qwen/file/list","params":{"path":"/etc/passwd"}}
                    """, 400);
            post(connId, null, """
                    {"jsonrpc":"2.0","id":3,"method":"_qwen/file/read","params":{"path":"/workspaces/ws-1"}}
                    """, 400);
            post(connId, null, """
                    {"jsonrpc":"2.0","id":31,"method":"_qwen/file/read","params":{"path":"/workspaces/ws-1/src/"}}
                    """, 400);
            post(connId, null, """
                    {"jsonrpc":"2.0","id":4,"method":"_qwen/file/read",
                     "params":{"path":"/workspaces/ws-1/README.md","line":1,"cursor":"line:2"}}
                    """, 400);
            post(connId, null, """
                    {"jsonrpc":"2.0","id":5,"method":"_qwen/file/read",
                     "params":{"path":"/workspaces/ws-1/README.md","cursor":"bogus"}}
                    """, 400);

            try (BufferedReader control = stream(connId, null, null)) {
                // 1. List workspace root (trailing slash normalized).
                post(connId, null, """
                        {"jsonrpc":"2.0","id":10,"method":"_qwen/file/list","params":{"path":"/workspaces/ws-1/"}}
                        """, 202);
                JsonNode listRoot = nextEvent(control).frame();
                assertThat(listRoot.path("id").asInt()).isEqualTo(10);
                assertThat(listRoot.at("/result/path").asText()).isEqualTo("/workspaces/ws-1/");
                assertThat(listRoot.at("/result/truncated").asBoolean()).isFalse();
                assertThat(listRoot.at("/result/entries")).hasSize(2);
                assertThat(listRoot.at("/result/entries/0/name").asText()).isEqualTo("README.md");
                assertThat(listRoot.at("/result/entries/0/kind").asText()).isEqualTo("file");
                assertThat(listRoot.at("/result/entries/0/ignored").asBoolean()).isFalse();

                // 2. List subdirectory.
                post(connId, null, """
                        {"jsonrpc":"2.0","id":11,"method":"_qwen/file/list","params":{"path":"/workspaces/ws-1/src"}}
                        """, 202);
                JsonNode listSrc = nextEvent(control).frame();
                assertThat(listSrc.at("/result/truncated").asBoolean()).isTrue();
                assertThat(listSrc.at("/result/entries/0/name").asText()).isEqualTo("App.java");

                // 3. Read first page by line + limit, preserving BOM/CRLF metadata and returning nextCursor.
                post(connId, null, """
                        {"jsonrpc":"2.0","id":12,"method":"_qwen/file/read",
                         "params":{"path":"/workspaces/ws-1/README.md","line":1,"limit":1}}
                        """, 202);
                JsonNode page1 = nextEvent(control).frame();
                assertThat(page1.at("/result/kind").asText()).isEqualTo("file");
                assertThat(page1.at("/result/bom").asBoolean()).isTrue();
                assertThat(page1.at("/result/lineEnding").asText()).isEqualTo("crlf");
                assertThat(page1.at("/result/content").asText()).isEqualTo("line1\r\n");
                assertThat(page1.at("/result/originalLineCount").asInt()).isEqualTo(3);
                assertThat(page1.at("/result/truncated").asBoolean()).isTrue();
                assertThat(page1.at("/result/hasMore").asBoolean()).isTrue();
                assertThat(page1.at("/result/nextCursor").asText()).isEqualTo("line:2");
                assertThat(page1.at("/result/hash/algorithm").asText()).isEqualTo("sha256");
                assertThat(page1.at("/result/hash/value").asText()).isEqualTo(sha);

                // 4. Resume page 2 with cursor + UTF-8 multi-byte maxBytes cut (never splits a 3-byte CJK character).
                post(connId, null, """
                        {"jsonrpc":"2.0","id":13,"method":"_qwen/file/read",
                         "params":{"path":"/workspaces/ws-1/README.md","cursor":"line:2","limit":1,"maxBytes":4}}
                        """, 202);
                JsonNode page2 = nextEvent(control).frame();
                // "第二行" is 3+3+3=9 bytes in UTF-8; maxBytes=4 cleanly truncates to "第" (3 bytes).
                assertThat(page2.at("/result/content").asText()).isEqualTo("第");
                assertThat(page2.at("/result/returnedBytes").asInt()).isEqualTo(3);
                assertThat(page2.at("/result/truncated").asBoolean()).isTrue();
                assertThat(page2.at("/result/hasMore").asBoolean()).isTrue();
                assertThat(page2.at("/result/nextCursor").isNull()).isTrue();

                // 5. Read final line cleanly with nextCursor=null and hasMore=false.
                post(connId, null, """
                        {"jsonrpc":"2.0","id":14,"method":"_qwen/file/read",
                         "params":{"path":"/workspaces/ws-1/README.md","cursor":"line:3"}}
                        """, 202);
                JsonNode page3 = nextEvent(control).frame();
                assertThat(page3.at("/result/content").asText()).isEqualTo("line3\r\n");
                assertThat(page3.at("/result/hasMore").asBoolean()).isFalse();
                assertThat(page3.at("/result/nextCursor").isNull()).isTrue();

                // 6. ManagedAgentException (workspace_files_disabled) propagates as JSON-RPC error envelope.
                post(connId, null, """
                        {"jsonrpc":"2.0","id":15,"method":"_qwen/file/read",
                         "params":{"path":"/workspaces/ws-1/disabled.txt"}}
                        """, 202);
                JsonNode disabled = nextEvent(control).frame();
                assertThat(disabled.path("id").asInt()).isEqualTo(15);
                assertThat(disabled.at("/error/data/code").asText()).isEqualTo("workspace_files_disabled");
                assertThat(disabled.at("/error/data/httpStatus").asInt()).isEqualTo(409);
            }
        } finally {
            close(connId);
        }
    }

    private String initialize() throws Exception {
        var response = post(null, null,
                "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":1}}", 200);
        return response.headers().firstValue("Acp-Connection-Id").orElseThrow();
    }

    private HttpResponse<String> post(String connection, String session, String body, int expectedStatus)
            throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/acp"))
                .timeout(Duration.ofSeconds(10))
                .header("X-Qwen-Tenant-Id", TENANT)
                .header("X-Qwen-Actor-Id", ACTOR)
                .header("Content-Type", "application/json");
        if (connection != null) {
            builder.header("Acp-Connection-Id", connection);
        }
        if (session != null) {
            builder.header("Acp-Session-Id", session);
        }
        HttpResponse<String> response = http.send(
                builder.POST(HttpRequest.BodyPublishers.ofString(body)).build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as("response body: %s", response.body()).isEqualTo(expectedStatus);
        return response;
    }

    private void close(String connection) {
        try {
            HttpRequest request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/acp"))
                    .timeout(Duration.ofSeconds(5))
                    .header("X-Qwen-Tenant-Id", TENANT)
                    .header("X-Qwen-Actor-Id", ACTOR)
                    .header("Acp-Connection-Id", connection)
                    .DELETE()
                    .build();
            http.send(request, HttpResponse.BodyHandlers.discarding());
        } catch (Exception ignored) {
            // Best-effort test cleanup.
        }
    }

    private BufferedReader stream(String connection, String session, String lastEventId) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/acp"))
                .timeout(Duration.ofSeconds(15))
                .header("X-Qwen-Tenant-Id", TENANT)
                .header("X-Qwen-Actor-Id", ACTOR)
                .header("Acp-Connection-Id", connection)
                .header("Accept", "text/event-stream");
        if (session != null) {
            builder.header("Acp-Session-Id", session);
        }
        if (lastEventId != null) {
            builder.header("Last-Event-ID", lastEventId);
        }
        HttpResponse<java.io.InputStream> response = http.send(
                builder.GET().build(), HttpResponse.BodyHandlers.ofInputStream());
        assertThat(response.statusCode()).isEqualTo(200);
        return new BufferedReader(new InputStreamReader(response.body(), StandardCharsets.UTF_8));
    }

    private SseEvent nextEvent(BufferedReader reader) throws IOException {
        long eventId = -1L;
        StringBuilder data = new StringBuilder();
        String line;
        while ((line = reader.readLine()) != null) {
            if (line.startsWith(":")) {
                continue;
            }
            if (line.startsWith("id: ")) {
                eventId = Long.parseLong(line.substring(4).trim());
            } else if (line.startsWith("data: ")) {
                if (!data.isEmpty()) {
                    data.append('\n');
                }
                data.append(line.substring(6));
            } else if (line.isEmpty() && !data.isEmpty()) {
                return new SseEvent(eventId, json.readTree(data.toString()));
            }
        }
        throw new AssertionError("SSE stream closed before expected event");
    }

    private WebSocket connectWs(WsCollector collector) throws Exception {
        return http.newWebSocketBuilder()
                .header("X-Qwen-Tenant-Id", TENANT)
                .header("X-Qwen-Actor-Id", ACTOR)
                .connectTimeout(Duration.ofSeconds(5))
                .buildAsync(URI.create("ws://127.0.0.1:" + port + "/acp"), collector)
                .get(5, TimeUnit.SECONDS);
    }

    private static List<String> readStringArray(JsonNode arrayNode) {
        List<String> values = new ArrayList<>();
        arrayNode.forEach(node -> values.add(node.asText()));
        return values;
    }

    private record SseEvent(long id, JsonNode frame) {
    }

    private static final class WsCollector implements WebSocket.Listener {
        private final BlockingQueue<String> frames = new LinkedBlockingQueue<>();
        private final StringBuilder partial = new StringBuilder();
        private final CompletableFuture<Integer> closed = new CompletableFuture<>();

        @Override
        public CompletionStage<?> onText(WebSocket webSocket, CharSequence data, boolean last) {
            partial.append(data);
            if (last) {
                frames.add(partial.toString());
                partial.setLength(0);
            }
            webSocket.request(1);
            return null;
        }

        @Override
        public CompletionStage<?> onClose(WebSocket webSocket, int statusCode, String reason) {
            closed.complete(statusCode);
            return null;
        }

        @Override
        public void onError(WebSocket webSocket, Throwable error) {
            closed.completeExceptionally(error);
        }

        JsonNode nextJson(ObjectMapper mapper) throws Exception {
            String raw = frames.poll(5, TimeUnit.SECONDS);
            assertThat(raw).as("expected WebSocket text frame").isNotNull();
            return mapper.readTree(raw);
        }

        int awaitCloseCode() throws Exception {
            return closed.get(5, TimeUnit.SECONDS);
        }
    }
}
