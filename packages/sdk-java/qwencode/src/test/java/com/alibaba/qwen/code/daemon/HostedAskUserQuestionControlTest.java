package com.alibaba.qwen.code.daemon;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class HostedAskUserQuestionControlTest {
    private static final String SESSION = "22222222-2222-4222-8222-222222222222";
    private static final String BOOT_ID = "11111111-1111-4111-8111-111111111111";
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private HttpServer server;

    @AfterEach
    void stopServer() {
        if (server != null) {
            server.stop(0);
            server = null;
        }
    }

    @Test
    void askUserQuestionOptOutSerializesOnlyWhenFalseAndSurvivesEveryLoadCopy() {
        assertFalse(CreateHarnessSession.builder().harnessSessionId(SESSION).build()
                .toJson().containsKey("askUserQuestionEnabled"));
        assertFalse(CreateHarnessSession.builder().harnessSessionId(SESSION)
                .askUserQuestionEnabled(true).build().toJson().containsKey("askUserQuestionEnabled"));
        assertEquals(Boolean.FALSE, CreateHarnessSession.builder().harnessSessionId(SESSION)
                .askUserQuestionEnabled(false).build().toJson().get("askUserQuestionEnabled"));

        var original = new LoadHarnessSession(SESSION);
        assertFalse(original.toJson().containsKey("askUserQuestionEnabled"));
        assertFalse(original.withAskUserQuestionEnabled(true).toJson().containsKey("askUserQuestionEnabled"));

        var disabled = original.withAskUserQuestionEnabled(false);
        assertFalse(original.toJson().containsKey("askUserQuestionEnabled"));
        for (var load : List.of(
                disabled,
                disabled.withChildWorkspaces(true),
                disabled.withForegroundOnly(true),
                disabled.forLifecycle("close-1", 2, 2),
                disabled.withStoppedMessages(),
                original.forLifecycle("close-1", 2, 2).withStoppedMessages().withAskUserQuestionEnabled(false))) {
            assertEquals(Boolean.FALSE, load.toJson().get("askUserQuestionEnabled"));
        }
    }

    @Test
    void clientRequiresAskUserQuestionControlFeatureBeforeSendingOptOut() throws Exception {
        var features = new AtomicReference<>("[]");
        var lastCreateBody = new AtomicReference<String>();
        var lastLoadBody = new AtomicReference<String>();
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/capabilities", exchange -> respond(exchange, 200,
                "{\"v\":1,\"mode\":\"http-bridge\","
                        + "\"features\":[\"hosted_harness_private_v1\",\"managed_session_journal_delta_v1\"],"
                        + "\"transports\":[\"rest\"],\"hostedHarness\":{"
                        + "\"protocolVersions\":{\"current\":1,\"supported\":[1]},"
                        + "\"bootId\":\"" + BOOT_ID + "\",\"capabilityDigest\":\"" + DIGEST + "\","
                        + "\"features\":" + features.get() + "}}"));
        server.createContext("/session", exchange -> {
            String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            if ("/session".equals(exchange.getRequestURI().getPath())) {
                lastCreateBody.set(body);
            } else {
                lastLoadBody.set(body);
            }
            respond(exchange, 200,
                    "{\"sessionId\":\"" + SESSION + "\",\"workspaceCwd\":\"/control\","
                            + "\"attached\":true,\"clientId\":\"33333333-3333-4333-8333-333333333333\"}");
        });
        server.start();

        var createDisabled = CreateHarnessSession.builder()
                .harnessSessionId(SESSION).askUserQuestionEnabled(false).build();
        var loadDisabled = new LoadHarnessSession(SESSION).withAskUserQuestionEnabled(false);

        try (var oldClient = newClient()) {
            assertThrows(DaemonProtocolException.class, () -> oldClient.createSession(createDisabled));
            assertThrows(DaemonProtocolException.class, () -> oldClient.loadSession(loadDisabled));
            assertThrows(DaemonProtocolException.class, () -> oldClient.loadSessionBody(loadDisabled));
            assertNull(lastCreateBody.get());
            assertNull(lastLoadBody.get());
        }

        features.set("[\"ask-user-question-control/1\"]");
        try (var newClient = newClient()) {
            newClient.createSession(createDisabled);
            assertTrue(lastCreateBody.get().contains("\"askUserQuestionEnabled\":false"));
            Map<String, Object> loadBody = newClient.loadSessionBody(loadDisabled);
            assertEquals(Boolean.FALSE, loadBody.get("askUserQuestionEnabled"));
            newClient.loadSession(loadDisabled);
            assertTrue(lastLoadBody.get().contains("\"askUserQuestionEnabled\":false"));
        }
    }

    private HostedHarnessClient newClient() {
        return HostedHarnessClient.builder()
                .baseUri(URI.create("http://127.0.0.1:" + server.getAddress().getPort()))
                .bearerToken("token")
                .capabilityDigest(DIGEST)
                .heartbeatInterval(Duration.ZERO)
                .build();
    }

    private static void respond(HttpExchange exchange, int status, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().add("Content-Type", "application/json");
        exchange.getResponseHeaders().add(HostedHarnessClient.BOOT_ID_HEADER, BOOT_ID);
        exchange.sendResponseHeaders(status, bytes.length);
        exchange.getResponseBody().write(bytes);
        exchange.close();
    }
}
