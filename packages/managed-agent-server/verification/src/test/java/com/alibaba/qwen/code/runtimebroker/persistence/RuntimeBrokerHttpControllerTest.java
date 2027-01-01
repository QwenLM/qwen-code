package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.fastjson2.JSON;
import com.alibaba.qwen.code.runtimebroker.DelegatingBindingRepository;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationVerifier;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.http.RuntimeBrokerHttpControllerTestFixture;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.provisioning.staticruntime.StaticRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.security.ProtectedSecret;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalShellPublication;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;
import java.lang.reflect.Proxy;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.Instant;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

public class RuntimeBrokerHttpControllerTest {
    @Test
    void capabilityReadsResolveAdmissionWithoutAllocatingOrAcquiringARuntime() throws Exception {
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace");
        var admissions = new AtomicInteger();
        HarnessSessionResolver resolver = new HarnessSessionResolver() {
            @Override public CompletionStage<RuntimeScope> resolve(String id) {
                throw new AssertionError("Capabilities must use the admission resolver");
            }

            @Override public CompletionStage<RuntimeScope> resolveAdmission(String id) {
                return admissions.incrementAndGet() == 1 ? CompletableFuture.completedFuture(scope)
                        : CompletableFuture.failedFuture(new RuntimeBrokerException(
                                409, "runtime_admission_closed", "Session is closed", false));
            }
        };
        try (Fixture fixture = new Fixture(false, resolver, scope)) {
            var body = new HashMap<String, Object>(Map.of(
                    "protocolVersion", 1, "requestId", "capabilities", "harnessSessionId", "harness"));
            var response = fixture.post("/runtimes:capabilities", body);
            assertEquals(200, response.statusCode(), response.body());
            var actual = JSON.parseObject(response.body());
            assertEquals(Set.of("protocolVersion", "harnessSessionId", "scope", "grepSupported"), actual.keySet());
            assertFalse(actual.getBooleanValue("grepSupported"));
            assertEquals(WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST,
                    actual.getJSONObject("scope").getString("capabilityDigest"));
            assertEquals("workspace", actual.getJSONObject("scope").getString("isolationClass"));
            assertNull(fixture.bindings.findActive(new RuntimeProvisionRequest(scope, null, "static")));
            assertEquals(0, fixture.transport.acquisitions.get());
            assertEquals(0, fixture.transport.executions.get());
            body.put("runtimeSessionId", "untrusted");
            assertEquals(400, fixture.post("/runtimes:capabilities", body).statusCode());
            assertEquals(1, admissions.get());
            body.remove("runtimeSessionId");
            assertEquals(409, fixture.post("/runtimes:capabilities", body).statusCode());
            assertEquals(2, admissions.get());
            assertNull(fixture.bindings.findActive(new RuntimeProvisionRequest(scope, null, "static")));
        }
    }

