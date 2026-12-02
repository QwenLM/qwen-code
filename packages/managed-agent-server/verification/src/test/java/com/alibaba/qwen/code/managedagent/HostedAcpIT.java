package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import jakarta.servlet.Filter;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.core.Ordered;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.security.Principal;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

/**
 * End-to-end ACP v1 verification against the real packaged Hosted Harness,
 * embedded Runtime Broker, real workspace tool execution, and Spring Boot.
 * Uses MySQL when {@code -Dmysql.url} is supplied and H2 otherwise.
 */
class HostedAcpIT {
    private static final String TOKEN = "hosted-acp-fixture";
    private static final String DIGEST = "sha256:" + "c".repeat(64);
    private static final String ACTOR = "acp-hosted-actor";
    private static final String WORKSPACE_ID = "acp-ws-0";
    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newHttpClient();
    private final String tenant = UUID.randomUUID().toString();
    private final List<JsonNode> modelRequests = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    @TempDir private Path temporary;
    private ServletWebServerApplicationContext spring;
    private IsolatedManagedSchemaMySqlTestDatabase mysqlDatabase;
    private HttpServer model;
    private Process harness;
    private int port;
    private Path workspaceChild;
    private Path harnessLog;

    @AfterEach
    void tearDown() throws Exception {
        try {
            if (harness != null) {
                harness.descendants().forEach(ProcessHandle::destroyForcibly);
                harness.destroy();
                if (!harness.waitFor(5, TimeUnit.SECONDS)) {
                    harness.destroyForcibly();
                    harness.waitFor(5, TimeUnit.SECONDS);
                }
            }
        } finally {
            try {
                if (spring != null) {
                    spring.close();
                }
            } finally {
                if (mysqlDatabase != null) {
                    mysqlDatabase.close();
                }
                if (model != null) {
                    model.stop(0);
                }
            }
        }
    }

    @Test
    @Timeout(240)
    void realHostedHarnessExecutesToolApprovalsWithInGraceResumeAndNewConnectionTakeover() throws Exception {
        boot();

        // Turn 1: create Session via ACP, trigger write_file approval, drop SSE and resume with Last-Event-ID.
        String connection1 = initialize();
        String sessionId;
        try (BufferedReader control = stream(connection1, null, null)) {
            post(connection1, null, """
                    {"jsonrpc":"2.0","id":2,"method":"session/new",
                     "params":{"cwd":"/workspaces/%s/child","mcpServers":[]}}
                    """.formatted(WORKSPACE_ID), 202);
            SseFrame created = nextEvent(control);
            assertThat(created.payload().path("id").asInt()).isEqualTo(2);
            sessionId = created.payload().at("/result/sessionId").asText();
            assertThat(sessionId).isNotBlank();

            String approvalRpcId;
            String lastEventId;
            try (BufferedReader sessionStream = stream(connection1, sessionId, null)) {
                post(connection1, sessionId, """
                        {"jsonrpc":"2.0","id":3,"method":"session/prompt",
                         "params":{"sessionId":"%s","prompt":[{"type":"text","text":"ACP_TURN_ONE"}]}}
                        """.formatted(sessionId), 202);
                SseFrame approval = awaitPermission(sessionStream);
                approvalRpcId = approval.payload().path("id").asText();
                lastEventId = approval.id();
                assertThat(lastEventId).isNotBlank();
                assertThat(workspaceChild.resolve("acp-turn-1.txt")).doesNotExist();
                // Drop the Session SSE while the real Hosted Harness Turn is parked on approval.
            }

            // Reconnect in place with Last-Event-ID, approve the tool, finish Turn 1, then start Turn 2 on the same stream.
            try (BufferedReader resumed = stream(connection1, sessionId, lastEventId)) {
                post(connection1, sessionId, """
                        {"jsonrpc":"2.0","id":"%s","result":{"outcome":{"outcome":"selected","optionId":"allow"}}}
                        """.formatted(approvalRpcId), 202);
                StringBuilder turn1Text = new StringBuilder();
                JsonNode terminal = awaitPromptResult(resumed, 3, turn1Text);
                assertThat(terminal.at("/result/stopReason").asText()).isEqualTo("end_turn");
                assertThat(turn1Text.toString()).contains("ACP_TURN_ONE_DONE");
                assertThat(Files.readString(workspaceChild.resolve("acp-turn-1.txt"))).isEqualTo("turn-1-body");

                // Turn 2: trigger a second tool approval, then abandon connection1 completely (DELETE /acp).
                post(connection1, sessionId, """
                        {"jsonrpc":"2.0","id":4,"method":"session/prompt",
                         "params":{"sessionId":"%s","prompt":[{"type":"text","text":"ACP_TURN_TWO"}]}}
                        """.formatted(sessionId), 202);
                SseFrame approval = awaitPermission(resumed);
                assertThat(approval.payload().path("method").asText()).isEqualTo("session/request_permission");
                assertThat(workspaceChild.resolve("acp-turn-2.txt")).doesNotExist();
            }
        } finally {
            close(connection1);
        }

        // Open a brand-new ACP connection, load the Session, and take over the active Turn & pending approval.
        String connection2 = initialize();
        try (BufferedReader control = stream(connection2, null, null)) {
            post(connection2, null, """
                    {"jsonrpc":"2.0","id":10,"method":"session/load",
                     "params":{"sessionId":"%s","cwd":"/workspaces/%s/child","mcpServers":[]}}
                    """.formatted(sessionId, WORKSPACE_ID), 202);
            StringBuilder replayed = new StringBuilder();
            JsonNode loadReply = awaitLoadResult(control, 10, replayed);
            assertThat(loadReply.has("error")).as("session/load reply: %s", loadReply).isFalse();
            assertThat(replayed.toString()).contains("ACP_TURN_ONE").contains("ACP_TURN_ONE_DONE");
            assertThat(loadReply.at("/result/_meta/qwen/activeTurn").asBoolean()).isTrue();

            try (BufferedReader adopted = stream(connection2, sessionId, null)) {
                SseFrame approval = awaitPermission(adopted);
                String approvalRpcId = approval.payload().path("id").asText();
                post(connection2, sessionId, """
                        {"jsonrpc":"2.0","id":"%s","result":{"outcome":{"outcome":"selected","optionId":"allow"}}}
                        """.formatted(approvalRpcId), 202);
                StringBuilder turn2Text = new StringBuilder();
                JsonNode settled = awaitAdoptedSettlement(adopted, turn2Text);
                assertThat(settled.at("/params/update/_meta/qwen/adoptedTurnSettled/status").asText())
                        .isEqualTo("completed");
                assertThat(turn2Text.toString()).contains("ACP_TURN_TWO_DONE");
            }
        } finally {
            close(connection2);
        }

        assertThat(Files.readString(workspaceChild.resolve("acp-turn-2.txt"))).isEqualTo("turn-2-body");
        assertThat(modelFailure.get()).isNull();
        assertThat(modelRequests).hasSize(4);
    }

