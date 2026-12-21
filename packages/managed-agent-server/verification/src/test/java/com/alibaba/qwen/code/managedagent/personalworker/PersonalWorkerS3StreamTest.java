package com.alibaba.qwen.code.managedagent.personalworker;

import com.alibaba.qwen.code.managedagent.ManagedAgentServerApplication;
import com.alibaba.qwen.code.managedagent.api.PersonalWorkerStreamHandler;
import com.alibaba.qwen.code.managedagent.api.PersonalWorkerStreamRegistry;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.EnrollResult;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayResponse;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.WebSocket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * End-to-end WebSocket tests for S3 multiplexed Personal NAT Worker streams
 * ({@code GET /v1/worker/v1/stream}): auth enforcement, sub-millisecond pushed
 * relay delivery, multiplexed Web Terminal PTY text/binary bridging, and real
 * Node.js {@code qwen worker start --transport ws} connectivity.
 */
@SpringBootTest(
        classes = ManagedAgentServerApplication.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "spring.datasource.url=jdbc:h2:mem:pw-s3-ws;MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
            "spring.datasource.driver-class-name=org.h2.Driver",
            "spring.datasource.username=sa",
            "spring.datasource.password=",
            "server.address=127.0.0.1",
            "qwen.managed-agent.auth.mode=open",
            "qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id",
            "qwen.managed-agent.personal-worker.enabled=true",
            "qwen.managed-agent.runtime-broker.enabled=false",
            "qwen.managed-agent.runtime-broker.credential-key-id=k-s3",
            "qwen.managed-agent.runtime-broker.credential-key=MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="
        })
class PersonalWorkerS3StreamTest {
    private static final TypeReference<Map<String, Object>> MAP_TYPE = new TypeReference<>() {};

    @LocalServerPort private int port;
    @Autowired private ObjectMapper objectMapper;
    @Autowired private PersonalWorkerNodeService nodeService;
    @Autowired private PersonalWorkerRelayService relayService;
    @Autowired private PersonalWorkerStreamRegistry streamRegistry;

