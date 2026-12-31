package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationVerifier;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.WorkerHttpAdapter;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.provisioning.local.LocalProcessRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assumptions.assumeFalse;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

/**
 * Verifies the real Java Broker -> {@code hosted-worker-status-proxy.mjs} ->
 * Worker HTTP/1.1 wire path used by FG8d's {@code cancel-status-unavailable}
 * gate (#14399) without requiring Linux cgroup v2 or MySQL.
 */
class HostedWorkerStatusProxyTest {
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final ObjectMapper JSON = new ObjectMapper();

    private static final String STUB_WORKER_SCRIPT = """
            import { Buffer } from 'node:buffer';
            import { createServer } from 'node:http';
            import process from 'node:process';

            const input = await new Promise((resolve, reject) => {
              const chunks = [];
              process.stdin.on('data', (chunk) => chunks.push(chunk));
              process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
              process.stdin.on('error', reject);
            });
            const boot = JSON.parse(input);
            let stopped = false;

            const respond = (res, status, body) => {
              const bytes = Buffer.from(JSON.stringify(body), 'utf8');
              res.writeHead(status, {
                'cache-control': 'no-store',
                'content-type': 'application/json',
                'content-length': String(bytes.length),
              });
              res.end(bytes);
            };

            const server = createServer((req, res) => {
              const chunks = [];
              req.on('data', (chunk) => chunks.push(chunk));
              req.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                const body = raw ? JSON.parse(raw) : {};
                const pathname = req.url.split('?')[0];
                if (req.method === 'POST' && pathname === '/internal/managed-runtime/v2/attest') {
                  respond(res, 200, {
                    protocolVersion: 2,
                    runtimeInstanceId: boot.runtimeInstanceId,
                    runtimeIncarnation: boot.runtimeIncarnation,
                    leaseId: boot.leaseId,
                    epoch: boot.epoch,
                    provisionRequestId: boot.provisionRequestId,
                    tenantId: boot.tenantId,
                    workspaceId: boot.workspaceId,
                    workspaceGeneration: boot.workspaceGeneration,
                    workspaceCwd: boot.workspaceCwd,
                    capabilityDigest: boot.capabilityDigest,
                    isolationClass: boot.isolationClass,
                  });
                  return;
                }
                if (req.method === 'POST' && pathname === '/internal/managed-runtime/provider/v1/control') {
                  respond(res, 200, {
                    protocolVersion: 1,
                    providerProtocol: body.providerProtocol,
                    session: body.session,
                    result: true,
                  });
                  return;
                }
                if (req.method === 'POST' && pathname === '/internal/managed-runtime/v3/shells') {
                  const op = body.operation;
                  if (op.kind === 'shell-terminate') {
                    stopped = true;
                  }
                  const view = stopped
                    ? {
                        operationId: op.targetOperationId,
                        state: 'exited',
                        unitName: 'qwen-bg-' + op.targetOperationId,
                        evidence: { exitCode: null, exitSignal: 'SIGTERM' },
                      }
                    : {
                        operationId: op.targetOperationId,
                        state: 'running',
                        unitName: 'qwen-bg-' + op.targetOperationId,
                      };
                  respond(res, 200, {
                    protocolVersion: 1,
                    runtimeSessionId: body.runtimeSessionId,
                    operation: view,
                  });
                  return;
                }
                respond(res, 404, {});
              });
            });

            server.listen(0, '127.0.0.1', () => {
              const { port } = server.address();
              process.stdout.write(JSON.stringify({
                type: 'ready',
                version: 1,
                runtimeInstanceId: boot.runtimeInstanceId,
                runtimeIncarnation: boot.runtimeIncarnation,
                leaseId: boot.leaseId,
                epoch: boot.epoch,
                url: `http://127.0.0.1:${port}`,
              }) + '\\n');
            });
            const shutdown = () => {
              server.closeAllConnections();
              server.close(() => process.exit(0));
            };
            process.on('SIGTERM', shutdown);
            process.on('SIGINT', shutdown);
            """;

    @TempDir
    private Path temporary;

