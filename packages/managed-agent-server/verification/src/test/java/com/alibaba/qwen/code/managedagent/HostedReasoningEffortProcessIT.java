package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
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

import java.io.IOException;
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
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

/**
 * End-to-end verification of per-session reasoning effort across the real
 * Spring Boot Managed Agent Server and packaged Hosted Harness ({@code dist/cli.js}),
 * capturing actual HTTP requests sent to a local test model endpoint.
 */
class HostedReasoningEffortProcessIT {
    private static final String TOKEN = "hosted-effort-fixture";
    private static final String DIGEST = "sha256:" + "d".repeat(64);
    private static final String ACTOR = "effort-actor";
    private static final String WORKSPACE_ID = "effort-ws-0";
    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newHttpClient();
    private final String tenant = UUID.randomUUID().toString();
    private final List<JsonNode> modelRequests = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    @TempDir private Path temporary;
    private ServletWebServerApplicationContext spring;
    private HttpServer model;
    private Process harness;
    private int port;
    private Path harnessLog;
    private Path decoy;
    private Path cli;
    private String node;
    private String modelUrl;

    @AfterEach
    void tearDown() throws Exception {
        try {
            stopHarness();
        } finally {
            try {
                if (spring != null) {
                    spring.close();
                }
            } finally {
                if (model != null) {
                    model.stop(0);
                }
            }
        }
    }

    @Test
    @Timeout(150)
    void explicitModelConfigAndCatalogReasoningEffortRoundTripAndSurviveHarnessRestart() throws Exception {
        boot();

        // 1. Explicit model_config: two effort levels + omitted effort on the same gpt-5.4 model, no secret readback.
        String secretLow = "synthetic-effort-secret-low";
        String explicitLowSession = createExplicitSession("explicit-low", "low", secretLow);
        String explicitLowTurn = submitTurn(explicitLowSession, "explicit-low-t1", "EXPLICIT_LOW_MARKER");
        awaitTurnCompleted(explicitLowSession, explicitLowTurn);

        String explicitHighSession = createExplicitSession("explicit-high", "high", "synthetic-effort-secret-high");
        String explicitHighTurn = submitTurn(explicitHighSession, "explicit-high-t1", "EXPLICIT_HIGH_MARKER");
        awaitTurnCompleted(explicitHighSession, explicitHighTurn);

        String explicitOmitSession = createExplicitSession("explicit-omit", null, "synthetic-effort-secret-omit");
        String explicitOmitTurn = submitTurn(explicitOmitSession, "explicit-omit-t1", "EXPLICIT_OMIT_MARKER");
        awaitTurnCompleted(explicitOmitSession, explicitOmitTurn);

        JsonNode publicRead = request("GET", "/v1/agents/sessions/" + explicitLowSession, null, null, 200);
        assertThat(publicRead.toString()).doesNotContain(secretLow, modelUrl);

        assertThat(requestForMarker("EXPLICIT_LOW_MARKER").path("reasoning_effort").asText()).isEqualTo("low");
        assertThat(requestForMarker("EXPLICIT_HIGH_MARKER").path("reasoning_effort").asText()).isEqualTo("high");
        assertThat(requestForMarker("EXPLICIT_OMIT_MARKER").has("reasoning_effort")).isFalse();

        // 2. Catalog-backed Session: initial effort, same-model change, resume across Harness restart, and model switch.
        JsonNode options = request("POST", "/api/agent/web-shell/v1/session-options/query",
                Map.of("agentId", "qwen-code"), null, 200);
        assertThat(options.path("reasoningEffortSupported").asBoolean()).isTrue();

        JsonNode catalogCreated = request("POST", "/api/agent/web-shell/v1/sessions/create", Map.of(
                "agentId", "qwen-code",
                "workspace", Map.of("workspaceId", WORKSPACE_ID, "cwdRelative", "child"),
                "modelId", "gpt-5.4",
                "reasoningEffort", "low",
                "idempotencyKey", "catalog-create"), null, 202);
        String catalogSession = catalogCreated.path("sessionId").asText();

        JsonNode queried = request("POST", "/api/agent/web-shell/v1/session-models/query",
                Map.of("sessionId", catalogSession), null, 200);
        assertThat(queried.path("reasoningEffortSupported").asBoolean()).isTrue();
        assertThat(queried.at("/modelSelection/modelId").asText()).isEqualTo("gpt-5.4");
        assertThat(queried.at("/modelSelection/revision").asLong()).isEqualTo(1L);
        assertThat(queried.at("/modelSelection/reasoningEffort").asText()).isEqualTo("low");

        String catalogTurn1 = submitTurn(catalogSession, "catalog-t1", "CATALOG_LOW_MARKER");
        awaitTurnCompleted(catalogSession, catalogTurn1);
        assertThat(requestForMarker("CATALOG_LOW_MARKER").path("reasoning_effort").asText()).isEqualTo("low");

        // Change effort on the same model (gpt-5.4: low -> xhigh).
        JsonNode changed = request("POST", "/api/agent/web-shell/v1/session-models/change", Map.of(
                "sessionId", catalogSession,
                "modelId", "gpt-5.4",
                "expectedRevision", 1,
                "reasoningEffort", "xhigh",
                "idempotencyKey", "catalog-raise"), null, 200);
        assertThat(changed.at("/modelSelection/revision").asLong()).isEqualTo(2L);
        assertThat(changed.at("/modelSelection/reasoningEffort").asText()).isEqualTo("xhigh");

        String catalogTurn2 = submitTurn(catalogSession, "catalog-t2", "CATALOG_XHIGH_MARKER");
        awaitTurnCompleted(catalogSession, catalogTurn2);
        assertThat(requestForMarker("CATALOG_XHIGH_MARKER").path("reasoning_effort").asText()).isEqualTo("xhigh");

        // Restart the Hosted Harness process and verify resumed Session preserves xhigh.
        stopHarness();
        startHarness("hosted-effort-harness-restarted");

        String catalogTurn3 = submitTurn(catalogSession, "catalog-t3", "CATALOG_RESUMED_MARKER");
        awaitTurnCompleted(catalogSession, catalogTurn3);
        assertThat(requestForMarker("CATALOG_RESUMED_MARKER").path("reasoning_effort").asText()).isEqualTo("xhigh");

        // Switch to qwen3.5-plus without reasoningEffort and verify effort is cleared on the wire.
        JsonNode switched = request("POST", "/api/agent/web-shell/v1/session-models/change", Map.of(
                "sessionId", catalogSession,
                "modelId", "qwen3.5-plus",
                "expectedRevision", 2,
                "idempotencyKey", "catalog-switch"), null, 200);
        assertThat(switched.at("/modelSelection/revision").asLong()).isEqualTo(3L);
        assertThat(switched.at("/modelSelection/reasoningEffort").isMissingNode()).isTrue();

        String catalogTurn4 = submitTurn(catalogSession, "catalog-t4", "CATALOG_SWITCHED_MARKER");
        awaitTurnCompleted(catalogSession, catalogTurn4);
        assertThat(requestForMarker("CATALOG_SWITCHED_MARKER").has("reasoning_effort")).isFalse();
        assertThat(modelFailure.get()).isNull();
    }