    @Test
    void wssStreamEnforcesAuthPushesRelayRequestsAndMultiplexesPtyChannels() throws Exception {
        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
        URI streamUri = URI.create("ws://127.0.0.1:" + port + PersonalWorkerStreamHandler.STREAM_PATH);

        // 1. Unauthenticated WebSocket upgrade is rejected
        assertThatThrownBy(
                        () ->
                                client.newWebSocketBuilder()
                                        .subprotocols(PersonalWorkerStreamHandler.WS_SUBPROTOCOL)
                                        .buildAsync(streamUri, new WebSocket.Listener() {})
                                        .get(5, TimeUnit.SECONDS))
                .hasRootCauseMessage("Unexpected HTTP response status code 401");

        // 2. Enroll a personal worker and connect over WSS with Bearer token
        EnrollResult enrolled =
                nodeService.enrollWithToken(
                        nodeService
                                .createEnrollmentToken("tenant-s3", "alice", "Stream Mac")
                                .enrollmentToken(),
                        "Stream Mac",
                        "darwin",
                        "0.31.0",
                        1);

        BlockingQueue<Map<String, Object>> incoming = new LinkedBlockingQueue<>();
        StringBuilder frameBuffer = new StringBuilder();
        WebSocket ws =
                client.newWebSocketBuilder()
                        .header("Authorization", "Bearer " + enrolled.deviceToken())
                        .subprotocols(PersonalWorkerStreamHandler.WS_SUBPROTOCOL)
                        .buildAsync(
                                streamUri,
                                new WebSocket.Listener() {
                                    @Override
                                    public CompletionStage<?> onText(
                                            WebSocket webSocket, CharSequence data, boolean last) {
                                        frameBuffer.append(data);
                                        if (last) {
                                            try {
                                                incoming.add(
                                                        objectMapper.readValue(
                                                                frameBuffer.toString(), MAP_TYPE));
                                            } catch (Exception ignored) {
                                                // Malformed frame ignored.
                                            } finally {
                                                frameBuffer.setLength(0);
                                            }
                                        }
                                        webSocket.request(1);
                                        return CompletableFuture.completedFuture(null);
                                    }
                                })
                        .get(5, TimeUnit.SECONDS);

        try {
            // Send hello advertising full S3 capabilities including terminal/1 and bg-shell/1
            ws.sendText(
                            objectMapper.writeValueAsString(
                                    Map.of(
                                            "type", "hello",
                                            "connectionId", "ws-conn-1",
                                            "agentBootId", "boot-ws-1",
                                            "protocolVersion", 1,
                                            "clientVersion", "0.31.0",
                                            "platform", "darwin",
                                            "capabilities",
                                                    List.of(
                                                            "files/1",
                                                            "fg-shell/1",
                                                            "bg-shell/1",
                                                            "terminal/1"),
                                            "allowedRoots", List.of("/Users/alice/work"))),
                            true)
                    .get(5, TimeUnit.SECONDS);

            Map<String, Object> welcome = incoming.poll(5, TimeUnit.SECONDS);
            assertThat(welcome).isNotNull();
            assertThat(welcome.get("type")).isEqualTo("welcome");
            assertThat(welcome.get("nodeId")).isEqualTo(enrolled.nodeId());
            assertThat(streamRegistry.hasActiveStream("tenant-s3", enrolled.nodeId())).isTrue();

            // 3. Server pushes relay request over WSS immediately and receives reply over WSS
            ExecutorService pool = Executors.newSingleThreadExecutor();
            try {
                Future<RelayResponse> call =
                        pool.submit(
                                () ->
                                        relayService.send(
                                                "tenant-s3",
                                                enrolled.nodeId(),
                                                null,
                                                0L,
                                                PersonalWorkerModels.KIND_PROBE_DIR,
                                                "POST",
                                                "/probe-directory",
                                                Map.of(),
                                                "{\"path\":\"/Users/alice/work\"}",
                                                Duration.ofSeconds(5)));

                Map<String, Object> pushed = incoming.poll(5, TimeUnit.SECONDS);
                assertThat(pushed).isNotNull();
                assertThat(pushed.get("type")).isEqualTo("request");
                @SuppressWarnings("unchecked")
                Map<String, Object> reqObj = (Map<String, Object>) pushed.get("request");
                String requestId = (String) reqObj.get("requestId");

                ws.sendText(
                                objectMapper.writeValueAsString(
                                        Map.of(
                                                "type", "reply",
                                                "requestId", requestId,
                                                "connectionId", "ws-conn-1",
                                                "status", 200,
                                                "headers",
                                                        Map.of("content-type", "application/json"),
                                                "body",
                                                        "{\"exists\":true,\"isDirectory\":true,\"allowed\":true}")),
                                true)
                        .get(5, TimeUnit.SECONDS);

                RelayResponse response = call.get(5, TimeUnit.SECONDS);
                assertThat(response.ok()).isTrue();
                assertThat(response.body()).contains("\"allowed\":true");
            } finally {
                pool.shutdownNow();
            }

            // 4. Multiplexed PTY terminal channel open -> text & binary round-trip -> worker drop 4003
            AtomicBoolean opened = new AtomicBoolean();
            BlockingQueue<String> browserText = new LinkedBlockingQueue<>();
            BlockingQueue<byte[]> browserBinary = new LinkedBlockingQueue<>();
            AtomicInteger browserCloseCode = new AtomicInteger();

            String channelId =
                    streamRegistry.openTerminalChannel(
                            "tenant-s3",
                            enrolled.nodeId(),
                            "rt-1",
                            "lease-tok",
                            "lease-1",
                            1L,
                            "sess-1",
                            "term-1",
                            new PersonalWorkerStreamRegistry.TerminalChannelListener() {
                                @Override
                                public void onOpened() {
                                    opened.set(true);
                                }

                                @Override
                                public void onText(String text) {
                                    browserText.add(text);
                                }

                                @Override
                                public void onBinary(byte[] bytes) {
                                    browserBinary.add(bytes);
                                }

                                @Override
                                public void onClosed(int code, String reason) {
                                    browserCloseCode.set(code);
                                }
                            });
            assertThat(channelId).startsWith("pwt_");

            Map<String, Object> openFrame = incoming.poll(5, TimeUnit.SECONDS);
            assertThat(openFrame).isNotNull();
            assertThat(openFrame.get("type")).isEqualTo("terminal.open");
            assertThat(openFrame.get("channelId")).isEqualTo(channelId);

            // Worker acknowledges open & sends both utf8 text and base64 binary frames
            ws.sendText(
                            objectMapper.writeValueAsString(
                                    Map.of("type", "terminal.opened", "channelId", channelId)),
                            true)
                    .get(5, TimeUnit.SECONDS);
            ws.sendText(
                            objectMapper.writeValueAsString(
                                    Map.of(
                                            "type", "terminal.data",
                                            "channelId", channelId,
                                            "encoding", "utf8",
                                            "data", "$ echo hello\r\n")),
                            true)
                    .get(5, TimeUnit.SECONDS);
            byte[] binarySample = new byte[] {0x1b, 0x5b, 0x33, 0x32, 0x6d};
            ws.sendText(
                            objectMapper.writeValueAsString(
                                    Map.of(
                                            "type", "terminal.data",
                                            "channelId", channelId,
                                            "encoding", "base64",
                                            "data", Base64.getEncoder().encodeToString(binarySample))),
                            true)
                    .get(5, TimeUnit.SECONDS);

            assertThat(browserText.poll(5, TimeUnit.SECONDS)).isEqualTo("$ echo hello\r\n");
            assertThat(browserBinary.poll(5, TimeUnit.SECONDS)).isEqualTo(binarySample);
            assertThat(opened.get()).isTrue();

            // Server sends input down to worker
            assertThat(streamRegistry.sendTerminalText(channelId, "ls\r")).isTrue();
            Map<String, Object> inputFrame = incoming.poll(5, TimeUnit.SECONDS);
            assertThat(inputFrame).isNotNull();
            assertThat(inputFrame.get("type")).isEqualTo("terminal.data");
            assertThat(inputFrame.get("data")).isEqualTo("ls\r");

            // Malformed base64 on a second channel closes ONLY that channel without tearing down the WSS stream
            AtomicInteger badChannelClose = new AtomicInteger();
            String badChannelId =
                    streamRegistry.openTerminalChannel(
                            "tenant-s3",
                            enrolled.nodeId(),
                            "rt-1",
                            "lease-tok",
                            "lease-1",
                            1L,
                            "sess-1",
                            "term-bad",
                            new PersonalWorkerStreamRegistry.TerminalChannelListener() {
                                @Override
                                public void onOpened() {}

                                @Override
                                public void onText(String text) {}

                                @Override
                                public void onBinary(byte[] bytes) {}

                                @Override
                                public void onClosed(int code, String reason) {
                                    badChannelClose.set(code);
                                }
                            });
            assertThat(incoming.poll(5, TimeUnit.SECONDS)).isNotNull();
            ws.sendText(
                            objectMapper.writeValueAsString(
                                    Map.of(
                                            "type", "terminal.data",
                                            "channelId", badChannelId,
                                            "encoding", "base64",
                                            "data", "!!!not-valid-base64!!!")),
                            true)
                    .get(5, TimeUnit.SECONDS);
            long badDeadline = System.currentTimeMillis() + 5_000L;
            while (badChannelClose.get() == 0 && System.currentTimeMillis() < badDeadline) {
                Thread.sleep(50);
            }
            assertThat(badChannelClose.get())
                    .isEqualTo(PersonalWorkerStreamRegistry.TERMINAL_LOST_CLOSE_CODE);
            assertThat(streamRegistry.hasActiveStream("tenant-s3", enrolled.nodeId())).isTrue();

            // Revoking the device immediately evicts the live WSS stream and closes remaining PTY channel (4003)
            nodeService.revokeNode("tenant-s3", "alice", enrolled.nodeId());
            long deadline = System.currentTimeMillis() + 5_000L;
            while (browserCloseCode.get() == 0 && System.currentTimeMillis() < deadline) {
                Thread.sleep(50);
            }
            assertThat(browserCloseCode.get())
                    .isEqualTo(PersonalWorkerStreamRegistry.TERMINAL_LOST_CLOSE_CODE);
            assertThat(streamRegistry.hasActiveStream("tenant-s3", enrolled.nodeId())).isFalse();
        } finally {
            ws.abort();
        }
    }

