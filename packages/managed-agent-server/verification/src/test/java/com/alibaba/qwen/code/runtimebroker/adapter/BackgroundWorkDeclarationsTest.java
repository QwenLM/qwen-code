package com.alibaba.qwen.code.runtimebroker.adapter;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocolTest;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.net.InetSocketAddress;
import java.net.URI;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;

class BackgroundWorkDeclarationsTest {
    private final AtomicReference<String> declared = new AtomicReference<>();
    private HttpServer server;

    @BeforeEach
    void setUp() throws Exception {
        var boot = ManagedContextProtocol.boot(ManagedContextProtocolTest.request(), ManagedContextProtocolTest.seed());
        byte[] body = JsonCodec.encode(ManagedContextProtocol.attestationResponse(boot.toWire()));
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext(ManagedContextProtocol.ATTEST_PATH, exchange -> {
            exchange.getRequestBody().readAllBytes();
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            if (declared.get() != null) {
                exchange.getResponseHeaders().set("X-Qwen-Managed-Background-Work", declared.get());
            }
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.start();
    }

    @AfterEach
    void tearDown() {
        server.stop(0);
    }

    @Test
    void theLatestAnswerOfTheWorkerDecides() throws Exception {
        var transport = new HttpRuntimeTransport();
        var seed = ManagedContextProtocolTest.seed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(),
                URI.create("http://127.0.0.1:" + server.getAddress().getPort()),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        var other = new RuntimeLease("other", lease.getEndpoint(), "token", "other-lease", 1);
        assertThat(transport.supportsBackgroundWork(lease)).isFalse();

        for (String value : List.of("1", "2", "1", "")) {
            declared.set(value.isEmpty() ? null : value);
            transport.attest(lease, ManagedContextProtocolTest.request(), seed)
                    .toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertThat(transport.supportsBackgroundWork(lease)).isEqualTo("1".equals(value));
            assertThat(transport.withTracer(ManagedTracer.NOOP).supportsBackgroundWork(lease))
                    .isEqualTo("1".equals(value));
            assertThat(transport.supportsBackgroundWork(other)).isFalse();
        }
    }

    @Test
    void forgetsTheOldestWorkerFirst() {
        var declarations = new BackgroundWorkDeclarations();
        var yes = java.net.http.HttpHeaders.of(Map.of("X-Qwen-Managed-Background-Work", List.of("1")),
                (name, value) -> true);
        for (int index = 0; index <= 4096; index++) {
            declarations.record("lease-" + index, yes);
        }
        assertThat(declarations.contains("lease-0")).isFalse();
        assertThat(declarations.contains("lease-1")).isTrue();
        assertThat(declarations.contains("lease-4096")).isTrue();
    }
}
