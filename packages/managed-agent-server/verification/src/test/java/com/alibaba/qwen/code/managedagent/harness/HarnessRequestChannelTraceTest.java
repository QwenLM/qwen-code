package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedTelemetryConfiguration;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Holder;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Exchange;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Outcome;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Reply;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Request;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.State;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.sdk.testing.exporter.InMemorySpanExporter;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.data.SpanData;
import io.opentelemetry.sdk.trace.export.SpanExporter;
import org.junit.jupiter.api.Test;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Configuration;

import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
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
    void canonicalHarnessRouteTemplatesIdsAcrossAllRoutesAndBoundsUnknownPaths() {
        assertThat(HarnessRequestChannel.canonicalHarnessRoute("/capabilities")).isEqualTo("/capabilities");
        assertThat(HarnessRequestChannel.canonicalHarnessRoute("/session")).isEqualTo("/session");
        assertThat(HarnessRequestChannel.canonicalHarnessRoute("/session/sess-1/prompt"))
                .isEqualTo("/session/:id/prompt");
        assertThat(HarnessRequestChannel.canonicalHarnessRoute("/session/sess-1/actions/req-99/resolve"))
                .isEqualTo("/session/:id/actions/:requestId/resolve");
        assertThat(HarnessRequestChannel.canonicalHarnessRoute(
                "/session/sess-1/extensions/skills/archives/prep-42"))
                .isEqualTo("/session/:id/extensions/skills/archives/:preparationId");
        assertThat(HarnessRequestChannel.canonicalHarnessRoute(
                "/session/sess-1/extensions/management/operations/op-7/continue"))
                .isEqualTo("/session/:id/extensions/management/operations/:operationId/continue");
        assertThat(HarnessRequestChannel.canonicalHarnessRoute(
                "/internal/hosted-harness/v1/managed-packages/prepare"))
                .isEqualTo("/internal/hosted-harness/v1/managed-packages/prepare");
        assertThat(HarnessRequestChannel.canonicalHarnessRoute(
                "/internal/hosted-harness/v1/managed-packages/123e4567-e89b-12d3-a456-426614174000/archive"))
                .isEqualTo("/internal/hosted-harness/v1/managed-packages/:id/archive");
        assertThat(HarnessRequestChannel.canonicalHarnessRoute(
                "/internal/hosted-harness/v1/managed-packages/123e4567-e89b-12d3-a456-426614174000"))
                .isEqualTo("/internal/hosted-harness/v1/managed-packages/:id");
        assertThat(HarnessRequestChannel.canonicalHarnessRoute("/side-queries/q-1/status"))
                .isEqualTo("/side-queries/:id/status");
        assertThat(HarnessRequestChannel.canonicalHarnessRoute("/side-queries")).isEqualTo("/side-queries");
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
