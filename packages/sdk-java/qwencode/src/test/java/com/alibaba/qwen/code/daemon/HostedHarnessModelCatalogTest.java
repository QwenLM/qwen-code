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
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class HostedHarnessModelCatalogTest {
    private static final String BOOT_ID = "11111111-1111-4111-8111-111111111111";
    private static final String SESSION_ID = "33333333-3333-4333-8333-333333333333";
    private static final String PROMPT_ID = "44444444-4444-4444-8444-444444444444";
    private static final String CLIENT_ID = "client-1";
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final String EVENT_EPOCH = "epoch-1";

    private HttpServer server;
    private ExecutorService serverExecutor;
    private URI baseUri;
    private AtomicReference<String> capabilitiesBody;

    @BeforeEach
    void setUp() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        serverExecutor = Executors.newCachedThreadPool();
        server.setExecutor(serverExecutor);
        capabilitiesBody = new AtomicReference<>(capabilitiesJson(List.of(
                "model-selection/1", "context-compression/1", "reasoning-effort/1", "host-model-catalog/1")));
        server.createContext("/capabilities", exchange -> sendJson(exchange, 200, capabilitiesBody.get(), false));
        server.createContext("/session", exchange -> sendJson(exchange, 200, sessionJson(), true));
        server.start();
        baseUri = URI.create("http://127.0.0.1:" + server.getAddress().getPort());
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
    void hostModelCatalogSelectionSerializesMetadataAndParticipatesInActivePromptIdentity() {
        AtomicReference<String> sentPrompt = new AtomicReference<>();
        server.createContext("/session/" + SESSION_ID + "/prompt", exchange -> {
            sentPrompt.set(readBody(exchange));
            sendJson(exchange, 202, "{\"promptId\":\"" + PROMPT_ID
                    + "\",\"lastEventId\":0,\"eventEpoch\":\"" + EVENT_EPOCH + "\"}", true);
        });
        AtomicReference<String> sentCompress = new AtomicReference<>();
        server.createContext("/session/" + SESSION_ID + "/context/compress", exchange -> {
            sentCompress.set(readBody(exchange));
            sendJson(exchange, 202, "{\"operationId\":\"op_cat\",\"status\":\"running\"}", true);
        });
        Map<String, Object> block = Map.of("type", "text", "text", "hello");
        String digest = SubmitHarnessTurn.computePayloadDigest(List.of(block));
        try (HostedHarnessClient client = newClient()) {
            HarnessSessionRef session = client.createSession(
                    CreateHarnessSession.builder().harnessSessionId(SESSION_ID).build());
            SubmitHarnessTurn first = SubmitHarnessTurn.builder()
                    .session(session)
                    .promptId(PROMPT_ID)
                    .addContent(block)
                    .payloadDigest(digest)
                    .modelSelection("qwen-dynamic-32k", 2, "high", 32_768L, List.of("low", "high"), true)
                    .build();
            client.submitTurn(first);
            assertTrue(sentPrompt.get().contains("\"contextWindowSize\":32768"));
            assertTrue(sentPrompt.get().contains("\"reasoningEfforts\":[\"low\",\"high\"]"));
            assertTrue(sentPrompt.get().contains("\"hostCatalog\":true"));
            client.submitTurn(first);

            // Different contextWindowSize on the same promptId conflicts with active prompt identity.
            assertThrows(DaemonException.class, () -> client.submitTurn(SubmitHarnessTurn.builder()
                    .session(session)
                    .promptId(PROMPT_ID)
                    .addContent(block)
                    .payloadDigest(digest)
                    .modelSelection("qwen-dynamic-32k", 2, "high", 65_536L, List.of("low", "high"), true)
                    .build()));

            // Static selection omits hostCatalog when false.
            SubmitHarnessTurn staticTurn = SubmitHarnessTurn.builder()
                    .session(session)
                    .promptId("55555555-5555-4555-8555-555555555555")
                    .addContent(block)
                    .payloadDigest(digest)
                    .modelSelection("qwen-static", 1, null, null, null, false)
                    .build();
            assertFalse(staticTurn.getModelSelection().containsKey("hostCatalog"));

            // Validation rejects out-of-range windows, duplicate efforts, and undeclared effort on hostCatalog.
            assertThrows(IllegalArgumentException.class, () -> SubmitHarnessTurn.builder()
                    .modelSelection("m", 1, null, 0L, null, true));
            assertThrows(IllegalArgumentException.class, () -> SubmitHarnessTurn.builder()
                    .modelSelection("m", 1, null, 9_007_199_254_740_992L, null, true));
            assertThrows(IllegalArgumentException.class, () -> SubmitHarnessTurn.builder()
                    .modelSelection("m", 1, null, 32_768L, List.of("low", "low"), true));
            assertThrows(IllegalArgumentException.class, () -> SubmitHarnessTurn.builder()
                    .modelSelection("m", 1, null, 32_768L, List.of("bogus"), true));
            assertThrows(IllegalArgumentException.class, () -> SubmitHarnessTurn.builder()
                    .modelSelection("m", 1, "xhigh", 32_768L, List.of("low", "high"), true));
            assertThrows(IllegalArgumentException.class, () -> SubmitHarnessTurn.builder()
                    .modelSelection("m", 1, "low", 32_768L, null, true));

            assertEquals("running", client.compressContext(session, Map.of(
                    "operationId", "op_cat",
                    "expectedCompactionRevision", 0,
                    "modelSelection", Map.of(
                            "modelId", "qwen-dynamic-32k",
                            "revision", 2,
                            "contextWindowSize", 32_768L,
                            "hostCatalog", true))).get("status"));
            assertTrue(sentCompress.get().contains("\"contextWindowSize\":32768"));
            assertTrue(sentCompress.get().contains("\"hostCatalog\":true"));
        }
    }

    @Test
    void refusesHostModelCatalogMetadataWhenHarnessLacksCapability() {
        capabilitiesBody.set(capabilitiesJson(List.of("model-selection/1", "context-compression/1")));
        server.createContext("/session/" + SESSION_ID + "/prompt", exchange -> {
            sendJson(exchange, 500, "{\"error\":\"prompt endpoint must not be called\"}", true);
            throw new AssertionError("Prompt endpoint must not be reached without host-model-catalog/1");
        });
        server.createContext("/session/" + SESSION_ID + "/context/compress", exchange -> {
            sendJson(exchange, 500, "{\"error\":\"compress endpoint must not be called\"}", true);
            throw new AssertionError("Compress endpoint must not be reached without host-model-catalog/1");
        });
        Map<String, Object> block = Map.of("type", "text", "text", "hello");
        String digest = SubmitHarnessTurn.computePayloadDigest(List.of(block));
        try (HostedHarnessClient client = newClient()) {
            HarnessSessionRef session = client.createSession(
                    CreateHarnessSession.builder().harnessSessionId(SESSION_ID).build());
            for (SubmitHarnessTurn turn : List.of(
                    SubmitHarnessTurn.builder().session(session).promptId(PROMPT_ID).addContent(block)
                            .payloadDigest(digest)
                            .modelSelection("qwen-dynamic-32k", 1, null, 32_768L, null, true).build(),
                    SubmitHarnessTurn.builder().session(session).promptId(PROMPT_ID).addContent(block)
                            .payloadDigest(digest)
                            .modelSelection("qwen-window-only", 1, null, 32_768L, null, false).build(),
                    SubmitHarnessTurn.builder().session(session).promptId(PROMPT_ID).addContent(block)
                            .payloadDigest(digest)
                            .modelSelection("qwen-efforts-only", 1, null, null, List.of("low", "high"), false)
                            .build())) {
                DaemonException error = assertThrows(DaemonException.class, () -> client.submitTurn(turn));
                assertFalse(error instanceof DaemonHttpException);
                assertTrue(error.getMessage().contains("host model catalog"));
            }
            for (Map<String, Object> selection : List.of(
                    Map.<String, Object>of("modelId", "qwen-dynamic-32k", "revision", 1, "hostCatalog", true),
                    Map.<String, Object>of("modelId", "qwen-window-only", "revision", 1, "contextWindowSize", 32_768L),
                    Map.<String, Object>of("modelId", "qwen-efforts-only", "revision", 1,
                            "reasoningEfforts", List.of("low", "high")))) {
                DaemonProtocolException error = assertThrows(DaemonProtocolException.class, () ->
                        client.compressContext(session, Map.of(
                                "operationId", "op_cat",
                                "expectedCompactionRevision", 0,
                                "modelSelection", selection)));
                assertTrue(error.getMessage().contains("host model catalog"));
            }
        }
    }

    @Test
    void reasoningDeclarationTravelsWithItsSelectionAndNeedsItsOwnCapability() {
        AtomicReference<String> sentPrompt = new AtomicReference<>();
        server.createContext("/session/" + SESSION_ID + "/prompt", exchange -> {
            sentPrompt.set(readBody(exchange));
            sendJson(exchange, 202, "{\"promptId\":\"" + PROMPT_ID
                    + "\",\"lastEventId\":0,\"eventEpoch\":\"" + EVENT_EPOCH + "\"}", true);
        });
        AtomicReference<String> sentCompress = new AtomicReference<>();
        server.createContext("/session/" + SESSION_ID + "/context/compress", exchange -> {
            sentCompress.set(readBody(exchange));
            sendJson(exchange, 202, "{\"operationId\":\"op_cat\",\"status\":\"running\"}", true);
        });
        Map<String, Object> tiered = Map.of("profile", "openai-effort",
                "efforts", List.of("low", "high"), "defaultEffort", "low");
        Map<String, Object> compression = Map.of("operationId", "op_cat", "expectedCompactionRevision", 0,
                "modelSelection", Map.of("modelId", "m", "revision", 1, "hostCatalog", true, "reasoning", tiered));
        try (HostedHarnessClient client = newClient()) {
            HarnessSessionRef session = client.createSession(
                    CreateHarnessSession.builder().harnessSessionId(SESSION_ID).build());
            SubmitHarnessTurn off = reasoningTurn(session, "none", tiered);
            DaemonException unavailable = assertThrows(DaemonException.class, () -> client.submitTurn(off));
            assertTrue(unavailable.getMessage().contains("model reasoning"));
            assertTrue(assertThrows(DaemonProtocolException.class, () -> client.compressContext(session, compression))
                    .getMessage().contains("model reasoning"));
            assertNull(sentPrompt.get());
            assertNull(sentCompress.get());
        }
        capabilitiesBody.set(capabilitiesJson(List.of("model-selection/1", "context-compression/1",
                "reasoning-effort/1", "host-model-catalog/1", "model-reasoning/1")));
        try (HostedHarnessClient client = newClient()) {
            HarnessSessionRef session = client.createSession(
                    CreateHarnessSession.builder().harnessSessionId(SESSION_ID).build());
            client.submitTurn(reasoningTurn(session, "none", tiered));
            assertTrue(sentPrompt.get().contains("\"reasoningEffort\":\"none\""));
            assertTrue(sentPrompt.get().contains("\"profile\":\"openai-effort\""));
            // The declaration is part of the prompt's identity.
            assertThrows(DaemonException.class, () -> client.submitTurn(reasoningTurn(session, "none",
                    Map.of("profile", "dashscope-thinking"))));
            client.compressContext(session, compression);
            assertTrue(sentCompress.get().contains("\"profile\":\"openai-effort\""));

            assertEquals("high", reasoningTurn(session, "high", tiered).getModelSelection().get("reasoningEffort"));
            for (Map<String, Object> reasoning : List.of(
                    Map.<String, Object>of("profile", "dashscope-thinking"),
                    Map.<String, Object>of("profile", "openai-effort", "efforts", List.of("low"),
                            "defaultEffort", "low", "canDisable", false))) {
                assertThrows(IllegalArgumentException.class, () -> reasoningTurn(session, "high", reasoning));
            }
            assertThrows(IllegalArgumentException.class, () -> reasoningTurn(session, "none",
                    Map.of("profile", "dashscope-thinking", "canDisable", false)));
            assertThrows(IllegalArgumentException.class, () -> reasoningTurn(session, "none", null));
        }
    }

    private static SubmitHarnessTurn reasoningTurn(HarnessSessionRef session, String effort,
            Map<String, Object> reasoning) {
        Map<String, Object> block = Map.of("type", "text", "text", "hello");
        return SubmitHarnessTurn.builder().session(session).promptId(PROMPT_ID).addContent(block)
                .payloadDigest(SubmitHarnessTurn.computePayloadDigest(List.of(block)))
                .modelSelection("m", 1, effort, null, null, true, reasoning).build();
    }

    private HostedHarnessClient newClient() {
        return HostedHarnessClient.builder()
                .baseUri(baseUri)
                .bearerToken("harness-token")
                .capabilityDigest(DIGEST)
                .heartbeatInterval(Duration.ZERO)
                .build();
    }

    private static String capabilitiesJson(List<String> hostedFeatures) {
        String joined = "\"" + String.join("\",\"", hostedFeatures) + "\"";
        return "{\"v\":1,\"mode\":\"http-bridge\","
                + "\"features\":[\"hosted_harness_private_v1\",\"managed_session_journal_delta_v1\"],"
                + "\"transports\":[\"rest\"],\"hostedHarness\":{"
                + "\"features\":[" + joined + "],"
                + "\"protocolVersions\":{\"current\":1,\"supported\":[1]},"
                + "\"bootId\":\"" + BOOT_ID + "\","
                + "\"capabilityDigest\":\"" + DIGEST + "\"}}";
    }

    private static String sessionJson() {
        return "{\"sessionId\":\"" + SESSION_ID + "\",\"workspaceCwd\":\"/control\","
                + "\"attached\":true,\"clientId\":\"" + CLIENT_ID + "\"}";
    }

    private static String readBody(HttpExchange exchange) throws IOException {
        return new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
    }

    private static void sendJson(HttpExchange exchange, int status, String body, boolean includeBootId)
            throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        if (includeBootId) {
            exchange.getResponseHeaders().set(HostedHarnessClient.BOOT_ID_HEADER, BOOT_ID);
        }
        exchange.sendResponseHeaders(status, bytes.length);
        exchange.getResponseBody().write(bytes);
        exchange.close();
    }
}