    @Test
    void replacedWorkerStreamClosesOldConnectionWithReplacedCodeAndKeepsTerminal()
            throws Exception {
        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
        URI streamUri = URI.create("ws://127.0.0.1:" + port + PersonalWorkerStreamHandler.STREAM_PATH);
        EnrollResult enrolled =
                nodeService.enrollWithToken(
                        nodeService
                                .createEnrollmentToken("tenant-s3-replace", "alice", "Replace Mac")
                                .enrollmentToken(),
                        "Replace Mac",
                        "darwin",
                        "0.31.0",
                        1);

        BlockingQueue<Map<String, Object>> firstFrames = new LinkedBlockingQueue<>();
        CompletableFuture<Map<String, Object>> firstClosed = new CompletableFuture<>();
        WebSocket first =
                connectWorkerStream(
                        client, streamUri, enrolled.deviceToken(), firstFrames, firstClosed);
        BlockingQueue<Map<String, Object>> secondFrames = new LinkedBlockingQueue<>();
        CompletableFuture<Map<String, Object>> secondClosed = new CompletableFuture<>();
        WebSocket second = null;
        try {
            sendWorkerHello(first, "ws-replace-a", "boot-replace-a");
            Map<String, Object> firstWelcome = firstFrames.poll(5, TimeUnit.SECONDS);
            assertThat(firstWelcome).isNotNull();
            assertThat(firstWelcome.get("type")).isEqualTo("welcome");

            second =
                    connectWorkerStream(
                            client, streamUri, enrolled.deviceToken(), secondFrames, secondClosed);
            sendWorkerHello(second, "ws-replace-b", "boot-replace-b");
            Map<String, Object> secondWelcome = secondFrames.poll(5, TimeUnit.SECONDS);
            assertThat(secondWelcome).isNotNull();
            assertThat(secondWelcome.get("type")).isEqualTo("welcome");

            Map<String, Object> replaced = firstClosed.get(5, TimeUnit.SECONDS);
            assertThat(replaced.get("code"))
                    .isEqualTo(PersonalWorkerStreamRegistry.CONNECTION_REPLACED_CLOSE_CODE);
            assertThat(replaced.get("reason")).isEqualTo("worker_connection_replaced");
            assertThat(streamRegistry.hasActiveStream("tenant-s3-replace", enrolled.nodeId()))
                    .isTrue();

            BlockingQueue<Integer> browserClose = new LinkedBlockingQueue<>();
            CompletableFuture<String> opened = new CompletableFuture<>();
            String channelId =
                    streamRegistry.openTerminalChannel(
                            "tenant-s3-replace",
                            enrolled.nodeId(),
                            "rt-replace",
                            "tok-replace",
                            "lease-replace",
                            1L,
                            "sess-replace",
                            "term-replace",
                            new PersonalWorkerStreamRegistry.TerminalChannelListener() {
                                @Override
                                public void onOpened() {
                                    opened.complete("opened");
                                }

                                @Override
                                public void onText(String text) {}

                                @Override
                                public void onBinary(byte[] bytes) {}

                                @Override
                                public void onClosed(int code, String reason) {
                                    browserClose.add(code);
                                }
                            });
            assertThat(channelId).isNotNull();
            Map<String, Object> openFrame = secondFrames.poll(5, TimeUnit.SECONDS);
            assertThat(openFrame).isNotNull();
            assertThat(openFrame.get("type")).isEqualTo("terminal.open");
            assertThat(openFrame.get("channelId")).isEqualTo(channelId);
            second.sendText(
                            objectMapper.writeValueAsString(
                                    Map.of("type", "terminal.opened", "channelId", channelId)),
                            true)
                    .get(5, TimeUnit.SECONDS);
            assertThat(opened.get(5, TimeUnit.SECONDS)).isEqualTo("opened");

            Thread.sleep(1_200L);
            assertThat(browserClose.poll(150, TimeUnit.MILLISECONDS)).isNull();
            assertThat(streamRegistry.sendTerminalText(channelId, "ls\r")).isTrue();
            Map<String, Object> terminalData = secondFrames.poll(5, TimeUnit.SECONDS);
            assertThat(terminalData).isNotNull();
            assertThat(terminalData.get("type")).isEqualTo("terminal.data");
            assertThat(terminalData.get("data")).isEqualTo("ls\r");
        } finally {
            first.abort();
            if (second != null) {
                second.abort();
            }
        }
    }

