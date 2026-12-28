package com.alibaba.qwen.code.runtimebroker.adapter;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.ManagedShellEnvironment;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeToolMeasurements;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.net.InetSocketAddress;
import java.net.URI;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class HttpRuntimeShellEnvironmentTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final AtomicReference<JsonNode> captured = new AtomicReference<>();
    private final AtomicInteger status = new AtomicInteger(400);
    private boolean newer;
    private Map<String, Object> capture;
    private final HttpRuntimeTransport transport = new HttpRuntimeTransport();
    private HttpServer server;
    private RuntimeLease lease;

    @BeforeEach
    void startServer() throws Exception {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            captured.set(JSON.readTree(exchange.getRequestBody()));
            byte[] bytes = JsonCodec.encode(Map.of("code", "managed_runtime_attestation_invalid", "error", "refused"));
            exchange.getResponseHeaders().set("Content-Type", status.get() == 200 ? "text/plain" : "application/json");
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            if (newer) {
                exchange.getResponseHeaders().set(ManagedShellEnvironment.WORKER_HEADER, "1");
            }
            exchange.sendResponseHeaders(status.get(), bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        server.start();
        lease = new RuntimeLease("runtime", URI.create("http://127.0.0.1:" + server.getAddress().getPort()),
                "token", "lease", 2);
    }

    @AfterEach
    void stopServer() {
        server.stop(0);
    }

    @Test
    void anOlderWorkerRefusesTheMarkerAndTheCallSettlesAsNotStarted() throws Exception {
        for (int protocol : List.of(2, 3, 4)) {
            Map<String, Object> result = result(protocol, send(protocol, true));
            assertThat(captured.get().path("shellEnvironment").asBoolean()).isTrue();
            assertThat(captured.get().at("/input/managedEnvironment").toString())
                    .isEqualTo("{\"PROJECT_ID\":\"alpha\",\"RESOURCE_GROUP_ID\":null}");
            assertThat(result).containsEntry("executionStatus", "not_started").containsEntry("responseParts", List.of());
            assertThat(result.containsKey("capture")).isEqualTo(protocol == 3);
            assertThat(result.get("error")).asString().contains("shell_environment_unsupported").doesNotContain("alpha");
            // A measured result can be acknowledged only with the digest that a Worker would have sent.
            assertThat(result.containsKey(RuntimeToolMeasurements.FIELD)).isEqualTo(protocol == 4);
            if (protocol == 4) {
                assertMeasured(2, result);
            }
        }
        captured.set(null);
        capture = Map.of("capturePolicy", "complete_required");
        Map<String, Object> result = result(4, send(4, true));
        assertThat(captured.get().path("executionProtocol").asInt()).isEqualTo(3);
        assertThat(result).containsEntry("executionStatus", "not_started").containsEntry("capture", null);
        assertMeasured(3, result);
    }

    private static void assertMeasured(int executionProtocol, Map<String, Object> result) {
        var measured = RuntimeToolMeasurements.metadata(result);
        assertThat(RuntimeToolMeasurements.attach(executionProtocol, RuntimeToolMeasurements.base(result),
                measured.measurements(), measured.resultDigest())).isEqualTo(result);
    }

    @Test
    void aRefusalByAWorkerThatKnowsTheMarkerKeepsItsReason() {
        newer = true;
        for (int protocol : List.of(2, 3, 4)) {
            assertThatThrownBy(() -> get(send(protocol, true))).isInstanceOf(ExecutionException.class)
                    .cause().isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("managed_runtime_attestation_invalid"));
        }
    }

    @Test
    void aCallWithoutValuesCarriesNoMarkerAndKeepsItsFailure() {
        for (int protocol : List.of(2, 3, 4)) {
            assertThatThrownBy(() -> get(send(protocol, false))).isInstanceOf(ExecutionException.class)
                    .cause().isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("managed_runtime_attestation_invalid"));
            assertThat(captured.get().has("shellEnvironment")).isFalse();
        }
    }

    @Test
    void onlyAnHttpRefusalProvesThatNothingStarted() {
        for (int code : List.of(200, 409, 500)) {
            status.set(code);
            for (int protocol : List.of(2, 3, 4)) {
                assertThatThrownBy(() -> get(send(protocol, true))).isInstanceOf(ExecutionException.class);
            }
        }
    }

    private CompletionStage<Map<String, Object>> send(int protocol, boolean values) {
        Map<String, Object> input = new LinkedHashMap<>(Map.of("command", "printf fixture"));
        if (values) {
            Map<String, Object> environment = new TreeMap<>();
            environment.put("PROJECT_ID", "alpha");
            environment.put("RESOURCE_GROUP_ID", null);
            input.put("managedEnvironment", environment);
        }
        Map<String, Object> reference = new LinkedHashMap<>(Map.of("sessionId", "runtime-session-01",
                "promptId", "prompt-01", "callId", "call-01", "argsDigest", "a".repeat(64),
                "toolName", "run_shell_command", "input", input));
        if (protocol == 4) {
            reference.put("resultProtocol", 4);
            if (capture != null) {
                reference.put("runtimeProtocol", 3);
            }
            return transport.executeV4(lease, session(WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST),
                    reference, null, capture);
        }
        if (protocol == 3) {
            return transport.executeV3(lease, session("sha256:" + "b".repeat(64)), reference,
                    Map.of("tenantId", "tenant-a", "sessionId", "harness-01", "turnId", "turn-01",
                            "executionCallId", "execution-01", "bindingGeneration", "7",
                            "capturePolicy", "complete_required"));
        }
        return transport.execute(lease, session("sha256:" + "b".repeat(64)), reference);
    }

    private static RuntimeSession session(String capability) {
        return new RuntimeSession("harness-01", "runtime-session-01", "bootstrap",
                new RuntimeScope("tenant-a", "workspace-a", "7", "/runtime/workspace", capability, "session"));
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> result(int protocol, CompletionStage<Map<String, Object>> answer) throws Exception {
        Map<String, Object> value = get(answer);
        if (protocol == 2) {
            return value;
        }
        assertThat(value).containsEntry("state", "settled");
        return (Map<String, Object>) value.get("result");
    }

    private static Map<String, Object> get(CompletionStage<Map<String, Object>> answer) throws Exception {
        return answer.toCompletableFuture().get(10, TimeUnit.SECONDS);
    }
}