    private String createExplicitSession(String key, String effort, String apiKey) throws Exception {
        Map<String, Object> modelConfig = effort == null
                ? Map.of("protocol", "openai", "model", "gpt-5.4", "base_url", modelUrl, "api_key", apiKey)
                : Map.of("protocol", "openai", "model", "gpt-5.4", "base_url", modelUrl, "api_key", apiKey,
                        "generation_config", Map.of("reasoning_effort", effort));
        return request("POST", "/v1/agents/sessions", Map.of(
                "agent_id", "qwen-code",
                "input", List.of(),
                "workspace", Map.of("workspace_id", WORKSPACE_ID, "cwd_relative", "child"),
                "model_config", modelConfig), key, 202).path("id").asText();
    }

    private String submitTurn(String sessionId, String key, String marker) throws Exception {
        return request("POST", "/v1/agents/sessions/" + sessionId + "/events", Map.of(
                "type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", marker))), key, 202)
                .path("turn_id").asText();
    }

    private void awaitTurnCompleted(String sessionId, String turnId) {
        JdbcTemplate jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
        await().atMost(Duration.ofSeconds(60)).failFast(() -> "FAILED".equals(turnStatus(jdbc, sessionId, turnId)))
                .untilAsserted(() -> {
                    assertThat(modelFailure.get()).isNull();
                    assertThat(turnStatus(jdbc, sessionId, turnId)).isEqualTo("COMPLETED");
                });
    }

    private String turnStatus(JdbcTemplate jdbc, String sessionId, String turnId) {
        return jdbc.queryForObject(
                "SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                String.class, tenant, sessionId, turnId);
    }

    private JsonNode requestForMarker(String marker) {
        return modelRequests.stream()
                .filter(body -> body.path("messages").toString().contains(marker))
                .reduce((first, second) -> second)
                .orElseThrow(() -> new AssertionError("No model request captured for marker " + marker));
    }

    private void boot() throws Exception {
        cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath().normalize();
        assertThat(cli).as("Build and bundle dist/cli.js first").isRegularFile();
        node = resolveNode(System.getProperty("node.executable", System.getProperty("qwen.node", "node")));
        temporary = temporary.toRealPath();
        decoy = Files.createDirectory(temporary.resolve("harness-decoy"));
        Path brokerDirectory = Files.createDirectory(temporary.resolve("broker"));
        Path workspaceRoot = Files.createDirectory(temporary.resolve("workspace"));
        Files.createDirectory(workspaceRoot.resolve("child"));
        Files.setLastModifiedTime(workspaceRoot, FileTime.fromMillis(1));

        try (var springSocket = new ServerSocket(reservePort(), 1, InetAddress.getByName("127.0.0.1"))) {
            port = springSocket.getLocalPort();
        }
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        model.createContext("/v1/chat/completions", this::respondToModel);
        model.start();
        modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() + "/v1";

        String databaseUrl = "jdbc:h2:mem:" + tenant + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE";
        List<String> args = new ArrayList<>(List.of(
                "--server.address=127.0.0.1",
                "--server.port=" + port,
                "--spring.datasource.url=" + databaseUrl,
                "--spring.datasource.driver-class-name=org.h2.Driver",
                "--spring.datasource.username=sa",
                "--spring.datasource.password=",
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.binding-key=" + HostedGateTestSupport.PULL_BINDING_KEY,
                "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:" + port,
                "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.workspace-files-enabled=true",
                "--qwen.managed-agent.harness.approval-mode=default",
                "--qwen.managed-agent.harness.token=" + TOKEN,
                "--qwen.managed-agent.harness.capability-digest=" + DIGEST,
                "--qwen.managed-agent.events.poll-interval=25ms",
                "--qwen.managed-agent.model-config-base-urls[0]=" + modelUrl,
                "--qwen.managed-agent.model-catalog[0].model-id=gpt-5.4",
                "--qwen.managed-agent.model-catalog[0].label=GPT 5.4",
                "--qwen.managed-agent.model-catalog[0].reasoning-efforts[0]=low",
                "--qwen.managed-agent.model-catalog[0].reasoning-efforts[1]=medium",
                "--qwen.managed-agent.model-catalog[0].reasoning-efforts[2]=high",
                "--qwen.managed-agent.model-catalog[0].reasoning-efforts[3]=xhigh",
                "--qwen.managed-agent.model-catalog[1].model-id=qwen3.5-plus",
                "--qwen.managed-agent.model-catalog[1].label=Qwen 3.5 Plus",
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=" + TOKEN,
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.durable-local-process=false",
                "--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled=false",
                "--qwen.managed-agent.runtime-broker.workspace-cwd=" + decoy,
                "--qwen.managed-agent.runtime-broker.state-directory=" + brokerDirectory,
                "--qwen.managed-agent.runtime-broker.credential-key-id=effort-fixture",
                "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                "--qwen.managed-agent.runtime-broker.worker-entry=" + cli,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=" + tenant,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage-0",
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root=" + workspaceRoot));
        spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .initializers(context -> context.getBeanFactory().registerSingleton("effortAuth", authentication()))
                .run(args.toArray(String[]::new));
        JdbcTemplate jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
        WorkspaceTestStorage.register(jdbc, tenant, "storage-0");
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, ?, 1, 'storage-0',"
                        + " 'Effort Workspace', ?, ?, 'ACTIVE')",
                tenant, WORKSPACE_ID, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OPERATOR')",
                tenant, WORKSPACE_ID, ACTOR.getBytes(StandardCharsets.UTF_8));
        startHarness("hosted-effort-harness-1");
    }

    private void startHarness(String instanceId) throws Exception {
        Path home = Files.createDirectories(temporary.resolve("home-" + instanceId));
        Path config = Files.createDirectories(home.resolve(".qwen"));
        Path healthFile = temporary.resolve("runtime-" + instanceId).resolve("hosted-harness-health.json");
        Map<String, Object> settings = Map.of(
                "security", Map.of("auth", Map.of("selectedType", "openai")),
                "model", Map.of("name", "gpt-5.4"),
                "telemetry", Map.of("enabled", false),
                "modelProviders", Map.of("openai", List.of(
                        Map.of("id", "gpt-5.4", "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl),
                        Map.of("id", "qwen3.5-plus", "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl))));
        Files.writeString(config.resolve("settings.json"), json.writeValueAsString(settings));
        harnessLog = temporary.resolve("harness-" + instanceId + ".log");
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(),
                "serve", "--profile", "hosted-harness", "--http-bridge",
                "--require-auth", "--no-web", "--workspace", decoy.toString(),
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
                "QWEN_RUNTIME_DIR", temporary.resolve("runtime-" + instanceId).toString(),
                "QWEN_HOSTED_HARNESS_HEALTH_FILE", healthFile.toString(),
                "OPENAI_API_KEY", "fake-local-key",
                "OPENAI_BASE_URL", modelUrl,
                "QWEN_SERVER_TOKEN", TOKEN,
                "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", DIGEST,
                "QWEN_CODE_MODELS_DEV_REFRESH", "off"));
        environment.put("QWEN_HOSTED_HARNESS_INSTANCE_ID", instanceId);
        environment.put("QWEN_MANAGED_HARNESS_WORK_URL", "http://127.0.0.1:" + port);
        environment.put("TMPDIR", temporary.toString());
        environment.put("TMP", temporary.toString());
        environment.put("TEMP", temporary.toString());
        for (String name : List.of("QWEN_CODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_DEFAULTS_PATH",
                "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
            environment.put(name, temporary.resolve(name + ".json").toString());
        }
        harness = builder.start();
        HostedGateTestSupport.awaitHarnessHealth(harness, healthFile, harnessLog);
        HostedGateTestSupport.awaitHarnessContract(spring);
    }

    private void stopHarness() throws Exception {
        if (harness != null) {
            harness.descendants().forEach(ProcessHandle::destroyForcibly);
            harness.destroy();
            if (!harness.waitFor(5, TimeUnit.SECONDS)) {
                harness.destroyForcibly();
                harness.waitFor(5, TimeUnit.SECONDS);
            }
            harness = null;
        }
    }

    private void respondToModel(HttpExchange exchange) throws IOException {
        try {
            JsonNode body = json.readTree(exchange.getRequestBody());
            modelRequests.add(body);
            var chunk = json.createObjectNode().put("id", "effort-model").put("object", "chat.completion.chunk")
                    .put("created", 0).put("model", body.path("model").asText("gpt-5.4"));
            var choice = chunk.putArray("choices").addObject().put("index", 0);
            choice.putObject("delta").put("role", "assistant").put("content", "OK");
            choice.putNull("finish_reason");
            String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", "stop");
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

    private JsonNode request(String method, String path, Object body, String idempotencyKey, int expected)
            throws Exception {
        var builder = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
                .timeout(Duration.ofSeconds(30))
                .header("X-Qwen-Tenant-Id", tenant)
                .header("X-Effort-Actor", ACTOR);
        if (idempotencyKey != null) {
            builder.header("Idempotency-Key", idempotencyKey);
        }
        if (body != null) {
            builder.header("Content-Type", "application/json")
                    .method(method, HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)));
        } else {
            builder.method(method, HttpRequest.BodyPublishers.noBody());
        }
        HttpResponse<String> response = http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as("%s %s -> %s", method, path, response.body()).isEqualTo(expected);
        return json.readTree(response.body());
    }

    private static String resolveNode(String configured) {
        if (Path.of(configured).isAbsolute()) {
            return configured;
        }
        String path = System.getenv("PATH");
        if (path != null) {
            for (String dir : path.split(java.io.File.pathSeparator)) {
                Path candidate = Path.of(dir, configured);
                if (Files.isExecutable(candidate)) {
                    return candidate.toAbsolutePath().toString();
                }
            }
        }
        return configured;
    }

    private FilterRegistrationBean<Filter> authentication() {
        FilterRegistrationBean<Filter> filter = new FilterRegistrationBean<>((request, response, chain) ->
                chain.doFilter(new HttpServletRequestWrapper((HttpServletRequest) request) {
                    @Override
                    public Principal getUserPrincipal() {
                        String actor = getHeader("X-Effort-Actor");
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
        filter.addUrlPatterns("/v1/agents/*", "/api/agent/web-shell/v1/*");
        return filter;
    }
}
