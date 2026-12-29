package com.alibaba.qwen.code.runtimebroker.adapter;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.CompletionException;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@Timeout(15)
class HttpRuntimeTransportFenceTest {
    private static final Map<String, Object> IDENTITY = Map.of("sessionId", "runtime", "promptId", "prompt",
            "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));

    private final AtomicReference<byte[]> request = new AtomicReference<>();
    private String answer;
    private HttpServer server;

    @BeforeEach
    void start() throws Exception {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext(HttpRuntimeTransport.FENCE_PATH, exchange -> {
            request.set(exchange.getRequestBody().readAllBytes());
            byte[] bytes = answer.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, bytes.length);
            try (var out = exchange.getResponseBody()) {
                out.write(bytes);
            }
        });
        server.start();
    }

    @AfterEach
    void stop() {
        server.stop(0);
    }

    @Test
    void sendsOnlyTheIdentityOfTheCall() {
        answer = "{\"protocolVersion\":2,\"state\":\"lost\",\"evidenceId\":\"evidence\"}";
        assertThat(fence()).isEqualTo("evidence");
        assertThat(JsonCodec.parseObject(request.get(), "request").get("reference")).isEqualTo(IDENTITY);

        answer = "{\"protocolVersion\":2,\"state\":\"unknown\"}";
        assertThat(fence()).isNull();
    }

    @ParameterizedTest
    @ValueSource(strings = {
        "{\"protocolVersion\":2,\"state\":\"lost\"}",
        "{\"protocolVersion\":2,\"state\":\"lost\",\"evidenceId\":\"\"}",
        "{\"protocolVersion\":2,\"state\":\"lost\",\"evidenceId\":7}",
        "{\"protocolVersion\":3,\"state\":\"lost\",\"evidenceId\":\"evidence\"}",
        "{\"protocolVersion\":2,\"state\":\"unknown\",\"evidenceId\":\"evidence\"}",
        "{\"protocolVersion\":2,\"state\":\"settled\"}"
    })
    void refusesAnyOtherAnswer(String invalid) {
        answer = invalid;
        assertThatThrownBy(this::fence).isInstanceOf(CompletionException.class)
                .cause().isInstanceOfAny(RuntimeBrokerException.class, IllegalArgumentException.class);
    }

    private String fence() {
        RuntimeLease lease = new RuntimeLease("instance",
                URI.create("http://127.0.0.1:" + server.getAddress().getPort() + "/"), "token", "lease", 1);
        RuntimeSession session = new RuntimeSession("harness", "runtime", "bootstrap",
                new RuntimeScope("tenant", "workspace", "1", "/workspace", "sha256:" + "b".repeat(64), "session"));
        Map<String, Object> reference = new LinkedHashMap<>(IDENTITY);
        reference.put("dispatchMode", "deferred");
        reference.put("toolName", "write_file");
        reference.put("input", Map.of("file_path", "note.txt"));
        return new HttpRuntimeTransport().fence(lease, session, reference).toCompletableFuture().join();
    }
}
