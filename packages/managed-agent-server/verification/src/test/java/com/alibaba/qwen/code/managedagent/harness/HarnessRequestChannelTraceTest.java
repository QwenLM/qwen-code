package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedTelemetryConfiguration;
import com.alibaba.qwen.code.managedagent.config.SpanRecorder;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessRequestStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Holder;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Exchange;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Outcome;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Reply;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Request;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.State;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.sdk.testing.exporter.InMemorySpanExporter;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.data.SpanData;
import io.opentelemetry.sdk.trace.export.SpanExporter;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;

import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class HarnessRequestChannelTraceTest {
    private static final String TRACE_ID = "7b8f2a109c3e45d1a6f7890bcdef1234";
    private static final String PARENT_SPAN_ID = "1234567890abcdef";

    @Test
    void exchangeOpensClientSpanAndInjectsTraceparentIntoQueuedRequestHeaders() {
        InMemorySpanExporter exporter = InMemorySpanExporter.create();
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                .withBean("testSpanExporter", SpanExporter.class, () -> exporter)
                .withPropertyValues(
                        "qwen.managed-agent.telemetry.enabled=true",
                        "qwen.managed-agent.telemetry.otlp-endpoint=")
                .run(context -> {
                    ManagedTracer tracer = context.getBean(ManagedTracer.class);
                    HarnessPlacementStore placements = mock(HarnessPlacementStore.class);
                    HarnessRequestStore requests = mock(HarnessRequestStore.class);
                    Placement placement = new Placement(
                            "tenant-1", "sess-1", "ws-1", "inst-1", "boot-1", 3L, "ACTIVE");
                    when(placements.holder("tenant-1", "sess-1"))
                            .thenReturn(new Holder(placement, true, true));
                    when(placements.placementOf("inst-1", "boot-1", "sess-1"))
                            .thenReturn(placement);

                    AtomicReference<Exchange> queued = new AtomicReference<>();
                    when(requests.enqueue(any(), anyString(), any(), anyLong())).thenAnswer(invocation -> {
                        Exchange exchange = invocation.getArgument(2);
                        queued.set(exchange);
                        return new Request("tenant-1", "sess-1", invocation.getArgument(1),
                                3L, System.currentTimeMillis() + 30_000L, exchange);
                    });
                    when(requests.find(anyString(), anyString())).thenReturn(new Outcome(
                            State.ANSWERED, true, new Reply(202,
                                    Map.of("content-type", "application/json"),
                                    "{\"promptId\":\"p-1\"}".getBytes(StandardCharsets.UTF_8))));

                    HolderWaits waits = new HolderWaits(placements, () -> requests);
                    HarnessRequestChannel channel = new HarnessRequestChannel(
                            "inst-1", "boot-1", placements, requests, waits, () -> {}, () -> null, tracer);

                    TraceContext inbound = TraceContext.parse(
                            "00-" + TRACE_ID + "-" + PARENT_SPAN_ID + "-01", "vendor=abc");
                    try (ManagedTracer.SpanScope dispatch = tracer.spanBuilder("managed_agent.turn.dispatch")
                            .parent(inbound)
                            .start()) {
                        HttpRequest httpRequest = HttpRequest.newBuilder(
                                        URI.create("http://harness.local/session/sess-1/prompt"))
                                .timeout(Duration.ofSeconds(5))
                                .header("Content-Type", "application/json")
                                .POST(HttpRequest.BodyPublishers.ofString("{\"text\":\"hi\"}"))
                                .build();
                        HttpResponse<String> response = channel.forSession("sess-1", () -> {
                            try {
                                return channel.send(httpRequest, HttpResponse.BodyHandlers.ofString());
                            } catch (Exception error) {
                                throw new IllegalStateException(error);
                            }
                        });
                        assertThat(response.statusCode()).isEqualTo(202);
                    } finally {
                        channel.close();
                    }

                    context.getBean(SdkTracerProvider.class).forceFlush().join(5, TimeUnit.SECONDS);
                    List<SpanData> spans = exporter.getFinishedSpanItems();
                    SpanData exchangeSpan = spans.stream()
                            .filter(s -> "managed_agent.harness.exchange".equals(s.getName()))
                            .findFirst().orElseThrow();
                    assertThat(exchangeSpan.getKind()).isEqualTo(SpanKind.CLIENT);
                    assertThat(exchangeSpan.getTraceId()).isEqualTo(TRACE_ID);
                    assertThat(SpanRecorder.attribute(exchangeSpan, "http.route"))
                            .isEqualTo("/session/:id/prompt");
                    assertThat(SpanRecorder.longAttribute(exchangeSpan,
                            "managed_agent.harness.exchange.enqueue_ms")).isGreaterThanOrEqualTo(0L);
                    assertThat(SpanRecorder.attribute(exchangeSpan,
                            "managed_agent.harness.exchange.queue_outcome")).isEqualTo("delivered");
                    assertThat(SpanRecorder.attribute(exchangeSpan,
                            "managed_agent.harness.exchange.execution_outcome")).isEqualTo("ok");
                    assertThat(SpanRecorder.longAttribute(exchangeSpan,
                            "managed_agent.harness.exchange.queue_wait_ms")).isNull();
                    assertThat(SpanRecorder.longAttribute(exchangeSpan,
                            "managed_agent.harness.exchange.execution_ms")).isNull();

                    Exchange captured = queued.get();
                    assertThat(captured).isNotNull();
                    String injectedTraceparent = captured.headers().get(TraceContext.TRACEPARENT);
                    assertThat(injectedTraceparent)
                            .isEqualTo("00-" + TRACE_ID + "-" + exchangeSpan.getSpanId() + "-01");
                    assertThat(captured.headers().get(TraceContext.TRACESTATE))
                            .isEqualTo("vendor=abc");
                });
    }

    @Test
    @Timeout(15)
    void promptExchangeRecordsStoreTimingsMatchingMetricsAndSurvivesRequestCleanup() throws Exception {
        JdbcDataSource dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:exchange_trace_phase_" + UUID.randomUUID().toString().replace("-", "")
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(dataSource);
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(dataSource);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                + " VALUES ('tenant-1', 'sess-1', 'qwen-code', 1, 1)");
        JdbcHarnessPlacementStore placements = new JdbcHarnessPlacementStore(jdbc);
        JdbcHarnessRequestStore store = new JdbcHarnessRequestStore(jdbc);
        placements.recordDemand("tenant-1", "sess-1");
        Placement placement = placements.claim("tenant-1", "sess-1",
                new Placement("tenant-1", "sess-1", null, null, null, 0L, "ACTIVE"),
                "inst-1", "boot-1").placement();
        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = NULL"
                + " WHERE tenant_id = 'tenant-1' AND session_id = 'sess-1'");
        assertThat(placement).isNotNull();

        SpanRecorder recorder = new SpanRecorder();
        List<Long> recordedQueueWaitNanos = new CopyOnWriteArrayList<>();
        List<Long> recordedExecutionNanos = new CopyOnWriteArrayList<>();
        ManagedMetrics metrics = new ManagedMetrics() {
            @Override
            public void recordHarnessExchangeQueueWait(String route, String outcome, long durationNanos) {
                recordedQueueWaitNanos.add(durationNanos);
            }

            @Override
            public void recordHarnessExchangeExecution(String route, String outcome, long durationNanos) {
                recordedExecutionNanos.add(durationNanos);
            }
        };
        HolderWaits waits = new HolderWaits(placements, () -> store);
        AtomicReference<String> requestIdRef = new AtomicReference<>();
        AtomicReference<String> deliveredTraceparent = new AtomicReference<>();
        CountDownLatch enqueued = new CountDownLatch(1);
        HarnessRequestChannel observingChannel = new HarnessRequestChannel(
                "inst-1", "boot-1", placements, store, waits, enqueued::countDown, () -> null,
                recorder.tracer, metrics);

        try (var poller = Executors.newSingleThreadExecutor()) {
            Future<?> worker = poller.submit(() -> {
                try {
                    assertThat(enqueued.await(5, TimeUnit.SECONDS)).isTrue();
                    Thread.sleep(20);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return;
                }
                List<Request> batch = store.deliver("boot-1", 4, 1_000_000L, null);
                assertThat(batch).hasSize(1);
                Request req = batch.getFirst();
                requestIdRef.set(req.requestId());
                deliveredTraceparent.set(req.exchange().headers().get(TraceContext.TRACEPARENT));
                try {
                    Thread.sleep(25);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
                store.reply(req.tenantId(), req.requestId(), "boot-1", new Reply(
                        202, Map.of("content-type", "application/json"),
                        "{\"promptId\":\"p-1\"}".getBytes(StandardCharsets.UTF_8)));
                waits.answered(req.tenantId(), req.requestId());
            });

            TraceContext inbound = TraceContext.parse(
                    "00-" + TRACE_ID + "-" + PARENT_SPAN_ID + "-01", "vendor=phase");
            try (ManagedTracer.SpanScope dispatch = recorder.tracer.spanBuilder("managed_agent.turn.dispatch")
                    .parent(inbound)
                    .start()) {
                HttpRequest request = HttpRequest.newBuilder(
                                URI.create("http://harness.local/session/sess-1/prompt"))
                        .timeout(Duration.ofSeconds(5))
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString("{\"text\":\"secret-prompt-payload\"}"))
                        .build();
                HttpResponse<String> response = observingChannel.forSession("sess-1", () -> {
                    try {
                        return observingChannel.send(request, HttpResponse.BodyHandlers.ofString());
                    } catch (Exception error) {
                        throw new IllegalStateException(error);
                    }
                });
                assertThat(response.statusCode()).isEqualTo(202);
            }
            worker.get(5, TimeUnit.SECONDS);
        } finally {
            observingChannel.close();
            waits.close();
        }

        String requestId = requestIdRef.get();
        assertThat(requestId).isNotBlank();
        Outcome persisted = store.find("tenant-1", requestId);
        assertThat(persisted).isNotNull();
        assertThat(persisted.queueWaitMillis()).isNotNull();
        assertThat(persisted.executionMillis()).isNotNull();

        // Simulate sweep/retirement cleanup removing ma_harness_request rows.
        jdbc.update("DELETE FROM ma_harness_request WHERE tenant_id = 'tenant-1' AND request_id = ?", requestId);
        assertThat(store.find("tenant-1", requestId)).isNull();

        List<SpanData> exchangeSpans = recorder.spans("managed_agent.harness.exchange");
        assertThat(exchangeSpans).hasSize(1);
        SpanData span = exchangeSpans.getFirst();
        assertThat(deliveredTraceparent.get()).isEqualTo("00-" + TRACE_ID + "-" + span.getSpanId() + "-01");
        assertThat(SpanRecorder.longAttribute(span, "http.response.status_code")).isEqualTo(202L);
        assertThat(SpanRecorder.booleanAttribute(span, "managed_agent.harness.turn_start")).isTrue();
        assertThat(SpanRecorder.longAttribute(span, "managed_agent.harness.exchange.enqueue_ms"))
                .isGreaterThanOrEqualTo(0L);
        assertThat(SpanRecorder.longAttribute(span, "managed_agent.harness.exchange.queue_wait_ms"))
                .isEqualTo(persisted.queueWaitMillis());
        assertThat(SpanRecorder.longAttribute(span, "managed_agent.harness.exchange.execution_ms"))
                .isEqualTo(persisted.executionMillis())
                .isGreaterThanOrEqualTo(15L);
        assertThat(SpanRecorder.attribute(span, "managed_agent.harness.exchange.queue_outcome"))
                .isEqualTo("delivered");
        assertThat(SpanRecorder.attribute(span, "managed_agent.harness.exchange.execution_outcome"))
                .isEqualTo("ok");

        assertThat(recordedQueueWaitNanos).containsExactly(
                TimeUnit.MILLISECONDS.toNanos(persisted.queueWaitMillis()));
        assertThat(recordedExecutionNanos).containsExactly(
                TimeUnit.MILLISECONDS.toNanos(persisted.executionMillis()));
        span.getAttributes().forEach((key, value) -> {
            assertThat(String.valueOf(value)).doesNotContain("secret-prompt-payload");
            assertThat(String.valueOf(value)).doesNotContain("http://harness.local");
        });
    }

    @Test
    void exchangePhaseTimingsReflectNonOkHolderChangeTimeoutAndEnqueueFailureOutcomes() throws Exception {
        Placement placement = new Placement("tenant-1", "sess-1", "ws-1", "inst-1", "boot-1", 2L, "ACTIVE");
        HarnessPlacementStore placements = mock(HarnessPlacementStore.class);
        HarnessRequestStore requests = mock(HarnessRequestStore.class);
        when(placements.holder("tenant-1", "sess-1")).thenReturn(new Holder(placement, true, true));
        when(placements.placementOf("inst-1", "boot-1", "sess-1")).thenReturn(placement);
        when(requests.enqueue(any(), anyString(), any(), anyLong())).thenAnswer(invocation ->
                new Request("tenant-1", "sess-1", invocation.getArgument(1),
                        2L, System.currentTimeMillis() + 5_000L, invocation.getArgument(2)));

        SpanRecorder recorder = new SpanRecorder();
        HolderWaits waits = new HolderWaits(placements, () -> requests);
        HarnessRequestChannel channel = new HarnessRequestChannel(
                "inst-1", "boot-1", placements, requests, waits, () -> {}, () -> null,
                recorder.tracer, ManagedMetrics.NOOP);
        HttpRequest statusReq = HttpRequest.newBuilder(URI.create("http://harness.local/session/sess-1/status"))
                .timeout(Duration.ofSeconds(2)).GET().build();
        try {
            when(requests.find(anyString(), anyString())).thenReturn(new Outcome(
                    State.ANSWERED, true, new Reply(503, Map.of(), new byte[0]), 12L, 85L));
            HttpResponse<String> serverErr = channel.send(statusReq, HttpResponse.BodyHandlers.ofString());
            assertThat(serverErr.statusCode()).isEqualTo(503);

            when(requests.find(anyString(), anyString())).thenReturn(new Outcome(
                    State.EXPIRED, false, null, 20L, null));
            assertThatThrownBy(() -> channel.send(statusReq, HttpResponse.BodyHandlers.ofString()))
                    .hasMessageContaining("Harness");

            when(requests.find(anyString(), anyString())).thenReturn(new Outcome(
                    State.EXPIRED, true, null, 15L, 200L));
            assertThatThrownBy(() -> channel.send(statusReq, HttpResponse.BodyHandlers.ofString()))
                    .isInstanceOf(HttpTimeoutException.class);

            when(requests.enqueue(any(), anyString(), any(), anyLong()))
                    .thenThrow(new IllegalStateException("enqueue-boom"));
            assertThatThrownBy(() -> channel.send(statusReq, HttpResponse.BodyHandlers.ofString()))
                    .isInstanceOf(IllegalStateException.class);
        } finally {
            channel.close();
            waits.close();
        }

        List<SpanData> spans = recorder.spans("managed_agent.harness.exchange");
        assertThat(spans).hasSize(4);

        SpanData serverErrorSpan = spans.get(0);
        assertThat(SpanRecorder.longAttribute(serverErrorSpan, "managed_agent.harness.exchange.enqueue_ms"))
                .isGreaterThanOrEqualTo(0L);
        assertThat(SpanRecorder.longAttribute(serverErrorSpan, "managed_agent.harness.exchange.queue_wait_ms"))
                .isEqualTo(12L);
        assertThat(SpanRecorder.longAttribute(serverErrorSpan, "managed_agent.harness.exchange.execution_ms"))
                .isEqualTo(85L);
        assertThat(SpanRecorder.attribute(serverErrorSpan, "managed_agent.harness.exchange.queue_outcome"))
                .isEqualTo("delivered");
        assertThat(SpanRecorder.attribute(serverErrorSpan, "managed_agent.harness.exchange.execution_outcome"))
                .isEqualTo("server_error");

        SpanData holderChangedSpan = spans.get(1);
        assertThat(SpanRecorder.longAttribute(holderChangedSpan, "managed_agent.harness.exchange.enqueue_ms"))
                .isGreaterThanOrEqualTo(0L);
        assertThat(SpanRecorder.longAttribute(holderChangedSpan, "managed_agent.harness.exchange.queue_wait_ms"))
                .isEqualTo(20L);
        assertThat(SpanRecorder.longAttribute(holderChangedSpan, "managed_agent.harness.exchange.execution_ms"))
                .isNull();
        assertThat(SpanRecorder.attribute(holderChangedSpan, "managed_agent.harness.exchange.queue_outcome"))
                .isEqualTo("holder_changed");
        assertThat(SpanRecorder.attribute(holderChangedSpan, "managed_agent.harness.exchange.execution_outcome"))
                .isNull();

        SpanData expiredDeliveredSpan = spans.get(2);
        assertThat(SpanRecorder.longAttribute(expiredDeliveredSpan, "managed_agent.harness.exchange.enqueue_ms"))
                .isGreaterThanOrEqualTo(0L);
        assertThat(SpanRecorder.longAttribute(expiredDeliveredSpan, "managed_agent.harness.exchange.queue_wait_ms"))
                .isEqualTo(15L);
        assertThat(SpanRecorder.longAttribute(expiredDeliveredSpan, "managed_agent.harness.exchange.execution_ms"))
                .isEqualTo(200L);
        assertThat(SpanRecorder.attribute(expiredDeliveredSpan, "managed_agent.harness.exchange.queue_outcome"))
                .isEqualTo("delivered");
        assertThat(SpanRecorder.attribute(expiredDeliveredSpan, "managed_agent.harness.exchange.execution_outcome"))
                .isEqualTo("expired");

        SpanData enqueueFailedSpan = spans.get(3);
        assertThat(SpanRecorder.longAttribute(enqueueFailedSpan, "managed_agent.harness.exchange.enqueue_ms"))
                .isGreaterThanOrEqualTo(0L);
        assertThat(SpanRecorder.longAttribute(enqueueFailedSpan, "managed_agent.harness.exchange.queue_wait_ms"))
                .isNull();
        assertThat(SpanRecorder.longAttribute(enqueueFailedSpan, "managed_agent.harness.exchange.execution_ms"))
                .isNull();
        assertThat(SpanRecorder.attribute(enqueueFailedSpan, "managed_agent.harness.exchange.queue_outcome"))
                .isNull();
        assertThat(SpanRecorder.attribute(enqueueFailedSpan, "managed_agent.harness.exchange.execution_outcome"))
                .isNull();
    }

    @Test
    @Timeout(10)
    void exchangePhaseTimingsRecordNegotiatedAndInterruptedMonotonicFallbacks() throws Exception {
        Placement placement = new Placement("tenant-1", "sess-1", "ws-1", "inst-1", "boot-1", 2L, "ACTIVE");
        HarnessPlacementStore placements = mock(HarnessPlacementStore.class);
        HarnessRequestStore requests = mock(HarnessRequestStore.class);
        when(placements.holder("tenant-1", "sess-1")).thenReturn(new Holder(placement, true, true));
        when(placements.placementOf("inst-1", "boot-1", "sess-1")).thenReturn(placement);
        when(requests.enqueue(any(), anyString(), any(), anyLong())).thenAnswer(invocation ->
                new Request("tenant-1", "sess-1", invocation.getArgument(1),
                        2L, System.currentTimeMillis() + 5_000L, invocation.getArgument(2)));

        SpanRecorder recorder = new SpanRecorder();
        HolderWaits waits = new HolderWaits(placements, () -> requests);
        AtomicReference<byte[]> capabilities = new AtomicReference<>();
        HarnessRequestChannel channel = new HarnessRequestChannel(
                "inst-1", "boot-1", placements, requests, waits,
                () -> capabilities.set("{\"capabilities\":[]}".getBytes(StandardCharsets.UTF_8)),
                capabilities::get, recorder.tracer, ManagedMetrics.NOOP);
        try {
            // 1. Capabilities negotiation answered by polled document after enqueue.
            when(requests.find(anyString(), anyString())).thenReturn(new Outcome(State.PENDING, false, null));
            HttpRequest capsReq = HttpRequest.newBuilder(URI.create("http://harness.local/capabilities"))
                    .timeout(Duration.ofSeconds(2)).GET().build();
            HttpResponse<String> negotiated = channel.forSession("sess-1", () -> {
                try {
                    return channel.send(capsReq, HttpResponse.BodyHandlers.ofString());
                } catch (Exception error) {
                    throw new IllegalStateException(error);
                }
            });
            assertThat(negotiated.statusCode()).isEqualTo(200);

            // 2. Interrupted while waiting before delivery.
            HttpRequest statusReq = HttpRequest.newBuilder(URI.create("http://harness.local/session/sess-1/status"))
                    .timeout(Duration.ofSeconds(2)).GET().build();
            Thread.currentThread().interrupt();
            try {
                assertThatThrownBy(() -> channel.send(statusReq, HttpResponse.BodyHandlers.ofString()))
                        .isInstanceOf(InterruptedException.class);
            } finally {
                Thread.interrupted();
            }
        } finally {
            channel.close();
            waits.close();
        }

        List<SpanData> spans = recorder.spans("managed_agent.harness.exchange");
        assertThat(spans).hasSize(2);

        SpanData negotiatedSpan = spans.get(0);
        assertThat(SpanRecorder.longAttribute(negotiatedSpan, "managed_agent.harness.exchange.enqueue_ms"))
                .isGreaterThanOrEqualTo(0L);
        assertThat(SpanRecorder.longAttribute(negotiatedSpan, "managed_agent.harness.exchange.queue_wait_ms"))
                .isGreaterThanOrEqualTo(0L);
        assertThat(SpanRecorder.attribute(negotiatedSpan, "managed_agent.harness.exchange.queue_outcome"))
                .isEqualTo("negotiated");
        assertThat(SpanRecorder.longAttribute(negotiatedSpan, "managed_agent.harness.exchange.execution_ms"))
                .isNull();
        assertThat(SpanRecorder.attribute(negotiatedSpan, "managed_agent.harness.exchange.execution_outcome"))
                .isNull();

        SpanData interruptedSpan = spans.get(1);
        assertThat(SpanRecorder.longAttribute(interruptedSpan, "managed_agent.harness.exchange.enqueue_ms"))
                .isGreaterThanOrEqualTo(0L);
        assertThat(SpanRecorder.longAttribute(interruptedSpan, "managed_agent.harness.exchange.queue_wait_ms"))
                .isGreaterThanOrEqualTo(0L);
        assertThat(SpanRecorder.attribute(interruptedSpan, "managed_agent.harness.exchange.queue_outcome"))
                .isEqualTo("interrupted");
        assertThat(SpanRecorder.longAttribute(interruptedSpan, "managed_agent.harness.exchange.execution_ms"))
                .isNull();
        assertThat(SpanRecorder.attribute(interruptedSpan, "managed_agent.harness.exchange.execution_outcome"))
                .isNull();
    }

    @Test
    void canonicalHarnessRouteTemplatesIdsAcrossAllRoutesAndBoundsUnknownPaths() {
        List<String> templates = HarnessRequestChannel.routeTemplates();
        assertThat(templates).isNotEmpty();
        for (String template : templates) {
            String[] segments = template.split("/", -1);
            for (int i = 0; i < segments.length; i++) {
                if (segments[i].startsWith(":")) {
                    segments[i] = "val-" + segments[i].substring(1) + "-123";
                }
            }
            String concrete = String.join("/", segments);
            assertThat(HarnessRequestChannel.canonicalHarnessRoute(concrete))
                    .as("template %s", template)
                    .isEqualTo(template);
            assertThat(HarnessRequestChannel.canonicalHarnessRoute(concrete + "/"))
                    .as("trailing slash for %s", template)
                    .isEqualTo(template);
        }
        assertThat(HarnessRequestChannel.canonicalHarnessRoute("/session/sess-1/future-endpoint/uuid-123"))
                .isEqualTo("/session/:id/*");
        assertThat(HarnessRequestChannel.canonicalHarnessRoute("/unknown/uuid-123/extra"))
                .isEqualTo("/*");
        assertThat(HarnessRequestChannel.canonicalHarnessRoute(null)).isEmpty();
    }

    @Configuration(proxyBeanMethods = false)
    @EnableConfigurationProperties(ManagedAgentProperties.class)
    static class PropertiesConfiguration {
    }
}
