package com.alibaba.qwen.code.runtimebroker.adapter;

import com.alibaba.qwen.code.managedagent.config.SpanRecorder;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.sun.net.httpserver.HttpServer;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.sdk.trace.data.SpanData;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

import java.net.ConnectException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class HttpRuntimeTransportPhaseTimingTest {
    private static final String TRACE_ID = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
    private static final String PARENT_SPAN_ID = "0123456789abcdef";

    @Test
    @Timeout(15)
    void jdkClientAttestRecordsPrepareHeadersAndBodyWhileLeavingUnavailableConnectionPhasesAbsent()
            throws Exception {
        RuntimeProvisionRequest request = managedRequest();
        RuntimeProvisionSeed seed = managedSeed();
        byte[] responseBytes = JsonCodec.encode(ManagedContextProtocol.attestationResponse(
                ManagedContextProtocol.boot(request, seed).toWire()));
        int split = responseBytes.length / 2;
        AtomicReference<String> receivedTraceparent = new AtomicReference<>();
        AtomicReference<String> receivedTracestate = new AtomicReference<>();

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        ExecutorService serverExecutor = Executors.newCachedThreadPool();
        server.setExecutor(serverExecutor);
        server.createContext(ManagedContextProtocol.ATTEST_PATH, exchange -> {
            receivedTraceparent.set(exchange.getRequestHeaders().getFirst(TraceContext.TRACEPARENT));
            receivedTracestate.set(exchange.getRequestHeaders().getFirst(TraceContext.TRACESTATE));
            exchange.getRequestBody().readAllBytes();
            sleepQuietly(25);
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, responseBytes.length);
            try (var out = exchange.getResponseBody()) {
                out.write(responseBytes, 0, split);
                out.flush();
                sleepQuietly(25);
                out.write(responseBytes, split, responseBytes.length - split);
                out.flush();
            }
        });
        server.start();
        try {
            SpanRecorder recorder = new SpanRecorder();
            HttpRuntimeTransport transport = new HttpRuntimeTransport().withTracer(recorder.tracer);
            RuntimeLease lease = leaseFor(server);

            TraceContext inbound = TraceContext.parse(
                    "00-" + TRACE_ID + "-" + PARENT_SPAN_ID + "-01", "vendor=worker");
            try (ManagedTracer.SpanScope parent = recorder.tracer.spanBuilder("managed_agent.runtime.attest")
                    .parent(inbound)
                    .start()) {
                RuntimeAttestation attestation = transport.attest(lease, request, seed)
                        .toCompletableFuture().get(5, TimeUnit.SECONDS);
                assertThat(attestation.getRuntimeInstanceId()).isEqualTo(seed.getProvisionalRuntimeId());
            }

            List<SpanData> calls = recorder.spans("managed_agent.runtime.worker_call");
            assertThat(calls).hasSize(1);
            SpanData span = calls.getFirst();
            assertThat(span.getKind()).isEqualTo(SpanKind.CLIENT);
            assertThat(span.getTraceId()).isEqualTo(TRACE_ID);
            assertThat(receivedTraceparent.get())
                    .isEqualTo("00-" + TRACE_ID + "-" + span.getSpanId() + "-01");
            assertThat(receivedTracestate.get()).isEqualTo("vendor=worker");
            assertThat(SpanRecorder.attribute(span, "http.route"))
                    .isEqualTo(ManagedContextProtocol.ATTEST_PATH);
            assertThat(SpanRecorder.longAttribute(span, "http.response.status_code")).isEqualTo(200L);
            assertThat(SpanRecorder.attribute(span, "managed_agent.runtime.worker_call.outcome"))
                    .isEqualTo("ok");
            assertThat(SpanRecorder.longAttribute(span, "managed_agent.runtime.worker_call.prepare_ms"))
                    .isGreaterThanOrEqualTo(0L);
            assertThat(SpanRecorder.longAttribute(span, "managed_agent.runtime.worker_call.response_headers_ms"))
                    .isGreaterThanOrEqualTo(15L);
            assertThat(SpanRecorder.longAttribute(span, "managed_agent.runtime.worker_call.response_body_ms"))
                    .isGreaterThanOrEqualTo(15L);
            assertThat(SpanRecorder.longAttribute(span, "managed_agent.runtime.worker_call.dns_ms")).isNull();
            assertThat(SpanRecorder.longAttribute(span, "managed_agent.runtime.worker_call.connect_ms")).isNull();
            assertThat(SpanRecorder.longAttribute(span, "managed_agent.runtime.worker_call.tls_ms")).isNull();

            span.getAttributes().forEach((key, value) -> {
                assertThat(String.valueOf(value)).doesNotContain("secret-worker-token");
                assertThat(String.valueOf(value)).doesNotContain("127.0.0.1");
            });
        } finally {
            server.stop(0);
            serverExecutor.shutdownNow();
        }
    }

    @Test
    void customAdapterRecordsDnsConnectTlsOnFreshConnectionAndOmitsThemOnReuse() throws Exception {
        RuntimeProvisionRequest request = managedRequest();
        RuntimeProvisionSeed seed = managedSeed();
        byte[] responseBytes = JsonCodec.encode(ManagedContextProtocol.attestationResponse(
                ManagedContextProtocol.boot(request, seed).toWire()));
        AtomicInteger callCount = new AtomicInteger();

        SpanRecorder recorder = new SpanRecorder();
        WorkerHttpAdapter adapter = (httpRequest, responseLimit, phases) -> {
            try (var prepSpan = recorder.tracer.spanBuilder("custom.adapter.prepare").start()) {
                int attempt = callCount.incrementAndGet();
                if (attempt == 1) {
                    phases.recordDns(TimeUnit.MILLISECONDS.toNanos(5));
                    phases.recordConnect(TimeUnit.MILLISECONDS.toNanos(12));
                    phases.recordTls(TimeUnit.MILLISECONDS.toNanos(18));
                    phases.recordResponseHeaders(TimeUnit.MILLISECONDS.toNanos(42));
                    phases.recordResponseBody(TimeUnit.MILLISECONDS.toNanos(3));
                } else {
                    // Reused connection: DNS/connect/TLS did not run and must stay absent.
                    phases.recordResponseHeaders(TimeUnit.MILLISECONDS.toNanos(38));
                    phases.recordResponseBody(TimeUnit.MILLISECONDS.toNanos(2));
                }
            }
            return CompletableFuture.completedFuture(WorkerHttpAdapter.response(
                    httpRequest,
                    200,
                    Map.of("Cache-Control", List.of("no-store"), "Content-Type", List.of("application/json")),
                    responseBytes,
                    false));
        };

        HttpRuntimeTransport transport = new HttpRuntimeTransport(adapter).withTracer(recorder.tracer);
        RuntimeLease lease = new RuntimeLease(
                seed.getProvisionalRuntimeId(), URI.create("https://worker.internal:8443"),
                "secret-worker-token", seed.getLeaseId(), seed.getEpoch());
        TraceContext inbound = TraceContext.parse("00-" + TRACE_ID + "-" + PARENT_SPAN_ID + "-01", null);
        String callerSpanId;
        try (ManagedTracer.SpanScope caller = recorder.tracer.spanBuilder("managed_agent.runtime.attest")
                .parent(inbound)
                .start()) {
            callerSpanId = caller.traceContext().orElseThrow().spanId();
            transport.attest(lease, request, seed)
                    .thenCompose(ignored -> transport.attest(lease, request, seed))
                    .toCompletableFuture().get(5, TimeUnit.SECONDS);
        }

        List<SpanData> calls = recorder.spans("managed_agent.runtime.worker_call");
        assertThat(calls).hasSize(2);

        SpanData fresh = calls.get(0);
        assertThat(fresh.getParentSpanId()).isEqualTo(callerSpanId);
        assertThat(SpanRecorder.longAttribute(fresh, "managed_agent.runtime.worker_call.prepare_ms"))
                .isGreaterThanOrEqualTo(0L);
        assertThat(SpanRecorder.longAttribute(fresh, "managed_agent.runtime.worker_call.dns_ms")).isEqualTo(5L);
        assertThat(SpanRecorder.longAttribute(fresh, "managed_agent.runtime.worker_call.connect_ms")).isEqualTo(12L);
        assertThat(SpanRecorder.longAttribute(fresh, "managed_agent.runtime.worker_call.tls_ms")).isEqualTo(18L);
        assertThat(SpanRecorder.longAttribute(fresh, "managed_agent.runtime.worker_call.response_headers_ms"))
                .isEqualTo(42L);
        assertThat(SpanRecorder.longAttribute(fresh, "managed_agent.runtime.worker_call.response_body_ms"))
                .isEqualTo(3L);
        assertThat(SpanRecorder.attribute(fresh, "managed_agent.runtime.worker_call.outcome")).isEqualTo("ok");

        SpanData reused = calls.get(1);
        assertThat(reused.getParentSpanId()).isEqualTo(callerSpanId);
        assertThat(SpanRecorder.longAttribute(reused, "managed_agent.runtime.worker_call.prepare_ms"))
                .isGreaterThanOrEqualTo(0L);
        assertThat(SpanRecorder.longAttribute(reused, "managed_agent.runtime.worker_call.dns_ms")).isNull();
        assertThat(SpanRecorder.longAttribute(reused, "managed_agent.runtime.worker_call.connect_ms")).isNull();
        assertThat(SpanRecorder.longAttribute(reused, "managed_agent.runtime.worker_call.tls_ms")).isNull();
        assertThat(SpanRecorder.longAttribute(reused, "managed_agent.runtime.worker_call.response_headers_ms"))
                .isEqualTo(38L);
        assertThat(SpanRecorder.longAttribute(reused, "managed_agent.runtime.worker_call.response_body_ms"))
                .isEqualTo(2L);
        assertThat(SpanRecorder.attribute(reused, "managed_agent.runtime.worker_call.outcome")).isEqualTo("ok");

        List<SpanData> adapterSpans = recorder.spans("custom.adapter.prepare");
        assertThat(adapterSpans).hasSize(2);
        assertThat(adapterSpans.get(0).getParentSpanId()).isEqualTo(fresh.getSpanId());
        assertThat(adapterSpans.get(1).getParentSpanId()).isEqualTo(reused.getSpanId());
    }

    @Test
    @Timeout(15)
    void failedTimedOutAndCancelledCallsPreserveOutcomesAndReportOnlyObservedPhases() throws Exception {
        RuntimeProvisionRequest request = managedRequest();
        RuntimeProvisionSeed seed = managedSeed();
        CountDownLatch releaseServer = new CountDownLatch(1);
        AtomicInteger mode = new AtomicInteger(0);

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        ExecutorService serverExecutor = Executors.newCachedThreadPool();
        server.setExecutor(serverExecutor);
        server.createContext(ManagedContextProtocol.ATTEST_PATH, exchange -> {
            exchange.getRequestBody().readAllBytes();
            int current = mode.get();
            if (current == 0) {
                // Stall before sending response headers.
                awaitQuietly(releaseServer);
                exchange.close();
            } else if (current == 1) {
                // Send response headers, then stall mid-body.
                exchange.getResponseHeaders().set("Cache-Control", "no-store");
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, 128);
                exchange.getResponseBody().write("{\"partial\":".getBytes(StandardCharsets.UTF_8));
                exchange.getResponseBody().flush();
                awaitQuietly(releaseServer);
                exchange.close();
            } else {
                byte[] err = "{\"error\":\"unavailable\"}".getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Cache-Control", "no-store");
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(503, err.length);
                exchange.getResponseBody().write(err);
                exchange.close();
            }
        });
        server.start();
        try {
            SpanRecorder recorder = new SpanRecorder();
            HttpClient jdkClient = HttpClient.newBuilder()
                    .version(HttpClient.Version.HTTP_1_1)
                    .followRedirects(HttpClient.Redirect.NEVER)
                    .connectTimeout(Duration.ofSeconds(2))
                    .build();
            HttpRuntimeTransport shortTimeout = HttpRuntimeTransportTestAccess
                    .create(jdkClient, Duration.ofMillis(120))
                    .withTracer(recorder.tracer);
            RuntimeLease lease = leaseFor(server);

            // 1. Timeout before response headers arrive.
            mode.set(0);
            assertThatThrownBy(() -> shortTimeout.attest(lease, request, seed).toCompletableFuture().join())
                    .isInstanceOf(CompletionException.class)
                    .hasCauseInstanceOf(RuntimeBrokerException.class)
                    .cause()
                    .extracting(error -> ((RuntimeBrokerException) error).getCode())
                    .isEqualTo("managed_runtime_unavailable");

            // 2. Timeout after response headers arrive while body stalls.
            mode.set(1);
            assertThatThrownBy(() -> shortTimeout.attest(lease, request, seed).toCompletableFuture().join())
                    .isInstanceOf(CompletionException.class)
                    .hasCauseInstanceOf(RuntimeBrokerException.class)
                    .cause()
                    .extracting(error -> ((RuntimeBrokerException) error).getCode())
                    .isEqualTo("managed_runtime_unavailable");

            // 3. HTTP 503 error response (headers + body observed).
            mode.set(2);
            assertThatThrownBy(() -> shortTimeout.attest(lease, request, seed).toCompletableFuture().join())
                    .isInstanceOf(CompletionException.class)
                    .hasCauseInstanceOf(RuntimeBrokerException.class)
                    .cause()
                    .extracting(error -> ((RuntimeBrokerException) error).getStatusCode())
                    .isEqualTo(503);

            // 4. Partial adapter failure: DNS observed before TCP connect fails.
            WorkerHttpAdapter failingAdapter = (httpRequest, responseLimit, phases) -> {
                phases.recordDns(TimeUnit.MILLISECONDS.toNanos(7));
                return CompletableFuture.failedFuture(new ConnectException("Connection refused"));
            };
            HttpRuntimeTransport adapterTransport = new HttpRuntimeTransport(failingAdapter)
                    .withTracer(recorder.tracer);
            assertThatThrownBy(() -> adapterTransport.attest(lease, request, seed).toCompletableFuture().join())
                    .isInstanceOf(CompletionException.class)
                    .hasCauseInstanceOf(RuntimeBrokerException.class)
                    .cause()
                    .extracting(error -> ((RuntimeBrokerException) error).getCode())
                    .isEqualTo("managed_runtime_unavailable");

            // 5. Endpoint resolution failure during request preparation.
            HttpRuntimeTransport failingPrep = new HttpRuntimeTransport(failingAdapter, ignored -> {
                throw new RuntimeBrokerException(503, "ssh_forward_unavailable", "forward failed", true);
            }).withTracer(recorder.tracer);
            assertThatThrownBy(() -> failingPrep.attest(lease, request, seed))
                    .isInstanceOf(RuntimeBrokerException.class)
                    .extracting(error -> ((RuntimeBrokerException) error).getCode())
                    .isEqualTo("ssh_forward_unavailable");

            // 6. Exchange cancelled before response headers arrive.
            CompletableFuture<java.net.http.HttpResponse<HttpRuntimeTransport.BoundedBody>> pending =
                    new CompletableFuture<>();
            WorkerHttpAdapter hangingAdapter = (httpRequest, responseLimit, phases) -> pending;
            HttpRuntimeTransport cancelTransport = HttpRuntimeTransportTestAccess
                    .create(hangingAdapter, Duration.ofSeconds(5))
                    .withTracer(recorder.tracer);
            var inFlight = cancelTransport.attest(lease, request, seed).toCompletableFuture();
            assertThat(pending.cancel(true)).isTrue();
            assertThatThrownBy(inFlight::join)
                    .isInstanceOf(CompletionException.class)
                    .hasCauseInstanceOf(RuntimeBrokerException.class)
                    .cause()
                    .extracting(error -> ((RuntimeBrokerException) error).getCode())
                    .isEqualTo("managed_runtime_unavailable");

            // 7. Bounded body overflow and protocol error preserve outcomes with headers+body observed.
            WorkerHttpAdapter overflowAdapter = (httpRequest, responseLimit, phases) -> {
                phases.recordResponseHeaders(TimeUnit.MILLISECONDS.toNanos(4));
                phases.recordResponseBody(TimeUnit.MILLISECONDS.toNanos(6));
                return CompletableFuture.completedFuture(WorkerHttpAdapter.response(
                        httpRequest, 200,
                        Map.of("Cache-Control", List.of("no-store"), "Content-Type", List.of("application/json")),
                        new byte[16], true));
            };
            HttpRuntimeTransport overflowTransport = new HttpRuntimeTransport(overflowAdapter)
                    .withTracer(recorder.tracer);
            assertThatThrownBy(() -> overflowTransport.attest(lease, request, seed).toCompletableFuture().join())
                    .isInstanceOf(CompletionException.class)
                    .hasCauseInstanceOf(RuntimeBrokerException.class)
                    .cause()
                    .extracting(error -> ((RuntimeBrokerException) error).getCode())
                    .isEqualTo("managed_runtime_attestation_too_large");

            WorkerHttpAdapter protocolAdapter = (httpRequest, responseLimit, phases) -> {
                phases.recordResponseHeaders(TimeUnit.MILLISECONDS.toNanos(3));
                phases.recordResponseBody(TimeUnit.MILLISECONDS.toNanos(1));
                return CompletableFuture.completedFuture(WorkerHttpAdapter.response(
                        httpRequest, 200,
                        Map.of("Content-Type", List.of("text/plain")),
                        "bad".getBytes(StandardCharsets.UTF_8), false));
            };
            HttpRuntimeTransport protocolTransport = new HttpRuntimeTransport(protocolAdapter)
                    .withTracer(recorder.tracer);
            assertThatThrownBy(() -> protocolTransport.attest(lease, request, seed).toCompletableFuture().join())
                    .isInstanceOf(CompletionException.class)
                    .hasCauseInstanceOf(RuntimeBrokerException.class)
                    .cause()
                    .extracting(error -> ((RuntimeBrokerException) error).getCode())
                    .isEqualTo("managed_runtime_attestation_invalid");

            List<SpanData> calls = recorder.spans("managed_agent.runtime.worker_call");
            assertThat(calls).hasSize(8);

            SpanData timeoutBeforeHeaders = calls.get(0);
            assertThat(timeoutBeforeHeaders.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
            assertThat(SpanRecorder.attribute(timeoutBeforeHeaders, "managed_agent.runtime.worker_call.outcome"))
                    .isEqualTo("timed_out");
            assertThat(SpanRecorder.longAttribute(timeoutBeforeHeaders, "managed_agent.runtime.worker_call.prepare_ms"))
                    .isGreaterThanOrEqualTo(0L);
            assertThat(SpanRecorder.longAttribute(timeoutBeforeHeaders,
                    "managed_agent.runtime.worker_call.response_headers_ms")).isNull();
            assertThat(SpanRecorder.longAttribute(timeoutBeforeHeaders,
                    "managed_agent.runtime.worker_call.response_body_ms")).isNull();

            SpanData timeoutMidBody = calls.get(1);
            assertThat(timeoutMidBody.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
            assertThat(SpanRecorder.attribute(timeoutMidBody, "managed_agent.runtime.worker_call.outcome"))
                    .isEqualTo("timed_out");
            assertThat(SpanRecorder.longAttribute(timeoutMidBody, "managed_agent.runtime.worker_call.prepare_ms"))
                    .isGreaterThanOrEqualTo(0L);
            assertThat(SpanRecorder.longAttribute(timeoutMidBody,
                    "managed_agent.runtime.worker_call.response_headers_ms")).isGreaterThanOrEqualTo(0L);
            assertThat(SpanRecorder.longAttribute(timeoutMidBody,
                    "managed_agent.runtime.worker_call.response_body_ms")).isNull();

            SpanData httpError = calls.get(2);
            assertThat(httpError.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
            assertThat(SpanRecorder.longAttribute(httpError, "http.response.status_code")).isEqualTo(503L);
            assertThat(SpanRecorder.attribute(httpError, "managed_agent.runtime.worker_call.outcome"))
                    .isEqualTo("http_error");
            assertThat(SpanRecorder.longAttribute(httpError, "managed_agent.runtime.worker_call.prepare_ms"))
                    .isGreaterThanOrEqualTo(0L);
            assertThat(SpanRecorder.longAttribute(httpError,
                    "managed_agent.runtime.worker_call.response_headers_ms")).isGreaterThanOrEqualTo(0L);
            assertThat(SpanRecorder.longAttribute(httpError,
                    "managed_agent.runtime.worker_call.response_body_ms")).isGreaterThanOrEqualTo(0L);

            SpanData dnsOnlyFailure = calls.get(3);
            assertThat(dnsOnlyFailure.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
            assertThat(SpanRecorder.attribute(dnsOnlyFailure, "managed_agent.runtime.worker_call.outcome"))
                    .isEqualTo("transport_error");
            assertThat(SpanRecorder.longAttribute(dnsOnlyFailure, "managed_agent.runtime.worker_call.prepare_ms"))
                    .isGreaterThanOrEqualTo(0L);
            assertThat(SpanRecorder.longAttribute(dnsOnlyFailure, "managed_agent.runtime.worker_call.dns_ms"))
                    .isEqualTo(7L);
            assertThat(SpanRecorder.longAttribute(dnsOnlyFailure, "managed_agent.runtime.worker_call.connect_ms"))
                    .isNull();
            assertThat(SpanRecorder.longAttribute(dnsOnlyFailure, "managed_agent.runtime.worker_call.tls_ms"))
                    .isNull();
            assertThat(SpanRecorder.longAttribute(dnsOnlyFailure,
                    "managed_agent.runtime.worker_call.response_headers_ms")).isNull();
            assertThat(SpanRecorder.longAttribute(dnsOnlyFailure,
                    "managed_agent.runtime.worker_call.response_body_ms")).isNull();

            SpanData prepareFailure = calls.get(4);
            assertThat(prepareFailure.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
            assertThat(SpanRecorder.attribute(prepareFailure, "managed_agent.runtime.worker_call.outcome"))
                    .isEqualTo("prepare_error");
            assertThat(SpanRecorder.longAttribute(prepareFailure, "managed_agent.runtime.worker_call.prepare_ms"))
                    .isGreaterThanOrEqualTo(0L);
            assertThat(SpanRecorder.longAttribute(prepareFailure,
                    "managed_agent.runtime.worker_call.response_headers_ms")).isNull();
            assertThat(SpanRecorder.longAttribute(prepareFailure,
                    "managed_agent.runtime.worker_call.response_body_ms")).isNull();

            SpanData cancelled = calls.get(5);
            assertThat(SpanRecorder.attribute(cancelled, "managed_agent.runtime.worker_call.outcome"))
                    .isEqualTo("cancelled");
            assertThat(SpanRecorder.longAttribute(cancelled, "managed_agent.runtime.worker_call.prepare_ms"))
                    .isGreaterThanOrEqualTo(0L);
            assertThat(SpanRecorder.longAttribute(cancelled,
                    "managed_agent.runtime.worker_call.response_headers_ms")).isNull();
            assertThat(SpanRecorder.longAttribute(cancelled,
                    "managed_agent.runtime.worker_call.response_body_ms")).isNull();

            SpanData overflow = calls.get(6);
            assertThat(SpanRecorder.attribute(overflow, "managed_agent.runtime.worker_call.outcome"))
                    .isEqualTo("overflow");
            assertThat(SpanRecorder.longAttribute(overflow,
                    "managed_agent.runtime.worker_call.response_headers_ms")).isEqualTo(4L);
            assertThat(SpanRecorder.longAttribute(overflow,
                    "managed_agent.runtime.worker_call.response_body_ms")).isEqualTo(6L);

            SpanData protocolError = calls.get(7);
            assertThat(SpanRecorder.attribute(protocolError, "managed_agent.runtime.worker_call.outcome"))
                    .isEqualTo("protocol_error");
            assertThat(SpanRecorder.longAttribute(protocolError,
                    "managed_agent.runtime.worker_call.response_headers_ms")).isEqualTo(3L);
            assertThat(SpanRecorder.longAttribute(protocolError,
                    "managed_agent.runtime.worker_call.response_body_ms")).isEqualTo(1L);
        } finally {
            releaseServer.countDown();
            server.stop(0);
            serverExecutor.shutdownNow();
        }
    }

    private static RuntimeProvisionRequest managedRequest() {
        return new RuntimeProvisionRequest(new RuntimeScope("tenant-a", "workspace-a", "1", "/workspace/storage",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session"), "session-a", "external-workspace",
                "workspace-a");
    }

    private static RuntimeProvisionSeed managedSeed() {
        return new RuntimeProvisionSeed(
                "prov-1", "rt-1", "inc-1", "lease-1", 1L, "secret-worker-token");
    }

    private static RuntimeLease leaseFor(HttpServer server) {
        return new RuntimeLease("rt-1", URI.create("http://127.0.0.1:" + server.getAddress().getPort()),
                "secret-worker-token", "lease-1", 1L);
    }

    private static void sleepQuietly(long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    private static void awaitQuietly(CountDownLatch latch) {
        try {
            latch.await(5, TimeUnit.SECONDS);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }
}
