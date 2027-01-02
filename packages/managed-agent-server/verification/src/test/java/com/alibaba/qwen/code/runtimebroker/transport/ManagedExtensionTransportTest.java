package com.alibaba.qwen.code.runtimebroker.transport;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ManagedExtensionTransportTest {
    private static final String OPERATION = "550e8400-e29b-41d4-a716-446655440000";
    private static final RuntimeScope SCOPE = new RuntimeScope("tenant", "workspace", "1", "/workspace",
            ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");
    private static final ObjectMapper JSON = new ObjectMapper();

    @ParameterizedTest
    @ValueSource(strings = {"source_changed", "skill_source_unavailable", "skill_source_busy",
        "skill_snapshot_unavailable", "skill_snapshot_capacity", "skill_snapshot_pending",
        "skill_snapshot_conflict", "skill_source_limit", "skill_candidate_limit",
        "managed_extension_configuration_unavailable"})
    void preservesTheWorkersBoundedExtensionRefusals(String code) throws Exception {
        var failure = skillFailure(code, "valid");
        assertEquals(409, failure.getStatusCode());
        assertEquals(code, failure.getCode());
        assertFalse(failure.isRetryable());
    }

    @ParameterizedTest
    @ValueSource(strings = {"unknown", "extra", "wrong-path", "wrong-status", "cacheable", "non-json", "encoded", "overflow"})
    void doesNotTrustSkillCodesOutsideTheirProtocolBoundary(String mode) throws Exception {
        var failure = skillFailure("source_changed", mode);
        assertEquals("wrong-status".equals(mode) ? "managed_runtime_unavailable" : "managed_runtime_identity_conflict", failure.getCode());
    }

    private RuntimeBrokerException skillFailure(String code, String mode) throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            assertEquals("Bearer token", exchange.getRequestHeaders().getFirst("Authorization"));
            exchange.getRequestBody().readAllBytes();
            Map<String, Object> fields = new LinkedHashMap<>();
            fields.put("code", "unknown".equals(mode) ? "unrecognized_skill_code" : code);
            if ("extra".equals(mode)) {
                fields.put("error", "private failure");
            }
            if ("overflow".equals(mode)) {
                fields.put("padding", "x".repeat(ManagedExtensionProtocol.RESPONSE_LIMIT));
            }
            byte[] body = JsonCodec.encode(fields);
            exchange.getResponseHeaders().set("Cache-Control", "cacheable".equals(mode) ? "max-age=60" : "no-store");
            exchange.getResponseHeaders().set("Content-Type", "non-json".equals(mode) ? "text/plain" : "application/json");
            if ("encoded".equals(mode)) {
                exchange.getResponseHeaders().set("Content-Encoding", "gzip");
            }
            exchange.sendResponseHeaders("wrong-status".equals(mode) ? 500 : 409, body.length);
            try (var output = exchange.getResponseBody()) {
                output.write(body);
            }
        });
        server.start();
        try {
            var lease = new RuntimeLease("worker", URI.create("http://127.0.0.1:" + server.getAddress().getPort()), "token", "lease", 1);
            var binding = new RuntimeBindingRecord("binding", new RuntimeProvisionRequest(SCOPE, "harness"), 1,
                    RuntimeBindingRecord.State.READY, lease, false, null, null, 0, 0, Instant.now(), Instant.now());
            var transport = new HttpRuntimeTransport();
            var context = new ContextBinding("tenant", "workspace", 1, "storage", "nested/project", "context-config", 3);
            var operation = "wrong-path".equals(mode) ? transport.extensionStop(lease, "retirement")
                    : transport.extensionControl(binding, "harness", context, Map.of("kind", "extension-skill-candidates", "operationId", OPERATION));
            var failure = assertThrows(java.util.concurrent.ExecutionException.class,
                    () -> operation.toCompletableFuture().get(5, TimeUnit.SECONDS));
            return (RuntimeBrokerException) failure.getCause();
        } finally {
            server.stop(0);
        }
    }

    @Test
    void extendedAttestationUsesTheActualLaunchConfigurationAndRejectsADifferentCache(@TempDir Path directory) throws Exception {
        var request = new RuntimeProvisionRequest(SCOPE, "harness", "local-process", "storage");
        var seed = RuntimeProvisionSeed.create("extension-attest", 1);
        var configuration = ManagedExtensionExecutionProfile.configuration(SCOPE.getCapabilityDigest(), directory.toString(), null);
        var boot = ManagedContextProtocol.boot(request, seed, configuration);
        AtomicReference<byte[]> captured = new AtomicReference<>();
        AtomicReference<Map<String, Object>> response = new AtomicReference<>(ManagedContextProtocol.attestationResponse(boot.toWire()));
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal/managed-runtime/v3/attest", exchange -> {
            assertEquals("Bearer " + seed.getToken(), exchange.getRequestHeaders().getFirst("Authorization"));
            captured.set(exchange.getRequestBody().readAllBytes());
            byte[] bytes = JsonCodec.encode(response.get());
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        server.start();
        try {
            var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:" + server.getAddress().getPort()),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            assertThrows(IllegalArgumentException.class, () -> new HttpRuntimeTransport().attest(lease, request, seed));
            var transport = new HttpRuntimeTransport().withManagedExtensionCacheDirectory(directory.toString(), null);
            assertEquals(SCOPE, transport.attest(lease, request, seed).toCompletableFuture().get(5, TimeUnit.SECONDS).getScope());
            assertEquals(JSON.readTree(JsonCodec.encode(ManagedContextProtocol.attestationRequest(boot.toWire()))), JSON.readTree(captured.get()));
            var changed = new LinkedHashMap<>(ManagedContextProtocol.attestationResponse(boot.toWire()));
            changed.put("managedExtensions", ManagedExtensionExecutionProfile.configuration(SCOPE.getCapabilityDigest(), directory.resolve("other").toString(), null));
            response.set(changed);
            assertThrows(java.util.concurrent.ExecutionException.class,
                    () -> transport.attest(lease, request, seed).toCompletableFuture().get(5, TimeUnit.SECONDS));
        } finally {
            server.stop(0);
        }
    }

    @Test
    void streamsBinaryBytesAndInjectsPrivateSettingsOnEveryExactPreparation(@TempDir Path directory) throws Exception {
        AtomicReference<byte[]> requestBytes = new AtomicReference<>();
        AtomicReference<String> method = new AtomicReference<>();
        AtomicReference<String> path = new AtomicReference<>();
        AtomicReference<String> contentType = new AtomicReference<>();
        AtomicReference<byte[]> response = new AtomicReference<>();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            method.set(exchange.getRequestMethod());
            path.set(exchange.getRequestURI().getRawPath());
            contentType.set(exchange.getRequestHeaders().getFirst("Content-Type"));
            assertEquals("Bearer token", exchange.getRequestHeaders().getFirst("Authorization"));
            assertEquals("lease", exchange.getRequestHeaders().getFirst("X-Qwen-Managed-Lease-Id"));
            assertEquals("1", exchange.getRequestHeaders().getFirst("X-Qwen-Managed-Lease-Epoch"));
            requestBytes.set(exchange.getRequestBody().readAllBytes());
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, response.get().length);
            exchange.getResponseBody().write(response.get());
            exchange.close();
        });
        server.start();
        try {
            var lease = new RuntimeLease("worker", URI.create("http://127.0.0.1:" + server.getAddress().getPort()), "token", "lease", 1);
            var binding = new RuntimeBindingRecord("binding", new RuntimeProvisionRequest(SCOPE, "harness"), 1,
                    RuntimeBindingRecord.State.READY, lease, false, null, null, 0, 0, Instant.now(), Instant.now());
            var transport = new HttpRuntimeTransport();
            byte[] binary = new byte[128 * 1024];
            new java.util.Random(1).nextBytes(binary);
            String digest = DigestUtils.sha256Hex(binary);
            Path archive = directory.resolve("extension.tar.gz");
            Files.write(archive, binary);
            response.set(JsonCodec.encode(Map.of("protocolVersion", 1, "packageDigest", digest)));
            transport.installExtensionPackage(binding, digest, archive).toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals("PUT", method.get());
            assertEquals("/internal/managed-runtime/v3/extensions/packages/" + digest, path.get());
            assertEquals("application/gzip", contentType.get());
            assertArrayEquals(binary, requestBytes.get());

            response.set(JsonCodec.encode(Map.of("protocolVersion", 1, "packageDigest", "0".repeat(64))));
            var rejected = assertThrows(java.util.concurrent.ExecutionException.class, () ->
                    transport.installExtensionPackage(binding, digest, archive).toCompletableFuture().get(5, TimeUnit.SECONDS));
            assertEquals("Extension package installation digest conflicts.", rejected.getCause().getMessage());

            AtomicInteger resolutions = new AtomicInteger();
            transport.configureExtensionPreparation((owner, harness, operation) -> {
                assertEquals(binding, owner);
                assertEquals("harness", harness);
                assertFalse(operation.containsKey("settings"));
                var privateOperation = new LinkedHashMap<>(operation);
                privateOperation.put("settings", Map.of("extension", Map.of("API_TOKEN", "private-setting")));
                privateOperation.put("packageManifests", Map.of());
                privateOperation.put("toolProfile", "SHELL");
                resolutions.incrementAndGet();
                return CompletableFuture.completedFuture(privateOperation);
            });
            var operation = new LinkedHashMap<String, Object>();
            operation.put("kind", "extension-prepare");
            operation.put("operationId", OPERATION);
            operation.put("command", Map.of("operationId", OPERATION, "actorKey", "a".repeat(64), "expectedRevision", 0, "extensions", List.of()));
            operation.put("expectedRevision", 0);
            operation.put("extensions", List.of());
            operation.put("baseMcpServers", List.of());
            operation.put("baseHookCatalog", null);
            response.set(JsonCodec.encode(Map.of("protocolVersion", 1,
                    "sessionKey", Map.of("tenantId", "tenant", "workspaceId", "workspace", "sessionId", "harness"),
                    "result", Map.of("operationId", OPERATION, "state", "prepared", "revision", 1, "executionMode", "developer-process-group"))));
            var context = new ContextBinding("tenant", "workspace", 1, "storage", "nested/project", "context-config", 3);
            for (int attempt = 0; attempt < 2; attempt++) {
                transport.extensionControl(binding, "harness", context, operation).toCompletableFuture().get(5, TimeUnit.SECONDS);
            }
            assertEquals(2, resolutions.get());
            assertEquals("POST", method.get());
            JsonNode wire = JSON.readTree(requestBytes.get());
            assertFalse(wire.has("runtimeSessionId"));
            assertEquals("harness", wire.required("sessionKey").required("sessionId").textValue());
            assertEquals("nested/project", wire.required("contextBinding").required("cwdRelative").textValue());
            assertEquals("3", wire.required("contextBinding").required("contextRevision").textValue());
            assertEquals("private-setting", wire.required("operation").required("settings").required("extension").required("API_TOKEN").textValue());

            response.set(JsonCodec.encode(Map.of("protocolVersion", 1, "retirementId", "retirement", "state", "stopped")));
            transport.extensionStop(lease, "retirement").toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals("/internal/managed-runtime/v3/extensions/retire", path.get());
            assertEquals(Map.of("protocolVersion", 1, "retirementId", "retirement"), JSON.readValue(requestBytes.get(), Map.class));
        } finally {
            server.stop(0);
        }
    }

    @Test
    void mapsUploadSizeRefusalsAndKeepsReceiptValidationDistinct(@TempDir Path directory) throws Exception {
        byte[] binary = new byte[1024];
        new java.util.Random(1).nextBytes(binary);
        String digest = DigestUtils.sha256Hex(binary);
        Path archive = directory.resolve("extension.tar.gz");
        Files.write(archive, binary);

        var plainText = uploadFailure(directory, archive, digest, 413, "text/plain", "max-age=60",
                "Request body too large".getBytes(StandardCharsets.UTF_8));
        assertEquals(413, plainText.getStatusCode());
        assertEquals("managed_extension_upload_too_large", plainText.getCode());
        assertFalse(plainText.isRetryable());

        var html = uploadFailure(directory, archive, digest, 413, "text/html", "max-age=60",
                "<html>413 Payload Too Large</html>".getBytes(StandardCharsets.UTF_8));
        assertEquals(413, html.getStatusCode());
        assertEquals("managed_extension_upload_too_large", html.getCode());
        assertFalse(html.isRetryable());

        // Use 502 (not 503) so this pins status preservation rather than a fixed 503.
        var unavailable = uploadFailure(directory, archive, digest, 502, "text/plain", "max-age=60",
                "gateway unavailable".getBytes(StandardCharsets.UTF_8));
        assertEquals(502, unavailable.getStatusCode());
        assertEquals("managed_runtime_unavailable", unavailable.getCode());
        assertTrue(unavailable.isRetryable());

        // Pin the >= 500 boundary: an exact 500 must stay retryable as unavailable.
        var boundary = uploadFailure(directory, archive, digest, 500, "text/plain", "max-age=60",
                "gateway unavailable".getBytes(StandardCharsets.UTF_8));
        assertEquals(500, boundary.getStatusCode());
        assertEquals("managed_runtime_unavailable", boundary.getCode());
        assertTrue(boundary.isRetryable());

        var malformed = uploadFailure(directory, archive, digest, 200, "application/json", "no-store",
                JsonCodec.encode(Map.of("protocolVersion", 1, "packageDigest", "0".repeat(64))));
        assertEquals(400, malformed.getStatusCode());
        assertEquals("managed_runtime_attestation_invalid", malformed.getCode());
        assertFalse(malformed.isRetryable());

        assertEquals(Map.of("protocolVersion", 1, "packageDigest", digest),
                upload(directory, archive, digest, 200, "application/json", "no-store",
                        JsonCodec.encode(Map.of("protocolVersion", 1, "packageDigest", digest))));
    }

    private RuntimeBrokerException uploadFailure(Path directory, Path archive, String digest, int status,
            String contentType, String cacheControl, byte[] responseBody) throws Exception {
        var failure = assertThrows(java.util.concurrent.ExecutionException.class,
                () -> upload(directory, archive, digest, status, contentType, cacheControl, responseBody));
        return (RuntimeBrokerException) failure.getCause();
    }

    private Map<String, Object> upload(Path directory, Path archive, String digest, int status,
            String contentType, String cacheControl, byte[] responseBody) throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            exchange.getRequestBody().readAllBytes();
            exchange.getResponseHeaders().set("Cache-Control", cacheControl);
            exchange.getResponseHeaders().set("Content-Type", contentType);
            exchange.sendResponseHeaders(status, responseBody.length);
            try (var output = exchange.getResponseBody()) {
                output.write(responseBody);
            }
        });
        server.start();
        try {
            var lease = new RuntimeLease("worker", URI.create("http://127.0.0.1:" + server.getAddress().getPort()), "token", "lease", 1);
            var binding = new RuntimeBindingRecord("binding", new RuntimeProvisionRequest(SCOPE, "harness"), 1,
                    RuntimeBindingRecord.State.READY, lease, false, null, null, 0, 0, Instant.now(), Instant.now());
            return new HttpRuntimeTransport().installExtensionPackage(binding, digest, archive)
                    .toCompletableFuture().get(5, TimeUnit.SECONDS);
        } finally {
            server.stop(0);
        }
    }

    @Test
    void probesExtensionPackagesAndDegradesOnOlderWorkers() throws Exception {
        String digestA = "a".repeat(64);
        String digestB = "b".repeat(64);
        String extraDigest = "c".repeat(64);
        var seenBody = new AtomicReference<String>();
        var status = new java.util.concurrent.atomic.AtomicInteger(200);
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal/managed-runtime/v3/extensions/packages/probe", exchange -> {
            seenBody.set(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            int code = status.get();
            byte[] reply = code == 200
                    ? ("{\"protocolVersion\":1,\"present\":[\"" + digestA + "\",\"" + extraDigest + "\"],\"missing\":[\"" + digestB + "\"]}")
                            .getBytes(StandardCharsets.UTF_8)
                    : new byte[0];
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(code, reply.length);
            try (var out = exchange.getResponseBody()) {
                out.write(reply);
            }
        });
        server.start();
        try {
            var lease = new RuntimeLease("worker", URI.create("http://127.0.0.1:" + server.getAddress().getPort()), "token", "lease", 1);
            var binding = new RuntimeBindingRecord("binding", new RuntimeProvisionRequest(SCOPE, "harness"), 1,
                    RuntimeBindingRecord.State.READY, lease, false, null, null, 0, 0, Instant.now(), Instant.now());
            var transport = new HttpRuntimeTransport();
            var present = transport.probeExtensionPackages(binding, List.of(digestA, digestB), true)
                    .toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals(java.util.Set.of(digestA), present);
            assertTrue(seenBody.get().contains("\"prematerialize\":true"));

            status.set(404);
            var fallback = transport.probeExtensionPackages(binding, List.of(digestA, digestB), false)
                    .toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals(java.util.Set.of(), fallback);
        } finally {
            server.stop(0);
        }
    }

    @Test
    void retriesExtensionPrepareOnceAfter409WhenConfirmedDigestsWereCachedAndInvalidatesViaAttestationBridge() throws Exception {
        AtomicInteger posts = new AtomicInteger();
        AtomicInteger prepares = new AtomicInteger();
        AtomicInteger invalidations = new AtomicInteger();
        AtomicReference<Boolean> cacheHadEntries = new AtomicReference<>(true);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            exchange.getRequestBody().readAllBytes();
            int attempt = posts.incrementAndGet();
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            byte[] reply;
            int status;
            if (attempt == 1 || !cacheHadEntries.get()) {
                status = 409;
                reply = JsonCodec.encode(Map.of("code", "managed_extension_configuration_unavailable"));
            } else {
                status = 200;
                reply = JsonCodec.encode(Map.of("protocolVersion", 1,
                        "sessionKey", Map.of("tenantId", "tenant", "workspaceId", "workspace", "sessionId", "harness"),
                        "result", Map.of("operationId", OPERATION, "state", "prepared", "revision", 1, "executionMode", "developer-process-group")));
            }
            exchange.sendResponseHeaders(status, reply.length);
            try (var output = exchange.getResponseBody()) {
                output.write(reply);
            }
        });
        server.start();
        try {
            var lease = new RuntimeLease("worker", URI.create("http://127.0.0.1:" + server.getAddress().getPort()), "token", "lease", 1);
            var binding = new RuntimeBindingRecord("binding", new RuntimeProvisionRequest(SCOPE, "harness"), 1,
                    RuntimeBindingRecord.State.READY, lease, false, null, null, 0, 0, Instant.now(), Instant.now());
            var transport = new HttpRuntimeTransport();
            transport.configureExtensionPreparation(new com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport.ExtensionPreparation() {
                @Override
                public java.util.concurrent.CompletionStage<Map<String, Object>> prepare(RuntimeBindingRecord owner,
                        String harnessSessionId, Map<String, Object> operation) {
                    prepares.incrementAndGet();
                    var prepared = new LinkedHashMap<>(operation);
                    prepared.put("settings", Map.of());
                    prepared.put("packageManifests", Map.of());
                    prepared.put("toolProfile", "SHELL");
                    return CompletableFuture.completedFuture(prepared);
                }

                @Override
                public boolean invalidateConfirmedDigests(String leaseId) {
                    invalidations.incrementAndGet();
                    return Boolean.TRUE.equals(cacheHadEntries.get());
                }
            });
            var operation = new LinkedHashMap<String, Object>();
            operation.put("kind", "extension-prepare");
            operation.put("operationId", OPERATION);
            operation.put("command", Map.of("operationId", OPERATION, "actorKey", "a".repeat(64), "expectedRevision", 0, "extensions", List.of()));
            operation.put("expectedRevision", 0);
            operation.put("extensions", List.of());
            operation.put("baseMcpServers", List.of());
            operation.put("baseHookCatalog", null);
            var context = new ContextBinding("tenant", "workspace", 1, "storage", "nested/project", "context-config", 3);

            Map<String, Object> recovered = transport.extensionControl(binding, "harness", context, operation)
                    .toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals(2, posts.get());
            assertEquals(2, prepares.get());
            assertEquals(1, invalidations.get());
            assertEquals("prepared", recovered.get("state"));

            // When cache had no confirmed entries, 409 must not loop or retry.
            cacheHadEntries.set(false);
            posts.set(0);
            prepares.set(0);
            invalidations.set(0);
            var failure = assertThrows(java.util.concurrent.ExecutionException.class,
                    () -> transport.extensionControl(binding, "harness", context, operation).toCompletableFuture().get(5, TimeUnit.SECONDS));
            assertEquals("managed_extension_configuration_unavailable", ((RuntimeBrokerException) failure.getCause()).getCode());
            assertEquals(1, posts.get());
            assertEquals(1, prepares.get());
            assertEquals(1, invalidations.get());

            // Calling invalidateAttestationCache(leaseId) also invalidates confirmed digests even when attestation cache is empty.
            transport.invalidateAttestationCache("lease");
            assertEquals(2, invalidations.get());
        } finally {
            server.stop(0);
        }
    }

    @Test
    void concurrent409RetriesBothSucceedWithoutClobberingNewerConfirmedEpoch() throws Exception {
        AtomicInteger posts = new AtomicInteger();
        var currentEpoch = new java.util.concurrent.atomic.AtomicLong(1L);
        var evictedEpochs = new java.util.concurrent.CopyOnWriteArrayList<Long>();
        var initialPosts = new CountDownLatch(2);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        var executor = Executors.newFixedThreadPool(2, Thread.ofPlatform().name("extension-409-test-", 0).factory());
        server.setExecutor(executor);
        server.createContext("/", exchange -> {
            exchange.getRequestBody().readAllBytes();
            int attempt = posts.incrementAndGet();
            if (attempt <= 2) {
                // Both callers must capture epoch 1 before either conflict can trigger a retry.
                initialPosts.countDown();
                try {
                    if (!initialPosts.await(5, TimeUnit.SECONDS)) {
                        throw new IOException("Timed out waiting for both initial extension POSTs");
                    }
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    throw new IOException("Interrupted while waiting for both initial extension POSTs", e);
                }
            }
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            int status = attempt <= 2 ? 409 : 200;
            byte[] reply = status == 409
                    ? JsonCodec.encode(Map.of("code", "managed_extension_configuration_unavailable"))
                    : JsonCodec.encode(Map.of("protocolVersion", 1,
                            "sessionKey", Map.of("tenantId", "tenant", "workspaceId", "workspace", "sessionId", "harness"),
                            "result", Map.of("operationId", OPERATION, "state", "prepared", "revision", 1, "executionMode", "developer-process-group")));
            exchange.sendResponseHeaders(status, reply.length);
            try (var output = exchange.getResponseBody()) {
                output.write(reply);
            }
        });
        server.start();
        try {
            var lease = new RuntimeLease("worker", URI.create("http://127.0.0.1:" + server.getAddress().getPort()), "token", "lease", 1);
            var binding = new RuntimeBindingRecord("binding", new RuntimeProvisionRequest(SCOPE, "harness"), 1,
                    RuntimeBindingRecord.State.READY, lease, false, null, null, 0, 0, Instant.now(), Instant.now());
            var transport = new HttpRuntimeTransport();
            transport.configureExtensionPreparation(new com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport.ExtensionPreparation() {
                @Override
                public java.util.concurrent.CompletionStage<Map<String, Object>> prepare(RuntimeBindingRecord owner,
                        String harnessSessionId, Map<String, Object> operation) {
                    var prepared = new LinkedHashMap<>(operation);
                    prepared.put("settings", Map.of());
                    prepared.put("packageManifests", Map.of());
                    prepared.put("toolProfile", "SHELL");
                    if (currentEpoch.get() == 0L) {
                        currentEpoch.set(2L);
                    }
                    return CompletableFuture.completedFuture(prepared);
                }

                @Override
                public long confirmedDigestsEpoch(String leaseId) {
                    return currentEpoch.get();
                }

                @Override
                public boolean invalidateConfirmedDigests(String leaseId, long expectedEpoch) {
                    if (expectedEpoch <= 0L) {
                        return false;
                    }
                    evictedEpochs.add(expectedEpoch);
                    currentEpoch.compareAndSet(expectedEpoch, 0L);
                    return true;
                }
            });
            var operation = new LinkedHashMap<String, Object>();
            operation.put("kind", "extension-prepare");
            operation.put("operationId", OPERATION);
            operation.put("command", Map.of("operationId", OPERATION, "actorKey", "a".repeat(64), "expectedRevision", 0, "extensions", List.of()));
            operation.put("expectedRevision", 0);
            operation.put("extensions", List.of());
            operation.put("baseMcpServers", List.of());
            operation.put("baseHookCatalog", null);
            var context = new ContextBinding("tenant", "workspace", 1, "storage", "nested/project", "context-config", 3);

            var first = transport.extensionControl(binding, "harness", context, operation).toCompletableFuture();
            var second = transport.extensionControl(binding, "harness", context, operation).toCompletableFuture();
            assertEquals("prepared", first.get(5, TimeUnit.SECONDS).get("state"));
            assertEquals("prepared", second.get(5, TimeUnit.SECONDS).get("state"));
            assertEquals(4, posts.get());
            assertEquals(2L, currentEpoch.get());
            assertEquals(List.of(1L, 1L), evictedEpochs);
        } finally {
            server.stop(0);
            executor.shutdownNow();
        }
    }
}