    private static WebSocket connectWorkerStream(
            HttpClient client,
            URI streamUri,
            String deviceToken,
            BlockingQueue<Map<String, Object>> frames,
            CompletableFuture<Map<String, Object>> closed)
            throws Exception {
        ObjectMapper mapper = new ObjectMapper();
        StringBuilder frameBuffer = new StringBuilder();
        return client.newWebSocketBuilder()
                .header("Authorization", "Bearer " + deviceToken)
                .subprotocols(PersonalWorkerStreamHandler.WS_SUBPROTOCOL)
                .buildAsync(
                        streamUri,
                        new WebSocket.Listener() {
                            @Override
                            public CompletionStage<?> onText(
                                    WebSocket webSocket, CharSequence data, boolean last) {
                                frameBuffer.append(data);
                                if (last) {
                                    try {
                                        frames.add(
                                                mapper.readValue(
                                                        frameBuffer.toString(), MAP_TYPE));
                                    } catch (Exception ignored) {
                                        // Malformed frame ignored.
                                    } finally {
                                        frameBuffer.setLength(0);
                                    }
                                }
                                webSocket.request(1);
                                return CompletableFuture.completedFuture(null);
                            }

                            @Override
                            public CompletionStage<?> onClose(
                                    WebSocket webSocket, int statusCode, String reason) {
                                closed.complete(
                                        Map.of(
                                                "code",
                                                statusCode,
                                                "reason",
                                                reason == null ? "" : reason));
                                return CompletableFuture.completedFuture(null);
                            }

                            @Override
                            public void onError(WebSocket webSocket, Throwable error) {
                                if (!closed.isDone()) {
                                    closed.completeExceptionally(error);
                                }
                            }
                        })
                .get(5, TimeUnit.SECONDS);
    }

