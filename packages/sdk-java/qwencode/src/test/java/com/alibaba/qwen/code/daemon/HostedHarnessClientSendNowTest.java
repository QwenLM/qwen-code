package com.alibaba.qwen.code.daemon;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class HostedHarnessClientSendNowTest {
    private static final String BOOT_ID =
            "11111111-1111-4111-8111-111111111111";
    private static final String SESSION_ID =
            "33333333-3333-4333-8333-333333333333";
    private static final String CLIENT_ID = "client-1";
    private static final String DIGEST = "sha256:" + "a".repeat(64);

    private HttpServer server;
    private ExecutorService serverExecutor;
    private URI baseUri;
    private AtomicReference<String> capabilitiesBody;

    @BeforeEach
    void setUp() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        serverExecutor = Executors.newCachedThreadPool();
        server.setExecutor(serverExecutor);
        capabilitiesBody = new AtomicReference<>(capabilitiesJson(true));
        server.createContext("/capabilities", exchange -> sendJson(exchange,
                200, capabilitiesBody.get()));
        server.start();
        baseUri = URI.create("http://127.0.0.1:"
                + server.getAddress().getPort());
    }

    @AfterEach
    void tearDown() {
        if (server != null) {
            server.stop(0);
        }
        if (serverExecutor != null) {
            serverExecutor.shutdownNow();
        }
    }

    @Test
    void sendUserMessagesNowSendsAttachedAndUnattachedRequests() {
        AtomicReference<String> seenClientId = new AtomicReference<>();
        AtomicReference<Boolean> replyRequested = new AtomicReference<>(true);
        server.createContext("/session/" + SESSION_ID + "/user-messages:send-now",
                exchange -> {
                    seenClientId.set(exchange.getRequestHeaders()
                            .getFirst("X-Qwen-Client-Id"));
                    sendJson(exchange, 200, "{\"sessionId\":\"" + SESSION_ID
                            + "\",\"requested\":" + replyRequested.get() + "}");
                });
        try (HostedHarnessClient client = newClient()) {
            HarnessSessionRef ref = new HarnessSessionRef(SESSION_ID, CLIENT_ID,
                    BOOT_ID, DIGEST, null, 0L, "epoch-1");
            assertTrue(client.sendUserMessagesNow(ref));
            assertEquals(CLIENT_ID, seenClientId.get());

            replyRequested.set(false);
            assertFalse(client.sendUserMessagesNow(SESSION_ID));
            assertNull(seenClientId.get());
        }
    }

    @Test
    void sendUserMessagesNowRefusesWhenFeatureNotAdvertised() {
        capabilitiesBody.set(capabilitiesJson(false));
        AtomicBoolean dispatched = new AtomicBoolean();
        server.createContext("/session/" + SESSION_ID + "/user-messages:send-now",
                exchange -> {
                    dispatched.set(true);
                    sendJson(exchange, 200, "{\"sessionId\":\"" + SESSION_ID
                            + "\",\"requested\":true}");
                });
        try (HostedHarnessClient client = newClient()) {
            DaemonException failure = assertThrows(DaemonException.class,
                    () -> client.sendUserMessagesNow(SESSION_ID));
            assertEquals("Hosted mid-turn send-now is unavailable",
                    failure.getMessage());
            assertFalse(dispatched.get());
        }
    }

    private HostedHarnessClient newClient() {
        return HostedHarnessClient.builder()
                .baseUri(baseUri)
                .bearerToken("harness-token")
                .capabilityDigest(DIGEST)
                .heartbeatInterval(Duration.ZERO)
                .build();
    }

    private static String capabilitiesJson(boolean sendNow) {
        String features = sendNow
                ? "[\"user-message-queue/1\",\"user-message-send-now/1\"]"
                : "[\"user-message-queue/1\"]";
        return "{\"v\":1,\"mode\":\"http-bridge\","
                + "\"features\":[\"hosted_harness_private_v1\","
                + "\"managed_session_journal_delta_v1\"],"
                + "\"transports\":[\"rest\"],\"hostedHarness\":{"
                + "\"protocolVersions\":{\"current\":1,\"supported\":[1]},"
                + "\"bootId\":\"" + BOOT_ID + "\","
                + "\"capabilityDigest\":\"" + DIGEST + "\","
                + "\"features\":" + features + "}}";
    }

    private static void sendJson(HttpExchange exchange, int status, String body)
            throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.getResponseHeaders().set("X-Qwen-Harness-Boot-Id", BOOT_ID);
        exchange.sendResponseHeaders(status, bytes.length);
        exchange.getResponseBody().write(bytes);
        exchange.close();
    }
}
