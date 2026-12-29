package com.alibaba.qwen.code.runtimebroker.adapter;

import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class HttpRuntimeTransportCreatedPrsTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private HttpServer server;
    private HttpRuntimeTransport transport;
    private final AtomicReference<byte[]> responseBody = new AtomicReference<>();

    @BeforeEach
    void setUp() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            exchange.getRequestBody().readAllBytes();
            byte[] body = responseBody.get();
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.start();
        transport = new HttpRuntimeTransport();
    }

    @AfterEach
    void tearDown() {
        server.stop(0);
    }

    @Test
    void validatesPerElementCreatedPrsOnV3AndRejectsOversizedCreatedPrsOnV2() throws Exception {
        RuntimeLease lease = new RuntimeLease(
                "runtime-01",
                URI.create("http://127.0.0.1:" + server.getAddress().getPort() + "/"),
                "tok-test",
                "lease-01",
                1L);
        RuntimeSession session = new RuntimeSession(
                "harness-01",
                "runtime-session-01",
                "bootstrap",
                new RuntimeScope("tenant-a", "workspace-a", "7", "/runtime/workspace",
                        "sha256:" + "a".repeat(64), "session"));
        Map<String, Object> reference = new LinkedHashMap<>();
        reference.put("sessionId", "runtime-session-01");
        reference.put("promptId", "prompt-01");
        reference.put("callId", "call-01");
        reference.put("argsDigest", "sha256:" + "0".repeat(64));
        reference.put("toolName", "run_shell_command");
        reference.put("input", Map.of("command", "gh pr create"));

        Map<String, Object> capture = new LinkedHashMap<>();
        capture.put("tenantId", "tenant-a");
        capture.put("sessionId", "managed-session-a");
        capture.put("turnId", "prompt-01");
        capture.put("executionCallId", "execution-a");
        capture.put("bindingGeneration", "1");
        capture.put("capturePolicy", "complete_required");

        List<Map<String, Object>> invalidEntries = List.of(
                Map.of("number", 1, "url", "", "state", "open"),
                Map.of("number", 0, "url", "https://github.com/o/r/pull/1", "state", "open"),
                Map.of("number", 1.5, "url", "https://github.com/o/r/pull/1", "state", "open"),
                Map.of("number", 1, "url", "https://github.com/o/r/pull/1", "state", "draft"),
                Map.of("number", 1, "url", "https://github.com/o/r/pull/1", "state", "open", "extra", true),
                Map.of("number", 1, "url", "https://github.com/o/r/pull/1", "state", "open", "headRefName", 123));

        for (Map<String, Object> bad : invalidEntries) {
            responseBody.set(JSON.writeValueAsBytes(v3Settled(List.of(bad))));
            assertThrows(ExecutionException.class,
                    () -> transport.executeV3(lease, session, reference, capture)
                            .toCompletableFuture().get(2, TimeUnit.SECONDS),
                    bad.toString());
        }

        // V2 execute path accepts valid createdPrs and rejects >10 entries.
        List<Map<String, Object>> validOne = List.of(
                Map.of("number", 1, "url", "https://github.com/o/r/pull/1", "state", "open",
                        "headRefName", "feat/1"));
        responseBody.set(JSON.writeValueAsBytes(v2ExecuteResult(validOne)));
        Map<String, Object> okV2 = transport.execute(lease, session, reference)
                .toCompletableFuture().get(2, TimeUnit.SECONDS);
        assertEquals("success", okV2.get("executionStatus"));

        List<Map<String, Object>> eleven = new ArrayList<>();
        for (int i = 1; i <= 11; i++) {
            eleven.add(Map.of("number", i, "url", "https://github.com/o/r/pull/" + i, "state", "open"));
        }
        responseBody.set(JSON.writeValueAsBytes(v2ExecuteResult(eleven)));
        assertThrows(ExecutionException.class,
                () -> transport.execute(lease, session, reference)
                        .toCompletableFuture().get(2, TimeUnit.SECONDS));
    }

    private static Map<String, Object> v3Settled(List<Map<String, Object>> createdPrs) {
        Map<String, Object> capturedResult = new LinkedHashMap<>();
        capturedResult.put("captureStatus", "unavailable");
        capturedResult.put("captureReason", "storage_failed");
        capturedResult.put("manifest", null);
        capturedResult.put("previewTruncated", false);
        capturedResult.put("deliveryStatus", "blocked");
        Map<String, Object> envelope = new LinkedHashMap<>();
        envelope.put("executionStatus", "success");
        envelope.put("responseParts", List.of("ok"));
        envelope.put("capture", capturedResult);
        envelope.put("createdPrs", createdPrs);
        Map<String, Object> settled = new LinkedHashMap<>();
        settled.put("protocolVersion", 3);
        settled.put("toolResult", "managed-tool-result/1");
        settled.put("state", "settled");
        settled.put("result", envelope);
        return settled;
    }

    private static Map<String, Object> v2ExecuteResult(List<Map<String, Object>> createdPrs) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("executionStatus", "success");
        result.put("responseParts", List.of(Map.of("type", "text", "text", "ok")));
        result.put("createdPrs", createdPrs);
        return Map.of("protocolVersion", 2, "state", "settled", "result", result);
    }
}
