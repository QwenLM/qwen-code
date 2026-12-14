package com.alibaba.qwen.code.runtimebroker.http;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.hostaction.HostTurnActionStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.support.StaticListableBeanFactory;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.util.ReflectionTestUtils;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class RuntimeBrokerHttpProtocolErrorMappingTest {
    private static final String TOKEN = "broker-secret";
    private static final String GUARD_MESSAGE =
            "A tenant-wide Managed Session guard could not be acquired within the hot-path bound; retry.";

    @Test
    void preservesRetryable503TenantGuardContendedOnAsyncFailure() throws Exception {
        RuntimeBrokerService service = mock(RuntimeBrokerService.class);
        when(service.startExecution(eq("sess-1"), eq("rs-1"), eq("exec-1"), eq("{}"),
                eq("pub-1"), eq("tok-1")))
                .thenReturn(CompletableFuture.failedFuture(new ManagedAgentException(
                        503, "tenant_guard_contended", GUARD_MESSAGE, Map.of("guard", "placement"))));
        try (var protocol = new RuntimeBrokerHttpProtocol(TOKEN, service, null, null, ManagedTracer.NOOP)) {
            RecordedResponse response = send(protocol,
                    "/internal/runtime-broker/v1/executions/exec-1:start",
                    "{\"protocolVersion\":1,\"requestId\":\"req-1\",\"harnessSessionId\":\"sess-1\","
                            + "\"runtimeSessionId\":\"rs-1\",\"payloadJson\":\"{}\","
                            + "\"publicationId\":\"pub-1\",\"publicationToken\":\"tok-1\"}");
            assertThat(response.status()).isEqualTo(503);
            JSONObject body = JSON.parseObject(response.body());
            assertThat(body.getString("code")).isEqualTo("tenant_guard_contended");
            assertThat(body.getString("error")).isEqualTo(GUARD_MESSAGE);
            assertThat(body.getBoolean("retryable")).isTrue();
            assertThat(body.getJSONObject("details").getString("guard")).isEqualTo("placement");
        }
    }

    @Test
    void preservesRetryable503TenantGuardContendedOnSynchronousThrowAndBlankMessage() throws Exception {
        RuntimeBrokerService service = mock(RuntimeBrokerService.class);
        when(service.authorizeLifecycle(eq("sess-1"), any()))
                .thenThrow(new ManagedAgentException(503, "tenant_guard_contended", "   "));
        try (var protocol = new RuntimeBrokerHttpProtocol(TOKEN, service, null, null, ManagedTracer.NOOP)) {
            RecordedResponse response = send(protocol,
                    "/internal/runtime-broker/v1/runtimes:authorize-lifecycle",
                    "{\"protocolVersion\":1,\"requestId\":\"req-2\",\"harnessSessionId\":\"sess-1\","
                            + "\"runtimeSessionId\":\"rs-1\"}");
            assertThat(response.status()).isEqualTo(503);
            JSONObject body = JSON.parseObject(response.body());
            assertThat(body.getString("code")).isEqualTo("tenant_guard_contended");
            assertThat(body.getString("error")).isNotBlank();
            assertThat(body.getBoolean("retryable")).isTrue();
            assertThat(body.containsKey("details")).isFalse();
        }
    }

    @Test
    void preserves503TenantGuardContendedThroughController() throws Exception {
        RuntimeBrokerService service = mock(RuntimeBrokerService.class);
        when(service.startExecution(eq("sess-1"), eq("rs-1"), eq("exec-2"), eq("{}"),
                eq("pub-2"), eq("tok-2")))
                .thenReturn(CompletableFuture.failedFuture(new ManagedAgentException(
                        503, "tenant_guard_contended", GUARD_MESSAGE)));
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setToken(TOKEN);
        var absentBeans = new StaticListableBeanFactory();
        try (var controller = new RuntimeBrokerHttpController(properties, service,
                absentBeans.getBeanProvider(HostTurnActionStore.class), null,
                absentBeans.getBeanProvider(ManagedTracer.class))) {
            var request = new MockHttpServletRequest("POST",
                    RuntimeBrokerHttpController.ROUTE_PREFIX + "/executions/exec-2:start");
            request.setAsyncSupported(true);
            request.addHeader("Authorization", "Bearer " + TOKEN);
            request.setContent(("{\"protocolVersion\":1,\"requestId\":\"req-3\","
                    + "\"harnessSessionId\":\"sess-1\",\"runtimeSessionId\":\"rs-1\","
                    + "\"payloadJson\":\"{}\",\"publicationId\":\"pub-2\",\"publicationToken\":\"tok-2\"}")
                    .getBytes(StandardCharsets.UTF_8));
            var response = new MockHttpServletResponse();
            controller.accept(request, response);
            Set<?> exchanges = (Set<?>) ReflectionTestUtils.getField(controller, "exchanges");
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (!exchanges.isEmpty() && System.nanoTime() < deadline) {
                Thread.sleep(10);
            }
            assertThat(exchanges).isEmpty();
            assertThat(response.getStatus()).isEqualTo(503);
            JSONObject body = JSON.parseObject(response.getContentAsString());
            assertThat(body.getString("code")).isEqualTo("tenant_guard_contended");
            assertThat(body.getString("error")).isEqualTo(GUARD_MESSAGE);
            assertThat(body.getBoolean("retryable")).isTrue();
        }
    }

    @Test
    void keepsUnrelatedManagedAgentExceptionsAsNonRetryable500() throws Exception {
        RuntimeBrokerService service = mock(RuntimeBrokerService.class);
        when(service.authorizeLifecycle(eq("sess-1"), any()))
                .thenReturn(CompletableFuture.failedFuture(new ManagedAgentException(
                        503, "memory_disabled", "secret-detail")));
        try (var protocol = new RuntimeBrokerHttpProtocol(TOKEN, service, null, null, ManagedTracer.NOOP)) {
            RecordedResponse response = send(protocol,
                    "/internal/runtime-broker/v1/runtimes:authorize-lifecycle",
                    "{\"protocolVersion\":1,\"requestId\":\"req-4\",\"harnessSessionId\":\"sess-1\","
                            + "\"runtimeSessionId\":\"rs-1\"}");
            assertThat(response.status()).isEqualTo(500);
            JSONObject body = JSON.parseObject(response.body());
            assertThat(body.getString("code")).isEqualTo("runtime_broker_internal_error");
            assertThat(body.getBoolean("retryable")).isFalse();
            assertThat(response.body()).doesNotContain("secret-detail");
        }
    }

    private static RecordedResponse send(RuntimeBrokerHttpProtocol protocol,
            String path, String requestBody) throws InterruptedException {
        CountDownLatch closed = new CountDownLatch(1);
        AtomicInteger status = new AtomicInteger();
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        byte[] bytes = requestBody.getBytes(StandardCharsets.UTF_8);
        protocol.accept(new BrokerHttpExchange() {
            @Override
            public URI getRequestURI() {
                return URI.create(path);
            }

            @Override
            public String getRequestMethod() {
                return "POST";
            }

            @Override
            public String getRequestHeader(String name) {
                return "Authorization".equalsIgnoreCase(name) ? "Bearer " + TOKEN : null;
            }

            @Override
            public void setResponseHeader(String name, String value) {
            }

            @Override
            public InputStream getRequestBody() {
                return new ByteArrayInputStream(bytes);
            }

            @Override
            public OutputStream getResponseBody() {
                return output;
            }

            @Override
            public void sendResponseHeaders(int code, long contentLength) {
                status.set(code);
            }

            @Override
            public void close() {
                closed.countDown();
            }
        });
        assertThat(closed.await(5, TimeUnit.SECONDS)).isTrue();
        return new RecordedResponse(status.get(), output.toString(StandardCharsets.UTF_8));
    }

    private record RecordedResponse(int status, String body) {
    }
}
