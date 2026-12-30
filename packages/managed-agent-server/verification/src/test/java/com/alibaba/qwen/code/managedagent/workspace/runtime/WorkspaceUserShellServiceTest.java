package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.UserShellCommandResult;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.TerminalHoldAdmission;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.mockito.ArgumentMatchers;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class WorkspaceUserShellServiceTest {
    private static final int LIMIT = 128 * 1024;
    private static final String WORKER_PATH = "/internal/managed-runtime/v3/user-shell";

    @Test
    void readBoundedRejectsOversizedResponse() throws Exception {
        byte[] oversized = new byte[LIMIT + 1];
        assertThat(WorkspaceUserShellService.readBounded(
                new ByteArrayInputStream(oversized), LIMIT)).isNull();
    }

    @Test
    void readBoundedAcceptsResponseAtLimit() throws Exception {
        byte[] exact = new byte[LIMIT];
        assertThat(WorkspaceUserShellService.readBounded(
                new ByteArrayInputStream(exact), LIMIT)).isEqualTo(exact);
    }

    @Test
    void readBoundedAcceptsResponseWithinLimit() throws Exception {
        byte[] body = "{\"output\":\"ok\"}".getBytes(StandardCharsets.UTF_8);
        assertThat(WorkspaceUserShellService.readBounded(
                new ByteArrayInputStream(body), LIMIT)).isEqualTo(body);
    }

    @Test
    void readBoundedAcceptsResponseWithinDeadline() throws Exception {
        byte[] body = "{\"output\":\"ok\"}".getBytes(StandardCharsets.UTF_8);
        assertThat(WorkspaceUserShellService.readBounded(
                new ByteArrayInputStream(body), LIMIT, Duration.ofSeconds(5))).isEqualTo(body);
    }

    @Test
    void readBoundedAbandonsStalledResponse() throws Exception {
        CountDownLatch release = new CountDownLatch(1);
        InputStream stalled = new InputStream() {
            @Override
            public int read() throws IOException {
                try {
                    release.await();
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new IOException(error);
                }
                return -1;
            }
        };
        try {
            assertThatThrownBy(() -> WorkspaceUserShellService.readBounded(
                    stalled, LIMIT, Duration.ofMillis(200))).isInstanceOf(IOException.class);
        } finally {
            release.countDown();
        }
    }

    @Test
    void recordedResultIsReturnedWhenSettlementFails() throws Exception {
        ObjectMapper json = new ObjectMapper();
        HttpServer worker = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        worker.createContext(WORKER_PATH, exchange -> {
            JsonNode request = json.readTree(exchange.getRequestBody().readAllBytes());
            Map<String, Object> response = new LinkedHashMap<>();
            response.put("protocolVersion", 1);
            response.put("sessionId", "session-a");
            response.put("executionId", request.path("executionId").asText());
            response.put("output", "ok");
            response.put("exitCode", 0);
            response.put("timedOut", false);
            response.put("aborted", false);
            response.put("truncated", false);
            byte[] body = json.writeValueAsBytes(response);
            exchange.sendResponseHeaders(200, body.length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(body);
            }
        });
        worker.start();
        try {
            RuntimeBindingRecord binding = binding(
                    URI.create("http://127.0.0.1:" + worker.getAddress().getPort()));
            ToolExecutionRecord hold = new ToolExecutionRecord("terminal-attach:term-1:process",
                    "idem-1", "binding-1", 1, "session-a", "terminal-term-1", "turn-1", "tool-1",
                    "digest-1",
                    Map.of("sessionId", "terminal-term-1", "promptId", "turn-1",
                            "callId", "tool-1", "argsDigest", "digest-1"),
                    ToolExecutionRecord.State.PREPARED, null, null, 0, false, null, null, 0, 1, null);

            RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
            when(broker.admitTerminalHold(eq("session-a"), anyString()))
                    .thenReturn(CompletableFuture.completedFuture(new TerminalHoldAdmission(hold, true)));
            when(broker.observeBackgroundProcess(eq("session-a"), eq("terminal-term-1"), anyString()))
                    .thenReturn(CompletableFuture.failedFuture(new IllegalStateException("settle failed")));

            ManagedAgentService sessions = mock(ManagedAgentService.class);
            when(sessions.requireIdleForUserShell(eq("tenant"), eq("session-a"), anyString()))
                    .thenReturn("/workspace");

            WorkspaceTerminalRelayService terminal = mock(WorkspaceTerminalRelayService.class);
            when(terminal.admitUserShell(eq("tenant"), eq("actor"), eq("session-a"))).thenReturn(binding);

            WorkspaceUserShellService service =
                    new WorkspaceUserShellService(sessions, broker, terminal, json);

            UserShellCommandResult result = service.execute("tenant", "actor", "session-a", "!pwd");

            assertThat(result.output()).isEqualTo("ok");
            assertThat(result.exitCode()).isZero();
            verify(sessions).recordUserShellCompleted(eq("tenant"), eq("session-a"), eq(result));
            verify(broker).observeBackgroundProcess(eq("session-a"), eq("terminal-term-1"), anyString());
        } finally {
            worker.stop(0);
        }
    }

    @Test
    void injectedHttpClientIsUsedInsteadOfTheDefault() throws Exception {
        ObjectMapper json = new ObjectMapper();
        RuntimeBindingRecord binding = binding(URI.create("http://127.0.0.1:43190"));
        ToolExecutionRecord hold = new ToolExecutionRecord("terminal-attach:term-1:process",
                "idem-1", "binding-1", 1, "session-a", "terminal-term-1", "turn-1", "tool-1",
                "digest-1",
                Map.of("sessionId", "terminal-term-1", "promptId", "turn-1",
                        "callId", "tool-1", "argsDigest", "digest-1"),
                ToolExecutionRecord.State.PREPARED, null, null, 0, false, null, null, 0, 1, null);

        ArgumentCaptor<String> executionId = ArgumentCaptor.forClass(String.class);
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        when(broker.admitTerminalHold(eq("session-a"), executionId.capture()))
                .thenReturn(CompletableFuture.completedFuture(new TerminalHoldAdmission(hold, true)));
        when(broker.observeBackgroundProcess(eq("session-a"), eq("terminal-term-1"), anyString()))
                .thenReturn(CompletableFuture.failedFuture(new IllegalStateException("settle failed")));

        ManagedAgentService sessions = mock(ManagedAgentService.class);
        when(sessions.requireIdleForUserShell(eq("tenant"), eq("session-a"), anyString()))
                .thenReturn("/workspace");

        WorkspaceTerminalRelayService terminal = mock(WorkspaceTerminalRelayService.class);
        when(terminal.admitUserShell(eq("tenant"), eq("actor"), eq("session-a"))).thenReturn(binding);

        HttpClient http = mock(HttpClient.class);
        when(http.send(any(HttpRequest.class),
                ArgumentMatchers.<HttpResponse.BodyHandler<InputStream>>any()))
                .thenAnswer(invocation -> userShellResponse(json, executionId.getValue()));

        WorkspaceUserShellService service =
                new WorkspaceUserShellService(sessions, broker, terminal, json, http);

        UserShellCommandResult result = service.execute("tenant", "actor", "session-a", "!pwd");

        assertThat(result.output()).isEqualTo("ok");
        assertThat(result.exitCode()).isZero();
        verify(http).send(any(HttpRequest.class),
                ArgumentMatchers.<HttpResponse.BodyHandler<InputStream>>any());
    }

    @ParameterizedTest
    @CsvSource({
            "400, '{\"code\":\"managed_user_shell_invalid\"}'",
            "404, '{\"error\":\"not_found\"}'",
            "409, '{\"code\":\"managed_user_shell_not_started\"}'",
            "409, '{\"code\":\"managed_runtime_identity_conflict\"}'"
    })
    void preStartWorkerRejectionAbandonsAndReleasesHold(int statusCode, String body) throws Exception {
        ObjectMapper json = new ObjectMapper();
        RuntimeBindingRecord binding = binding(URI.create("http://127.0.0.1:43190"));
        ToolExecutionRecord hold = terminalHold(ToolExecutionRecord.State.PREPARED);
        ToolExecutionRecord abandoned = terminalHold(ToolExecutionRecord.State.ABANDONED);

        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        when(broker.admitTerminalHold(eq("session-a"), anyString()))
                .thenReturn(CompletableFuture.completedFuture(new TerminalHoldAdmission(hold, true)));
        when(broker.abandonTerminalHold(eq("session-a"), anyString(), eq("terminal-attach:term-1:process")))
                .thenReturn(CompletableFuture.completedFuture(abandoned));
        when(broker.release("session-a", "terminal-term-1", false, null))
                .thenReturn(CompletableFuture.completedFuture(true));

        ManagedAgentService sessions = mock(ManagedAgentService.class);
        when(sessions.requireIdleForUserShell(eq("tenant"), eq("session-a"), anyString()))
                .thenReturn(".");

        WorkspaceTerminalRelayService terminal = mock(WorkspaceTerminalRelayService.class);
        when(terminal.admitUserShell(eq("tenant"), eq("actor"), eq("session-a"))).thenReturn(binding);

        HttpClient http = mock(HttpClient.class);
        HttpResponse<InputStream> workerResponse = errorResponse(statusCode, body);
        when(http.send(any(HttpRequest.class),
                ArgumentMatchers.<HttpResponse.BodyHandler<InputStream>>any()))
                .thenReturn(workerResponse);

        WorkspaceUserShellService service =
                new WorkspaceUserShellService(sessions, broker, terminal, json, http);

        assertThatThrownBy(() -> service.execute("tenant", "actor", "session-a", "pwd"))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException managed = (ManagedAgentException) error;
                    assertThat(managed.getStatus()).isEqualTo(409);
                    assertThat(managed.getCode())
                            .isEqualTo(WorkspaceUserShellService.CODE_WORKSPACE_UNAVAILABLE);
                });

        verify(broker).abandonTerminalHold(eq("session-a"), anyString(), eq("terminal-attach:term-1:process"));
        verify(broker).release("session-a", "terminal-term-1", false, null);
        verify(broker, never()).stopBackgroundProcess(anyString(), anyString(), anyString());
    }

    @ParameterizedTest
    @CsvSource({
            "409, '{\"code\":\"managed_user_shell_unavailable\"}'",
            "409, 'not-json'",
            "500, '{\"code\":\"managed_user_shell_not_started\"}'"
    })
    void ambiguousWorkerFailureKeepsHoldForBackgroundStop(int statusCode, String body) throws Exception {
        ObjectMapper json = new ObjectMapper();
        RuntimeBindingRecord binding = binding(URI.create("http://127.0.0.1:43190"));
        ToolExecutionRecord hold = terminalHold(ToolExecutionRecord.State.PREPARED);

        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        when(broker.admitTerminalHold(eq("session-a"), anyString()))
                .thenReturn(CompletableFuture.completedFuture(new TerminalHoldAdmission(hold, true)));
        when(broker.stopBackgroundProcess(eq("tenant"), eq("session-a"), eq("terminal-attach:term-1")))
                .thenReturn(CompletableFuture.completedFuture(hold));

        ManagedAgentService sessions = mock(ManagedAgentService.class);
        when(sessions.requireIdleForUserShell(eq("tenant"), eq("session-a"), anyString()))
                .thenReturn(".");

        WorkspaceTerminalRelayService terminal = mock(WorkspaceTerminalRelayService.class);
        when(terminal.admitUserShell(eq("tenant"), eq("actor"), eq("session-a"))).thenReturn(binding);

        HttpClient http = mock(HttpClient.class);
        HttpResponse<InputStream> workerResponse = errorResponse(statusCode, body);
        when(http.send(any(HttpRequest.class),
                ArgumentMatchers.<HttpResponse.BodyHandler<InputStream>>any()))
                .thenReturn(workerResponse);

        WorkspaceUserShellService service =
                new WorkspaceUserShellService(sessions, broker, terminal, json, http);

        assertThatThrownBy(() -> service.execute("tenant", "actor", "session-a", "pwd"))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException managed = (ManagedAgentException) error;
                    assertThat(managed.getStatus()).isEqualTo(409);
                    assertThat(managed.getCode())
                            .isEqualTo(WorkspaceUserShellService.CODE_OUTCOME_UNKNOWN);
                });

        verify(broker).stopBackgroundProcess("tenant", "session-a", "terminal-attach:term-1");
        verify(broker, never()).abandonTerminalHold(anyString(), anyString(), anyString());
        verify(broker, never()).release(anyString(), anyString(), eq(false), any());
    }

    @ParameterizedTest
    @ValueSource(strings = {"oversized_200", "invalid_200", "io_error", "interrupted"})
    void ambiguousPostDispatchBodyAndTransportFailuresReturnOutcomeUnknown(String failureKind) throws Exception {
        ObjectMapper json = new ObjectMapper();
        RuntimeBindingRecord binding = binding(URI.create("http://127.0.0.1:43190"));
        ToolExecutionRecord hold = terminalHold(ToolExecutionRecord.State.PREPARED);

        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        when(broker.admitTerminalHold(eq("session-a"), anyString()))
                .thenReturn(CompletableFuture.completedFuture(new TerminalHoldAdmission(hold, true)));
        when(broker.stopBackgroundProcess(eq("tenant"), eq("session-a"), eq("terminal-attach:term-1")))
                .thenReturn(CompletableFuture.completedFuture(hold));

        ManagedAgentService sessions = mock(ManagedAgentService.class);
        when(sessions.requireIdleForUserShell(eq("tenant"), eq("session-a"), anyString()))
                .thenReturn(".");

        WorkspaceTerminalRelayService terminal = mock(WorkspaceTerminalRelayService.class);
        when(terminal.admitUserShell(eq("tenant"), eq("actor"), eq("session-a"))).thenReturn(binding);

        HttpClient http = mock(HttpClient.class);
        switch (failureKind) {
            case "oversized_200" -> {
                HttpResponse<InputStream> response = rawResponse(200, new byte[LIMIT + 1]);
                when(http.send(any(HttpRequest.class),
                        ArgumentMatchers.<HttpResponse.BodyHandler<InputStream>>any()))
                        .thenReturn(response);
            }
            case "invalid_200" -> {
                HttpResponse<InputStream> response = errorResponse(200, "{\"protocolVersion\":1}");
                when(http.send(any(HttpRequest.class),
                        ArgumentMatchers.<HttpResponse.BodyHandler<InputStream>>any()))
                        .thenReturn(response);
            }
            case "io_error" -> when(http.send(any(HttpRequest.class),
                    ArgumentMatchers.<HttpResponse.BodyHandler<InputStream>>any()))
                    .thenThrow(new IOException("connection reset"));
            case "interrupted" -> when(http.send(any(HttpRequest.class),
                    ArgumentMatchers.<HttpResponse.BodyHandler<InputStream>>any()))
                    .thenThrow(new InterruptedException("interrupted"));
            default -> throw new IllegalArgumentException(failureKind);
        }

        WorkspaceUserShellService service =
                new WorkspaceUserShellService(sessions, broker, terminal, json, http);

        try {
            assertThatThrownBy(() -> service.execute("tenant", "actor", "session-a", "pwd"))
                    .isInstanceOf(ManagedAgentException.class)
                    .satisfies(error -> {
                        ManagedAgentException managed = (ManagedAgentException) error;
                        assertThat(managed.getStatus()).isEqualTo(409);
                        assertThat(managed.getCode())
                                .isEqualTo(WorkspaceUserShellService.CODE_OUTCOME_UNKNOWN);
                    });
            if ("interrupted".equals(failureKind)) {
                assertThat(Thread.currentThread().isInterrupted()).isTrue();
            }
        } finally {
            Thread.interrupted();
        }

        verify(broker).stopBackgroundProcess("tenant", "session-a", "terminal-attach:term-1");
        verify(broker, never()).abandonTerminalHold(anyString(), anyString(), anyString());
        verify(broker, never()).release(anyString(), anyString(), eq(false), any());
    }

    @Test
    void preDispatchHoldReservationAndBindingDriftReturnWorkspaceUnavailable() throws Exception {
        ObjectMapper json = new ObjectMapper();
        RuntimeBindingRecord binding = binding(URI.create("http://127.0.0.1:43190"));
        RuntimeBindingRecord drifted = binding(URI.create("http://127.0.0.1:43191"), 2);
        ToolExecutionRecord hold = terminalHold(ToolExecutionRecord.State.PREPARED);
        ToolExecutionRecord abandoned = terminalHold(ToolExecutionRecord.State.ABANDONED);

        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        when(broker.admitTerminalHold(eq("session-a"), anyString()))
                .thenReturn(CompletableFuture.completedFuture(new TerminalHoldAdmission(hold, false)))
                .thenReturn(CompletableFuture.completedFuture(new TerminalHoldAdmission(hold, true)));
        when(broker.abandonTerminalHold(eq("session-a"), anyString(), eq("terminal-attach:term-1:process")))
                .thenReturn(CompletableFuture.completedFuture(abandoned));
        when(broker.release("session-a", "terminal-term-1", false, null))
                .thenReturn(CompletableFuture.completedFuture(true));

        ManagedAgentService sessions = mock(ManagedAgentService.class);
        when(sessions.requireIdleForUserShell(eq("tenant"), eq("session-a"), anyString()))
                .thenReturn(".");

        WorkspaceTerminalRelayService terminal = mock(WorkspaceTerminalRelayService.class);
        when(terminal.admitUserShell(eq("tenant"), eq("actor"), eq("session-a")))
                .thenReturn(binding, binding, drifted);

        HttpClient http = mock(HttpClient.class);
        WorkspaceUserShellService service =
                new WorkspaceUserShellService(sessions, broker, terminal, json, http);

        assertThatThrownBy(() -> service.execute("tenant", "actor", "session-a", "pwd"))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException managed = (ManagedAgentException) error;
                    assertThat(managed.getStatus()).isEqualTo(409);
                    assertThat(managed.getCode())
                            .isEqualTo(WorkspaceUserShellService.CODE_WORKSPACE_UNAVAILABLE);
                });

        assertThatThrownBy(() -> service.execute("tenant", "actor", "session-a", "pwd"))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException managed = (ManagedAgentException) error;
                    assertThat(managed.getStatus()).isEqualTo(409);
                    assertThat(managed.getCode())
                            .isEqualTo(WorkspaceUserShellService.CODE_WORKSPACE_UNAVAILABLE);
                });

        verify(http, never()).send(any(HttpRequest.class),
                ArgumentMatchers.<HttpResponse.BodyHandler<InputStream>>any());
        verify(broker).abandonTerminalHold(eq("session-a"), anyString(), eq("terminal-attach:term-1:process"));
        verify(broker).release("session-a", "terminal-term-1", false, null);
        verify(broker, never()).stopBackgroundProcess(anyString(), anyString(), anyString());
    }

    private static ToolExecutionRecord terminalHold(ToolExecutionRecord.State state) {
        Instant abandonedAt = state == ToolExecutionRecord.State.ABANDONED ? Instant.EPOCH : null;
        String lossEvidenceId = state == ToolExecutionRecord.State.ABANDONED ? "loss-1" : null;
        return new ToolExecutionRecord("terminal-attach:term-1:process",
                "idem-1", "binding-1", 1, "session-a", "terminal-term-1", "turn-1", "tool-1",
                "digest-1",
                Map.of("sessionId", "terminal-term-1", "promptId", "turn-1",
                        "callId", "tool-1", "argsDigest", "digest-1"),
                state, null, null, 0, false, null, null, 0, 1, null,
                abandonedAt, lossEvidenceId);
    }

    @SuppressWarnings("unchecked")
    private static HttpResponse<InputStream> errorResponse(int statusCode, String body) {
        return rawResponse(statusCode, body.getBytes(StandardCharsets.UTF_8));
    }

    @SuppressWarnings("unchecked")
    private static HttpResponse<InputStream> rawResponse(int statusCode, byte[] body) {
        HttpResponse<InputStream> response = mock(HttpResponse.class);
        when(response.statusCode()).thenReturn(statusCode);
        when(response.body()).thenReturn(new ByteArrayInputStream(body));
        return response;
    }

    @SuppressWarnings("unchecked")
    private static HttpResponse<InputStream> userShellResponse(ObjectMapper json, String executionId)
            throws IOException {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("protocolVersion", 1);
        body.put("sessionId", "session-a");
        body.put("executionId", executionId);
        body.put("output", "ok");
        body.put("exitCode", 0);
        body.put("timedOut", false);
        body.put("aborted", false);
        body.put("truncated", false);
        HttpResponse<InputStream> response = mock(HttpResponse.class);
        when(response.statusCode()).thenReturn(200);
        when(response.body()).thenReturn(new ByteArrayInputStream(json.writeValueAsBytes(body)));
        return response;
    }

    private static RuntimeBindingRecord binding(URI endpoint) {
        return binding(endpoint, 1);
    }

    private static RuntimeBindingRecord binding(URI endpoint, long generation) {
        RuntimeScope scope = new RuntimeScope("tenant", "workspace", "1",
                "/workspace", "capability", "session");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope, "iso", "static", null);
        RuntimeLease lease = new RuntimeLease("runtime-1", endpoint, "token", "lease-1", 7);
        return new RuntimeBindingRecord("binding-1", request, generation,
                RuntimeBindingRecord.State.READY, lease, false, null, null, 0, 1,
                Instant.now(), Instant.now());
    }
}
