package com.alibaba.qwen.code.runtimebroker.provisioning.external;

import com.alibaba.qwen.code.managedagent.config.SpanRecorder;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.sun.net.httpserver.HttpServer;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ExternalHttpRuntimeClientTest {
    private static final String TOKEN = "provider-test-token";

    @Test
    void sendsAuthenticatedBoundedJsonToConfiguredPrefix() throws Exception {
        var received = new AtomicReference<Map<String, Object>>();
        var authorization = new AtomicReference<String>();
        var cacheControl = new AtomicReference<String>();
        var contentType = new AtomicReference<String>();
        var accept = new AtomicReference<String>();
        var method = new AtomicReference<String>();
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/runtime/provision", exchange -> {
            try (exchange) {
                authorization.set(exchange.getRequestHeaders().getFirst("Authorization"));
                cacheControl.set(exchange.getRequestHeaders().getFirst("Cache-Control"));
                contentType.set(exchange.getRequestHeaders().getFirst("Content-Type"));
                accept.set(exchange.getRequestHeaders().getFirst("Accept"));
                method.set(exchange.getRequestMethod());
                received.set(JsonCodec.parseObject(exchange.getRequestBody().readAllBytes(), "request"));
                byte[] body = JsonCodec.encode(Map.of("protocolVersion", 1, "handle", Map.of("sandboxId", "worker")));
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.start();
        try {
            var client = client(server);
            var request = Map.<String, Object>of("protocolVersion", 1, "provisionRequestId", "request-1");
            var result = client.provision(request).toCompletableFuture().join();
            assertEquals(request, received.get());
            assertEquals("Bearer " + TOKEN, authorization.get());
            assertEquals("no-store", cacheControl.get());
            assertEquals("application/json", contentType.get());
            assertEquals("application/json", accept.get());
            assertEquals("POST", method.get());
            assertEquals(Map.of("sandboxId", "worker"), result.get("handle"));
        } finally {
            server.stop(0);
        }
    }

    @Test
    void usesAuthenticatedBoundedFileReadsAndRefusesOldGateways() throws Exception {
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/runtime/workspace-files", exchange -> {
            try (exchange) {
                assertEquals("Bearer " + TOKEN, exchange.getRequestHeaders().getFirst("Authorization"));
                assertEquals("no-store", exchange.getRequestHeaders().getFirst("Cache-Control"));
                var probe = JsonCodec.parseObject(exchange.getRequestBody().readAllBytes(), "request").get("probe");
                byte[] body = "large".equals(probe) ? new byte[65537] : JsonCodec.encode(Map.of("files", Map.of("protocolVersion", 1)));
                exchange.sendResponseHeaders("legacy".equals(probe) ? 404 : 200, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.start();
        try (var client = client(server)) {
            assertEquals(Map.of("protocolVersion", 1), client.workspaceFiles(Map.of("probe", "ok"))
                    .toCompletableFuture().join().get("files"));
            var legacy = assertThrows(CompletionException.class, () -> client.workspaceFiles(Map.of("probe", "legacy"))
                    .toCompletableFuture().join());
            assertEquals("workspace_files_unsupported", ((RuntimeBrokerException) legacy.getCause()).getCode());
            var large = assertThrows(CompletionException.class, () -> client.workspaceFiles(Map.of("probe", "large"))
                    .toCompletableFuture().join());
            assertEquals(502, ((RuntimeBrokerException) large.getCause()).getStatusCode());
        } finally {
            server.stop(0);
        }
    }

    @Test
    void sendsAuthenticatedReattachToTheDedicatedPath() throws Exception {
        var received = new AtomicReference<Map<String, Object>>();
        var authorization = new AtomicReference<String>();
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/runtime/reattach", exchange -> {
            try (exchange) {
                authorization.set(exchange.getRequestHeaders().getFirst("Authorization"));
                received.set(JsonCodec.parseObject(exchange.getRequestBody().readAllBytes(), "request"));
                byte[] body = JsonCodec.encode(Map.of("protocolVersion", 1, "state", "UNKNOWN"));
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.start();
        try {
            var request = Map.<String, Object>of("protocolVersion", 1,
                    "provisionRequestId", "request-1", "endpoint", "https://worker.example/");
            var result = client(server).reattach(request).toCompletableFuture().join();
            assertEquals(request, received.get());
            assertEquals("Bearer " + TOKEN, authorization.get());
            assertEquals("UNKNOWN", result.get("state"));
        } finally {
            server.stop(0);
        }
    }

    @Test
    void doesNotFollowRedirectsOrExposeProviderErrorBody() throws Exception {
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        var redirected = new AtomicReference<Boolean>(false);
        server.createContext("/runtime/observe", exchange -> {
            try (exchange) {
                byte[] body = ("private details " + TOKEN).getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Location", "/credential-sink");
                exchange.sendResponseHeaders(302, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.createContext("/credential-sink", exchange -> {
            redirected.set(true);
            exchange.close();
        });
        server.start();
        try {
            var error = assertThrows(CompletionException.class,
                    () -> client(server).observe(Map.of("protocolVersion", 1)).toCompletableFuture().join());
            var failure = (RuntimeBrokerException) error.getCause();
            assertEquals("runtime_external_provider_failed", failure.getCode());
            assertFalse(failure.isRetryable());
            assertFalse(failure.getMessage().contains(TOKEN));
            assertFalse(redirected.get());
        } finally {
            server.stop(0);
        }
    }

    // The retryable set is exactly 408/429/5xx; every other non-200 is
    // permanent. 3xx is already pinned above (302 must not be retried).
    @ParameterizedTest
    @ValueSource(ints = {503, 429, 408, 404, 409})
    void classifiesProviderStatusesIntoTheRetryableSet(int status) throws Exception {
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/runtime/observe", exchange -> {
            try (exchange) {
                byte[] body = "{}".getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(status, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.start();
        try {
            var error = assertThrows(CompletionException.class,
                    () -> client(server).observe(Map.of("protocolVersion", 1)).toCompletableFuture().join());
            var failure = (RuntimeBrokerException) error.getCause();
            assertEquals("runtime_external_provider_failed", failure.getCode());
            assertEquals(status, failure.getStatusCode());
            assertEquals(status == 408 || status == 429 || status >= 500, failure.isRetryable());
        } finally {
            server.stop(0);
        }
    }

    @Test
    void refusesAnOversizedResponseEvenWhenItIsValidJson() throws Exception {
        byte[] oversized = JsonCodec.encode(Map.of("data", "A".repeat(64 * 1024)));
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/runtime/provision", exchange -> {
            try (exchange) {
                exchange.sendResponseHeaders(200, oversized.length);
                exchange.getResponseBody().write(oversized);
            }
        });
        server.start();
        try {
            var error = assertThrows(CompletionException.class,
                    () -> client(server).provision(Map.of("protocolVersion", 1)).toCompletableFuture().join());
            var failure = (RuntimeBrokerException) error.getCause();
            assertEquals("runtime_external_provider_failed", failure.getCode());
            assertEquals(502, failure.getStatusCode());
            assertFalse(failure.isRetryable());
        } finally {
            server.stop(0);
        }
    }

    @Test
    void boundsRequestAndValidJsonResponseBytes() throws Exception {
        var response = new AtomicReference<byte[]>();
        var requests = new java.util.concurrent.atomic.AtomicInteger();
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/runtime/provision", exchange -> {
            try (exchange) {
                requests.incrementAndGet();
                byte[] body = response.get();
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.start();
        try {
            var client = client(server);
            var oversized = assertThrows(CompletionException.class,
                    () -> client.provision(Map.of("padding", "x".repeat(64 * 1024))).toCompletableFuture().join());
            assertEquals(400, ((RuntimeBrokerException) oversized.getCause()).getStatusCode());
            assertEquals(0, requests.get());
            int overhead = JsonCodec.encode(Map.of("protocolVersion", 1, "padding", "")).length;
            response.set(JsonCodec.encode(Map.of("protocolVersion", 1, "padding", "x".repeat(64 * 1024 - overhead))));
            client.provision(Map.of("protocolVersion", 1)).toCompletableFuture().join();
            response.set(JsonCodec.encode(Map.of("protocolVersion", 1, "padding", "x".repeat(64 * 1024 + 1 - overhead))));
            var overflow = assertThrows(CompletionException.class,
                    () -> client.provision(Map.of("protocolVersion", 1)).toCompletableFuture().join());
            var failure = (RuntimeBrokerException) overflow.getCause();
            assertEquals(502, failure.getStatusCode());
            assertFalse(failure.isRetryable());
        } finally {
            server.stop(0);
        }
    }

    // The request-level timeout is satisfied once headers arrive; a body
    // that then stalls past the deadline is what .orTimeout exists for.
    // The handler needs its own dispatch thread or this test deadlocks.
    @Test
    void timesOutAStalledResponseBodyAsRetryable() throws Exception {
        var releaseBody = new CountDownLatch(1);
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        var executor = Executors.newVirtualThreadPerTaskExecutor();
        server.setExecutor(executor);
        server.createContext("/runtime/observe", exchange -> {
            try {
                byte[] body = "{}".getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(200, body.length);
                releaseBody.await(30, TimeUnit.SECONDS);
                exchange.getResponseBody().write(body);
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
            } finally {
                exchange.close();
            }
        });
        server.start();
        try {
            var error = assertThrows(CompletionException.class,
                    () -> client(server).observe(Map.of("protocolVersion", 1)).toCompletableFuture().join());
            var failure = (RuntimeBrokerException) error.getCause();
            assertEquals("runtime_external_provider_failed", failure.getCode());
            assertEquals(503, failure.getStatusCode());
            assertTrue(failure.isRetryable());
        } finally {
            releaseBody.countDown();
            server.stop(0);
            executor.shutdownNow();
        }
    }

    @Test
    void refusesAmbiguousUrlsTokensClientsAndTimeoutsAtConstruction() {
        for (URI url : new URI[] {URI.create("ftp://provider.invalid"),
                URI.create("http://user@provider.invalid"),
                URI.create("http://provider.invalid/?x=1"),
                URI.create("http://provider.invalid/#section")}) {
            var error = assertThrows(IllegalArgumentException.class,
                    () -> new ExternalHttpRuntimeClient(url, TOKEN, Duration.ofSeconds(1)));
            assertTrue(error.getMessage().contains("HTTP(S)"), url + " -> " + error.getMessage());
        }
        var tokenError = assertThrows(IllegalArgumentException.class, () -> new ExternalHttpRuntimeClient(
                URI.create("http://provider.invalid"), "short-token", Duration.ofSeconds(1)));
        assertTrue(tokenError.getMessage().contains("safe characters"), tokenError.getMessage());
        var clientError = assertThrows(IllegalArgumentException.class, () -> new ExternalHttpRuntimeClient(
                URI.create("http://provider.invalid"), TOKEN,
                HttpClient.newBuilder().followRedirects(HttpClient.Redirect.ALWAYS).build(),
                Duration.ofSeconds(1)));
        assertTrue(clientError.getMessage().contains("Non-redirecting"), clientError.getMessage());
        var timeoutError = assertThrows(IllegalArgumentException.class, () -> new ExternalHttpRuntimeClient(
                URI.create("http://provider.invalid"), TOKEN,
                HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build(), Duration.ZERO));
        assertTrue(timeoutError.getMessage().contains("positive timeout"), timeoutError.getMessage());
    }

    @Test
    void spansEachExchangeWithoutSendingTraceContextToTheProvider() throws Exception {
        var traceHeaders = new AtomicReference<String>("unread");
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/runtime/observe", exchange -> {
            try (exchange) {
                traceHeaders.set(exchange.getRequestHeaders().getFirst("traceparent") + "|"
                        + exchange.getRequestHeaders().getFirst("tracestate"));
                byte[] body = JsonCodec.encode(Map.of("protocolVersion", 1, "state", "RUNNING"));
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.createContext("/runtime/provision", exchange -> {
            try (exchange) {
                exchange.sendResponseHeaders(503, -1);
            }
        });
        server.start();
        try {
            var spans = new SpanRecorder();
            var client = client(server).withTracer(spans.tracer);
            String callerSpanId = spans.tracer.spanBuilder("acquisition-caller").call(span -> {
                client.observe(Map.of("protocolVersion", 1)).toCompletableFuture().join();
                return span.traceContext().orElseThrow().spanId();
            });
            assertThrows(CompletionException.class,
                    () -> client.provision(Map.of("protocolVersion", 1)).toCompletableFuture().join());

            assertEquals("null|null", traceHeaders.get());
            var calls = spans.spans("managed_agent.runtime.provider_call");
            assertEquals(2, calls.size());
            var observe = calls.stream()
                    .filter(span -> "observe".equals(SpanRecorder.attribute(span, "http.route"))).findFirst().orElseThrow();
            assertEquals(callerSpanId, observe.getParentSpanId());
            assertEquals(SpanKind.CLIENT, observe.getKind());
            assertEquals(200L, SpanRecorder.longAttribute(observe, "http.response.status_code"));
            assertEquals(StatusCode.UNSET, observe.getStatus().getStatusCode());
            var provision = calls.stream()
                    .filter(span -> "provision".equals(SpanRecorder.attribute(span, "http.route"))).findFirst().orElseThrow();
            assertEquals(503L, SpanRecorder.longAttribute(provision, "http.response.status_code"));
            assertEquals(StatusCode.ERROR, provision.getStatus().getStatusCode());
        } finally {
            server.stop(0);
        }
    }

    private static ExternalHttpRuntimeClient client(HttpServer server) {
        return new ExternalHttpRuntimeClient(URI.create("http://127.0.0.1:"
                + server.getAddress().getPort() + "/runtime"), TOKEN, Duration.ofSeconds(2));
    }

    @Test
    void workspaceGitSendsAuthenticatedRequestAndSupportsMultiHundredKilobyteResponses() throws Exception {
        var received = new AtomicReference<Map<String, Object>>();
        var authorization = new AtomicReference<String>();
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        String largeDiff = "x".repeat(200 * 1024);
        server.createContext("/runtime/workspace-git", exchange -> {
            try (exchange) {
                authorization.set(exchange.getRequestHeaders().getFirst("Authorization"));
                received.set(JsonCodec.parseObject(exchange.getRequestBody().readAllBytes(), "request"));
                byte[] body = JsonCodec.encode(Map.of("qwenVersion", "0.35.1",
                        "git", Map.of("protocolVersion", 1, "operation", "diffFile",
                                "data", Map.of("v", 1, "available", true, "path", "big.txt",
                                        "hunks", java.util.List.of(), "note", largeDiff))));
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.start();
        try {
            var request = Map.<String, Object>of("protocolVersion", 1,
                    "scope", Map.of("tenantId", "t", "workspaceId", "w", "cwdRelative", "."));
            var result = client(server).workspaceGit(request).toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals(request, received.get());
            assertEquals("Bearer " + TOKEN, authorization.get());
            assertEquals(largeDiff, ((Map<?, ?>) ((Map<?, ?>) result.get("git")).get("data")).get("note"));
        } finally {
            server.stop(0);
        }
    }

    @Test
    void workspaceGitMapsProviderStatusesToFailClosedBrokerErrors() throws Exception {
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/runtime/workspace-git", exchange -> {
            try (exchange) {
                String probe = (String) JsonCodec.parseObject(
                        exchange.getRequestBody().readAllBytes(), "request").get("probe");
                int status = 200;
                String json = "{}";
                if ("404".equals(probe)) {
                    status = 404;
                    json = "{\"error\":{\"code\":\"not_found\"}}";
                } else if ("404-reg".equals(probe)) {
                    status = 404;
                    json = "{\"error\":{\"code\":\"external_storage_registration_not_found\"}}";
                } else if ("405".equals(probe)) {
                    status = 405;
                } else if ("501".equals(probe)) {
                    status = 501;
                } else if ("409-cap".equals(probe)) {
                    status = 409;
                    json = "{\"error\":{\"code\":\"workspace_git_unsupported\"}}";
                } else if ("409-reg".equals(probe)) {
                    status = 409;
                    json = "{\"error\":{\"code\":\"external_storage_registration_mismatch\"}}";
                } else if ("409-inactive".equals(probe)) {
                    status = 409;
                    json = "{\"error\":{\"code\":\"personal_worker_inactive\"}}";
                } else if ("400".equals(probe)) {
                    status = 400;
                    json = "{\"error\":{\"code\":\"invalid_request\"}}";
                } else if ("503".equals(probe)) {
                    status = 503;
                } else if ("overflow".equals(probe)) {
                    byte[] big = new byte[2 * 1024 * 1024 + 16];
                    exchange.sendResponseHeaders(200, big.length);
                    exchange.getResponseBody().write(big);
                    return;
                }
                byte[] body = json.getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(status, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.start();
        try {
            var baseClient = client(server);
            for (String code : java.util.List.of("404", "405", "501", "409-cap")) {
                var failure = workspaceGitError(baseClient, Map.of("probe", code));
                assertEquals(409, failure.getStatusCode(), code);
                assertEquals("workspace_files_unsupported", failure.getCode(), code);
            }
            for (String code : java.util.List.of("404-reg", "409-reg", "409-inactive")) {
                var failure = workspaceGitError(baseClient, Map.of("probe", code));
                assertEquals(409, failure.getStatusCode(), code);
                assertEquals("workspace_git_scope_invalid", failure.getCode(), code);
            }
            var badRequest = workspaceGitError(baseClient, Map.of("probe", "400"));
            assertEquals(400, badRequest.getStatusCode());
            assertEquals("invalid_request", badRequest.getCode());

            var offline = workspaceGitError(baseClient, Map.of("probe", "503"));
            assertEquals("runtime_external_provider_failed", offline.getCode());
            assertTrue(offline.isRetryable());

            var overflow = workspaceGitError(baseClient, Map.of("probe", "overflow"));
            assertEquals(502, overflow.getStatusCode());
        } finally {
            server.stop(0);
        }
    }

    private static RuntimeBrokerException workspaceGitError(ExternalHttpRuntimeClient client,
            Map<String, Object> body) {
        var thrown = assertThrows(RuntimeException.class,
                () -> client.workspaceGit(body).toCompletableFuture().join());
        Throwable cause = thrown;
        while (cause instanceof CompletionException && cause.getCause() != null) {
            cause = cause.getCause();
        }
        assertTrue(cause instanceof RuntimeBrokerException, "Expected RuntimeBrokerException, got " + cause);
        return (RuntimeBrokerException) cause;
    }
}