    private void boot() throws Exception {
        Path cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath().normalize();
        assertThat(cli).as("Build and bundle dist/cli.js first").isRegularFile();
        String node = System.getProperty("node.executable", System.getProperty("qwen.node", "node"));
        temporary = temporary.toRealPath();
        Path decoy = Files.createDirectory(temporary.resolve("harness-decoy"));
        Path brokerDirectory = Files.createDirectory(temporary.resolve("broker"));
        Path workspaceRoot = Files.createDirectory(temporary.resolve("workspace"));
        workspaceChild = Files.createDirectory(workspaceRoot.resolve("child"));
        Files.setLastModifiedTime(workspaceRoot, FileTime.fromMillis(1));

        int harnessPort;
        try (var springSocket = new ServerSocket(reservePort(), 1, InetAddress.getByName("127.0.0.1"));
                var harnessSocket = new ServerSocket(reservePort(), 1, InetAddress.getByName("127.0.0.1"))) {
            port = springSocket.getLocalPort();
            harnessPort = harnessSocket.getLocalPort();
        }
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        model.createContext("/v1/chat/completions", this::respondToModel);
        model.start();

        boolean mysql = System.getProperty("mysql.url") != null;
        String databaseUrl;
        if (mysql) {
            mysqlDatabase = new IsolatedManagedSchemaMySqlTestDatabase();
            databaseUrl = mysqlDatabase.url();
        } else {
            databaseUrl = "jdbc:h2:mem:" + tenant + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE";
        }
        boolean verifiedRecovery = List.of("Linux", "Mac OS X").contains(System.getProperty("os.name"));
        List<String> args = new ArrayList<>(List.of(
                "--server.address=127.0.0.1",
                "--server.port=" + port,
                "--spring.datasource.url=" + databaseUrl,
                "--spring.datasource.driver-class-name=" + (mysql ? "com.mysql.cj.jdbc.Driver" : "org.h2.Driver"),
                "--spring.datasource.username=" + System.getProperty("mysql.user", "sa"),
                "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:" + port,
                "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.workspace-files-enabled=true",
                "--qwen.managed-agent.harness.approval-mode=default",
                "--qwen.managed-agent.harness.base-url=http://127.0.0.1:" + harnessPort,
                "--qwen.managed-agent.harness.token=" + TOKEN,
                "--qwen.managed-agent.harness.capability-digest=" + DIGEST,
                "--qwen.managed-agent.events.poll-interval=25ms",
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=" + TOKEN,
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.durable-local-process=false",
                "--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled=" + verifiedRecovery,
                "--qwen.managed-agent.runtime-broker.workspace-cwd=" + decoy,
                "--qwen.managed-agent.runtime-broker.state-directory=" + brokerDirectory,
                "--qwen.managed-agent.runtime-broker.credential-key-id=acp-fixture",
                "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                "--qwen.managed-agent.runtime-broker.worker-entry=" + cli,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=" + tenant,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage-0",
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root=" + workspaceRoot));
        spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .initializers(context -> context.getBeanFactory().registerSingleton("acpAuthentication", authentication()))
                .run(args.toArray(String[]::new));
        JdbcTemplate jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
        if (verifiedRecovery) {
            var guard = spring.getBean(com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard.class);
            WorkspaceTestStorage.prepareNativeRoot(workspaceRoot);
            guard.register(tenant, "storage-0", UUID.randomUUID().toString());
        } else {
            WorkspaceTestStorage.register(jdbc, tenant, "storage-0");
        }
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, ?, 1, 'storage-0',"
                        + " 'ACP Workspace', ?, ?, 'ACTIVE')",
                tenant, WORKSPACE_ID, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OPERATOR')",
                tenant, WORKSPACE_ID, ACTOR.getBytes(StandardCharsets.UTF_8));
        startHarness(node, cli, decoy, harnessPort);
    }

    private FilterRegistrationBean<Filter> authentication() {
        FilterRegistrationBean<Filter> filter = new FilterRegistrationBean<>((request, response, chain) ->
                chain.doFilter(new HttpServletRequestWrapper((HttpServletRequest) request) {
                    @Override
                    public Principal getUserPrincipal() {
                        String actor = getHeader("X-Acp-Fixture-Actor");
                        return actor == null ? null : new AuthenticatedTenantActor() {
                            @Override
                            public String tenantId() {
                                return tenant;
                            }

                            @Override
                            public String actorId() {
                                return actor;
                            }

                            @Override
                            public String getName() {
                                return actor;
                            }
                        };
                    }
                }, response));
        filter.setOrder(Ordered.HIGHEST_PRECEDENCE);
        filter.setAsyncSupported(true);
        filter.addUrlPatterns("/acp", "/v1/agents/*", "/api/agent/web-shell/v1/*");
        return filter;
    }

    private void startHarness(String node, Path cli, Path decoy, int harnessPort) throws Exception {
        Path home = Files.createDirectories(temporary.resolve("home"));
        Path config = Files.createDirectories(home.resolve(".qwen"));
        String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() + "/v1";
        Map<String, Object> settings = Map.of(
                "security", Map.of("auth", Map.of("selectedType", "openai")),
                "model", Map.of("name", "acp-fixture"),
                "telemetry", Map.of("enabled", false),
                "modelProviders", Map.of("openai", List.of(Map.of(
                        "id", "acp-fixture", "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl))));
        Files.writeString(config.resolve("settings.json"), json.writeValueAsString(settings));
        harnessLog = temporary.resolve("harness.log");
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(),
                "serve", "--profile", "hosted-harness", "--http-bridge", "--hostname", "127.0.0.1", "--port",
                Integer.toString(harnessPort), "--require-auth", "--no-web", "--workspace", decoy.toString(),
                "--managed-runtime-broker-url", "http://127.0.0.1:" + port,
                "--managed-runtime-broker-token", TOKEN)
                .directory(decoy.toFile()).redirectErrorStream(true)
                .redirectOutput(ProcessBuilder.Redirect.appendTo(harnessLog.toFile()));
        Map<String, String> environment = builder.environment();
        environment.clear();
        for (String name : List.of("PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT")) {
            if (System.getenv(name) != null) {
                environment.put(name, System.getenv(name));
            }
        }
        environment.putAll(Map.of(
                "HOME", home.toString(),
                "USERPROFILE", home.toString(),
                "QWEN_HOME", config.toString(),
                "QWEN_RUNTIME_DIR", temporary.resolve("runtime").toString(),
                "OPENAI_API_KEY", "fake-local-key",
                "OPENAI_BASE_URL", modelUrl,
                "QWEN_SERVER_TOKEN", TOKEN,
                "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", DIGEST,
                "QWEN_CODE_MODELS_DEV_REFRESH", "off"));
        environment.put("TMPDIR", temporary.toString());
        environment.put("TMP", temporary.toString());
        environment.put("TEMP", temporary.toString());
        for (String name : List.of("QWEN_CODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_DEFAULTS_PATH",
                "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
            environment.put(name, temporary.resolve(name + ".json").toString());
        }
        harness = builder.start();
        await().atMost(Duration.ofSeconds(30)).ignoreExceptions().untilAsserted(() -> {
            if (!harness.isAlive()) {
                throw new AssertionError("Hosted Harness exited: " + Files.readString(harnessLog));
            }
            assertThat(http.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + harnessPort + "/capabilities"))
                    .timeout(Duration.ofSeconds(2)).header("Authorization", "Bearer " + TOKEN).build(),
                    HttpResponse.BodyHandlers.discarding()).statusCode()).isEqualTo(200);
        });
    }

    private void respondToModel(HttpExchange exchange) throws IOException {
        try {
            JsonNode body = json.readTree(exchange.getRequestBody());
            modelRequests.add(body);
            String marker = "";
            int toolResults = 0;
            for (JsonNode message : body.path("messages")) {
                String role = message.path("role").asText();
                String content = message.path("content").toString();
                if ("user".equals(role) && content.contains("ACP_TURN_")) {
                    marker = content.contains("ACP_TURN_TWO") ? "ACP_TURN_TWO" : "ACP_TURN_ONE";
                    toolResults = 0;
                } else if ("tool".equals(role)) {
                    toolResults++;
                }
            }
            boolean turnTwo = "ACP_TURN_TWO".equals(marker);
            var chunk = json.createObjectNode().put("id", "acp-model").put("object", "chat.completion.chunk")
                    .put("created", 0).put("model", "acp-fixture");
            var choice = chunk.putArray("choices").addObject().put("index", 0);
            var delta = choice.putObject("delta").put("role", "assistant");
            boolean callTool = toolResults == 0;
            if (callTool) {
                Map<String, Object> args = turnTwo
                        ? Map.of("file_path", "acp-turn-2.txt", "content", "turn-2-body")
                        : Map.of("file_path", "acp-turn-1.txt", "content", "turn-1-body");
                delta.putArray("tool_calls").addObject().put("index", 0)
                        .put("id", turnTwo ? "acp-call-2" : "acp-call-1")
                        .put("type", "function").putObject("function").put("name", "write_file")
                        .put("arguments", json.writeValueAsString(args));
            } else {
                delta.put("content", turnTwo ? "ACP_TURN_TWO_DONE" : "ACP_TURN_ONE_DONE");
            }
            choice.putNull("finish_reason");
            String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", callTool ? "tool_calls" : "stop");
            byte[] response = (first + "data: " + json.writeValueAsString(chunk) + "\n\ndata: [DONE]\n\n")
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
        } finally {
            exchange.close();
        }
    }

    private HttpRequest.Builder request(String connection, String session, String lastEventId) {
        var builder = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/acp"))
                .timeout(Duration.ofSeconds(30))
                .header("X-Qwen-Tenant-Id", tenant)
                .header("X-Acp-Fixture-Actor", ACTOR);
        if (connection != null) {
            builder.header("Acp-Connection-Id", connection);
        }
        if (session != null) {
            builder.header("Acp-Session-Id", session);
        }
        if (lastEventId != null) {
            builder.header("Last-Event-ID", lastEventId);
        }
        return builder;
    }

    private HttpResponse<String> post(String connection, String session, String body, int expected) throws Exception {
        var response = http.send(request(connection, session, null)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body)).build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as(response.body()).isEqualTo(expected);
        return response;
    }

    private String initialize() throws Exception {
        var response = post(null, null, """
                {"jsonrpc":"2.0","id":1,"method":"initialize",
                 "params":{"protocolVersion":1,"clientCapabilities":{"session":{"notices":{}}}}}
                """, 200);
        assertThat(json.readTree(response.body()).at("/result/protocolVersion").asInt()).isEqualTo(1);
        return response.headers().firstValue("Acp-Connection-Id").orElseThrow();
    }

    private BufferedReader stream(String connection, String session, String lastEventId) throws Exception {
        var response = http.send(request(connection, session, lastEventId)
                .header("Accept", "text/event-stream").GET().build(),
                HttpResponse.BodyHandlers.ofInputStream());
        if (response.statusCode() != 200) {
            response.body().close();
        }
        assertThat(response.statusCode()).isEqualTo(200);
        return new BufferedReader(new InputStreamReader(response.body(), StandardCharsets.UTF_8));
    }

    private void close(String connection) throws Exception {
        var response = http.send(request(connection, null, null).DELETE().build(),
                HttpResponse.BodyHandlers.discarding());
        assertThat(response.statusCode()).isIn(202, 404);
    }

    private SseFrame awaitPermission(BufferedReader stream) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(60);
        List<JsonNode> seen = new ArrayList<>();
        while (System.nanoTime() < deadline) {
            SseFrame frame = nextEvent(stream);
            seen.add(frame.payload());
            if ("session/request_permission".equals(frame.payload().path("method").asText())) {
                return frame;
            }
            if (!frame.payload().has("method")) {
                throw new AssertionError("Turn ended before session/request_permission: frames=" + seen
                        + ", modelRequests=" + modelRequests.size()
                        + ", modelFailure=" + modelFailure.get()
                        + ", harnessLog=" + harnessLogTail());
            }
        }
        throw new AssertionError("Timed out waiting for session/request_permission: frames=" + seen
                + ", modelRequests=" + modelRequests.size()
                + ", harnessLog=" + harnessLogTail());
    }