    private static void sendWorkerHello(
            WebSocket webSocket, String connectionId, String agentBootId) throws Exception {
        ObjectMapper mapper = new ObjectMapper();
        webSocket
                .sendText(
                        mapper.writeValueAsString(
                                Map.of(
                                        "type", "hello",
                                        "connectionId", connectionId,
                                        "agentBootId", agentBootId,
                                        "protocolVersion", 1,
                                        "clientVersion", "0.31.0",
                                        "platform", "darwin",
                                        "capabilities",
                                        List.of("files/1", "fg-shell/1", "terminal/1"),
                                        "allowedRoots", List.of("/Users/alice/work"))),
                        true)
                .get(5, TimeUnit.SECONDS);
    }

    @Test
    void realNodeWorkerConnectsOverWssStreamAndAnswersDirectoryProbes(@TempDir Path tempDir)
            throws Exception {
        Path cliEntry =
                Path.of("..", "..", "cli", "dist", "index.js").toAbsolutePath().normalize();
        Assumptions.assumeTrue(
                Files.exists(cliEntry), "Built packages/cli/dist/index.js is required");

        Path allowedRoot = Files.createDirectories(tempDir.resolve("ws-allowed")).toRealPath();
        Path repoDir = Files.createDirectories(allowedRoot.resolve("proj")).toRealPath();
        Path configPath = tempDir.resolve("pw-ws.json");
        String baseUrl = "http://127.0.0.1:" + port;
        HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();

        String enrollmentToken =
                nodeService
                        .createEnrollmentToken("tenant-s3-cli", "alice", "Real WS Node")
                        .enrollmentToken();

        Process connectProc =
                new ProcessBuilder(
                                "node",
                                cliEntry.toString(),
                                "worker",
                                "connect",
                                "--server",
                                baseUrl,
                                "--token",
                                enrollmentToken,
                                "--root",
                                allowedRoot.toString(),
                                "--config",
                                configPath.toString())
                        .redirectErrorStream(true)
                        .start();
        String connectOut =
                new String(connectProc.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        assertThat(connectProc.waitFor(30, TimeUnit.SECONDS)).as(connectOut).isTrue();
        assertThat(connectProc.exitValue()).as(connectOut).isZero();

        Path workerLog = tempDir.resolve("worker-ws.log");
        Process workerProc =
                new ProcessBuilder(
                                "node",
                                cliEntry.toString(),
                                "worker",
                                "start",
                                "--transport",
                                "ws",
                                "--config",
                                configPath.toString())
                        .redirectErrorStream(true)
                        .redirectOutput(workerLog.toFile())
                        .start();
        try {
            String nodeId = null;
            long deadline = System.currentTimeMillis() + 20_000L;
            while (System.currentTimeMillis() < deadline) {
                var nodes = nodeService.listNodes("tenant-s3-cli", "alice", false);
                if (!nodes.isEmpty()
                        && nodes.getFirst().online()
                        && streamRegistry.hasActiveStream("tenant-s3-cli", nodes.getFirst().nodeId())) {
                    nodeId = nodes.getFirst().nodeId();
                    assertThat(nodes.getFirst().capabilities())
                            .contains("files/1", "fg-shell/1", "bg-shell/1", "terminal/1");
                    break;
                }
                Thread.sleep(200);
            }
            assertThat(nodeId)
                    .as("Worker did not establish WSS stream; log:\n%s", Files.readString(workerLog))
                    .isNotNull();

            // Probe directory over live WSS stream (no HTTP poll loop involved!)
            HttpRequest probeReq =
                    HttpRequest.newBuilder(
                                    URI.create(
                                            baseUrl
                                                    + "/api/agent/web-shell/v1/personal-workers/check-directory"))
                            .timeout(Duration.ofSeconds(10))
                            .header("Content-Type", "application/json")
                            .header("X-Qwen-Tenant-Id", "tenant-s3-cli")
                            .header("X-Qwen-Actor-Id", "alice")
                            .POST(
                                    HttpRequest.BodyPublishers.ofString(
                                            objectMapper.writeValueAsString(
                                                    Map.of("nodeId", nodeId, "path", repoDir.toString()))))
                            .build();
            HttpResponse<String> probeResp =
                    http.send(probeReq, HttpResponse.BodyHandlers.ofString());
            assertThat(probeResp.statusCode()).isEqualTo(200);
            Map<String, Object> probeBody = objectMapper.readValue(probeResp.body(), MAP_TYPE);
            assertThat(probeBody.get("allowed")).isEqualTo(Boolean.TRUE);
            assertThat(probeBody.get("canonicalPath")).isEqualTo(repoDir.toString());
        } finally {
            if (workerProc.isAlive()) {
                workerProc.destroyForcibly();
                workerProc.waitFor(5, TimeUnit.SECONDS);
            }
        }
    }
}
