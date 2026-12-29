package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.UserShellCommandResult;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/** Runs a WebShell composer command under the existing user-terminal authority. */
public final class WorkspaceUserShellService implements AutoCloseable {
    public static final String CODE_WORKSPACE_UNAVAILABLE = "workspace_unavailable";
    public static final String CODE_OUTCOME_UNKNOWN = "user_shell_outcome_unknown";

    private static final String WORKER_PATH = "/internal/managed-runtime/v3/user-shell";
    private static final String PROCESS_SUFFIX = ":process";
    private static final String CODE_NOT_STARTED = "managed_user_shell_not_started";
    private static final String CODE_IDENTITY_CONFLICT = "managed_runtime_identity_conflict";
    private static final int MAX_WORKER_BODY_BYTES = 128 * 1024;
    private static final int MAX_ERROR_BODY_BYTES = 4096;
    private static final int MAX_PREVIEW_CHARS = 8192;
    private static final Duration BODY_READ_TIMEOUT = Duration.ofSeconds(30);
    private static final Duration SETTLE_TIMEOUT = Duration.ofSeconds(30);

    private final ManagedAgentService sessions;
    private final RuntimeBrokerOperations broker;
    private final WorkspaceTerminalRelayService terminal;
    private final ObjectMapper json;
    private final HttpClient http;
    private final boolean ownsHttpClient;
    private final ExecutorService readExecutor;
    private final boolean ownsReadExecutor;

    public WorkspaceUserShellService(ManagedAgentService sessions, RuntimeBrokerOperations broker,
            WorkspaceTerminalRelayService terminal, ObjectMapper json) {
        this(sessions, broker, terminal, json, null, null);
    }

    public WorkspaceUserShellService(ManagedAgentService sessions, RuntimeBrokerOperations broker,
            WorkspaceTerminalRelayService terminal, ObjectMapper json, HttpClient http) {
        this(sessions, broker, terminal, json, http, null);
    }

    public WorkspaceUserShellService(ManagedAgentService sessions, RuntimeBrokerOperations broker,
            WorkspaceTerminalRelayService terminal, ObjectMapper json, HttpClient http,
            ExecutorService readExecutor) {
        this.sessions = sessions;
        this.broker = broker;
        this.terminal = terminal;
        this.json = json;
        this.ownsHttpClient = http == null;
        this.http = http == null ? defaultHttpClient() : http;
        this.ownsReadExecutor = readExecutor == null;
        this.readExecutor = readExecutor == null ? defaultReadExecutor() : readExecutor;
    }

    private static HttpClient defaultHttpClient() {
        return HttpClient.newBuilder()
                // A cleartext HTTP/2 upgrade would enter the worker's WebSocket handler.
                .version(HttpClient.Version.HTTP_1_1)
                .connectTimeout(Duration.ofSeconds(5)).build();
    }

    private static ExecutorService defaultReadExecutor() {
        return Executors.newThreadPerTaskExecutor(
                Thread.ofVirtual().name("managed-user-shell-read-", 0).factory());
    }

    @Override
    public void close() {
        if (ownsHttpClient) {
            http.close();
        }
        if (ownsReadExecutor) {
            readExecutor.shutdownNow();
        }
    }

    public UserShellCommandResult execute(String tenantId, String actorId,
            String sessionId, String command) {
        RuntimeBindingRecord admitted = terminal.admitUserShell(tenantId, actorId, sessionId);
        if (command == null || command.isBlank() || command.length() > 8192 || command.indexOf(0) >= 0) {
            throw new ManagedAgentException(400, "invalid_input", "Enter one non-empty shell command.");
        }
        String executionId = "cmd-" + System.currentTimeMillis() + "-" + UUID.randomUUID();
        ToolExecutionRecord hold;
        try {
            var admission = broker.admitTerminalHold(sessionId, executionId).toCompletableFuture().join();
            hold = admission.hold();
            if (!admission.created() || !hold.getExecutionCallId().endsWith(PROCESS_SUFFIX)) {
                throw unavailable("The Session could not reserve a user shell execution.");
            }
        } catch (CompletionException error) {
            throw unavailable("The Session could not reserve a user shell execution.");
        }
        String processId = hold.getExecutionCallId();
        String invocationId = processId.substring(0, processId.length() - PROCESS_SUFFIX.length());
        boolean dispatched = false;
        boolean recorded = false;
        try {
            String cwd = sessions.requireIdleForUserShell(tenantId, sessionId, executionId);
            RuntimeBindingRecord current = terminal.admitUserShell(tenantId, actorId, sessionId);
            if (!sameBinding(admitted, current) || !hold.getBindingId().equals(current.getBindingId())
                    || hold.getRuntimeGeneration() != current.getGeneration()) {
                throw unavailable("The Session runtime changed before shell execution.");
            }
            dispatched = true;
            UserShellCommandResult result;
            try {
                result = invoke(current.getLease(), sessionId, executionId, cwd, command);
            } catch (CommandNotStartedException notStarted) {
                dispatched = false;
                throw unavailable(notStarted.getMessage());
            }
            sessions.recordUserShellCompleted(tenantId, sessionId, result);
            recorded = true;
            settle(tenantId, sessionId, executionId, hold, invocationId, dispatched, recorded);
            return result;
        } finally {
            if (!recorded) {
                settle(tenantId, sessionId, executionId, hold, invocationId, dispatched, recorded);
            }
        }
    }