    @Test
    void capabilityReadsAnswerTheWorkingDirectoryAndItsProjectDirectory() throws Exception {
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace");
        HarnessSessionResolver resolver = new HarnessSessionResolver() {
            @Override public CompletionStage<RuntimeScope> resolve(String id) {
                throw new AssertionError("Capabilities must use the admission resolver");
            }

            @Override public CompletionStage<Capabilities> resolveCapabilities(String id, RuntimeLifecycleAuthority authority) {
                return CompletableFuture.completedFuture(new Capabilities(scope,
                        new WorkspaceContext(".qwen-managed-worktrees/id/queries", "3", "queries"), true));
            }
        };
        try (Fixture fixture = new Fixture(false, resolver, scope)) {
            var response = fixture.post("/runtimes:capabilities", Map.of(
                    "protocolVersion", 1, "requestId", "capabilities", "harnessSessionId", "harness"));
            assertEquals(200, response.statusCode(), response.body());
            var actual = JSON.parseObject(response.body());
            assertEquals(Map.of("cwdRelative", ".qwen-managed-worktrees/id/queries", "contextRevision", "3",
                    "projectRelative", "queries"), actual.getJSONObject("workspaceContext"));
            assertTrue(actual.getBooleanValue("grepSupported"));
            assertEquals(0, fixture.transport.acquisitions.get());
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    @Test
    void mcpInventoryReadsTheSelectedBindingWithoutAcquiringOrReplacingAnOwner() throws Exception {
        // Session isolation is the scope whose Harness admission JDBC fences on
        // drain, so the inventory refusal after requestHarnessDrain is exercised.
        var sessionScope = new RuntimeScope("tenant", "workspace", "generation",
                "/workspace", "capability", "session");
        try (Fixture fixture = new Fixture(false, null, sessionScope)) {
            String path = "/harness-sessions/harness/mcp-definitions";
            var body = new HashMap<String, Object>(Map.of("protocolVersion", 1, "requestId", "inventory", "harnessSessionId", "harness"));
            var first = fixture.post(path, body);
            assertEquals(200, first.statusCode(), first.body());
            assertEquals(0, fixture.transport.acquisitions.get());
            assertEquals(0, fixture.transport.executions.get());
            assertEquals("docs", JSON.parseObject(first.body()).getJSONArray("servers").getJSONObject(0).getString("serverId"));
            assertEquals("no-store", first.headers().firstValue("Cache-Control").orElse(null));
            var owner = fixture.service.acquire("harness", "original-mcp", "bootstrap").toCompletableFuture().join();
            body.put("runtimeSessionId", "original-mcp");
            assertEquals(200, fixture.post(path, body).statusCode());
            assertEquals(owner.getBindingId(), fixture.transport.inventoryBinding.get());
            assertEquals(1, fixture.transport.acquisitions.get());
            body.put("runtimeSessionId", "missing-owner");
            assertEquals(409, fixture.post(path, body).statusCode());
            fixture.service.requestHarnessDrain("tenant", "harness");
            body.put("runtimeSessionId", "original-mcp");
            assertEquals(409, fixture.post(path, body).statusCode());
            assertEquals(1, fixture.transport.acquisitions.get());
        }
    }

    @Test
    void warmAndAcquireExposeTheOriginalScopeIsolationClass() throws Exception {
        for (String capability : List.of("capability", WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST)) {
            // The Workspace arm's admission pins a numeric Workspace generation,
            // so the scope carries one; the isolation class under test is unchanged.
            var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace", capability,
                    WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST.equals(capability) ? "workspace" : "session");
            try (Fixture fixture = new Fixture(false, null, scope)) {
                HttpResponse<String> warmed = fixture.post("/runtimes:warm", Map.of(
                        "protocolVersion", 1, "requestId", "warm", "harnessSessionId", "harness"));
                HttpResponse<String> acquired = fixture.post("/tool-sessions:acquire", Map.of(
                        "protocolVersion", 1, "requestId", "acquire", "harnessSessionId", "harness",
                        "runtimeSessionId", "runtime", "turnKind", "bootstrap"));
                for (var response : List.of(warmed, acquired)) {
                    assertEquals(200, response.statusCode(), response.body());
                    var body = JSON.parseObject(response.body());
                    assertEquals("static", body.getJSONObject("runtime").getString("provisionerKind"));
                    var actual = body.getJSONObject("scope");
                    assertEquals(scope.getTenantId(), actual.getString("tenantId"));
                    assertEquals(scope.getWorkspaceId(), actual.getString("workspaceId"));
                    assertEquals(scope.getWorkspaceGeneration(), actual.getString("workspaceGeneration"));
                    assertEquals(capability, actual.getString("capabilityDigest"));
                    assertEquals(scope.getIsolationClass(), actual.getString("isolationClass"), response.body());
                }
            }
        }
    }

    @Test
    void externalFileHistoryReachesTheOriginalRuntimeAcrossBrokerReplicas() throws Exception {
        var source = new org.h2.jdbcx.JdbcDataSource();
        source.setURL("jdbc:h2:mem:broker-file-history-" + java.util.UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        verifyExternalFileHistoryAcrossBrokerReplicas(source);
    }

    @Test
    void externalDeveloperRuntimeReachesTheOriginalRuntimeAcrossBrokerReplicas() throws Exception {
        var source = new org.h2.jdbcx.JdbcDataSource();
        source.setURL("jdbc:h2:mem:broker-developer-replica-" + java.util.UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        verifyExternalWorkspaceAcrossBrokerReplicas(source, new RuntimeScope("tenant", "workspace", "1", "/workspace",
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace"));
    }

    @Test
    void externalDeveloperToolV3AcknowledgeAdoptsAcrossBrokerReplicas() throws Exception {
        var source = new org.h2.jdbcx.JdbcDataSource();
        source.setURL("jdbc:h2:mem:broker-developer-ack-" + java.util.UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace");
        var placements = new AtomicInteger();
        try (Fixture original = new Fixture(source, scope,
                externalTestProvisioner(RuntimeProviderKinds.EXTERNAL_WORKSPACE, placements), "original");
                Fixture acknowledger = new Fixture(source, scope,
                        externalTestProvisioner(RuntimeProviderKinds.EXTERNAL_WORKSPACE, placements),
                        "acknowledger")) {
            HttpResponse<String> acquired = original.post("/tool-sessions:acquire", Map.of(
                    "protocolVersion", 1, "requestId", "acquire", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "turnKind", "bootstrap"));
            assertEquals(200, acquired.statusCode(), acquired.body());
            String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"echo hi\"}}";
            String hex = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            ToolExecutionRecord prepared = original.service.prepareExecution("harness", "runtime", "v3-ack",
                    Map.of("sessionId", "runtime", "promptId", "turn", "callId", "call-v3",
                            "argsDigest", "sha256:" + hex, "runtimeProtocol", 3, "inputDigest", hex))
                    .toCompletableFuture().join();
            original.transport.fail = false;
            HttpResponse<String> started = original.post("/executions/" + prepared.getExecutionCallId() + ":start", Map.of(
                    "protocolVersion", 1, "requestId", "start", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "payloadJson", payload));
            assertEquals(200, started.statusCode(), started.body());
            acknowledger.transport.runtimeStatus = Map.of("state", "settled");
            HttpResponse<String> acknowledged = acknowledger.post("/executions/" + prepared.getExecutionCallId() + ":acknowledge", Map.of(
                    "protocolVersion", 1, "requestId", "ack", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "receipt", Map.of("executionCallId", prepared.getExecutionCallId())));
            assertEquals(200, acknowledged.statusCode(), acknowledged.body());
            assertTrue(JSON.parseObject(acknowledged.body()).getBooleanValue("acknowledged"));
            assertEquals(0, acknowledger.transport.acquisitions.get());
        }
    }

    @Test
    void externalShellCapabilityDigestStaysLocalOnlyAcrossBrokerReplicas() throws Exception {
        var source = new org.h2.jdbcx.JdbcDataSource();
        source.setURL("jdbc:h2:mem:broker-ext-shell-closed-" + java.util.UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "workspace");
        var placements = new AtomicInteger();
        try (Fixture original = new Fixture(source, scope,
                externalTestProvisioner(RuntimeProviderKinds.EXTERNAL_WORKSPACE, placements), "original");
                Fixture cold = new Fixture(source, scope,
                        externalTestProvisioner(RuntimeProviderKinds.EXTERNAL_WORKSPACE, placements), "cold")) {
            HttpResponse<String> acquired = original.post("/tool-sessions:acquire", Map.of(
                    "protocolVersion", 1, "requestId", "acquire", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "turnKind", "bootstrap"));
            assertEquals(200, acquired.statusCode(), acquired.body());
            HttpResponse<String> rejected = cold.post("/tool-sessions/runtime/control", Map.of(
                    "protocolVersion", 1, "requestId", "bind", "harnessSessionId", "harness",
                    "operation", Map.of("kind", "raw-file-history", "action", "bind",
                            "state", Map.of("ownerSessionId", "harness", "snapshots", List.of(), "files", Map.of()))));
            assertEquals(404, rejected.statusCode(), rejected.body());
            assertEquals("runtime_session_not_found", JSON.parseObject(rejected.body()).getString("code"));
            assertEquals(0, cold.transport.controls.get());
        }
    }

    @Test
    void externalShellSessionIsolatedRuntimeAdoptsAcrossBrokerReplicas() throws Exception {
        var source = new org.h2.jdbcx.JdbcDataSource();
        source.setURL("jdbc:h2:mem:broker-external-shell-replica-" + java.util.UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session");
        var placements = new AtomicInteger();
        Supplier<RuntimeProvisioner> provisioners = () -> externalTestProvisioner(
                RuntimeProviderKinds.EXTERNAL_WORKSPACE, placements);
        AtomicReference<Map<String, Object>> publicationReceipt = new AtomicReference<>();
        RuntimePublicationVerifier verifier = externalPublicationVerifier(publicationReceipt);
        try (Fixture original = new Fixture(source, scope, provisioners.get(), "original", verifier);
                Fixture worker = new Fixture(source, scope, provisioners.get(), "worker", verifier);
                Fixture acknowledger = new Fixture(source, scope, provisioners.get(), "acknowledger", verifier);
                Fixture publisher = new Fixture(source, scope, provisioners.get(), "publisher", verifier);
                Fixture releaser = new Fixture(source, scope, provisioners.get(), "releaser", verifier)) {
            HttpResponse<String> acquired = original.post("/tool-sessions:acquire", Map.of(
                    "protocolVersion", 1, "requestId", "acquire", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "turnKind", "bootstrap"));
            assertEquals(200, acquired.statusCode(), acquired.body());
            String bindingId = JSON.parseObject(acquired.body()).getJSONObject("runtime").getString("bindingId");
            RuntimeBindingRecord binding = original.bindings.findById(bindingId);
            assertTrue(WorkspaceExecutionProfile.isExternalShellRequest(binding.getRequest()));

            String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"echo hi\"}}";
            String hex = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            HttpResponse<String> prepared = worker.post("/executions:prepare", Map.ofEntries(
                    Map.entry("protocolVersion", 1), Map.entry("requestId", "prep-shell"),
                    Map.entry("idempotencyKey", "shell-v3"), Map.entry("harnessSessionId", "harness"),
                    Map.entry("runtimeSessionId", "runtime"), Map.entry("turnId", "turn"),
                    Map.entry("toolCallId", "call-shell"), Map.entry("requestDigest", "sha256:" + hex),
                    Map.entry("toolProtocol", "v3"), Map.entry("publicationId", "pub-1"),
                    Map.entry("reference", Map.of("sessionId", "runtime", "promptId", "turn",
                            "callId", "call-shell", "argsDigest", "sha256:" + hex))));
            assertEquals(200, prepared.statusCode(), prepared.body());
            String execId = JSON.parseObject(prepared.body()).getString("executionCallId");
            worker.transport.v3ExecuteResponse = Map.of("state", "settled",
                    "result", Map.of("executionStatus", "success", "responseParts", List.of(),
                            "capture", Map.of("captureStatus", "complete")));
            HttpResponse<String> started = worker.post("/executions/" + execId + ":start", Map.of(
                    "protocolVersion", 1, "requestId", "start", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "payloadJson", payload,
                    "publicationId", "pub-1", "publicationToken", "token"));
            assertEquals(200, started.statusCode(), started.body());
            assertEquals("settled", JSON.parseObject(started.body()).getJSONObject("status").getString("state"));
            assertEquals(1, worker.transport.v3Executions.get());

            Map<String, Object> receipt = Map.of("executionCallId", execId,
                    "manifest", Map.of("resourceId", "res-1", "kind", "tool_output_manifest",
                            "digest", "c".repeat(64), "schemaVersion", 1, "byteLength", 128),
                    "deliveryStatus", "delivered", "historyRevision", 1);
            publicationReceipt.set(receipt);
            HttpResponse<String> acknowledged = acknowledger.post("/executions/" + execId + ":acknowledge", Map.of(
                    "protocolVersion", 1, "requestId", "ack", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "receipt", receipt));
            assertEquals(200, acknowledged.statusCode(), acknowledged.body());
            assertTrue(JSON.parseObject(acknowledged.body()).getBooleanValue("acknowledged"));

            HttpResponse<String> installed = publisher.post("/tool-sessions/runtime:publisher", Map.of(
                    "protocolVersion", 1, "requestId", "pub", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime",
                    "publisher", Map.of("url", "http://127.0.0.1:1234/internal/hosted-shell-publisher/v1",
                            "token", "a".repeat(43))));
            assertEquals(200, installed.statusCode(), installed.body());
            assertTrue(JSON.parseObject(installed.body()).getBooleanValue("installed"));
            assertEquals(1, publisher.transport.publishers.get());

            HttpResponse<String> released = releaser.post("/tool-sessions/runtime:release", Map.of(
                    "protocolVersion", 1, "requestId", "release", "harnessSessionId", "harness"));
            assertEquals(200, released.statusCode(), released.body());
            assertTrue(JSON.parseObject(released.body()).getBooleanValue("released"));
            assertEquals(1, releaser.transport.releases.get());
            assertEquals(1, placements.get());
            for (var replica : List.of(worker, acknowledger, publisher, releaser)) {
                assertEquals(0, replica.transport.acquisitions.get());
            }
        }
    }

    @Test
    void externalDeveloperDeferredStartCancelRetryAndPublicationAckAdoptAcrossBrokerReplicas() throws Exception {
        var source = new org.h2.jdbcx.JdbcDataSource();
        source.setURL("jdbc:h2:mem:broker-developer-routes-" + java.util.UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace");
        String runtimeId = "11111111-1111-4111-8111-111111111111";
        var placements = new AtomicInteger();
        Supplier<RuntimeProvisioner> provisioners = () -> externalTestProvisioner(
                RuntimeProviderKinds.EXTERNAL_WORKSPACE, placements);
        AtomicReference<Map<String, Object>> publicationReceipt = new AtomicReference<>();
        RuntimePublicationVerifier verifier = externalPublicationVerifier(publicationReceipt);
        try (Fixture original = new Fixture(source, scope, provisioners.get(), "original", verifier);
                Fixture deferredStarter = new Fixture(source, scope, provisioners.get(), "deferred-starter", verifier);
                Fixture canceller = new Fixture(source, scope, provisioners.get(), "canceller", verifier);
                Fixture pubAcker = new Fixture(source, scope, provisioners.get(), "pub-acker", verifier)) {
            HttpResponse<String> acquired = original.post("/tool-sessions:acquire", Map.of(
                    "protocolVersion", 1, "requestId", "acquire", "harnessSessionId", "harness",
                    "runtimeSessionId", runtimeId, "turnKind", "bootstrap"));
            assertEquals(200, acquired.statusCode(), acquired.body());

            // 1. Deferred startExecution without payloadJson on a cold replica.
            String argsHex = "b".repeat(64);
            Map<String, Object> providerRef = Map.of(
                    "sessionId", runtimeId, "promptId", "turn", "callId", "call-deferred",
                    "capabilityDigest", "a".repeat(64), "policyRevision", "policy",
                    "invocationId", "inv-start", "argsDigest", argsHex);
            HttpResponse<String> preparedStart = original.post("/executions:prepare", Map.of(
                    "protocolVersion", 1, "requestId", "prep-start", "idempotencyKey", "deferred-start",
                    "harnessSessionId", "harness", "runtimeSessionId", runtimeId,
                    "turnId", "turn", "toolCallId", "call-deferred",
                    "requestDigest", argsHex, "reference", providerRef));
            assertEquals(200, preparedStart.statusCode(), preparedStart.body());
            String deferredId = JSON.parseObject(preparedStart.body()).getString("executionCallId");
            deferredStarter.transport.fail = false;
            HttpResponse<String> started = deferredStarter.post("/executions/" + deferredId + ":start", Map.of(
                    "protocolVersion", 1, "requestId", "start-deferred",
                    "harnessSessionId", "harness", "runtimeSessionId", runtimeId));
            assertEquals(200, started.statusCode(), started.body());
            assertEquals("settled", JSON.parseObject(started.body()).getJSONObject("status").getString("state"));
            assertEquals(1, deferredStarter.transport.executions.get());

            // 2. Prepared provider cancellation retry on a cold replica after worker ack failure.
            Map<String, Object> cancelRef = Map.of(
                    "sessionId", runtimeId, "promptId", "turn", "callId", "call-cancel",
                    "capabilityDigest", "a".repeat(64), "policyRevision", "policy",
                    "invocationId", "inv-cancel", "argsDigest", argsHex);
            HttpResponse<String> preparedCancel = original.post("/executions:prepare", Map.of(
                    "protocolVersion", 1, "requestId", "prep-cancel", "idempotencyKey", "deferred-cancel",
                    "harnessSessionId", "harness", "runtimeSessionId", runtimeId,
                    "turnId", "turn", "toolCallId", "call-cancel",
                    "requestDigest", argsHex, "reference", cancelRef));
            assertEquals(200, preparedCancel.statusCode(), preparedCancel.body());
            String cancelId = JSON.parseObject(preparedCancel.body()).getString("executionCallId");
            original.transport.failCancel = true;
            HttpResponse<String> failedCancel = original.post("/executions/" + cancelId + ":cancel", Map.of(
                    "protocolVersion", 1, "requestId", "cancel-1",
                    "harnessSessionId", "harness", "runtimeSessionId", runtimeId));
            assertEquals(503, failedCancel.statusCode(), failedCancel.body());
            canceller.transport.runtimeStatus = Map.of("state", "settled",
                    "result", Map.of("executionStatus", "cancelled"));
            HttpResponse<String> retriedCancel = canceller.post("/executions/" + cancelId + ":cancel", Map.of(
                    "protocolVersion", 1, "requestId", "cancel-2",
                    "harnessSessionId", "harness", "runtimeSessionId", runtimeId));
            assertEquals(200, retriedCancel.statusCode(), retriedCancel.body());
            assertEquals(1, canceller.transport.cancellations.get());

            // 3. Publication v3 acknowledgeExecution on a cold replica.
            String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"echo pub\"}}";
            String payloadHex = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            HttpResponse<String> preparedPub = original.post("/executions:prepare", Map.ofEntries(
                    Map.entry("protocolVersion", 1), Map.entry("requestId", "prep-pub"),
                    Map.entry("idempotencyKey", "pub-v3"), Map.entry("harnessSessionId", "harness"),
                    Map.entry("runtimeSessionId", runtimeId), Map.entry("turnId", "turn"),
                    Map.entry("toolCallId", "call-pub"), Map.entry("requestDigest", "sha256:" + payloadHex),
                    Map.entry("toolProtocol", "v3"), Map.entry("publicationId", "pub-1"),
                    Map.entry("reference", Map.of("sessionId", runtimeId, "promptId", "turn",
                            "callId", "call-pub", "argsDigest", "sha256:" + payloadHex))));
            assertEquals(200, preparedPub.statusCode(), preparedPub.body());
            String pubExecId = JSON.parseObject(preparedPub.body()).getString("executionCallId");
            HttpResponse<String> startedPub = original.post("/executions/" + pubExecId + ":start", Map.of(
                    "protocolVersion", 1, "requestId", "start-pub", "harnessSessionId", "harness",
                    "runtimeSessionId", runtimeId, "payloadJson", payload,
                    "publicationId", "pub-1", "publicationToken", "token"));
            assertEquals(200, startedPub.statusCode(), startedPub.body());
            HttpResponse<String> settledPub = original.client.send(HttpRequest.newBuilder(original.uri(
                    "/executions/" + pubExecId + "?requestId=read-pub&harnessSessionId=harness"
                            + "&runtimeSessionId=" + runtimeId))
                    .header("Authorization", "Bearer secret").GET().build(), HttpResponse.BodyHandlers.ofString());
            assertEquals(200, settledPub.statusCode(), settledPub.body());
            assertEquals("settled", JSON.parseObject(settledPub.body()).getJSONObject("status").getString("state"));

            Map<String, Object> receipt = Map.of("executionCallId", pubExecId,
                    "manifest", Map.of("resourceId", "res-2", "kind", "tool_output_manifest",
                            "digest", "d".repeat(64), "schemaVersion", 1, "byteLength", 128),
                    "deliveryStatus", "delivered", "historyRevision", 1);
            publicationReceipt.set(receipt);
            pubAcker.transport.runtimeStatus = Map.of("state", "settled");
            HttpResponse<String> ackedPub = pubAcker.post("/executions/" + pubExecId + ":acknowledge", Map.of(
                    "protocolVersion", 1, "requestId", "ack-pub", "harnessSessionId", "harness",
                    "runtimeSessionId", runtimeId, "receipt", receipt));
            assertEquals(200, ackedPub.statusCode(), ackedPub.body());
            assertTrue(JSON.parseObject(ackedPub.body()).getBooleanValue("acknowledged"));
            // External developer placement uses the broker-pull lane, so cold-replica
            // acknowledgement verifies the saved receipt without calling worker acknowledgeV3.
            assertEquals(0, pubAcker.transport.v3Acknowledgements.get());

            // 4. Local Tool v3 acknowledgeExecution on a cold replica.
            ToolExecutionRecord preparedLocalV3 = original.service.prepareExecution("harness", runtimeId, "local-v3",
                    Map.of("sessionId", runtimeId, "promptId", "turn", "callId", "call-local-v3",
                            "argsDigest", "sha256:" + payloadHex, "runtimeProtocol", 3, "inputDigest", payloadHex))
                    .toCompletableFuture().join();
            original.transport.fail = false;
            HttpResponse<String> startedLocalV3 = original.post(
                    "/executions/" + preparedLocalV3.getExecutionCallId() + ":start", Map.of(
                            "protocolVersion", 1, "requestId", "start-local-v3", "harnessSessionId", "harness",
                            "runtimeSessionId", runtimeId, "payloadJson", payload));
            assertEquals(200, startedLocalV3.statusCode(), startedLocalV3.body());
            try (Fixture localAcker = new Fixture(source, scope, provisioners.get(), "local-acker", verifier)) {
                localAcker.transport.runtimeStatus = Map.of("state", "settled");
                HttpResponse<String> ackedLocal = localAcker.post(
                        "/executions/" + preparedLocalV3.getExecutionCallId() + ":acknowledge", Map.of(
                                "protocolVersion", 1, "requestId", "ack-local-v3", "harnessSessionId", "harness",
                                "runtimeSessionId", runtimeId,
                                "receipt", Map.of("executionCallId", preparedLocalV3.getExecutionCallId())));
                assertEquals(200, ackedLocal.statusCode(), ackedLocal.body());
                assertTrue(JSON.parseObject(ackedLocal.body()).getBooleanValue("acknowledged"));
                assertEquals(1, localAcker.transport.acknowledgements.get());
                assertEquals(0, localAcker.transport.acquisitions.get());
            }

            assertEquals(1, placements.get());
            for (var replica : List.of(deferredStarter, canceller, pubAcker)) {
                assertEquals(0, replica.transport.acquisitions.get());
            }
        }
    }

    @Test
    void externalScratchRuntimeAdoptsAcrossBrokerReplicas() throws Exception {
        var source = new org.h2.jdbcx.JdbcDataSource();
        source.setURL("jdbc:h2:mem:broker-external-scratch-replica-" + java.util.UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                "sha256:" + "1".repeat(64), "session");
        var placements = new AtomicInteger();
        Supplier<RuntimeProvisioner> provisioners = () -> externalTestProvisioner(
                RuntimeProviderKinds.EXTERNAL_SCRATCH, placements);
        try (Fixture original = new Fixture(source, scope, provisioners.get(), "original");
                Fixture worker = new Fixture(source, scope, provisioners.get(), "worker");
                Fixture publisher = new Fixture(source, scope, provisioners.get(), "publisher");
                Fixture releaser = new Fixture(source, scope, provisioners.get(), "releaser")) {
            HttpResponse<String> acquired = original.post("/tool-sessions:acquire", Map.of(
                    "protocolVersion", 1, "requestId", "acquire", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "turnKind", "bootstrap"));
            assertEquals(200, acquired.statusCode(), acquired.body());

            var bind = Map.of("kind", "raw-file-history", "action", "bind",
                    "state", Map.of("ownerSessionId", "harness", "snapshots", List.of(), "files", Map.of()));
            worker.transport.controlResults.put("raw-file-history",
                    CompletableFuture.completedFuture(Map.of("action", "bind")));
            HttpResponse<String> controlled = worker.post("/tool-sessions/runtime/control", Map.of(
                    "protocolVersion", 1, "requestId", "bind", "harnessSessionId", "harness", "operation", bind));
            assertEquals(200, controlled.statusCode(), controlled.body());
            assertEquals(1, worker.transport.controls.get());

            HttpResponse<String> installed = publisher.post("/tool-sessions/runtime:publisher", Map.of(
                    "protocolVersion", 1, "requestId", "pub", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime",
                    "publisher", Map.of("url", "http://127.0.0.1:1234/internal/hosted-shell-publisher/v1",
                            "token", "a".repeat(43))));
            assertEquals(200, installed.statusCode(), installed.body());
            assertEquals(1, publisher.transport.publishers.get());

            HttpResponse<String> released = releaser.post("/tool-sessions/runtime:release", Map.of(
                    "protocolVersion", 1, "requestId", "release", "harnessSessionId", "harness"));
            assertEquals(200, released.statusCode(), released.body());
            assertTrue(JSON.parseObject(released.body()).getBooleanValue("released"));
            assertEquals(1, releaser.transport.releases.get());
            assertEquals(1, placements.get());
            for (var replica : List.of(worker, publisher, releaser)) {
                assertEquals(0, replica.transport.acquisitions.get());
            }
        }
    }

    @Test
    void staleGenerationExternalReleaseNeverAdoptsNewerBindingGeneration() throws Exception {
        var source = new org.h2.jdbcx.JdbcDataSource();
        source.setURL("jdbc:h2:mem:broker-stale-release-" + java.util.UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace");
        var placements = new AtomicInteger();
        try (Fixture original = new Fixture(source, scope,
                externalTestProvisioner(RuntimeProviderKinds.EXTERNAL_WORKSPACE, placements), "original")) {
            HttpResponse<String> acquired = original.post("/tool-sessions:acquire", Map.of(
                    "protocolVersion", 1, "requestId", "acquire", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "turnKind", "bootstrap"));
            assertEquals(200, acquired.statusCode(), acquired.body());
            String bindingId = JSON.parseObject(acquired.body()).getJSONObject("runtime").getString("bindingId");

            var realBindings = new JdbcRuntimeBindingRepository(source,
                    new AesGcmSecretProtector("test", new byte[32]));
            var lookups = new AtomicInteger();
            RuntimeBindingRepository racingBindings = new DelegatingBindingRepository(realBindings) {
                @Override
                public RuntimeBindingRecord findById(String id) {
                    if (bindingId.equals(id) && lookups.incrementAndGet() == 2) {
                        try (var connection = source.getConnection();
                                var statement = connection.prepareStatement(
                                        "UPDATE ma_runtime_binding SET runtime_generation = 2,"
                                                + " attestation_generation = 2 WHERE binding_id = ?")) {
                            statement.setString(1, id);
                            statement.executeUpdate();
                        } catch (Exception error) {
                            throw new RuntimeException(error);
                        }
                    }
                    return super.findById(id);
                }
            };
            FailingTransport coldTransport = new FailingTransport();
            var coldService = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope),
                    externalTestProvisioner(RuntimeProviderKinds.EXTERNAL_WORKSPACE, placements),
                    coldTransport, racingBindings, new JdbcRuntimeSessionRepository(source),
                    new JdbcToolExecutionRepository(source), "cold-releaser",
                    Duration.ofMinutes(1), Duration.ofMinutes(1));
            try (Fixture coldReleaser = new Fixture(coldService)) {
                HttpResponse<String> released = coldReleaser.post("/tool-sessions/runtime:release", Map.of(
                        "protocolVersion", 1, "requestId", "stale-release", "harnessSessionId", "harness"));
                assertEquals(503, released.statusCode(), released.body());
                assertEquals("runtime_reconciliation_required", JSON.parseObject(released.body()).getString("code"));
                // The third one asks, after the refusal, whether the provider ended this generation.
                assertEquals(3, lookups.get());
                assertEquals(RuntimeSessionRecord.State.READY,
                        new JdbcRuntimeSessionRepository(source)
                                .findHistorical("tenant", "harness", "runtime").getState());
                assertEquals(0, coldTransport.releases.get());
                assertEquals(0, coldTransport.attestations.get());
                assertEquals(0, coldTransport.acquisitions.get());
            }
        }
    }

    @Test
    void aHookRefusedDuringAnotherRecoveryNeverReachesTheWorker() throws Exception {
        for (boolean warmUp : List.of(false, true)) {
            var source = new org.h2.jdbcx.JdbcDataSource();
            source.setURL("jdbc:h2:mem:broker-hook-recovery-" + java.util.UUID.randomUUID()
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
            verifyHooksDuringRecoveryAcrossBrokerReplicas(source, warmUp);
        }
    }

    static void verifyHooksDuringRecoveryAcrossBrokerReplicas(DataSource source, boolean warmUp) throws Exception {
        ManagedSchema.initialize(source);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var placements = new AtomicInteger();
        Supplier<RuntimeProvisioner> provisioners = () -> externalTestProvisioner(
                RuntimeProviderKinds.EXTERNAL_WORKSPACE, placements);
        try (Fixture original = new Fixture(source, scope, provisioners.get(), "original");
                Fixture recovering = new Fixture(source, scope, provisioners.get(), "recovering");
                Fixture cold = new Fixture(source, scope, provisioners.get(), "cold")) {
            HttpResponse<String> acquired = original.post("/tool-sessions:acquire", Map.of(
                    "protocolVersion", 1, "requestId", "acquire", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "turnKind", "bootstrap"));
            assertEquals(200, acquired.statusCode(), acquired.body());

            var attestation = new CompletableFuture<Void>();
            recovering.transport.pendingAttestation = attestation;
            CompletionStage<?> holder = warmUp ? recovering.service.warm("harness")
                    : recovering.service.control("harness", "runtime", hookExecute("holder"));
            recovering.transport.attesting.get(5, TimeUnit.SECONDS);

            // The Harness repeats this refusal, so it must prove that the Hook did not start.
            var replicas = List.of(recovering, cold);
            for (Fixture replica : replicas) {
                HttpResponse<String> refused = replica.post("/tool-sessions/runtime/control", Map.of(
                        "protocolVersion", 1, "requestId", "refused", "harnessSessionId", "harness",
                        "operation", hookExecute("hook")));
                assertEquals(503, refused.statusCode(), refused.body());
                assertEquals("runtime_reconcile_in_progress", JSON.parseObject(refused.body()).getString("code"));
                assertTrue(JSON.parseObject(refused.body()).getBooleanValue("retryable"));
                assertEquals(0, replica.transport.controls.get());
            }

            attestation.complete(null);
            holder.toCompletableFuture().get(5, TimeUnit.SECONDS);
            for (Fixture replica : replicas) {
                int before = replica.transport.controls.get();
                HttpResponse<String> repeated = replica.post("/tool-sessions/runtime/control", Map.of(
                        "protocolVersion", 1, "requestId", "repeated", "harnessSessionId", "harness",
                        "operation", hookExecute("hook")));
                assertEquals(200, repeated.statusCode(), repeated.body());
                assertEquals(before + 1, replica.transport.controls.get());
                assertEquals(hookExecute("hook"), replica.transport.lastControl);
            }
            assertEquals(1, placements.get());
        }
    }

    @Test
    void aHookRunsAtOnceAfterTheRecoveringBrokerCloses() throws Exception {
        for (boolean warmUp : List.of(false, true)) {
            var source = new org.h2.jdbcx.JdbcDataSource();
            source.setURL("jdbc:h2:mem:broker-close-recovery-" + java.util.UUID.randomUUID()
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
            verifyHookAfterTheRecoveringBrokerCloses(source, warmUp);
        }
    }

    static void verifyHookAfterTheRecoveringBrokerCloses(DataSource source, boolean warmUp) throws Exception {
        ManagedSchema.initialize(source);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var placements = new AtomicInteger();
        Supplier<RuntimeProvisioner> provisioners = () -> externalTestProvisioner(
                RuntimeProviderKinds.EXTERNAL_WORKSPACE, placements);
        try (Fixture original = new Fixture(source, scope, provisioners.get(), "original");
                Fixture closing = new Fixture(source, scope, provisioners.get(), "closing");
                Fixture next = new Fixture(source, scope, provisioners.get(), "next")) {
            HttpResponse<String> acquired = original.post("/tool-sessions:acquire", Map.of(
                    "protocolVersion", 1, "requestId", "acquire", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "turnKind", "bootstrap"));
            assertEquals(200, acquired.statusCode(), acquired.body());
            String bindingId = JSON.parseObject(acquired.body()).getJSONObject("runtime").getString("bindingId");

            var attestation = new CompletableFuture<Void>();
            closing.transport.pendingAttestation = attestation;
            if (warmUp) {
                closing.service.warm("harness");
            } else {
                closing.service.control("harness", "runtime", hookExecute("closing"));
            }
            closing.transport.attesting.get(5, TimeUnit.SECONDS);
            assertEquals("closing", closing.bindings.findById(bindingId).getOperationOwner());
            closing.service.close();

            HttpResponse<String> hook = next.post("/tool-sessions/runtime/control", Map.of(
                    "protocolVersion", 1, "requestId", "next", "harnessSessionId", "harness",
                    "operation", hookExecute("next")));
            assertEquals(200, hook.statusCode(), hook.body());
            RuntimeBindingRecord adopted = next.bindings.findById(bindingId);

            // The closed Broker's Worker reply arrives late and must change nothing.
            attestation.complete(null);
            assertEquals(adopted.getVersion(), next.bindings.findById(bindingId).getVersion());
            assertEquals(0, closing.transport.controls.get());
            assertEquals(1, next.transport.controls.get());
            assertEquals(1, placements.get());
        }
    }

    private static Map<String, Object> hookExecute(String operationId) {
        return Map.of("kind", "hook-execute", "operationId", operationId,
                "sessionKey", Map.of("tenantId", "tenant", "workspaceId", "workspace", "sessionId", "harness"));
    }

    @Test
    void nonExternalAndUnadmittedBindingsStayLocalOnlyAcrossBrokerReplicas() throws Exception {
        record LocalOnlyCase(String kind, boolean managedContext, RuntimeScope scope) { }
        for (var entry : List.of(
                new LocalOnlyCase("local-process", true, new RuntimeScope("tenant", "workspace", "1", "/workspace",
                        WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session")),
                new LocalOnlyCase(RuntimeProviderKinds.EXTERNAL_WORKSPACE, true, new RuntimeScope("tenant", "workspace",
                        "1", "/workspace", ManagedExtensionExecutionProfile.LINUX_CAPABILITY_DIGEST, "session")),
                new LocalOnlyCase(RuntimeProviderKinds.EXTERNAL_SCRATCH, true, new RuntimeScope("tenant", "workspace",
                        "1", "/workspace", WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session")),
                new LocalOnlyCase(RuntimeProviderKinds.EXTERNAL_SCRATCH, false, new RuntimeScope("tenant", "workspace",
                        "1", "/workspace", "sha256:" + "1".repeat(64), "workspace")))) {
            var source = new org.h2.jdbcx.JdbcDataSource();
            source.setURL("jdbc:h2:mem:broker-local-only-" + java.util.UUID.randomUUID()
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
            ManagedSchema.initialize(source);
            var placements = new AtomicInteger();
            try (Fixture original = new Fixture(source, entry.scope(),
                    externalTestProvisioner(entry.kind(), entry.managedContext(), placements), "original");
                    Fixture cold = new Fixture(source, entry.scope(),
                            externalTestProvisioner(entry.kind(), entry.managedContext(), placements), "cold")) {
                HttpResponse<String> acquired = original.post("/tool-sessions:acquire", Map.of(
                        "protocolVersion", 1, "requestId", "acquire", "harnessSessionId", "harness",
                        "runtimeSessionId", "runtime", "turnKind", "bootstrap"));
                assertEquals(200, acquired.statusCode(), acquired.body());

                var bind = Map.of("kind", "raw-file-history", "action", "bind",
                        "state", Map.of("ownerSessionId", "harness", "snapshots", List.of(), "files", Map.of()));
                HttpResponse<String> controlled = cold.post("/tool-sessions/runtime/control", Map.of(
                        "protocolVersion", 1, "requestId", "ctrl", "harnessSessionId", "harness", "operation", bind));
                assertEquals(404, controlled.statusCode(), controlled.body());
                assertEquals("runtime_session_not_found", JSON.parseObject(controlled.body()).getString("code"));

                HttpResponse<String> installed = cold.post("/tool-sessions/runtime:publisher", Map.of(
                        "protocolVersion", 1, "requestId", "pub", "harnessSessionId", "harness",
                        "runtimeSessionId", "runtime",
                        "publisher", Map.of("url", "http://127.0.0.1:1234/internal/hosted-shell-publisher/v1",
                                "token", "a".repeat(43))));
                assertEquals(404, installed.statusCode(), installed.body());
                assertEquals("runtime_session_not_found", JSON.parseObject(installed.body()).getString("code"));

                HttpResponse<String> released = cold.post("/tool-sessions/runtime:release", Map.of(
                        "protocolVersion", 1, "requestId", "rel", "harnessSessionId", "harness"));
                assertEquals(503, released.statusCode(), released.body());
                assertEquals("runtime_reconciliation_required", JSON.parseObject(released.body()).getString("code"));

                assertEquals(0, cold.transport.controls.get());
                assertEquals(0, cold.transport.publishers.get());
                assertEquals(0, cold.transport.releases.get());
                assertEquals(0, cold.transport.acquisitions.get());
            }
        }
    }

    static void verifyExternalFileHistoryAcrossBrokerReplicas(DataSource source) throws Exception {
        verifyExternalWorkspaceAcrossBrokerReplicas(source, new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace"));
    }

    private static void verifyExternalWorkspaceAcrossBrokerReplicas(DataSource source, RuntimeScope scope)
            throws Exception {
        ManagedSchema.initialize(source);
        var placements = new AtomicInteger();
        Supplier<RuntimeProvisioner> provisioners = () -> externalTestProvisioner(
                RuntimeProviderKinds.EXTERNAL_WORKSPACE, placements);
        try (Fixture original = new Fixture(source, scope, provisioners.get(), "original");
                Fixture binder = new Fixture(source, scope, provisioners.get(), "binder");
                Fixture preparer = new Fixture(source, scope, provisioners.get(), "preparer")) {
            HttpResponse<String> acquired = original.post("/tool-sessions:acquire", Map.of(
                    "protocolVersion", 1, "requestId", "acquire", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "turnKind", "bootstrap"));
            assertEquals(200, acquired.statusCode(), acquired.body());
            var runtime = JSON.parseObject(acquired.body()).getJSONObject("runtime");
            RuntimeBindingRecord binding = original.bindings.findById(runtime.getString("bindingId"));
            assertEquals(RuntimeBindingRecord.State.READY, binding.getState());
            assertEquals(Long.toString(binding.getGeneration()), runtime.getString("generation"));
            assertTrue(WorkspaceExecutionProfile.isExternalWorkspaceRequest(binding.getRequest()));

            var bind = Map.of("kind", "raw-file-history", "action", "bind",
                    "state", Map.of("ownerSessionId", "harness", "snapshots", List.of(), "files", Map.of()));
            var prepare = Map.of("kind", "raw-file-history", "action", "prepare",
                    "promptId", "turn", "paths", List.of("marker.txt"));
            HttpResponse<String> foreign = binder.post("/tool-sessions/runtime/control", Map.of(
                    "protocolVersion", 1, "requestId", "foreign", "harnessSessionId", "foreign",
                    "operation", prepare));
            assertEquals(404, foreign.statusCode(), foreign.body());
            assertEquals(0, binder.transport.controls.get());

            var operations = List.of(bind, prepare);
            var replicas = List.of(binder, preparer);
            for (int i = 0; i < operations.size(); i++) {
                var operation = operations.get(i);
                var replica = replicas.get(i);
                var action = (String) operation.get("action");
                replica.transport.controlResults.put("raw-file-history", CompletableFuture.completedFuture(Map.of("action", action)));
                HttpResponse<String> response = replica.post("/tool-sessions/runtime/control", Map.of(
                        "protocolVersion", 1, "requestId", action, "harnessSessionId", "harness", "operation", operation));
                assertEquals(200, response.statusCode(), response.body());
                assertEquals(action, JSON.parseObject(response.body()).getJSONObject("result").getString("action"));
                assertEquals(operation, replica.transport.lastControl);
                assertEquals(1, replica.transport.controls.get());
                assertEquals(0, replica.transport.acquisitions.get());
                assertEquals("runtime", replica.transport.lastControlSession.getRuntimeSessionId());
                assertEquals("harness", replica.transport.lastControlSession.getHarnessSessionId());
                assertEquals(scope, replica.transport.lastControlSession.getScope());
                assertEquals(binding.getLease().getRuntimeInstanceId(), replica.transport.lastControlLease.getRuntimeInstanceId());
                assertEquals(binding.getLease().getLeaseId(), replica.transport.lastControlLease.getLeaseId());
                assertEquals(binding.getLease().getEpoch(), replica.transport.lastControlLease.getEpoch());
            }
            assertEquals(1, placements.get());
            assertEquals(1, original.transport.acquisitions.get());
            assertEquals(0, original.transport.controls.get());

            verifyFileExecutionAcrossColdReplicas(source, scope, provisioners, binding);
            assertEquals(1, placements.get());
        }
    }

    private static RuntimePublicationVerifier externalPublicationVerifier(
            AtomicReference<Map<String, Object>> publicationReceipt) {
        return new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution, String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publication.example/", Map.of(
                        "sessionKey", Map.of("tenantId", "tenant", "sessionId", "harness"),
                        "turnId", "turn", "executionCallId", execution.getExecutionCallId(),
                        "bindingGeneration", "1"));
            }

            @Override
            public Map<String, Object> finished(ToolExecutionRecord execution) {
                return Map.of("executionStatus", "success", "responseParts", List.of(),
                        "capture", Map.of("captureStatus", "complete"));
            }

            @Override
            public Map<String, Object> receipt(ToolExecutionRecord execution) {
                return publicationReceipt.get();
            }

            @Override
            public ExternalShellPublication externalShell() {
                return new ExternalShellPublication() {
                    @Override
                    public CompletionStage<String> begin(RuntimeLease lease, RuntimeBindingRecord binding,
                            ToolExecutionRecord execution, RuntimePublicationGrant grant) {
                        return CompletableFuture.completedFuture("chan-1");
                    }

                    @Override
                    public CompletionStage<Void> renew(RuntimeLease lease, RuntimeBindingRecord binding,
                            RuntimePublicationGrant grant, String channelId) {
                        return CompletableFuture.completedFuture(null);
                    }

                    @Override
                    public CompletionStage<Void> drain(RuntimeLease lease, RuntimeBindingRecord binding,
                            ToolExecutionRecord execution, RuntimePublicationGrant grant, String channelId,
                            Map<String, Object> result) {
                        return CompletableFuture.completedFuture(null);
                    }

                    @Override
                    public CompletionStage<Void> discard(RuntimeLease lease, RuntimeBindingRecord binding,
                            ToolExecutionRecord execution, RuntimePublicationGrant grant) {
                        return CompletableFuture.completedFuture(null);
                    }
                };
            }
        };
    }

    private static RuntimeProvisioner externalTestProvisioner(String kind, AtomicInteger placements) {
        return externalTestProvisioner(kind, !RuntimeProviderKinds.EXTERNAL_SCRATCH.equals(kind), placements);
    }

    private static RuntimeProvisioner externalTestProvisioner(String kind, boolean managedContext,
            AtomicInteger placements) {
        return new RuntimeProvisioner() {
            private final URI endpoint = URI.create("http://127.0.0.1:1234");
            private final Set<List<Object>> retainedLeases = ConcurrentHashMap.newKeySet();

            private List<Object> leaseKey(RuntimeLease lease) {
                return List.of(lease.getRuntimeInstanceId(), lease.getLeaseId(), lease.getEpoch(), lease.getToken());
            }

            @Override
            public String kind() {
                return kind;
            }

            @Override
            public RuntimeProvisionRequest createRequest(RuntimeScope requested, String isolationKey) {
                String storageId = managedContext ? requested.getWorkspaceId() : null;
                return new RuntimeProvisionRequest(requested, isolationKey, kind(), storageId);
            }

            @Override
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                throw new AssertionError("Durable provisioner must use its durable seed");
            }

            @Override
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                RuntimeLease lease = new RuntimeLease(seed.getProvisionalRuntimeId(),
                        endpoint, seed.getToken(), seed.getLeaseId(), seed.getEpoch());
                retainedLeases.add(leaseKey(lease));
                return CompletableFuture.completedFuture(lease);
            }

            @Override
            public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle knownHandle) {
                placements.incrementAndGet();
                return CompletableFuture.completedFuture(new RuntimeResourceHandle(kind(), 1, Map.of("worker", "original")));
            }

            @Override
            public boolean supportsStartupRecovery(RuntimeResourceHandle handle) {
                return handle != null && kind().equals(handle.getKind());
            }

            @Override
            public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle handle, RuntimeLease lastLease) {
                retainedLeases.add(List.of(seed.getProvisionalRuntimeId(),
                        seed.getLeaseId(), seed.getEpoch(), seed.getToken()));
                return CompletableFuture.completedFuture(RuntimeObservation.ready(handle,
                        endpoint, seed.getProvisionalRuntimeId(), seed.getLeaseId(), seed.getEpoch()));
            }

            @Override
            public boolean isUsable(RuntimeLease lease) {
                return lease != null && retainedLeases.contains(leaseKey(lease));
            }
        };
    }

    private static void verifyFileExecutionAcrossColdReplicas(DataSource source, RuntimeScope scope,
            Supplier<RuntimeProvisioner> provisioners, RuntimeBindingRecord binding) throws Exception {
        String payload = "{\"toolName\":\"write_file\",\"input\":{\"file_path\":\"marker.txt\",\"content\":\"replica marker\"}}";
        String digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(payload.getBytes(StandardCharsets.UTF_8)));
        try (Fixture reserver = new Fixture(source, scope, provisioners.get(), "reserver");
                Fixture reader = new Fixture(source, scope, provisioners.get(), "reader");
                Fixture starter = new Fixture(source, scope, provisioners.get(), "starter");
                Fixture releaser = new Fixture(source, scope, provisioners.get(), "releaser")) {
            var reserved = reserver.post("/executions:prepare", Map.of(
                    "protocolVersion", 1, "requestId", "reserve", "idempotencyKey", "file-write",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime", "turnId", "turn",
                    "toolCallId", "call", "requestDigest", digest,
                    "reference", Map.of("sessionId", "runtime", "promptId", "turn", "callId", "call", "argsDigest", digest)));
            assertEquals(200, reserved.statusCode(), reserved.body());
            String executionId = JSON.parseObject(reserved.body()).getString("executionCallId");
            assertEquals(0, reserver.transport.executions.get());

            String executionPath = "/executions/" + executionId;
            var read = HttpRequest.newBuilder(reader.uri(executionPath
                    + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime"))
                    .header("Authorization", "Bearer secret").GET().build();
            var prepared = reader.client.send(read, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, prepared.statusCode(), prepared.body());
            assertEquals("prepared", JSON.parseObject(prepared.body()).getJSONObject("status").getString("state"));

            starter.transport.fail = false;
            Map<String, Object> startRequest = Map.of("protocolVersion", 1, "requestId", "start",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime", "payloadJson", payload);
            var started = starter.post(executionPath + ":start", startRequest);
            assertEquals(200, started.statusCode(), started.body());
            assertEquals(1, starter.transport.executions.get());
            assertEquals("write_file", starter.transport.lastReference.get("toolName"));
            assertEquals(200, reserver.post(executionPath + ":start", startRequest).statusCode());
            assertEquals(0, reserver.transport.executions.get());

            var finished = reader.client.send(read, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, finished.statusCode(), finished.body());
            var receipt = JSON.parseObject(finished.body());
            assertEquals(binding.getBindingId(), receipt.getString("runtimeBindingId"));
            assertEquals(Long.toString(binding.getGeneration()), receipt.getString("bindingGeneration"));
            var status = receipt.getJSONObject("status");
            assertEquals("settled", status.getString("state"));
            assertEquals("success", status.getJSONObject("result").getString("executionStatus"));

            var sessions = new JdbcRuntimeSessionRepository(source);
            Map<String, Object> releaseRequest = Map.of(
                    "protocolVersion", 1, "requestId", "release", "harnessSessionId", "harness");
            releaser.transport.attestationFailure = new RuntimeBrokerException(503,
                    "managed_runtime_unavailable", "Worker attestation is unavailable", true);
            var unavailable = releaser.post("/tool-sessions/runtime:release", releaseRequest);
            assertEquals(503, unavailable.statusCode(), unavailable.body());
            assertEquals("managed_runtime_unavailable", JSON.parseObject(unavailable.body()).getString("code"));
            assertEquals(1, releaser.transport.attestations.get());
            assertEquals(0, releaser.transport.releases.get());
            assertEquals(RuntimeSessionRecord.State.READY, sessions.findHistorical("tenant", "harness", "runtime").getState());

            releaser.transport.attestationFailure = null;
            var released = releaser.post("/tool-sessions/runtime:release", releaseRequest);
            assertEquals(200, released.statusCode(), released.body());
            assertTrue(JSON.parseObject(released.body()).getBooleanValue("released"));
            assertEquals(2, releaser.transport.attestations.get());
            assertEquals(1, releaser.transport.releases.get());
            assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findHistorical("tenant", "harness", "runtime").getState());
            var closed = releaser.post("/tool-sessions/runtime/control", Map.of(
                    "protocolVersion", 1, "requestId", "closed", "harnessSessionId", "harness",
                    "operation", Map.of("kind", "raw-file-history", "action", "snapshot")));
            assertEquals(409, closed.statusCode(), closed.body());
            assertEquals("runtime_session_not_ready", JSON.parseObject(closed.body()).getString("code"));
            assertEquals(0, releaser.transport.controls.get());
            for (var replica : List.of(reserver, reader, starter, releaser)) {
                assertEquals(0, replica.transport.acquisitions.get());
            }
        }
    }

    @Test
    void recoveryAcquireReportsTheOriginalBindingProvider() throws Exception {
        var scope = new RuntimeScope("tenant", "workspace", "generation", "/workspace", "capability", "session");
        try (Fixture fixture = new Fixture(false, null, scope)) {
            RuntimeSessionRecord owner = fixture.service.acquire("harness", "runtime", "bootstrap")
                    .toCompletableFuture().join();
            HttpResponse<String> response = fixture.post("/tool-sessions:acquire", Map.of(
                    "protocolVersion", 1, "requestId", "recover", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "turnKind", "bootstrap",
                    "recoveryBindingId", owner.getBindingId(),
                    "recoveryGeneration", Long.toString(owner.getRuntimeGeneration())));
            assertEquals(200, response.statusCode(), response.body());
            var runtime = JSON.parseObject(response.body()).getJSONObject("runtime");
            assertEquals(owner.getBindingId(), runtime.getString("bindingId"));
            assertEquals(Long.toString(owner.getRuntimeGeneration()), runtime.getString("generation"));
            assertEquals("static", runtime.getString("provisionerKind"));
            for (RuntimeSessionRecord foreign : List.of(
                    new RuntimeSessionRecord(owner.getSession(), "missing", owner.getRuntimeGeneration(),
                            owner.getState(), owner.getVersion(), owner.getLastActiveAt()),
                    new RuntimeSessionRecord(owner.getSession(), owner.getBindingId(), owner.getRuntimeGeneration() + 1,
                            owner.getState(), owner.getVersion(), owner.getLastActiveAt()))) {
                assertEquals("workspace_close_identity_unverified", assertThrows(RuntimeBrokerException.class,
                        () -> fixture.service.runtimeProvisionerKind(foreign)).getCode());
            }
        }
    }

    @Test
    void unsupportedOperationsNeverDispatchOrClaimResolution() throws Exception {
        try (Fixture fixture = new Fixture()) {
            HttpResponse<String> acquired = fixture.post("/tool-sessions:acquire", Map.of(
                    "protocolVersion", 1, "requestId", "acquire",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime",
                    "turnKind", "bootstrap"));
            assertEquals(200, acquired.statusCode());
            var body = JSON.parseObject(acquired.body());
            assertEquals("generation", body.getJSONObject("scope").getString("workspaceGeneration"));
            assertEquals("1", body.getJSONObject("runtime").getString("generation"));
            assertTrue(!body.getJSONObject("runtime").getString("bindingId").isEmpty());
            for (String path : new String[] {"/executions/call:resolve"}) {
                HttpResponse<String> response = fixture.post(path, Map.of(
                        "protocolVersion", 1, "requestId", "request",
                        "idempotencyKey", "key", "harnessSessionId", "harness",
                        "runtimeSessionId", "runtime", "turnId", "turn",
                        "toolCallId", "call", "requestDigest", "digest",
                        "reference", reference(), "resolution", "accepted_unknown"));
                assertEquals(501, response.statusCode(), response.body());
                assertTrue(response.body().contains("runtime_broker_operation_unsupported"));
            }
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    @Test
    void activeHoldsListsTheHarnessLiveHoldRuntimes() throws Exception {
        // #13930 R1-2: the reloaded Harness restores the close's drain
        // obligation through this read-only route.
        try (Fixture fixture = new Fixture()) {
            RuntimeSessionRecord sessionA = fixture.service
                    .acquire("harness", "runtime-a", "bootstrap")
                    .toCompletableFuture().join();
            RuntimeSessionRecord sessionB = fixture.service
                    .acquire("harness", "runtime-b", "bootstrap")
                    .toCompletableFuture().join();
            admitHold(fixture, sessionA, "call-a", "background_v3_process");
            admitHold(fixture, sessionB, "call-b", "background_v3_monitor");
            fixture.executions.settlePrepared(
                    admitHold(fixture, sessionA, "call-exited",
                            "background_v3_process"),
                    Map.of("state", "exited", "executionStatus", "success"),
                    java.time.Instant.now());

            HttpResponse<String> response = fixture.post(
                    "/tool-sessions:active-holds", Map.of("protocolVersion", 1,
                            "requestId", "holds", "harnessSessionId", "harness"));
            assertEquals(200, response.statusCode(), response.body());
            var body = JSON.parseObject(response.body());
            assertEquals(1, body.getIntValue("protocolVersion"));
            assertEquals("harness", body.getString("harnessSessionId"));
            assertEquals(Set.of("runtime-a", "runtime-b"),
                    Set.copyOf(body.getJSONArray("heldRuntimeSessionIds")
                            .toJavaList(String.class)));
            assertEquals(400, fixture.post("/tool-sessions:active-holds",
                    Map.of("protocolVersion", 1, "requestId", "bad"))
                    .statusCode());
        }
    }

    @Test
    void activeHoldsMapsScopeResolutionFailures() throws Exception {
        // #13986 R1-8: every sibling resolver call answers the module's
        // mapped code; an unmapped throw here would escape as the generic
        // 500 runtime_broker_internal_error instead.
        try (Fixture fixture = new Fixture(false,
                id -> {
                    throw new IllegalStateException("scope directory gone");
                })) {
            HttpResponse<String> response = fixture.post(
                    "/tool-sessions:active-holds", Map.of("protocolVersion", 1,
                            "requestId", "holds", "harnessSessionId", "harness"));
            assertEquals(503, response.statusCode(), response.body());
            assertTrue(
                    response.body().contains("runtime_hold_inventory_scope_failed"),
                    response.body());
        }
    }

    @Test
    void detachDrainRequiresTheCurrentClaimAndConfirmsOnlyTheDrain() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap", null, "claim").toCompletableFuture().join();
            var request = new HashMap<String, Object>(Map.of("protocolVersion", 1, "requestId", "drain",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime", "mountClaimId", "stale"));
            String path = "/tool-sessions/runtime:drain";
            assertEquals(409, fixture.post(path, request).statusCode());
            request.put("mountClaimId", "claim");
            var drained = fixture.post(path, request);
            assertEquals(200, drained.statusCode(), drained.body());
            var body = JSON.parseObject(drained.body());
            assertTrue(body.getBooleanValue("drained"));
            assertFalse(body.containsKey("released"));
            assertEquals("runtime", body.getString("runtimeSessionId"));
            request.put("runtimeSessionId", "other");
            assertEquals(409, fixture.post(path, request).statusCode());
        }
    }

    @Test
    void releaseDecodesTheDrainFlagFromTheWire() throws Exception {
        // #13930 R1-19: the close's drain and the routine release differ
        // only by this body flag; a stringified or renamed key must not
        // degrade a drain into the routine arm that answers held.
        try (Fixture fixture = new Fixture()) {
            RuntimeSessionRecord session = fixture.service
                    .acquire("harness", "runtime-drain", "bootstrap")
                    .toCompletableFuture().join();
            String digest = "sha256:" + "a".repeat(64);
            ToolExecutionRecord invocation = fixture.executions.findOrCreate(
                    ToolExecutionRecord.prepared(
                            "call-drain", "call-drain-key",
                            session.getBindingId(),
                            session.getRuntimeGeneration(), "harness",
                            "runtime-drain", "prompt", "call-drain", digest,
                            Map.of("sessionId", "runtime-drain", "promptId",
                                    "prompt", "callId", "call-drain",
                                    "argsDigest", digest)));
            fixture.executions.settlePrepared(invocation,
                    Map.of("state", "exited", "executionStatus", "success"),
                    Instant.now());
            Map<String, Object> processReference = new java.util.LinkedHashMap<>();
            processReference.put("dispatchMode", "background_v3_process");
            processReference.put("processOf", "call-drain");
            processReference.put("sessionId", "runtime-drain");
            processReference.put("promptId", "prompt");
            processReference.put("callId", "call-drain");
            processReference.put("argsDigest", digest);
            fixture.executions.findOrCreate(ToolExecutionRecord.prepared(
                    "call-drain:process", "call-drain:process",
                    session.getBindingId(), session.getRuntimeGeneration(),
                    "harness", "runtime-drain", "prompt", "call-drain",
                    digest, processReference));

            fixture.transport.controlResults.put("shell-status",
                    CompletableFuture.completedFuture(
                            Map.of("operationId", "call-drain",
                                    "state", "running")));
            fixture.transport.controlResults.put("shell-terminate",
                    CompletableFuture.completedFuture(
                            Map.of("operationId", "call-drain",
                                    "state", "exited",
                                    "evidence", Map.of("exitCode", 0))));
            HttpResponse<String> routine = fixture.post(
                    "/tool-sessions/runtime-drain:release", Map.of(
                            "protocolVersion", 1, "requestId", "routine",
                            "harnessSessionId", "harness"));
            assertEquals(409, routine.statusCode(), routine.body());
            assertTrue(routine.body().contains("runtime_session_held"),
                    routine.body());

            HttpResponse<String> drained = fixture.post(
                    "/tool-sessions/runtime-drain:release", Map.of(
                            "protocolVersion", 1, "requestId", "drained",
                            "harnessSessionId", "harness", "drain", true));
            assertEquals(200, drained.statusCode(), drained.body());
            assertTrue(drained.body().contains("\"released\":true"),
                    drained.body());
        }
    }

    private static ToolExecutionRecord admitHold(Fixture fixture,
            RuntimeSessionRecord session, String callId, String dispatchMode) {
        return fixture.executions.findOrCreate(ToolExecutionRecord.prepared(
                callId + ":process", callId + ":process", session.getBindingId(),
                session.getRuntimeGeneration(),
                session.getSession().getHarnessSessionId(),
                session.getRuntimeSessionId(), "turn", callId, "digest",
                Map.of("dispatchMode", dispatchMode, "sessionId",
                        session.getRuntimeSessionId(), "promptId", "turn",
                        "callId", callId, "argsDigest", "digest")));
    }

    @Test
    void providerPreparationIsDurableAndVoidControlsKeepTheirNullResult() throws Exception {
        try (Fixture fixture = new Fixture()) {
            String runtime = "550e8400-e29b-41d4-a716-446655440302";
            fixture.service.acquire("harness", runtime, "bootstrap").toCompletableFuture().join();
            Map<String, Object> identity = Map.of("sessionId", runtime, "promptId", "turn",
                    "callId", "call", "capabilityDigest", "a".repeat(64), "policyRevision", "policy");
            Map<String, Object> reference = new java.util.LinkedHashMap<>(identity);
            reference.put("invocationId", "invocation");
            reference.put("argsDigest", "b".repeat(64));
            HttpResponse<String> control = fixture.post("/tool-sessions/" + runtime + "/control", Map.of(
                    "protocolVersion", 1, "requestId", "begin", "harnessSessionId", "harness",
                    "operation", Map.of("kind", "begin-turn", "identity", identity)));
            assertEquals(200, control.statusCode(), control.body());
            assertTrue(control.body().contains("\"result\":null"), control.body());
            assertEquals(1, fixture.transport.controls.get());
            Map<String, Object> body = Map.of("protocolVersion", 1, "requestId", "prepare",
                    "idempotencyKey", "key", "harnessSessionId", "harness", "runtimeSessionId", runtime,
                    "turnId", "turn", "toolCallId", "call", "requestDigest", "b".repeat(64),
                    "reference", reference);
            HttpResponse<String> prepared = fixture.post("/executions:prepare", body);
            assertEquals(200, prepared.statusCode(), prepared.body());
            String executionId = JSON.parseObject(prepared.body()).getString("executionCallId");
            assertTrue(prepared.body().contains("\"state\":\"prepared\""));
            assertEquals(0, fixture.transport.executions.get());
            assertEquals(400, fixture.post("/executions", body).statusCode());
            HttpResponse<String> mixed = fixture.post("/executions/" + executionId + ":start", Map.of(
                    "protocolVersion", 1, "requestId", "mixed", "harnessSessionId", "harness",
                    "runtimeSessionId", runtime, "payloadJson", "{\"toolName\":\"write_file\",\"input\":{}}"));
            assertEquals(409, mixed.statusCode(), mixed.body());
            assertTrue(mixed.body().contains("runtime_execution_conflict"));
            assertEquals(0, fixture.transport.executions.get());
            HttpResponse<String> started = fixture.post("/executions/" + executionId + ":start", Map.of(
                    "protocolVersion", 1, "requestId", "start", "harnessSessionId", "harness",
                    "runtimeSessionId", runtime));
            assertEquals(409, started.statusCode(), started.body());
            assertTrue(started.body().contains("runtime_broker_execution_unknown"));
            assertEquals(1, fixture.transport.executions.get());
        }
    }

    @Test
    void resultBearingControlsCarryTheTransportResult() throws Exception {
        try (Fixture fixture = new Fixture()) {
            String runtime = "550e8400-e29b-41d4-a716-446655440302";
            fixture.service.acquire("harness", runtime, "bootstrap").toCompletableFuture().join();
            HttpResponse<String> control = fixture.post("/tool-sessions/" + runtime + "/control", Map.of(
                    "protocolVersion", 1, "requestId", "manifest", "harnessSessionId", "harness",
                    "operation", Map.of("kind", "manifest")));
            assertEquals(200, control.statusCode(), control.body());
            assertEquals(FailingTransport.MANIFEST, JSON.parseObject(control.body()).getJSONObject("result"));
            assertEquals(1, fixture.transport.controls.get());
        }
    }

    @Test
    void v2UnknownExecutionReconcilesOnlyWhenExplicitlyRequested() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap")
                    .toCompletableFuture().join();
            ToolExecutionRecord created = fixture.service.createExecution(
                    "harness", "runtime", "key", reference())
                    .toCompletableFuture().join();
            String path = "/executions/" + created.getExecutionCallId()
                    + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime";
            HttpRequest request = HttpRequest.newBuilder(fixture.uri(path))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> response = fixture.client.send(request,
                    HttpResponse.BodyHandlers.ofString());
            assertEquals(409, response.statusCode(), response.body());
            assertTrue(response.body().contains("runtime_broker_execution_unknown"));
            assertEquals(0, fixture.transport.statusRequests.get());
            assertEquals(1, fixture.transport.executions.get());
            fixture.transport.runtimeStatus = Map.of("state", "settled", "result",
                    Map.of("executionStatus", "success", "responseParts", java.util.List.of()));
            HttpResponse<String> passive = fixture.client.send(request, HttpResponse.BodyHandlers.ofString());
            assertEquals(409, passive.statusCode(), passive.body());
            assertEquals(0, fixture.transport.statusRequests.get());
            HttpRequest disabled = HttpRequest.newBuilder(fixture.uri(path + "&reconcile=false"))
                    .header("Authorization", "Bearer secret").GET().build();
            assertEquals(409, fixture.client.send(disabled, HttpResponse.BodyHandlers.ofString()).statusCode());
            HttpRequest invalid = HttpRequest.newBuilder(fixture.uri(path + "&reconcile=invalid"))
                    .header("Authorization", "Bearer secret").GET().build();
            assertEquals(400, fixture.client.send(invalid, HttpResponse.BodyHandlers.ofString()).statusCode());
            HttpRequest foreign = HttpRequest.newBuilder(fixture.uri(
                    path.replace("harnessSessionId=harness", "harnessSessionId=other") + "&reconcile=true"))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> denied = fixture.client.send(foreign, HttpResponse.BodyHandlers.ofString());
            assertEquals(409, denied.statusCode(), denied.body());
            assertTrue(denied.body().contains("runtime_execution_conflict"));
            assertEquals(0, fixture.transport.statusRequests.get());
            HttpRequest reconcile = HttpRequest.newBuilder(fixture.uri(path + "&reconcile=true"))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> late = fixture.client.send(reconcile, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, late.statusCode(), late.body());
            assertEquals("settled", JSON.parseObject(late.body()).getJSONObject("status").getString("state"));
            assertEquals(ToolExecutionRecord.State.SETTLED,
                    fixture.service.getExecution("harness", "runtime", created.getExecutionCallId())
                            .toCompletableFuture().join().getState());
            assertEquals(1, fixture.transport.executions.get());
            assertEquals(1, fixture.transport.statusRequests.get());
        }
    }

    @Test
    void namesTheOwnerOfAnExecutionOnlyToItsHarnessSession() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String id = fixture.service.createExecution("harness", "runtime", "key", reference())
                    .toCompletableFuture().join().getExecutionCallId();
            String path = "/harness-sessions/harness/executions/" + id + "?requestId=owner&harnessSessionId=harness";
            var owner = fixture.get(path);
            assertEquals(200, owner.statusCode(), owner.body());
            assertEquals(Map.of("protocolVersion", 1, "harnessSessionId", "harness", "executionCallId", id,
                    "runtimeSessionId", "runtime"), JSON.parseObject(owner.body()));
            for (String foreign : List.of(path.replace(id, "missing"),
                    path.replace("/harness/", "/other/").replace("=harness", "=other"))) {
                var refused = fixture.get(foreign);
                assertEquals(404, refused.statusCode(), refused.body());
                assertTrue(refused.body().contains("runtime_execution_not_found"));
            }
            assertEquals(400, fixture.get(path.replace("=harness", "=other")).statusCode());
        }
    }

    @Test
    void v2PassiveStatusDoesNotContactAnUnavailableWorker() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            ToolExecutionRecord created = fixture.service.createExecution("harness", "runtime", "key", reference())
                    .toCompletableFuture().join();
            fixture.transport.statusUnavailable = true;
            String path = "/executions/" + created.getExecutionCallId()
                    + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime";
            HttpRequest passive = HttpRequest.newBuilder(fixture.uri(path))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> response = fixture.client.send(passive, HttpResponse.BodyHandlers.ofString());
            assertEquals(409, response.statusCode(), response.body());
            assertTrue(response.body().contains("runtime_broker_execution_unknown"));
            assertEquals(0, fixture.transport.statusRequests.get());
            HttpRequest reconcile = HttpRequest.newBuilder(fixture.uri(path + "&reconcile=true"))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> unavailable = fixture.client.send(reconcile, HttpResponse.BodyHandlers.ofString());
            assertEquals(503, unavailable.statusCode(), unavailable.body());
            assertTrue(unavailable.body().contains("managed_runtime_unavailable"));
            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    fixture.service.getExecution("harness", "runtime", created.getExecutionCallId())
                            .toCompletableFuture().join().getState());
            assertEquals(1, fixture.transport.statusRequests.get());
            assertEquals(1, fixture.transport.executions.get());
        }
    }

    @Test
    void refusesAProtocolVersionThatIsNotExactlyOne() throws Exception {
        try (Fixture fixture = new Fixture()) {
            // Each literal would read as version 1.
            for (String version : List.of("1.0000000000000001",
                    "0.10000000000000001E+1", "1.0000000000000001D", "65537S")) {
                HttpResponse<String> response = fixture.post(
                        "/tool-sessions:acquire", acquire(version));
                assertEquals(409, response.statusCode(), version);
                assertTrue(response.body().contains(
                        "runtime_broker_protocol_conflict"), version);
            }
            assertEquals(200, fixture.post("/tool-sessions:acquire",
                    acquire("1.0")).statusCode());
        }
    }

    private static String acquire(String protocolVersion) {
        return "{\"protocolVersion\":" + protocolVersion
                + ",\"requestId\":\"acquire\",\"harnessSessionId\":\"harness\","
                + "\"runtimeSessionId\":\"runtime\",\"turnKind\":\"bootstrap\"}";
    }

    @Test
    void authenticatesBeforeProcessingUnsupportedOperations() throws Exception {
        try (Fixture fixture = new Fixture()) {
            HttpRequest request = HttpRequest.newBuilder(fixture.uri("/executions:prepare"))
                    .POST(HttpRequest.BodyPublishers.ofString("{}"))
                    .build();
            assertEquals(401, fixture.client.send(request,
                    HttpResponse.BodyHandlers.ofString()).statusCode());
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    @Test
    void multipartCannotBypassAuthenticationOrTheBoundedBodyReader() throws Exception {
        try (Fixture fixture = new Fixture()) {
            String body = "--broker\r\n"
                    + "Content-Disposition: form-data; name=\"payload\"\r\n\r\n"
                    + "{}\r\n--broker--\r\n";
            for (String token : new String[] {"wrong", "secret"}) {
                HttpRequest request = HttpRequest.newBuilder(
                        fixture.uri("/tool-sessions:acquire"))
                        .header("Authorization", "Bearer " + token)
                        .header("Content-Type",
                                "multipart/form-data; boundary=broker")
                        .POST(HttpRequest.BodyPublishers.ofString(body))
                        .build();
                HttpResponse<String> response = fixture.client.send(request,
                        HttpResponse.BodyHandlers.ofString());
                assertEquals("wrong".equals(token) ? 401 : 400,
                        response.statusCode(), response.body());
                assertTrue(response.body().contains("wrong".equals(token)
                        ? "runtime_broker_unauthorized"
                        : "runtime_broker_invalid_json"), response.body());
            }
        }
    }

    @Test
    void prepareHasNoEffectAndStartUsesOriginalBytesExactlyOnce() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.transport.fail = false;
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"write_file\",\"input\":{\"content\":\"你好\",\"number\":1.0}}";
            String digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn",
                    "callId", "call", "argsDigest", digest);
            HttpResponse<String> reserved = fixture.post("/executions:prepare", Map.of(
                    "protocolVersion", 1, "requestId", "prepare", "idempotencyKey", "key",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime", "turnId", "turn",
                    "toolCallId", "call", "requestDigest", digest, "reference", reference));
            assertEquals(200, reserved.statusCode(), reserved.body());
            String id = JSON.parseObject(reserved.body()).getString("executionCallId");
            assertEquals(0, fixture.transport.executions.get());
            assertTrue(reserved.body().contains("prepared"));
            ToolExecutionRecord record = fixture.service.getExecution("harness", "runtime", id)
                    .toCompletableFuture().join();
            assertEquals(5, record.getReference().size());
            assertTrue(!record.getReference().containsKey("input"));
            // The immediate API cannot bypass the durable reservation.
            assertEquals(409, fixture.post("/executions", Map.of(
                    "protocolVersion", 1, "requestId", "bypass", "idempotencyKey", "key",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime", "turnId", "turn",
                    "toolCallId", "call", "requestDigest", digest, "reference", reference)).statusCode());
            assertEquals(0, fixture.transport.executions.get());
            HttpResponse<String> noPayload = fixture.post("/executions/" + id + ":start", Map.of(
                    "protocolVersion", 1, "requestId", "mixed", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime"));
            assertEquals(400, noPayload.statusCode(), noPayload.body());
            assertTrue(noPayload.body().contains("runtime_payload_invalid"));
            assertEquals(0, fixture.transport.executions.get());
            Map<String, Object> start = Map.of("protocolVersion", 1, "requestId", "start",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime", "payloadJson", payload);
            for (int attempt = 0; attempt < 2; attempt++) {
                HttpResponse<String> response = fixture.post("/executions/" + id + ":start", start);
                assertEquals(200, response.statusCode(), response.body());
                assertTrue(response.body().contains("settled"));
            }
            assertEquals(1, fixture.transport.executions.get());
            assertEquals("write_file", fixture.transport.lastReference.get("toolName"));
            assertEquals(409, fixture.post("/executions/" + id + ":start", Map.of(
                    "protocolVersion", 1, "requestId", "changed", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "payloadJson", payload + " ")).statusCode());
            assertEquals(1, fixture.transport.executions.get());
        }
    }

    @Test
    void v3ReservationKeepsCanonicalInputAndExactPayloadDigestsSeparate() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"printf hi\"}}";
            String exact = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            String canonical = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest("{\"command\":\"printf hi\"}".getBytes(StandardCharsets.UTF_8)));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn",
                    "callId", "call", "argsDigest", canonical);
            HttpResponse<String> reserved = fixture.post("/executions:prepare", Map.ofEntries(
                    Map.entry("protocolVersion", 1), Map.entry("requestId", "prepare-v3"),
                    Map.entry("idempotencyKey", "v3-key"), Map.entry("harnessSessionId", "harness"),
                    Map.entry("runtimeSessionId", "runtime"), Map.entry("turnId", "turn"),
                    Map.entry("toolCallId", "call"), Map.entry("requestDigest", exact),
                    Map.entry("toolProtocol", "v3"), Map.entry("publicationId", "pub-1"),
                    Map.entry("reference", reference)));
            assertEquals(200, reserved.statusCode(), reserved.body());
            String id = JSON.parseObject(reserved.body()).getString("executionCallId");
            ToolExecutionRecord record = fixture.service.getExecution("harness", "runtime", id)
                    .toCompletableFuture().join();
            assertEquals(exact, record.getRequestDigest());
            assertEquals(canonical, record.getReference().get("argsDigest"));
            assertEquals("deferred_v3", record.getReference().get("dispatchMode"));
            assertEquals(0, fixture.transport.executions.get());
            assertEquals(503, fixture.post("/executions/" + id + ":start", Map.of(
                    "protocolVersion", 1, "requestId", "start-v3", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "payloadJson", payload)).statusCode());
            assertEquals(0, fixture.transport.executions.get());
            HttpResponse<String> cancelled = fixture.post("/executions/" + id + ":cancel", Map.of(
                    "protocolVersion", 1, "requestId", "cancel-v3", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime"));
            assertEquals(200, cancelled.statusCode(), cancelled.body());
            var result = JSON.parseObject(cancelled.body()).getJSONObject("status").getJSONObject("result");
            assertEquals("not_started", result.getString("executionStatus"));
            assertTrue(result.getJSONArray("responseParts").isEmpty());
            assertTrue(result.containsKey("capture") && result.get("capture") == null);
        }
    }

    @Test
    void v3ReservationRejectsMixedLocalAndRemotePublicationModes() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64),
                    "runtimeProtocol", 3, "inputDigest", "b".repeat(64));
            HttpResponse<String> response = fixture.post("/executions:prepare", Map.ofEntries(
                    Map.entry("protocolVersion", 1), Map.entry("requestId", "mixed-v3"),
                    Map.entry("idempotencyKey", "mixed-v3"), Map.entry("harnessSessionId", "harness"),
                    Map.entry("runtimeSessionId", "runtime"), Map.entry("turnId", "turn"),
                    Map.entry("toolCallId", "call"), Map.entry("requestDigest", "sha256:" + "a".repeat(64)),
                    Map.entry("toolProtocol", "v3"), Map.entry("publicationId", "pub-1"),
                    Map.entry("reference", reference)));
            assertEquals(400, response.statusCode(), response.body());
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    @Test
    void prepareRejectsRetiredPrivateCsiInlineFields() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            for (Map<String, Object> extra : List.<Map<String, Object>>of(
                    Map.of("inputBytesBase64", "e30=", "toolDefinitionBytesBase64", "e30="),
                    Map.of("inputBytesBase64", "e30="),
                    Map.of("toolDefinitionBytesBase64", "e30="),
                    Map.of("toolProtocol", "v3", "publicationId", "pub-1",
                            "inputBytesBase64", "e30="))) {
                Map<String, Object> body = new java.util.LinkedHashMap<>(Map.ofEntries(
                        Map.entry("protocolVersion", 1), Map.entry("requestId", "csi-prepare"),
                        Map.entry("idempotencyKey", "csi-prepare"), Map.entry("harnessSessionId", "harness"),
                        Map.entry("runtimeSessionId", "runtime"), Map.entry("turnId", "turn"),
                        Map.entry("toolCallId", "call"), Map.entry("requestDigest", "sha256:" + "a".repeat(64)),
                        Map.entry("reference", reference)));
                body.putAll(extra);
                HttpResponse<String> response = fixture.post("/executions:prepare", body);
                assertEquals(400, response.statusCode(), response.body());
                assertTrue(response.body().contains("runtime_broker_csi_removed"), response.body());
            }
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    @Test
    void readBatchStaysRetiredAsNotImplemented() throws Exception {
        try (Fixture fixture = new Fixture()) {
            HttpResponse<String> response = fixture.post("/executions:read-batch",
                    Map.of("protocolVersion", 1, "harnessSessionId", "harness"));
            assertEquals(501, response.statusCode(), response.body());
            assertTrue(response.body().contains("runtime_broker_csi_removed"), response.body());
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    @Test
    void v3InstallsOneGrantAndReconcilesTheOriginalFinishedResult() throws Exception {
        try (Fixture fixture = new Fixture(true)) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"printf hi\"}}";
            String exact = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            String canonical = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest("{\"command\":\"printf hi\"}".getBytes(StandardCharsets.UTF_8)));
            HttpResponse<String> reserved = fixture.post("/executions:prepare", Map.ofEntries(
                    Map.entry("protocolVersion", 1), Map.entry("requestId", "prepare-v3"),
                    Map.entry("idempotencyKey", "v3-key"), Map.entry("harnessSessionId", "harness"),
                    Map.entry("runtimeSessionId", "runtime"), Map.entry("turnId", "turn"),
                    Map.entry("toolCallId", "call"), Map.entry("requestDigest", exact),
                    Map.entry("toolProtocol", "v3"), Map.entry("publicationId", "pub-1"),
                    Map.entry("reference", Map.of("sessionId", "runtime", "promptId", "turn",
                            "callId", "call", "argsDigest", canonical))));
            assertEquals(200, reserved.statusCode(), reserved.body());
            String id = JSON.parseObject(reserved.body()).getString("executionCallId");
            Map<String, Object> start = Map.of("protocolVersion", 1, "requestId", "start-v3",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime",
                    "payloadJson", payload, "publicationId", "pub-1", "publicationToken", "token");
            assertEquals(200, fixture.post("/executions/" + id + ":start", start).statusCode());
            for (int attempt = 0; attempt < 50 && !fixture.service.getExecution("harness", "runtime", id)
                    .toCompletableFuture().join().isSettled(); attempt++) {
                Thread.sleep(20);
            }
            assertTrue(fixture.service.getExecution("harness", "runtime", id)
                    .toCompletableFuture().join().isSettled());
            assertEquals(1, fixture.transport.installs.get());
            assertEquals(1, fixture.transport.v3Executions.get());
            assertEquals(200, fixture.post("/executions/" + id + ":start", start).statusCode());
            assertEquals(1, fixture.transport.v3Executions.get());
            Map<String, Object> changedGrant = new java.util.HashMap<>(start);
            changedGrant.put("publicationToken", "other-token");
            assertEquals(409, fixture.post("/executions/" + id + ":start", changedGrant).statusCode());
        }
    }

    @Test
    void nonRetryableV3DispatchOrStatusStopsWithoutRepeatedPolling() throws Exception {
        for (boolean dispatchUnsupported : new boolean[] {true, false}) {
            try (Fixture fixture = new Fixture(true)) {
                fixture.transport.v3Unsupported = dispatchUnsupported;
                fixture.transport.v3StatusUnsupported = !dispatchUnsupported;
                fixture.transport.v3RefusalStatus = 409;
                fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
                String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"printf hi\"}}";
                String exact = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                        .digest(payload.getBytes(StandardCharsets.UTF_8)));
                String canonical = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                        .digest("{\"command\":\"printf hi\"}".getBytes(StandardCharsets.UTF_8)));
                HttpResponse<String> reserved = fixture.post("/executions:prepare", Map.ofEntries(
                        Map.entry("protocolVersion", 1), Map.entry("requestId", "prepare-v3"),
                        Map.entry("idempotencyKey", "v3-key"), Map.entry("harnessSessionId", "harness"),
                        Map.entry("runtimeSessionId", "runtime"), Map.entry("turnId", "turn"),
                        Map.entry("toolCallId", "call"), Map.entry("requestDigest", exact),
                        Map.entry("toolProtocol", "v3"), Map.entry("publicationId", "pub-1"),
                        Map.entry("reference", Map.of("sessionId", "runtime", "promptId", "turn",
                                "callId", "call", "argsDigest", canonical))));
                assertEquals(200, reserved.statusCode(), reserved.body());
                String id = JSON.parseObject(reserved.body()).getString("executionCallId");
                HttpResponse<String> start = fixture.post("/executions/" + id + ":start", Map.of(
                        "protocolVersion", 1, "requestId", "start-v3", "harnessSessionId", "harness",
                        "runtimeSessionId", "runtime", "payloadJson", payload,
                        "publicationId", "pub-1", "publicationToken", "token"));
                assertEquals(409, start.statusCode(), start.body());
                assertTrue(start.body().contains("runtime_broker_execution_unknown"), start.body());
                ToolExecutionRecord execution = fixture.service.getExecution("harness", "runtime", id)
                        .toCompletableFuture().join();
                for (int attempt = 0; attempt < 50 && execution.getState() != ToolExecutionRecord.State.UNKNOWN;
                        attempt++) {
                    Thread.sleep(20);
                    execution = fixture.service.getExecution("harness", "runtime", id)
                            .toCompletableFuture().join();
                }
                assertEquals(ToolExecutionRecord.State.UNKNOWN, execution.getState());
                assertEquals(dispatchUnsupported ? 0 : 1, fixture.transport.v3StatusCalls.get());
            }
        }
    }

    @Test
    void immediateExecutionRejectsDeferredReferencesBeforeDispatch() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.transport.fail = false;
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            Map<String, Object> deferred = new java.util.HashMap<>(reference());
            deferred.put("dispatchMode", "deferred");
            HttpResponse<String> response = fixture.post("/executions", Map.of(
                    "protocolVersion", 1, "requestId", "bypass", "idempotencyKey", "fresh-key",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime",
                    "turnId", "turn", "toolCallId", "call", "requestDigest", "digest", "reference", deferred));
            assertEquals(400, response.statusCode(), response.body());
            assertTrue(response.body().contains("runtime_reference_invalid"), response.body());
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    @Test
    void providerStartTheWorkerNeverBeganStaysUnknownForTheCaller() throws Exception {
        // Provider references carry a UUID Runtime Session id.
        String runtime = "550e8400-e29b-41d4-a716-446655440303";
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", runtime, "bootstrap").toCompletableFuture().join();
            Map<String, Object> reference = Map.of("sessionId", runtime, "promptId", "turn",
                    "callId", "worker-call", "capabilityDigest", "a".repeat(64),
                    "policyRevision", "policy", "invocationId", "invocation", "argsDigest", "b".repeat(64));
            String id = fixture.service.prepareExecution("harness", runtime, "provider", reference)
                    .toCompletableFuture().join().getExecutionCallId();
            Map<String, Object> start = Map.of("protocolVersion", 1, "requestId", "start",
                    "harnessSessionId", "harness", "runtimeSessionId", runtime);
            // The worker refused the execute: it still holds the call as prepared.
            fixture.transport.runtimeStatus = Map.of("state", "prepared");
            for (int attempt = 0; attempt < 2; attempt++) {
                HttpResponse<String> started = fixture.post("/executions/" + id + ":start", start);
                assertEquals(409, started.statusCode(), started.body());
                assertEquals("runtime_broker_execution_unknown",
                        JSON.parseObject(started.body()).getString("code"));
            }
            // The cancel route shares the envelope: the call never started,
            // but the physical cancellation still reaches the worker.
            HttpResponse<String> cancelled = fixture.post("/executions/" + id + ":cancel", Map.of(
                    "protocolVersion", 1, "requestId", "cancel", "harnessSessionId", "harness",
                    "runtimeSessionId", runtime));
            assertEquals(409, cancelled.statusCode(), cancelled.body());
            assertEquals("runtime_broker_execution_unknown",
                    JSON.parseObject(cancelled.body()).getString("code"));
            assertEquals(1, fixture.transport.cancellations.get());
            HttpRequest read = HttpRequest.newBuilder(fixture.uri("/executions/" + id
                    + "?requestId=read&harnessSessionId=harness&runtimeSessionId=" + runtime))
                    .header("Authorization", "Bearer secret").GET().build();
            assertEquals(409, fixture.client.send(read, HttpResponse.BodyHandlers.ofString()).statusCode());
            assertEquals(1, fixture.transport.executions.get());
        }
    }

    @Test
    void providerObservesTheOriginalExecutionAfterResponseLoss() throws Exception {
        // Provider references carry a UUID Runtime Session id.
        String runtime = "550e8400-e29b-41d4-a716-446655440302";
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", runtime, "bootstrap").toCompletableFuture().join();
            Map<String, Object> reference = Map.of("sessionId", runtime, "promptId", "turn",
                    "callId", "worker-call", "capabilityDigest", "a".repeat(64),
                    "policyRevision", "policy", "invocationId", "invocation", "argsDigest", "b".repeat(64));
            String id = fixture.service.prepareExecution("harness", runtime, "provider", reference)
                    .toCompletableFuture().join().getExecutionCallId();
            Map<String, Object> start = Map.of("protocolVersion", 1, "requestId", "start",
                    "harnessSessionId", "harness", "runtimeSessionId", runtime);
            // The worker ran the call, but its execute answer is lost.
            fixture.transport.runtimeStatus = Map.of("state", "executing");
            HttpResponse<String> started = fixture.post("/executions/" + id + ":start", start);
            assertEquals(200, started.statusCode(), started.body());
            assertEquals("executing", JSON.parseObject(started.body()).getJSONObject("status").getString("state"));
            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    fixture.service.getExecution("harness", runtime, id).toCompletableFuture().join().getState());
            HttpResponse<String> repeated = fixture.post("/executions/" + id + ":start", start);
            assertEquals(200, repeated.statusCode(), repeated.body());
            assertEquals("executing", JSON.parseObject(repeated.body()).getJSONObject("status").getString("state"));
            // Its retained result settles the execution without a second dispatch.
            fixture.transport.runtimeStatus = Map.of("state", "settled",
                    "result", Map.of("executionStatus", "success"));
            awaitObservationCooldown();
            HttpRequest read = HttpRequest.newBuilder(fixture.uri("/executions/" + id
                    + "?requestId=read&harnessSessionId=harness&runtimeSessionId=" + runtime))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> settled = fixture.client.send(read, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, settled.statusCode(), settled.body());
            assertEquals("settled", JSON.parseObject(settled.body()).getJSONObject("status").getString("state"));
            assertEquals(ToolExecutionRecord.State.SETTLED,
                    fixture.service.getExecution("harness", runtime, id).toCompletableFuture().join().getState());
            assertEquals(1, fixture.transport.executions.get());
        }
    }

    @Test
    void startResponsesNeverServeTheCooldownCache() throws Exception {
        String runtime = "550e8400-e29b-41d4-a716-446655440305";
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", runtime, "bootstrap")
                    .toCompletableFuture().join();
            Map<String, Object> reference = Map.of("sessionId", runtime,
                    "promptId", "turn", "callId", "worker-call",
                    "capabilityDigest", "a".repeat(64), "policyRevision",
                    "policy", "invocationId", "invocation", "argsDigest",
                    "b".repeat(64));
            String id = fixture.service.prepareExecution("harness", runtime,
                    "provider", reference).toCompletableFuture().join()
                    .getExecutionCallId();
            Map<String, Object> start = Map.of("protocolVersion", 1,
                    "requestId", "start", "harnessSessionId", "harness",
                    "runtimeSessionId", runtime);
            // The worker ran the call, but its execute answer is lost.
            fixture.transport.runtimeStatus = Map.of("state", "executing");
            assertEquals(200, fixture.post("/executions/" + id + ":start",
                    start).statusCode());
            // A cooled GET stamps the "executing" answer.
            HttpRequest read = HttpRequest.newBuilder(fixture.uri(
                    "/executions/" + id
                            + "?requestId=read&harnessSessionId=harness&runtimeSessionId="
                            + runtime))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> executing = fixture.client.send(read,
                    HttpResponse.BodyHandlers.ofString());
            assertEquals(200, executing.statusCode(), executing.body());
            assertEquals("executing", JSON.parseObject(executing.body())
                    .getJSONObject("status").getString("state"));
            // The worker finishes inside the cooldown window; a :start
            // retry must answer from the Runtime, not the cache.
            fixture.transport.runtimeStatus = Map.of("state", "settled",
                    "result", Map.of("executionStatus", "success"));
            HttpResponse<String> retried = fixture.post("/executions/" + id
                    + ":start", start);
            assertEquals(200, retried.statusCode(), retried.body());
            assertEquals("settled", JSON.parseObject(retried.body())
                    .getJSONObject("status").getString("state"),
                    "a mutation response must not serve the cooldown cache");
        }
    }

    @Test
    void providerCancelsTheOriginalExecutionAfterResponseLoss() throws Exception {
        // Provider references carry a UUID Runtime Session id.
        String runtime = "550e8400-e29b-41d4-a716-446655440303";
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", runtime, "bootstrap").toCompletableFuture().join();
            Map<String, Object> reference = Map.of("sessionId", runtime, "promptId", "turn",
                    "callId", "worker-call", "capabilityDigest", "a".repeat(64),
                    "policyRevision", "policy", "invocationId", "invocation", "argsDigest", "b".repeat(64));
            String id = fixture.service.prepareExecution("harness", runtime, "provider", reference)
                    .toCompletableFuture().join().getExecutionCallId();
            // The worker started the call, but its execute answer is lost.
            fixture.service.startExecution("harness", runtime, id).toCompletableFuture().join();
            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    fixture.service.getExecution("harness", runtime, id).toCompletableFuture().join().getState());
            fixture.transport.runtimeStatus = Map.of("state", "cancel_requested");
            HttpResponse<String> cancelling = fixture.post("/executions/" + id + ":cancel", Map.of(
                    "protocolVersion", 1, "requestId", "cancel", "harnessSessionId", "harness",
                    "runtimeSessionId", runtime));
            assertEquals(200, cancelling.statusCode(), cancelling.body());
            assertEquals("cancel_requested",
                    JSON.parseObject(cancelling.body()).getJSONObject("status").getString("state"));
            // The cancellation reached the worker still running the call.
            assertEquals(1, fixture.transport.cancellations.get());
            fixture.transport.runtimeStatus = Map.of("state", "settled",
                    "result", Map.of("executionStatus", "cancelled"));
            awaitObservationCooldown();
            HttpRequest read = HttpRequest.newBuilder(fixture.uri("/executions/" + id
                    + "?requestId=read&harnessSessionId=harness&runtimeSessionId=" + runtime))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> settled = fixture.client.send(read, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, settled.statusCode(), settled.body());
            assertEquals("settled", JSON.parseObject(settled.body()).getJSONObject("status").getString("state"));
            assertEquals("cancelled", fixture.service.getExecution("harness", runtime, id)
                    .toCompletableFuture().join().getExecutionStatus());
            assertEquals(1, fixture.transport.executions.get());
        }
    }

    @Test
    void v3UsesSavedSelectionAndObservesTheOriginalExecutionAfterResponseLoss() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            HttpResponse<String> registered = fixture.post("/tool-sessions/runtime:publisher", Map.of(
                    "protocolVersion", 1, "requestId", "register", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "publisher", Map.of("url", "http://127.0.0.1:1234/internal/hosted-shell-publisher/v1",
                            "token", "a".repeat(43))));
            assertEquals(200, registered.statusCode(), registered.body());
            assertEquals("1", JSON.parseObject(registered.body()).getString("bindingGeneration"));
            String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"printf hello\"}}";
            String digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn", "callId", "worker-call",
                    "argsDigest", digest, "runtimeProtocol", 3, "inputDigest", "b".repeat(64));
            ToolExecutionRecord reserved = fixture.service.prepareExecution("harness", "runtime", "v3", reference)
                    .toCompletableFuture().join();
            assertThrows(RuntimeBrokerException.class,
                    () -> fixture.service.createExecution("harness", "runtime", "bypass", reference));
            String id = reserved.getExecutionCallId();
            fixture.service.startExecution("harness", "runtime", id, payload).toCompletableFuture().join();
            assertEquals(id, fixture.transport.lastReference.get("executionCallId"));
            ToolExecutionRecord unknown = fixture.service.getExecution("harness", "runtime", id).toCompletableFuture().join();
            assertEquals(ToolExecutionRecord.State.UNKNOWN, unknown.getState());
            assertTrue(!unknown.getReference().containsKey("executionCallId"));
            String route = "/executions/" + id + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime";
            HttpRequest request = HttpRequest.newBuilder(fixture.uri(route)).header("Authorization", "Bearer secret").GET().build();
            assertEquals(409, fixture.client.send(request, HttpResponse.BodyHandlers.ofString()).statusCode());
            fixture.transport.runtimeStatus = Map.of("state", "prepared");
            awaitObservationCooldown();
            HttpResponse<String> prepared = fixture.client.send(request, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, prepared.statusCode(), prepared.body());
            assertEquals("prepared", JSON.parseObject(prepared.body()).getJSONObject("status").getString("state"));
            assertEquals(Set.of("state", "cancelRequested", "lastSeq", "firstAvailableSeq", "progressGap", "progress"),
                    JSON.parseObject(prepared.body()).getJSONObject("status").keySet());
            HttpResponse<String> repeatedStart = fixture.post("/executions/" + id + ":start", Map.of(
                    "protocolVersion", 1, "requestId", "repeat", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "payloadJson", payload));
            assertEquals(200, repeatedStart.statusCode(), repeatedStart.body());
            assertEquals("prepared", JSON.parseObject(repeatedStart.body()).getJSONObject("status").getString("state"));
            assertEquals(1, fixture.transport.executions.get());
            fixture.transport.runtimeStatus = Map.of("state", "executing");
            awaitObservationCooldown();
            HttpResponse<String> running = fixture.client.send(request, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, running.statusCode(), running.body());
            assertEquals("executing", JSON.parseObject(running.body()).getJSONObject("status").getString("state"));
            assertEquals(Set.of("state", "cancelRequested", "lastSeq", "firstAvailableSeq", "progressGap", "progress"),
                    JSON.parseObject(running.body()).getJSONObject("status").keySet());
            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    fixture.service.getExecution("harness", "runtime", id).toCompletableFuture().join().getState());
            fixture.transport.runtimeStatus = Map.of("state", "cancel_requested");
            // A mutation's response never serves the cooldown cache, so no
            // wait is needed before this cancel.
            HttpResponse<String> cancelling = fixture.post("/executions/" + id + ":cancel", Map.of(
                    "protocolVersion", 1, "requestId", "cancel", "harnessSessionId", "harness", "runtimeSessionId", "runtime"));
            assertEquals(200, cancelling.statusCode(), cancelling.body());
            assertEquals("cancel_requested", JSON.parseObject(cancelling.body()).getJSONObject("status").getString("state"));
            assertEquals(Set.of("state", "cancelRequested", "lastSeq", "firstAvailableSeq", "progressGap", "progress"),
                    JSON.parseObject(cancelling.body()).getJSONObject("status").keySet());
            assertTrue(JSON.parseObject(cancelling.body()).getJSONObject("status").getBooleanValue("cancelRequested"));
            assertEquals(1, fixture.transport.cancellations.get());
            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    fixture.service.getExecution("harness", "runtime", id).toCompletableFuture().join().getState());
            fixture.transport.runtimeStatus = Map.of("state", "settled", "result", Map.of("executionStatus", "cancelled"));
            awaitObservationCooldown();
            HttpResponse<String> settled = fixture.client.send(request, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, settled.statusCode(), settled.body());
            assertEquals("settled", JSON.parseObject(settled.body()).getJSONObject("status").getString("state"));
            HttpResponse<String> acknowledged = fixture.post("/executions/" + id + ":acknowledge", Map.of(
                    "protocolVersion", 1, "requestId", "ack", "harnessSessionId", "harness", "runtimeSessionId", "runtime",
                    "receipt", Map.of("executionCallId", id)));
            assertEquals(200, acknowledged.statusCode(), acknowledged.body());
            assertTrue(JSON.parseObject(acknowledged.body()).getBooleanValue("acknowledged"));
            assertEquals(1, fixture.transport.executions.get());
        }
    }

    @Test
    void v3PreparedCancellationNeverStartsAndCarriesNoCapture() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            ToolExecutionRecord record = fixture.service.prepareExecution("harness", "runtime", "v3-cancel",
                    Map.of("sessionId", "runtime", "promptId", "turn", "callId", "worker-call",
                            "argsDigest", "sha256:" + "a".repeat(64), "runtimeProtocol", 3, "inputDigest", "b".repeat(64)))
                    .toCompletableFuture().join();
            HttpResponse<String> cancelled = fixture.post("/executions/" + record.getExecutionCallId() + ":cancel", Map.of(
                    "protocolVersion", 1, "requestId", "cancel", "harnessSessionId", "harness", "runtimeSessionId", "runtime"));
            assertEquals(200, cancelled.statusCode(), cancelled.body());
            var result = JSON.parseObject(cancelled.body()).getJSONObject("status").getJSONObject("result");
            assertEquals("not_started", result.get("executionStatus"));
            assertTrue(result.containsKey("capture"), cancelled.body());
            assertEquals(null, result.get("capture"));
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    @Test
    void cancelPreparedWorkNeverInvokesTransport() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"write_file\",\"input\":{}}";
            String digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            ToolExecutionRecord record = fixture.service.prepareExecution("harness", "runtime", "key",
                    Map.of("sessionId", "runtime", "promptId", "turn", "callId", "call", "argsDigest", digest))
                    .toCompletableFuture().join();
            fixture.service.cancelExecution("harness", "runtime", record.getExecutionCallId()).toCompletableFuture().join();
            assertTrue(fixture.service.startExecution("harness", "runtime", record.getExecutionCallId(), payload)
                    .toCompletableFuture().join().isSettled());
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    @Test
    void rejectsExtraReserveFieldsBeforeWritingAReservation() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String digest = "sha256:" + "a".repeat(64);
            HttpResponse<String> response = fixture.post("/executions:prepare", Map.of(
                    "protocolVersion", 1, "requestId", "prepare", "idempotencyKey", "key",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime", "turnId", "turn",
                    "toolCallId", "call", "requestDigest", digest,
                    "reference", Map.of("sessionId", "runtime", "promptId", "turn",
                            "callId", "call", "argsDigest", digest), "extra", true));
            assertEquals(400, response.statusCode(), response.body());
            assertTrue(response.body().contains("runtime_broker_invalid_request"), response.body());
            assertNull(fixture.executions.findByIdempotencyKey("key"));
            assertFalse(fixture.executions.hasActiveByRuntimeSession("runtime"));
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    @Test
    void rejectsPayloadBearingReserveReferencesBeforeWritingAReservation() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String digest = "sha256:" + "a".repeat(64);
            // The extra field rides inside the reference, so the request passes the
            // envelope shape and envelope/reference equality checks and is refused by
            // the service's own reference-shape check.
            Map<String, Object> reference = new HashMap<>(Map.of("sessionId", "runtime",
                    "promptId", "turn", "callId", "call", "argsDigest", digest));
            reference.put("input", Map.of());
            HttpResponse<String> response = fixture.post("/executions:prepare", Map.of(
                    "protocolVersion", 1, "requestId", "prepare", "idempotencyKey", "key",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime", "turnId", "turn",
                    "toolCallId", "call", "requestDigest", digest, "reference", reference));
            assertEquals(400, response.statusCode(), response.body());
            assertTrue(response.body().contains("runtime_reference_invalid"), response.body());
            assertNull(fixture.executions.findByIdempotencyKey("key"));
            assertFalse(fixture.executions.hasActiveByRuntimeSession("runtime"));
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    @Test
    void rejectsANonStringStartPayloadBeforeTouchingTheReservation() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.transport.fail = false;
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"write_file\",\"input\":{}}";
            String digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            ToolExecutionRecord reserved = fixture.service.prepareExecution("harness", "runtime", "key",
                    Map.of("sessionId", "runtime", "promptId", "turn", "callId", "call", "argsDigest", digest))
                    .toCompletableFuture().join();
            Map<String, Object> body = new HashMap<>(Map.of("protocolVersion", 1, "requestId", "start",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime"));
            body.put("payloadJson", 123);
            HttpResponse<String> response = fixture.post(
                    "/executions/" + reserved.getExecutionCallId() + ":start", body);
            assertEquals(400, response.statusCode(), response.body());
            assertTrue(response.body().contains("runtime_payload_invalid"), response.body());
            assertUnchanged(reserved, fixture.executions.findByExecutionCallId(reserved.getExecutionCallId()));
            assertEquals(ToolExecutionRecord.State.PREPARED, reserved.getState());
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    @Test
    void rejectsExtraStartFieldsBeforeChangingTheReservationOrDispatching() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.transport.fail = false;
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"write_file\",\"input\":{}}";
            String digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            ToolExecutionRecord reserved = fixture.service.prepareExecution("harness", "runtime", "key",
                    Map.of("sessionId", "runtime", "promptId", "turn", "callId", "call", "argsDigest", digest))
                    .toCompletableFuture().join();
            HttpResponse<String> response = fixture.post("/executions/" + reserved.getExecutionCallId() + ":start",
                    Map.of("protocolVersion", 1, "requestId", "start", "harnessSessionId", "harness",
                            "runtimeSessionId", "runtime", "payloadJson", payload, "extra", true));
            assertEquals(400, response.statusCode(), response.body());
            assertTrue(response.body().contains("runtime_broker_invalid_request"), response.body());
            assertUnchanged(reserved, fixture.executions.findByExecutionCallId(reserved.getExecutionCallId()));
            assertEquals(ToolExecutionRecord.State.PREPARED, reserved.getState());
            assertEquals(0, reserved.getDispatchGeneration());
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    @Test
    void rejectsUnknownControlFieldsBeforeCallingTheTransport() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            HttpResponse<String> response = fixture.post("/tool-sessions/runtime/control", Map.of(
                    "protocolVersion", 1, "requestId", "control", "harnessSessionId", "harness",
                    "operation", Map.of("kind", "manifest", "extra", true)));
            assertEquals(400, response.statusCode(), response.body());
            assertTrue(response.body().contains("runtime_control_operation_invalid"), response.body());
            assertFalse(fixture.executions.hasActiveByRuntimeSession("runtime"));
            assertEquals(0, fixture.transport.controls.get());
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    @Test
    void rejectsForeignHistoryOwnersBeforeCallingTheTransport() throws Exception {
        try (Fixture fixture = new Fixture()) {
            String harness = "550e8400-e29b-41d4-a716-446655440301";
            String runtime = "550e8400-e29b-41d4-a716-446655440302";
            fixture.service.acquire(harness, runtime, "bootstrap").toCompletableFuture().join();
            for (String owner : new String[] {"ownerSessionId", "ownerRuntimeSessionId"}) {
                Map<String, Object> binding = new java.util.LinkedHashMap<>(Map.of(
                        "ownerSessionId", harness, "ownerRuntimeSessionId", runtime,
                        "executionCwd", "/workspace", "snapshots", java.util.List.of()));
                binding.put(owner, "550e8400-e29b-41d4-a716-446655440303");
                HttpResponse<String> response = fixture.post("/tool-sessions/" + runtime + "/control", Map.of(
                        "protocolVersion", 1, "requestId", "control", "harnessSessionId", harness,
                        "operation", Map.of("kind", "bind-history", "binding", binding)));
                assertEquals(400, response.statusCode(), response.body());
                assertTrue(response.body().contains("runtime_control_operation_invalid"), response.body());
                assertFalse(fixture.executions.hasActiveByRuntimeSession(runtime));
                assertEquals(0, fixture.transport.controls.get());
                assertEquals(0, fixture.transport.executions.get());
            }
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    public void answersAStoreFailureAsRetryableServiceUnavailable() throws Exception {
        var innerSource = new org.h2.jdbcx.JdbcDataSource();
        innerSource.setURL("jdbc:h2:mem:broker-http-store-outage-" + java.util.UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(innerSource);
        ToolExecutionRepository inner = new JdbcToolExecutionRepository(innerSource);
        AtomicBoolean failing = new AtomicBoolean(true);
        AtomicReference<String> failingMethod = new AtomicReference<>("findByIdempotencyKey");
        AtomicReference<Throwable> outage = new AtomicReference<>(
                JdbcRepositorySupport.failure(new java.sql.SQLException("simulated outage")));
        List<String> intercepted = java.util.Collections.synchronizedList(
                new java.util.ArrayList<>());
        ToolExecutionRepository gate = (ToolExecutionRepository) Proxy.newProxyInstance(
                RuntimeBrokerHttpControllerTest.class.getClassLoader(),
                new Class<?>[] { ToolExecutionRepository.class },
                (proxy, method, args) -> {
                    if (failing.get() && failingMethod.get().equals(method.getName())) {
                        intercepted.add(method.getName());
                        throw outage.get();
                    }
                    try {
                        return method.invoke(inner, args);
                    } catch (java.lang.reflect.InvocationTargetException failure) {
                        throw failure.getCause();
                    }
                });
        // The JDBC admission guard writes the reservation in its own transaction
        // on the binding DataSource, so the write outage is injected there while
        // the gate keeps reading the healthy store. Both share one database.
        AtomicBoolean writeOutage = new AtomicBoolean();
        javax.sql.DataSource guardedSource = (javax.sql.DataSource) Proxy.newProxyInstance(
                RuntimeBrokerHttpControllerTest.class.getClassLoader(),
                new Class<?>[] { javax.sql.DataSource.class },
                (proxy, method, args) -> {
                    if (writeOutage.get() && method.getName().equals("getConnection")) {
                        throw new java.sql.SQLException("simulated write outage");
                    }
                    try {
                        return method.invoke(innerSource, args);
                    } catch (java.lang.reflect.InvocationTargetException failure) {
                        throw failure.getCause();
                    }
                });
        var scope = new RuntimeScope("tenant", "workspace", "generation",
                "/workspace", "capability", "workspace");
        var healthyBindings = new JdbcRuntimeBindingRepository(innerSource,
                new AesGcmSecretProtector("test", new byte[32]));
        var healthySessions = new JdbcRuntimeSessionRepository(innerSource);
        var guardedBindings = new JdbcRuntimeBindingRepository(guardedSource,
                new AesGcmSecretProtector("test", new byte[32]));
        var guardedSessions = new JdbcRuntimeSessionRepository(guardedSource);
        var guardedExecutions = new JdbcToolExecutionRepository(guardedSource);
        RuntimeBindingRepository bindings = new GuardedAdmissionBindings(
                healthyBindings, guardedBindings, guardedSessions, guardedExecutions);
        var service = new RuntimeBrokerService(
                id -> CompletableFuture.completedFuture(scope),
                new StaticRuntimeProvisioner(new RuntimeLease("instance",
                        URI.create("http://127.0.0.1:1234"), "token", "lease", 1)),
                new FailingTransport(), bindings, healthySessions, gate,
                "broker", Duration.ofMinutes(1), Duration.ofMinutes(1));
        String digest = "sha256:" + "b".repeat(64);
        Map<String, Object> body = Map.of(
                "protocolVersion", 1, "requestId", "prepare", "idempotencyKey", "key",
                "harnessSessionId", "harness", "runtimeSessionId", "runtime", "turnId", "turn",
                "toolCallId", "call", "requestDigest", digest,
                "reference", Map.of("sessionId", "runtime", "promptId", "turn",
                        "callId", "call", "argsDigest", digest));
        try (Fixture fixture = new Fixture(service)) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            HttpResponse<String> response = fixture.post("/executions:prepare", body);
            assertEquals(503, response.statusCode(), response.body());
            var errorBody = JSON.parseObject(response.body());
            assertEquals("runtime_broker_store_unavailable", errorBody.getString("code"));
            assertTrue(errorBody.getBooleanValue("retryable"));
            // The outage wrote nothing: no reservation survives a failed prepare.
            assertNull(inner.findByIdempotencyKey("key"));
            // The retry is safe: the same idempotency key lands once the store answers again.
            failing.set(false);
            Map<String, Object> retryBody = new HashMap<>(body);
            retryBody.put("requestId", "retry");
            HttpResponse<String> retried = fixture.post("/executions:prepare", retryBody);
            assertEquals(200, retried.statusCode(), retried.body());
            String executionCallId = JSON.parseObject(retried.body()).getString("executionCallId");
            ToolExecutionRecord landed = inner.findByIdempotencyKey("key");
            assertEquals(executionCallId, landed.getExecutionCallId());
            // Every route that reads the execution store maps the same outage
            // class the same way: read, start (both variants), cancel, and
            // acknowledge.
            failingMethod.set("findByExecutionCallId");
            failing.set(true);
            HttpRequest read = HttpRequest.newBuilder(fixture.uri("/executions/" + executionCallId
                            + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime"))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> readResponse = fixture.client.send(read, HttpResponse.BodyHandlers.ofString());
            assertEquals(503, readResponse.statusCode(), readResponse.body());
            var readError = JSON.parseObject(readResponse.body());
            assertEquals("runtime_broker_store_unavailable", readError.getString("code"));
            assertTrue(readError.getBooleanValue("retryable"));
            for (Map<String, Object> startBody : List.<Map<String, Object>>of(
                    Map.of("protocolVersion", 1, "requestId", "start",
                            "harnessSessionId", "harness", "runtimeSessionId", "runtime"),
                    Map.of("protocolVersion", 1, "requestId", "start-payload",
                            "harnessSessionId", "harness", "runtimeSessionId", "runtime",
                            "payloadJson", "{\"toolName\":\"write_file\",\"input\":{}}"))) {
                HttpResponse<String> started = fixture.post(
                        "/executions/" + executionCallId + ":start", startBody);
                assertEquals(503, started.statusCode(), started.body());
                var startError = JSON.parseObject(started.body());
                assertEquals("runtime_broker_store_unavailable", startError.getString("code"));
                assertTrue(startError.getBooleanValue("retryable"));
            }
            HttpResponse<String> cancelled = fixture.post(
                    "/executions/" + executionCallId + ":cancel", Map.of(
                            "protocolVersion", 1, "requestId", "cancel",
                            "harnessSessionId", "harness", "runtimeSessionId", "runtime"));
            assertEquals(503, cancelled.statusCode(), cancelled.body());
            var cancelError = JSON.parseObject(cancelled.body());
            assertEquals("runtime_broker_store_unavailable", cancelError.getString("code"));
            assertTrue(cancelError.getBooleanValue("retryable"));
            HttpResponse<String> acknowledged = fixture.post(
                    "/executions/" + executionCallId + ":acknowledge", Map.of(
                            "protocolVersion", 1, "requestId", "acknowledge",
                            "harnessSessionId", "harness", "runtimeSessionId", "runtime",
                            "receipt", Map.of("executionCallId", executionCallId)));
            assertEquals(503, acknowledged.statusCode(), acknowledged.body());
            var acknowledgeError = JSON.parseObject(acknowledged.body());
            assertEquals("runtime_broker_store_unavailable", acknowledgeError.getString("code"));
            assertTrue(acknowledgeError.getBooleanValue("retryable"));
            // A failed write maps the same way and leaves nothing behind:
            // neither the reservation a fresh prepare would create nor a
            // cancel request on the landed execution. The JDBC write is the
            // admission transaction, so its connection is what fails here.
            failing.set(false);
            writeOutage.set(true);
            Map<String, Object> writeBody = new HashMap<>(body);
            writeBody.put("requestId", "write");
            writeBody.put("idempotencyKey", "write-key");
            HttpResponse<String> unwritten = fixture.post("/executions:prepare", writeBody);
            assertEquals(503, unwritten.statusCode(), unwritten.body());
            var writeError = JSON.parseObject(unwritten.body());
            assertEquals("runtime_broker_store_unavailable", writeError.getString("code"));
            assertTrue(writeError.getBooleanValue("retryable"));
            assertNull(inner.findByIdempotencyKey("write-key"));
            writeOutage.set(false);
            failing.set(true);
            failingMethod.set("requestCancel");
            HttpResponse<String> uncancelled = fixture.post(
                    "/executions/" + executionCallId + ":cancel", Map.of(
                            "protocolVersion", 1, "requestId", "cancel-write",
                            "harnessSessionId", "harness", "runtimeSessionId", "runtime"));
            assertEquals(503, uncancelled.statusCode(), uncancelled.body());
            var cancelWriteError = JSON.parseObject(uncancelled.body());
            assertEquals("runtime_broker_store_unavailable", cancelWriteError.getString("code"));
            assertTrue(cancelWriteError.getBooleanValue("retryable"));
            assertUnchanged(landed, inner.findByExecutionCallId(executionCallId));
            // A permanent invariant violation is not a store outage: it keeps
            // the non-retryable 500 the HTTP layer gives any other failure.
            outage.set(assertThrows(IllegalStateException.class,
                    () -> new AesGcmSecretProtector("ring-closed-2026", new byte[32])
                            .unprotect("context", new ProtectedSecret("legacy", "unused"))));
            failingMethod.set("findByIdempotencyKey");
            Map<String, Object> invariantBody = new HashMap<>(body);
            invariantBody.put("requestId", "invariant");
            invariantBody.put("idempotencyKey", "invariant-key");
            HttpResponse<String> invariant = fixture.post("/executions:prepare", invariantBody);
            assertEquals(500, invariant.statusCode(), invariant.body());
            var invariantError = JSON.parseObject(invariant.body());
            assertEquals("runtime_broker_internal_error", invariantError.getString("code"));
            assertFalse(invariantError.getBooleanValue("retryable"));
            assertFalse(invariant.body().contains("ring-closed-2026"));
            // Nothing landed or changed while the store was failing, and the
            // gate intercepted only the intended call on each route.
            assertUnchanged(landed, inner.findByExecutionCallId(executionCallId));
            assertEquals(List.of("findByIdempotencyKey", "findByExecutionCallId",
                    "findByExecutionCallId", "findByExecutionCallId", "findByExecutionCallId",
                    "findByExecutionCallId", "requestCancel", "findByIdempotencyKey"),
                    intercepted);
            fixture.service.close();
            HttpResponse<String> closed = fixture.post("/runtimes:warm", Map.of(
                    "protocolVersion", 1, "requestId", "closed", "harnessSessionId", "harness"));
            assertEquals(503, closed.statusCode(), closed.body());
            assertEquals("runtime_broker_closed", JSON.parseObject(closed.body()).getString("code"));
        }
    }

    @Test
    void startWithAnUnencodablePayloadKeepsItsClientInputMapping() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"write_file\",\"input\":{\"x\":1e309}}";
            String digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            HttpResponse<String> reserved = fixture.post("/executions:prepare", Map.of(
                    "protocolVersion", 1, "requestId", "prepare", "idempotencyKey", "key",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime", "turnId", "turn",
                    "toolCallId", "call", "requestDigest", digest,
                    "reference", Map.of("sessionId", "runtime", "promptId", "turn",
                            "callId", "call", "argsDigest", digest)));
            assertEquals(200, reserved.statusCode(), reserved.body());
            String executionCallId = JSON.parseObject(reserved.body()).getString("executionCallId");
            HttpResponse<String> started = fixture.post("/executions/" + executionCallId + ":start", Map.of(
                    "protocolVersion", 1, "requestId", "start", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "payloadJson", payload));
            assertEquals(400, started.statusCode(), started.body());
            var error = JSON.parseObject(started.body());
            assertEquals("runtime_broker_invalid_request", error.getString("code"));
            assertFalse(error.getBooleanValue("retryable"));
        }
    }

    @Test
    void settledExecutionServesTheFullWireEnvelope() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"write_file\",\"input\":{}}";
            String digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            ToolExecutionRecord record = fixture.service.prepareExecution("harness", "runtime", "key",
                    Map.of("sessionId", "runtime", "promptId", "turn", "callId", "call", "argsDigest", digest))
                    .toCompletableFuture().join();
            fixture.service.cancelExecution("harness", "runtime", record.getExecutionCallId()).toCompletableFuture().join();
            fixture.service.startExecution("harness", "runtime", record.getExecutionCallId(), payload)
                    .toCompletableFuture().join();
            HttpRequest read = HttpRequest.newBuilder(fixture.uri("/executions/" + record.getExecutionCallId()
                            + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime"))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> settled = fixture.client.send(read, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, settled.statusCode(), settled.body());
            var body = JSON.parseObject(settled.body());
            assertEquals(Set.of("protocolVersion", "harnessSessionId", "runtimeSessionId",
                    "executionCallId", "status", "runtimeBindingId", "bindingGeneration"), body.keySet());
            assertEquals(1, body.getIntValue("protocolVersion"));
            assertEquals("harness", body.getString("harnessSessionId"));
            assertEquals("runtime", body.getString("runtimeSessionId"));
            assertEquals(record.getExecutionCallId(), body.getString("executionCallId"));
            var status = body.getJSONObject("status");
            assertEquals(Set.of("state", "cancelRequested", "lastSeq", "firstAvailableSeq", "progressGap",
                    "progress", "result"), status.keySet());
            assertEquals("settled", status.getString("state"));
            assertEquals("cancelled", status.getJSONObject("result").getString("executionStatus"));
            assertTrue(status.getBooleanValue("cancelRequested"));
            assertEquals(0, status.getLongValue("lastSeq"));
            assertEquals(0, status.getLongValue("firstAvailableSeq"));
            assertFalse(status.getBooleanValue("progressGap"));
            assertEquals(List.of(), status.getJSONArray("progress"));
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    @Test
    void settlesWithProgressSequenceGreaterThanZeroAndPinsTheGapArms() throws Exception {
        try (Fixture fixture = new Fixture()) {
            ToolExecutionRecord prepared = prepareAndAcquire(fixture);
            // Settle at sequence 7 the way runtimes carrying progress do —
            // the production settle paths keep the recorded sequence, so the
            // repository is the honest driver for a non-degenerate record.
            ToolExecutionRecord claimed = fixture.executions.claimDispatch(
                    prepared.getExecutionCallId(), "broker", Duration.ofSeconds(30));
            ToolExecutionRecord settled = fixture.executions.compareAndSet(claimed,
                    claimed.withResult(Map.of("executionStatus", "success"), 7, java.time.Instant.now()),
                    "broker", claimed.getDispatchGeneration());
            org.junit.jupiter.api.Assertions.assertNotNull(settled);
            HttpRequest read = HttpRequest.newBuilder(fixture.uri("/executions/" + prepared.getExecutionCallId()
                            + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime"))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> response = fixture.client.send(read, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, response.statusCode(), response.body());
            var status = JSON.parseObject(response.body()).getJSONObject("status");
            assertEquals("settled", status.getString("state"));
            assertEquals(7, status.getLongValue("lastSeq"));
            assertEquals(7, status.getLongValue("firstAvailableSeq"));
            assertTrue(status.getBooleanValue("progressGap"));
            assertEquals(List.of(), status.getJSONArray("progress"));
            assertEquals("success", status.getJSONObject("result").getString("executionStatus"));
        }
    }

    @Test
    void acceptsAValidProgressCursorAndServesTheFullStatus() throws Exception {
        try (Fixture fixture = new Fixture()) {
            ToolExecutionRecord prepared = prepareAndAcquire(fixture);
            ToolExecutionRecord claimed = fixture.executions.claimDispatch(
                    prepared.getExecutionCallId(), "broker", Duration.ofSeconds(30));
            ToolExecutionRecord settled = fixture.executions.compareAndSet(claimed,
                    claimed.withResult(Map.of("executionStatus", "success"), 1, java.time.Instant.now()),
                    "broker", claimed.getDispatchGeneration());
            org.junit.jupiter.api.Assertions.assertNotNull(settled);
            for (String cursor : new String[] {"0", "5"}) {
                HttpRequest request = HttpRequest.newBuilder(fixture.uri("/executions/" + prepared.getExecutionCallId()
                                + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime&afterSeq=" + cursor))
                        .header("Authorization", "Bearer secret").GET().build();
                HttpResponse<String> response = fixture.client.send(request, HttpResponse.BodyHandlers.ofString());
                assertEquals(200, response.statusCode(), response.body());
                var status = JSON.parseObject(response.body()).getJSONObject("status");
                // The cursor is validated then ignored: the full settled
                // status always comes back.
                assertEquals(Set.of("state", "cancelRequested", "lastSeq", "firstAvailableSeq", "progressGap",
                        "progress", "result"), status.keySet());
                assertEquals(1, status.getLongValue("lastSeq"));
                assertEquals(1, status.getLongValue("firstAvailableSeq"));
                assertTrue(status.getBooleanValue("progressGap"));
                assertEquals(List.of(), status.getJSONArray("progress"));
                assertEquals("success",
                        status.getJSONObject("result").getString("executionStatus"));
            }
        }
    }

    private static ToolExecutionRecord prepareAndAcquire(Fixture fixture) throws Exception {
        String digest = "sha256:" + "b".repeat(64);
        fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
        return fixture.service.prepareExecution("harness", "runtime", "key",
                Map.of("sessionId", "runtime", "promptId", "turn", "callId", "call", "argsDigest", digest))
                .toCompletableFuture().join();
    }

    @Test
    void rejectsInvalidAfterSeqAndDuplicateQueryFields() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            for (String query : new String[] {"afterSeq=abc", "afterSeq=-1"}) {
                HttpRequest request = HttpRequest.newBuilder(fixture.uri("/executions/call"
                                + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime&" + query))
                        .header("Authorization", "Bearer secret").GET().build();
                HttpResponse<String> response = fixture.client.send(request, HttpResponse.BodyHandlers.ofString());
                assertEquals(400, response.statusCode(), response.body());
                assertTrue(response.body().contains("runtime_broker_invalid_request"), response.body());
                assertTrue(response.body().contains("afterSeq must be a non-negative integer"),
                        response.body());
            }
            HttpRequest duplicate = HttpRequest.newBuilder(fixture.uri("/executions/call"
                            + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime&afterSeq=1&afterSeq=2"))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> duplicated = fixture.client.send(duplicate, HttpResponse.BodyHandlers.ofString());
            assertEquals(400, duplicated.statusCode(), duplicated.body());
            assertTrue(duplicated.body().contains("runtime_broker_invalid_request"), duplicated.body());
            assertTrue(duplicated.body().contains("duplicate fields"), duplicated.body());
        }
    }

    @Test
    void rejectsOversizedContentLengthBeforeReadingTheBody() throws Exception {
        try (Fixture fixture = new Fixture()) {
            URI baseUri = fixture.uri("/tool-sessions:acquire");
            try (java.net.Socket socket = new java.net.Socket(
                    baseUri.getHost(), baseUri.getPort())) {
                // Headers only — the body is never sent. The server must
                // reject from Content-Length alone; streaming the 9 MiB body
                // would race the close and abort the socket on Windows.
                byte[] headers = ("POST " + baseUri.getRawPath()
                        + " HTTP/1.1\r\nHost: " + baseUri.getHost() + ":"
                        + baseUri.getPort()
                        + "\r\nAuthorization: Bearer secret"
                        + "\r\nContent-Type: application/json"
                        + "\r\nContent-Length: " + (9 * 1024 * 1024)
                        + "\r\nConnection: close\r\n\r\n")
                        .getBytes(StandardCharsets.UTF_8);
                socket.getOutputStream().write(headers);
                socket.getOutputStream().flush();
                // EOF the write side: the server drains unread request bytes
                // before closing, so it must not wait for the 9 MiB body.
                socket.shutdownOutput();
                socket.setSoTimeout(30_000);
                String response = new String(
                        socket.getInputStream().readAllBytes(),
                        StandardCharsets.UTF_8);
                assertTrue(response.startsWith("HTTP/1.1 413"), response);
                assertTrue(response.contains("runtime_broker_request_too_large"),
                        response);
            }
        }
    }

    @Test
    void enforcesTheRequestLimitForChunkedBodies() throws Exception {
        try (Fixture fixture = new Fixture()) {
            for (int extra : new int[] {0, 1}) {
                byte[] body = new byte[8 * 1024 * 1024 + extra];
                java.util.Arrays.fill(body, (byte) ' ');
                HttpRequest request = HttpRequest.newBuilder(
                        fixture.uri("/tool-sessions:acquire"))
                        .header("Authorization", "Bearer secret")
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofInputStream(
                                () -> new java.io.ByteArrayInputStream(body)))
                        .build();
                HttpResponse<String> response = fixture.client.send(request,
                        HttpResponse.BodyHandlers.ofString());
                assertEquals(extra == 0 ? 400 : 413, response.statusCode(),
                        response.body());
                assertTrue(response.body().contains(extra == 0
                        ? "runtime_broker_invalid_json"
                        : "runtime_broker_request_too_large"), response.body());
            }
        }
    }

    private static Map<String, Object> reference() {
        return Map.of("sessionId", "runtime", "promptId", "turn",
                "callId", "call", "argsDigest", "digest");
    }

    /** JDBC reads deserialize a fresh record, so "unchanged" is identity+version+state. */
    private static void assertUnchanged(ToolExecutionRecord expected, ToolExecutionRecord actual) {
        assertTrue(expected.sameIdentity(actual));
        assertEquals(expected.getVersion(), actual.getVersion());
        assertEquals(expected.getState(), actual.getState());
    }

    private static void assertUnchanged(RuntimeSessionRecord expected, RuntimeSessionRecord actual) {
        assertTrue(RuntimeBrokerTestAccess.sameIdentity(expected, actual));
        assertEquals(expected.getVersion(), actual.getVersion());
        assertEquals(expected.getState(), actual.getState());
    }

    // The HTTP face's automatic observation reuses the freshest answer for
    // a short cooldown; a changed Runtime answer is observed once it lapses.
    private static void awaitObservationCooldown() throws InterruptedException {
        Thread.sleep(com.alibaba.qwen.code.runtimebroker.service.BrokerServiceTestAccess.UNKNOWN_LOOKUP_COOLDOWN.toMillis()
                + 100);
    }

    private static final class Fixture implements AutoCloseable {
        private final FailingTransport transport = new FailingTransport();
        private final HttpClient client = HttpClient.newHttpClient();
        private final ToolExecutionRepository executions;
        private final JdbcRuntimeBindingRepository bindings;
        private final RuntimeBrokerService service;
        private final RuntimeBrokerHttpControllerTestFixture server;

        private Fixture() throws Exception {
            this(false);
        }

        private Fixture(boolean v3) throws Exception {
            this(v3, null);
        }

        private Fixture(boolean v3, HarnessSessionResolver resolverOverride)
                throws Exception {
            this(v3, resolverOverride, defaultScope());
        }

        private Fixture(boolean v3, HarnessSessionResolver resolverOverride,
                RuntimeScope scope) throws Exception {
            var source = new org.h2.jdbcx.JdbcDataSource();
            source.setURL("jdbc:h2:mem:broker-http-" + java.util.UUID.randomUUID()
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
            ManagedSchema.initialize(source);
            bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
            this.executions = new JdbcToolExecutionRepository(source);
            RuntimePublicationVerifier verifier = v3 ? new RuntimePublicationVerifier() {
                @Override
                public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                        String publicationId, String token) {
                    assertEquals("pub-1", publicationId);
                    if (!"token".equals(token)) {
                        throw new RuntimeBrokerException(409, "runtime_execution_conflict",
                                "Original publication token changed", false);
                    }
                    return new RuntimePublicationGrant(publicationId, token,
                            "https://publication.example/", Map.of("sessionKey",
                                    Map.of("tenantId", "tenant", "sessionId", "harness"),
                                    "turnId", "turn", "executionCallId", execution.getExecutionCallId(),
                                    "bindingGeneration", "1"));
                }

                @Override
                public Map<String, Object> finished(ToolExecutionRecord execution) {
                    return transport.v3Executions.get() == 0 || transport.v3StatusUnsupported ? null
                            : Map.of("executionStatus", "success", "responseParts", java.util.List.of());
                }
            } : null;
            service = new RuntimeBrokerService(
                    resolverOverride != null
                            ? resolverOverride
                            : id -> CompletableFuture.completedFuture(scope),
                    new StaticRuntimeProvisioner(new RuntimeLease("instance",
                            URI.create("http://127.0.0.1:1234"), "token", "lease", 1)),
                    transport, bindings,
                    new JdbcRuntimeSessionRepository(source),
                    this.executions,
                    "broker", Duration.ofMinutes(1), Duration.ofMinutes(1), verifier);
            server = new RuntimeBrokerHttpControllerTestFixture("secret", service);
            server.start();
        }

        private Fixture(RuntimeBrokerService service) throws Exception {
            this.executions = null;
            this.bindings = null;
            this.service = service;
            server = new RuntimeBrokerHttpControllerTestFixture("secret", service);
            server.start();
        }

        private Fixture(DataSource source, RuntimeScope scope, RuntimeProvisioner provisioner, String broker)
                throws Exception {
            this(source, scope, provisioner, broker, null);
        }

        private Fixture(DataSource source, RuntimeScope scope, RuntimeProvisioner provisioner, String broker,
                RuntimePublicationVerifier verifier) throws Exception {
            bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
            executions = new JdbcToolExecutionRepository(source);
            service = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope),
                    provisioner, transport, bindings, new JdbcRuntimeSessionRepository(source),
                    executions, broker, Duration.ofMinutes(1), Duration.ofMinutes(1), verifier);
            server = new RuntimeBrokerHttpControllerTestFixture("secret", service);
            server.start();
        }

        private static RuntimeScope defaultScope() {
            return new RuntimeScope("tenant", "workspace", "generation",
                    "/workspace", "capability", "workspace");
        }

        private URI uri(String path) {
            return server.getBaseUri().resolve(RuntimeBrokerHttpControllerTestFixture.ROUTE_PREFIX + path);
        }

        private HttpResponse<String> get(String path) throws Exception {
            return client.send(HttpRequest.newBuilder(uri(path)).header("Authorization", "Bearer secret").GET().build(),
                    HttpResponse.BodyHandlers.ofString());
        }

        private HttpResponse<String> post(String path, Map<String, Object> body) throws Exception {
            return post(path, JSON.toJSONString(body));
        }

        private HttpResponse<String> post(String path, String body) throws Exception {
            return client.send(HttpRequest.newBuilder(uri(path))
                    .header("Authorization", "Bearer secret")
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(body))
                    .build(), HttpResponse.BodyHandlers.ofString());
        }

        @Override
        public void close() throws Exception {
            server.close();
            client.close();
        }
    }

    /**
     * Reads and ordinary writes stay on the healthy store, while the execution
     * admission guard runs on a same-schema DataSource whose connection can be
     * failed, so a write outage is exercised without touching the read paths.
     */
    private static final class GuardedAdmissionBindings extends DelegatingBindingRepository {
        private final JdbcRuntimeBindingRepository guarded;
        private final JdbcRuntimeSessionRepository guardedSessions;
        private final JdbcToolExecutionRepository guardedExecutions;

        GuardedAdmissionBindings(RuntimeBindingRepository healthy,
                JdbcRuntimeBindingRepository guarded,
                JdbcRuntimeSessionRepository guardedSessions,
                JdbcToolExecutionRepository guardedExecutions) {
            super(healthy);
            this.guarded = guarded;
            this.guardedSessions = guardedSessions;
            this.guardedExecutions = guardedExecutions;
        }

        @Override
        public ToolExecutionRecord admitExecution(RuntimeSessionRepository sessions,
                ToolExecutionRepository executions, ToolExecutionRecord candidate) {
            return guarded.admitExecution(guardedSessions, guardedExecutions, candidate);
        }
    }

    private static final class FailingTransport implements RuntimeTransport {
        private final AtomicInteger acquisitions = new AtomicInteger();
        private final AtomicReference<String> inventoryBinding = new AtomicReference<>();

        @Override
        public CompletionStage<List<Map<String, Object>>> mcpDefinitions(RuntimeBindingRecord runtime) {
            inventoryBinding.set(runtime.getBindingId());
            return CompletableFuture.completedFuture(List.of(Map.of("serverId", "docs", "serverRevision", 1,
                    "definitionDigest", "a".repeat(64), "transport", "stdio")));
        }
        private static final Map<String, Object> MANIFEST = Map.of(
                "tools", java.util.List.of(Map.of("name", "read_file")),
                "capabilityDigest", "a".repeat(64), "policyRevision", "policy");
        private final AtomicInteger executions = new AtomicInteger();
        private final AtomicInteger installs = new AtomicInteger();
        private final AtomicInteger publishers = new AtomicInteger();
        private final AtomicInteger acknowledgements = new AtomicInteger();
        private final AtomicInteger v3Acknowledgements = new AtomicInteger();
        private final AtomicInteger v3Executions = new AtomicInteger();
        private final AtomicInteger v3StatusCalls = new AtomicInteger();
        private final AtomicInteger controls = new AtomicInteger();
        private final AtomicInteger cancellations = new AtomicInteger();
        private final AtomicInteger statusRequests = new AtomicInteger();
        private final AtomicInteger attestations = new AtomicInteger();
        private final AtomicInteger releases = new AtomicInteger();
        private volatile RuntimeBrokerException attestationFailure;
        private final CompletableFuture<Void> attesting = new CompletableFuture<>();
        private volatile CompletableFuture<Void> pendingAttestation = CompletableFuture.completedFuture(null);
        private volatile boolean failCancel;
        private boolean statusUnavailable;
        private boolean fail = true;
        private boolean v3Unsupported;
        private boolean v3StatusUnsupported;
        private int v3RefusalStatus = 501;
        private Map<String, Object> lastReference;
        private Map<String, Object> lastControl;
        private RuntimeLease lastControlLease;
        private RuntimeSession lastControlSession;
        private Map<String, Object> runtimeStatus = Map.of("state", "unknown");
        private Map<String, Object> v3ExecuteResponse;
        private final Map<String, CompletionStage<Object>> controlResults =
                new HashMap<>();

        @Override
        public CompletionStage<Map<String, Object>> installPublisher(RuntimeLease lease, RuntimeSession session,
                Map<String, Object> publisher, Long writerGeneration) {
            publishers.incrementAndGet();
            return CompletableFuture.completedFuture(Map.of());
        }

        @Override
        public CompletionStage<Map<String, Object>> acknowledge(RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference, Map<String, Object> receipt) {
            acknowledgements.incrementAndGet();
            return CompletableFuture.completedFuture(runtimeStatus);
        }

        @Override
        public CompletionStage<Map<String, Object>> acknowledgeV3(RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference, Map<String, Object> receipt) {
            v3Acknowledgements.incrementAndGet();
            return CompletableFuture.completedFuture(runtimeStatus);
        }

        @Override
        public CompletionStage<Map<String, Object>> status(RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference, long afterSequence) {
            statusRequests.incrementAndGet();
            if (statusUnavailable) {
                return CompletableFuture.failedFuture(new RuntimeBrokerException(503,
                        "managed_runtime_unavailable", "Runtime is unavailable", true));
            }
            return CompletableFuture.completedFuture(runtimeStatus);
        }

        @Override
        public CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) {
            acquisitions.incrementAndGet();
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<RuntimeAttestation> attest(RuntimeLease lease, RuntimeProvisionRequest request,
                RuntimeProvisionSeed seed) {
            attestations.incrementAndGet();
            RuntimeBrokerException failure = attestationFailure;
            if (failure != null) {
                return CompletableFuture.failedFuture(failure);
            }
            attesting.complete(null);
            return pendingAttestation.thenApply(ignored -> new RuntimeAttestation(lease.getRuntimeInstanceId(),
                    seed.getGatewayIncarnation(), lease.getLeaseId(), lease.getEpoch(), request.getScope(),
                    seed.getProvisionRequestId(), request.getStorageId()));
        }

        @Override
        public CompletionStage<Object> control(RuntimeLease lease, RuntimeSession session,
                Map<String, Object> operation) {
            lastControl = operation;
            lastControlLease = lease;
            lastControlSession = session;
            controls.incrementAndGet();
            CompletionStage<Object> result = controlResults.get(operation.get("kind"));
            if (result != null) {
                return result;
            }
            return CompletableFuture.completedFuture(
                    "manifest".equals(operation.get("kind")) ? MANIFEST : null);
        }

        @Override
        public CompletionStage<Map<String, Object>> execute(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference) {
            executions.incrementAndGet();
            lastReference = reference;
            if (!fail) return CompletableFuture.completedFuture(Map.of("executionStatus", "success", "responseParts", java.util.List.of()));
            return CompletableFuture.failedFuture(new IllegalStateException("connection lost"));
        }

        @Override
        public CompletionStage<Void> installPublication(RuntimeLease lease,
                RuntimeSession session, RuntimePublicationGrant grant) {
            installs.incrementAndGet();
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<Map<String, Object>> executeV3(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference,
                Map<String, Object> payload, Map<String, Object> capture) {
            if (v3Unsupported) {
                return CompletableFuture.failedFuture(new RuntimeBrokerException(v3RefusalStatus,
                        v3RefusalStatus == 501 ? "runtime_tool_v3_unsupported" : "runtime_execution_conflict",
                        "Tool v3 is unavailable", false));
            }
            v3Executions.incrementAndGet();
            return CompletableFuture.completedFuture(
                    v3ExecuteResponse == null ? Map.of("state", "executing") : v3ExecuteResponse);
        }

        @Override
        public CompletionStage<Map<String, Object>> statusV3(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference, long afterSequence) {
            v3StatusCalls.incrementAndGet();
            if (v3StatusUnsupported) {
                return CompletableFuture.failedFuture(new RuntimeBrokerException(v3RefusalStatus,
                        v3RefusalStatus == 501 ? "runtime_tool_v3_unsupported" : "runtime_execution_conflict",
                        "Tool v3 status is unavailable", false));
            }
            return CompletableFuture.completedFuture(Map.of("state", "executing"));
        }

        @Override
        public CompletionStage<Map<String, Object>> cancel(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference) {
            cancellations.incrementAndGet();
            if (failCancel) {
                return CompletableFuture.failedFuture(new RuntimeBrokerException(503,
                        "managed_runtime_unavailable", "Worker cancel unavailable", true));
            }
            return CompletableFuture.completedFuture(runtimeStatus);
        }

        @Override
        public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
            releases.incrementAndGet();
            return CompletableFuture.completedFuture(true);
        }
    }
}
