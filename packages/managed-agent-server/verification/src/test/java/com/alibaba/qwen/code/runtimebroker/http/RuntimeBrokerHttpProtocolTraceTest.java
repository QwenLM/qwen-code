package com.alibaba.qwen.code.runtimebroker.http;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedTelemetryConfiguration;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.sdk.testing.exporter.InMemorySpanExporter;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.data.SpanData;
import io.opentelemetry.sdk.trace.export.SpanExporter;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.support.StaticListableBeanFactory;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Configuration;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.util.ReflectionTestUtils;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class RuntimeBrokerHttpProtocolTraceTest {
    private static final String TRACE_ID = "55555555555555555555555555555555";
    private static final String PARENT_SPAN_ID = "6666666666666666";

    @Test
    void classifiesRoutesAndPropagatesInboundTraceparentAcrossAsyncBrokerThread() {
        assertThat(RuntimeBrokerHttpProtocol.classifyRoute("/internal/runtime-broker/v1/executions"))
                .isEqualTo("/internal/runtime-broker/v1/executions");
        assertThat(RuntimeBrokerHttpProtocol.classifyRoute(
                "/internal/runtime-broker/v1/harness-sessions/session-1/executions/exec-9"))
                .isEqualTo("/internal/runtime-broker/v1/harness-sessions/{id}/executions/{id}");
        assertThat(RuntimeBrokerHttpProtocol.classifyRoute("/internal/runtime-broker/v1/executions/exec-9:start"))
                .isEqualTo("/internal/runtime-broker/v1/executions/{id}:start");
        assertThat(RuntimeBrokerHttpProtocol.classifyRoute("/internal/runtime-broker/v1/tool-sessions/rs-1:release"))
                .isEqualTo("/internal/runtime-broker/v1/tool-sessions/{id}:release");
        assertThat(RuntimeBrokerHttpProtocol.classifyRoute("/internal/runtime-broker/v1/runtimes:warm"))
                .isEqualTo("/internal/runtime-broker/v1/runtimes:warm");
        String executions = "/internal/runtime-broker/v1/executions";
        for (String started : List.of(executions, executions + ":prepare", executions + "/{id}:start")) {
            assertThat(RuntimeBrokerHttpProtocol.spanName("POST", started))
                    .isEqualTo("managed_agent.runtime.tool_execute");
        }
        assertThat(RuntimeBrokerHttpProtocol.spanName("GET", executions + "/{id}"))
                .isEqualTo("managed_agent.runtime.broker_request");
        for (String control : List.of(executions + ":read-batch", executions + "/{id}:cancel",
                executions + "/{id}:acknowledge")) {
            assertThat(RuntimeBrokerHttpProtocol.spanName("POST", control))
                    .isEqualTo("managed_agent.runtime.broker_request");
        }

        InMemorySpanExporter exporter = InMemorySpanExporter.create();
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                .withBean("testSpanExporter", SpanExporter.class, () -> exporter)
                .withPropertyValues(
                        "qwen.managed-agent.telemetry.enabled=true",
                        "qwen.managed-agent.telemetry.otlp-endpoint=")
                .run(context -> {
                    ManagedTracer tracer = context.getBean(ManagedTracer.class);
                    RuntimeBrokerService service = mock(RuntimeBrokerService.class);
                    RuntimeBrokerHttpProtocol protocol = new RuntimeBrokerHttpProtocol(
                            "broker-secret", service, null, tracer);
                    try {
                        CountDownLatch closed = new CountDownLatch(1);
                        AtomicInteger status = new AtomicInteger();
                        ByteArrayOutputStream responseBody = new ByteArrayOutputStream();
                        Map<String, String> headers = Map.of(
                                "Authorization", "Bearer broker-secret",
                                TraceContext.TRACEPARENT, "00-" + TRACE_ID + "-" + PARENT_SPAN_ID + "-00");
                        BrokerHttpExchange exchange = new BrokerHttpExchange() {
                            @Override
                            public URI getRequestURI() {
                                return URI.create("/internal/runtime-broker/v1/executions/exec-1:resolve");
                            }

                            @Override
                            public String getRequestMethod() {
                                return "POST";
                            }

                            @Override
                            public String getRequestHeader(String name) {
                                return headers.get(name);
                            }

                            @Override
                            public void setResponseHeader(String name, String value) {
                            }

                            @Override
                            public InputStream getRequestBody() {
                                return new ByteArrayInputStream("{}".getBytes(StandardCharsets.UTF_8));
                            }

                            @Override
                            public OutputStream getResponseBody() {
                                return responseBody;
                            }

                            @Override
                            public void sendResponseHeaders(int code, long contentLength) {
                                status.set(code);
                            }

                            @Override
                            public void close() {
                                closed.countDown();
                            }
                        };

                        protocol.accept(exchange);
                        assertThat(closed.await(5, TimeUnit.SECONDS)).isTrue();
                        assertThat(status.get()).isEqualTo(501);
                    } finally {
                        protocol.close();
                    }

                    context.getBean(SdkTracerProvider.class).forceFlush().join(5, TimeUnit.SECONDS);
                    List<SpanData> spans = exporter.getFinishedSpanItems();
                    SpanData brokerSpan = spans.stream()
                            .filter(s -> "managed_agent.runtime.broker_request".equals(s.getName()))
                            .findFirst().orElseThrow();
                    assertThat(brokerSpan.getKind()).isEqualTo(SpanKind.SERVER);
                    assertThat(brokerSpan.getTraceId()).isEqualTo(TRACE_ID);
                    assertThat(brokerSpan.getParentSpanId()).isEqualTo(PARENT_SPAN_ID);
                    assertThat(brokerSpan.getAttributes().get(AttributeKey.stringKey("http.route")))
                            .isEqualTo("/internal/runtime-broker/v1/executions/{id}:resolve");
                    assertThat(brokerSpan.getAttributes().get(AttributeKey.longKey("http.response.status_code")))
                            .isEqualTo(501L);
                });
    }

    @Test
    void closesAndMarksUnavailableSpansWhenDrainedOrShutDown() {
        InMemorySpanExporter exporter = InMemorySpanExporter.create();
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                .withBean("testSpanExporter", SpanExporter.class, () -> exporter)
                .withPropertyValues(
                        "qwen.managed-agent.telemetry.enabled=true",
                        "qwen.managed-agent.telemetry.otlp-endpoint=")
                .run(context -> {
                    ManagedTracer tracer = context.getBean(ManagedTracer.class);
                    RuntimeBrokerService service = mock(RuntimeBrokerService.class);
                    CountDownLatch entered = new CountDownLatch(1);
                    when(service.warm(any(), any())).thenAnswer(invocation -> {
                        entered.countDown();
                        return new CompletableFuture<>();
                    });
                    RuntimeBrokerHttpProtocol protocol = new RuntimeBrokerHttpProtocol(
                            "broker-secret", service, null, tracer);
                    CountDownLatch closed = new CountDownLatch(1);
                    AtomicInteger status = new AtomicInteger();
                    ByteArrayOutputStream responseBody = new ByteArrayOutputStream();
                    Map<String, String> responseHeaders = new java.util.concurrent.ConcurrentHashMap<>();
                    Map<String, String> headers = Map.of(
                            "Authorization", "Bearer broker-secret",
                            TraceContext.TRACEPARENT, "00-" + TRACE_ID + "-" + PARENT_SPAN_ID + "-01");
                    byte[] body = ("{\"protocolVersion\":1,\"requestId\":\"req-1\","
                            + "\"harnessSessionId\":\"sess-1\"}").getBytes(StandardCharsets.UTF_8);
                    BrokerHttpExchange exchange = new BrokerHttpExchange() {
                        @Override
                        public URI getRequestURI() {
                            return URI.create("/internal/runtime-broker/v1/runtimes:warm");
                        }

                        @Override
                        public String getRequestMethod() {
                            return "POST";
                        }

                        @Override
                        public String getRequestHeader(String name) {
                            return headers.get(name);
                        }

                        @Override
                        public void setResponseHeader(String name, String value) {
                            responseHeaders.put(name, value);
                        }

                        @Override
                        public InputStream getRequestBody() {
                            return new ByteArrayInputStream(body);
                        }

                        @Override
                        public OutputStream getResponseBody() {
                            return responseBody;
                        }

                        @Override
                        public void sendResponseHeaders(int code, long contentLength) {
                            status.set(code);
                        }

                        @Override
                        public void close() {
                            closed.countDown();
                        }
                    };

                    protocol.accept(exchange);
                    assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
                    protocol.unavailableExchange(exchange);
                    protocol.close();
                    assertThat(closed.await(5, TimeUnit.SECONDS)).isTrue();
                    assertThat(status.get()).isEqualTo(503);

                    context.getBean(SdkTracerProvider.class).forceFlush().join(5, TimeUnit.SECONDS);
                    List<SpanData> spans = exporter.getFinishedSpanItems().stream()
                            .filter(s -> "managed_agent.runtime.broker_request".equals(s.getName()))
                            .toList();
                    assertThat(spans).hasSize(1);
                    SpanData span = spans.getFirst();
                    assertThat(span.getTraceId()).isEqualTo(TRACE_ID);
                    assertThat(responseHeaders).containsEntry("X-Trace-Id", TRACE_ID);
                    assertThat(span.getAttributes().get(AttributeKey.stringKey("managed_agent.surface")))
                            .isEqualTo("internal");
                    assertThat(span.getAttributes().get(AttributeKey.stringKey("session.id")))
                            .isEqualTo("sess-1");
                    assertThat(span.getAttributes().get(AttributeKey.stringKey("managed_agent.request_id")))
                            .isEqualTo("req-1");
                    assertThat(span.getAttributes().get(AttributeKey.stringKey("managed_agent.error_code")))
                            .isEqualTo("runtime_broker_unavailable");
                    assertThat(span.getAttributes().get(AttributeKey.longKey("http.response.status_code")))
                            .isEqualTo(503L);
                    assertThat(span.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
                });
    }

    @Test
    void answersAMalformedQueryAndReleasesTheExchange() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setToken("broker-secret");
        var absentBeans = new StaticListableBeanFactory();
        try (var controller = new RuntimeBrokerHttpController(properties, mock(RuntimeBrokerService.class),
                null, absentBeans.getBeanProvider(ManagedTracer.class))) {
            for (String token : List.of("broker-secret", "wrong")) {
                var request = new MockHttpServletRequest("GET", RuntimeBrokerHttpController.ROUTE_PREFIX + "/executions");
                request.setQueryString("x=%zz");
                request.setAsyncSupported(true);
                request.addHeader("Authorization", "Bearer " + token);
                var response = new MockHttpServletResponse();
                controller.accept(request, response);
                Set<?> exchanges = (Set<?>) ReflectionTestUtils.getField(controller, "exchanges");
                long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
                while (!exchanges.isEmpty() && System.nanoTime() < deadline) {
                    Thread.sleep(10);
                }
                assertThat(exchanges).isEmpty();
                assertThat(response.getStatus()).isEqualTo("wrong".equals(token) ? 401 : 400);
            }
        }
    }

    @Configuration(proxyBeanMethods = false)
    @EnableConfigurationProperties(ManagedAgentProperties.class)
    static class PropertiesConfiguration {
    }
}
