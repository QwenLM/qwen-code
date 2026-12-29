package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationVerifier;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.http.RuntimeBrokerHttpControllerTestFixture;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

/**
 * Verifies the real Java Broker HTTP/1.1 + JDBC wire path for FG8c's
 * {@code broker-restart-backfill} gate (#15750 / #13986) without requiring
 * Linux cgroup v2 or MySQL: a fresh Broker instance booted against the same
 * database after the first Broker closes still backfills held Runtime Session
 * ids via {@code :active-holds}, refuses {@code :publisher} and
 * {@code :release(drain=true)} with HTTP 503
 * {@code runtime_reconciliation_required}, and leaves the unproven binding,
 * Runtime Session, and {@code :process} hold row un-released and
 * un-fabricated.
 */
class HostedBrokerRestartBackfillTest {
    private static final String TOKEN = "hosted-tools-broker-token";
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final ObjectMapper JSON = new ObjectMapper();

    @TempDir
    private Path temporary;

    @Test
    void restartedBrokerBackfillsActiveHoldAndRefusesUnprovenDrainOnHttp()
            throws Exception {
        Path workspace = Files.createDirectory(temporary.resolve("workspace"))
                .toRealPath();
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:broker-restart-backfill-"
                + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new JdbcTemplate(source);

        RuntimeScope scope = new RuntimeScope("tenant", "workspace", "1",
                workspace.toString(), DIGEST, "session");
        String harnessSessionId = "harness-" + UUID.randomUUID();
        String runtimeSessionId = "prompt-" + UUID.randomUUID();
        RuntimeLease lease = new RuntimeLease("runtime-instance-1",
                URI.create("http://127.0.0.1:41001"), "worker-token-1",
                "lease-1", 1L);

        HttpClient http = HttpClient.newBuilder()
                .version(HttpClient.Version.HTTP_1_1)
                .connectTimeout(Duration.ofSeconds(5))
                .build();

        String processCallId;
        int firstPort;
        try (RuntimeBrokerHttpControllerTestFixture first =
                startBroker(source, scope, new OwnedLeaseProvisioner(lease),
                        detachedTransport())) {
            firstPort = first.getBaseUri().getPort();
            HttpResponse<String> acquire = postJson(http, first.getBaseUri(),
                    "/tool-sessions:acquire", Map.of(
                            "protocolVersion", 1,
                            "requestId", UUID.randomUUID().toString(),
                            "harnessSessionId", harnessSessionId,
                            "runtimeSessionId", runtimeSessionId,
                            "turnKind", "bootstrap"));
            assertThat(acquire.statusCode()).as(acquire.body()).isEqualTo(200);

            String payload = "{\"toolName\":\"run_shell_command\","
                    + "\"input\":{\"command\":\"sleep 60\","
                    + "\"is_background\":true}}";
            String payloadDigest = "sha256:" + HexFormat.of().formatHex(
                    MessageDigest.getInstance("SHA-256")
                            .digest(payload.getBytes(StandardCharsets.UTF_8)));
            Map<String, Object> reference = Map.of(
                    "sessionId", runtimeSessionId,
                    "promptId", runtimeSessionId,
                    "callId", "call-1",
                    "argsDigest", DIGEST);
            Map<String, Object> prepareBody = new LinkedHashMap<>();
            prepareBody.put("protocolVersion", 1);
            prepareBody.put("requestId", UUID.randomUUID().toString());
            prepareBody.put("idempotencyKey", "key-1");
            prepareBody.put("harnessSessionId", harnessSessionId);
            prepareBody.put("runtimeSessionId", runtimeSessionId);
            prepareBody.put("turnId", runtimeSessionId);
            prepareBody.put("toolCallId", "call-1");
            prepareBody.put("requestDigest", payloadDigest);
            prepareBody.put("reference", reference);
            prepareBody.put("toolProtocol", "v3");
            prepareBody.put("publicationId", "pub-1");
            HttpResponse<String> prepared = postJson(http, first.getBaseUri(),
                    "/executions:prepare", prepareBody);
            assertThat(prepared.statusCode()).as(prepared.body())
                    .isEqualTo(200);
            String executionCallId = JSON.readTree(prepared.body())
                    .path("executionCallId").asText();
            assertThat(executionCallId).isNotBlank();

            HttpResponse<String> started = postJson(http, first.getBaseUri(),
                    "/executions/" + executionCallId + ":start", Map.of(
                            "protocolVersion", 1,
                            "requestId", UUID.randomUUID().toString(),
                            "harnessSessionId", harnessSessionId,
                            "runtimeSessionId", runtimeSessionId,
                            "payloadJson", payload,
                            "publicationId", "pub-1",
                            "publicationToken", "pub-token-1"));
            assertThat(started.statusCode()).as(started.body()).isEqualTo(200);

            processCallId = executionCallId + ":process";
            await().atMost(Duration.ofSeconds(10)).untilAsserted(() -> {
                var rows = jdbc.queryForList(
                        "SELECT execution_state FROM ma_tool_execution WHERE"
                                + " execution_call_id = ?", processCallId);
                assertThat(rows).hasSize(1);
                assertThat(rows.getFirst().get("execution_state"))
                        .isEqualTo("PREPARED");
            });

            // Confirm the live hold refuses a routine (non-drain) release.
            HttpResponse<String> routineRelease = postJson(http,
                    first.getBaseUri(),
                    "/tool-sessions/" + runtimeSessionId + ":release", Map.of(
                            "protocolVersion", 1,
                            "requestId", UUID.randomUUID().toString(),
                            "harnessSessionId", harnessSessionId,
                            "drain", false));
            assertThat(routineRelease.statusCode()).as(routineRelease.body())
                    .isEqualTo(409);
            assertThat(JSON.readTree(routineRelease.body()).path("code")
                    .asText()).isEqualTo("runtime_session_held");
        }

        // Boot a fresh Broker instance against the same database with an empty
        // in-memory registry and a provisioner that does not own the prior
        // process lease (matching durable-local-process=false after restart).
        try (RuntimeBrokerHttpControllerTestFixture restarted =
                startBroker(source, scope, new OwnedLeaseProvisioner(null),
                        detachedTransport())) {
            assertThat(restarted.getBaseUri().getPort())
                    .as("restarted Broker binds a fresh loopback port")
                    .isNotEqualTo(firstPort);

            // 1. Reloaded Harness publisher reattach cannot adopt the
            //    non-durable binding and returns 503 reconciliation required.
            HttpResponse<String> publisher = postJson(http,
                    restarted.getBaseUri(),
                    "/tool-sessions/" + runtimeSessionId + ":publisher", Map.of(
                            "protocolVersion", 1,
                            "requestId", UUID.randomUUID().toString(),
                            "harnessSessionId", harnessSessionId,
                            "runtimeSessionId", runtimeSessionId,
                            "writerGeneration", 2,
                            "publisher", Map.of(
                                    "baseUrl", "http://127.0.0.1:41999",
                                    "token", "publisher-token")));
            assertThat(publisher.statusCode()).as(publisher.body())
                    .isEqualTo(503);
            assertThat(JSON.readTree(publisher.body()).path("code").asText())
                    .isEqualTo("runtime_reconciliation_required");

            // 2. Durable #13986 backfill succeeds across the Broker restart.
            HttpResponse<String> activeHolds = postJson(http,
                    restarted.getBaseUri(), "/tool-sessions:active-holds",
                    Map.of("protocolVersion", 1,
                            "harnessSessionId", harnessSessionId));
            assertThat(activeHolds.statusCode()).as(activeHolds.body())
                    .isEqualTo(200);
            JsonNode holdsBody = JSON.readTree(activeHolds.body());
            assertThat(holdsBody.path("heldRuntimeSessionIds")).hasSize(1);
            assertThat(holdsBody.path("heldRuntimeSessionIds").get(0).asText())
                    .isEqualTo(runtimeSessionId);

            // 3. Reloaded Harness DELETE drains the backfilled Runtime Session
            //    against the restarted Broker and gets the declared-retryable
            //    503 runtime_reconciliation_required without mutating state.
            HttpResponse<String> drainRelease = postJson(http,
                    restarted.getBaseUri(),
                    "/tool-sessions/" + runtimeSessionId + ":release", Map.of(
                            "protocolVersion", 1,
                            "requestId", UUID.randomUUID().toString(),
                            "harnessSessionId", harnessSessionId,
                            "drain", true));
            assertThat(drainRelease.statusCode()).as(drainRelease.body())
                    .isEqualTo(503);
            assertThat(JSON.readTree(drainRelease.body()).path("code").asText())
                    .isEqualTo("runtime_reconciliation_required");

            // 4. JDBC ground truth: no fabricated settlement, no re-minted
            //    generation, no false release.
            Map<String, Object> process = jdbc.queryForMap(
                    "SELECT execution_state, execution_status"
                            + " FROM ma_tool_execution WHERE"
                            + " execution_call_id = ?", processCallId);
            assertThat(process.get("execution_state")).isEqualTo("PREPARED");

            var bindings = jdbc.queryForList(
                    "SELECT CAST(binding_id AS CHAR) AS binding_id,"
                            + " request_id, binding_state, runtime_generation,"
                            + " stop_evidence_json IS NOT NULL AS stopped,"
                            + " loss_evidence_json IS NOT NULL AS lost FROM"
                            + " ma_runtime_binding WHERE tenant_id = ? AND"
                            + " isolation_key = ?", "tenant",
                    harnessSessionId);
            assertThat(bindings).hasSize(1);
            var binding = bindings.getFirst();
            assertThat(binding.get("binding_state")).isEqualTo("READY");
            assertThat(((Number) binding.get("runtime_generation")).longValue())
                    .isEqualTo(1L);
            assertThat(Boolean.TRUE.equals(binding.get("stopped"))
                    || (binding.get("stopped") instanceof Number n
                            && n.intValue() != 0))
                    .isFalse();
            assertThat(Boolean.TRUE.equals(binding.get("lost"))
                    || (binding.get("lost") instanceof Number n
                            && n.intValue() != 0))
                    .isFalse();

            var slot = jdbc.queryForMap(
                    "SELECT last_generation,"
                            + " CAST(active_binding_id AS CHAR)"
                            + " AS active_binding_id FROM ma_runtime_slot"
                            + " WHERE request_id = ?",
                    binding.get("request_id"));
            assertThat(((Number) slot.get("last_generation")).longValue())
                    .isEqualTo(1L);
            assertThat(slot.get("active_binding_id"))
                    .isEqualTo(binding.get("binding_id"));

            String sessionState = jdbc.queryForObject(
                    "SELECT session_state FROM ma_runtime_session WHERE"
                            + " tenant_id = ? AND harness_session_id = ? AND"
                            + " runtime_session_id = ?", String.class, "tenant",
                    harnessSessionId, runtimeSessionId);
            assertThat(sessionState).isEqualTo("READY");
        }
    }