    @Test
    void drainUnderWorkerStatusOutageReturnsBusyWithoutTerminateThenSettlesAfterRestore()
            throws Exception {
        assumeFalse(System.getProperty("os.name", "")
                .toLowerCase(Locale.ROOT).contains("win"));
        String node = findNode();
        assumeTrue(node != null, "node executable is required");

        Path proxyScript = Path.of("../../../integration-tests/helpers/"
                + "hosted-worker-status-proxy.mjs").toAbsolutePath()
                .normalize();
        assertThat(proxyScript)
                .as("worker status proxy script must exist")
                .isRegularFile();

        Path workspace = Files.createDirectory(temporary.resolve("workspace"))
                .toRealPath();
        Path runtimeDir = Files.createDirectory(temporary.resolve("runtime"));
        Path stubWorker = temporary.resolve("stub-worker.mjs");
        Files.writeString(stubWorker, STUB_WORKER_SCRIPT,
                StandardCharsets.UTF_8);

        Path wrapper = HostedMonitorRunFaultGatesIT.writeWorkerProxyWrapper(
                temporary, node, proxyScript);

        HttpClient client = HttpClient.newBuilder()
                .version(HttpClient.Version.HTTP_1_1)
                .followRedirects(HttpClient.Redirect.NEVER)
                .connectTimeout(Duration.ofSeconds(5))
                .build();
        // Bound per-request HTTP timeout to 1.5 s so the real timeout path
        // through HttpRuntimeTransport.post executes without waiting 30 s.
        WorkerHttpAdapter baseAdapter = WorkerHttpAdapter.fromHttpClient(client);
        WorkerHttpAdapter boundedAdapter = (request, responseLimit, phases) -> {
            HttpRequest.Builder copy = HttpRequest.newBuilder(request.uri())
                    .timeout(Duration.ofMillis(1500))
                    .method(request.method(), request.bodyPublisher()
                            .orElse(HttpRequest.BodyPublishers.noBody()));
            request.headers().map().forEach((header, values) ->
                    values.forEach(value -> copy.header(header, value)));
            return baseAdapter.sendAsync(copy.build(), responseLimit, phases);
        };
        HttpRuntimeTransport httpTransport = new HttpRuntimeTransport(
                boundedAdapter);

        try (LocalProcessRuntimeProvisioner provisioner =
                new LocalProcessRuntimeProvisioner(
                        List.of(wrapper.toString(), stubWorker.toString()),
                        runtimeDir, httpTransport)
                        .withDefaultNodeHeapLimit(true)) {
            JdbcDataSource source = new JdbcDataSource();
            source.setURL("jdbc:h2:mem:worker-proxy-" + UUID.randomUUID()
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
            ManagedSchema.initialize(source);

            RuntimeScope scope = new RuntimeScope("tenant", "workspace", "1",
                    workspace.toString(), DIGEST, "workspace");
            JdbcRuntimeBindingRepository bindings =
                    new JdbcRuntimeBindingRepository(source,
                            new AesGcmSecretProtector("test", new byte[32]),
                            () -> "binding-1");
            JdbcRuntimeSessionRepository sessions =
                    new JdbcRuntimeSessionRepository(source);
            JdbcToolExecutionRepository executions =
                    new JdbcToolExecutionRepository(source);

            Map<String, Object> detachedCapture = new LinkedHashMap<>();
            detachedCapture.put("captureStatus", "detached");
            detachedCapture.put("captureReason", null);
            detachedCapture.put("manifest", null);
            detachedCapture.put("previewTruncated", false);
            detachedCapture.put("deliveryStatus", "pending");
            Map<String, Object> detachedResult = new LinkedHashMap<>();
            detachedResult.put("executionStatus", "success");
            detachedResult.put("responseParts",
                    List.of(Map.of("text", "started")));
            detachedResult.put("capture", detachedCapture);

            RuntimeTransport hybridTransport = new DelegatingDetachedTransport(
                    httpTransport, detachedResult);
            RuntimePublicationVerifier verifier = (execution, pubId, token) ->
                    new RuntimePublicationGrant(pubId, token,
                            "https://publisher.test",
                            Map.of("sessionKey",
                                    Map.of("tenantId", "tenant",
                                            "sessionId", "managed"),
                                    "turnId", "prompt",
                                    "executionCallId",
                                    execution.getExecutionCallId(),
                                    "bindingGeneration", "1"));

            RuntimeBrokerService service = new RuntimeBrokerService(
                    harnessId -> CompletableFuture.completedFuture(scope),
                    provisioner, hybridTransport, bindings, sessions,
                    executions, "broker", Duration.ofMinutes(1),
                    Duration.ofMinutes(1), verifier);
            try {
                service.acquire("harness", "runtime", "bootstrap")
                        .toCompletableFuture().get(30, TimeUnit.SECONDS);

                String payload = "{\"toolName\":\"run_shell_command\","
                        + "\"input\":{\"command\":\"sleep 60\","
                        + "\"is_background\":true}}";
                String digest = "sha256:" + HexFormat.of().formatHex(
                        MessageDigest.getInstance("SHA-256")
                                .digest(payload.getBytes(
                                        StandardCharsets.UTF_8)));
                Map<String, Object> reference = Map.of(
                        "sessionId", "runtime",
                        "promptId", "prompt",
                        "callId", "call",
                        "argsDigest", DIGEST);
                ToolExecutionRecord prepared = service.prepareExecution(
                        "harness", "runtime", "key", reference, digest, "pub-1")
                        .toCompletableFuture().get(10, TimeUnit.SECONDS);
                service.startExecution("harness", "runtime",
                        prepared.getExecutionCallId(), payload, "pub-1",
                        "token")
                        .toCompletableFuture().get(10, TimeUnit.SECONDS);

                String processId = prepared.getExecutionCallId() + ":process";
                await().atMost(Duration.ofSeconds(10)).untilAsserted(() -> {
                    ToolExecutionRecord row =
                            executions.findByExecutionCallId(processId);
                    assertThat(row).isNotNull();
                    assertThat(row.getState())
                            .isEqualTo(ToolExecutionRecord.State.PREPARED);
                });

                Path holdFile = workspace.resolve(
                        "fg8-worker-hold-shell-status");
                Path logFile = workspace.resolve(
                        "fg8-worker-shell-log.jsonl");
                Files.writeString(holdFile, "hold\n", StandardCharsets.UTF_8);

                ExecutionException outageError = assertThrows(
                        ExecutionException.class,
                        () -> service.release("harness", "runtime", true)
                                .toCompletableFuture()
                                .get(15, TimeUnit.SECONDS));
                assertThat(outageError.getCause())
                        .isInstanceOf(RuntimeBrokerException.class);
                RuntimeBrokerException busy =
                        (RuntimeBrokerException) outageError.getCause();
                assertThat(busy.getStatusCode()).isEqualTo(409);
                assertThat(busy.getCode()).isEqualTo("runtime_session_busy");

                assertThat(executions.findByExecutionCallId(processId)
                        .getState())
                        .isEqualTo(ToolExecutionRecord.State.PREPARED);
                List<String> outageActions = readLogActions(logFile);
                assertThat(outageActions).contains("shell-status:parked");
                assertThat(outageActions)
                        .noneMatch(entry -> entry.startsWith("shell-terminate:"));

                Files.deleteIfExists(holdFile);

                Boolean released = service.release("harness", "runtime", true)
                        .toCompletableFuture().get(15, TimeUnit.SECONDS);
                assertThat(released).isTrue();
                assertThat(executions.findByExecutionCallId(processId)
                        .getState())
                        .isEqualTo(ToolExecutionRecord.State.SETTLED);
                List<String> finalActions = readLogActions(logFile);
                assertThat(finalActions).contains(
                        "shell-status:parked",
                        "shell-status:forwarded",
                        "shell-terminate:forwarded");
            } finally {
                service.close();
            }
        }
    }

    private static List<String> readLogActions(Path logFile) throws Exception {
        assertThat(logFile).isRegularFile();
        return Files.readAllLines(logFile, StandardCharsets.UTF_8).stream()
                .filter(line -> !line.isBlank())
                .map(line -> {
                    try {
                        JsonNode node = JSON.readTree(line);
                        return node.path("kind").asText() + ":"
                                + node.path("action").asText();
                    } catch (Exception error) {
                        throw new RuntimeException(error);
                    }
                })
                .toList();
    }

    private static String findNode() {
        String configured = System.getProperty("node.executable");
        if (configured != null && !configured.isBlank()) {
            return configured;
        }
        try {
            Process which = new ProcessBuilder("which", "node").start();
            if (which.waitFor(5, TimeUnit.SECONDS) && which.exitValue() == 0) {
                String path = new String(which.getInputStream().readAllBytes(),
                        StandardCharsets.UTF_8).trim();
                return path.isEmpty() ? null : path;
            }
        } catch (Exception ignored) {
            return null;
        }
        return null;
    }

    private static final class DelegatingDetachedTransport
            implements RuntimeTransport {
        private final HttpRuntimeTransport delegate;
        private final Map<String, Object> detachedResult;

        private DelegatingDetachedTransport(HttpRuntimeTransport delegate,
                Map<String, Object> detachedResult) {
            this.delegate = delegate;
            this.detachedResult = detachedResult;
        }

        @Override
        public CompletionStage<Void> acquire(RuntimeLease lease,
                RuntimeSession session) {
            return delegate.acquire(lease, session);
        }

        @Override
        public CompletionStage<Void> installPublication(RuntimeLease lease,
                RuntimeSession session, RuntimePublicationGrant grant) {
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<Map<String, Object>> execute(
                RuntimeLease lease, RuntimeSession session,
                Map<String, Object> request) {
            return delegate.execute(lease, session, request);
        }

        @Override
        public CompletionStage<Map<String, Object>> executeV3(
                RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference, Map<String, Object> payload,
                Map<String, Object> capture) {
            return CompletableFuture.completedFuture(
                    Map.of("state", "prepared"));
        }

        @Override
        public CompletionStage<Map<String, Object>> statusV3(
                RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference, long afterSequence) {
            return CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", detachedResult));
        }

        @Override
        public CompletionStage<Map<String, Object>> status(
                RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference, long afterSequence) {
            return CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", detachedResult));
        }

        @Override
        public CompletionStage<Map<String, Object>> cancel(
                RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference) {
            return delegate.cancel(lease, session, reference);
        }

        @Override
        public CompletionStage<Object> control(
                RuntimeLease lease, RuntimeSession session,
                Map<String, Object> operation) {
            return delegate.control(lease, session, operation);
        }

        @Override
        public CompletionStage<Boolean> release(RuntimeLease lease,
                RuntimeSession session) {
            return delegate.release(lease, session);
        }
    }
}
