package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.api.ManagedSessionStoreController;
import com.alibaba.qwen.code.managedagent.api.RequestIdFilter;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.api.TraceIdResponseFilter;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedUserMessageStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionResourceObjects;
import com.alibaba.qwen.code.managedagent.persistence.ManagedNativeJournalSnapshots;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.http.RuntimeBrokerHttpController;
import io.micrometer.common.KeyValue;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import io.micrometer.tracing.Tracer;
import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.sdk.testing.exporter.InMemorySpanExporter;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.data.SpanData;
import io.opentelemetry.sdk.trace.export.SpanExporter;
import jakarta.servlet.FilterChain;
import org.junit.jupiter.api.Test;
import org.slf4j.MDC;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.actuate.autoconfigure.observation.ObservationAutoConfiguration;
import org.springframework.boot.actuate.autoconfigure.opentelemetry.OpenTelemetryAutoConfiguration;
import org.springframework.boot.actuate.autoconfigure.tracing.MicrometerTracingAutoConfiguration;
import org.springframework.boot.actuate.autoconfigure.tracing.OpenTelemetryTracingAutoConfiguration;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpHeaders;
import org.springframework.http.server.observation.ServerRequestObservationContext;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.web.servlet.HandlerMapping;

import javax.sql.DataSource;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ManagedTelemetryIntegrationTest {
    private static final String TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
    private static final String SPAN_ID = "00f067aa0ba902b7";

    @Test
    void traceContextValidatesW3cTraceparentAndTracestate() {
        TraceContext valid = TraceContext.parse(
                "00-" + TRACE_ID.toUpperCase() + "-" + SPAN_ID.toUpperCase() + "-01",
                "  vendor=val1,foo=bar  ");
        assertThat(valid).isNotNull();
        assertThat(valid.traceId()).isEqualTo(TRACE_ID);
        assertThat(valid.spanId()).isEqualTo(SPAN_ID);
        assertThat(valid.isSampled()).isTrue();
        assertThat(valid.traceparent()).isEqualTo("00-" + TRACE_ID + "-" + SPAN_ID + "-01");
        assertThat(valid.tracestate()).isEqualTo("vendor=val1,foo=bar");

        TraceContext unsampled = TraceContext.parse("00-" + TRACE_ID + "-" + SPAN_ID + "-00", null);
        assertThat(unsampled).isNotNull();
        assertThat(unsampled.isSampled()).isFalse();
        assertThat(unsampled.forceSampled().isSampled()).isTrue();
        assertThat(unsampled.forceSampled().traceparent()).endsWith("-01");

        TraceContext futureVersion = TraceContext.parse("01-" + TRACE_ID + "-" + SPAN_ID + "-01-extra", null);
        assertThat(futureVersion).isNotNull();
        assertThat(futureVersion.traceId()).isEqualTo(TRACE_ID);

        assertThat(TraceContext.parse("ff-" + TRACE_ID + "-" + SPAN_ID + "-01", null)).isNull();
        assertThat(TraceContext.parse("00-00000000000000000000000000000000-" + SPAN_ID + "-01", null)).isNull();
        assertThat(TraceContext.parse("00-" + TRACE_ID + "-0000000000000000-01", null)).isNull();
        assertThat(TraceContext.parse("not-a-traceparent", null)).isNull();

        TraceContext badState = TraceContext.parse("00-" + TRACE_ID + "-" + SPAN_ID + "-01", "a=1\nb=2");
        assertThat(badState).isNotNull();
        assertThat(badState.tracestate()).isNull();

        String validParent = "00-" + TRACE_ID + "-" + SPAN_ID + "-01";
        assertThat(TraceContext.parse(validParent, "123@tenant=val 1 , vendor_a=ok/2").tracestate())
                .isEqualTo("123@tenant=val 1 , vendor_a=ok/2");
        for (String preservedEmptyMemberState : List.of("a=1,", ",a=1", "a=1,,b=2", "a=1, \t ,b=2")) {
            assertThat(TraceContext.parse(validParent, preservedEmptyMemberState).tracestate())
                    .as("empty/OWS list members preserved per W3C §3.3.1: %s", preservedEmptyMemberState)
                    .isEqualTo(preservedEmptyMemberState);
        }
        for (String malformedState : List.of(
                "not-a-list", "UPPER=val", "vendor=", "=val", "a=1,a=2",
                ",", ", ,", "a=1=2", "a=1\n", "a=val\t1")) {
            TraceContext parsed = TraceContext.parse(validParent, malformedState);
            assertThat(parsed).as("valid traceparent kept for %s", malformedState).isNotNull();
            assertThat(parsed.tracestate()).as("malformed tracestate dropped: %s", malformedState).isNull();
        }
        String maxMembers = java.util.stream.IntStream.range(0, 32)
                .mapToObj(i -> "k" + i + "=v")
                .collect(java.util.stream.Collectors.joining(","));
        assertThat(TraceContext.parse(validParent, maxMembers).tracestate()).isEqualTo(maxMembers);
        String tooManyMembers = java.util.stream.IntStream.range(0, 33)
                .mapToObj(i -> "k" + i + "=v")
                .collect(java.util.stream.Collectors.joining(","));
        assertThat(TraceContext.parse(validParent, tooManyMembers).tracestate()).isNull();
        assertThat(TraceContext.parse(validParent, "a=1" + ",".repeat(32)).tracestate()).isNull();

        String maxValue = "k=" + "x".repeat(256);
        assertThat(TraceContext.parse(validParent, maxValue).tracestate()).isEqualTo(maxValue);
        assertThat(TraceContext.parse(validParent, maxValue + "x").tracestate()).isNull();

        String future = "01-" + TRACE_ID + "-" + SPAN_ID + "-01-";
        String longest = future + "x".repeat(TraceContext.MAX_TRACEPARENT_LENGTH - future.length());
        assertThat(TraceContext.parse(longest, null)).isNotNull();
        assertThat(TraceContext.parse(longest + "x", null)).isNull();
        String state = "a=" + "x".repeat(256) + ",b=" + "y".repeat(TraceContext.MAX_TRACESTATE_BYTES - 261);
        assertThat(state).hasSize(TraceContext.MAX_TRACESTATE_BYTES);
        assertThat(TraceContext.parse(longest, state).tracestate()).isEqualTo(state);
        assertThat(TraceContext.parse(longest, state + "y").tracestate()).isNull();
    }

    @Test
    void telemetryPropertiesValidateProtocolRatioAndEndpoints() {
        ManagedAgentProperties.Telemetry telemetry = new ManagedAgentProperties.Telemetry();
        assertThat(telemetry.isEnabled()).isFalse();
        assertThat(telemetry.normalizedProtocol()).isEqualTo("http/protobuf");
        assertThat(telemetry.getSamplingRatio()).isEqualTo(1.0);
        assertThat(telemetry.isInboundForceSampled()).isTrue();

        telemetry.setEnabled(true);
        telemetry.setOtlpProtocol("http");
        assertThat(telemetry.normalizedProtocol()).isEqualTo("http/protobuf");
        telemetry.validate();

        telemetry.setOtlpProtocol("grpc");
        telemetry.validate();

        telemetry.setOtlpProtocol("http/json");
        assertThatThrownBy(telemetry::validate)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("otlp-protocol");

        telemetry.setOtlpProtocol("http/protobuf");
        for (double invalid : new double[] {1.5, -0.1, Double.NaN, Double.POSITIVE_INFINITY}) {
            telemetry.setSamplingRatio(invalid);
            assertThatThrownBy(telemetry::validate)
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("sampling-ratio");
        }
        for (double valid : new double[] {0.0, 1.0, 0.5}) {
            telemetry.setSamplingRatio(valid);
            telemetry.validate();
        }
        telemetry.setOtlpTracesEndpoint("not a uri");
        assertThatThrownBy(telemetry::validate)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("URI");
    }

    @Test
    void resolvesVerbatimAgentLoopEndpointAndStandardOtlpPaths() {
        ManagedAgentProperties.Telemetry telemetry = new ManagedAgentProperties.Telemetry();
        telemetry.setOtlpEndpoint("http://127.0.0.1:4318");
        assertThat(ManagedTelemetryConfiguration.resolveTracesEndpoint(telemetry, "http/protobuf"))
                .isEqualTo("http://127.0.0.1:4318/v1/traces");
        assertThat(ManagedTelemetryConfiguration.resolveTracesEndpoint(telemetry, "grpc"))
                .isEqualTo("http://127.0.0.1:4318");

        telemetry.setOtlpEndpoint("http://127.0.0.1:4318/v1/traces");
        assertThat(ManagedTelemetryConfiguration.resolveTracesEndpoint(telemetry, "http/protobuf"))
                .isEqualTo("http://127.0.0.1:4318/v1/traces");

        for (String signalPath : List.of("/v1/traces/", "/adapt_token_123/api/otlp/traces/")) {
            telemetry.setOtlpEndpoint("http://127.0.0.1:4318" + signalPath);
            assertThat(ManagedTelemetryConfiguration.resolveTracesEndpoint(telemetry, "http/protobuf"))
                    .isEqualTo("http://127.0.0.1:4318" + signalPath);
        }
        telemetry.setOtlpEndpoint("http://127.0.0.1:4318/base/");
        assertThat(ManagedTelemetryConfiguration.resolveTracesEndpoint(telemetry, "http/protobuf"))
                .isEqualTo("http://127.0.0.1:4318/base/v1/traces");

        telemetry.setOtlpEndpoint("http://collector:4318?tenant=x");
        assertThat(ManagedTelemetryConfiguration.resolveTracesEndpoint(telemetry, "http/protobuf"))
                .isEqualTo("http://collector:4318/v1/traces?tenant=x");

        telemetry.setOtlpEndpoint("http://collector:4318/?tenant=x");
        assertThat(ManagedTelemetryConfiguration.resolveTracesEndpoint(telemetry, "http/protobuf"))
                .isEqualTo("http://collector:4318/v1/traces?tenant=x");

        telemetry.setOtlpEndpoint("http://collector:4318/base?tenant=x");
        assertThat(ManagedTelemetryConfiguration.resolveTracesEndpoint(telemetry, "http/protobuf"))
                .isEqualTo("http://collector:4318/base/v1/traces?tenant=x");

        telemetry.setOtlpEndpoint("http://collector:4318/v1/traces?tenant=x");
        assertThat(ManagedTelemetryConfiguration.resolveTracesEndpoint(telemetry, "http/protobuf"))
                .isEqualTo("http://collector:4318/v1/traces?tenant=x");

        telemetry.setOtlpEndpoint("http://collector:4318#frag");
        assertThat(ManagedTelemetryConfiguration.resolveTracesEndpoint(telemetry, "http/protobuf"))
                .isEqualTo("http://collector:4318/v1/traces#frag");

        String agentLoopUrl = "https://tracing-analysis-dc-hz.aliyuncs.com/adapt_token_123/api/otlp/traces";
        telemetry.setOtlpTracesEndpoint(agentLoopUrl);
        assertThat(ManagedTelemetryConfiguration.resolveTracesEndpoint(telemetry, "http/protobuf"))
                .isEqualTo(agentLoopUrl);
    }

    @Test
    void parsesOtelHeadersAndFiltersNoisyPaths() {
        Map<String, String> parsed = new LinkedHashMap<>();
        ManagedTelemetryConfiguration.parseKeyValueList(
                "Authorization=Bearer%20tok%3D%3D, X-Custom = a=b , X-Raw=Basic a+b/c%2B==, X-Bad=1+%zz, invalid, =empty",
                parsed);
        assertThat(parsed)
                .containsEntry("Authorization", "Bearer tok==")
                .containsEntry("X-Custom", "a=b")
                .containsEntry("X-Raw", "Basic a+b/c+==")
                .containsEntry("X-Bad", "1+%zz")
                .hasSize(4);

        assertThat(ManagedTelemetryConfiguration.isNoisyPath("/actuator/health")).isTrue();
        assertThat(ManagedTelemetryConfiguration.isNoisyPath("/actuator/health/readiness")).isTrue();
        assertThat(ManagedTelemetryConfiguration.isNoisyPath("/actuator/info")).isTrue();
        assertThat(ManagedTelemetryConfiguration.isNoisyPath("/internal/managed-harness-work/v1/poll")).isTrue();
        assertThat(ManagedTelemetryConfiguration.isNoisyPath("/internal/managed-ops/v1/status")).isTrue();
        assertThat(ManagedTelemetryConfiguration.isNoisyPath("/session/s1/heartbeat")).isTrue();
        assertThat(ManagedTelemetryConfiguration.isNoisyPath("/internal/runtime-broker/v1/executions")).isTrue();
        assertThat(ManagedTelemetryConfiguration.isNoisyRequest("GET", "/v1/agents/sessions/s1/events")).isTrue();
        assertThat(ManagedTelemetryConfiguration.isNoisyRequest("POST", "/api/agent/web-shell/v1/events/stream")).isTrue();
        assertThat(ManagedTelemetryConfiguration.isNoisyRequest("GET", "/acp")).isTrue();
        assertThat(ManagedTelemetryConfiguration.isNoisyRequest("POST", "/acp")).isFalse();
        assertThat(ManagedTelemetryConfiguration.isNoisyRequest("GET", "/v1/agents/sessions/s1/side-queries/q1/events")).isTrue();
        assertThat(ManagedTelemetryConfiguration.isNoisyRequest("POST", "/api/agent/web-shell/v1/session-side-queries/stream")).isTrue();
        assertThat(ManagedTelemetryConfiguration.isNoisyRequest("POST", "/api/agent/web-shell/v1/client-files/requests/stream")).isTrue();
        assertThat(ManagedTelemetryConfiguration.isNoisyRequest("POST", "/internal/managed-session-store/v1/sessions/s1/writers:renew")).isTrue();
        assertThat(ManagedTelemetryConfiguration.isNoisyRequest("POST", "/internal/managed-session-store/v1/sessions/s1/user-messages:claim")).isTrue();
        assertThat(ManagedTelemetryConfiguration.isNoisyRequest("POST", "/internal/managed-session-store/v1/sessions/s1/events:ingest")).isTrue();
        assertThat(ManagedTelemetryConfiguration.isNoisyRequest("POST", "/internal/managed-channels/v1/channels/c1/deliveries:claim")).isTrue();
        assertThat(ManagedTelemetryConfiguration.isNoisyPath("/v1/sessions/s1/turns")).isFalse();
        assertThat(ManagedTelemetryConfiguration.classifySurface("/v1/agents/sessions")).isEqualTo("public");
        assertThat(ManagedTelemetryConfiguration.classifySurface("/api/agent/web-shell/v1/sessions/list")).isEqualTo("webshell");
        assertThat(ManagedTelemetryConfiguration.classifySurface("/acp")).isEqualTo("acp");
        assertThat(ManagedTelemetryConfiguration.classifySurface("/internal/managed-session-store/v1/sessions/s1/transactions:commit")).isEqualTo("internal");
    }

    @Test
    void disabledTelemetryDefaultsToNoopWithoutOpenTelemetryBeans() {
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    ManagedTracer tracer = context.getBean(ManagedTracer.class);
                    assertThat(tracer).isSameAs(ManagedTracer.NOOP);
                    assertThat(tracer.isEnabled()).isFalse();
                    assertThat(tracer.extract(name -> "00-" + TRACE_ID + "-" + SPAN_ID + "-01")).isNull();
                    assertThat(context).doesNotHaveBean(OpenTelemetry.class);
                });
    }

    @Test
    void enabledTelemetryBacksOffForAHostSuppliedTracer() {
        ManagedTracer supplied = mock(ManagedTracer.class);
        new ApplicationContextRunner()
                .withBean(ManagedTracer.class, () -> supplied)
                .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                .withPropertyValues(
                        "qwen.managed-agent.telemetry.enabled=true",
                        "qwen.managed-agent.telemetry.otlp-endpoint=")
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    assertThat(context.getBean(ManagedTracer.class)).isSameAs(supplied);
                });
    }

    @Test
    void enabledTelemetryExportsSpansHonorsInboundForceSampledLinksAndWrapsVirtualThreads() {
        InMemorySpanExporter exporter = InMemorySpanExporter.create();
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                .withBean("testSpanExporter", SpanExporter.class, () -> exporter)
                .withPropertyValues(
                        "qwen.managed-agent.telemetry.enabled=true",
                        "qwen.managed-agent.telemetry.service-name=managed-agent-test",
                        "qwen.managed-agent.telemetry.otlp-endpoint=",
                        "qwen.managed-agent.telemetry.sampling-ratio=1.0",
                        "qwen.managed-agent.telemetry.inbound-force-sampled=true",
                        "qwen.managed-agent.telemetry.resource-attributes.deployment.environment=test")
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    ManagedTracer tracer = context.getBean(ManagedTracer.class);
                    assertThat(tracer.isEnabled()).isTrue();

                    TraceContext unsampledInbound = TraceContext.parse(
                            "00-" + TRACE_ID + "-" + SPAN_ID + "-00", "vendor=1");
                    ExecutorService raw = Executors.newVirtualThreadPerTaskExecutor();
                    ExecutorService wrapped = tracer.wrap(raw);
                    AtomicReference<String> virtualThreadMdcTraceId = new AtomicReference<>();
                    AtomicReference<String> virtualThreadMdcSpanId = new AtomicReference<>();
                    MDC.clear();
                    try (ManagedTracer.SpanScope parent = tracer.spanBuilder("managed_agent.turn.admit")
                            .parent(unsampledInbound)
                            .attribute("session.id", "sess-1")
                            .start()) {
                        TraceContext parentCtx = parent.traceContext().orElseThrow();
                        assertThat(parentCtx.traceId()).isEqualTo(TRACE_ID);
                        assertThat(parentCtx.isSampled()).isTrue();
                        assertThat(MDC.get("traceId")).isEqualTo(TRACE_ID);
                        assertThat(MDC.get("spanId")).isEqualTo(parentCtx.spanId());

                        wrapped.submit(() -> {
                            try (ManagedTracer.SpanScope child = tracer.spanBuilder("managed_agent.harness.exchange")
                                    .kind(ManagedTracer.SpanKind.CLIENT)
                                    .attribute("http.route", "/session/:id/prompt")
                                    .start()) {
                                virtualThreadMdcTraceId.set(MDC.get("traceId"));
                                virtualThreadMdcSpanId.set(MDC.get("spanId"));
                                child.setAttribute("http.response.status_code", 202L);
                            }
                        }).get(5, TimeUnit.SECONDS);

                        try (ManagedTracer.SpanScope retry = tracer.spanBuilder("managed_agent.turn.dispatch")
                                .root()
                                .link(parentCtx)
                                .attribute("managed_agent.attempt", 2L)
                                .start()) {
                            assertThat(retry.traceContext().orElseThrow().traceId()).isNotEqualTo(TRACE_ID);
                        }
                    } finally {
                        wrapped.shutdownNow();
                    }
                    assertThat(MDC.get("traceId")).isNull();
                    assertThat(MDC.get("spanId")).isNull();

                    context.getBean(SdkTracerProvider.class).forceFlush().join(5, TimeUnit.SECONDS);
                    List<SpanData> spans = exporter.getFinishedSpanItems();
                    assertThat(spans).hasSize(3);

                    SpanData admit = spans.stream()
                            .filter(s -> "managed_agent.turn.admit".equals(s.getName()))
                            .findFirst().orElseThrow();
                    SpanData exchange = spans.stream()
                            .filter(s -> "managed_agent.harness.exchange".equals(s.getName()))
                            .findFirst().orElseThrow();
                    SpanData retry = spans.stream()
                            .filter(s -> "managed_agent.turn.dispatch".equals(s.getName()))
                            .findFirst().orElseThrow();

                    assertThat(virtualThreadMdcTraceId.get()).isEqualTo(TRACE_ID);
                    assertThat(virtualThreadMdcSpanId.get()).isEqualTo(exchange.getSpanId());

                    assertThat(admit.getTraceId()).isEqualTo(TRACE_ID);
                    assertThat(admit.getParentSpanId()).isEqualTo(SPAN_ID);
                    assertThat(admit.getResource().getAttribute(AttributeKey.stringKey("service.name")))
                            .isEqualTo("managed-agent-test");
                    assertThat(admit.getResource().getAttribute(AttributeKey.stringKey("deployment.environment")))
                            .isEqualTo("test");

                    assertThat(exchange.getTraceId()).isEqualTo(TRACE_ID);
                    assertThat(exchange.getParentSpanId()).isEqualTo(admit.getSpanId());
                    assertThat(exchange.getKind()).isEqualTo(SpanKind.CLIENT);
                    assertThat(exchange.getAttributes().get(AttributeKey.longKey("http.response.status_code")))
                            .isEqualTo(202L);

                    assertThat(retry.getTraceId()).isNotEqualTo(TRACE_ID);
                    assertThat(retry.getLinks()).hasSize(1);
                    assertThat(retry.getLinks().getFirst().getSpanContext().getTraceId()).isEqualTo(TRACE_ID);
                    assertThat(retry.getLinks().getFirst().getSpanContext().getSpanId()).isEqualTo(admit.getSpanId());
                });
    }

    @Test
    void requestIdFilterCapturesInboundTraceIdIntoMdcAndCleansUp() throws Exception {
        RequestIdFilter filter = new RequestIdFilter();
        MockHttpServletRequest request = new MockHttpServletRequest("POST", "/v1/sessions/s1/turns");
        request.addHeader(TraceContext.TRACEPARENT, "00-" + TRACE_ID + "-" + SPAN_ID + "-01");
        MockHttpServletResponse response = new MockHttpServletResponse();
        AtomicReference<String> observedTraceId = new AtomicReference<>();
        FilterChain chain = (req, res) -> observedTraceId.set(MDC.get("traceId"));

        MDC.clear();
        filter.doFilter(request, response, chain);
        assertThat(observedTraceId.get()).isEqualTo(TRACE_ID);
        assertThat(MDC.get("traceId")).isNull();
    }

    @Test
    void requestIdFilterActivatesInboundTraceContextForNonBrokerPathsAndCleansUp() {
        InMemorySpanExporter exporter = InMemorySpanExporter.create();
        new ApplicationContextRunner()
                .withUserConfiguration(
                        PropertiesConfiguration.class,
                        ManagedTelemetryConfiguration.class,
                        RequestIdFilter.class)
                .withBean("testSpanExporter", SpanExporter.class, () -> exporter)
                .withPropertyValues(
                        "qwen.managed-agent.telemetry.enabled=true",
                        "qwen.managed-agent.telemetry.otlp-endpoint=")
                .run(context -> {
                    ManagedTracer tracer = context.getBean(ManagedTracer.class);
                    RequestIdFilter filter = context.getBean(RequestIdFilter.class);
                    MockHttpServletRequest request = new MockHttpServletRequest(
                            "POST", "/internal/managed-session-store/v1/sessions/s1/transactions:commit");
                    request.addHeader(TraceContext.TRACEPARENT, "00-" + TRACE_ID + "-" + SPAN_ID + "-00");
                    request.addHeader(TraceContext.TRACESTATE, "vendor=harness");
                    MockHttpServletResponse response = new MockHttpServletResponse();

                    AtomicReference<String> observedMdcTraceId = new AtomicReference<>();
                    AtomicReference<String> observedMdcSpanId = new AtomicReference<>();
                    FilterChain chain = (req, res) -> {
                        observedMdcTraceId.set(MDC.get("traceId"));
                        observedMdcSpanId.set(MDC.get("spanId"));
                        try (ManagedTracer.SpanScope ignored = tracer
                                .spanBuilder("managed_agent.session_store.commit")
                                .start()) {
                            assertThat(tracer.currentContext()).isPresent();
                        }
                    };

                    MDC.clear();
                    filter.doFilter(request, response, chain);

                    assertThat(observedMdcTraceId.get()).isEqualTo(TRACE_ID);
                    assertThat(observedMdcSpanId.get()).isEqualTo(SPAN_ID);
                    assertThat(tracer.currentContext()).isEmpty();
                    assertThat(MDC.get("traceId")).isNull();
                    assertThat(MDC.get("spanId")).isNull();

                    context.getBean(SdkTracerProvider.class).forceFlush().join(5, TimeUnit.SECONDS);
                    List<SpanData> spans = exporter.getFinishedSpanItems();
                    assertThat(spans).hasSize(1);
                    SpanData commit = spans.getFirst();
                    assertThat(commit.getName()).isEqualTo("managed_agent.session_store.commit");
                    assertThat(commit.getTraceId()).isEqualTo(TRACE_ID);
                    assertThat(commit.getParentSpanId()).isEqualTo(SPAN_ID);
                });
    }

    @Test
    void requestIdFilterSkipsActivatingTraceContextForRuntimeBrokerPaths() {
        InMemorySpanExporter exporter = InMemorySpanExporter.create();
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                .withBean("testSpanExporter", SpanExporter.class, () -> exporter)
                .withPropertyValues(
                        "qwen.managed-agent.telemetry.enabled=true",
                        "qwen.managed-agent.telemetry.otlp-endpoint=")
                .run(context -> {
                    ManagedTracer tracer = context.getBean(ManagedTracer.class);
                    RequestIdFilter filter = new RequestIdFilter(tracer);
                    MockHttpServletRequest request = new MockHttpServletRequest(
                            "POST", RuntimeBrokerHttpController.ROUTE_PREFIX + "/executions/e1:start");
                    request.addHeader(TraceContext.TRACEPARENT, "00-" + TRACE_ID + "-" + SPAN_ID + "-01");
                    MockHttpServletResponse response = new MockHttpServletResponse();

                    AtomicReference<Boolean> hadCurrentContext = new AtomicReference<>();
                    AtomicReference<String> observedTraceId = new AtomicReference<>();
                    FilterChain chain = (req, res) -> {
                        hadCurrentContext.set(tracer.currentContext().isPresent());
                        observedTraceId.set(MDC.get("traceId"));
                    };

                    MDC.clear();
                    filter.doFilter(request, response, chain);

                    assertThat(hadCurrentContext.get()).isFalse();
                    assertThat(observedTraceId.get()).isEqualTo(TRACE_ID);
                    assertThat(MDC.get("traceId")).isNull();
                });
    }

    @Test
    void sessionStoreCommitExtractsInboundTraceparentWhenNoActiveContext() {
        InMemorySpanExporter exporter = InMemorySpanExporter.create();
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                .withBean("testSpanExporter", SpanExporter.class, () -> exporter)
                .withPropertyValues(
                        "qwen.managed-agent.telemetry.enabled=true",
                        "qwen.managed-agent.telemetry.otlp-endpoint=")
                .run(context -> {
                    ManagedTracer tracer = context.getBean(ManagedTracer.class);
                    JdbcManagedSessionStore store = mock(JdbcManagedSessionStore.class);
                    CommitReceipt receipt = new CommitReceipt(
                            55L, "tx-1", "cmd-1", "append_record", 1L, 1L, 1L, "sha256:abc", false);
                    when(store.commit(eq("tenant-1"), eq("session-1"), eq("writer-token"), any(), any()))
                            .thenReturn(receipt);

                    ManagedSessionStoreController controller = new ManagedSessionStoreController(
                            store,
                            mock(JdbcManagedUserMessageStore.class),
                            mock(ManagedNativeJournalSnapshots.class),
                            mock(JdbcSessionResourceObjects.class));
                    controller.configureTracer(tracer);

                    HttpHeaders headers = new HttpHeaders();
                    headers.add(TraceContext.TRACEPARENT, "00-" + TRACE_ID + "-" + SPAN_ID + "-01");
                    headers.add(TraceContext.TRACESTATE, "vendor=harness");

                    CommitReceipt actual = controller.commit(
                            new TenantContext("tenant-1", "actor-1"),
                            "session-1",
                            "writer-token",
                            mock(CommitTransactionRequest.class),
                            headers);
                    assertThat(actual.journalRevision()).isEqualTo(55L);

                    context.getBean(SdkTracerProvider.class).forceFlush().join(5, TimeUnit.SECONDS);
                    List<SpanData> spans = exporter.getFinishedSpanItems();
                    assertThat(spans).hasSize(1);
                    SpanData commit = spans.getFirst();
                    assertThat(commit.getName()).isEqualTo("managed_agent.session_store.commit");
                    assertThat(commit.getTraceId()).isEqualTo(TRACE_ID);
                    assertThat(commit.getParentSpanId()).isEqualTo(SPAN_ID);
                    assertThat(commit.getAttributes().get(AttributeKey.longKey("managed_agent.journal_revision")))
                            .isEqualTo(55L);
                });
    }

    @Test
    void coexistsCleanlyWithSpringBootOpenTelemetryAndMicrometerTracingAutoConfiguration() {
        InMemorySpanExporter exporter = InMemorySpanExporter.create();
        new ApplicationContextRunner()
                .withConfiguration(AutoConfigurations.of(
                        ObservationAutoConfiguration.class,
                        OpenTelemetryAutoConfiguration.class,
                        MicrometerTracingAutoConfiguration.class,
                        OpenTelemetryTracingAutoConfiguration.class))
                .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                .withBean("testSpanExporter", SpanExporter.class, () -> exporter)
                .withPropertyValues(
                        "qwen.managed-agent.telemetry.enabled=true",
                        "qwen.managed-agent.telemetry.otlp-endpoint=",
                        "management.tracing.enabled=true",
                        "management.otlp.tracing.export.enabled=false")
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    assertThat(context).hasSingleBean(OpenTelemetry.class);
                    assertThat(context).hasSingleBean(SdkTracerProvider.class);
                    assertThat(context).hasSingleBean(io.opentelemetry.sdk.trace.export.BatchSpanProcessor.class);
                    assertThat(context).hasSingleBean(Tracer.class);
                    assertThat(context.getBean(ManagedTracer.class).isEnabled()).isTrue();

                    Tracer micrometerTracer = context.getBean(Tracer.class);
                    ManagedTracer managedTracer = context.getBean(ManagedTracer.class);
                    io.micrometer.tracing.Span httpSpan = micrometerTracer.nextSpan().name("http.server.request").start();
                    try (Tracer.SpanInScope ignored = micrometerTracer.withSpan(httpSpan)) {
                        try (ManagedTracer.SpanScope admit = managedTracer.spanBuilder("managed_agent.turn.admit").start()) {
                            assertThat(admit.traceContext()).isPresent();
                            assertThat(admit.traceContext().orElseThrow().traceId())
                                    .isEqualTo(httpSpan.context().traceId());
                        }
                    } finally {
                        httpSpan.end();
                    }
                    context.getBean(SdkTracerProvider.class).forceFlush().join(5, TimeUnit.SECONDS);
                    List<SpanData> spans = exporter.getFinishedSpanItems();
                    assertThat(spans).extracting(SpanData::getName)
                            .contains("http.server.request", "managed_agent.turn.admit");
                });
    }

    @Test
    void managedServerRequestObservationConventionSetsSurfaceAndHighCardinalityKeys() {
        var convention = new ManagedTelemetryConfiguration.ManagedServerRequestObservationConvention();
        MockHttpServletRequest request = new MockHttpServletRequest("POST", "/v1/agents/sessions/sess-42/turns");
        request.setAttribute(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant-7", "actor-1"));
        request.setAttribute(RequestIdFilter.class.getName(), "req-99");
        request.setAttribute(HandlerMapping.URI_TEMPLATE_VARIABLES_ATTRIBUTE, Map.of("sessionId", "sess-42"));
        ServerRequestObservationContext ctx = new ServerRequestObservationContext(
                request, new MockHttpServletResponse());

        assertThat(convention.getLowCardinalityKeyValues(ctx))
                .contains(KeyValue.of("managed_agent.surface", "public"));
        assertThat(convention.getHighCardinalityKeyValues(ctx))
                .contains(
                        KeyValue.of("managed_agent.tenant_id", "tenant-7"),
                        KeyValue.of("session.id", "sess-42"),
                        KeyValue.of("managed_agent.request_id", "req-99"));
    }

    @Test
    void druidMetricsBindsPoolGauges() {
        DruidDataSource dataSource = new DruidDataSource();
        dataSource.setMaxActive(16);
        dataSource.setMinIdle(2);
        SimpleMeterRegistry registry = new SimpleMeterRegistry();
        @SuppressWarnings("unchecked")
        ObjectProvider<DataSource> provider = mock(ObjectProvider.class);
        when(provider.orderedStream()).thenReturn(java.util.stream.Stream.of(dataSource));
        new ManagedTelemetryConfiguration.DruidMetrics()
                .managedDruidDataSourceMeterBinder(provider)
                .bindTo(registry);

        assertThat(registry.find("jdbc.connections.max").gauge()).isNotNull();
        assertThat(registry.find("jdbc.connections.max").gauge().value()).isEqualTo(16.0);
        assertThat(registry.find("jdbc.connections.min").gauge()).isNotNull();
        assertThat(registry.find("jdbc.connections.min").gauge().value()).isEqualTo(2.0);
        assertThat(registry.find("jdbc.connections.active").gauge()).isNotNull();
        assertThat(registry.find("jdbc.connections.idle").gauge()).isNotNull();
        assertThat(registry.find("druid.connections.wait_threads").gauge()).isNotNull();
        assertThat(registry.find("druid.connections.connect_error_count").gauge()).isNotNull();
    }

    @Test
    void traceIdResponseFilterAndApiExceptionHandlerExposeActiveTraceId() throws Exception {
        SpanRecorder recorder = new SpanRecorder();
        TraceIdResponseFilter filter = new TraceIdResponseFilter(recorder.tracer);
        MockHttpServletRequest request = new MockHttpServletRequest("GET", "/v1/agents/sessions/sess-1");
        MockHttpServletResponse response = new MockHttpServletResponse();
        AtomicReference<Map<String, Object>> errorBody = new AtomicReference<>();

        try (ManagedTracer.SpanScope scope = recorder.tracer.spanBuilder("http.server")
                .parent(TraceContext.parse("00-" + TRACE_ID + "-" + SPAN_ID + "-01", null))
                .start()) {
            filter.doFilter(request, response, (req, res) -> {
                var entity = new ApiExceptionHandler().api(
                        new ManagedAgentException(404, "session_not_found", "missing"),
                        (jakarta.servlet.http.HttpServletRequest) req,
                        (jakarta.servlet.http.HttpServletResponse) res);
                errorBody.set(entity.getBody());
            });
        }

        assertThat(response.getHeader(TraceIdResponseFilter.HEADER)).isEqualTo(TRACE_ID);
        assertThat(errorBody.get()).isNotNull();
        @SuppressWarnings("unchecked")
        Map<String, Object> error = (Map<String, Object>) errorBody.get().get("error");
        assertThat(error).containsEntry("trace_id", TRACE_ID);
    }

    @Test
    void otelManagedTracerPropagatesRequestIdMdcAndRestoresNestedRootMdc() throws Exception {
        SpanRecorder recorder = new SpanRecorder();
        ExecutorService raw = Executors.newVirtualThreadPerTaskExecutor();
        ExecutorService wrapped = recorder.tracer.wrap(raw);
        AtomicReference<String> childRequestId = new AtomicReference<>();
        AtomicReference<String> clearedTraceId = new AtomicReference<>("unset");
        MDC.clear();
        try {
            Runnable rootTask = recorder.tracer.wrap(() -> clearedTraceId.set(MDC.get("traceId")));
            MDC.put("requestId", "req-virtual-1");
            try (ManagedTracer.SpanScope outer = recorder.tracer.spanBuilder("outer").root().start()) {
                String outerTraceId = outer.traceContext().orElseThrow().traceId();
                wrapped.submit(() -> childRequestId.set(MDC.get("requestId"))).get(5, TimeUnit.SECONDS);
                rootTask.run();
                assertThat(MDC.get("traceId")).isEqualTo(outerTraceId);
            }
        } finally {
            MDC.clear();
            wrapped.shutdownNow();
        }
        assertThat(childRequestId.get()).isEqualTo("req-virtual-1");
        assertThat(clearedTraceId.get()).isNull();
    }

    @Test
    void managedTracerErrorCodeOfExtractsSafeCodesFromContractExceptions() {
        assertThat(ManagedTracer.errorCodeOf(new ManagedAgentException(409, "turn_conflict", "secret")))
                .isEqualTo("turn_conflict");
        assertThat(ManagedTracer.errorCodeOf(new RuntimeBrokerException(503, "runtime_busy", "secret", true)))
                .isEqualTo("runtime_busy");
        assertThat(ManagedTracer.errorCodeOf(new IllegalStateException("raw internal detail")))
                .isNull();
    }

    @Test
    void componentTimingsTracerWiresIndependentlyAndComposesOverOtel() {
        ApplicationContextRunner contextRunner = new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class);
        contextRunner
                .run(context -> {
                    assertThat(context.getBean(ManagedTracer.class)).isSameAs(ManagedTracer.NOOP);
                    assertThat(context.getBeansOfType(OpenTelemetry.class)).isEmpty();
                });

        contextRunner
                .withPropertyValues(
                        "qwen.managed-agent.telemetry.enabled=false",
                        "qwen.managed-agent.telemetry.session-component-timings-enabled=true")
                .run(context -> {
                    ManagedTracer tracer = context.getBean(ManagedTracer.class);
                    assertThat(tracer).isInstanceOf(ComponentTimingTracer.class);
                    assertThat(((ComponentTimingTracer) tracer).delegate()).isSameAs(ManagedTracer.NOOP);
                    assertThat(tracer.isEnabled()).isTrue();
                    assertThat(context.getBeansOfType(OpenTelemetry.class)).isEmpty();

                    try (var span = tracer.spanBuilder("managed_agent.turn.admit")
                            .attribute("managed_agent.tenant_id", "tenant-standalone")
                            .attribute("session.id", "session-standalone")
                            .start()) {
                        span.setAttribute("managed_agent.outcome", "ok");
                    }
                    var collector = context.getBean(SessionComponentTimingCollector.class);
                    assertThat(collector.snapshot("tenant-standalone", "session-standalone").recorded())
                            .isTrue();
                });

        contextRunner
                .withPropertyValues(
                        "qwen.managed-agent.telemetry.enabled=true",
                        "qwen.managed-agent.telemetry.session-component-timings-enabled=true",
                        "qwen.managed-agent.telemetry.otlp-endpoint=http://127.0.0.1:4318")
                .run(context -> {
                    ManagedTracer tracer = context.getBean(ManagedTracer.class);
                    assertThat(tracer).isInstanceOf(ComponentTimingTracer.class);
                    assertThat(((ComponentTimingTracer) tracer).delegate()).isInstanceOf(OtelManagedTracer.class);
                    assertThat(context.getBeansOfType(OpenTelemetry.class)).hasSize(1);
                });
    }

    @Test
    void traceUrlTemplateValidatesSchemeAndBlocksInjection() {
        ManagedAgentProperties.Telemetry telemetry = new ManagedAgentProperties.Telemetry();
        telemetry.validate();

        telemetry.setTraceUrlTemplate("https://traces.example.com/view/{traceId}?tab=waterfall");
        telemetry.validate();
        assertThat(ManagedAgentProperties.Telemetry.renderTraceUrl(telemetry.getTraceUrlTemplate(), TRACE_ID))
                .isEqualTo("https://traces.example.com/view/" + TRACE_ID + "?tab=waterfall");
        assertThat(ManagedAgentProperties.Telemetry.renderTraceUrl(telemetry.getTraceUrlTemplate(), "0".repeat(32)))
                .isNull();
        assertThat(ManagedAgentProperties.Telemetry.renderTraceUrl(telemetry.getTraceUrlTemplate(), "not-hex"))
                .isNull();

        telemetry.setTraceUrlTemplate("http://127.0.0.1:16686/trace/{traceId}");
        telemetry.validate();

        for (String bad : List.of(
                "javascript:alert('{traceId}')",
                "data:text/html,{traceId}",
                "file:///etc/passwd/{traceId}",
                "https://traces.example.com/no-placeholder",
                "https://traces.example.com/{traceId}/{other}",
                "https://user:pass@traces.example.com/{traceId}",
                "https:///missing-host/{traceId}",
                "{traceId}://traces.example.com/x",
                "https://traces.example.com/{traceId}<script>",
                "https://traces.example.com/{traceId}\nX-Injected: 1")) {
            telemetry.setTraceUrlTemplate(bad);
            assertThatThrownBy(telemetry::validate)
                    .as("rejected template: %s", bad)
                    .isInstanceOf(IllegalStateException.class);
            assertThat(ManagedAgentProperties.Telemetry.renderTraceUrl(bad, TRACE_ID)).isNull();
        }
    }

    @Configuration(proxyBeanMethods = false)
    @EnableConfigurationProperties(ManagedAgentProperties.class)
    static class PropertiesConfiguration {
    }
}