    private void settle(String tenantId, String sessionId, String executionId, ToolExecutionRecord hold,
            String invocationId, boolean dispatched, boolean recorded) {
        String runtimeSessionId = hold.getRuntimeSessionId();
        try {
            var settlement = !dispatched
                    ? broker.abandonTerminalHold(sessionId, executionId, hold.getExecutionCallId())
                    : recorded ? broker.observeBackgroundProcess(sessionId, runtimeSessionId, invocationId)
                            // A lost or invalid response is not evidence of a stopped command.
                            : broker.stopBackgroundProcess(tenantId, sessionId, invocationId);
            var settledAndReleased = settlement.thenCompose(process -> process != null && process.isTerminal()
                    ? broker.release(sessionId, runtimeSessionId, false, null)
                    : CompletableFuture.completedFuture(false)).exceptionally(error -> false);
            if (recorded || !dispatched) {
                // A recorded command outcome is already durable, and an undispatched
                // hold must finish abandoning before returning so immediate retries do
                // not falsely observe a stale cmd-* hold. Release the hold best-effort
                // when the Broker observes the process terminal; an observe failure
                // leaves the hold unsettled so the next composer command is refused
                // rather than assuming the process died.
                settledAndReleased.toCompletableFuture()
                        .orTimeout(SETTLE_TIMEOUT.toMillis(), TimeUnit.MILLISECONDS)
                        .exceptionally(error -> null).join();
            }
        } catch (RuntimeException ignored) {
            // The original hold remains observable by the Broker lifecycle.
        }
    }

    private UserShellCommandResult invoke(RuntimeLease lease, String sessionId,
            String executionId, String cwd, String command) {
        try {
            HttpRequest request = HttpRequest.newBuilder(URI.create(lease.getEndpoint().toString())
                            .resolve(WORKER_PATH))
                    .timeout(Duration.ofSeconds(55))
                    .header("Authorization", "Bearer " + lease.getToken())
                    .header("Content-Type", "application/json")
                    .header("Cache-Control", "no-store")
                    .header("X-Qwen-Managed-Lease-Id", lease.getLeaseId())
                    .header("X-Qwen-Managed-Lease-Epoch", Long.toString(lease.getEpoch()))
                    .POST(HttpRequest.BodyPublishers.ofByteArray(json.writeValueAsBytes(Map.of(
                            "protocolVersion", 1, "sessionId", sessionId,
                            "executionId", executionId, "cwdRelative", cwd, "command", command))))
                    .build();
            HttpResponse<InputStream> response = http.send(request, HttpResponse.BodyHandlers.ofInputStream());
            int status = response.statusCode();
            if (status != 200) {
                if (status == 400 || status == 404) {
                    closeQuietly(response.body());
                    throw new CommandNotStartedException("The Session worker did not return a shell result.");
                }
                if (status == 409) {
                    if (isNotStartedConflict(response.body())) {
                        throw new CommandNotStartedException("The Session worker did not return a shell result.");
                    }
                    throw outcomeUnknown("The Session worker did not return a shell result.");
                }
                closeQuietly(response.body());
                throw outcomeUnknown("The Session worker did not return a shell result.");
            }
            byte[] body;
            try (InputStream bodyStream = response.body()) {
                body = readBounded(bodyStream, MAX_WORKER_BODY_BYTES, BODY_READ_TIMEOUT, readExecutor);
            }
            if (body == null) {
                throw outcomeUnknown("The Session worker did not return a shell result.");
            }
            JsonNode result = json.readTree(body);
            if (result == null || !result.path("protocolVersion").isIntegralNumber()
                    || result.path("protocolVersion").asInt() != 1
                    || !executionId.equals(result.path("executionId").asText())
                    || !result.path("output").isTextual() || result.path("output").asText().length() > MAX_PREVIEW_CHARS
                    || !result.path("exitCode").isIntegralNumber() || !result.path("exitCode").canConvertToInt()
                    || !result.path("timedOut").isBoolean() || !result.path("aborted").isBoolean()
                    || !result.path("truncated").isBoolean()) {
                throw outcomeUnknown("The Session worker returned an invalid shell result.");
            }
            return new UserShellCommandResult(sessionId, executionId, command, result.path("output").asText(),
                    result.path("exitCode").asInt(), result.path("truncated").asBoolean(),
                    result.path("timedOut").asBoolean(), result.path("aborted").asBoolean());
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw outcomeUnknown("Shell execution was interrupted; check the Session before retrying.");
        } catch (IOException transport) {
            throw outcomeUnknown("Shell execution status is unknown; check the Session before retrying.");
        }
    }

