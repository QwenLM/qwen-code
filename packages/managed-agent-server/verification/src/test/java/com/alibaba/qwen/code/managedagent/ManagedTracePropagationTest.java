package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedTelemetryConfiguration;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationAdmission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.sdk.testing.exporter.InMemorySpanExporter;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.data.SpanData;
import io.opentelemetry.sdk.trace.export.SpanExporter;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;

import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

class ManagedTracePropagationTest {
    private static final String TRACE_ID_1 = "11111111111111111111111111111111";
    private static final String SPAN_ID_1 = "2222222222222222";
    private static final String TRACE_ID_2 = "33333333333333333333333333333333";
    private static final String SPAN_ID_2 = "4444444444444444";

    @Test
    void turnAndOperationPersistTraceContextWithoutAffectingIdempotentReplay() {
        InMemorySpanExporter exporter = InMemorySpanExporter.create();
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                .withBean("testSpanExporter", SpanExporter.class, () -> exporter)
                .withPropertyValues(
                        "qwen.managed-agent.telemetry.enabled=true",
                        "qwen.managed-agent.telemetry.otlp-endpoint=")
                .run(context -> {
                    ManagedTracer tracer = context.getBean(ManagedTracer.class);
                    JdbcDataSource source = new JdbcDataSource();
                    source.setURL("jdbc:h2:mem:trace-persistence-" + UUID.randomUUID()
                            + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
                    ManagedSchema.initialize(source);

                    JdbcTemplate jdbc = new JdbcTemplate(source);
                    ObjectMapper mapper = new ObjectMapper();
                    ManagedAgentProperties properties = new ManagedAgentProperties();
                    ManagedAgentStore store = new ManagedAgentStore(
                            jdbc, mapper, Clock.systemUTC(), events -> {},
                            new JdbcManagedWorkspaceRegistry(jdbc),
                            properties, mock(HarnessRules.class), null,
                            new JdbcManagedSessionSkills(jdbc, mapper, new RequestDigests(), null),
                            null, null, null, null, null, null, null, tracer, null);

                    TraceContext inbound1 = TraceContext.parse(
                            "00-" + TRACE_ID_1 + "-" + SPAN_ID_1 + "-01", "tenant=alpha");
                    Admission created;
                    String recordedTurnTraceparent;
                    try (ManagedTracer.SpanScope admit = tracer.spanBuilder("managed_agent.turn.admit")
                            .parent(inbound1)
                            .start()) {
                        recordedTurnTraceparent = admit.traceContext().orElseThrow().traceparent();
                        created = store.insertSessionCommand(
                                "tenant-1", "actor-1", "create_session", "idem-create-1",
                                "digest-create-1", "qwen-code", null, "Trace Test",
                                List.of(Map.of("type", "text", "text", "hello")),
                                "payload-1", null);
                    }
                    assertThat(created.replayed()).isFalse();
                    TurnRecord initialTurn = store.findTurn("tenant-1",
                            created.sessionId(), created.turnId()).orElseThrow();
                    assertThat(initialTurn.traceContext()).isNotNull();
                    assertThat(initialTurn.traceContext().traceparent()).isEqualTo(recordedTurnTraceparent);
                    assertThat(initialTurn.traceContext().tracestate()).isEqualTo("tenant=alpha");

                    TraceContext inbound2 = TraceContext.parse(
                            "00-" + TRACE_ID_2 + "-" + SPAN_ID_2 + "-01", "tenant=beta");
                    Admission replayed;
                    try (ManagedTracer.SpanScope replaySpan = tracer.spanBuilder("managed_agent.turn.admit")
                            .parent(inbound2)
                            .start()) {
                        replayed = store.insertSessionCommand(
                                "tenant-1", "actor-1", "create_session", "idem-create-1",
                                "digest-create-1", "qwen-code", null, "Trace Test",
                                List.of(Map.of("type", "text", "text", "hello")),
                                "payload-1", null);
                    }
                    assertThat(replayed.replayed()).isTrue();
                    assertThat(replayed.turnId()).isEqualTo(created.turnId());
                    TurnRecord afterReplay = store.findTurn("tenant-1",
                            created.sessionId(), created.turnId()).orElseThrow();
                    assertThat(afterReplay.traceContext()).isNotNull();
                    assertThat(afterReplay.traceContext().traceparent()).isEqualTo(recordedTurnTraceparent);

                    Admission idleSession = store.insertSessionCommand(
                            "tenant-1", "actor-1", "create_session", "idem-create-idle",
                            "digest-create-idle", "qwen-code", null, "Idle Session",
                            List.of(), null, null);
                    String recordedOpTraceparent;
                    OperationAdmission operation;
                    try (ManagedTracer.SpanScope opSpan = tracer.spanBuilder("managed_agent.lifecycle.close")
                            .parent(inbound2)
                            .start()) {
                        recordedOpTraceparent = opSpan.traceContext().orElseThrow().traceparent();
                        operation = store.beginOperation(
                                "tenant-1", idleSession.sessionId(), OperationKind.CLOSE,
                                "actor-digest-1", "idem-close-1", "digest-close-1");
                    }
                    assertThat(operation.replayed()).isFalse();
                    var op = store.findOperation("tenant-1", idleSession.sessionId(),
                            operation.operation().operationId()).orElseThrow();
                    assertThat(op.traceContext()).isNotNull();
                    assertThat(op.traceContext().traceparent()).isEqualTo(recordedOpTraceparent);
                    assertThat(op.traceContext().tracestate()).isEqualTo("tenant=beta");

                    OperationAdmission replayedOp;
                    try (ManagedTracer.SpanScope opReplaySpan = tracer.spanBuilder("managed_agent.lifecycle.close")
                            .parent(inbound1)
                            .start()) {
                        replayedOp = store.beginOperation(
                                "tenant-1", idleSession.sessionId(), OperationKind.CLOSE,
                                "actor-digest-1", "idem-close-1", "digest-close-1");
                    }
                    assertThat(replayedOp.replayed()).isTrue();
                    assertThat(replayedOp.operation().operationId())
                            .isEqualTo(operation.operation().operationId());
                    assertThat(replayedOp.operation().traceContext()).isNotNull();
                    assertThat(replayedOp.operation().traceContext().traceparent())
                            .isEqualTo(recordedOpTraceparent);
                });
    }

    @Test
    void httpRuntimeTransportEmitsClientSpanAndInjectsTraceparentToWorker() throws Exception {
        InMemorySpanExporter exporter = InMemorySpanExporter.create();
        AtomicReference<String> receivedTraceparent = new AtomicReference<>();
        AtomicReference<String> receivedTracestate = new AtomicReference<>();
        HttpServer worker = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        worker.createContext("/internal/managed-runtime/v2/status", exchange -> {
            receivedTraceparent.set(exchange.getRequestHeaders().getFirst(TraceContext.TRACEPARENT));
            receivedTracestate.set(exchange.getRequestHeaders().getFirst(TraceContext.TRACESTATE));
            byte[] body = ("{\"protocolVersion\":2,\"state\":\"settled\","
                    + "\"result\":{\"executionStatus\":\"success\",\"responseParts\":[{\"text\":\"ok\"}]}}")
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        worker.createContext("/internal/managed-runtime/v2/attest", exchange -> {
            receivedTraceparent.set(exchange.getRequestHeaders().getFirst(TraceContext.TRACEPARENT));
            receivedTracestate.set(exchange.getRequestHeaders().getFirst(TraceContext.TRACESTATE));
            byte[] body = ("{\"protocolVersion\":2,\"runtimeInstanceId\":\"rt-1\","
                    + "\"runtimeIncarnation\":\"inc-1\",\"leaseId\":\"lease-1\",\"epoch\":1,"
                    + "\"provisionRequestId\":\"prov-1\",\"tenantId\":\"tenant-1\","
                    + "\"workspaceId\":\"ws-1\",\"workspaceGeneration\":\"1\","
                    + "\"workspaceCwd\":\"/tmp\",\"capabilityDigest\":\"cap-1\","
                    + "\"isolationClass\":\"session\"}")
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        worker.start();
        try {
            new ApplicationContextRunner()
                    .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                    .withBean("testSpanExporter", SpanExporter.class, () -> exporter)
                    .withPropertyValues(
                            "qwen.managed-agent.telemetry.enabled=true",
                            "qwen.managed-agent.telemetry.otlp-endpoint=")
                    .run(context -> {
                        ManagedTracer tracer = context.getBean(ManagedTracer.class);
                        HttpRuntimeTransport transport = new HttpRuntimeTransport().withTracer(tracer);
                        URI endpoint = URI.create("http://127.0.0.1:" + worker.getAddress().getPort());
                        RuntimeScope scope = new RuntimeScope(
                                "tenant-1", "ws-1", "1", "/tmp", "cap-1", "session");
                        RuntimeLease lease = new RuntimeLease(
                                "rt-1", endpoint, "secret-token", "lease-1", 1L);
                        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                                scope, "iso-1", "local-process");
                        RuntimeProvisionSeed seed = new RuntimeProvisionSeed(
                                "prov-1", "rt-1", "inc-1", "lease-1", 1L, "secret-token");
                        RuntimeSession session = new RuntimeSession(
                                "hs-1", "rs-1", "bootstrap", scope);

                        TraceContext inbound = TraceContext.parse(
                                "00-" + TRACE_ID_1 + "-" + SPAN_ID_1 + "-01", "vendor=runtime");
                        try (ManagedTracer.SpanScope brokerSpan = tracer.spanBuilder("managed_agent.runtime.tool_execute")
                                .parent(inbound)
                                .start()) {
                            RuntimeAttestation attestation = transport.attest(lease, request, seed)
                                    .toCompletableFuture().get(5, TimeUnit.SECONDS);
                            assertThat(attestation.getRuntimeInstanceId()).isEqualTo("rt-1");
                            assertThat(receivedTraceparent.get())
                                    .isEqualTo("00-" + TRACE_ID_1 + "-"
                                            + brokerSpan.traceContext().orElseThrow().spanId() + "-01");
                            assertThat(receivedTracestate.get()).isEqualTo("vendor=runtime");

                            transport.status(lease, session, Map.of(
                                    "sessionId", "rs-1",
                                    "promptId", "p-1",
                                    "callId", "c-1",
                                    "argsDigest", "sha256:0000000000000000000000000000000000000000000000000000000000000000",
                                    "toolName", "read_file"), 0L)
                                    .toCompletableFuture().get(5, TimeUnit.SECONDS);
                        }

                        context.getBean(SdkTracerProvider.class).forceFlush().join(5, TimeUnit.SECONDS);
                        List<SpanData> spans = exporter.getFinishedSpanItems();
                        SpanData workerCall = spans.stream()
                                .filter(s -> "managed_agent.runtime.worker_call".equals(s.getName()))
                                .findFirst().orElseThrow();
                        assertThat(workerCall.getKind()).isEqualTo(SpanKind.CLIENT);
                        assertThat(workerCall.getTraceId()).isEqualTo(TRACE_ID_1);
                        assertThat(receivedTraceparent.get())
                                .isEqualTo("00-" + TRACE_ID_1 + "-" + workerCall.getSpanId() + "-01");
                        assertThat(receivedTracestate.get()).isEqualTo("vendor=runtime");
                    });
        } finally {
            worker.stop(0);
        }
    }

    @Test
    void aWorkerCallIssuedWhenAnEarlierOneCompletesStaysUnderTheBrokerSpan() throws Exception {
        InMemorySpanExporter exporter = InMemorySpanExporter.create();
        CountDownLatch release = new CountDownLatch(1);
        HttpServer worker = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        worker.createContext("/internal/managed-runtime/v2/status", exchange -> {
            try {
                release.await(5, TimeUnit.SECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            byte[] body = ("{\"protocolVersion\":2,\"state\":\"settled\","
                    + "\"result\":{\"executionStatus\":\"success\",\"responseParts\":[{\"text\":\"ok\"}]}}")
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        worker.start();
        try {
            new ApplicationContextRunner()
                    .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                    .withBean("testSpanExporter", SpanExporter.class, () -> exporter)
                    .withPropertyValues(
                            "qwen.managed-agent.telemetry.enabled=true",
                            "qwen.managed-agent.telemetry.otlp-endpoint=")
                    .run(context -> {
                        ManagedTracer tracer = context.getBean(ManagedTracer.class);
                        HttpRuntimeTransport transport = new HttpRuntimeTransport().withTracer(tracer);
                        RuntimeScope scope = new RuntimeScope(
                                "tenant-1", "ws-1", "1", "/tmp", "cap-1", "session");
                        RuntimeLease lease = new RuntimeLease("rt-1",
                                URI.create("http://127.0.0.1:" + worker.getAddress().getPort()),
                                "secret-token", "lease-1", 1L);
                        RuntimeSession session = new RuntimeSession("hs-1", "rs-1", "bootstrap", scope);
                        Map<String, Object> reference = Map.of(
                                "sessionId", "rs-1",
                                "promptId", "p-1",
                                "callId", "c-1",
                                "argsDigest", "sha256:" + "0".repeat(64),
                                "toolName", "read_file");
                        String brokerSpanId;
                        CompletableFuture<?> chained;
                        try (ManagedTracer.SpanScope brokerSpan = tracer.spanBuilder("managed_agent.runtime.tool_execute")
                                .parent(TraceContext.parse("00-" + TRACE_ID_1 + "-" + SPAN_ID_1 + "-01", null))
                                .start()) {
                            brokerSpanId = brokerSpan.traceContext().orElseThrow().spanId();
                            chained = transport.status(lease, session, reference, 0L)
                                    .thenCompose(first -> transport.status(lease, session, reference, 0L))
                                    .toCompletableFuture();
                        }
                        // The first call answers only now, so the second starts
                        // on the HTTP client thread, outside the broker scope.
                        release.countDown();
                        chained.get(5, TimeUnit.SECONDS);

                        context.getBean(SdkTracerProvider.class).forceFlush().join(5, TimeUnit.SECONDS);
                        List<SpanData> workerCalls = exporter.getFinishedSpanItems().stream()
                                .filter(span -> "managed_agent.runtime.worker_call".equals(span.getName()))
                                .toList();
                        assertThat(workerCalls).hasSize(2);
                        assertThat(workerCalls).allSatisfy(call -> {
                            assertThat(call.getTraceId()).isEqualTo(TRACE_ID_1);
                            assertThat(call.getParentSpanId()).isEqualTo(brokerSpanId);
                        });
                    });
        } finally {
            worker.stop(0);
        }
    }

    @Configuration(proxyBeanMethods = false)
    @EnableConfigurationProperties(ManagedAgentProperties.class)
    static class PropertiesConfiguration {
    }
}
