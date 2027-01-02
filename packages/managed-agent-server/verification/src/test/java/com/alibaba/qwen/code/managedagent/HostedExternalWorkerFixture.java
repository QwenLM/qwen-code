package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import com.sun.net.httpserver.HttpServer;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.io.CleanupMode;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.util.FileSystemUtils;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileAttribute;
import java.nio.file.attribute.PosixFilePermission;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.quote;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.assertAll;

/**
 * A server, a Harness, a model and a provider around one shared External worker, whose Sessions pin an extension
 * package with MCP and a command Hook. The worker can be killed, restarted in place, and lost with its container.
 */
abstract class HostedExternalWorkerFixture {
    private static final String PROFILE = "hosted-workspace-shell/1";
    static final String TOKEN = "external-restart-fixture-token";
    private static final String CAPABILITY = "sha256:" + "a".repeat(64);
    static final String WORKSPACE = "workspace";
    static final String OTHER = "other";
    private static final String POOL_TOKEN = "shared-worker-pool-token";
    private static final String POOL = "/internal/managed-runtime-pool/v1/";
    private static final FileAttribute<Set<PosixFilePermission>> OWNER_ONLY =
            PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------"));

    final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();
    final String tenant = UUID.randomUUID().toString();
    final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    private final Map<String, byte[]> objects = new ConcurrentHashMap<>();
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;
    private Path cli;
    Path mount;
    private Path evidence;
    private String node;
    int port;
    private int workerPort;
    private int publicationPort;
    private int boots;
    private int workerBoots;
    private int sessions;
    String writerLease = "15s";
    boolean serverObserves;
    boolean workerRefusesBackground;
    Pin extension;
    private HttpServer model;
    private HttpServer provider;
    private ExecutorService executor;
    private ServletWebServerApplicationContext spring;
    JdbcTemplate jdbc;
    Process harness;
    volatile Process worker;
    private volatile Path container;
    final List<String> containers = new CopyOnWriteArrayList<>();
    private final Map<String, Map<String, String>> terminated = new ConcurrentHashMap<>();
    /** One worker process serves both Workspaces, each with its own registration and boot document. */
    boolean shared;
    volatile boolean loseProvisionAnswer;
    final Map<String, Path> mounts = new ConcurrentHashMap<>();
    private final Map<String, Pin> pins = new ConcurrentHashMap<>();
    /** The directory of each binding, oldest first. */
    final Map<String, Path> slots = Collections.synchronizedMap(new LinkedHashMap<>());

    Path ledger() throws IOException {
        try (var files = Files.walk(temporary.resolve("cache/owners"))) {
            return files.filter(file -> file.getFileName().toString().matches("ledger-[0-9a-f-]+\\.json"))
                    .findFirst().orElseThrow();
        }
    }

    void restartServer() {
        spring.close();
        spring = startServer();
        jdbc = spring.getBean(JdbcTemplate.class);
    }

    void awaitApproval(String session) {
        await().atMost(Duration.ofSeconds(30)).untilAsserted(() -> assertThat(requestedActions(session)).hasSize(1));
    }

    private List<String> requestedActions(String session) {
        return jdbc.queryForList("SELECT action_id FROM ma_session_record WHERE tenant_id = ?"
                + " AND session_id = ? AND record_kind = 'ACTION' AND state = 'requested'", String.class, tenant, session);
    }

    String openSession() throws Exception {
        return openSession(WORKSPACE);
    }

    String openSession(String workspace) throws Exception {
        if (!pins.containsKey(workspace)) {
            pins.put(workspace, HostedGateTestSupport.publishExtension(spring, tenant, workspace, packageSource()));
        }
        extension = pins.get(workspace);
        return api("POST", "/v1/agents/sessions", Map.of("agent_id", "qwen-code", "input", List.of(),
                "extensionPins", List.of(extension),
                "workspace", Map.of("workspace_id", workspace, "cwd_relative", ".")),
                "session-" + ++sessions, 202).path("id").asText();
    }