    private static RuntimeBrokerHttpControllerTestFixture startBroker(
            JdbcDataSource source, RuntimeScope scope,
            RuntimeProvisioner provisioner, RuntimeTransport transport)
            throws Exception {
        JdbcRuntimeBindingRepository bindings =
                new JdbcRuntimeBindingRepository(source,
                        new AesGcmSecretProtector("test", new byte[32]),
                        () -> "binding-" + UUID.randomUUID());
        JdbcRuntimeSessionRepository sessions =
                new JdbcRuntimeSessionRepository(source);
        JdbcToolExecutionRepository executions =
                new JdbcToolExecutionRepository(source);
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
                provisioner, transport, bindings, sessions, executions,
                "broker-" + UUID.randomUUID(), Duration.ofMinutes(1),
                Duration.ofMinutes(1), verifier);
        RuntimeBrokerHttpControllerTestFixture fixture =
                new RuntimeBrokerHttpControllerTestFixture(TOKEN, service);
        fixture.start();
        return fixture;
    }

    private static HttpResponse<String> postJson(HttpClient http, URI baseUri,
            String relativePath, Map<String, Object> body) throws Exception {
        byte[] payload = JSON.writeValueAsBytes(body);
        HttpRequest request = HttpRequest.newBuilder(
                baseUri.resolve(RuntimeBrokerHttpControllerTestFixture
                        .ROUTE_PREFIX + relativePath))
                .timeout(Duration.ofSeconds(15))
                .header("Authorization", "Bearer " + TOKEN)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofByteArray(payload))
                .build();
        return http.send(request,
                HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
    }

    private static RuntimeTransport detachedTransport() {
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

        return new RuntimeTransport() {
            @Override
            public CompletionStage<Void> acquire(RuntimeLease lease,
                    RuntimeSession session) {
                return CompletableFuture.completedFuture(null);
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
                return CompletableFuture.completedFuture(
                        Map.of("state", "settled", "result", detachedResult));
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
                return CompletableFuture.completedFuture(
                        Map.of("state", "settled", "result", detachedResult));
            }

            @Override
            public CompletionStage<Object> control(RuntimeLease lease,
                    RuntimeSession session, Map<String, Object> operation) {
                return CompletableFuture.completedFuture(Map.of());
            }

            @Override
            public CompletionStage<Boolean> release(RuntimeLease lease,
                    RuntimeSession session) {
                return CompletableFuture.completedFuture(true);
            }
        };
    }

    private static final class OwnedLeaseProvisioner
            implements RuntimeProvisioner {
        private final RuntimeLease ownedLease;

        private OwnedLeaseProvisioner(RuntimeLease ownedLease) {
            this.ownedLease = ownedLease;
        }

        @Override
        public CompletionStage<RuntimeLease> provision(
                RuntimeProvisionRequest request) {
            if (ownedLease == null) {
                return CompletableFuture.failedFuture(
                        new IllegalStateException(
                                "restarted Broker must not re-provision"));
            }
            return CompletableFuture.completedFuture(ownedLease);
        }

        @Override
        public boolean isUsable(RuntimeLease lease) {
            return ownedLease != null && lease != null
                    && ownedLease.getLeaseId().equals(lease.getLeaseId());
        }

        @Override
        public void close() {
        }
    }
}