    static byte[] readBounded(InputStream in, int limit) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int total = 0;
        int read;
        while ((read = in.read(buffer)) != -1) {
            total += read;
            if (total > limit) {
                return null;
            }
            out.write(buffer, 0, read);
        }
        return out.toByteArray();
    }

    static byte[] readBounded(InputStream in, int limit, Duration deadline) throws IOException {
        ExecutorService executor = defaultReadExecutor();
        try {
            return readBounded(in, limit, deadline, executor);
        } finally {
            executor.shutdownNow();
        }
    }

    static byte[] readBounded(InputStream in, int limit, Duration deadline, ExecutorService executor)
            throws IOException {
        Future<byte[]> read = executor.submit(() -> readBounded(in, limit));
        try {
            return read.get(deadline.toMillis(), TimeUnit.MILLISECONDS);
        } catch (InterruptedException interrupted) {
            read.cancel(true);
            closeQuietly(in);
            Thread.currentThread().interrupt();
            throw new IOException("Interrupted while reading the worker response", interrupted);
        } catch (ExecutionException error) {
            Throwable cause = error.getCause();
            if (cause instanceof IOException io) {
                throw io;
            }
            throw new IOException("Failed to read the worker response", cause);
        } catch (TimeoutException timeout) {
            read.cancel(true);
            closeQuietly(in);
            throw new IOException("Timed out reading the worker response", timeout);
        }
    }

    private static void closeQuietly(InputStream stream) {
        try {
            stream.close();
        } catch (IOException ignored) {
            // The response is already unusable; nothing to reclaim.
        }
    }

    private static boolean sameBinding(RuntimeBindingRecord left, RuntimeBindingRecord right) {
        return left.getBindingId().equals(right.getBindingId()) && left.getGeneration() == right.getGeneration();
    }

    private boolean isNotStartedConflict(InputStream bodyStream) {
        if (bodyStream == null) {
            return false;
        }
        try (InputStream stream = bodyStream) {
            byte[] body = readBounded(stream, MAX_ERROR_BODY_BYTES, BODY_READ_TIMEOUT, readExecutor);
            if (body == null || body.length == 0) {
                return false;
            }
            JsonNode error = json.readTree(body);
            String code = error == null ? null : error.path("code").asText(null);
            return CODE_NOT_STARTED.equals(code) || CODE_IDENTITY_CONFLICT.equals(code);
        } catch (IOException ignored) {
            return false;
        }
    }

    private static final class CommandNotStartedException extends RuntimeException {
        private static final long serialVersionUID = 1L;

        private CommandNotStartedException(String message) {
            super(message);
        }
    }

    private static ManagedAgentException unavailable(String message) {
        return new ManagedAgentException(409, CODE_WORKSPACE_UNAVAILABLE, message);
    }

    private static ManagedAgentException outcomeUnknown(String message) {
        return new ManagedAgentException(409, CODE_OUTCOME_UNKNOWN, message);
    }
}