    void close(String session) throws Exception {
        String route = "/v1/agents/sessions/" + session;
        String operation = api("POST", route + "/close", null, "close", 202).path("id").asText();
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(
                api("GET", route + "/operations/" + operation, null, null, 200).path("status").asText()).isEqualTo("completed"));
        assertThat(jdbc.queryForList("SELECT DISTINCT r.session_state FROM ma_runtime_session r JOIN ma_runtime_binding b"
                + " ON b.binding_id = r.binding_id WHERE b.tenant_id = ? AND r.harness_session_id = ?",
                String.class, tenant, session)).containsExactly("RELEASED");
    }

    void boot() throws Exception {
        assertThat(System.getProperty("mysql.url")).as("Requires disposable MySQL 8.4").startsWith("jdbc:mysql:");
        node = System.getProperty("node.executable");
        cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath().normalize();
        assertThat(cli).isRegularFile();
        temporary = temporary.toRealPath();
        mount = temporary.resolve("mount");
        // The default port lies in the ephemeral range, where an outgoing connection can hold it.
        workerPort = reservePort();
        publicationPort = reservePort();
        evidence = temporary.resolve("processes.jsonl");
        Files.createDirectory(temporary.resolve("decoy"));
        executor = Executors.newVirtualThreadPerTaskExecutor();
        model = serve("/v1/chat/completions", this::modelReply);
        provider = serve("/", this::providerReply);
        spring = (ServletWebServerApplicationContext) HostedGateTestSupport.bootWithFreshPorts(
                () -> port = reservePort(), this::startServer);
        jdbc = spring.getBean(JdbcTemplate.class);
        register(WORKSPACE, tenant, mount);
        if (shared) {
            register(OTHER, tenant + ".other", temporary.resolve("other-mount"));
        }
        startHarness();
    }

    private void register(String workspace, String physicalKey, Path root) throws Exception {
        mounts.put(workspace, root);
        operator("storage:register-external", Map.of("idempotencyKey", "register-" + workspace,
                "identity", Map.of("providerId", "external", "physicalKey", physicalKey, "registrationRevision", 1),
                "alias", Map.of("tenantWorkspaceId", workspace, "aliasPath", root.toString(), "mountRoot", root.toString(),
                        "isolationClass", "workspace")));
        operator("workspace:materialize-external", Map.of("idempotencyKey", "materialize-" + workspace,
                "registeredAliasId", workspace, "displayName", "External", "ownerActorId", "actor"));
    }

    private ServletWebServerApplicationContext startServer() {
        List<String> arguments = new ArrayList<>(List.of("--server.address=127.0.0.1", "--server.port=" + port,
                "--spring.datasource.url=" + System.getProperty("mysql.url"),
                "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                "--spring.datasource.username=" + System.getProperty("mysql.user"),
                "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                "--qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id",
                "--qwen.managed-agent.definition-tool-profiles=" + PROFILE,
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:" + port,
                "--qwen.managed-agent.session-store.binding-key=" + HostedGateTestSupport.PULL_BINDING_KEY,
                "--qwen.managed-agent.session-store.workspace-id=unused",
                "--qwen.managed-agent.session-store.writer-lease-duration=" + writerLease,
                "--qwen.managed-agent.runtime-observation.enabled=" + serverObserves,
                "--qwen.managed-agent.dispatch.lease-duration=10s",
                "--qwen.managed-agent.dispatch.lease-renew-interval=3s",
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.workspace-files-enabled=true",
                "--qwen.managed-agent.harness.workspace-shell-enabled=true",
                "--qwen.managed-agent.harness.approval-mode=default",
                "--qwen.managed-agent.harness.token=" + TOKEN,
                "--qwen.managed-agent.harness.capability-digest=" + CAPABILITY,
                "--qwen.managed-agent.extensions.enabled=true",
                "--qwen.managed-agent.extensions.self-service-enabled=true",
                "--qwen.managed-agent.extensions.allowed-actors[0]=actor",
                "--qwen.managed-agent.extensions.artifact-directory=" + temporary.resolve("artifacts"),
                "--qwen.managed-agent.managed-extensions.enabled=true",
                "--qwen.managed-agent.managed-extensions.mode=developer-process-group",
                "--qwen.managed-agent.managed-extensions.cache-directory=" + temporary.resolve("cache"),
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=" + TOKEN,
                "--qwen.managed-agent.runtime-broker.provisioner=external-workspace",
                "--qwen.managed-agent.runtime-broker.isolation-class=session",
                "--qwen.managed-agent.runtime-broker.bound-session-isolation-class=workspace",
                "--qwen.managed-agent.runtime-broker.workspace-id=unused",
                "--qwen.managed-agent.runtime-broker.workspace-cwd=" + temporary.resolve("decoy"),
                "--qwen.managed-agent.runtime-broker.external-provider-url=http://127.0.0.1:"
                        + provider.getAddress().getPort(),
                "--qwen.managed-agent.runtime-broker.external-provider-token=" + TOKEN,
                "--qwen.managed-agent.runtime-broker.external-provider-id=external",
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled=false",
                "--qwen.managed-agent.runtime-broker.credential-key-id=external",
                "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="));
        arguments.addAll(HostedGateTestSupport.toolPublicationArgs(port, "external-restart", 1 << 20));
        return (ServletWebServerApplicationContext) new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .initializers(context -> HostedGateTestSupport.stubPublicationOss(
                        context, objects, "external restart OSS"))
                .run(arguments.toArray(String[]::new));
    }

    private Path packageSource() throws IOException {
        Path source = temporary.resolve("restart-fixture");
        if (Files.exists(source)) {
            return source;
        }
        Files.createDirectory(source);
        try (var program = getClass().getResourceAsStream("/hosted-extension-process.mjs")) {
            Files.copy(program, source.resolve("process.mjs"));
        }
        Files.writeString(Files.createDirectory(source.resolve("workflows")).resolve("audit.js"), "while (true) {}\n");
        Map<String, Object> manifest = Map.of("name", "restart-fixture", "version", "1.0.0",
                "mcpServers", Map.of("fixture", Map.of("command", node,
                        "args", List.of("${extensionPath}/process.mjs", "mcp", evidence.toString(), "1"))),
                "hooks", Map.of("PreToolUse", List.of(Map.of("hooks", List.of(Map.of("type", "command", "command",
                        quote(node) + " \"${CLAUDE_PLUGIN_ROOT}/process.mjs\" hook " + quote(evidence.toString()) + " 1"))))));
        json.writeValue(source.resolve("qwen-extension.json").toFile(), manifest);
        return source;
    }

    private void providerReply(HttpExchange exchange) throws IOException {
        try (exchange) {
            JsonNode request = json.readTree(exchange.getRequestBody());
            String path = exchange.getRequestURI().getPath();
            Map<String, Object> response = new LinkedHashMap<>(Map.of("protocolVersion", 1));
            String id = request.path("provisionRequestId").asText();
            if (path.endsWith("provision")) {
                if (shared) {
                    provisionSlot(id, request.path("boot"));
                } else if (!containers.contains(id)) {
                    newContainer(id);
                    writeBoot(container, request.path("boot"));
                    startWorker();
                }
                if (loseProvisionAnswer) {
                    loseProvisionAnswer = false;
                    throw new IOException("The answer is lost");
                }
                response.put("handle", json.convertValue(request.path("handle"), Map.class));
            } else if (terminated.containsKey(id)) {
                response.put("state", "GONE");
                response.put("termination", terminated.get(id));
            } else if (worker != null && worker.isAlive()) {
                JsonNode storage = json.readTree((shared ? slots.get(id) : container).resolve("boot.json").toFile()).path("storage");
                response.put("state", "RUNNING");
                response.put("endpoint", "http://127.0.0.1:" + workerPort);
                response.put("storage", Map.of("continuity", "confirms", "mountRoot", storage.path("mountRoot").asText(),
                        "storageRef", DigestUtils.sha256Hex("{\"physicalKey\":\"" + storage.path("physicalKey").asText()
                                + "\",\"providerId\":\"external\",\"registrationRevision\":1}")));
            } else {
                response.put("state", "STARTING");
            }
            byte[] bytes = json.writeValueAsBytes(response);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, bytes.length);
            exchange.getResponseBody().write(bytes);
        }
    }

    private void newContainer(String id) throws IOException {
        containers.add(id);
        // The packages of an earlier container are gone with it.
        Path cache = temporary.resolve("cache");
        FileSystemUtils.deleteRecursively(cache);
        Files.createDirectory(cache, OWNER_ONLY);
        container = Files.createDirectory(temporary.resolve("container-" + containers.size()), OWNER_ONLY);
    }

    private void writeBoot(Path directory, JsonNode boot) throws IOException {
        ownerOnly(directory.resolve("boot.json"), boot);
        var registration = ((ObjectNode) boot.path("storage").deepCopy()).put("providerId", "external");
        registration.remove("kind");
        ownerOnly(directory.resolve("registration.json"), registration);
    }

    private synchronized void provisionSlot(String id, JsonNode boot) throws IOException {
        if (worker == null) {
            newContainer(id);
            ownerOnly(container.resolve("boot.json"), json.valueToTree(Map.of("type", "pool-boot", "version", 1,
                    "token", POOL_TOKEN, "physicalWorkerId", "shared", "physicalWorkerIncarnation", "shared",
                    "tenantId", boot.path("tenantId").asText())));
            startWorker();
        }
        if (!slots.containsKey(id)) {
            Path directory = Files.createDirectory(container.resolve("contexts/slot-" + (slots.size() + 1)), OWNER_ONLY);
            writeBoot(directory, boot);
            slots.put(id, directory);
        }
        assertThat(registerSlot(slots.get(id).getFileName().toString())).isEqualTo(200);
    }

    int registerSlot(String context) throws IOException {
        return post(POOL + "contexts/register", POOL_TOKEN, null, Map.of("protocolVersion", 1, "context", context)).statusCode();
    }

    /** How many bindings the worker serves. */
    int servedSlots() throws IOException {
        return json.readTree(post(POOL + "attest", POOL_TOKEN, null, Map.of("protocolVersion", 1, "physicalWorkerId", "shared",
                "physicalWorkerIncarnation", "shared")).body()).path("contextCount").asInt();
    }

    /** The boot document of the newest slot of a Workspace. */
    JsonNode slot(String workspace) throws IOException {
        JsonNode newest = null;
        for (Path directory : slots.values()) {
            JsonNode boot = json.readTree(directory.resolve("boot.json").toFile());
            newest = workspace.equals(boot.path("workspaceId").asText()) ? boot : newest;
        }
        return newest;
    }

    /** Calls the worker directly; with a boot document, under the lease of that slot. */
    HttpResponse<String> post(String path, String token, JsonNode lease, Object body) throws IOException {
        // The worker takes the default upgrade to HTTP/2 for a terminal connection.
        var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + workerPort + path))
                .version(HttpClient.Version.HTTP_1_1).timeout(Duration.ofSeconds(30)).header("Authorization", "Bearer " + token)
                .header("Cache-Control", "no-store").header("Content-Type", "application/json");
        if (lease != null) {
            request.header("X-Qwen-Managed-Lease-Id", lease.path("leaseId").asText())
                    .header("X-Qwen-Managed-Lease-Epoch", lease.path("epoch").asText())
                    .header("X-Qwen-Managed-Runtime-Incarnation", lease.path("runtimeIncarnation").asText())
                    .header("X-Qwen-Managed-Storage-Revision", "1");
        }
        try {
            return http.send(request.POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body))).build(),
                    HttpResponse.BodyHandlers.ofString());
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IOException(interrupted);
        }
    }

    private void ownerOnly(Path file, JsonNode content) throws IOException {
        Files.createFile(file, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
        Files.write(file, json.writeValueAsBytes(content));
    }

    void startWorker() throws IOException {
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(), "managed-runtime-worker", "--container-boot",
                container.resolve("boot.json").toString(), "--port", Integer.toString(workerPort),
                "--publication-port", Integer.toString(publicationPort))
                .directory(container.toFile())
                .redirectError(temporary.resolve("worker-" + ++workerBoots + ".log").toFile());
        var env = builder.environment();
        env.clear();
        env.putAll(Map.of("PATH", System.getenv("PATH"), "HOME", container.toString()));
        if (workerRefusesBackground) {
            env.put("QWEN_MANAGED_RUNTIME_OBSERVATION", "0");
        }
        Process started = builder.start();
        assertThat(started.inputReader(StandardCharsets.UTF_8).readLine()).as("worker ready line").isNotBlank();
        worker = started;
    }

    void killWorker() throws Exception {
        Process original = worker;
        worker = null;
        stop(original);
    }

    /** Ends every process of the container, and lets the provider confirm it. */
    void deleteContainer() throws Exception {
        List<ProcessHandle> processes = worker.descendants().toList();
        killWorker();
        processes.forEach(ProcessHandle::destroyForcibly);
        for (Path directory : shared ? List.copyOf(slots.values()) : List.of(container)) {
            JsonNode boot = json.readTree(directory.resolve("boot.json").toFile());
            String id = boot.path("provisionRequestId").asText();
            terminated.putIfAbsent(id, Map.of("provisionRequestId", id, "runtimeIncarnation", boot.path("runtimeIncarnation").asText(),
                    "terminationId", "termination-" + containers.size()));
        }
    }

    void restartWorker() throws Exception {
        Process original = worker;
        worker = null;
        original.destroy();
        assertThat(original.waitFor(20, TimeUnit.SECONDS)).isTrue();
        startWorker();
    }

    void startHarness() throws Exception {
        Path home = Files.createDirectory(temporary.resolve("home-" + ++boots));
        Path config = Files.createDirectory(home.resolve(".qwen"));
        String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() + "/v1";
        json.writeValue(config.resolve("settings.json").toFile(), Map.of("security", Map.of("auth", Map.of("selectedType", "openai")),
                "telemetry", Map.of("enabled", false), "model", Map.of("name", "restart-fixture"), "modelProviders",
                Map.of("openai", List.of(Map.of("id", "restart-fixture", "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl)))));
        Path healthFile = home.resolve("runtime/hosted-harness-health.json");
        Path log = temporary.resolve("harness-" + boots + ".log");
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(), "serve", "--profile", "hosted-harness",
                "--http-bridge", "--require-auth", "--no-web", "--workspace", temporary.resolve("decoy").toString(),
                "--managed-runtime-broker-url", "http://127.0.0.1:" + port, "--managed-runtime-broker-token", TOKEN)
                .directory(temporary.resolve("decoy").toFile()).redirectErrorStream(true).redirectOutput(log.toFile());
        var env = builder.environment();
        env.clear();
        env.put("PATH", System.getenv("PATH"));
        env.putAll(Map.of("HOME", home.toString(), "QWEN_HOME", config.toString(),
                "QWEN_RUNTIME_DIR", home.resolve("runtime").toString(),
                "QWEN_HOSTED_HARNESS_HEALTH_FILE", healthFile.toString(),
                "OPENAI_API_KEY", "fixture-only", "OPENAI_BASE_URL", modelUrl, "QWEN_SERVER_TOKEN", TOKEN,
                "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", CAPABILITY, "QWEN_HOSTED_LIFECYCLE_V2_PROFILES", PROFILE,
                "QWEN_CODE_MODELS_DEV_REFRESH", "off"));
        env.put("QWEN_HOSTED_HARNESS_INSTANCE_ID", "harness-1");
        env.put("QWEN_MANAGED_HARNESS_WORK_URL", "http://127.0.0.1:" + port);
        for (String key : List.of("QWEN_CODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_DEFAULTS_PATH", "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
            env.put(key, home.resolve(key + ".json").toString());
        }
        harness = builder.start();
        HostedGateTestSupport.awaitHarnessHealth(harness, healthFile, log);
        HostedGateTestSupport.awaitHarnessContract(spring);
    }

    private void modelReply(HttpExchange exchange) throws IOException {
        try (exchange) {
            JsonNode request = json.readTree(exchange.getRequestBody());
            String prompt = "";
            JsonNode result = null;
            for (JsonNode message : request.path("messages")) {
                String text = message.path("content").toString();
                if ("user".equals(message.path("role").asText()) && text.contains("EXT_")) {
                    prompt = text.substring(text.lastIndexOf("EXT_")).replaceAll("[^A-Z_].*", "");
                    result = null;
                } else if ("tool".equals(message.path("role").asText())) {
                    result = message;
                }
            }
            String mcpName = "";
            for (JsonNode tool : request.path("tools")) {
                String name = tool.at("/function/name").asText();
                mcpName = name.startsWith("mcp_") ? name : mcpName;
            }
            var chunk = json.createObjectNode().put("id", "restart").put("object", "chat.completion.chunk")
                    .put("created", 0).put("model", "restart-fixture");
            var choice = chunk.putArray("choices").addObject().put("index", 0);
            var delta = choice.putObject("delta").put("role", "assistant");
            String nativeTool = prompt.startsWith("EXT_RUN_") ? "run_shell_command"
                    : prompt.startsWith("EXT_WATCH_") ? "monitor"
                    : Map.of("EXT_WRITE", "write_file", "EXT_SHELL", "run_shell_command",
                            "EXT_LONG", "run_shell_command", "EXT_OUTLIVE", "run_shell_command", "EXT_READ", "run_shell_command",
                            "EXT_BACKGROUND", "run_shell_command").get(prompt);
            boolean unstarted = result != null && result.toString().contains("this tool was not started");
            boolean call = (result == null || unstarted) && !mcpName.isEmpty();
            if (call) {
                delta.putArray("tool_calls").addObject().put("index", 0)
                        .put("id", "call_" + prompt + (unstarted ? "_2" : "")).put("type", "function")
                        .putObject("function").put("name", nativeTool == null ? mcpName : nativeTool)
                        .put("arguments", json.writeValueAsString("write_file".equals(nativeTool)
                                ? Map.of("file_path", "approved.txt", "content", prompt) : "monitor".equals(nativeTool)
                                ? Map.of("description", "watch", "command", ("echo $$ >> @.pid; until [ -e @.say ]; do sleep 0.2;"
                                        + " done; echo EXT_$(echo PING); exec sleep 300").replace("@", prompt)) : nativeTool != null
                                ? Map.of("command", switch (prompt) {
                                    case "EXT_READ" -> "cat same.txt; echo PARENT_$PPID";
                                    case "EXT_LONG" -> "echo $$ >> long.pid; exec sleep 300";
                                    case "EXT_OUTLIVE" -> "echo before-$((1 + 1)); echo run >> outlive.txt;"
                                            + " until [ -e go ]; do sleep 1; done; echo after-$((1 + 1))";
                                    case "EXT_BACKGROUND" -> "printf EXT_BACKGROUND >> background.txt";
                                    case "EXT_SHELL" -> "printf EXT_SHELL >> shell.txt";
                                    default -> ("echo $$ >> @.pid; trap 'echo bye; exit 3' TERM; i=0; until [ -e @.end ];"
                                            + " do i=$((i+1)); echo line-$i; sleep 0.2; done; echo end").replace("@", prompt);
                                }, "is_background", "EXT_BACKGROUND".equals(prompt) || prompt.startsWith("EXT_RUN_"))
                                : Map.of("value", prompt)));
            } else {
                boolean complete = !"EXT_OUTLIVE".equals(prompt) || String.valueOf(result).contains("before-2")
                        && result.toString().contains("after-2");
                delta.put("content", result != null && complete
                        && (nativeTool != null || result.toString().contains("EXT_MCP_1_" + prompt))
                        ? "EXT_DONE_" + prompt + ("EXT_READ".equals(prompt) ? result.path("content") : "") : "EXT_FAILED " + (result == null ? "no MCP tool offered" : result.path("content")));
            }
            choice.putNull("finish_reason");
            String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", call ? "tool_calls" : "stop");
            byte[] response = (first + "data: " + json.writeValueAsString(chunk) + "\n\ndata: [DONE]\n\n")
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
        }
    }

    void completeTurn(String session, String prompt) throws Exception {
        awaitCompleted(session, submit(session, prompt), prompt);
    }

    String submit(String session, String prompt) throws Exception {
        return api("POST", "/v1/agents/sessions/" + session + "/events", Map.of("type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", prompt))), session + prompt, 202).path("turn_id").asText();
    }

    void awaitCompleted(String session, String turn, String prompt) throws Exception {
        await().atMost(Duration.ofSeconds(60)).failFast(prompt + " failed, see " + temporary,
                () -> "FAILED".equals(turnStatus(session, turn))).untilAsserted(() -> allowUntilCompleted(session, turn, prompt));
        assertThat(api("GET", "/v1/agents/sessions/" + session + "/events", null, null, 200).toString())
                .contains("EXT_DONE_" + prompt);
    }

    private void allowUntilCompleted(String session, String turn, String prompt) throws Exception {
        allow(session);
        assertThat(turnStatus(session, turn)).as("%s, %s", prompt, temporary).isEqualTo("COMPLETED");
    }

    void allow(String session) throws Exception {
        String route = "/v1/agents/sessions/" + session + "/actions/";
        for (String action : requestedActions(session)) {
            JsonNode requested = api("GET", route + action, null, null, 200);
            api("POST", route + action + "/responses", Map.of("kind", "permission", "option_id", "allow",
                    "input_revision", requested.path("input_revision").asLong(),
                    "policy_revision", requested.path("policy_revision").asText()), "allow-" + action, 202);
        }
    }

    String turnStatus(String session, String turn) {
        return HostedGateTestSupport.turnStatus(jdbc, tenant, session, turn);
    }

    List<JsonNode> events(String kind) throws IOException {
        return HostedGateTestSupport.evidenceEvents(evidence, kind);
    }

    void assertEffects(String... expected) throws IOException {
        assertThat(events("mcp.effect")).extracting(event -> event.path("value").asText()).containsExactly(expected);
    }

    private void operator(String operation, Map<String, Object> body) throws Exception {
        send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/internal/managed-workspaces/v1/" + operation))
                .header("Authorization", "Bearer " + TOKEN), "POST", body, 200);
    }

    JsonNode api(String method, String path, Object body, String key, int expected) throws Exception {
        var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path)).header("X-Qwen-Actor-Id", "actor");
        if (key != null) {
            request.header("Idempotency-Key", key);
        }
        return send(request, method, body, expected);
    }

    JsonNode send(HttpRequest.Builder request, String method, Object body, int expected) throws Exception {
        var response = http.send(request.timeout(Duration.ofSeconds(10)).header("X-Qwen-Tenant-Id", tenant)
                .header("Content-Type", "application/json").method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body))).build(), HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as("%s: %s", response.uri(), response.body()).isEqualTo(expected);
        return json.readTree(response.body());
    }

    private HttpServer serve(String path, HttpHandler handler) throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.setExecutor(executor);
        server.createContext(path, handler);
        server.start();
        return server;
    }

    @AfterEach
    void stop() {
        assertAll(() -> stop(harness), () -> stop(worker),
                () -> { if (spring != null) {
                    spring.close();
                } },
                () -> { if (model != null) {
                    model.stop(0);
                } },
                () -> { if (provider != null) {
                    provider.stop(0);
                } },
                () -> { if (executor != null) {
                    executor.close();
                } }, http::close);
    }

    static void stop(Process process) throws InterruptedException {
        if (process != null) {
            process.destroyForcibly();
            assertThat(process.waitFor(10, TimeUnit.SECONDS)).isTrue();
        }
    }
}