    private String harnessLogTail() throws IOException {
        if (harnessLog == null || !Files.exists(harnessLog)) {
            return "<none>";
        }
        String text = Files.readString(harnessLog);
        return text.length() > 4000 ? text.substring(text.length() - 4000) : text;
    }

    private JsonNode awaitPromptResult(BufferedReader stream, int expectedId, StringBuilder text) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(60);
        while (System.nanoTime() < deadline) {
            JsonNode frame = nextEvent(stream).payload();
            if ("agent_message_chunk".equals(frame.at("/params/update/sessionUpdate").asText())) {
                text.append(frame.at("/params/update/content/text").asText());
            } else if (!frame.has("method") && frame.path("id").asInt() == expectedId) {
                return frame;
            }
        }
        throw new AssertionError("Timed out waiting for prompt result id=" + expectedId);
    }

    private JsonNode awaitLoadResult(BufferedReader stream, int expectedId, StringBuilder text) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(30);
        while (System.nanoTime() < deadline) {
            JsonNode frame = nextEvent(stream).payload();
            String kind = frame.at("/params/update/sessionUpdate").asText();
            if ("user_message_chunk".equals(kind) || "agent_message_chunk".equals(kind)) {
                text.append(frame.at("/params/update/content/text").asText());
            } else if (!frame.has("method") && frame.path("id").asInt() == expectedId) {
                return frame;
            }
        }
        throw new AssertionError("Timed out waiting for session/load result id=" + expectedId);
    }

    private JsonNode awaitAdoptedSettlement(BufferedReader stream, StringBuilder text) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(60);
        while (System.nanoTime() < deadline) {
            JsonNode frame = nextEvent(stream).payload();
            String kind = frame.at("/params/update/sessionUpdate").asText();
            if ("agent_message_chunk".equals(kind)) {
                text.append(frame.at("/params/update/content/text").asText());
            } else if ("notice".equals(kind)
                    && frame.at("/params/update/_meta/qwen/adoptedTurnSettled").isObject()) {
                return frame;
            }
        }
        throw new AssertionError("Timed out waiting for adopted Turn settlement notice");
    }

    private SseFrame nextEvent(BufferedReader stream) throws Exception {
        try (var reader = Executors.newVirtualThreadPerTaskExecutor()) {
            var future = reader.submit(() -> {
                String line;
                String id = null;
                while ((line = stream.readLine()) != null) {
                    if (line.startsWith("id: ")) {
                        id = line.substring(4);
                    } else if (line.startsWith("data: ")) {
                        return new SseFrame(id, json.readTree(line.substring(6)));
                    }
                }
                throw new IOException("ACP stream ended before the next frame.");
            });
            try {
                return future.get(45, TimeUnit.SECONDS);
            } finally {
                future.cancel(true);
            }
        }
    }

    private record SseFrame(String id, JsonNode payload) {
    }
}
