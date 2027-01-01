package com.alibaba.qwen.code.runtimebroker.http;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkerEnvironmentRouting;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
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
import java.util.HashMap;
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
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class RuntimeBrokerHttpProtocolErrorMappingTest {
    private static final String TOKEN = "broker-secret";
    private static final String CONFIRM_DISPATCH = "/internal/runtime-broker/v1/runtimes:confirm-child-dispatch";
    private static final Map<String, Object> DISPATCH = Map.of(
            "protocolVersion", 1, "requestId", "req-1", "harnessSessionId", "child",
            "childPromptId", "prompt", "expectedBindingId", "binding", "expectedGeneration", "7");
    private static final String GUARD_MESSAGE =
            "A tenant-wide Managed Session guard could not be acquired within the hot-path bound; retry.";

    @Test
    void preservesRetryable503TenantGuardContendedOnAsyncFailure() throws Exception {
        RuntimeBrokerService service = mock(RuntimeBrokerService.class);
        when(service.startExecution(eq("sess-1"), eq("rs-1"), eq("exec-1"), eq("{}"),
                eq("pub-1"), eq("tok-1")))
                .thenReturn(CompletableFuture.failedFuture(new ManagedAgentException(
                        503, "tenant_guard_contended", GUARD_MESSAGE, Map.of("guard", "placement"))));
        try (var protocol = new RuntimeBrokerHttpProtocol(TOKEN, service, null, ManagedTracer.NOOP)) {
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
        try (var protocol = new RuntimeBrokerHttpProtocol(TOKEN, service, null, ManagedTracer.NOOP)) {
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
                null, absentBeans.getBeanProvider(ManagedTracer.class))) {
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
        try (var protocol = new RuntimeBrokerHttpProtocol(TOKEN, service, null, ManagedTracer.NOOP)) {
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

    @Test
    void wiresWorkerEnvironmentRoutingOptionallyIntoController() {
        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setToken(TOKEN);
        var service = mock(RuntimeBrokerService.class);
        var relays = mock(ChildResultRelayStore.class);
        var environments = mock(WorkerEnvironmentRouting.class);
        for (boolean present : new boolean[] {false, true}) {
            try (var context = new org.springframework.context.annotation.AnnotationConfigApplicationContext()) {
                context.getEnvironment().getPropertySources().addFirst(
                        new org.springframework.core.env.MapPropertySource("test", Map.of(
                                "qwen.managed-agent.runtime-broker.enabled", "true")));
                context.registerBean("embeddedRuntimeBroker", RuntimeBrokerService.class, () -> service,
                        definition -> definition.setDestroyMethodName(""));
                context.registerBean(ManagedAgentProperties.class, () -> properties);
                context.registerBean(ChildResultRelayStore.class, () -> relays);
                if (present) {
                    context.registerBean(WorkerEnvironmentRouting.class, () -> environments);
                }
                context.registerBean(RuntimeBrokerHttpController.class);
                context.refresh();
                var controller = context.getBean(RuntimeBrokerHttpController.class);
                Object protocol = ReflectionTestUtils.getField(controller, "protocol");
                assertThat(ReflectionTestUtils.getField(protocol, "environments"))
                        .isSameAs(present ? environments : null);
            }
        }
    }

    @Test
    void warmProjectsOnlyTheReturnedBindingAndOmitsMissingEvidence() throws Exception {
        var service = mock(RuntimeBrokerService.class);
        var binding = mock(RuntimeBindingRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "3", "/workspace",
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");
        when(binding.getRequest()).thenReturn(
                new RuntimeProvisionRequest(scope, "child", RuntimeProviderKinds.LOCAL_PROCESS, "storage-fixture"));
        when(binding.getBindingId()).thenReturn("binding");
        when(binding.getGeneration()).thenReturn(7L);
        when(service.warm("child", null)).thenReturn(CompletableFuture.completedFuture(binding));
        var environments = mock(WorkerEnvironmentRouting.class);
        var labels = Map.of("platform", "linux", "arch", "arm64");
        when(environments.warmed("child", binding)).thenReturn(labels).thenReturn(Map.of())
                .thenThrow(new IllegalStateException("observation unavailable"));
        try (var protocol = new RuntimeBrokerHttpProtocol(TOKEN, service, null, ManagedTracer.NOOP, environments)) {
            String path = "/internal/runtime-broker/v1/runtimes:warm";
            String request = JSON.toJSONString(Map.of("protocolVersion", 1, "requestId", "req", "harnessSessionId", "child"));
            var response = send(protocol, path, request);
            assertThat(response.status()).isEqualTo(200);
            var body = JSON.parseObject(response.body());
            assertThat(body.get("workerEnvironment")).isEqualTo(labels);
            assertThat(body.getJSONObject("runtime").getString("generation")).isEqualTo("7");
            var offline = send(protocol, path, request);
            assertThat(offline.status()).isEqualTo(200);
            assertThat(JSON.parseObject(offline.body())).doesNotContainKey("workerEnvironment");
            var unavailable = send(protocol, path, request);
            assertThat(unavailable.status()).isEqualTo(200);
            assertThat(JSON.parseObject(unavailable.body())).isEqualTo(JSON.parseObject(offline.body()));
        }
    }

    @Test
    void confirmsDispatchForSelectedSharedRuntime() throws Exception {
        var service = mock(RuntimeBrokerService.class);
        var relays = mock(ChildResultRelayStore.class);
        var binding = mock(RuntimeBindingRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "3", "/workspace",
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace");
        when(binding.getRequest()).thenReturn(
                new RuntimeProvisionRequest(scope, null, RuntimeProviderKinds.LOCAL_PROCESS, "storage-fixture"));
        when(binding.getBindingId()).thenReturn("binding");
        when(binding.getGeneration()).thenReturn(7L);
        when(service.selectedBinding("child", "binding", 7L, null))
                .thenReturn(CompletableFuture.completedFuture(binding));
        try (var protocol = new RuntimeBrokerHttpProtocol(TOKEN, service, relays, ManagedTracer.NOOP)) {
            var response = send(protocol, CONFIRM_DISPATCH, JSON.toJSONString(DISPATCH));
            assertThat(response.status()).isEqualTo(200);
            verify(relays).recordDispatchRuntime("tenant", "child", "prompt", "workspace", 3L,
                    new ChildResultRelayStore.DispatchRuntime("binding", 7L));
        }
    }

    @Test
    void rejectsMissingOrUnsupportedDispatchProtocol() throws Exception {
        var body = new HashMap<>(DISPATCH);
        body.remove("protocolVersion");
        assertDispatchRejected(body, Map.of(), 409, "runtime_broker_protocol_conflict");
        body.put("protocolVersion", 2);
        assertDispatchRejected(body, Map.of(), 409, "runtime_broker_protocol_conflict");
    }

    @ParameterizedTest
    @ValueSource(strings = {"requestId", "harnessSessionId", "childPromptId", "expectedBindingId", "expectedGeneration"})
    void rejectsMissingOrNonStringDispatchField(String field) throws Exception {
        var body = new HashMap<>(DISPATCH);
        body.remove(field);
        assertDispatchRejected(body, Map.of(), 400, "runtime_broker_invalid_request");
        body.put(field, 7);
        assertDispatchRejected(body, Map.of(), 400, "runtime_broker_invalid_request");
    }

    @ParameterizedTest
    @ValueSource(strings = {"7.5", "9223372036854775808"})
    void rejectsInvalidDispatchGeneration(String generation) throws Exception {
        var body = new HashMap<>(DISPATCH);
        body.put("expectedGeneration", generation);
        assertDispatchRejected(body, Map.of(), 400, "runtime_broker_invalid_request");
    }

    @Test
    void rejectsDispatchWithLifecycleAuthority() throws Exception {
        assertDispatchRejected(DISPATCH, Map.of(RuntimeLifecycleAuthority.OPERATION_HEADER, "op-1",
                RuntimeLifecycleAuthority.GENERATION_HEADER, "1"), 400, "runtime_broker_invalid_request");
    }

    private static void assertDispatchRejected(Map<String, Object> body, Map<String, String> headers,
            int status, String code) throws InterruptedException {
        var service = mock(RuntimeBrokerService.class);
        var relays = mock(ChildResultRelayStore.class);
        try (var protocol = new RuntimeBrokerHttpProtocol(TOKEN, service, relays, ManagedTracer.NOOP)) {
            var response = send(protocol, CONFIRM_DISPATCH, JSON.toJSONString(body), headers);
            assertThat(response.status()).isEqualTo(status);
            assertThat(JSON.parseObject(response.body()).getString("code")).isEqualTo(code);
            verifyNoInteractions(service, relays);
        }
    }

    private static RecordedResponse send(RuntimeBrokerHttpProtocol protocol,
            String path, String requestBody) throws InterruptedException {
        return send(protocol, path, requestBody, Map.of());
    }

    private static RecordedResponse send(RuntimeBrokerHttpProtocol protocol,
            String path, String requestBody, Map<String, String> headers) throws InterruptedException {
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
                return "Authorization".equalsIgnoreCase(name) ? "Bearer " + TOKEN : headers.get(name);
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
